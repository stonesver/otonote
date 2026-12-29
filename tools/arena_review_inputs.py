"""Load an optional pinned private Arena review into a normal content build."""
import argparse
import base64
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import tempfile

from tools.arena_content import (GLOBAL_REVIEW_RELEASE, SERVERS, TABLES, ReviewRenewalRequired,
                                 build_arena_content, table_change)
from tools.growth_login import GameClient, BOOTSTRAP, LOGIN_SERVICE, string
from tools.ranking_regions import CDN, fetch_manifest, server_cdn
from tools.r2_content import S3Bucket,SHA256,canonical,digest
from tools.recompute_published_rankings import unpack_arena_review_bundle

LIMIT=16*1024**2


def fetch_master_table(cdn, version, name, entry, *, server='global-hmt'):
    """Fetch one reviewed file against the agreed regional manifest."""
    from analysis.crypto.decrypt_master import DEFAULT_IV, DEFAULT_KEY, DEFAULT_SALT, decrypt_master_file
    from tools.global_remote_sync import acquire

    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder) / name
        target = source.with_suffix('.json')
        acquire(f'{cdn}/master/{version}/{name}', source, entry['byteSize'], entry['sha256'],
                allowed_hosts=CDN[server][1])
        decrypt_master_file(source, target, salt=DEFAULT_SALT, key=DEFAULT_KEY, iv=DEFAULT_IV)
        return target.read_bytes()


def fetch_master_text(cdn, version, entry):
    return fetch_master_table(cdn, version, 'MasterText.bin', entry)


def renew_text(path, review, referenced, raw):
    rows = [row for row in json.loads(raw)['_allData'] if row['_id'] in referenced]
    if (len(rows) != len(referenced) or len({r['_id'] for r in rows}) != len(referenced)
            or any(canonical(r) != canonical(referenced[r['_id']]) for r in rows)):
        raise ReviewRenewalRequired('referenced Arena text changed', 'referenced_text_changed',
                                    changes={'MasterText': 'referenced_text_changed'})
    # Narrow an overinclusive old allowlist. Never admit a new translation ID.
    spec = review['tables']['MasterText']
    spec['publishedIds'] = [key for key in spec['publishedIds'] if key in referenced]
    spec['sha256'] = digest(raw)
    for binding in review['serverMasters'].values():
        binding['tables']['MasterText'] = spec['sha256']
    (path.parent / 'MasterText.json').write_bytes(raw)


def renew_unchanged_review(path, *, changes=None, snapshot=None):
    """Rebind a private copy only when reviewed data and referenced texts match.

    The client digest stays fixed and the public scope cannot expand. The
    compiler still checks its actual client and hashes its decoded tables.
    """
    if changes is None:
        changes = {}
    value = json.loads(path.read_bytes())
    identity = GLOBAL_REVIEW_RELEASE.fullmatch(str(value.get('sourceReleaseId', '')))
    scopes = SERVERS['global']
    bindings = value.get('serverMasters', {})
    if (value.get('region') != 'global' or not identity
            or identity[1] != value.get('masterVersion') or not value.get('tables') or not set(value['tables']) <= set(TABLES)
            or set(value.get('serverScopes', [])) != scopes or set(bindings) != scopes
            or bindings['global-hmt'].get('version') != identity[1]):
        raise ReviewRenewalRequired('complete Global regional bindings are required', 'regional_bindings')
    # Verify the pinned bundle's decoded files and full regional hash coverage.
    referenced = {}
    try:
        build_arena_content(path.parent, value['sourceReleaseId'], 'global', review=value,
                            referenced_texts=referenced)
    except ReviewRenewalRequired:
        raise
    except (KeyError, TypeError, ValueError, OSError):
        raise ReviewRenewalRequired('invalid pinned Arena review', 'review_binding') from None
    versions, cdns = {}, {}
    names = tuple(name + '.bin' for name in value['tables'])
    try:
        for server in sorted(scopes):
            game = GameClient(server_id=server)
            host = game.discover()
            versions[server] = string(game._public_rpc(host, 'app.masterdata.MasterdataService/Version'), 1)
            if not re.fullmatch('[a-f0-9]{32}', versions[server]):
                raise ReviewRenewalRequired('invalid observed Master version', 'regional_verification')
            cdns[server] = server_cdn(game._public_rpc(BOOTSTRAP, LOGIN_SERVICE + 'GetServerList'), server)
        if all(versions[s] == bindings[s]['version'] for s in scopes):
            return value, 'unchanged'
        reference = None
        changed = set()
        for server in sorted(scopes):
            previous = fetch_manifest(cdns[server], bindings[server]['version'], tables=names)
            current = (previous if versions[server] == bindings[server]['version'] else
                       fetch_manifest(cdns[server], versions[server], tables=names))
            if reference is not None and current != reference:
                differences = {name[:-4]: 'regional_mismatch' for name in names if current[name] != reference[name]}
                raise ReviewRenewalRequired('reviewed tables changed across regions', 'regional_mismatch',
                                            changes=differences)
            changed.update(name for name in names if previous[name] != current[name])
            reference = current
        # No file is fetched before agreement. Keep the original full-table
        # pins for non-text data, including unapproved rows and unknown fields.
        cdn, version = cdns['global-hmt'], versions['global-hmt']
        files = {}
        for name in sorted(changed - {'MasterText.bin'}):
            raw = fetch_master_table(cdn, version, name, reference[name])
            previous = (path.parent / (name[:-4] + '.json')).read_bytes()
            changes[name[:-4]] = table_change(previous, raw)
            if snapshot is not None and raw != previous:
                files[name[:-4] + '.json'] = base64.b64encode(raw).decode('ascii')
        pending = {k:v for k,v in changes.items() if v != 'encoding_only'}
        text = None
        if 'MasterText.bin' in changed and (not pending or snapshot is not None):
            text = fetch_master_text(cdn, version, reference['MasterText.bin'])
            if snapshot is not None:
                files['MasterText.json'] = base64.b64encode(text).decode('ascii')
        if snapshot is not None and files:
            snapshot.update(versions=versions, manifest=reference, files=files)
        if pending:
            raise ReviewRenewalRequired('reviewed tables changed', next(iter(pending.values())), changes=pending)
        if text is not None:
            renew_text(path, value, referenced, text)
            changes['MasterText'] = 'unreferenced_text'
    except ReviewRenewalRequired:
        raise
    except Exception:
        raise ReviewRenewalRequired('regional Master verification failed', 'regional_verification') from None
    # Retain the reviewed client APK suffix.
    release = value['sourceReleaseId']
    renewed = dict(value, renewedFrom=value.get('renewedFrom', release),
        sourceReleaseId=release[:identity.start(1)] + versions['global-hmt'] + release[identity.end(1):],
        masterVersion=versions['global-hmt'],
        serverMasters={s: dict(bindings[s], version=versions[s]) for s in sorted(scopes)},
        observedAt=datetime.now(timezone.utc).isoformat())
    return renewed, 'renewed'


