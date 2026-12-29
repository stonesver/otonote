"""Project a raw Master onto the approved entities for one edition."""

import json
import shutil
from collections import defaultdict
from pathlib import Path

from tools.content_master import adapt_rows
from tools.event_catalog import EventSource
from tools.event_relations import normalized
from tools.music_catalog import DIFFICULTIES
from tools.publication_items import ITEM_ID

ENTITY_TABLES = {
    'MemberCard': 'member-card',
    'SupportCard': 'support-card',
    'LiveMusic': 'music',
    'Event': 'event',
    'StoryEpisode': 'story-entry-main',
    'StoryFriendshipEpisode': 'story-entry-friendship',
}
MISSION_TABLES = (
    'Mission',
    'LimitedMission',
    'CircleMission',
    'CharacterMission',
    'InvitationMission',
    'EventMission',
    'TryMission',
    'SeasonPassMission',
)
EVENT_TABLES = (
    'EventEffect',
    'EventPickUpCard',
    'EventAchievementReward',
    'EventGlobalAchievementReward',
    'EventAchievementLoopReward',
    'EventRankingReward',
    'EventBoxGacha',
    'EventBoxGachaReward',
    'EventMission',
    'ChallengeMusic',
    'TryMusic',
    'TryLevelReward',
    'TryMusicTotalScoreReward',
)


def withheld_covers(songs, entities):
    withheld, visible = set(), set()
    for row in songs:
        jacket = row.get('_jacketAssetName')
        if jacket:
            spec = entities.get(f'music-{row["_id"]}', {})
            resource = 'Image/Jacket/' + jacket
            if spec.get('status') != 'approved' or spec.get('holdCoverSticker'):
                withheld.add(resource)
            else:
                visible.add(resource)
    # An explicit cover hold applies even when multiple songs use that jacket.
    explicit = {
        'Image/Jacket/' + r['_jacketAssetName']
        for r in songs
        if r.get('_jacketAssetName') and entities.get(f'music-{r["_id"]}', {}).get('holdCoverSticker')
    }
    return withheld - visible | explicit


def season_pass_ids(master, events, passes):
    """Use the same corroborated title and period binding as the event archive."""
    event_ids = {e['_id'] for e in events}
    allowed = {p['_id'] for p in passes if p.get('_eventId') in event_ids}
    implicit = [p for p in passes if not p.get('_eventId')]
    if implicit and events:
        for locale in ('en', 'zh-CN'):
            source = EventSource(master, locale)
            for event in events:
                title = normalized(source.name('MasterEvent', event['_id']))
                for row in implicit:
                    if (
                        event.get('_startAt')
                        and event.get('_endAt')
                        and event['_startAt'] == row.get('_startAt')
                        and event['_endAt'] == row.get('_endAt')
                        and title
                        and title in normalized(source.name('MasterSeasonPass', row['_id']))
                    ):
                        allowed.add(row['_id'])
    return allowed


