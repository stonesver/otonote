"""Batch publication decisions. Game configuration dates never grant access.

Actions is the sole writer; every writer uses the existing per-region lock.
The dashboard sends decisions to Actions and observes this private state.
"""
import argparse
import json
import math
import re
import time
from pathlib import Path
import tempfile

from tools.r2_content import S3Bucket, RELEASE, SHA256, canonical, digest, pointer_key
from tools.materialize_r2_content import parse_pointer

POLICY_KEY = 'content/reviews/policy.json'
POLICY = {'schemaVersion': 1, 'enabled': True}
SCOPES = {'global': ['global-hmt', 'global-kr', 'global-en'], 'jp': ['jp']}

class MissingCompileBundleRunFullProduction(ValueError):
    """Safe error type for Actions summaries that omit exception messages."""


def enabled(bucket):
    item = bucket.get(POLICY_KEY)
    if item is None:
        return False
    if json.loads(item[0]) != POLICY:
        raise ValueError('invalid publication review policy')
    return True


def review_key(region):
    pointer_key(region)
    return f'content/reviews/{region}/current.json'


def allowlist_key(region):
    pointer_key(region)
    return f'content/reviews/{region}/allowlist.json'


def read_allowlist(bucket, region):
    item = bucket.get(allowlist_key(region))
    if item is None:
        return None, None
    value = json.loads(item[0])
    if (value['schemaVersion'], value['region']) != (1, region):
        raise ValueError('allowlist edition mismatch')
    return value, item[1]


def save_allowlist(bucket, value, etag):
    bucket.replace(allowlist_key(value['region']), canonical(value), etag,
                   content_type='application/json', cache_control='no-store')


def migrate_allowlist(bucket, region):
    """Seed once from the verified active pointer, never from a shadow candidate."""
    from tools.item_publication import remote_items
    existing, _ = read_allowlist(bucket, region)
    if existing is not None:
        return {'status': 'unchanged'}
    if not enabled(bucket):
        raise ValueError('enable publication review before migration')
    row, _ = read(bucket, region)
    if row and (row.get('operation') or row['status'] == 'scheduled' or row.get('remaining') == 'scheduled'
                or any(r['state'] == 'withdrawing' for r in row['summary'].get('items', {}).values())):
        raise ValueError('finish outstanding decisions before migration')
    current = bucket.get(pointer_key(region))
    pointer = parse_pointer(current[0], region)[0] if current else None
    now = int(time.time())
    entities = {key: {'status': 'approved', 'approvedAt': now}
                for key in (remote_items(bucket, pointer, region) if pointer else {})}
    for key in (row or {}).get('coverHolds', {}):
        entities.setdefault(key, {'status': 'revoked'})['holdCoverSticker'] = True
    save_allowlist(bucket, {'schemaVersion': 1, 'region': region, 'revision': 1,
                            'updatedAt': now, 'entities': entities, 'globalOverrides': {}}, None)
    return {'status': 'migrated'}


def access_key(identifier):
    if not RELEASE.fullmatch(identifier):
        raise ValueError('invalid release identity')
    return f'content/access/{identifier}.json'


def grant(bucket, pointer, region, *, token=None):
    identifier = pointer['manifest'].split('/')[3]
    value = canonical({'schemaVersion': 1, 'releaseId': identifier,
                       'region': region, 'manifestSha256': pointer['sha256']})
    if token is not None:
        value = canonical({**json.loads(value), 'epoch': token})
    key = access_key(identifier)
    bucket.put_new(key, value, content_type='application/json', cache_control='no-store', sha256=digest(value))
    if bucket.get(key)[0] != value:
        raise ValueError('public access identity mismatch')


def has_access(bucket, pointer, region):
    identifier = pointer['manifest'].split('/')[3]
    item = bucket.get(access_key(identifier))
    if item is None:
        return False
    from tools.item_publication import epoch
    record = json.loads(item[0])
    token = record.pop('epoch', None)
    if token != epoch(bucket, region) or identifier in read_revocations(bucket, region)[0]['releases']:
        return False
    return record == {'schemaVersion': 1, 'releaseId': identifier, 'region': region, 'manifestSha256': pointer['sha256']}


def read(bucket, region):
    item = bucket.get(review_key(region))
    if item is None:
        return None, None
    if len(item[0]) > 1024 * 1024:
        raise ValueError('oversized publication review')
    value = json.loads(item[0])
    if (value.get('schemaVersion') != 1 or value.get('region') != region
            or not RELEASE.fullmatch(value.get('releaseId', ''))
            or not SHA256.fullmatch(value.get('manifestSha256', ''))
            or type(value.get('revision')) is not int or value['revision'] < 1
            or value.get('status') not in {'pending', 'scheduled', 'held', 'published', 'stale'}):
        raise ValueError('invalid publication review')
    return value, item[1]


def save(bucket, region, value, etag):
    raw = canonical(value)
    if len(raw) > 1024 * 1024:
        raise ValueError('oversized publication review')
    bucket.replace(review_key(region), raw, etag,
                   content_type='application/json', cache_control='no-store')
    return value


