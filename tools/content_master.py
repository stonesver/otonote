"""Master fields consumed by both editions. Keep verified source bytes intact."""
from __future__ import annotations

from tools.card_taxonomy import ATTRIBUTE_DEFINITIONS, RARITY_DEFINITIONS


FEATURES = {
    'MasterCharacter': 'characters', 'MasterBand': 'characters',
    'MasterMemberCard': 'cards', 'MasterSupportCard': 'cards',
    'MasterLiveMusic': 'music', 'MasterLiveMusicScore': 'music', 'MasterSound': 'music',
    'MasterEvent': 'events', 'MasterEventEffect': 'events', 'MasterChallengeMusic': 'events',
    'MasterGacha': 'gacha', 'MasterItem': 'items', 'MasterBandItem': 'items',
    'MasterAdv': 'stories', 'MasterStoryEpisode': 'stories', 'MasterStoryFriendshipEpisode': 'stories',
    'MasterStoryHomeSpotTapTalkEpisode': 'stories', 'MasterStoryLiveResultEpisode': 'stories',
}


class MasterSchemaError(ValueError):
    reason_code = 'master_schema_changed'

    def __init__(self, table, field, problem):
        self.detail_code = FEATURES.get(table, 'master')
        super().__init__(f'{self.detail_code}: {table}.{field} {problem}')


# Master uses both Id and ID (e.g. Character._bandID and BandItem._bandId).
# Limit spelling variants to these consumers. Never case-fold arbitrary keys,
# especially new skill-effect fields that need a mechanism review.
ID_FIELDS = {
    'MasterCharacter': ('_bandID', '_nameTextID'),
    'MasterBand': ('_nameTextID',),
    'MasterMemberCard': ('_assetID', '_characterID', '_nameTextID', '_leaderSkillID', '_liveSkillID', '_gekisouSkillID'),
    'MasterSupportCard': ('_assetID', '_characterIDs', '_nameTextID', '_supportSkillId01', '_supportSkillId02',
                          '_gekisouSupportSkillId01', '_gekisouSupportSkillId02'),
    'MasterBandItem': ('_bandId',),
    'MasterEvent': ('_nameTextId',),
    'MasterLiveMusic': ('_titleTextID', '_musicSoundID', '_jingleSoundID', '_bestMusicTagIDs',
                        '_easyID', '_normalID', '_hardID', '_expertID'),
    'MasterSound': ('_soundCueSheetID',),
    'MasterStoryEpisode': ('_advId',),
    'MasterStoryFriendshipEpisode': ('_advId',),
    'MasterStoryHomeSpotTapTalkEpisode': ('_advId',),
    'MasterStoryLiveResultEpisode': ('_advId',),
}
ALIASES = {
    name: {key.replace('ID', 'Id') if 'ID' in key else key.replace('Id', 'ID'): key for key in fields}
    for name, fields in ID_FIELDS.items()
}
# The original ChallengeMusic column is spelled _stratAt in the JP Master.
ALIASES['MasterChallengeMusic'] = {'_stratAt': '_startAt'}

EVENT_MODES = {1: 'challenge_live', 2: 'trial_live'}
BONUS_TYPES = {0: 'EventPoint', 1: 'EventItem', 2: 'ParameterAll',
               3: 'ParameterPfm', 4: 'ParameterTec', 5: 'ParameterVis'}
GEKISOU_MISSIONS = {
    1: {'type': 'combo', 'label': 'COMBO'},
    2: {'type': 'luck', 'label': 'LUCK'},
    3: {'type': 'just', 'label': 'JUST'},
}
ATTRIBUTES = {v['code'] for v in ATTRIBUTE_DEFINITIONS}
CARD_ENUMS = {'_cardType': ATTRIBUTES, '_rarity': {v['code'] for v in RARITY_DEFINITIONS}}
ENUMS = {
    'MasterMemberCard': CARD_ENUMS, 'MasterSupportCard': CARD_ENUMS,
    'MasterLiveMusic': {'_musicType': ATTRIBUTES, **{f'_gekisouMission{i}': GEKISOU_MISSIONS for i in (1, 2, 3)}},
    'MasterEvent': {'_eventType': EVENT_MODES},
    'MasterEventEffect': {'_eventBonusType': BONUS_TYPES},
}


