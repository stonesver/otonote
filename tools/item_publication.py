"""Item decisions produce a separate immutable snapshot. Never authorize the raw candidate."""
import json
import re
from pathlib import Path
import tempfile
import time

from tools.materialize_r2_content import parse_manifest, parse_pointer
from tools.publication_items import item_directory
from tools.r2_content import canonical, digest, pointer_key, _promote_verified_pointer
from tools.recompute_published_rankings import download_snapshot, upload_snapshot
from tools.review_data_repair import TARGETS as DATA_REPAIRS, TRIAL_REPAIR
from tools.review_snapshot import PartialSnapshot, item_signatures, public_paths, remove_published_tracks
from tools.r2_shared_media import SharedMediaResolver, _control, blob_key


def remote_items(bucket, pointer, region):
    raw = bucket.get(pointer['manifest'].lstrip('/'))[0]
    manifest = parse_manifest(raw, pointer, pointer['manifest'].split('/')[3], region)
    result = {}
    for locale in ('en', 'zh-CN'):
        def doc(name):
            record = manifest['locales'][locale]['files'].get('projection/' + name)
            if not record:
                return {}
            data = bucket.get(manifest['root'].lstrip('/') + record['path'])
            if data is None or digest(data[0]) != record['sha256']:
                raise ValueError('review projection differs from its manifest')
            return json.loads(data[0])
        result.update(item_directory(doc('catalog.json'), doc('game-modes.json'), doc('story-library.json')))
    return result


def signature_key(region, pointer):
    return f"content/reviews/{region}/items/{pointer['sha256']}.json"


def load_signatures(bucket, region, pointer):
    saved = bucket.get(signature_key(region, pointer))
    return json.loads(saved[0]) if saved else {}


def save_signatures(bucket, region, pointer, signatures):
    raw = canonical(signatures)
    key = signature_key(region, pointer)
    bucket.put_new(key, raw, sha256=digest(raw), content_type='application/json', cache_control='no-store')
    if bucket.get(key)[0] != raw:
        raise ValueError('item signature record differs from prepared source')


def seed_signatures(bucket, region, pointer):
    existing = load_signatures(bucket, region, pointer)
    if existing:
        return existing
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / 'source'
        _, manifest, files, media = download_snapshot(bucket, region, canonical(pointer), root, 8)
        inventory = {**media, **{k: {'sha256': sha} for k, sha in files.items()}}
        result = item_signatures(root, manifest, inventory)
        save_signatures(bucket, region, pointer, result)
        return result


def inventory(items, existing):
    rows = {}
    for key, item in (existing | items).items():
        # Already-public songs/cards can be referenced by a later event. Only
        # previously unseen children become part of that event's release group.
        groups = item['events'] if key not in existing or item['kind'] == 'events' else []
        rows[key] = {**item, 'groups': groups, 'visible': key in existing,
                     'state': 'pending' if key in items else 'published'}
    return rows


def epoch_key(region):
    pointer_key(region)
    return f'content/reviews/{region}/visibility.json'


def epoch(bucket, region):
    item = bucket.get(epoch_key(region))
    return json.loads(item[0])['epoch'] if item else None


def withheld_media(by_item, hidden, media):
    blocked = set().union(*(by_item.get(k, set()) for k in hidden))
    public = set().union(*(paths for k, paths in by_item.items() if k not in hidden))
    paths = blocked - public
    shared_hashes = {media[path]['sha256'] for path in public if path in media}
    hashes = {media[path]['sha256'] for path in paths if path in media} - shared_hashes
    return paths, hashes


def full_media(bucket, view, inventory, previous):
    """Keep unchanged public media and the dependencies of explicitly reviewed documents."""
    allowed = set()
    if previous:
        manifest = bucket.get(previous['manifest'].lstrip('/'))[0]
        identifier = previous['manifest'].split('/')[3]
        public = SharedMediaResolver(_control(bucket), identifier, manifest).all_records()
        allowed.update(path for path, spec in public.items() if path in inventory
                       and inventory[path]['sha256'] == spec['sha256'])
    refs = set()
    for name in view.files:
        if name.endswith('.json'):
            refs.update(public_paths(json.loads((view.target/name).read_bytes()), view.root))
    allowed.update(refs & inventory.keys())
    manifests = {f'public/{group}/manifest.json' for group in ('gallery','growth','mission-rewards','system-banners')}
    manifests.update(path + 'manifest.json' for path in refs if path.endswith('/')
                     and path.startswith(('public/live2d/', 'public/immersive/')))
    def relative_names(value):
        if isinstance(value, dict):
            for entry in value.values():
                yield from relative_names(entry)
        elif isinstance(value, list):
            for entry in value:
                yield from relative_names(entry)
        elif isinstance(value, str):
            yield value
    for name in sorted(manifests & inventory.keys()):
        spec = inventory[name]
        raw = bucket.get(blob_key(spec['sha256']))
        if not raw or digest(raw[0]) != spec['sha256']:
            raise ValueError('reviewed auxiliary manifest is unavailable')
        allowed.add(name)
        prefix = name.rsplit('/', 1)[0] + '/'
        allowed.update(prefix + file for file in relative_names(json.loads(raw[0]))
                       if prefix + file in inventory)
    return {path: inventory[path] for path in allowed}