def summary(bucket, release, manifest, previous):
    """A bounded private diff, never copied to public workflow summaries."""
    before = {}
    if previous:
        old = bucket.get(previous['manifest'].lstrip('/'))
        if old is None or digest(old[0]) != previous['sha256']:
            raise ValueError('previous manifest unavailable for review')
        before = json.loads(old[0])
    def records(value):
        return value.get('locales', {}).get('zh-CN', {}).get('files', {})
    old_records, new_records = records(before), records(manifest)
    changed = [name for name, spec in new_records.items()
               if spec.get('sha256') != old_records.get(name, {}).get('sha256')]
    result = {'changedProjectionCount': len(changed), 'changedProjections': changed[:50], 'entities': []}
    name = 'projection/catalog.json'
    spec = new_records.get(name)
    if not spec:
        return result
    current = json.loads((release / spec['path']).read_bytes())
    old_catalog = {}
    if name in old_records:
        spec = old_records[name]
        old = bucket.get(before['root'].lstrip('/') + spec['path'])
        if old is None or digest(old[0]) != spec['sha256']:
            raise ValueError('previous catalog unavailable for review')
        old_catalog = json.loads(old[0])
    for kind in ('bands', 'characters', 'memberCards', 'supportCards', 'musicTracks'):
        old_rows = {str(row['id']): row for row in old_catalog.get(kind, [])}
        added = [row for row in current.get(kind, []) if str(row['id']) not in old_rows]
        result['entities'].append({'kind': kind, 'added': len(added),
            'names': [str(row.get('displayName') or row.get('title') or row.get('name') or row['id'])[:160]
                      for row in added[:20]]})
    return result


def add_review_relations(items, master, events):
    """Keep dependent sticker and mission IDs in the private confirmation dialog."""
    from collections import defaultdict
    from tools.master_filter import MISSION_TABLES

    def rows(name):
        path = master / f'Master{name}.json'
        return json.loads(path.read_bytes())['_allData'] if path.is_file() else []

    def owners(row):
        fields = {'_eventId': 'event', '_memberCardId': 'member-card', '_supportCardId': 'support-card',
                  '_musicId': 'music', '_liveMusicId': 'music', '_episodeId': 'story-entry-main'}
        result = {f'{prefix}-{row[field]}' for field, prefix in fields.items() if row.get(field)}
        kind = {2: 'member-card', 3: 'support-card', 8: 'music'}.get(row.get('_resourceType'))
        if kind:
            result.add(f'{kind}-{row["_resourceId"]}')
        return result

    jackets = defaultdict(set)
    for song in rows('LiveMusic'):
        if song.get('_jacketAssetName'):
            jackets['Image/Jacket/' + song['_jacketAssetName']].add(f'music-{song["_id"]}')
    relations = defaultdict(set)
    sticker_types = {9: 'Stamp', 17: 'Degree'}

    def sticker_rewards(value):
        if isinstance(value, list):
            for item in value:
                yield from sticker_rewards(item)
        elif isinstance(value, dict):
            table = sticker_types.get(value.get('resourceType'))
            if table and value.get('resourceId'):
                yield f'贴纸 {table}-{value["resourceId"]}'
            for item in value.values():
                if isinstance(item, (dict, list)):
                    yield from sticker_rewards(item)

    sticker_owners = {}
    for table, field, kind in [('Degree', '_imagePath', 17), ('Stamp', '_stampAsset', 9)]:
        for sticker in rows(table):
            linked = jackets.get(sticker.get(field), set())
            sticker_owners[kind, sticker['_id']] = linked
            for key in linked:
                relations[key].add(f'贴纸 {table}-{sticker["_id"]}')
    rewards = {r['_id']: owners(r) | sticker_owners.get((r.get('_resourceType'), r.get('_resourceId')), set())
               for r in rows('MissionReward')}
    groups = {r['_id']: r.get('_completeRewardIds', []) for r in rows('LimitedMissionGroup')}
    chapters = defaultdict(set)
    for ep in rows('StoryEpisode'):
        chapters[ep.get('_chapterId')].add(f'story-entry-main-{ep["_id"]}')
    passes = {r['_id']: r.get('_eventId') for r in rows('SeasonPass')}
    for event in events:
        event_id = event['id']
        relations[f'event-{event_id}'].update(sticker_rewards(event))
        for season in event.get('related', {}).get('passes', []):
            passes[season['id']] = event_id
    reward_stickers = {r['_id']: f'贴纸 {sticker_types[r["_resourceType"]]}-{r["_resourceId"]}'
                       for r in rows('MissionReward') if r.get('_resourceType') in sticker_types}
    for table in MISSION_TABLES:
        for mission in rows(table):
            linked = owners(mission)
            if mission.get('_storyChapterId'):
                linked.update(chapters[mission['_storyChapterId']])
            if passes.get(mission.get('_seasonPassId')):
                linked.add(f'event-{passes[mission["_seasonPassId"]]}')
            reward_ids = [*mission.get('_missionRewardIds', []), *groups.get(mission.get('_limitedMissionGroupId'), [])]
            for reward in reward_ids:
                linked.update(rewards.get(reward, ()))
            for key in linked:
                relations[key].add(f'任务 {table}-{mission["_id"]}')
                relations[key].update(reward_stickers[i] for i in reward_ids if i in reward_stickers)
    for key in items.keys() & relations.keys():
        items[key]['dependencies'] = sorted(relations[key])


