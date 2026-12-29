"""Seal verified producer inputs for private, media-free recompilation."""

import argparse
import gzip
import json
import mimetypes
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile

from tools.arena_content import build_arena_content, read_arena_review
from tools.content_publication import write
from tools.global_remote_sync import file_hash
from tools.r2_content import S3Bucket, canonical, sealed_release, _run_bounded
from tools.r2_production_gate import state_path, state_plan
from tools.r2_publication import publication_key
from tools.r2_shared_media import SharedMediaResolver, _control, blob_key
from tools.r2_state import PrivateS3Bucket
from tools.release_preflight import load_plan
from tools.resource_pipeline.golden import _master_aggregate
from tools.review_snapshot import item_signatures
from tools.score_inputs import read_score_inputs
from tools.story_text import read_story_inputs


def read(path):
    return json.loads(path.read_bytes())


def bundle_key(region, publication):
    publication_key(region, publication)
    return f'compile-bundles/v1/{region}/{publication}.tar.gz'


def pack(directory, archive, bucket):
    directory, archive = Path(directory), Path(archive)
    meta = read(directory / 'bundle.json')
    key = bundle_key(meta['region'], meta['publication'])
    with (
        archive.open('wb') as stream,
        gzip.GzipFile(fileobj=stream, filename='', mode='wb', compresslevel=6, mtime=0) as gz,
    ):
        with tarfile.open(fileobj=gz, mode='w|') as tar:
            for path in sorted(directory.rglob('*')):
                if path.is_symlink() or not (path.is_file() or path.is_dir()):
                    raise ValueError('unexpected compile bundle member')
                member = tarfile.TarInfo(path.relative_to(directory).as_posix())
                if path.is_dir():
                    member.type, member.mode = tarfile.DIRTYPE, 0o755
                    tar.addfile(member)
                else:
                    member.size = path.stat().st_size
                    with path.open('rb') as src:
                        tar.addfile(member, src)
    sha, size = file_hash(archive), archive.stat().st_size
    bucket.put_file_new(key, archive, sha, size)
    if not bucket.verify_file(key, sha, size):
        raise ValueError('immutable compile bundle differs')
    receipt = canonical({'sha256': sha, 'bytes': size})
    bucket.put_small_new(key + '.json', receipt)
    if bucket.read_small(key + '.json')[0] != receipt:
        raise ValueError('compile bundle receipt differs')
    return sha


def unpack(bucket, region, publication, out_dir):
    key = bundle_key(region, publication)
    item = bucket.read_small(key + '.json')
    if not item:
        raise ValueError('compile bundle receipt missing')
    receipt = json.loads(item[0])
    out_dir = Path(out_dir)
    with tempfile.TemporaryDirectory(dir=out_dir.parent) as temp:
        archive, stage = Path(temp) / 'inputs.tar.gz', Path(temp) / 'inputs'
        bucket.download_file(key, archive, receipt['sha256'], receipt['bytes'])
        with tarfile.open(archive) as tar:
            if any(not (m.isfile() or m.isdir()) for m in tar):
                raise ValueError('unexpected compile bundle member')
            tar.extractall(stage, filter='data')
        meta = read(stage / 'bundle.json')
        if (meta['schemaVersion'], meta['region'], meta['publication']) != (1, region, publication):
            raise ValueError('compile bundle identity mismatch')
        stage.rename(out_dir)
    return meta


def logical(value, prefix):
    """Restore release-relative media URLs from verified candidate projections."""
    if isinstance(value, str):
        return '/' + value[len(prefix + 'public/') :] if value.startswith(prefix + 'public/') else value
    if isinstance(value, dict):
        return {logical(k, prefix): logical(v, prefix) for k, v in value.items()}
    if isinstance(value, list):
        return [logical(v, prefix) for v in value]
    return value


def media_inventory(bucket, directory, manifest, files):
    resolver = SharedMediaResolver(
        _control(bucket), directory.name, (directory / 'manifest.json').read_bytes()
    )
    media = resolver.all_records()
    if resolver.descriptor:
        if {p: row['sha256'] for p, row in media.items()} != {
            p: s for p, s in files.items() if p.startswith('public/')
        }:
            raise ValueError('candidate media inventory differs')
        return media
    # A previously sealed direct release keeps its layout. Seed its verified
    # blobs during heavy production so the light compiler only uploads JSON.
    paths = {name: directory / name for name in files if name.startswith('public/')}
    unique = {files[name]: path for name, path in paths.items()}

    def seed(item):
        sha, path = item
        key, size = blob_key(sha), path.stat().st_size
        etag = bucket.verified_etag(key, sha, size)
        if not etag:
            bucket.put_file_new(
                key,
                path,
                size=size,
                sha256=sha,
                content_type='application/octet-stream',
                cache_control='public, max-age=31536000, immutable',
            )
            etag = bucket.verified_etag(key, sha, size)
            if not etag:
                raise ValueError('candidate media readback failed')
        return sha, etag

    etags = dict(_run_bounded(unique.items(), seed, 8))
    for name, path in paths.items():
        sha = files[name]
        media[name] = dict(
            sha256=sha,
            bytes=path.stat().st_size,
            etag=etags[sha],
            contentType=mimetypes.guess_type(name)[0] or 'application/octet-stream',
        )
    return media


