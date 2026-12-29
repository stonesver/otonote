"""Compile an immutable reviewed snapshot from a private producer bundle."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from tools.artifact_registry import validate_artifact
from tools.bgm_catalog import project_bgm
from tools.build_site_catalog import BuildContext, build_catalog
from tools.card_recognition import catalog_coverage, slice_index
from tools.compile_bundle import read, unpack
from tools.content_publication import inventory, rewrite, write
from tools.costume_catalog import project_costumes
from tools.database_shards import write_database_shards
from tools.event_catalog import project_regional_goals
from tools.formal_chart_projection import project_formal_charts
from tools.gallery import project_gallery
from tools.gallery_sources import TABLES as GALLERY_TABLES
from tools.global_remote_sync import file_hash
from tools.item_publication import withheld_media
from tools.library_metadata import enrich_projection
from tools.master_catalog import parse_resource_identity
from tools.master_filter import filter_master, withheld_covers
from tools.r2_charts import CHART_STORAGE
from tools.r2_content import S3Bucket, canonical, digest
from tools.r2_shared_media import blob_key, _verified_etag
from tools.r2_state import PrivateS3Bucket
from tools.recompute_published_rankings import upload_snapshot
from tools.score_inputs import safe_path
from tools.scoring_content import bind_scoring_rules
from tools.site_product import prepare_public_data
from tools.story_text import project_library, story_fallback_locales


def values(master, name, key='_id'):
    path = master / f'Master{name}.json'
    return {r[key] for r in read(path)['_allData'] if r.get(key) is not None} if path.is_file() else set()


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from strings(item)


def assert_no_unapproved_ids(output_dir, unapproved_ids, exclusive_media_shas):
    """Inspect filenames, JSON keys, values and typed numeric foreign keys."""
    hidden = set(unapproved_ids)
    identity = re.compile(
        r'(?<![a-zA-Z0-9])(?:member-card-\d+|support-card-\d+|music-\d+|event-\d+|story-entry-[a-z0-9-]+)'
    )
    sha = re.compile(r'[0-9a-f]{64}')
    fields = {
        'memberCardId': 'member-card',
        'supportCardId': 'support-card',
        'musicId': 'music',
        'liveMusicId': 'music',
        'eventId': 'event',
    }
    primary = {
        'MemberCard': 'member-card',
        'SupportCard': 'support-card',
        'Event': 'event',
        'LiveMusic': 'music',
    }

    def check(value, context=''):
        if isinstance(value, str):
            if any(m[0] in hidden for m in identity.finditer(value)) or any(
                m[0] in exclusive_media_shas for m in sha.finditer(value)
            ):
                raise ValueError('output contains a withheld entity or media digest')
        elif isinstance(value, list):
            for row in value:
                check(row, context)
        elif isinstance(value, dict):
            kind = {2: 'member-card', 3: 'support-card', 8: 'music'}.get(
                value.get('_resourceType', value.get('resourceType'))
            )
            refs = [
                (kind, value.get('_resourceId', value.get('resourceId'))),
                (primary.get(context), value.get('_id')),
            ]
            if context in ('activityPeriods', 'eventRecords'):
                refs.append(('event', value.get('id')))
            for key, item in value.items():
                check(key)
                if key.lstrip('_') in fields:
                    refs.append((fields[key.lstrip('_')], item))
                check(item, 'eventRecords' if context == 'events' and key == 'records' else key)
            if any(kind and f'{kind}-{i}' in hidden for kind, i in refs):
                raise ValueError('output contains a withheld numeric reference')

    for path in Path(output_dir).rglob('*'):
        check(path.name)
        if path.suffix == '.json':
            check(read(path))


def withheld_artwork(raw, master):
    """Only remove artwork exclusive to a removed pool, event or mission group."""

    def references(directory):
        paths = set()
        for field in ('_imageAsset', '_logoAsset', '_backgroundAsset', '_bannerAsset'):
            paths.update('Image/Event/' + s for s in values(directory, 'Event', field) if s)
        for table, fields in (
            ('Gacha', ('_bannerAssetName', '_logoAssetName')),
            ('GachaView', ('_frontAssetName', '_backAssetName')),
            ('LimitedMissionGroup', ('_bannerAsset',)),
        ):
            for field in fields:
                paths.update(s for s in values(directory, table, field) if s)
        paths.update('Image/Jacket/' + s for s in values(directory, 'LiveMusic', '_jacketAssetName') if s)
        return paths

    return references(raw) - references(master)


def select_auxiliary(bundle, master, blocked_paths, covers, hidden_art, media):
    result, removed_files, kept_files = {}, set(), set()
    for path in sorted((bundle / 'supplemental-manifests').rglob('manifest.json')):
        name = path.relative_to(bundle / 'supplemental-manifests').as_posix()
        value = read(path)
        prefix = 'public/' + name.rsplit('/', 1)[0] + '/'
        original_files = {prefix + s for s in strings(value) if prefix + s in media}
        if name == 'gallery/manifest.json':
            admitted = {
                kind: values(master, table.removeprefix('Master')) for kind, table in GALLERY_TABLES.items()
            }
            value['assets'] = [r for r in value['assets'] if r['id'] in admitted[r['kind']]]
            value['masterSha256'] = {
                table: file_hash(master / (table + '.json')) for table in GALLERY_TABLES.values()
            }
        elif name == 'system-banners/manifest.json':
            value = [r for r in value if r.get('imagePath') not in hidden_art]
        elif name == 'mission-rewards/manifest.json':
            value = [r for r in value if r.get('imagePath') not in covers]
        elif name in ('costumes/manifest.json', 'costumes/posters/manifest.json'):
            key = 'icons' if name == 'costumes/manifest.json' else 'posters'
            ids = values(master, 'CharacterCostumeGroup')
            value[key] = [r for r in value[key] if r['groupId'] in ids]
            if key == 'icons':
                value['masterSha256'] = file_hash(master / 'MasterCharacterCostumeGroup.json')
        if isinstance(value, list):
            value = [r for r in value if not any(prefix + s in blocked_paths for s in strings(r))]
        retained = {prefix + s for s in strings(value) if prefix + s in media}
        removed_files.update(original_files - retained)
        kept_files.update(retained)
        result['public/' + name] = value
    return result, removed_files - kept_files, kept_files


def scoring_compatibility(rules, catalog):
    """Exercise the same runtime skill validators against the approved card pool."""
    script = """
        import { readFileSync } from 'node:fs';
        import { scoringRulesAvailable } from './packages/scoring/scoring-release-gate.mjs';
        import { inspectPublishedSkillsCompatibility } from './packages/scoring/scoring-rules/scoring-compatibility.mjs';
        const [rules, catalog] = JSON.parse(readFileSync(0, 'utf8'));
        const result = scoringRulesAvailable(rules, catalog.release.id)
            ? inspectPublishedSkillsCompatibility(rules, catalog)
            : { status: 'unavailable', checks: 0, issues: [] };
        console.log(JSON.stringify({sourceReleaseId: catalog.release.id, ...result}));
    """
    pool = {k: catalog[k] for k in ('release', 'memberCards', 'supportCards')}
    result = subprocess.run(
        ['node', '--input-type=module', '-e', script],
        input=canonical([rules, pool]),
        cwd=Path(__file__).resolve().parents[1],
        stdout=subprocess.PIPE,
        check=True,
    )
    return json.loads(result.stdout)


def compile_locale(
    bundle,
    meta,
    master,
    locale,
    target,
    work,
    prefix,
    approved,
    hidden,
    blocked,
    hidden_art,
    aux,
    rules,
    recognition,
):
    source = bundle / 'supplemental-data' / locale
    sealed = read(source / 'catalog-media.json')
    release = meta['contentReleaseId']
    ctx = BuildContext(release, meta['region'], 'production', locale, sealed['release'])
    card_assets = {
        kind: values(master, table, '_assetID')
        for kind, table in (('member_card', 'MemberCard'), ('support_card', 'SupportCard'))
    }
    textures = {}
    for asset in sealed['assets']:
        path = asset['containerPath']
        owner = parse_resource_identity(path)
        if owner and owner.kind in card_assets and owner.asset_id not in card_assets[owner.kind]:
            continue
        if path.removeprefix('Assets/AddressableResources/').removesuffix('.png') in hidden_art:
            continue
        if not any('public' + s in blocked for s in strings(asset) if s.startswith('/')):
            textures[asset['id']] = asset
    scores = (
        {
            name + '.bytes': (bundle / 'scores' / safe_path(name + '.bytes')).read_bytes()
            for name in values(master, 'LiveMusicScore', '_musicScoreTextFileName')
        }
        if meta['hasScores']
        else None
    )
    audio = read(bundle / 'music-audio/index.json')
    arena = read(bundle / 'arena-verified.json')[locale]
    arena['activityPeriods'] = [
        period for period in arena.get('activityPeriods', []) if f'event-{period["id"]}' in approved
    ]
    build = build_catalog(
        bundle / 'asset-manifest.json',
        bundle,
        master,
        work,
        work / 'media',
        skip_media=True,
        build_context=ctx,
        cri_report_path=work / 'cri.json',
        bound_score_payloads=scores,
        include_music=scores is not None,
        live2d_runtime_report={},
        adv_runtime_report={},
        verified_arena=arena,
        skill_semantics=rules.get('skillSemantics'),
        sealed_textures=textures,
        sealed_audio=audio,
        generated_at=sealed['generatedAt'],
    )
    project_regional_goals(build, meta.get('regionalGoals'))
    project_formal_charts(build)
    catalog = build.catalog
    for asset in catalog['assets']:
        asset['sourcePath'] = f'{asset["sourceBundle"]}/{asset["sourceObjectId"]}'
    for chart in catalog['musicCharts']:
        chart['analysisDataUrl'] = prefix + locale + '/music-charts/' + chart['id'] + '.json'
    data = target / locale

    def emit(name, value):
        write(data / name, rewrite(value, prefix, locale, release))

    validate_artifact('catalog.json', catalog)
    for name, value in build.artifacts.release_files(catalog).items():
        if value is not None:
            emit(name, value)
    for key, value in build.artifacts.music_chart_data.items():
        emit(f'music-charts/{key}.json', value)
    shard = data / 'database-shards'
    write_database_shards(
        build.artifacts.game_database,
        build.artifacts.card_detail_projections,
        release,
        shard,
        shard,
        work / 'shards.json',
    )
    shard_manifest = read(shard / 'manifest.json')
    for row in shard_manifest['files']:
        path = shard / row['path']
        value = enrich_projection('database-shards/' + row['path'], read(path), work, data)
        emit('database-shards/' + row['path'], value)
    emit('catalog.json', enrich_projection('catalog.json', catalog, work, data))
    docs = None
    if meta['hasStories']:
        advs = values(master, 'StoryEpisode', '_advId') | values(master, 'StoryFriendshipEpisode', '_advId')
        docs = {i: read(bundle / 'stories' / f'{i}.json') for i in advs}
    library, stories = project_library(
        master, release, locale, docs, fallback_locale=story_fallback_locales(meta['region'], locale)
    )
    for key, document in stories.items():
        emit('story-text/' + key + '.json', document)
    emit('story-library.json', library)
    emit(
        'gallery.json',
        project_gallery(
            master,
            release,
            locale,
            bundle / 'supplemental-manifests/gallery',
            verified_manifest=aux.get('public/gallery/manifest.json'),
        ),
    )
    bgm = bundle / 'bgm/report.json'
    bgm_audio = {r['id']: r['audio'] for r in read(source / 'bgm.json')['tracks'] if r.get('audio')}
    emit(
        'bgm.json',
        project_bgm(
            {'masterRoot': str(master), 'contentReleaseId': release},
            bundle,
            work,
            locale,
            inputs=(bgm, read(bgm)) if bgm.is_file() else None,
            verified_audio=bgm_audio,
        ),
    )

    def assets(name, key):
        return {r['groupId']: r for r in aux.get(name, {}).get(key, [])}

    live2d_path = source / 'live2d-catalog.json'
    live2d = None
    if live2d_path.is_file():
        live2d = read(live2d_path)
        costume_paths = values(master, 'CharacterCostume', '_live2dPath')
        live2d['models'] = [
            m
            for m in live2d.get('models', [])
            if m.get('source') != 'master-costume' or m['modelPath'] in costume_paths
        ]
    emit(
        'costumes.json',
        project_costumes(
            master,
            catalog,
            live2d=live2d,
            verified_icons=assets('public/costumes/manifest.json', 'icons'),
            verified_posters=assets('public/costumes/posters/manifest.json', 'posters'),
        ),
    )
    media_index = read(source / 'media-index.json')
    media_index['records'] = [
        r
        for r in media_index['records']
        if r.get('owner', {}).get('id') not in hidden
        and (r.get('owner', {}).get('kind') != 'asset' or r['owner']['id'] in textures)
        and not any('public' + s in blocked for s in strings(r) if s.startswith('/'))
    ]
    write(data / 'media-index.json', media_index)
    prepare_public_data(data)
    emit('media-index.json', read(data / 'media-index.json'))
    supplemental = {
        'formal-scoring-rules.json': rules,
        'scoring-compatibility.json': scoring_compatibility(rules, catalog),
    }
    if live2d is not None:
        supplemental['live2d-catalog.json'] = live2d
    for name in (
        'immersive-scenes.json',
        'auto-stage-skin.json',
        'music-previews.json',
        'song-rankings.json',
    ):
        path = source / name
        if not path.is_file():
            continue
        value = read(path)
        if name == 'song-rankings.json':
            for mode in ('ordinary', 'gekisou'):
                value[mode] = [r for r in value.get(mode, []) if r['trackId'] in approved]
        if name == 'music-previews.json':
            value['tracks'] = {k: v for k, v in value['tracks'].items() if k in approved}
        supplemental[name] = value
    if recognition['cards']:
        catalog_coverage(recognition, catalog)
        supplemental['card-recognition.json'] = recognition
    for name, value in supplemental.items():
        emit('_supplemental/' + name, value)
    for group in ('growth', 'system-banners', 'mission-rewards'):
        key = f'public/{group}/manifest.json'
        if key in aux:
            emit('_supplemental/' + group + '.json', aux[key])
    contexts = [
        dict(
            contentReleaseId=release,
            region=meta['region'],
            channel='production',
            locale=lang,
            catalogPath=prefix + lang + '/catalog.json',
        )
        for lang in meta['locales']
    ]
    emit(
        'release-index.json',
        dict(
            schemaVersion=1, projections=contexts, active=next(r for r in contexts if r['locale'] == locale)
        ),
    )


def finalize_locale(target, locale, prefix, root):
    data = target / locale
    for path in data.rglob('*.json'):
        raw = path.read_bytes()
        if prefix.encode() in raw:
            path.write_bytes(raw.replace(prefix.encode(), root.encode()))
    index = read(data / 'media-index.json')
    index['sha256'] = digest(
        json.dumps(index['records'], ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    )
    write(data / 'media-index.json', index)
    shards = data / 'database-shards/manifest.json'
    manifest = read(shards)
    for item in manifest['files']:
        path = shards.parent / item['path']
        item.update(sha256=file_hash(path), byteSize=path.stat().st_size)
    manifest['totalBytes'] = sum(r['byteSize'] for r in manifest['files'])
    write(shards, manifest)

    def record(path):
        return dict(
            path=path.relative_to(target).as_posix(), sha256=file_hash(path), bytes=path.stat().st_size
        )

    files, groups = {}, {}
    for path in sorted(data.rglob('*.json')):
        name = path.relative_to(data).as_posix()
        if name.startswith('_supplemental/'):
            key = 'supplemental/' + path.name
            if path.stem in ('growth', 'system-banners', 'mission-rewards'):
                key = f'public/{path.stem}/manifest.json'
        else:
            key = 'projection/' + name
        files[key] = record(path)
    shard = data / 'database-shards'
    for group in ('skills', 'items', 'growth', 'member-cards', 'support-cards'):
        base = '@projection-data/database-shards/' + group + '/'
        path = data / '_groups' / (group + '.json')
        write(path, {base + f.name: read(f) for f in sorted((shard / group).glob('*.json'))})
        groups[base + '*.json'] = record(path)
    return dict(files=files, groups=groups)


def referenced_media(stage, root, bundle, work, direct, aux, media, hidden, blocked, hashes):
    refs = set()
    for path in stage.rglob('*.json'):
        for s in strings(read(path)):
            if s.startswith(root + 'public/'):
                name = s[len(root) :].split('?', 1)[0].split('#', 1)[0]
                if name in media:
                    refs.add(name)
                elif name.rstrip('/') + '/manifest.json' in aux:
                    refs.add(name.rstrip('/') + '/manifest.json')
                else:
                    raise ValueError('compiled projection references missing media')
            elif s.startswith(root) and s != root and s[len(root) :] not in direct:
                raise ValueError('compiled projection references missing data: ' + s[len(root) :])
            elif s.startswith('/content/releases/') and not s.startswith(root):
                raise ValueError('compiled projection references foreign release')
    refs.update(name for name in aux if name.count('/') == 2)
    altered = {}
    pending = list(refs & aux.keys())
    inspected = set()
    while pending:
        name = pending.pop()
        if name in inspected:
            continue
        inspected.add(name)
        value = aux[name]
        parent = name.rsplit('/', 1)[0] + '/'
        children = {parent + s for s in strings(value) if parent + s in media}
        pending.extend((children & aux.keys()) - inspected)
        refs.update(children)
        original = read(bundle / 'supplemental-manifests' / name.removeprefix('public/'))
        if value != original:
            altered[name] = canonical(value)
        # Keep the reviewed manifest visible to the pre-upload fuse.
        write(work / 'checked-media' / name, value)
    records = {name: dict(media[name]) for name in refs}
    for name, raw in altered.items():
        records[name].update(sha256=digest(raw), bytes=len(raw))
    write(work / 'checked-media/media.json', records)
    assert_no_unapproved_ids(work / 'checked-media', hidden, hashes)
    if blocked.intersection(refs):
        raise ValueError('compiled projection references withheld media')
    return records, altered


def upload_auxiliary(public_bucket, records, altered):
    for name, raw in altered.items():
        record = records[name]
        key = blob_key(record['sha256'])
        public_bucket.put_new(
            key,
            raw,
            sha256=record['sha256'],
            content_type='application/json',
            cache_control='public, max-age=31536000, immutable',
        )
        record['etag'] = _verified_etag(public_bucket, key, record['sha256'], len(raw))
        if not record['etag']:
            raise ValueError('auxiliary manifest readback failed')


def light_compile(private_bucket, public_bucket, region, publication, allowlist, output_dir, *, operation_id=None, before_upload=None):
    if (allowlist['schemaVersion'], allowlist['region']) != (1, region):
        raise ValueError('allowlist edition mismatch')
    target = Path(output_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        raise ValueError('light compile output already exists')
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        work = Path(temp)
        bundle, master, stage = work / 'bundle', work / 'master', work / 'public-output'
        meta = unpack(private_bucket, region, publication, bundle)
        hidden = filter_master(bundle / 'master', master, allowlist)
        approved = {k for k, v in allowlist['entities'].items() if v['status'] == 'approved'}
        media = read(bundle / 'media-blobs.json')
        owners = {k: set(v) for k, v in read(bundle / 'media-owners.json').items()}
        hidden.update(owners.keys() - approved)
        hidden.update(allowlist['entities'].keys() - approved)
        blocked, hashes = withheld_media(owners, hidden, media)
        raw_music = read(bundle / 'master/MasterLiveMusic.json')['_allData']
        covers = withheld_covers(raw_music, allowlist['entities'])
        hidden_art = withheld_artwork(bundle / 'master', master)
        aux, removed_files, kept_files = select_auxiliary(bundle, master, blocked, covers, hidden_art, media)
        public_paths = kept_files.union(*(owners.get(key, set()) for key in approved))
        blocked.update(removed_files - public_paths)
        hashes.update(media[name]['sha256'] for name in removed_files)
        hashes.difference_update(media[name]['sha256'] for name in public_paths if name in media)
        record = meta['releaseRecord']
        version = f"{region}-{record['clientVersion']}-{record['clientVersionCode']}" if record.get('clientVersionCode') else None
        rules = bind_scoring_rules(master, meta['contentReleaseId'], client_version=version)
        recognition = slice_index(bundle / 'card-recognition', approved, work / 'recognition')
        if recognition['cards']:
            path = stage / recognition['featuresPath']
            path.parent.mkdir(parents=True)
            (work / 'recognition/features.bin.gz').rename(path)
        # Hash the logical publication before substituting its self-referential URL.
        prefix = '/content/releases/@light/'
        manifest = dict(
            schemaVersion=1,
            contentReleaseId=meta['contentReleaseId'],
            region=region,
            channel='production',
            chartStorage=CHART_STORAGE,
            root=prefix,
            locales={},
            limitations=['formal_gameplay_not_verified'],
            releaseRecord=meta['releaseRecord'],
        )
        for locale in meta['locales']:
            compile_locale(
                bundle,
                meta,
                master,
                locale,
                stage,
                work,
                prefix,
                approved,
                hidden,
                blocked,
                hidden_art,
                aux,
                rules,
                recognition,
            )
        identity = [manifest, inventory(stage), aux, meta['candidateReleaseId']]
        if operation_id is not None:
            identity.append(operation_id)
        identifier = digest(canonical(identity))[:24]
        root = f'/content/releases/{identifier}/'
        manifest['root'] = root
        manifest['locales'] = {
            locale: finalize_locale(stage, locale, prefix, root) for locale in meta['locales']
        }
        write(stage / 'manifest.json', manifest)
        direct = inventory(stage)
        assert_no_unapproved_ids(stage, hidden, hashes)
        records, altered = referenced_media(
            stage, root, bundle, work, direct, aux, media, hidden, blocked, hashes
        )
        if before_upload is not None:
            before_upload(direct, records)
        upload_auxiliary(public_bucket, records, altered)
        upload_snapshot(public_bucket, stage, manifest, direct, records, 4, region)
        stage.rename(target)
    return dict(
        schemaVersion=1,
        contentReleaseId=meta['contentReleaseId'],
        manifest=root + 'manifest.json',
        sha256=direct['manifest.json'],
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--region', choices=('jp', 'global'), required=True)
    parser.add_argument('--publication', required=True)
    parser.add_argument('--allowlist', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    pointer = light_compile(
        PrivateS3Bucket.from_environment(),
        S3Bucket.from_environment(workers=4),
        args.region,
        args.publication,
        read(args.allowlist),
        args.output,
    )
    print(json.dumps(pointer))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit('light compile failed: ' + type(error).__name__)