def register_allowlist(bucket, row, items, release, manifest, inventory_records, allowlist, allow_etag, private):
    from tools.compile_bundle import unpack
    from tools.item_publication import inventory, remote_items, save_signatures, seed_signatures
    from tools.review_snapshot import item_signatures, load
    region, pointer, previous = row['region'], row['candidate'], row['public']
    with tempfile.TemporaryDirectory() as temp:
        bundle = Path(temp) / 'inputs'
        try:
            meta = unpack(private, region, row['publication'], bundle)
        except (FileNotFoundError, ValueError) as exc:
            raise MissingCompileBundleRunFullProduction('私有原料包缺失或校验失败，请通过完整生产管线重新登记。') from exc
        if meta['candidateReleaseId'] != row['releaseId']:
            raise ValueError('sealed bundle belongs to a different candidate')
        events = load(release / 'zh-CN/game-modes.json', {}).get('events', {}).get('records', [])
        add_review_relations(items, bundle / 'master', events)
    existing = remote_items(bucket, previous, region) if previous else {}
    sigs = item_signatures(release, manifest, inventory_records or {})
    save_signatures(bucket, region, pointer, sigs)
    public_sigs = seed_signatures(bucket, region, previous) if previous else {}
    entries = allowlist['entities']
    review = inventory(items, existing)
    for key, item in review.items():
        entry = entries.setdefault(key, {'status': 'pending'})
        if entry.get('holdCoverSticker'):
            item['holdCoverSticker'] = True
        if entry['status'] == 'approved':
            if key not in items:
                item.update(state='held', update=True)
                continue
            changed = entry.get('signature', public_sigs.get(key)) != sigs[key]
            item.update(state='pending' if changed else 'published', update=changed)
            if changed and entry.get('decision') == 'held':
                item['state'] = 'held'
        elif entry['status'] in ('held', 'revoked'):
            item['state'] = 'held'
        if entry.get('decision', entry['status']) == 'scheduled':
            if entry.get('scheduledSignature') == sigs.get(key) and key in items:
                item.update(state='scheduled', at=entry['publishAt'])
            else:
                if entry['status'] == 'scheduled':
                    entry['status'] = 'pending'
                for field in ('decision', 'publishAt', 'scheduledSignature'):
                    entry.pop(field, None)
    row['summary']['items'] = review
    row['summary']['allowlist'] = True
    row['candidateItems'] = sorted(items)
    if row['summary']['changedProjections']:
        row['remaining'] = 'pending'
    allowlist.update(revision=allowlist['revision'] + 1, updatedAt=int(row['updatedAt']))
    row['allowlistRevision'] = allowlist['revision']
    save_allowlist(bucket, allowlist, allow_etag)
    allowlist_timing(row)


def allowlist_timing(row):
    from tools.item_publication import timing
    timing(row)
    if row['status'] == 'published' and row.get('remaining') == 'pending':
        row['status'] = 'pending'


def register(bucket, region, publication, release, raw, manifest, inventory_records=None, *, private_bucket=None):
    if not enabled(bucket):
        return
    pointer, identifier = parse_pointer(raw, region)
    old, etag = read(bucket, region)
    allowlist, allow_etag = read_allowlist(bucket, region)
    if allowlist is not None:
        from tools.compile_bundle import bundle_key
        from tools.r2_state import PrivateS3Bucket
        private_bucket = private_bucket or PrivateS3Bucket.from_environment()
        key = bundle_key(region, publication)
        saved = private_bucket.read_small(key + '.json')
        receipt = json.loads(saved[0]) if saved else None
        if not receipt:
            raise MissingCompileBundleRunFullProduction('缺少私有原料包，请通过完整生产管线重新登记候选。')
    same_model = old and bool(old['summary'].get('allowlist')) == (allowlist is not None)
    if same_model and old['releaseId'] == identifier and old['manifestSha256'] == pointer['sha256'] and old['status'] != 'stale':
        if allowlist is not None and not private_bucket.verify_file(key, receipt['sha256'], receipt['bytes']):
            raise MissingCompileBundleRunFullProduction('私有原料包缺失或校验失败，请通过完整生产管线重新登记。')
        return old  # A repeated production run must not reset a hold or scheduled decision.
    if old and ('operation' in old or old.get('remaining') == 'scheduled' or any(
            v['state'] == 'withdrawing' for v in old.get('summary', {}).get('items', {}).values())):
        raise ValueError('finish the outstanding item publication before replacing its candidate')
    current = bucket.get(pointer_key(region))
    previous = json.loads(current[0]) if current else None
    value = {'schemaVersion': 1, 'region': region, 'serverScopes': SCOPES[region],
             'publication': publication, 'releaseId': identifier, 'manifestSha256': pointer['sha256'],
             'contentReleaseId': pointer['contentReleaseId'], 'revision': (old['revision'] if old else 0) + 1,
             'status': 'published' if has_access(bucket, pointer, region) else 'pending',
             'publishAt': None, 'updatedAt': time.time(),
             'summary': summary(bucket, release, manifest, previous)}
    from tools.review_snapshot import directory_items, item_signatures
    from tools.item_publication import remote_items, inventory
    items = directory_items(release)
    if allowlist is not None:
        value.update(candidate=pointer, public=previous)
        register_allowlist(bucket, value, items, release, manifest, inventory_records, allowlist, allow_etag, private_bucket)
        return save(bucket, region, value, etag)
    if items or old and 'candidate' in old:
        existing = remote_items(bucket, previous, region) if previous else {}
        from tools.item_publication import save_signatures, load_signatures
        candidate_sigs = item_signatures(release, manifest, inventory_records or {})
        save_signatures(bucket, region, pointer, candidate_sigs)
        previous_sigs = load_signatures(bucket, region, previous) if previous else {}
        value.update(remaining='pending', candidate=pointer, public=previous, candidateItems=sorted(items),
                     anchor=old.get('anchor') if old and old.get('anchor') else previous)
        value['summary']['items'] = inventory(items, existing)
        for key, item in value['summary']['items'].items():
            if item['visible'] and key in candidate_sigs and previous_sigs.get(key) == candidate_sigs[key]:
                item['state'] = 'published'
        if old:
            if old.get('coverHolds'):
                value['coverHolds'] = old['coverHolds']
            for key, prior in old.get('summary', {}).get('items', {}).items():
                if (prior['state'] == 'held' or key in old.get('coverHolds', {})) and key not in value['summary']['items']:
                    value['summary']['items'][key] = {**prior, 'visible': False, 'state': 'held'}
            for key, item in value['summary']['items'].items():
                prior = old.get('summary', {}).get('items', {}).get(key, {})
                if 'groups' in prior and item['visible'] and item['kind'] != 'events':
                    item['groups'] = [g for g in prior['groups'] if g in item['events']]
                if prior.get('state') == 'held':
                    item['state'] = 'held'
        from tools.item_publication import timing
        timing(value)
    return save(bucket, region, value, etag)