def prepare(root, store, region, publication, directory, public_bucket):
    plan = state_plan(root, region, read(state_path(root, region)))
    (source,) = load_plan(plan)
    release, _, manifest, files = sealed_release(store, region)
    content_id = source['contentReleaseId']
    if (region, manifest['contentReleaseId']) != (source['region'], content_id):
        raise ValueError('candidate and producer inputs differ')
    for folder in (
        'master',
        'scores',
        'stories',
        'music-audio',
        'supplemental-data',
        'supplemental-manifests',
        'card-recognition',
    ):
        (directory / folder).mkdir(parents=True)
    master = directory / 'master'
    for path in sorted((root / source['masterRoot']).glob('Master*.json')):
        shutil.copyfile(path, master / path.name)
    hashes = [{'logicalName': p.name, 'sha256': file_hash(p)} for p in sorted(master.glob('*.json'))]
    raw_sha = _master_aggregate(hashes)
    baseline = root / source['manifest']
    binding = read(baseline)
    if file_hash(baseline) != source['manifestSha256'] or raw_sha != binding['master']['aggregateSha256']:
        raise ValueError('raw Master binding differs')
    asset_manifest = directory / 'asset-manifest.json'
    shutil.copyfile(root / source['assetManifest'], asset_manifest)
    if file_hash(asset_manifest) != binding['objects']['assetManifest']['sha256']:
        raise ValueError('asset manifest differs')
    locales = sorted(manifest['locales'])
    # Regional thresholds are locale-independent. Keep milestone IDs because
    # the review filter can remove an individual reward from an approved event.
    regional_goals = {}
    modes = release / locales[0] / 'game-modes.json'
    if region == 'global' and modes.is_file():
        for event in read(modes)['events']['records']:
            if event.get('regionalGoals'):
                regional_goals[str(event['id'])] = {
                    server: {str(row['id']): goal for row, goal in zip(event['globalAchievements'], goals)}
                    for server, goals in event['regionalGoals'].items()
                }
    media = media_inventory(public_bucket, release, manifest, files)
    write(directory / 'media-blobs.json', media)
    ownership = {}
    item_signatures(release, manifest, media, media_by_item=ownership)
    write(directory / 'media-owners.json', {k: sorted(v) for k, v in ownership.items()})
    review = read_arena_review(source, root)
    verified = {}
    for locale in locales:
        scope = directory / 'supplemental-data' / locale
        catalog = logical(read(release / locale / 'catalog.json'), manifest['root'])
        write(scope / 'catalog-media.json', {k: catalog[k] for k in ('release', 'generatedAt', 'assets')})
        if locale == locales[0]:
            write(
                directory / 'music-audio/index.json',
                {
                    r['id']: {k: v for k, v in r.items() if k.startswith('audio')}
                    for r in catalog['musicTracks']
                },
            )
        verified[locale] = build_arena_content(
            root / source['masterRoot'], content_id, region, locale, review
        )
        if verified[locale] != read(release / locale / 'arena.json'):
            raise ValueError('Arena projection differs from verified candidate')
        for path in (release / locale / '_supplemental').glob('*.json'):
            if path.name == 'card-recognition.json':
                if locale == locales[0]:
                    write(directory / 'card-recognition' / path.name, logical(read(path), manifest['root']))
            elif path.name != 'formal-scoring-rules.json':
                write(scope / path.name, logical(read(path), manifest['root']))
        write(scope / 'bgm.json', logical(read(release / locale / 'bgm.json'), manifest['root']))
        write(
            scope / 'media-index.json', logical(read(release / locale / 'media-index.json'), manifest['root'])
        )
    write(directory / 'arena-verified.json', verified)
    shutil.copyfile(release / 'recognition/features.bin.gz', directory / 'card-recognition/features.bin.gz')
    for path in (release / 'public').rglob('manifest.json'):
        target = directory / 'supplemental-manifests' / path.relative_to(release / 'public')
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    if source.get('supplementalInputs'):
        binding = source['supplementalInputs']
        base = root / binding['root']
        if file_hash(base / 'manifest.json') != binding['sha256']:
            raise ValueError('supplemental input manifest changed')
        bound = read(base / 'manifest.json')
        for path in (base / 'data').rglob('*.json'):
            target = directory / 'supplemental-data' / path.relative_to(base / 'data')
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            if file_hash(target) != bound['files'][path.relative_to(base).as_posix()]:
                raise ValueError('supplemental data changed')
    scores = read_score_inputs(source, root)
    for name, data in (scores or {}).items():
        path = directory / 'scores' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    stories = read_story_inputs(source, root, lazy=True)
    for adv in stories or ():
        write(directory / 'stories' / f'{int(adv)}.json', stories[adv])
    for field, folder in (('bgmAudioInputs', 'bgm'), ('musicAudioInputs', 'music-audio')):
        if source.get(field):
            report = directory / folder / 'report.json'
            report.parent.mkdir(exist_ok=True)
            shutil.copyfile(root / source[field]['report'], report)
            if file_hash(report) != source[field]['sha256']:
                raise ValueError('bound audio report changed')
    write(
        directory / 'bundle.json',
        dict(
            schemaVersion=1,
            region=region,
            publication=publication,
            contentReleaseId=content_id,
            locales=locales,
            rawMasterSha256=raw_sha,
            candidateReleaseId=release.name,
            releaseRecord=manifest['releaseRecord'],
            hasScores=scores is not None,
            hasStories=stories is not None,
            **({'regionalGoals': regional_goals} if regional_goals else {}),
        ),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--store', type=Path, required=True)
    parser.add_argument('--region', choices=('global', 'jp'), required=True)
    parser.add_argument('--publication', required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        inputs = Path(temp) / 'inputs'
        prepare(args.root, args.store, args.region, args.publication, inputs, S3Bucket.from_environment())
        pack(inputs, Path(temp) / 'inputs.tar.gz', PrivateS3Bucket.from_environment())


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit('compile bundle failed: ' + type(error).__name__)
