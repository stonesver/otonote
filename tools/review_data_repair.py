"""Repair rules for public content using a manifest-verified review candidate."""
import json

from tools.arena_content import validate_arena_publication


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


def apply_repair(view, locale, target):
    key = 'supplemental/formal-scoring-rules.json' if target == 'growth-rules' else 'projection/arena.json'
    current_path = view.updated['locales'][locale]['files'][key]['path']
    candidate_path = view.manifest['locales'][locale]['files'][key]['path']
    current = json.loads((view.target / current_path).read_bytes())
    candidate = json.loads((view.source / candidate_path).read_bytes())
    if target == 'growth-rules':
        catalog_path = view.updated['locales'][locale]['files']['projection/catalog.json']['path']
        catalog = json.loads((view.target / catalog_path).read_bytes())
        repaired = repair_growth(current, candidate, catalog, view.approved)
    else:
        repaired = repair_arena(current, candidate, view.manifest)
    view.json(current_path, repaired)