def authorize(bucket, pointer, region, *, now=None, write=False):
    """Used at the common final promotion boundary, including recovery paths."""
    if not enabled(bucket) or has_access(bucket, pointer, region):
        return True
    if read_allowlist(bucket, region)[0] is not None:
        return False
    value, _ = read(bucket, region)
    if value and 'candidate' in value:
        return False  # Item decisions authorize only separately sealed views.
    epoch = time.time() if now is None else now
    allowed = (value is not None and value['releaseId'] == pointer['manifest'].split('/')[3]
               and value['manifestSha256'] == pointer['sha256'] and value['status'] == 'scheduled'
               and type(value.get('publishAt')) in (int, float) and value['publishAt'] <= epoch)
    if allowed and write:
        grant(bucket, pointer, region)
    return allowed


def pending_matches(bucket, region, pointer, current_sha):
    """Reuse an unchanged prepared batch while its original public baseline holds."""
    if not enabled(bucket):
        return False
    value, _ = read(bucket, region)
    if (not value or value['status'] == 'stale'
            or value['releaseId'] != pointer['manifest'].split('/')[3]
            or value['manifestSha256'] != pointer['sha256']):
        return False
    if read_allowlist(bucket, region)[0] is not None and not value['summary'].get('allowlist'):
        return False
    if 'candidate' in value:
        active = bucket.get(pointer_key(region))
        return bool(active and digest(active[0]) == current_sha and json.loads(active[0]) == value.get('public'))
    if value['status'] not in {'pending', 'scheduled', 'held'}:
        return False
    from tools.r2_publication import publication_key
    item = bucket.get(publication_key(region, value['publication']))
    if item is None:
        return False
    record = json.loads(item[0])
    return record['expectedCurrent'] == current_sha and json.loads(record['pointer']) == pointer


def queue_allowlist(bucket, row, etag, action, keys, stamp):
    allowlist, _ = read_allowlist(bucket, row['region'])
    if allowlist['revision'] != row['allowlistRevision']:
        raise ValueError('finish registering the newer candidate before deciding')
    current = bucket.get(pointer_key(row['region']))
    if (json.loads(current[0]) if current else None) != row['public']:
        raise ValueError('public baseline changed; register a fresh candidate')
    row['revision'] += 1
    row['updatedAt'] = time.time()
    row['operation'] = {'action': action, 'keys': sorted(keys), 'at': stamp,
                        'allowRevision': allowlist['revision'],
                        'before': {k: allowlist['entities'][k] for k in keys},
                        'id': f"{row['publication']}-{row['revision']}-{action}"}
    row['summary']['processing'] = True
    allowlist_timing(row)
    return save(bucket, row['region'], row, etag)


def decide_allowlist(bucket, row, etag, action, target, stamp, early, updates, now):
    from backend.admin.publications import decision_keys, validated_release_keys
    if row.get('operation'):
        raise ValueError('finish the outstanding publication first')
    if not target:
        raise ValueError('select review items')
    items = row['summary']['items']
    if target == 'recompile-approved':
        # Rebuild derived data after a compiler update without selecting any entities.
        if action != 'publish' or row['status'] != 'published' or row.get('remaining') != 'published':
            raise ValueError('recompilation requires a fully published batch')
        return queue_allowlist(bucket, row, etag, action, [], stamp)
    keys = validated_release_keys(row, action, target, early, updates, now)
    if action in ('publish', 'schedule'):
        keys = {k for k in keys if items[k]['state'] != 'published'}
        if keys - set(row['candidateItems']):
            raise ValueError('selected item missing from candidate')
    elif action == 'hold':
        keys = {k for k in decision_keys(row, target) if items[k]['state'] != 'published'}
    elif action == 'withdraw':
        keys = {k for k in keys if items[k]['visible']}
    elif action in ('withdraw-cover', 'allow-cover'):
        if len(keys) != 1 or not next(iter(keys)).startswith('music-'):
            raise ValueError('select an individual song')
        key, = keys
        entry = read_allowlist(bucket, row['region'])[0]['entities'][key]
        if action == 'allow-cover' and not entry.get('holdCoverSticker'):
            raise ValueError('the selected song has no cover hold')
        if action == 'withdraw-cover' and (items[key]['visible'] or items[key]['state'] != 'held'):
            raise ValueError('select a previously withdrawn individual song')
    else:
        raise ValueError('unsupported allowlist decision')
    if not keys and target != 'remaining':
        raise ValueError('no applicable review items')
    return queue_allowlist(bucket, row, etag, action, keys, stamp)


def read_revocations(bucket, region):
    from tools.r2_content import check_public_path
    key = f'content/reviews/{region}/revoked.json'
    saved = bucket.get(key)
    if not saved:
        return {'schemaVersion': 1, 'region': region, 'blobs': [], 'paths': [], 'releases': []}, None
    value = json.loads(saved[0])
    if (type(value['schemaVersion']) is not int or value['schemaVersion'] != 1 or value['region'] != region
            or type(value['updatedAt']) is not int or value['updatedAt'] <= 0
            or not all(isinstance(value[k], list) for k in ('blobs', 'paths', 'releases'))
            or not all(SHA256.fullmatch(h) for h in value['blobs'])
            or not all(RELEASE.fullmatch(r) for r in value['releases'])):
        raise ValueError('invalid revocation policy')
    for path in value['paths']:
        check_public_path(path)
    return value, saved[1]