def adapt_rows(name, rows):
    """Return canonical consumer keys without altering input rows or dropping unrelated fields."""
    aliases = ALIASES.get(name, {})
    enums = ENUMS.get(name, {})
    if not aliases and not enums:
        return rows
    result = []
    for original in rows:
        row = original
        for alias, key in aliases.items():
            if alias not in row:
                continue
            if row is original:
                row = original.copy()
            value = row.pop(alias)
            if alias == '_stratAt' and key in row:
                # JP can keep the empty legacy column alongside the new one.
                if value in ('', None):
                    continue
                if row[key] in ('', None):
                    row[key] = value
            if key in row and (type(value) is not type(row[key]) or value != row[key]):
                raise MasterSchemaError(name, key, 'has conflicting aliases')
            row[key] = value
        for key, known in enums.items():
            if key in row and (type(row[key]) is not int or row[key] not in known):
                raise MasterSchemaError(name, key, 'has an unknown enum')
        result.append(row)
    return result


def require_fields(name, row, *fields):
    for key in fields:
        value = row.get(key)
        if value is None or value == '':
            raise MasterSchemaError(name, key, 'is required')
        if key in ('_characterIDs', '_bestMusicTagIDs'):
            if not isinstance(value, list) or any(type(item) is not int for item in value):
                raise MasterSchemaError(name, key, 'requires integer IDs')
        elif key in ('_bannerAssetName', '_jacketAssetName', '_musicScoreTextFileName', '_advEpisodeAsset'):
            if not isinstance(value, str):
                raise MasterSchemaError(name, key, 'requires a resource name')
        elif key not in ('_nameTextID', '_titleTextID') and type(value) is not int:
            raise MasterSchemaError(name, key, 'requires an integer')


# Required only on the complete input path. Individual projections also read
# sparse, filtered tables and only consume their own subset of these columns.
REQUIRED = {
    'MasterCharacter': ('_id', '_bandID', '_nameTextID'),
    'MasterBand': ('_id', '_nameTextID'),
    'MasterMemberCard': ('_id', '_assetID', '_characterID', '_leaderSkillID', '_liveSkillID', '_gekisouSkillID'),
    'MasterSupportCard': ('_id', '_assetID', '_characterIDs', '_supportSkillId01', '_supportSkillId02',
                          '_gekisouSupportSkillId01', '_gekisouSupportSkillId02'),
    'MasterLiveMusic': ('_id', '_titleTextID', '_jacketAssetName', '_musicSoundID', '_bestMusicTagIDs',
                        '_easyID', '_normalID', '_hardID', '_expertID'),
    'MasterLiveMusicScore': ('_id',),
    'MasterEvent': ('_id',),
    'MasterGacha': ('_bannerAssetName',),
    'MasterBandItem': ('_id', '_bandId'),
    'MasterAdv': ('_id',),
    'MasterStoryEpisode': ('_advId',),
    'MasterStoryFriendshipEpisode': ('_advId',),
}


def current_rows(name, document):
    rows = document.get('_allData') if isinstance(document, dict) else None
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise MasterSchemaError(name, '_allData', 'requires an array of records')
    rows = adapt_rows(name, rows)
    fields = (*REQUIRED.get(name, ()), *ENUMS.get(name, ()))
    if fields:
        seen = set()
        for row in rows:
            require_fields(name, row, *fields)
            if '_id' in fields:
                if row['_id'] in seen:
                    raise MasterSchemaError(name, '_id', 'is duplicated')
                seen.add(row['_id'])
    return rows
