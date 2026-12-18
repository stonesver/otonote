"""Repair rules for public content using a manifest-verified review candidate."""
import hashlib
import json
import os
import re

from tools.arena_content import validate_arena_publication
from tools.scoring_content import TRIAL_FIELDS, project_trial_rows


TARGETS = {'growth-rules', 'arena-rules'}
GROWTH_TABLES = ('Character', 'MemberCardLevel', 'MemberCardLevelLimit', 'MemberCardAwake',
                 'MemberCardRank', 'SupportCardLevel', 'SupportCardRank')
CARD_EFFECTS = {
    'MemberCard': (
        ('LeaderSkillEffect', '_leaderSkillID', ('_leaderSkillID',)),
        ('LiveSkillEffect', '_liveSkillID', ('_liveSkillID',)),
        ('GekisouSkillEffect', '_gekisouSkillID', ('_gekisouSkillID',)),
    ),
    'SupportCard': (
        ('SupportSkillEffect', '_supportSkillID', ('_supportSkillId01', '_supportSkillId02')),
        ('GekisouSupportSkillEffect', '_gekisouSupportSkillID', ('_gekisouSupportSkillId01', '_gekisouSupportSkillId02')),
    ),
}
CARD_TYPES = (('member', 'MemberCard'), ('support', 'SupportCard'))
CONDITION_GROUPS = ('_skillConditionGroup', '_skillTriggerConditionGroup', '_skillReleaseConditionGroup',
                    '_effectExecuteLimitResetConditionGroup')


def repair_growth(current, candidate, catalog, approved):
    if any(current.get(key) != candidate.get(key) for key in ('schemaVersion', 'ruleSetVersion', 'native')):
        raise ValueError('growth repair requires the same calculation model')
    tables, incoming = current['tables'], candidate['tables']
    if any(tables.get(name) != incoming.get(name) for name in GROWTH_TABLES):
        raise ValueError('growth rule inputs changed beyond the published card definitions')

    def include(table, key, ids):
        ids = set(ids) - {0, None}
        if not ids:
            return []
        rows = [row for row in incoming[table] if row[key] in ids]
        if {row[key] for row in rows} != ids:
            raise ValueError('candidate is missing an approved card rule or dependency')
        existing = {row['_id']: row for row in tables[table]}
        if any(row['_id'] in existing and existing[row['_id']] != row for row in rows):
            raise ValueError('candidate changes an existing card rule')
        added = [row for row in rows if row['_id'] not in existing]
        tables[table].extend(added)
        if added and 'masterSha256' in current:
            source = 'Master' + table
            current['masterSha256'][source] = candidate['masterSha256'][source]
        return rows

    effects = []
    for kind, table in CARD_TYPES:
        published = {int(row['id'].removeprefix(kind + '-card-'))
                     for row in catalog.get(kind + 'Cards', []) if row['id'] in approved}
        cards = include(table, '_id', published - {row['_id'] for row in tables[table]})
        for effect_table, key, fields in CARD_EFFECTS[table]:
            effects.extend(include(effect_table, key, (card.get(field) for card in cards for field in fields)))
        if table == 'MemberCard':
            include('LiveSkill', '_id', (card.get('_liveSkillID') for card in cards))
            include('GekisouSkill', '_id', (card.get('_gekisouSkillID') for card in cards))
        else:
            include('GekisouSupportSkill', '_id', (card.get(field) for card in cards
                    for field in ('_gekisouSupportSkillId01', '_gekisouSupportSkillId02')))
    groups = include('SkillConditionSet', '_group', (row.get(field) for row in effects for field in CONDITION_GROUPS))
    conditions = include('SkillCondition', '_id', (value for row in groups for value in row['_conditionIds']))
    cumulative = include('SkillCumulativeCondition', '_id', (row.get('_skillCumulativeConditionID') for row in effects))
    include('SkillTarget', '_id', (value for row in effects + conditions + cumulative
            for field in ('_skillTargetIDs', '_conditionTargetIDs') for value in row.get(field, [])))
    return current


def repair_arena(current, candidate, manifest):
    validate_arena_publication(candidate, manifest['contentReleaseId'], 'global')
    if (candidate.get('sourceMasterVersion') != manifest['releaseRecord']['masterVersion']
            or candidate.get('sourceMasterVersions', {}).keys() != set(current['serverScopes'])
            or not all(candidate['capabilities'].get(key) for key in ('conditions', 'ranks'))
            or any(current[key] != candidate[key] for key in ('leagues', 'ranks', 'completeRankBands'))
            or {row['id'] for row in current['seasons']} != {row['id'] for row in candidate['seasons']}):
        raise ValueError('Arena repair requires the same published season and rank scope')
    # Keep the public rules and conditions outside the rank reader's input.
    return {**current, **{key: candidate[key] for key in
            ('seasons', 'sourceMasterVersion', 'sourceMasterVersions')}}


# Older review candidates predate the TryMusic projection. Pin the reviewed
# supplement in the operation so an interrupted publication retries the same input.
TRIAL_REPAIR = re.compile(r'trial-rules-([1-9][0-9]*):([a-f0-9]{64})')


