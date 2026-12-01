"""Optional edition-specific holds on the sticker sharing a song's jacket source."""
from collections import Counter
import json
from pathlib import PurePosixPath
from tools.materialize_r2_content import parse_manifest
from tools.r2_content import canonical, digest
from tools.r2_shared_media import blob_key, _immutable
from tools.system_details import summarize_mission_rewards


def cover_rule(bucket, pointer, region, key):
    raw = bucket.get(pointer['manifest'].lstrip('/'))[0]
    manifest = parse_manifest(raw, pointer, pointer['manifest'].split('/')[3], region)
    def projection(name):
        spec = manifest['locales']['en']['files'][name]
        data = bucket.get(manifest['root'].lstrip('/') + spec['path'])[0]
        if digest(data) != spec['sha256']:
            raise ValueError('private review source changed')
        return json.loads(data)
    catalog = projection('projection/catalog.json')
    track = next(t for t in catalog['musicTracks'] if t['id'] == key)
    jacket = next(a for a in catalog['assets'] if a['id'] == track['jacketAssetId'])
    resource = str(PurePosixPath(jacket['containerPath']).relative_to('Assets/AddressableResources').with_suffix(''))
    matches = [s for s in projection('projection/gallery.json')['stickers'] if s.get('sourceResource') == resource]
    if len(matches) != 1:
        raise ValueError('song jacket needs exactly one matching sticker')
    sticker, = matches
    paths = {sticker[k][len(manifest['root']):] for k in ('image','thumbnail')
             if (sticker.get(k) or '').startswith(manifest['root'] + 'public/')}
    records = manifest['locales']['en']['files']
    if 'public/mission-rewards/manifest.json' in records:
        paths.update('public/mission-rewards/' + r['file'] for r in projection('public/mission-rewards/manifest.json')
                     if r.get('imagePath') == resource)
    return {'id': sticker['id'], 'resource': resource, 'paths': sorted(paths)}


def filter_records(name, data, holds, blocked):
    ids = {r['id'] for r in holds}
    resources = {r['resource'] for r in holds}
    if name == 'gallery':
        return [r for r in data if not (r['kind'] == 'stickers' and r['id'] in ids)]
    if name == 'mission-rewards':
        for r in data:
            if r.get('imagePath') in resources:
                blocked.add('public/mission-rewards/' + r['file'])
        return [r for r in data if r.get('imagePath') not in resources]


def filter_projections(view, locale, holds, blocked):
    ids = {r['id'] for r in holds}
    def is_reward(row):
        return isinstance(row, dict) and row.get('resourceType') == 17 and row.get('resourceId') in ids
    def prune(value):
        if isinstance(value, list):
            return [prune(r) for r in value if not is_reward(r) and not (isinstance(r, dict) and is_reward(r.get('reward')))]
        if isinstance(value, dict):
            return {k: prune(v) for k,v in value.items() if not is_reward(v)}
        return value
    for filename in ('gallery.json','_supplemental/mission-rewards.json','global-systems.json','game-modes.json'):
        name = locale + '/' + filename
        if name not in view.files:
            continue
        data = json.loads((view.target/name).read_bytes())
        if filename == 'gallery.json':
            for row in data['stickers']:
                if row['id'] in ids:
                    blocked.update(row[k][len(view.root):] for k in ('image','thumbnail') if (row.get(k) or '').startswith(view.root))
            data['stickers'] = [r for r in data['stickers'] if r['id'] not in ids]
        elif filename == '_supplemental/mission-rewards.json':
            data = filter_records('mission-rewards',data,holds,blocked)
        elif filename == 'global-systems.json':
            kept = []
            for mission in data.get('missions', []):
                stages = mission['stages']
                if any(is_reward(r) for stage in stages for r in stage['rewards']) or any(is_reward(r) for r in mission.get('completeRewards', [])):
                    mission['stages'] = [stage for stage in stages if not stage['rewards'] or not all(is_reward(r) for r in stage['rewards'])]
                    if not mission['stages']:
                        continue
                    mission = prune(mission)
                    counts = Counter(s.get('sectionId') for s in mission['stages'])
                    mission['sections'] = [dict(s, taskCount=counts[s['id']]) for s in mission.get('sections', []) if counts[s['id']]]
                    mission['description'] = mission['stages'][0]['description']
                    summarize_mission_rewards(mission)
                kept.append(mission)
            data['missions'] = kept
            data = prune(data)
        else:
            data = prune(data)
        view.put(name, canonical(data))


def filter_media(bucket, media, holds, blocked):
    for group in ('gallery','mission-rewards'):
        path = 'public/' + group + '/manifest.json'
        if path not in media:
            continue
        original = media[path]
        raw = bucket.get(blob_key(original['sha256']))[0]
        if digest(raw) != original['sha256']:
            raise ValueError('public dependency manifest changed')
        value = json.loads(raw)
        records = value['assets'] if group == 'gallery' else value
        remaining = filter_records(group, records, holds, blocked)
        if len(records) == len(remaining):
            continue
        if group == 'gallery':
            ids = {rule['id'] for rule in holds}
            for r in records:
                if r['kind'] == 'stickers' and r['id'] in ids:
                    blocked.update('public/gallery/' + r[k] for k in ('image','thumbnail') if r.get(k))
            value['assets'] = remaining
        else:
            value = remaining
        clean = canonical(value)
        sha = digest(clean)
        _immutable(bucket, blob_key(sha), clean)
        media[path] = {**original, 'sha256':sha, 'bytes':len(clean), 'etag':bucket.get(blob_key(sha))[1]}
    for path in blocked:
        media.pop(path, None)
