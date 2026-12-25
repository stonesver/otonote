"""Read publication inventories, signatures and regional visibility state."""
import json
from pathlib import Path
import tempfile

from tools.materialize_r2_content import parse_manifest
from tools.publication_items import item_directory
from tools.r2_content import canonical, digest, pointer_key
from tools.recompute_published_rankings import download_snapshot
from tools.review_snapshot import item_signatures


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


def timing(row):
    scheduled = [r['at'] for r in row['summary']['items'].values() if r['state'] == 'scheduled']
    row['publishAt'] = min(scheduled) if scheduled else None
    states = {x['state'] for x in row['summary']['items'].values()}
    row['status'] = 'scheduled' if scheduled else ('published' if states == {'published'} else 'pending')
