import json
from pathlib import Path
import tempfile
import unittest

from tools.compile_bundle import read
from tools.master_filter import filter_master


def tables(root, data):
    root.mkdir(exist_ok=True, parents=True)
    for name, rows in data.items():
        (root / f'Master{name}.json').write_text(json.dumps({'_allData': rows, 'version': 3}, indent=2))


class MasterFilterTests(unittest.TestCase):
    def test_indirect_groups_and_shared_definitions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, target = root / 'raw', root / 'filtered'
            tables(
                source,
                {
                    'MemberCard': [
                        {'_id': n, '_liveSkillID': n, '_memberCardAwakeGroup': 501} for n in (87, 88)
                    ],
                    'SupportCard': [{'_id': 87}],
                    'LiveSkill': [{'_id': i} for i in (87, 88)],
                    'LiveSkillEffect': [{'_id': 1, '_liveSkillID': 87}, {'_id': 2, '_liveSkillID': 88}],
                    'MemberCardAwake': [{'_group': 501}, {'_group': 502}],
                    'CharacterCostumeGroup': [{'_id': 1}, {'_id': 2, '_specialConditionMemberCardId': 88}],
                    'CharacterCostume': [{'_id': i, '_groupID': i} for i in (1, 2)],
                    'GachaPrize': [
                        {'_id': i, '_groupId': g, '_resourceType': kind, '_resourceId': card}
                        for i, g, kind, card in (
                            (1, 4, 2, 87),
                            (2, 4, 2, 88),
                            (3, 5, 2, 87),
                            (4, 5, 1, 88),
                            (5, 5, 3, 87),
                        )
                    ],
                    'GachaLot': [{'_lotGroupId': n, '_prizeGroupId': n} for n in (4, 5)],
                    'Gacha': [{'_id': n, '_lotGroupId': n, '_productId1': n} for n in (4, 5)],
                    'GachaProduct': [{'_id': n} for n in (4, 5)],
                    'LiveMusic': [
                        {'_id': 1, '_jacketAssetName': 'held'},
                        {'_id': 99, '_jacketAssetName': 'future'},
                    ],
                    'Degree': [
                        {'_id': n, '_imagePath': 'Image/Jacket/' + label}
                        for n, label in ((1, 'held'), (2, 'future'), (3, 'other'))
                    ],
                    'Stamp': [{'_id': 1, '_stampAsset': 'Image/Jacket/future'}],
                    'MissionReward': [{'_id': 4, '_resourceType': 17, '_resourceId': 1}],
                    'LimitedMissionGroup': [{'_id': 1, '_completeRewardIds': [4]}],
                    'LimitedMission': [{'_id': 2, '_limitedMissionGroupId': 1}],
                    'Mission': [{'_id': n, '_musicId': n} for n in (1, 99)],
                    'Event': [{'_id': n} for n in (1, 200)],
                    'EventEffect': [{'_eventId': 1, '_memberCardId': 88}],
                    'Reward': [{'_id': n, '_resourceType': 2, '_resourceId': n} for n in (87, 88)],
                    'EventGlobalAchievementReward': [
                        {'_id': i, '_eventId': event, '_rewardIds': [reward]}
                        for i, event, reward in [(1, 1, 87), (2, 1, 88), (3, 200, 87)]
                    ],
                    'TryMusic': [{'_id': n, '_eventId': e, '_liveMusicId': m}
                                 for n, e, m in [(1, 1, 1), (2, 1, 99), (3, 200, 1)]],
                    'TryMission': [{'_id': n, '_eventId': n} for n in (1, 200)],
                    'TryLevelReward': [{'_id': n, '_eventId': n} for n in (1, 200)],
                    'TryMusicTotalScoreReward': [{'_id': n, '_eventId': n} for n in (1, 200)],
                    'StoryChapter': [{'_id': 1}, {'_id': 2}],
                    'StoryEpisode': [{'_id': 3, '_chapterId': 1}, {'_id': 4, '_chapterId': 2}],
                    'StoryFriendshipEpisode': [{'_id': 3}],
                    'Parameter': [{'_id': 88}],
                },
            )
            allow = {
                k: {'status': 'approved'}
                for k in ('member-card-87', 'support-card-87', 'music-1', 'event-1', 'story-entry-main-3')
            }
            allow['music-1']['holdCoverSticker'] = True
            for key, status in [
                ('member-card-88', 'held'),
                ('event-200', 'revoked'),
                ('story-entry-friendship-3', 'pending'),
                ('music-99', 'scheduled'),
            ]:
                allow[key] = {'status': status}
            hidden = filter_master(source, target, {'entities': allow})
            self.assertTrue({'member-card-88', 'event-200', 'music-99', 'story-entry-friendship-3'} <= hidden)
            for table, ids in {
                'MemberCard': [87],
                'SupportCard': [87],
                'LiveSkill': [87],
                'LiveSkillEffect': [1],
                'CharacterCostume': [1],
                'GachaPrize': [1, 3, 4, 5],
                'Gacha': [4, 5],
                'GachaProduct': [4, 5],
                'Degree': [3],
                'Stamp': [],
                'Mission': [1],
                'LimitedMission': [],
                'EventEffect': [],
                'EventGlobalAchievementReward': [1],
                'TryMusic': [1],
                'TryMission': [1],
                'TryLevelReward': [1],
                'TryMusicTotalScoreReward': [1],
                'StoryChapter': [1],
                'StoryFriendshipEpisode': [],
            }.items():
                with self.subTest(table=table):
                    doc = read(target / f'Master{table}.json')
                    self.assertEqual(doc['version'], 3)
                    self.assertEqual([r['_id'] for r in doc['_allData']], ids)
            self.assertEqual(read(target / 'MasterMemberCardAwake.json')['_allData'], [{'_group': 501}])
            self.assertEqual(
                (source / 'MasterParameter.json').read_bytes(), (target / 'MasterParameter.json').read_bytes()
            )

    def test_shared_prizes_preserve_public_pools_and_hide_future_pickups(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp) / 'raw', Path(tmp) / 'filtered'
            tables(
                source,
                {
                    'MemberCard': [{'_id': i} for i in (87, 88)],
                    'GachaPrize': [
                        {'_groupId': group, '_resourceType': 2, '_resourceId': card, '_pickUpType': pickup}
                        for group, card, pickup in ((10, 87, 0), (10, 88, 0), (20, 88, 2), (30, 88, 0))
                    ],
                    'GachaLot': [
                        {'_id': lot, '_lotGroupId': group, '_prizeGroupId': prize}
                        for lot, group, prize in (
                            (1, 100, 10),
                            (2, 100, 30),
                            (3, 200, 10),
                            (4, 200, 20),
                            (5, 300, 30),
                        )
                    ],
                    'Gacha': [
                        {'_id': 1, '_lotGroupId': 100},  # Shared pool still has card 87.
                        {'_id': 2, '_lotGroupId': 200},  # Future pickup on top of the shared group.
                        {'_id': 3, '_lotGroupId': 300},  # All prizes removed.
                        {'_id': 4, '_lotGroupId': 100, '_pickUpSelectPrizeGroupId': 10},
                        {'_id': 5, '_lotGroupId': 100, '_eventId': 200},
                        {'_id': 6, '_lotGroupId': 100},
                        {'_id': 7, '_lotGroupId': 100, '_specialLotId': 4},
                        {'_id': 8, '_lotGroupId': 100, '_specialLotId': 3},
                    ],
                    'GachaView': [{'_gachaId': 6, '_memberCardIds': [88]}],
                },
            )
            filter_master(source, target, {'entities': {'member-card-87': {'status': 'approved'}}})
            self.assertEqual([r['_id'] for r in read(target / 'MasterGacha.json')['_allData']], [1, 8])
            self.assertEqual(
                [r['_resourceId'] for r in read(target / 'MasterGachaPrize.json')['_allData']], [87]
            )