def read_trial_supplement(digest, manifest):
    from tools.r2_content import S3Bucket
    bucket = S3Bucket.from_environment()
    bucket.bucket = os.environ['R2_PRIVATE_BUCKET']
    obj = bucket.get('state/objects/' + digest)
    if not obj or hashlib.sha256(obj[0]).hexdigest() != digest:
        raise ValueError('reviewed trial songs do not match their digest')
    supplement = json.loads(obj[0])
    if (supplement['region'] != manifest['region'] or
            supplement['masterVersion'] != manifest['releaseRecord']['masterVersion']):
        raise ValueError('reviewed trial songs belong to another Master')
    return supplement


def repair_trial(current, candidate, catalog, public_events, event_id, songs, trial_tables=None):
    if any(current.get(key) != candidate.get(key) for key in ('schemaVersion', 'ruleSetVersion', 'native')):
        raise ValueError('trial repair requires the same scoring model')
    tables, incoming = current['tables'], candidate['tables']
    if (not any(row['id'] == event_id and row.get('eventType') == 2 for row in public_events)
            or not any(row['_id'] == event_id and row['_eventType'] == 2 for row in incoming['Event'])):
        raise ValueError('trial repair needs a published trial event')
    tracks = {row['masterId'] for row in catalog['musicTracks']}
    songs = [row for row in songs if row['_eventId'] == event_id and row['_liveMusicId'] in tracks]
    if not songs:
        raise ValueError('no published trial songs')
    track_ids = {row['_liveMusicId'] for row in songs}
    track_keys = {f'music-{i}' for i in track_ids}
    charts = {row['masterId'] for row in catalog['musicCharts'] if row['trackId'] in track_keys}

    def merge(name, rows):
        by_id = {row['_id']: row for row in tables.get(name, [])}
        by_id.update((row['_id'], row) for row in rows)
        tables[name] = list(by_id.values())

    event = next(r for r in incoming['Event'] if r['_id'] == event_id)
    merge('Event', [event])
    merge('LiveEventPoint', (r for r in incoming['LiveEventPoint'] if r['_group'] == event['_liveEventPointGroup']))
    merge('LiveEventReward', (r for r in incoming['LiveEventReward']
                              if r['_eventGroup'] == event['_liveEventRewardGroup']
                              and r['_resourceType'] == 1 and r['_resourceId'] == event['_eventItemId']))
    for name in ('TryMusic', 'EventEffect'):
        tables[name] = [r for r in tables.get(name, []) if r['_eventId'] != event_id]
    merge('TryMusic', songs)
    # Older approved snapshots only have songs. Only an explicit, digest-bound
    # bundle can replace mission inputs, and only for the requested public event.
    if trial_tables is not None:
        for name in TRIAL_FIELDS:
            rows = trial_tables.get(name)
            if not isinstance(rows, list) or not rows or any(r['_eventId'] != event_id for r in rows):
                raise ValueError('trial supplement must contain one complete event')
            others = [r for r in tables.get(name, []) if r['_eventId'] != event_id]
            tables[name] = others + project_trial_rows(name, rows)
    member_ids = {row['masterId'] for row in catalog['memberCards']}
    support_ids = {row['masterId'] for row in catalog['supportCards']}
    merge('EventEffect', (r for r in incoming['EventEffect'] if r['_eventId'] == event_id
                          and (not r.get('_memberCardId') or r['_memberCardId'] in member_ids)
                          and (not r.get('_supportCardId') or r['_supportCardId'] in support_ids)))
    music = [r for r in incoming['LiveMusic'] if r['_id'] in track_ids]
    merge('LiveMusic', music)
    rank_groups = {r['_liveScoreRankGroup'] for r in music}
    merge('LiveScoreRank', (r for r in incoming['LiveScoreRank'] if r['_group'] in rank_groups))
    merge('LiveMusicScore', (r for r in incoming['LiveMusicScore'] if r['_id'] in charts))
    return current


def apply_repair(view, locale, target):
    trial = TRIAL_REPAIR.fullmatch(target)
    key = 'projection/arena.json' if target == 'arena-rules' else 'supplemental/formal-scoring-rules.json'
    current_path = view.updated['locales'][locale]['files'][key]['path']
    candidate_path = view.manifest['locales'][locale]['files'][key]['path']
    current = json.loads((view.target / current_path).read_bytes())
    candidate = json.loads((view.source / candidate_path).read_bytes())
    if target == 'growth-rules' or trial:
        catalog_path = view.updated['locales'][locale]['files']['projection/catalog.json']['path']
        catalog = json.loads((view.target / catalog_path).read_bytes())
        if trial:
            event_id, digest = trial.groups()
            path = view.updated['locales'][locale]['files']['projection/game-modes.json']['path']
            events = json.loads((view.target / path).read_bytes())['events']['records']
            supplement = read_trial_supplement(digest, view.manifest)
            if ('trialTables' in supplement and
                    view.updated['releaseRecord']['masterVersion'] != supplement['masterVersion']):
                raise ValueError('published trial and supplement belong to different Masters')
            repaired = repair_trial(current, candidate, catalog, events, int(event_id),
                                    supplement['songs'], supplement.get('trialTables'))
        else:
            repaired = repair_growth(current, candidate, catalog, view.approved)
    else:
        repaired = repair_arena(current, candidate, view.manifest)
    view.json(current_path, repaired)
