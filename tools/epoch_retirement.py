"""Audit historical snapshot grants before removing the visibility check.

Run under the regional publication lock. Only existing denials are carried
forward. Never modify a grant, an active pointer or the visibility record.
"""
import argparse
import json
import re
from concurrent.futures import ThreadPoolExecutor

from tools import publication_review as review
from tools.r2_content import RELEASE, S3Bucket, baseline, canonical, digest
from tools.r2_shared_media import SharedMediaResolver, _control


def regional_grants(bucket, region):
    pages = bucket.client.get_paginator('list_objects_v2').paginate(Bucket=bucket.bucket, Prefix='content/access/')
    for page in pages:
        for entry in page.get('Contents', []):
            key = entry['Key']
            match = re.fullmatch(r'content/access/([0-9a-f]{24})\.json', key)
            if not match:  # Static assets have a separate namespace.
                continue
            grant = json.loads(bucket.get(key)[0])
            if grant['region'] == region:
                if (grant['schemaVersion'] != 1 or grant['releaseId'] != match[1] or
                        grant.get('epoch') is not None and not RELEASE.fullmatch(grant['epoch'])):
                    raise ValueError('invalid snapshot grant')
                yield grant


def media_hashes(bucket, grant):
    identifier = grant['releaseId']
    read = _control(bucket)
    manifest = read(f'content/releases/{identifier}/manifest.json')
    if not manifest or digest(manifest) != grant['manifestSha256']:
        raise ValueError('historical grant does not match its manifest')
    resolver = SharedMediaResolver(read, identifier, manifest)
    return {item['sha256'] for item in resolver.all_records().values()}


def retire(bucket, region, *, expected_plan=None):
    pointers = baseline(bucket, region)
    policy, etag = review.read_revocations(bucket, region)
    row, _ = review.read(bucket, region)
    if not row or not row['summary'].get('allowlist') or row.get('operation') or policy.get('pendingWithdrawal'):
        raise ValueError('finish migration and outstanding publication first')
    visibility = bucket.get(f'content/reviews/{region}/visibility.json')
    visible = json.loads(visibility[0]) if visibility else {}
    epoch = visible['epoch'] if visibility else None
    if ((visibility and not RELEASE.fullmatch(epoch)) or
            (visible.get('previousEpoch') is not None and not RELEASE.fullmatch(visible['previousEpoch']))):
        raise ValueError('invalid visibility record')
    grants = {g['releaseId']: g for g in regional_grants(bucket, region)}
    listed = review.revoked_releases(policy)
    active = {key for key, g in grants.items() if g.get('epoch') == epoch}
    for name in ('pointer', 'previousPointer'):
        pointer = pointers[name]
        if not pointer:
            raise ValueError('missing public baseline')
        key = pointer['manifest'].split('/')[3]
        if key not in active or key in listed or grants[key]['manifestSha256'] != pointer['sha256']:
            raise ValueError('current or previous grant is not independently publishable')

    # A release denial alone still permits shared media. Preserve all bytes
    # already served by the current generation and by precise withdrawals.
    retired = set(grants) - active
    covered = {key for key in set(policy['releases']) & retired if 'previousEpoch' in visible
               and grants[key].get('epoch') == visible['previousEpoch']}
    permitted, historical = set(), set()
    with ThreadPoolExecutor(max_workers=4) as pool:
        for key, hashes in zip(grants, pool.map(lambda g: media_hashes(bucket, g), grants.values())):
            if key in active or key in covered:
                permitted.update(hashes)
            else:
                historical.update(hashes)
    releases = retired - listed
    blobs = historical - permitted - set(policy['blobs'])
    plan = digest(canonical([region, sorted(releases), sorted(blobs)]))
    if expected_plan is not None and expected_plan != plan:
        raise ValueError('migration plan changed; repeat dry run')
    if expected_plan is not None and (releases or blobs):
        # Only precise withdrawals can bypass the previous generation's path check.
        legacy = set(policy.get('legacyReleases', ())) | releases
        review.save_revocations(bucket, policy, etag, legacyReleases=sorted(legacy),
                                blobs=sorted(set(policy['blobs']) | blobs))
    return {'region': region, 'grants': len(grants), 'legacy': len(retired), 'addReleases': len(releases),
            'addBlobs': len(blobs), 'planSha256': plan,
            'status': 'applied' if expected_plan is not None else 'planned'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--region', choices=('global', 'jp'), required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--apply', metavar='PLAN_SHA256')
    args = parser.parse_args()
    try:
        print(json.dumps(retire(S3Bucket.from_environment(4), args.region, expected_plan=args.apply)))
    except Exception as error:
        print(json.dumps({'status': 'failed', 'errorType': type(error).__name__}))
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
