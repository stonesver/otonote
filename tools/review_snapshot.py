"""Compose a partial publication from public baseline data and selected candidate records.

Candidate files and media never enter the new namespace by directory copy. Aggregate
documents without an item-level producer stay at the previously public revision.
"""
from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import re

from tools.materialize_r2_content import required_records
from tools.publication_items import COLLECTIONS, event_children, item_directory
from tools.r2_content import canonical, check_public_path, digest
from tools.database_shards import _sha256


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


def merge_rows(old, new, selected, owner):
    """Retain baseline order, including for replacements."""
    rows = [row for row in old if owner(row) not in selected]
    rows.extend(row for row in new if owner(row) in selected)
    return rows


def public_paths(value, prefix):
    if isinstance(value, str) and value.startswith(prefix + 'public/'):
        yield value[len(prefix):]
    elif isinstance(value, list):
        for item in value:
            yield from public_paths(item, prefix)
    elif isinstance(value, dict):
        for item in value.values():
            yield from public_paths(item, prefix)


def visible_references(value, hidden):
    """Card growth/detail rows contain reverse links to every card using a material."""
    if isinstance(value, list):
        return [visible_references(row, hidden) for row in value
                if not (isinstance(row, str) and row in hidden)
                and not (isinstance(row, dict) and row.get('cardId') in hidden)]
    if isinstance(value, dict):
        return {k: visible_references(v, hidden) for k, v in value.items()}
    return None if isinstance(value, str) and value in hidden else value


def asset_ids(row):
    return {x for x in [row.get('primaryAssetId'), row.get('thumbnailAssetId'),
                         row.get('jacketAssetId'), *row.get('variantAssetIds', [])] if x}


def event_art(event, by_container):
    return [by_container[path] for asset in event.get('assets', {}).values() if asset
            for path in [f'Assets/AddressableResources/Image/Event/{asset}.png'] if path in by_container]


def related_song_ids(event):
    def links(node):
        if isinstance(node, dict):
            href = node.get('href')
            if isinstance(href, str) and (match := re.fullmatch(r'/music/(music-[0-9]+)/', href)):
                yield match[1]
            for value in node.values():
                yield from links(value)
        elif isinstance(node, list):
            for value in node:
                yield from links(value)

    return set(links(event.get('related')))


def event_detail(event, visible):
    """An event shell can open while rewards, pickup cards, songs and chapters wait."""
    value = deepcopy(event)
    def card(row):
        kind = {2: 'member-card-', 3: 'support-card-'}.get(row.get('resourceType'))
        return not kind or kind + str(row.get('resourceId')) in visible
    def scrub(obj):
        if isinstance(obj, list):
            return [scrub(x) for x in obj if not isinstance(x, dict) or (card(x) and card(x.get('reward', {})))]
        if isinstance(obj, dict):
            return {k: scrub(v) for k, v in obj.items() if not isinstance(v, dict) or card(v)}
        return obj
    related_cards = {prefix + str(identity) for pool in event.get('related', {}).get('recruitment', [])
                     for field, prefix in [('supportCardIds','support-card-'), ('pickupMemberCardIds','member-card-')]
                     for identity in pool.get(field, [])}
    if (event_children(event) - visible or related_cards - visible or related_song_ids(event) - visible
            or scrub(value.get('related')) != value.get('related')):
        value = scrub(value)
        value['challengeSongs'] = [r for r in value.get('challengeSongs', [])
                                  if 'music-' + str(r.get('musicId')) in visible]
        story = value.get('story', {})
        story['episodes'] = [r for r in story.get('episodes', []) if 'story-entry-main-' + str(r['id']) in visible]
        if not story['episodes']:
            story.update(chapterId=None, name=None)
        value['effects'] = [r for r in value.get('effects', []) if not any(
            r.get('constraints', {}).get(k) and prefix + str(r['constraints'][k]) not in visible
            for k, prefix in [('memberCardId','member-card-'), ('supportCardId','support-card-')])]
        # Pools, pass titles and mission descriptions can embed an unapproved child's name.
        value['related'] = {'recruitment': [], 'passes': [], 'missions': []}
    return value