def check_view(view, media, hidden, paths, hashes):
    if not hidden:
        return
    if any(name in paths or spec['sha256'] in hashes for name, spec in media.items()):
        raise ValueError('reviewed snapshot still contains withheld media')
    # Covers reverse links, search text, mixed database groups and detail URLs.
    ids = b'|'.join(re.escape(key.encode()) for key in sorted(hidden))
    pattern = re.compile(rb'(?<![a-zA-Z0-9-])(?:' + ids + rb')(?![a-zA-Z0-9-])')
    for name in view.files:
        if pattern.search(name.encode()) or (name.endswith('.json') and pattern.search((view.target/name).read_bytes())):
            raise ValueError('reviewed snapshot still references a withheld item')


def previous_pointers(bucket, region):
    """Walk actual promotion ancestry. Ignore abandoned and branched publications."""
    prefix = 'content/promotions/' + region + '/'
    if hasattr(bucket, 'client'):
        pages = bucket.client.get_paginator('list_objects_v2').paginate(Bucket=bucket.bucket, Prefix=prefix)
        keys = [item['Key'] for page in pages for item in page.get('Contents', [])]
    else:
        keys = bucket.list_identities(prefix)
    parents = {}
    for key in keys:
        record = json.loads(bucket.get(key)[0])
        before, after = record.get('previousPointer'), record.get('nextPointer')
        if before and after and record.get('region') == region and record.get('action') != 'rollback':
            parents[after['sha256']] = before
    return parents


def withdrawal_base(bucket, region, public, blocked, row, paths, hashes, allowed):
    # A private baseline from before first publication is also usable after its
    # old public permission expires. Only the newly composed view receives access.
    tried = set()
    def clean(pointer):
        if not pointer or pointer['sha256'] in tried:
            return False
        tried.add(pointer['sha256'])
        entries = remote_items(bucket, pointer, region).keys()
        if not blocked.isdisjoint(entries) or not entries <= allowed:
            return False
        # Older releases sometimes already contain preloaded, unreferenced bytes.
        # Check the storage inventory as well as the directory.
        identifier = pointer['manifest'].split('/')[3]
        raw = bucket.get(pointer['manifest'].lstrip('/'))[0]
        resolver = SharedMediaResolver(_control(bucket), identifier, raw)
        if resolver.descriptor is None:
            return False
        return all(path not in paths and spec['sha256'] not in hashes
                   for path, spec in resolver.all_records().items())
    prior = bucket.get('content/previous.json' if region == 'global' else 'content/jp/previous.json')
    if prior and clean(json.loads(prior[0])):
        return json.loads(prior[0])
    parents = previous_pointers(bucket, region)
    point = public
    walked = set()
    while point and point['sha256'] not in walked:
        walked.add(point['sha256'])
        if clean(point):
            return point
        point = parents.get(point['sha256'])
    if clean(row.get('anchor')):
        return row['anchor']
    raise ValueError('no earlier verified publication without the withdrawn items')


def resolve_target(items, ordered, target):
    token = re.fullmatch(r'(item|group)-([0-9]{1,6})', target)
    if token:
        index = int(token[2])
        if index >= len(ordered):
            raise ValueError('unknown review target')
        target = ('group-' if token[1] == 'group' else '') + ordered[index]
    if target.startswith('group-event-'):
        event = target.removeprefix('group-')
        if event not in items:
            raise ValueError('unknown event group')
        keys = [key for key, item in items.items() if event in item['groups']]
    elif target in items:
        keys = [target]
    else:
        raise ValueError('unknown review target')
    return target, keys