def filter_master(raw_master_dir, out_master_dir, allowlist):
    source, target = Path(raw_master_dir), Path(out_master_dir)
    target.mkdir(parents=True, exist_ok=False)
    documents = {}
    changed = set()

    def rows(name):
        if name not in documents:
            path = source / f'Master{name}.json'
            documents[name] = json.loads(path.read_bytes()) if path.is_file() else {'_allData': []}
            raw = documents[name]['_allData']
            adapted = adapt_rows('Master' + name, raw)
            if adapted != raw:
                changed.add(name)
                documents[name]['_allData'] = adapted
        return documents[name]['_allData']

    def keep(name, predicate):
        original = rows(name)
        selected = [row for row in original if predicate(row)]
        if len(selected) != len(original):
            changed.add(name)
            documents[name]['_allData'] = selected

    def values(name, field='_id'):
        return {r[field] for r in rows(name) if r.get(field)}

    entities = allowlist['entities']
    approved = {k for k, v in entities.items() if ITEM_ID.fullmatch(k) and v['status'] == 'approved'}
    covers = withheld_covers(rows('LiveMusic'), entities)
    excluded = set()
    for table, prefix in ENTITY_TABLES.items():
        excluded.update(f'{prefix}-{i}' for i in values(table) if f'{prefix}-{i}' not in approved)
        keep(table, lambda r: f'{prefix}-{r["_id"]}' in approved)

    members, supports, music, events = (
        values(n) for n in ('MemberCard', 'SupportCard', 'LiveMusic', 'Event')
    )
    chapters = values('StoryEpisode', '_chapterId')
    keep('StoryChapter', lambda r: r['_id'] in chapters)
    blocked_stamps = {r['_id'] for r in rows('Stamp') if r.get('_stampAsset') in covers}
    keep('Stamp', lambda r: r['_id'] not in blocked_stamps)
    blocked_degrees = {r['_id'] for r in rows('Degree') if r.get('_imagePath') in covers}
    keep('Degree', lambda r: r['_id'] not in blocked_degrees)

    def allowed_ref(row):
        for field, ids in (
            ('_memberCardId', members),
            ('_supportCardId', supports),
            ('_musicId', music),
            ('_liveMusicId', music),
        ):
            if row.get(field) and row[field] not in ids:
                return False
        kind, identity = row.get('_resourceType'), row.get('_resourceId')
        if kind == 9:
            return identity not in blocked_stamps
        if kind == 17:
            return identity not in blocked_degrees
        return kind not in (2, 3, 8) or identity in {2: members, 3: supports, 8: music}[kind]

    def allowed_prize(row):
        return row['_resourceType'] not in (2, 3) or allowed_ref(row)

    withheld_prizes = [r for r in rows('GachaPrize') if not allowed_prize(r)]
    withheld_groups = {r['_groupId'] for r in withheld_prizes}
    withheld_pickups = {r['_groupId'] for r in withheld_prizes if r.get('_pickUpType') == 2}
    bad_views = {
        r['_gachaId']
        for r in rows('GachaView')
        if set(r.get('_memberCardIds', [])) - members or set(r.get('_supportCardIds', [])) - supports
    }
    prize_groups_by_lot_group = defaultdict(set)
    prize_group_by_lot_id = {}
    for lot in rows('GachaLot'):
        prize_groups_by_lot_group[lot['_lotGroupId']].add(lot['_prizeGroupId'])
        if lot.get('_id'):
            prize_group_by_lot_id[lot['_id']] = lot['_prizeGroupId']
    keep('GachaPrize', allowed_prize)
    remaining_groups = {r['_groupId'] for r in rows('GachaPrize')}

    def allowed_pool(r):
        groups = prize_groups_by_lot_group[r['_lotGroupId']]
        if r.get('_specialLotId') in prize_group_by_lot_id:
            groups = groups | {prize_group_by_lot_id[r['_specialLotId']]}
        return (
            r['_id'] not in bad_views
            and groups.isdisjoint(withheld_pickups)
            and not groups.isdisjoint(remaining_groups)
            and r.get('_pickUpSelectPrizeGroupId') not in withheld_groups
            and (not r.get('_eventId') or r['_eventId'] in events)
        )

    keep('Gacha', allowed_pool)
    pools = values('Gacha')
    keep('GachaView', lambda r: r['_gachaId'] in pools)
    lots = values('Gacha', '_lotGroupId')
    special = values('Gacha', '_specialLotId')
    products = values('Gacha', '_vipRankBonusProductId') | {
        r.get(f'_productId{i}') for r in rows('Gacha') for i in range(1, 5)
    }
    keep('GachaLot', lambda r: r['_lotGroupId'] in lots or r.get('_id') in special)
    keep('GachaProduct', lambda r: r['_id'] in products)
    keep('GekisouLiveRankReward', allowed_ref)

    for suffix in ('Awake', 'AwakeResource', 'Level', 'Rank'):
        groups = values('MemberCard', '_memberCard' + suffix + 'Group')
        keep(
            'MemberCard' + suffix,
            lambda r: (
                r.get('_memberCardId') in members if r.get('_memberCardId') else r.get('_group') in groups
            ),
        )
    for suffix in ('Level', 'Rank'):
        groups = values('SupportCard', '_supportCard' + suffix + 'Group')
        keep('SupportCard' + suffix, lambda r: r.get('_group') in groups)
    keep(
        'CharacterCostumeGroup',
        lambda r: not r.get('_specialConditionMemberCardId') or r['_specialConditionMemberCardId'] in members,
    )
    groups = values('CharacterCostumeGroup')
    keep('CharacterCostume', lambda r: allowed_ref(r) and (not r.get('_groupID') or r['_groupID'] in groups))
    for name, owner, fields in (
        ('LeaderSkill', 'MemberCard', ('_leaderSkillID',)),
        ('LiveSkill', 'MemberCard', ('_liveSkillID',)),
        ('GekisouSkill', 'MemberCard', ('_gekisouSkillID',)),
        ('SupportSkill', 'SupportCard', ('_supportSkillId01', '_supportSkillId02')),
        ('GekisouSupportSkill', 'SupportCard', ('_gekisouSupportSkillId01', '_gekisouSupportSkillId02')),
    ):
        ids = set().union(*(values(owner, field) for field in fields))
        effect_fk = '_' + name[0].lower() + name[1:] + 'ID'
        keep(name, lambda r: r['_id'] in ids)
        keep(name + 'Effect', lambda r: r.get(effect_fk) in ids)

    keep('Reward', allowed_ref)
    rewards = values('Reward')
    for name in EVENT_TABLES:
        keep(
            name,
            lambda r: (
                r.get('_eventId') in events and allowed_ref(r) and set(r.get('_rewardIds', [])) <= rewards
            ),
        )
    for prefix in ('Live', 'ChallengeLive'):
        for suffix, key in (('Point', '_group'), ('Reward', '_eventGroup')):
            name = prefix + 'Event' + suffix
            groups = values('Event', '_' + name[0].lower() + name[1:] + 'Group')
            keep(
                name,
                lambda r: (
                    allowed_ref(r) and (r['_eventId'] in events if '_eventId' in r else r.get(key) in groups)
                ),
            )
    groups = values('ChallengeMusic', '_rankingRewardGroup')
    keep(
        'ChallengeMusicRankingReward',
        lambda r: (
            set(r.get('_rewardIds', [])) <= rewards
            and (r['_eventId'] in events if '_eventId' in r else r.get('_group') in groups)
        ),
    )
    keep('ChallengeMusicBoostBonus', lambda r: '_eventId' not in r or r['_eventId'] in events)

    for name, field in (
        ('LiveMusicScoreReward', '_scoreRankRewardGroup'),
        ('LiveMusicComboReward', '_comboRewardGroup'),
        ('LiveMusicScoreRank', '_liveScoreRankGroup'),
    ):
        groups = values('LiveMusic', field)
        keep(
            name,
            lambda r: (
                allowed_ref(r) and (r['_musicId'] in music if '_musicId' in r else r.get('_group') in groups)
            ),
        )
    score_ids = {r.get(field) for r in rows('LiveMusic') for _, field in DIFFICULTIES}
    keep(
        'LiveMusicScore', lambda r: r.get('_musicId', r.get('_liveMusicId')) in music or r['_id'] in score_ids
    )
    passes = season_pass_ids(source, rows('Event'), rows('SeasonPass'))
    keep('SeasonPass', lambda r: r['_id'] in passes)
    levels = values('SeasonPass', '_levelGroup')

    def pass_child(row):
        return row['_eventId'] in events if '_eventId' in row else row.get('_seasonPassId') in passes

    keep(
        'SeasonPassLevel', lambda r: r['_eventId'] in events if '_eventId' in r else r.get('_group') in levels
    )
    keep('SeasonPassReward', allowed_ref)
    rewards = values('SeasonPassReward')
    keep('SeasonPassLevelReward', lambda r: pass_child(r) and set(r.get('_rewardIds', [])) <= rewards)
    reward_ids = {i for r in rows('SeasonPassLevelReward') for i in r.get('_rewardIds', [])}
    keep('SeasonPassReward', lambda r: r['_eventId'] in events if '_eventId' in r else r['_id'] in reward_ids)
    keep('SeasonPassMission', pass_child)
    keep('MissionReward', allowed_ref)
    rewards = values('MissionReward')
    keep('LimitedMissionGroup', lambda r: allowed_ref(r) and set(r.get('_completeRewardIds', [])) <= rewards)
    limited = values('LimitedMissionGroup')
    for name in MISSION_TABLES:
        keep(
            name,
            lambda r: (
                allowed_ref(r)
                and (not r.get('_eventId') or r['_eventId'] in events)
                and (not r.get('_storyChapterId') or r['_storyChapterId'] in chapters)
                and set(r.get('_missionRewardIds', [])) <= rewards
                and (not r.get('_limitedMissionGroupId') or r['_limitedMissionGroupId'] in limited)
            ),
        )
    limited = values('LimitedMission', '_limitedMissionGroupId')
    keep('LimitedMissionGroup', lambda r: r['_id'] in limited)
    keep('ExchangeProduct', allowed_ref)
    for path in sorted(source.glob('Master*.json')):
        name = path.stem.removeprefix('Master')
        if name in changed:
            (target / path.name).write_text(
                json.dumps(documents[name], ensure_ascii=False, separators=(',', ':'))
            )
        else:
            shutil.copyfile(path, target / path.name)
    return excluded