def save_revocations(bucket, value, etag, **changes):
    updated = {**value, **changes}
    if updated.get('pendingWithdrawal') is None:
        updated.pop('pendingWithdrawal', None)
    if updated != value:
        updated['updatedAt'] = int(time.time())
        bucket.replace(f"content/reviews/{value['region']}/revoked.json", canonical(updated), etag,
                       content_type='application/json', cache_control='no-store')
    return updated.get('updatedAt', 0)


def snapshot_inventory(bucket, region, pointer):
    from tools.materialize_r2_content import parse_manifest, required_records
    from tools.r2_shared_media import SharedMediaResolver, _control
    identifier = pointer['manifest'].split('/')[3]
    control = _control(bucket)
    raw = control(pointer['manifest'].lstrip('/'))
    manifest = parse_manifest(raw, pointer, identifier, region)
    resolver = SharedMediaResolver(control, identifier, raw)
    return set(required_records(manifest)), resolver


def revoke_withdrawn_files(bucket, region, pointer, clean_direct, clean_media, operation_id):
    from tools.cf_purge import purge_files
    declared, resolver = snapshot_inventory(bucket, region, pointer)
    media = resolver.all_records()
    policy, etag = read_revocations(bucket, region)
    pending = policy.get('pendingWithdrawal')
    if pending is None:
        permitted = {record['sha256'] for record in clean_media.values()}
        blobs = {record['sha256'] for record in media.values()} - permitted - set(policy['blobs'])
        details = {name for name in declared.difference(clean_direct, policy['paths'])
                   if re.fullmatch(r'(en|zh-CN)/(music-charts|story-text|database-shards/[^/]+)/[^/]+\.json', name)}
        if not blobs and not details:
            return
        # Commit the purge delta with the denies so a lost response can be replayed.
        pending = {'id': operation_id, 'blobs': sorted(blobs), 'paths': sorted(details)}
        save_revocations(bucket, policy, etag, pendingWithdrawal=pending, blobs=sorted(set(policy['blobs']) | blobs),
                         paths=sorted(set(policy['paths']) | details))
    elif pending['id'] != operation_id:
        raise ValueError('finish the outstanding withdrawal')
    blobs = set(pending['blobs'])
    paths = set(pending['paths']) | {name for name, record in media.items() if record['sha256'] in blobs}
    root = pointer['manifest'].removesuffix('manifest.json')
    purge_files([root + name for name in sorted(paths)])


def revoke_replaced_release(bucket, region, pointer):
    from tools.cf_purge import purge_files
    identifier = pointer['manifest'].split('/')[3]
    policy, etag = read_revocations(bucket, region)
    save_revocations(bucket, policy, etag, releases=sorted(set(policy['releases']) | {identifier}), pendingWithdrawal=None)
    root = f'content/releases/{identifier}/'
    # Repeat the purge even if the deny was saved on a previous attempt.
    purge_files(['/' + key for key in sorted(bucket.list_identities(root))])


def restore_references(bucket, region, pointer):
    policy, etag = read_revocations(bucket, region)
    if etag is None:
        return
    stamp = policy['updatedAt']
    if policy['blobs'] or policy['paths']:
        direct, resolver = snapshot_inventory(bucket, region, pointer)
        if resolver.descriptor is None:
            raise ValueError('missing authorized snapshot media descriptor')
        media = resolver.all_records()
        stamp = save_revocations(bucket, policy, etag, paths=sorted(set(policy['paths']) - direct),
                                 blobs=sorted(set(policy['blobs']) - {r['sha256'] for r in media.values()}))
    # A Worker can still hold the previous deny list for five seconds. The
    # persisted timestamp also covers retries after an unseal and before CAS.
    remaining = stamp + 1 + 5 - time.time()
    if remaining > 0:
        time.sleep(min(remaining, 6))


def withdrawal_effective(bucket, row):
    identity = row['operation']['id']
    ledger, _ = read_allowlist(bucket, row['region'])
    if ledger.get('operationId') == identity:
        return True
    policy, _ = read_revocations(bucket, row['region'])
    return (policy.get('pendingWithdrawal', {}).get('id') == identity
            or (row['public'] is not None and row['public']['manifest'].split('/')[3] in policy['releases']))


def require_cancelable(bucket, row):
    op = row['operation']
    if op.get('pointer') and bucket.get(access_key(op['pointer']['manifest'].split('/')[3])):
        raise ValueError('already authorized; finish the saved operation')
    if op['action'] in ('withdraw', 'withdraw-cover') and withdrawal_effective(bucket, row):
        raise ValueError('withdrawal already effective; finish the saved operation')


def cancel_allowlist(bucket, row, etag, ledger, ledger_etag, now):
    op = row['operation']
    region, keys, identity = row['region'], op['keys'], op['id']
    items, entries = row['summary']['items'], ledger['entities']
    require_cancelable(bucket, row)
    if ledger.get('operationId') != identity + '-cancel':
        if ledger['revision'] != op['allowRevision'] and ledger.get('operationId') != identity:
            raise ValueError('allowlist changed during cancellation')
        entries.update(op['before'])
        for key in keys:
            if items[key]['state'] == 'scheduled':
                entry = entries[key]
                entry['decision' if entry['status'] == 'approved' else 'status'] = 'held'
                entry.pop('publishAt', None)
                entry.pop('scheduledSignature', None)
        ledger.update(revision=ledger['revision'] + 1, updatedAt=int(now), operationId=identity + '-cancel')
        save_allowlist(bucket, ledger, ledger_etag)
    for key in keys:
        if items[key]['state'] == 'scheduled':
            items[key]['state'] = 'held'
            items[key].pop('at', None)
    row.pop('operation')
    row['summary'].pop('processing', None)
    row.update(revision=row['revision'] + 1, updatedAt=now, allowlistRevision=ledger['revision'])
    allowlist_timing(row)
    save(bucket, region, row, etag)
    return {'status': row['status']}


