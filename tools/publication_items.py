"""Reviewable content identities and explicit event relationships in a sealed release."""
from collections import defaultdict
import re


COLLECTIONS = ('memberCards', 'supportCards', 'musicTracks')
ITEM_ID = re.compile(r'(?:member-card|support-card|music|event)-[0-9]+|story-entry-[a-z0-9-]+')
GROUP_ID = re.compile(r'group-event-[0-9]+')


def event_children(event):
    children = set()

    def card(kind, identity):
        if kind in (2, 3) and identity:
            children.add(('member-card-' if kind == 2 else 'support-card-') + str(identity))

    def rewards(node):
        if isinstance(node, list):
            for row in node:
                rewards(row)
        elif isinstance(node, dict):
            card(node.get('resourceType'), node.get('resourceId'))
            for row in node.values():
                if isinstance(row, (list, dict)):
                    rewards(row)

    for key in ('pickupCards', 'achievements', 'globalAchievements', 'loopRewards', 'exchanges',
                'ranking', 'pointRules', 'challengeSongs'):
        rewards(event.get(key))
    rewards(event.get('related', {}).get('passes', []))
    for effect in event.get('effects', []):
        fields = effect.get('constraints', {})
        card(2, fields.get('memberCardId'))
        card(3, fields.get('supportCardId'))
    for pool in event.get('related', {}).get('recruitment', []):
        for kind, field in ((2, 'pickupMemberCardIds'), (3, 'pickupSupportCardIds')):
            for identity in pool.get(field, []):
                card(kind, identity)
    for song in event.get('challengeSongs', []):
        if song.get('musicId'):
            children.add('music-' + str(song['musicId']))
    for row in event.get('story', {}).get('episodes', []):
        children.add('story-entry-main-' + str(row['id']))
    return children


def item_directory(catalog, modes, library):
    """Use stable game identities in one edition. A reference never grants access."""
    items = {}
    groups = defaultdict(set)

    def add(key, kind, name):
        if not ITEM_ID.fullmatch(key) or key in items:
            raise ValueError('invalid or duplicate review item')
        items[key] = {'id': key, 'kind': kind, 'name': name or key}

    def opening(key, **fields):
        values = {name: value for name, value in fields.items() if value}
        if values:
            items[key].setdefault('opening', {}).update(values)

    for kind in COLLECTIONS:
        for row in catalog.get(kind, []):
            add(row['id'], kind, row.get('displayName') or row.get('title'))
            opening(row['id'], startAt=row.get('startAt'))
    for row in library.get('entries', []):
        add(row['id'], 'stories', row.get('title'))
        opening(row['id'], friendshipLevel=row.get('friendshipLevel'))
    for event in modes.get('events', {}).get('records', []):
        key = 'event-' + str(event['id'])
        add(key, 'events', event.get('name'))
        schedule = event.get('schedule', {})
        if schedule.get('startAt'):
            opening(key, startAt=schedule['startAt'], timeZone=schedule.get('timeZone'))
        for episode in event.get('story', {}).get('episodes', []):
            episode_key = 'story-entry-main-' + str(episode['id'])
            if episode_key not in items:
                add(episode_key, 'stories', episode.get('name'))
            if episode.get('requiredPoints'):
                details = items[episode_key].setdefault('opening', {})
                details.setdefault('eventPoints', {})[key] = episode['requiredPoints']
        groups[key].add(key)
        groups[key].update(event_children(event) & items.keys())
    for key, row in items.items():
        row['events'] = sorted(event for event, children in groups.items() if key in children)
    return items
