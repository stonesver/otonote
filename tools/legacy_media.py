"""Seal the audited historical path and content pairs once, under the regional publication lock."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json

from tools import publication_review as review
from tools.r2_content import S3Bucket, canonical, digest
from tools.r2_shared_media import MAX_INDEX, SharedMediaResolver, _control


def media_pairs(bucket, region, release):
    raw = bucket.get(review.access_key(release))
    grant = json.loads(raw[0]) if raw else {}
    read = _control(bucket)
    manifest = read(f'content/releases/{release}/manifest.json')
    if (not manifest or grant.get('schemaVersion') != 1 or grant.get('releaseId') != release
            or grant.get('region') != region or grant.get('manifestSha256') != digest(manifest)):
        raise ValueError('historical grant mismatch')
    resolver = SharedMediaResolver(read, release, manifest)
    return {(path, item['sha256']): item.get('firstPublishedAt')
            for path, item in resolver.all_records().items()}


def index_key(region, sha):
    return f'content/reviews/{region}/legacy-media/{sha}.json'


def verify(bucket, region):
    policy, tag = review.read_revocations(bucket, region)
    if not tag:
        raise ValueError('missing revocation policy')
    releases = sorted(policy.get('legacyReleases', []))
    if not releases:
        return
    sha = policy.get('legacyMediaSha256')
    stored = sha and bucket.get(index_key(region, sha))
    if not stored or digest(stored[0]) != sha:
        raise ValueError('missing or damaged historical media index')
    index = json.loads(stored[0])
    if index['region'] != region or index['releases'] != releases:
        raise ValueError('historical media scope changed')


def seal(bucket, region, reference, *, expected=None):
    policy, tag = review.read_revocations(bucket, region)
    releases = sorted(policy.get('legacyReleases', []))
    row, _ = review.read(bucket, region)
    if not releases or not row or row.get('operation') or policy.get('pendingWithdrawal'):
        raise ValueError('finish historical migration and outstanding publication first')
    if reference in review.revoked_releases(policy):
        raise ValueError('revoked reference')
    # Never substitute a moving current or previous pointer for the audited reference.
    clean = media_pairs(bucket, region, reference)
    denied = set(policy['blobs'])
    pairs = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for media in pool.map(lambda rid: media_pairs(bucket, region, rid), releases):
            for path, sha in media.keys() & clean.keys():
                if sha not in denied:
                    pairs[digest(f'{path}\0{sha}'.encode())] = clean[path, sha]
    raw = canonical({'region': region, 'releases': releases, 'pairs': pairs})
    sha = digest(raw)
    if not pairs or len(raw) > MAX_INDEX or policy.get('legacyMediaSha256', sha) != sha:
        raise ValueError('empty, oversized or already sealed historical index')
    if expected is not None:
        if expected != sha:
            raise ValueError('historical media plan changed')
        key = index_key(region, sha)
        bucket.put_new(key, raw, content_type='application/json', cache_control='no-store', sha256=sha)
        if bucket.get(key)[0] != raw:
            raise ValueError('historical index readback failed')
        review.save_revocations(bucket, policy, tag, legacyMediaSha256=sha)
    return {'status': 'planned' if expected is None else 'sealed', 'region': region, 'pairs': len(pairs),
            'releases': len(releases), 'planSha256': sha}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--region', choices=('global', 'jp'), required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--verify', action='store_true')
    mode.add_argument('--dry-run', metavar='REFERENCE')
    mode.add_argument('--apply', metavar='REFERENCE:PLAN_SHA256')
    args = parser.parse_args()
    try:
        bucket = S3Bucket.from_environment(4)
        if args.verify:
            verify(bucket, args.region)
        elif args.apply is not None:
            reference, sha = args.apply.split(':')
            print(json.dumps(seal(bucket, args.region, reference, expected=sha)))
        else:
            print(json.dumps(seal(bucket, args.region, args.dry_run)))
    except Exception as error:
        raise SystemExit('Historical media check failed: ' + type(error).__name__) from None


if __name__ == '__main__':
    main()