def remove_published_tracks(root, manifest, keys, paths):
    """Subtract songs from a private working copy of the current public snapshot."""
    for locale, sections in manifest['locales'].items():
        directory = root / locale
        def edit(name, change):
            path = directory / name
            if path.exists():
                value = load(path)
                change(value)
                path.write_bytes(canonical(value))
        catalog, modes, _ = documents(directory)
        removed = [row for row in catalog['musicTracks'] if row['id'] in keys]
        catalog['musicTracks'] = [row for row in catalog['musicTracks'] if row['id'] not in keys]
        charts = {chart for row in removed for chart in row.get('chartIds', [])}
        owners = set().union(*(asset_ids(row) for row in removed))
        for kind in COLLECTIONS:
            for row in catalog.get(kind, []):
                owners.difference_update(asset_ids(row))
        masters = {str(row.get('masterId', row['id'].split('-')[-1])) for row in removed}
        if 'entityVariants' in catalog:
            catalog['entityVariants'] = [v for v in catalog['entityVariants']
                                         if not (v['entityType'] == 'music' and str(v['sourceMasterId']) in masters)]
        catalog['assets'] = [r for r in catalog.get('assets', []) if r['id'] not in owners]
        catalog['musicCharts'] = [r for r in catalog.get('musicCharts', []) if r['trackId'] not in keys]
        (directory/'catalog.json').write_bytes(canonical(catalog))
        for chart in charts:
            full = locale + '/music-charts/' + chart + '.json'
            check_public_path(full)
            (root/full).unlink(missing_ok=True)
            sections['files'].pop('projection/music-charts/' + chart + '.json', None)
        def search(data):
            data['entries'] = [r for r in data['entries'] if r['id'] not in keys | charts]
            data['counts'] = dict(Counter(r['type'] for r in data['entries']))
        edit('unified-search-index.json', search)
        def rankings(data):
            for mode in ('ordinary', 'gekisou'):
                data[mode] = [r for r in data.get(mode, []) if r['trackId'] not in keys]
        edit('_supplemental/song-rankings.json', rankings)
        def missions(data):
            hidden_links = {'/music/' + key + '/' for key in keys}
            placeholder = 'the required song' if locale == 'en' else '指定歌曲'
            for mission in data.get('missions', []):
                sections = {section['id']: section for section in mission.get('sections', [])}
                for entry in [mission, *mission.get('stages', [])]:
                    related = entry.get('related', [])
                    hidden_links_here = [ref for ref in related if ref.get('href') in hidden_links]
                    if not hidden_links_here:
                        continue
                    entry['related'] = [ref for ref in related if ref not in hidden_links_here]
                    # Collection summaries and section titles can repeat a stage's title.
                    for record in (entry, mission, sections.get(entry.get('sectionId'), {})):
                        for field in ('description', 'title', 'groupName'):
                            if field in record:
                                for ref in hidden_links_here:
                                    if ref.get('name'):
                                        record[field] = record[field].replace(ref['name'], placeholder)
        edit('global-systems.json', missions)
        def previews(data):
            for key in keys | masters:
                data.get('tracks', {}).pop(key, None)
        edit('_supplemental/music-previews.json', previews)
        def index(data):
            data['records'] = [r for r in data['records'] if r['owner']['id'] not in owners | keys]
            data['bySourceUrl'] = {url: preview for url, preview in data['bySourceUrl'].items()
                                   if not any(v.removeprefix(manifest['root']) in paths for v in (url, preview))}
        edit('media-index.json', index)
        if modes:
            for event in modes.get('events', {}).get('records', []):
                if 'challengeSongs' in event:
                    event['challengeSongs'] = [s for s in event['challengeSongs'] if str(s.get('musicId')) not in masters]
                if related_song_ids(event) & keys:
                    event['related'] = {'recruitment': [], 'passes': [], 'missions': []}
            (directory/'game-modes.json').write_bytes(canonical(modes))