def plan(row, action, target, stamp=None):
    items = row['summary']['items']
    if 'operation' in row or row.get('remaining') == 'scheduled' or any(r['state'] == 'withdrawing' for r in items.values()):
        raise ValueError('finish or retry the outstanding publication first')
    if target in DATA_REPAIRS or TRIAL_REPAIR.fullmatch(target or ''):
        if action != 'publish' or row['region'] != 'global' or row['public'] is None:
            raise ValueError('data repair requires an existing Global publication')
        row['operation'] = {'withdraw': [], 'publish': [], 'entire': False, 'repair': target}
        row['summary']['processing'] = True
        return
    if target == 'remaining':
        if row.get('remaining') == 'published' or action != 'publish' or any(item['state'] != 'published' for item in items.values()):
            raise ValueError('review all managed items before releasing the remaining changes')
        row['remaining'] = 'scheduled'
        return
    ordered = sorted(items)
    if target.startswith('batch:'):
        selectors = target.removeprefix('batch:').split(',')
        if action not in ('publish', 'schedule', 'hold') or not all(
                re.fullmatch(r'(?:item|group)-[0-9]{1,6}', selector) for selector in selectors):
            raise ValueError('invalid batch review targets or action')
        selected = {key for selector in selectors for key in resolve_target(items, ordered, selector)[1]}
        keys = [key for key in ordered if key in selected and items[key]['state'] != 'published']
    else:
        target, keys = resolve_target(items, ordered, target)
    if action == 'withdraw-cover' and (target not in items or items[target]['kind'] != 'musicTracks'
            or items[target]['visible'] or items[target]['state'] != 'held'):
        raise ValueError('select a previously withdrawn individual song')
    if action == 'hold':
        # A hold governs the upcoming revision. Withdrawal is explicit for public content.
        keys = [key for key in keys if items[key]['state'] != 'published']
    if action == 'withdraw':
        keys = [key for key in keys if items[key]['visible']]
    if not keys:
        raise ValueError('no applicable review items')
    if action in ('publish', 'schedule'):
        if any(key not in row['candidateItems'] for key in keys):
            raise ValueError('selected item missing from candidate')
    for key in keys:
        item = items[key]
        item.pop('at', None)
        if action in ('schedule', 'publish'):
            item.update(state='scheduled', at=stamp)
        elif action == 'hold':
            item['state'] = 'held'
        else:
            item['state'] = 'withdrawing'
    return keys


def timing(row):
    scheduled = [r['at'] for r in row['summary']['items'].values() if r['state'] == 'scheduled']
    row['publishAt'] = min(scheduled) if scheduled else None
    states = {x['state'] for x in row['summary']['items'].values()}
    row['status'] = 'scheduled' if scheduled else ('published' if states == {'published'} else 'pending')


def cancel_operation(bucket, row):
    op = row.get('operation')
    if not op:
        raise ValueError('no interrupted operation')
    selected = op['withdraw'] or op['publish']
    identity = view_id(row, op['entire'], selected, op.get('repair'))
    region = row['region']
    current = bucket.get(pointer_key(region))
    if ((json.loads(current[0]) if current else None) != row['public']
            or bucket.get(f'content/access/{identity}.json') or epoch(bucket, region) == identity):
        raise ValueError('already authorized; finish the saved operation')
    for key in selected:
        item = row['summary']['items'][key]
        item['state'] = 'held'
        item.pop('at', None)
    if op['entire']:
        row['remaining'] = 'pending'
    row.pop('pendingCoverHolds', None)
    del row['operation']
    row['summary'].pop('processing', None)
    timing(row)


def view_id(row, entire, selected, repair=None):
    parts = [row['region'], row['releaseId'], row['revision'], row['public'], entire, sorted(selected)]
    if repair:
        parts.append(repair)
    return digest(canonical(parts))[:24]