def apply_allowlist_decision(ledger, op, sigs, now):
    if ledger.get('operationId') == op['id']:
        return False
    action, keys, identity = op['action'], op['keys'], op['id']
    entries = ledger['entities']
    if ledger['revision'] != op['allowRevision']:
        raise ValueError('allowlist changed during review')
    for key in keys:
        entry = entries[key]
        if action in ('withdraw-cover', 'allow-cover'):
            entry['holdCoverSticker'] = action == 'withdraw-cover'
            continue
        for field in ('decision', 'publishAt', 'scheduledSignature'):
            entry.pop(field, None)
        if action == 'publish':
            entry.update(status='approved', approvedAt=int(op['at']))
        elif action == 'withdraw':
            entry.update(status='revoked', revokedAt=int(op['at']))
        elif action in ('hold', 'schedule'):
            state = 'held' if action == 'hold' else 'scheduled'
            if entry['status'] == 'approved':
                entry['decision'] = state
            else:
                entry['status'] = state
            if action == 'schedule':
                entry.update(publishAt=op['at'], scheduledSignature=sigs[key])
    ledger.update(revision=ledger['revision'] + 1, updatedAt=int(now), operationId=identity)
    return True


def process_allowlist(bucket, row, etag, source_run, private_bucket):
    from tools.item_publication import epoch, load_signatures, save_signatures
    from tools.light_compile import light_compile
    from tools.r2_content import _promote_verified_pointer
    from tools.r2_state import PrivateS3Bucket
    region = row['region']
    items = row['summary']['items']
    now = time.time()
    if 'operation' not in row:
        due = {k for k, r in items.items() if r['state'] == 'scheduled' and r['at'] <= now}
        if not due:
            return {'status': row['status']}
        if any(v.get('update') and k not in due for k, v in items.items()):
            raise ValueError('scheduled publication would include an unconfirmed public update')
        queue_allowlist(bucket, row, etag, 'publish', due, now)
        row, etag = read(bucket, region)
        items = row['summary']['items']
    op = row['operation']
    action, keys, identity = op['action'], op['keys'], op['id']
    seals = action not in ('hold', 'schedule')
    current = bucket.get(pointer_key(region))
    active = json.loads(current[0]) if current else None
    if active != row['public'] and (not op.get('pointer') or active != op['pointer']):
        raise ValueError('public pointer changed during review')
    ledger, ledger_etag = read_allowlist(bucket, region)
    if op.get('canceling'):
        return cancel_allowlist(bucket, row, etag, ledger, ledger_etag, now)
    sigs = load_signatures(bucket, region, row['candidate'])
    changed = apply_allowlist_decision(ledger, op, sigs, now)
    revoking = action in ('withdraw', 'withdraw-cover')

    def persist_decision():
        nonlocal ledger_etag
        if changed:
            save_allowlist(bucket, ledger, ledger_etag)
            _, ledger_etag = read_allowlist(bucket, region)

    def before_withdrawal_upload(direct, records):
        if row['public']:
            revoke_withdrawn_files(bucket, region, row['public'], direct, records, identity)
        persist_decision()

    if not revoking:
        persist_decision()
    entries = ledger['entities']
    if seals:
        pointer = op.get('pointer')
        if not pointer:
            with tempfile.TemporaryDirectory() as temp:
                pointer = light_compile(private_bucket or PrivateS3Bucket.from_environment(), bucket, region,
                                        row['publication'], ledger, Path(temp) / 'public', operation_id=identity,
                                        before_upload=before_withdrawal_upload if revoking else None)
            op['pointer'] = pointer
            if revoking:
                op['withdrawalPrepared'] = True
            save(bucket, region, row, etag)
            row, etag = read(bucket, region)
            items = row['summary']['items']
        elif revoking and active != pointer and 'withdrawalPrepared' not in op:
            # Resume an uploaded withdrawal prepared by the epoch-only writer.
            direct, resolver = snapshot_inventory(bucket, region, pointer)
            if resolver.descriptor is None:
                raise ValueError('missing compiled media descriptor')
            before_withdrawal_upload(direct, resolver.all_records())
        if active != pointer:
            grant(bucket, pointer, region, token=epoch(bucket, region))
            if action in ('publish', 'allow-cover'):
                restore_references(bucket, region, pointer)
            result = _promote_verified_pointer(bucket, canonical(pointer), region,
                                               digest(current[0]) if current else 'none', source_run=source_run)
            if result['status'] not in ('published', 'unchanged'):
                raise ValueError('allowlisted snapshot failed promotion')
        if revoking and row['public'] and row['public'] != pointer:
            revoke_replaced_release(bucket, region, row['public'])
        confirmed = {k: sigs[k] for k, v in entries.items() if v['status'] == 'approved' and k in sigs}
        save_signatures(bucket, region, pointer, confirmed)
        ledger_changed = False
        for key, sig in confirmed.items():
            entry = entries[key]
            if entry.get('signature') != sig or items[key].get('update'):
                entry['signature'] = sig
                for field in ('decision', 'publishAt', 'scheduledSignature'):
                    entry.pop(field, None)
                items[key].update(state='published', visible=True, update=False)
                items[key].pop('at', None)
                ledger_changed = True
        if ledger_changed:
            save_allowlist(bucket, ledger, ledger_etag)
        row.update(public=pointer, remaining='published')
    for key in keys:
        item = items[key]
        if action in ('hold', 'schedule'):
            item['state'] = 'held' if action == 'hold' else 'scheduled'
            item.pop('at', None)
            if action == 'schedule':
                item['at'] = op['at']
        elif action in ('publish', 'withdraw'):
            item.update(state='published' if action == 'publish' else 'held', visible=action == 'publish', update=False)
            item.pop('at', None)
        elif action in ('withdraw-cover', 'allow-cover'):
            item['holdCoverSticker'] = entries[key]['holdCoverSticker']
    row.pop('operation')
    row['summary'].pop('processing', None)
    row.update(allowlistRevision=ledger['revision'], revision=row['revision'] + 1, updatedAt=now)
    allowlist_timing(row)
    save(bucket, region, row, etag)
    return {'status': 'published' if seals else row['status']}