class PartialSnapshot:
    def __init__(self, base, source, target, base_manifest, manifest, selected, identifier, approved=()):
        self.base, self.source, self.target = base, source, target
        self.base_manifest, self.manifest = base_manifest, manifest
        self.selected = set(selected)
        self.approved = self.selected | set(approved)
        self.root = '/content/releases/' + identifier + '/'
        self.media = set()
        self.files = {}
        self.updated = deepcopy(base_manifest)
        self.updated['root'] = self.root

    def normalize(self, raw, manifest):
        raw = raw.replace(manifest['root'].encode(), self.root.encode())
        # Partial snapshots keep the baseline's game/rule identity. Only reviewed
        # item data advances; unrelated client and ranking rules retain their binding.
        return raw.replace(json.dumps(manifest['contentReleaseId']).encode(),
                           json.dumps(self.base_manifest['contentReleaseId']).encode())

    def put(self, name, raw):
        path = self.target / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        self.files[name] = digest(raw)

    def json(self, name, data):
        self.put(name, self.normalize(canonical(data), self.manifest))

    def compose(self, *, full=False, cover_holds=(), repair=None):
        self.blocked_cover_paths = {p for rule in cover_holds for p in rule['paths']}
        declared = required_records(self.base_manifest) if full else None
        if full:
            for locale in self.base_manifest['locales']:
                index = load(self.base / locale / '_supplemental/card-recognition.json', {})
                name = 'recognition/features.bin.gz'
                if index.get('featuresPath') == name and (self.base / name).is_file():
                    if digest((self.base / name).read_bytes()) != index['featuresSha256']:
                        raise ValueError('recognition features differ from the reviewed index')
                    declared[name] = None
        for subtree in ('en', 'zh-CN', 'recognition'):
            self.copy_baseline(subtree, declared)
        for locale in self.updated['locales']:
            if repair:
                from tools.review_data_repair import apply_repair
                apply_repair(self, locale, repair)
                continue
            self.locale(locale)
            if cover_holds:
                from tools.review_cover_rewards import filter_projections
                filter_projections(self, locale, cover_holds, self.blocked_cover_paths)
        for section in self.updated['locales'].values():
            for records in section.values():
                for record in records.values():
                    name = record['path']
                    record.update(sha256=self.files[name], bytes=(self.target / name).stat().st_size)
        self.put('manifest.json', canonical(self.updated))
        return self.updated, self.files, self.media

    def copy_baseline(self, subtree, declared):
        for path in (self.base / subtree).rglob('*'):
            if not path.is_file() or path.name.startswith('.'):
                continue
            name = str(path.relative_to(self.base))
            if declared is not None and name not in declared:
                continue
            raw = path.read_bytes()
            self.put(name, self.normalize(raw, self.base_manifest) if name.endswith('.json') else raw)

    def locale(self, locale):
        new, out = self.source / locale, self.target / locale
        catalog, modes, library = documents(out)
        incoming, events, stories = documents(new)
        selected = self.selected
        def write(name, data):
            full = locale + '/' + name
            self.json(full, data)
            source_record = self.manifest['locales'][locale]['files'].get('projection/' + name)
            if source_record and source_record['path'] == full:
                sections['files'].setdefault('projection/' + name, {'path': full})

        sections = self.updated['locales'][locale]
        def detail(name):
            full = locale + '/' + name
            check_public_path(full)
            path = new / name
            if not path.is_file():
                return
            data = visible_references(load(path), hidden)
            if 'record' in data and 'sha256' in data:
                data['sha256'] = _sha256(data['record'])
            self.media.update(public_paths(data, self.manifest['root']))
            write(name, data)
            sections['files']['projection/' + name] = {'path': full}

        incoming_items = item_directory(incoming, events, stories)
        visible = set(item_directory(catalog, modes, library)) | (selected & incoming_items.keys())
        hidden = incoming_items.keys() - visible
        by_container = {r.get('containerPath'): r for r in incoming.get('assets', [])}
        assets = {art['id'] for event in events.get('events', {}).get('records', [])
                  if 'event-' + str(event['id']) in selected for art in event_art(event, by_container)}
        for kind in COLLECTIONS:
            new_rows = incoming.get(kind, [])
            for row in new_rows:
                if row['id'] in selected:
                    assets.update(asset_ids(row))
                    self.media.update(public_paths(row, self.manifest['root']))
            catalog[kind] = merge_rows(catalog.get(kind, []), new_rows, selected, lambda r: r['id'])
        charts = [r for r in incoming.get('musicCharts', []) if r['trackId'] in selected]
        catalog['musicCharts'] = merge_rows(catalog.get('musicCharts', []), charts, selected, lambda r: r['trackId'])
        for chart in charts:
            detail('music-charts/' + chart['id'] + '.json')
        catalog['assets'] = merge_rows(catalog.get('assets', []), incoming.get('assets', []), assets, lambda r: r['id'])
        for row in incoming.get('assets', []):
            if row['id'] in assets:
                self.media.update(public_paths(row, self.manifest['root']))
        write('catalog.json', catalog)

        if 'events' in events:
            if not modes:
                modes = {'schemaVersion': events['schemaVersion'], 'sourceReleaseId': events['sourceReleaseId'], 'modes': []}
            archive = modes.setdefault('events', deepcopy(events['events']) | {'records': []})
            event_ids = {k for k in selected if k.startswith('event-')}
            # Re-evaluate an already visible parent when a child is released later.
            current_ids = {'event-' + str(x['id']) for x in archive.get('records', [])}
            touched = event_ids | {k for key in selected for k in incoming_items.get(key, {}).get('events', []) if k in current_ids and k in self.approved}
            touched.update('event-' + str(event['id']) for event in events['events']['records']
                           if 'event-' + str(event['id']) in current_ids & self.approved
                           and related_song_ids(event) & selected)
            event_rows = [event_detail(e, self.approved) for e in events['events']['records'] if 'event-' + str(e['id']) in touched]
            archive['records'] = merge_rows(archive.get('records', []), event_rows, touched, lambda e: 'event-' + str(e['id']))
            archive.update(definitionCount=len(archive['records']), instanceRoutesEnabled=bool(archive['records']))
            write('game-modes.json', modes)

        if stories:
            if not library:
                library = {k: stories.get(k) for k in ('schemaVersion','sourceReleaseId','locale')}
                library.update(characters=[], bands=[])
            story_ids = selected | {key for key, item in incoming_items.items() if key in self.approved
                                    and item['kind'] == 'stories' and selected.intersection(item['events'])}
            entries = merge_rows(library.get('entries', []), stories['entries'], story_ids, lambda r: r['id'])
            chapter_ids = set()
            for row in entries:
                if row['id'] in story_ids:
                    owners = incoming_items[row['id']]['events']
                    if owners and not any(k in self.approved for k in owners):
                        row.update(chapterName='', chapterId=None)
                    else:
                        chapter_ids.add(row.get('chapterId'))
                    detail('story-text/' + row['id'] + '.json')
                for ref in ('previousId','nextId'):
                    if row.get(ref) not in visible:
                        row[ref] = None
            library['entries'] = entries
            library['chapters'] = merge_rows(library.get('chapters', []), stories.get('chapters', []),
                                              chapter_ids, lambda r: r['id'])
            write('story-library.json', library)

        def table(name, key, ids, owner, callback=None):
            current = load(out / name)
            candidate = load(new / name)
            if current is None or candidate is None:
                return
            current[key] = merge_rows(current.get(key, []),
                                      [visible_references(r, hidden) for r in candidate.get(key, []) if owner(r) in ids],
                                      ids, owner)
            if callback:
                callback(current)
            write(name, current)
        def search_counts(data):
            data['counts'] = dict(Counter(row['type'] for row in data['entries']))
        def search_index(data):
            for entry in data['entries']:
                item = incoming_items.get(entry['id'], {})
                if (entry['id'] in selected and item.get('kind') == 'stories' and item['events']
                        and not any(event in self.approved for event in item['events'])):
                    entry.update(subtitle='', searchableText=entry['title'])
            search_counts(data)
        table('unified-search-index.json', 'entries', selected, lambda r: r['id'], search_index)
        for ranking in ('ordinary', 'gekisou'):
            table('_supplemental/song-rankings.json', ranking, selected, lambda r: r['trackId'])
        for kind, folder in [('memberCards','member-cards'), ('supportCards','support-cards')]:
            table('card-detail-projections.json', kind, selected, lambda r: r['cardId'])
            def shard(data):
                data.update(recordCount=len(data['records']), sha256=_sha256(data['records']))
            table(f'database-shards/{folder}-index.json', 'records', selected, lambda r: r['cardId'], shard)
            for row in incoming.get(kind, []):
                if row['id'] in selected:
                    detail(f"database-shards/{folder}/{row['id']}.json")
            group = '_groups/' + folder + '.json'
            if (out / group).is_file():
                values = {'@projection-data/database-shards/' + folder + '/' + p.name: load(p)
                          for p in sorted((out / 'database-shards' / folder).glob('*.json'))}
                write(group, values)

        media_index = load(out / 'media-index.json')
        new_index = load(new / 'media-index.json', {})
        if media_index is not None:
            records = [r for r in new_index.get('records', []) if r.get('owner', {}).get('id') in assets | selected]
            for row in records:
                self.media.update(public_paths(row, self.manifest['root']))
            allowed_urls = {self.manifest['root'] + name for name in self.media}
            for url, preview in new_index.get('bySourceUrl', {}).items():
                if url in allowed_urls and preview in allowed_urls:
                    media_index.setdefault('bySourceUrl', {})[url] = preview
            media_index['records'] = merge_rows(media_index['records'], records, assets | selected, lambda r: r.get('owner', {}).get('id'))
            # The internal hash is over the rewritten record URLs.
            media_index = json.loads(self.normalize(canonical(media_index), self.manifest))
            media_index.update(recordCount=len(media_index['records']), sha256=_sha256(media_index['records']))
            write('media-index.json', media_index)

        index = load(out / 'database-shards/manifest.json')
        if index:
            incoming_index = load(new / 'database-shards/manifest.json', {'files': []})
            by_name = {r['path']: r for r in index['files']}
            for record in incoming_index['files']:
                if (out / 'database-shards' / record['path']).is_file():
                    by_name.setdefault(record['path'], record)
            for path, record in by_name.items():
                name = locale + '/database-shards/' + path
                record.update(sha256=self.files[name], byteSize=(self.target / name).stat().st_size)
            index.update(files=list(by_name.values()), fileCount=len(by_name), totalBytes=sum(r['byteSize'] for r in by_name.values()))
            write('database-shards/manifest.json', index)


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
