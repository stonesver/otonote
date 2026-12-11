"""Identify reviewable entities and sign their bilingual projections and media."""
import json

from tools.publication_items import COLLECTIONS, item_directory
from tools.r2_content import canonical, digest


def load(path, default=None):
    return json.loads(path.read_bytes()) if path.is_file() else default


def documents(directory):
    return (load(directory / 'catalog.json', {}), load(directory / 'game-modes.json', {}),
            load(directory / 'story-library.json', {}))


def directory_items(root):
    result = {}
    for locale in ('zh-CN', 'en'):
        for key, item in item_directory(*documents(root / locale)).items():
            if key not in result:
                result[key] = item
            else:
                result[key]['events'] = sorted(set(result[key]['events']) | set(item['events']))
    return result


def public_paths(value, prefix):
    if isinstance(value, str) and value.startswith(prefix + 'public/'):
        yield value[len(prefix):]
    elif isinstance(value, list):
        for item in value:
            yield from public_paths(item, prefix)
    elif isinstance(value, dict):
        for item in value.values():
            yield from public_paths(item, prefix)


def asset_ids(row):
    return {x for x in [row.get('primaryAssetId'), row.get('thumbnailAssetId'),
                         row.get('jacketAssetId'), *row.get('variantAssetIds', [])] if x}


def event_art(event, by_container):
    return [by_container[path] for asset in event.get('assets', {}).values() if asset
            for path in [f'Assets/AddressableResources/Image/Event/{asset}.png'] if path in by_container]


def item_signatures(root, manifest, inventory, *, media_by_item=None):
    """Bind approval to both translations, detail projections and referenced media bytes."""
    signatures = {}
    for locale in ('en', 'zh-CN'):
        directory = root / locale
        catalog, modes, library = documents(directory)
        assets = {r['id']: r for r in catalog.get('assets', [])}
        records = load(directory / 'media-index.json', {}).get('records', [])
        media = {}
        for row in records:
            owner = row.get('owner', {}).get('id')
            if owner:
                media.setdefault(owner, []).append(row)
        charts = {r['id']: r for r in catalog.get('musicCharts', [])}
        def capture(key, values, details=()):
            parts = list(values)
            for name in details:
                path = directory / name
                if path.is_file():
                    parts.append(load(path))
            paths = set(public_paths(parts, manifest['root']))
            if media_by_item is not None:
                media_by_item.setdefault(key, set()).update(paths)
            parts.append({p: inventory[p]['sha256'] for p in sorted(paths) if p in inventory})
            normalized = canonical(parts).replace(manifest['root'].encode(), b'/content/review/')
            normalized = normalized.replace(manifest['contentReleaseId'].encode(), b'@revision')
            signatures.setdefault(key, []).append(digest(normalized))
        for kind in COLLECTIONS:
            for row in catalog.get(kind, []):
                key = row['id']
                values = [row, *media.get(key, [])]
                for asset in sorted(asset_ids(row)):
                    values.extend([assets.get(asset), *media.get(asset, [])])
                if kind == 'musicTracks':
                    keys = row.get('chartIds', [])
                    values.extend(charts.get(chart) for chart in keys)
                    details = ['music-charts/' + chart + '.json' for chart in keys]
                else:
                    folder = 'member-cards' if kind == 'memberCards' else 'support-cards'
                    details = [f'database-shards/{folder}/{key}.json']
                capture(key, values, details)
        for row in library.get('entries', []):
            capture(row['id'], [row], ['story-text/' + row['id'] + '.json'])
        by_container = {r.get('containerPath'): r for r in assets.values()}
        for event in modes.get('events', {}).get('records', []):
            values = [event]
            for art in event_art(event, by_container):
                values.extend([art, *media.get(art['id'], [])])
            capture('event-' + str(event['id']), values)
            for episode in event.get('story', {}).get('episodes', []):
                capture('story-entry-main-' + str(episode['id']), [episode])
    return {key: digest(canonical(value)) for key, value in signatures.items()}