def decide(bucket, region, publication, revision, action, publish_at=None, *, now=None, target=None,
           confirmEarlyPublish=False, confirmApprovedUpdates=False):
    if not enabled(bucket):
        raise ValueError('publication review is not enabled')
    value, etag = read(bucket, region)
    if value is None or value['publication'] != publication or value['revision'] != revision:
        raise ValueError('publication review changed; reload before deciding')
    if type(confirmEarlyPublish) is not bool or type(confirmApprovedUpdates) is not bool:
        raise ValueError('confirmation must be boolean')
    if not value['summary'].get('allowlist') and read_allowlist(bucket, region)[0] is not None:
        raise ValueError('register a sealed candidate after migrating the allowlist')
    granular = 'candidate' in value
    if value['status'] == 'stale' or (not granular and value['status'] == 'published'):
        raise ValueError('publication is no longer pending')
    epoch = time.time() if now is None else now
    if action == 'cancel' and value['summary'].get('allowlist'):
        op = value.get('operation')
        if not op:
            raise ValueError('no unpublished operation to cancel')
        require_cancelable(bucket, value)
        op['canceling'] = True
        value.update(revision=revision + 1, updatedAt=epoch)
        return save(bucket, region, value, etag)
    if action == 'cancel' and granular and not value['summary'].get('allowlist'):
        from tools.item_publication import cancel_operation
        cancel_operation(bucket, value)
        value.update(revision=revision + 1, updatedAt=epoch)
        return save(bucket, region, value, etag)
    if action == 'publish':
        # An elapsed schedule already authorizes this batch. Preserve its identity
        # while verification runs, so the next timer tick cannot dispatch it again.
        if not granular and value['status'] == 'scheduled' and value['publishAt'] <= epoch:
            return value
        publish_at = epoch
    elif action == 'schedule':
        if type(publish_at) not in (int, float) or not math.isfinite(publish_at) or not epoch < publish_at <= 253402300799:
            raise ValueError('a future confirmed publication time is required')
    elif action == 'hold' or (granular and action in ('withdraw', 'withdraw-cover', 'allow-cover')):
        publish_at = None
    else:
        raise ValueError('unknown publication decision')
    if value['summary'].get('allowlist'):
        return decide_allowlist(bucket, value, etag, action, target, publish_at if publish_at is not None else epoch,
                                confirmEarlyPublish, confirmApprovedUpdates, epoch)
    if granular:
        from tools.item_publication import plan, timing
        if not target:
            raise ValueError('an explicit review item or event group is required')
        if action == 'allow-cover':
            import re
            if (not re.fullmatch(r'item-[0-9]{1,6}', target) or 'operation' in value
                    or value.get('remaining') == 'scheduled' or value.get('pendingCoverHolds')
                    or any(item['state'] == 'withdrawing' for item in value['summary']['items'].values())):
                raise ValueError('select the individual song after processing finishes')
            key = sorted(value['summary']['items'])[int(target[5:])]
            del value['coverHolds'][key]
        else:
            keys = plan(value, action, target, publish_at)
            if keys and action == 'publish':
                from backend.admin.publications import require_early_confirmation
                require_early_confirmation(value['summary']['items'], keys, confirmEarlyPublish, epoch)
            if action == 'withdraw-cover':
                from tools.review_cover_rewards import cover_rule
                key, = keys
                value.setdefault('pendingCoverHolds', {})[key] = cover_rule(bucket, value['candidate'], region, key)
        timing(value)
        value.update(revision=revision + 1, updatedAt=epoch)
        return save(bucket, region, value, etag)
    if target:
        raise ValueError('candidate needs an item review inventory')
    value.update(status='held' if action == 'hold' else 'scheduled', publishAt=publish_at,
                 revision=revision + 1, updatedAt=epoch)
    return save(bucket, region, value, etag)


def process(bucket, region, *, source_run, private_bucket=None):
    if not enabled(bucket):
        return {'status': 'disabled'}
    value, etag = read(bucket, region)
    epoch = time.time()
    if value and value['status'] != 'stale' and value['summary'].get('allowlist'):
        return process_allowlist(bucket, value, etag, source_run, private_bucket)
    if read_allowlist(bucket, region)[0] is not None:
        return {'status': 'awaiting_sealed_candidate'}
    if value and 'candidate' in value and value['status'] != 'stale':
        from tools.item_publication import run
        return run(bucket, region, value, etag, source_run)
    if not value or value['status'] != 'scheduled' or value['publishAt'] > epoch:
        return {'status': value['status'] if value else 'empty'}
    from tools.r2_publication import retry, publication_key
    saved = bucket.get(publication_key(region, value['publication']))
    if saved is None:
        raise ValueError('saved publication missing')
    record = json.loads(saved[0])
    raw = record['pointer'].encode()
    pointer, identifier = parse_pointer(raw, region)
    if identifier != value['releaseId'] or pointer['sha256'] != value['manifestSha256']:
        raise ValueError('review no longer matches saved publication')
    current = bucket.get(pointer_key(region))
    if (digest(current[0]) if current else 'none') != record['expectedCurrent'] and (current is None or current[0] != raw):
        value.update(status='stale', revision=value['revision'] + 1, updatedAt=epoch)
        save(bucket, region, value, etag)
        return {'status': 'stale'}
    result = retry(bucket, region, value['publication'], source_run=source_run, publish=True)
    if result['status'] in {'published', 'unchanged'}:
        value.update(status='published', revision=value['revision'] + 1, updatedAt=epoch)
        save(bucket, region, value, etag)
    return result