def run(bucket, region, row, etag, source_run):
    from tools.publication_review import grant, save
    rows = row['summary']['items']
    now = time.time()
    operation = row.get('operation')
    repair = operation.get('repair') if operation else None
    if operation:
        withdrawing, due, entire = set(operation['withdraw']), set(operation['publish']), operation['entire']
    else:
        withdrawing = {k for k, r in rows.items() if r['state'] == 'withdrawing'}
        due = {k for k, r in rows.items() if r['state'] == 'scheduled' and r['at'] <= now}
        entire = row.get('remaining') == 'scheduled'
    if not withdrawing and not due and not entire and not repair:
        return {'status': row['status']}
    expected = row['public']
    if expected is None and not entire:
        if withdrawing:
            raise ValueError('nothing is public to withdraw')
        for key in due:
            rows[key].update(state='published', visible=False)
            rows[key].pop('at', None)
        row.update(revision=row['revision']+1, updatedAt=now)
        timing(row)
        save(bucket, region, row, etag)
        return {'status': 'awaiting_initial_baseline'}
    # Finish withdrawals before applying any other scheduled releases.
    selected = withdrawing or due
    identity = view_id(row, entire, selected, repair)
    current = bucket.get(pointer_key(region))
    active, active_id = parse_pointer(current[0], region) if current else (None, None)
    if active_id != identity and active != expected:
        row.update(status='stale', updatedAt=now)
        save(bucket, region, row, etag)
        return {'status': 'stale'}
    if not operation:
        # Pin the due subset before uploads. A second deadline may elapse while
        # recovering an already successful pointer write.
        row['operation'] = {'withdraw': sorted(withdrawing), 'publish': sorted(due), 'entire': entire}
        row['summary']['processing'] = True
        save(bucket, region, row, etag)
        from tools.publication_review import read
        row, etag = read(bucket, region)
        rows = row['summary']['items']
    if active_id != identity:
        source = row['candidate']
        base = source if entire else expected
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp)
            def download(pointer, name):
                return download_snapshot(bucket, region, canonical(pointer), work / name, 8)
            if withdrawing:
                source = expected
            _, candidate, _, source_media = download(source, 'source')
            source_dir = work/'source'
            by_item = {}
            item_signatures(source_dir, candidate, source_media, media_by_item=by_item)
            hidden = {k for k, v in rows.items() if not v['visible']} - selected
            if withdrawing:
                selected = {k for k, v in rows.items() if v['visible']} - withdrawing
                hidden = rows.keys() - selected
            paths, hashes = withheld_media(by_item, hidden, source_media)
            songs_only = bool(withdrawing) and all(rows[k]['kind'] == 'musicTracks' for k in withdrawing)
            if songs_only:
                base = source
                remove_published_tracks(source_dir, candidate, withdrawing, paths)
            elif withdrawing:
                base = withdrawal_base(bucket, region, expected, hidden, row, paths, hashes, selected)
            if base == source:
                baseline, base_media, base_dir = candidate, source_media, source_dir
            else:
                _, baseline, _, base_media = download(base, 'baseline')
                base_dir = work/'baseline'
            approved = {k for k,v in rows.items() if v['state'] == 'published'}
            view = PartialSnapshot(base_dir, source_dir, work/'result', baseline, candidate,
                                   set() if songs_only else selected, identity, approved if not withdrawing else selected)
            cover_holds = list((row.get('coverHolds', {}) | row.get('pendingCoverHolds', {})).values())
            manifest, files, media_paths = view.compose(full=entire, cover_holds=cover_holds, repair=repair)
            if entire:
                media = full_media(bucket, view, source_media, expected)
            elif songs_only:
                media = {path: spec for path, spec in source_media.items()
                         if path not in paths and spec['sha256'] not in hashes}
            elif withdrawing:
                # Going further back for a second withdrawal must never restore
                # an obsolete file or alias that the current public view omitted.
                media = {path: spec for path, spec in base_media.items()
                         if path in source_media and spec['sha256'] == source_media[path]['sha256']}
            else:
                media = dict(base_media)
            for path in media_paths:
                media[path] = source_media[path]
            if cover_holds and not repair:
                from tools.review_cover_rewards import filter_media
                filter_media(bucket, media, cover_holds, view.blocked_cover_paths)
            if not entire:
                check_view(view, media, hidden, paths, hashes)
            upload_snapshot(bucket, view.target, manifest, files, media, 8, region)
            pointer = {**base, 'manifest': view.root + 'manifest.json', 'sha256': files['manifest.json']}
            pointer.pop('libraryPointers', None)
            signatures = load_signatures(bucket, region, source if entire else expected)
            if withdrawing:
                for key in withdrawing:
                    signatures.pop(key, None)
            else:
                approved = load_signatures(bucket, region, source)
                signatures.update({key: approved[key] for key in due if key in approved})
            save_signatures(bucket, region, pointer, signatures)
            token = identity if withdrawing else epoch(bucket, region)
            grant(bucket, pointer, region, token=token)
            if withdrawing:
                key = epoch_key(region)
                old = bucket.get(key)
                if not old or json.loads(old[0])['epoch'] != token:
                    bucket.replace(key, canonical({'epoch': token}), old[1] if old else None,
                                   content_type='application/json', cache_control='no-store')
            result = _promote_verified_pointer(bucket, canonical(pointer), region, digest(current[0]) if current else 'none', source_run=source_run)
            if result['status'] not in ('unchanged', 'published'):
                raise ValueError('reviewed view failed promotion')
            active = pointer
    if entire:
        row['remaining'] = 'published'
        for key, item in rows.items():
            item['visible'] = key in row['candidateItems']
    for key in withdrawing or due:
        rows[key].update(visible=not bool(withdrawing), state='held' if withdrawing else 'published')
        rows[key].pop('at', None)
    if withdrawing:
        row['remaining'] = 'pending'
        if row.get('pendingCoverHolds'):
            row.setdefault('coverHolds', {}).update(row.pop('pendingCoverHolds'))
    row.pop('operation', None)
    row['summary'].pop('processing', None)
    row.update(public=active, revision=row['revision'] + 1, updatedAt=now)
    timing(row)
    save(bucket, region, row, etag)
    return {'status': 'published'}