def preserve_snapshot(bucket, run_id, attempt, expected, snapshot):
    """Keep private comparison inputs separate from approvable review bundles."""
    key = f'diagnostics/global/{int(run_id)}/{int(attempt)}/arena-changes.json'
    raw = canonical(dict(schemaVersion=1, previousBundleSha256=expected, **snapshot))
    if len(raw) > LIMIT:
        raise ValueError('Arena comparison exceeds size limit')
    bucket.put_new(key, raw, content_type='application/json', cache_control='no-store', sha256=digest(raw))
    saved = bucket.get(key)
    if not saved or saved[0] != raw:
        raise ValueError('Arena comparison readback mismatch')


def prepare(root,expected,bucket,github_env,*,region='global',renew_unchanged=False, snapshot=None):
    root=Path(root).resolve(strict=True)
    if not SHA256.fullmatch(expected):raise ReviewRenewalRequired('invalid Arena review bundle digest')
    response=bucket.client.get_object(Bucket=bucket.bucket,Key='state/objects/'+expected)
    body=response['Body']
    try:
        if response.get('ContentLength',0)>LIMIT:raise ReviewRenewalRequired('Arena input exceeds bounds')
        raw=body.read(LIMIT+1)
    finally:body.close()
    parent=root/'output';parent.mkdir(exist_ok=True)
    # A fresh, private input directory never overwrites restored sources or checkpoints.
    stage=Path(tempfile.mkdtemp(prefix='arena-review-',dir=parent))
    try:
        review, sha = unpack_arena_review_bundle(raw, expected, stage/'input')
    except (KeyError, TypeError, ValueError):
        raise ReviewRenewalRequired('invalid pinned Arena bundle') from None
    if json.loads(review.read_bytes()).get('region') != region:
        raise ReviewRenewalRequired('review belongs to a different region')
    renewal = 'not_requested'
    changes = {}
    if renew_unchanged:
        value, renewal = renew_unchanged_review(review, changes=changes, snapshot=snapshot)
        if renewal == 'renewed':
            review_raw = canonical(value)
            review.write_bytes(review_raw)
            sha = digest(review_raw)
    relative=review.relative_to(root).as_posix()
    with Path(github_env).open('a') as stream:
        stream.write('OURNOTES_ARENA_REVIEW_PATH='+relative+'\nOURNOTES_ARENA_REVIEW_SHA256='+sha+'\n')
    return dict(status='verified_private_arena_input',bundleSha256=expected,renewal=renewal,
                changes=changes, pending=['client_identity', 'client_behavior'] if renew_unchanged else [])


def main():
    import os
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--region', choices=('global', 'jp'), default='global')
    p.add_argument('--root',type=Path,required=True);p.add_argument('--bundle-sha256',required=True)
    p.add_argument('--github-env',type=Path,required=True)
    p.add_argument('--renew-unchanged',action='store_true',help='verify and rebind unchanged Global Arena data')
    p.add_argument('--save-changes',action='store_true',help='retain blocked table changes in private diagnostics')
    args=p.parse_args()
    snapshot = {} if args.save_changes else None
    try:
        bucket=S3Bucket.from_environment();bucket.bucket=os.environ['R2_PRIVATE_BUCKET']
        print(json.dumps(prepare(args.root,args.bundle_sha256,bucket,args.github_env,
                                 region=args.region, renew_unchanged=args.renew_unchanged, snapshot=snapshot)))
    except Exception as error:
        from tools.client_compatibility import blocked_result
        result = blocked_result(args.region, error)
        if snapshot and isinstance(error, ReviewRenewalRequired) and error.changes:
            try:
                preserve_snapshot(bucket, os.environ['GITHUB_RUN_ID'], os.environ['GITHUB_RUN_ATTEMPT'],
                                  args.bundle_sha256, snapshot)
                result['comparisonSaved'] = True
            except Exception:
                result['comparisonSaved'] = False
        print(json.dumps(result))
        return 1
    return 0


if __name__=='__main__':raise SystemExit(main())