def bootstrap(bucket):
    """Explicit migration: admit only current/previous snapshots, then enable review."""
    if enabled(bucket):
        return {'status': 'enabled'}
    from tools.materialize_r2_content import parse_manifest
    for region in SCOPES:
        for key in (pointer_key(region), 'content/previous.json' if region == 'global' else 'content/jp/previous.json'):
            item = bucket.get(key)
            if item is None:
                continue
            pointer, identifier = parse_pointer(item[0], region)
            manifest = bucket.get(pointer['manifest'].lstrip('/'))
            if manifest is None:
                raise ValueError('existing manifest missing')
            parse_manifest(manifest[0], pointer, identifier, region)
            grant(bucket, pointer, region)
    body = canonical(POLICY)
    bucket.put_new(POLICY_KEY, body, content_type='application/json', cache_control='no-store', sha256=digest(body))
    if not enabled(bucket):
        raise ValueError('review activation failed')
    return {'status': 'enabled'}


def initialize_items(bucket, region):
    """Index the active legacy candidate without granting or changing public access."""
    from tools.item_publication import remote_items, inventory, seed_signatures
    from tools.r2_publication import publication_key
    if not enabled(bucket):
        raise ValueError('publication review must be enabled')
    if read_allowlist(bucket, region)[0] is not None:
        return {'status': 'unchanged'}
    row, etag = read(bucket, region)
    if row and 'candidate' in row:
        # Refresh display metadata only. Keep queued decisions bound to the same revision.
        items = row['summary']['items']
        source = remote_items(bucket, row['candidate'], region)
        if row.get('public') and items.keys() - source.keys():
            source = remote_items(bucket, row['public'], region) | source
        changed = False
        for key, item in items.items():
            if key in source and item.get('opening') != source[key].get('opening'):
                item.pop('opening', None)
                if 'opening' in source[key]:
                    item['opening'] = source[key]['opening']
                changed = True
        if changed:
            save(bucket, region, row, etag)
        return {'status': 'indexed' if changed else 'unchanged'}
    public = json.loads(bucket.get(pointer_key(region))[0])
    if row and row['status'] != 'stale':
        saved = bucket.get(publication_key(region, row['publication']))
        source = json.loads(json.loads(saved[0])['pointer'])
    else:
        # Capture an immutable review identity from this workflow invocation.
        import os
        publication = os.environ['GITHUB_RUN_ID'] + '_' + os.environ['GITHUB_RUN_ATTEMPT']
        source = public
        row = {'schemaVersion': 1, 'region': region, 'serverScopes': SCOPES[region], 'publication': publication,
               'revision': 0, 'summary': {'entities': [], 'changedProjectionCount': 0, 'changedProjections': []}}
    existing = remote_items(bucket, public, region)
    items = remote_items(bucket, source, region)
    row['summary']['items'] = inventory(items, existing)
    public_sigs = seed_signatures(bucket, region, public)
    candidate_sigs = public_sigs if source == public else seed_signatures(bucket, region, source)
    for key, item in row['summary']['items'].items():
        if key in public_sigs and public_sigs[key] == candidate_sigs.get(key):
            item['state'] = 'published'
    row.update(remaining='published' if source == public else 'pending', candidate=source, candidateItems=sorted(items), public=public, anchor=public,
               releaseId=source['manifest'].split('/')[3], manifestSha256=source['sha256'],
               contentReleaseId=source['contentReleaseId'], status='published' if source == public else 'pending',
               publishAt=None, updatedAt=time.time(), revision=row['revision']+1)
    save(bucket, region, row, etag)
    return {'status': 'indexed'}


def main(argv=None):
    from backend.admin.publications import ReviewConfirmationRequired
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('bootstrap', 'process', 'publish', 'schedule', 'hold', 'withdraw', 'withdraw-cover', 'allow-cover', 'cancel', 'inventory', 'migrate-allowlist'))
    parser.add_argument('--region', choices=tuple(SCOPES))
    parser.add_argument('--publication')
    parser.add_argument('--revision', type=int)
    parser.add_argument('--target')
    parser.add_argument('--confirm-early-publish', action='store_true')
    parser.add_argument('--confirm-approved-updates', action='store_true')
    parser.add_argument('--publish-at', type=float)
    parser.add_argument('--source-run', default='review')
    args = parser.parse_args(argv)
    try:
        bucket = S3Bucket.from_environment(8)
        if args.action == 'bootstrap':
            result = bootstrap(bucket)
        else:
            if args.region is None:
                parser.error('region is required')
            if args.action == 'migrate-allowlist':
                print(json.dumps(migrate_allowlist(bucket, args.region)))
                return
            if args.action == 'inventory':
                result = initialize_items(bucket, args.region)
                print(json.dumps(result))
                return
            if args.action == 'process':
                current, _ = read(bucket, args.region)
                if not current or current['revision'] != args.revision or current['publication'] != args.publication:
                    raise ValueError('review changed before scheduled processing')
            else:
                decide(bucket, args.region, args.publication, args.revision, args.action, args.publish_at, target=args.target,
                       confirmEarlyPublish=args.confirm_early_publish, confirmApprovedUpdates=args.confirm_approved_updates)
            result = process(bucket, args.region, source_run=args.source_run)
        # Private names and diffs must never appear in a public Actions log.
        print(json.dumps({'status': result['status']}))
    except ReviewConfirmationRequired as error:
        raise SystemExit(str(error)) from None
    except Exception as error:
        raise SystemExit('Publication review failed: ' + type(error).__name__) from None


if __name__ == '__main__':
    main()
