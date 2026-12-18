import json
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from tests.test_r2_content import fixture
from tests.test_r2_shared_media import TrackedBucket, reseal
from tools import publication_review as review, r2_content, r2_publication
from tools.r2_content import canonical, digest
from tools.r2_shared_media import SharedMediaResolver, _control, load_first_seen


class ItemPublicationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bucket = TrackedBucket()
        self.baseline = self.prepare('a', False)
        r2_content.promote(self.bucket, self.root/'a','global','none',source_run='seed')
        review.bootstrap(self.bucket)
        self.candidate = self.prepare('b', True)
        r2_publication.record(self.bucket, self.root/'b', 'global','100_1',digest(self.bucket.get('content/current.json')[0]))

    def prepare(self, key, updated, *, cover=False, related_song=False, repair=False):
        root = self.root / key
        ident = key*24
        pointer_path = fixture(root, release_id=ident)
        release = root/'releases'/ident
        manifest = json.loads((release/'manifest.json').read_text())
        master = ('1' if repair else '0') * 32
        manifest['releaseRecord'] = {'masterVersion': master}
        prefix = manifest['root']
        for locale in ('en','zh-CN'):
            catalog = {'musicTracks': [{'id':'music-1','title':'Old'}], 'memberCards': [], 'assets': []}
            event = []
            entries = []
            extra = {}
            if updated:
                catalog['musicTracks'] += [{'id': 'music-2','title':'Held song','audioUrl':prefix+'public/media/held.m4a'},
                                           {'id': 'music-3','title':'Single','audioUrl':prefix+'public/media/single.m4a'}]
                catalog['memberCards'] = [{'id':'member-card-5','displayName':'Gift','primaryAssetId':'asset-5'}]
                catalog['assets'] = [{'id':'asset-5','previewUrl':prefix+'public/media/card.png'}]
                entries = [{'id':'story-entry-main-10','title':'Chapter','chapterId':1}]
                event = [{'id': 4,'name':'Event','challengeSongs':[{'musicId':2,'name':'Held song'}],
                          'story':{'episodes':[{'id':10,'name':'Chapter'}]}}]
                if related_song:
                    event[0]['related'] = {'passes': [{'missions': [{'stages': [{'description': 'Clear Single',
                        'related': [{'name': 'Single', 'href': '/music/music-3/'}]}]}]}]}
                extra = {'story-text/story-entry-main-10.json':{'id':'story-entry-main-10','lines':['hidden dialogue']}}
                (release/locale/'unlisted.json').write_bytes(b'{"private":true}')
                extra['global-systems.json'] = {'missions': [{'title':'Completion challenges',
                    'stages':[{'description':'Clear Single', 'related':[{'name':'Single','href':'/music/music-3/'}]},
                              {'description':'Clear Old', 'related':[{'name':'Old','href':'/music/music-1/'}]}]}]}
                for file in ('held.m4a','single.m4a','card.png','orphan.png'):
                    (release/'public/media'/file).write_bytes(file.encode())
            catalog['memberCards'].append({'id': 'member-card-87'})
            if repair:
                catalog['supportCards'] = [{'id': 'support-card-8'}]
            scopes = ('global-hmt', 'global-en', 'global-kr')
            arena = dict(schemaVersion=1, sourceReleaseId='sample', region='global',
                         sourceMasterVersion=master, sourceMasterVersions=dict.fromkeys(scopes, master),
                         serverScopes=list(scopes), capabilities={'conditions': True, 'ranks': True},
                         seasons=[], leagues=[], ranks=[], completeRankBands=[], regulations=[], basePoints=[], rewards=[])
            rules = {'sourceReleaseId': 'sample', 'schemaVersion': 1, 'ruleSetVersion': 'test',
                     'tables': {'MemberCard': [{'_id': 87, '_leaderSkillID': 10}] if repair else [],
                                'SupportCard': [{'_id': 8, '_supportSkillId01': 20}] if repair else [],
                                'LeaderSkillEffect': [{'_id': 1, '_leaderSkillID': 10}] if repair else [],
                                'SupportSkillEffect': [{'_id': 2, '_supportSkillID': 20}] if repair else []}}
            docs = {'catalog.json':catalog,'game-modes.json':{'events':{'records':event}},
                    'story-library.json':{'entries':entries,'chapters':[]}, 'arena.json': arena,
                    '_supplemental/formal-scoring-rules.json': rules, **extra}
            if cover:
                resource = 'Image/Jacket/cover'
                track = next(t for t in catalog['musicTracks'] if t['id']=='music-3')
                track['jacketAssetId'] = 'jacket'
                catalog['assets'].append({'id':'jacket','containerPath':'Assets/AddressableResources/'+resource+'.png'})
                sticker = {'id':7,'title':'Cover sticker','sourceResource':resource,
                           'image':prefix+'public/gallery/art.png','thumbnail':prefix+'public/gallery/thumb.webp'}
                docs['gallery.json'] = {'stickers':[sticker,{'id':8,'title':'Other sticker','sourceResource':'other'}]}
                reward = {'resourceType':17,'resourceId':7,'count':1,'name':'Cover sticker','imagePath':resource}
                other = {'resourceType':1,'resourceId':1,'count':2,'name':'Independent reward'}
                stages = [{'id':i,'description':'Mission','sectionId':'tasks','isCharacterTemplate':False,'related':[],'rewards':rewards}
                          for i,rewards in enumerate([[reward],[reward,other],[other]])]
                docs['global-systems.json'] = {'missions':[{'id':1,'stages':stages,'sections':[{'id':'tasks','taskCount':3}],
                    'completeRewards':[],'rewardNames':['Cover sticker','Independent reward']}]}
                rewardfiles = [{'imagePath':resource,'file':'cover.webp'},{'imagePath':'other','file':'other.webp'}]
                docs['_supplemental/mission-rewards.json'] = rewardfiles
                aux = {'gallery':{'assets':[{'kind':'stickers','id':7,'image':'art.png','thumbnail':'thumb.webp'},
                                           {'kind':'stickers','id':8,'image':'other.png'}]},'mission-rewards':rewardfiles}
                for group, value in aux.items():
                    folder = release/'public'/group
                    folder.mkdir(exist_ok=True)
                    (folder/'manifest.json').write_bytes(canonical(value))
                    for file in (['art.png','thumb.webp','other.png'] if group=='gallery' else ['cover.webp','other.webp']):
                        (folder/file).write_bytes(file.encode())
            for name, data in docs.items():
                path = release/locale/name
                path.parent.mkdir(parents=True, exist_ok=True)
                raw = canonical(data)
                path.write_bytes(raw)
                record_key = name.removeprefix('_') if name.startswith('_supplemental/') else 'projection/'+name
                manifest['locales'][locale]['files'][record_key] = {'path':locale+'/'+name,'sha256':digest(raw),'bytes':len(raw)}
        (release/'manifest.json').write_bytes(canonical(manifest))
        ptr = json.loads(pointer_path.read_bytes())
        ptr['sha256'] = digest(canonical(manifest))
        pointer_path.write_bytes(canonical(ptr))
        reseal(root, ident)
        r2_content.upload_release(self.bucket, root, 'global', shared_media=True)
        return ptr

    def decide(self, action, key):
        row, _ = review.read(self.bucket, 'global')
        review.decide(self.bucket, 'global', row['publication'], row['revision'], action, target=key)
        return review.process(self.bucket, 'global', source_run='test')

    def public(self):
        ptr = json.loads(self.bucket.get('content/current.json')[0])
        raw = self.bucket.get(ptr['manifest'].lstrip('/'))[0]
        manifest = json.loads(raw)
        resolver = SharedMediaResolver(_control(self.bucket), manifest['root'].split('/')[3], raw)
        files = {name: json.loads(data) for name,data in self.bucket.objects.items() if name.startswith(manifest['root'].lstrip('/'))}
        return ptr, files, resolver.all_records()

    def test_trial_rules_repair_limits_songs_charts_and_effects_to_public_scope(self):
        from tools.review_data_repair import repair_trial
        current = {'tables': {'Event': [{'_id': 1, '_eventType': 1}]}}
        incoming = {'tables': {'Event': [{'_id': 2, '_eventType': 2, '_liveEventPointGroup': 7, '_liveEventRewardGroup': 5, '_eventItemId': 9}],
                    'EventEffect': [{'_id': 3, '_eventId': 2}, {'_id': 4, '_eventId': 2, '_memberCardId': 7}],
                    'LiveEventPoint': [{'_id': i, '_group': i} for i in (7, 8)],
                    'LiveEventReward': [{'_id': i, '_eventGroup': 5, '_resourceType': 1, '_resourceId': i} for i in (9, 10)],
                    'LiveScoreRank': [{'_id': i, '_group': i} for i in (10, 20)],
                    'LiveMusic': [{'_id': i, '_liveScoreRankGroup': i} for i in (10, 20)], 'LiveMusicScore': [{'_id': 100}, {'_id': 200}]}}
        catalog = {'musicTracks': [{'masterId': 10}], 'musicCharts': [{'masterId': 100, 'trackId': 'music-10'}],
                   'memberCards': [], 'supportCards': []}
        songs = [{'_id': i, '_eventId': 2, '_liveMusicId': i, '_liveMusicType': 1} for i in (10, 20)]
        events = [{'id': 2, 'eventType': 2}]
        for _ in range(2):
            tables = repair_trial(current, incoming, catalog, events, 2, songs)['tables']
            self.assertEqual([r['_id'] for r in tables['Event']], [1, 2])
            for key, expected in [('TryMusic', 10), ('LiveMusic', 10), ('LiveMusicScore', 100), ('EventEffect', 3),
                                  ('LiveEventPoint', 7), ('LiveEventReward', 9), ('LiveScoreRank', 10)]:
                self.assertEqual([r['_id'] for r in tables[key]], [expected])
        from tools.scoring_content import TRIAL_FIELDS
        extra = {key: [{**dict.fromkeys(fields, 1), '_eventId': 2, '_rewardIds': [5], 'private': 'drop'}]
                 for key, fields in TRIAL_FIELDS.items()}
        current['tables']['TryMission'] = [{'_eventId': 1, '_id': 7}]
        for _ in range(2):
            tables = repair_trial(current, incoming, catalog, events, 2, songs, extra)['tables']
            self.assertEqual([r['_eventId'] for r in tables['TryMission']], [1, 2])
            for name, fields in TRIAL_FIELDS.items():
                self.assertEqual(set(tables[name][-1]), set(fields))
        repair_trial(current, incoming, catalog, events, 2, songs)
        self.assertEqual(len(current['tables']['TryMission']), 2)
        with self.assertRaisesRegex(ValueError, 'complete event'):
            repair_trial(current, incoming, catalog, events, 2, songs, {'TryMission': [{'_eventId': 3}]})
        with self.assertRaisesRegex(ValueError, 'published trial'):
            repair_trial(current, incoming, catalog, [], 2, songs)

    def test_group_hold_partial_publish_then_withdraw_and_reapprove(self):
        baseline = load_first_seen(self.bucket, 'global')
        single_sha = digest(b'single.m4a')
        self.assertEqual(set(baseline), {digest(b'public image')})
        self.decide('hold','group-event-4')
        with patch('tools.r2_shared_media.time.time', return_value=1_800_000_000):
            self.decide('publish','music-3')
        self.assertEqual(load_first_seen(self.bucket, 'global'), {**baseline, single_sha: 1_800_000_000})
        first, docs, files = self.public()
        self.assertIn('public/media/single.m4a',files)
        for name in ('held.m4a','orphan.png','card.png'):
            self.assertNotIn('public/media/'+name,files)
        self.assertFalse(review.has_access(self.bucket,self.candidate,'global'))
        self.assertNotIn('hidden dialogue',str(docs))
        self.assertNotIn('Held song',str(docs))
        with self.assertRaisesRegex(ValueError,'explicit review item'):
            self.decide('publish',None)
        self.decide('publish','story-entry-main-10')
        self.assertIn('hidden dialogue',str(self.public()[1]))
        self.assertNotIn('Held song',str(self.public()[1]))
        self.decide('withdraw','music-3')
        _, docs, files = self.public()
        self.assertIn('hidden dialogue',str(docs))
        self.assertNotIn('public/media/single.m4a',files)
        self.assertNotIn('Single',str(docs))
        self.assertFalse(review.has_access(self.bucket,first,'global'))
        self.assertFalse(review.authorize(self.bucket, first, 'global', write=True))
        with patch('tools.r2_shared_media.time.time', return_value=1_800_000_100):
            self.decide('publish','music-3')
        self.assertEqual(load_first_seen(self.bucket, 'global')[single_sha], 1_800_000_000)
        last, _, files = self.public()
        self.assertTrue(review.has_access(self.bucket,last,'global'))
        self.assertIn('public/media/single.m4a', files)
        self.assertFalse(review.has_access(self.bucket,self.candidate,'global'))

    def test_batch_schedules_group_and_individual_targets_in_one_revision(self):
        self.decide('publish', 'music-1')
        row, _ = review.read(self.bucket, 'global')
        ordered = sorted(row['summary']['items'])
        group = f'group-{ordered.index("event-4")}'
        overlapping = f'item-{ordered.index("music-2")}'
        independent = f'item-{ordered.index("music-3")}'
        published = f'item-{ordered.index("music-1")}'
        stamp = 2000
        pointer = self.bucket.get('content/current.json')
        with self.assertRaisesRegex(ValueError, 'unknown review target'):
            review.decide(self.bucket, 'global', row['publication'], row['revision'], 'schedule', stamp,
                          now=1000, target=f'batch:{independent},item-999999')
        unchanged, _ = review.read(self.bucket, 'global')
        self.assertEqual(unchanged, row)
        review.decide(self.bucket, 'global', row['publication'], row['revision'], 'schedule', stamp,
                      now=1000, target=f'batch:{group},{overlapping},{independent},{published}')
        updated, _ = review.read(self.bucket, 'global')
        self.assertEqual(updated['revision'], row['revision'] + 1)
        self.assertEqual(updated['publishAt'], stamp)
        items = updated['summary']['items']
        self.assertEqual({key: item['at'] for key, item in items.items() if item['state'] == 'scheduled'}, {
            'event-4': stamp, 'music-2': stamp, 'music-3': stamp, 'story-entry-main-10': stamp})
        self.assertEqual(items['music-1']['state'], 'published')
        self.assertEqual(items['member-card-5']['state'], 'pending')
        self.assertEqual(self.bucket.get('content/current.json'), pointer)
        with patch('tools.item_publication.time.time', return_value=stamp):
            review.process(self.bucket, 'global', source_run='batch-test')
        _, _, files = self.public()
        self.assertIn('public/media/held.m4a', files)
        self.assertIn('public/media/single.m4a', files)
        self.assertNotIn('public/media/card.png', files)

    def test_event_pass_link_waits_for_separate_song_review(self):
        self.prepare('c', True, related_song=True)
        r2_publication.record(self.bucket, self.root/'c', 'global', '101_1',
                              digest(self.bucket.get('content/current.json')[0]))
        row, _ = review.read(self.bucket, 'global')
        self.assertEqual(row['summary']['items']['music-3']['groups'], [])

        def event_contains_song_link():
            _, docs, _ = self.public()
            for name, doc in docs.items():
                if name.endswith('/game-modes.json'):
                    yield '/music/music-3/' in json.dumps(doc)

        self.decide('publish', 'group-event-4')
        self.assertEqual(list(event_contains_song_link()), [False, False])
        self.assertNotIn('public/media/single.m4a', self.public()[2])
        self.decide('publish', 'music-3')
        self.assertEqual(list(event_contains_song_link()), [True, True])
        self.decide('withdraw', 'music-3')
        self.assertEqual(list(event_contains_song_link()), [False, False])

    def test_remaining_releases_reviewed_dependencies_only(self):
        row, _ = review.read(self.bucket, 'global')
        for key in row['candidateItems']:
            if row['summary']['items'][key]['state'] != 'published':
                self.decide('publish', key)
        self.decide('publish', 'remaining')
        _, docs, files = self.public()
        self.assertNotIn('public/media/orphan.png', files)
        self.assertFalse(any(name.endswith('/unlisted.json') for name in docs))
        self.assertIn('public/media/single.m4a', files)
        self.assertFalse(review.has_access(self.bucket, self.candidate, 'global'))
        self.decide('withdraw', 'music-3')
        self.assertNotIn('public/media/single.m4a', self.public()[2])
        self.assertIn('public/media/held.m4a', self.public()[2])
        systems = next(doc for name, doc in self.public()[1].items() if name.endswith('/en/global-systems.json'))
        stages = systems['missions'][0]['stages']
        self.assertEqual(stages[0], {'description': 'Clear the required song', 'related': []})
        self.assertEqual(stages[1]['related'][0]['href'], '/music/music-1/')

    def test_repair_uses_only_public_card_rules_and_updates_arena_separately(self):
        from tools.item_publication import seed_signatures
        seed_signatures(self.bucket, 'global', self.baseline)
        candidate = self.prepare('c', True, repair=True)
        r2_publication.record(self.bucket, self.root/'c', 'global', '101_1',
                              digest(self.bucket.get('content/current.json')[0]))
        before, _ = review.read(self.bucket, 'global')
        before_media = self.public()[2]

        self.assertEqual(self.decide('publish', 'growth-rules')['status'], 'published')
        _, docs, media = self.public()
        times = load_first_seen(self.bucket, 'global')
        self.assertEqual(media, {name: {**record, 'firstPublishedAt': times[record['sha256']]}
                                 for name, record in before_media.items()})
        for locale in ('zh-CN', 'en'):
            rules = next(v for k, v in docs.items() if k.endswith(f'/{locale}/_supplemental/formal-scoring-rules.json'))
            self.assertEqual(rules['tables']['MemberCard'], [{'_id': 87, '_leaderSkillID': 10}])
            self.assertEqual(rules['tables']['LeaderSkillEffect'], [{'_id': 1, '_leaderSkillID': 10}])
            self.assertEqual(rules['tables']['SupportCard'], [])
            self.assertEqual(rules['tables']['SupportSkillEffect'], [])
            self.assertEqual(next(v for k, v in docs.items() if k.endswith(f'/{locale}/arena.json'))['sourceMasterVersion'], '0'*32)

        self.assertEqual(self.decide('publish', 'arena-rules')['status'], 'published')
        _, updated, updated_media = self.public()
        for locale in ('zh-CN', 'en'):
            arena = next(v for k, v in updated.items() if k.endswith(f'/{locale}/arena.json'))
            self.assertEqual(set(arena['sourceMasterVersions'].values()), {'1'*32})
        after, _ = review.read(self.bucket, 'global')
        self.assertEqual(after['summary']['items'], before['summary']['items'])
        self.assertEqual(after['remaining'], before['remaining'])
        self.assertEqual(updated_media, media)
        self.assertFalse(review.has_access(self.bucket, candidate, 'global'))

    def test_cover_hold_removes_only_linked_sticker_and_rewards(self):
        self.prepare('c', True, cover=True)
        r2_publication.record(self.bucket, self.root/'c','global','101_1',digest(self.bucket.get('content/current.json')[0]))
        row, _ = review.read(self.bucket, 'global')
        for key in row['candidateItems']:
            if row['summary']['items'][key]['state'] != 'published':
                self.decide('publish', key)
        self.decide('publish','remaining')
        self.decide('withdraw','music-3')
        self.assertIn('public/gallery/art.png',self.public()[2])
        self.decide('withdraw-cover','music-3')
        _, docs, files = self.public()
        for path in ('gallery/art.png','gallery/thumb.webp','mission-rewards/cover.webp'):
            self.assertNotIn('public/'+path,files)
        for path in ('gallery/other.png','mission-rewards/other.webp'):
            self.assertIn('public/'+path,files)
        for group in ('gallery','mission-rewards'):
            spec = files['public/'+group+'/manifest.json']
            raw = self.bucket.get('content/blobs/'+spec['sha256'])[0]
            self.assertNotIn(b'art.png',raw)
            self.assertNotIn(b'cover.webp',raw)
        for lang in ('en','zh-CN'):
            def doc(name):
                return next(data for path,data in docs.items() if path.endswith('/'+lang+'/'+name))
            self.assertEqual([s['id'] for s in doc('gallery.json')['stickers']], [8])
            mission, = doc('global-systems.json')['missions']
            self.assertEqual([s['id'] for s in mission['stages']], [1,2])
            self.assertEqual(mission['sections'][0]['taskCount'],2)
            self.assertEqual(mission['rewardNames'], ['Independent reward'])
            self.assertEqual(mission['previewRewards'][0]['count'],4)
        self.decide('publish','music-3')
        self.decide('publish','remaining')
        self.assertNotIn('public/gallery/art.png', self.public()[2])

    def test_event_header_does_not_publish_child_rows_or_asset(self):
        self.decide('publish','event-4')
        _, docs, files = self.public()
        self.assertNotIn('Held song', str(docs))
        self.assertNotIn('Chapter', str(docs))
        self.assertNotIn('public/media/held.m4a', files)
        self.decide('publish','music-2')
        _, docs, files = self.public()
        self.assertIn('Held song',str(docs))
        self.assertIn('public/media/held.m4a', files)
        self.assertNotIn('Chapter',str(docs))

    def test_existing_inventory_can_refresh_opening_without_changing_decisions(self):
        row, etag = review.read(self.bucket, 'global')
        row['summary']['items']['music-2']['state'] = 'held'
        row['coverHolds'] = {'music-2': {'id': 7}}
        review.save(self.bucket, 'global', row, etag)
        expected = json.loads(json.dumps(row))
        opening = {'startAt': '2030/04/05 15:00:00'}
        expected['summary']['items']['music-2']['opening'] = opening
        from tools.item_publication import remote_items
        source = remote_items(self.bucket, row['candidate'], 'global')
        source['music-2']['opening'] = opening
        before = self.bucket.get('content/current.json')
        with patch('tools.item_publication.remote_items', return_value=source):
            self.assertEqual(review.initialize_items(self.bucket, 'global')['status'], 'indexed')
            self.assertEqual(review.initialize_items(self.bucket, 'global')['status'], 'unchanged')
        self.assertEqual(review.read(self.bucket, 'global')[0], expected)
        self.assertEqual(self.bucket.get('content/current.json'), before)

    def test_configured_time_and_story_conditions_remain_distinct(self):
        from tools.publication_items import item_directory
        catalog = {'supportCards': [{'id':'support-card-7', 'startAt':'2030-04-05 15:00:00'}]}
        event = {'id':1, 'schedule':{'startAt':'2030/04/06 14:00:00','timeZone':'Asia/Tokyo'},
                 'story':{'episodes':[{'id':9, 'requiredPoints':500}]}}
        library = {'entries':[{'id':'story-entry-friendship-2','friendshipLevel':4}]}
        items = item_directory(catalog, {'events':{'records':[event]}}, library)
        self.assertEqual(items['support-card-7']['opening'], {'startAt':'2030-04-05 15:00:00'})
        self.assertEqual(items['event-1']['opening'], event['schedule'])
        self.assertEqual(items['story-entry-main-9']['opening'], {'eventPoints':{'event-1':500}})
        self.assertEqual(items['story-entry-friendship-2']['opening'], {'friendshipLevel':4})

    def test_schedule_and_failed_withdrawal_resume_without_approving_other_items(self):
        row, _ = review.read(self.bucket, 'global')
        with patch('time.time', return_value=100):
            review.decide(self.bucket, 'global', row['publication'], row['revision'], 'schedule', 200, target='music-2')
        with patch('time.time', return_value=150):
            self.decide('publish', 'music-3')
        self.assertNotIn('Held song', str(self.public()[1]))
        with patch('time.time', return_value=200):
            review.process(self.bucket, 'global', source_run='timer')
        previous, _, _ = self.public()
        original = self.bucket.replace
        def interrupted(key, *args, **kwargs):
            if key == 'content/current.json':
                raise OSError('interrupted')
            return original(key, *args, **kwargs)
        with patch.object(self.bucket, 'replace', side_effect=interrupted), self.assertRaises(OSError):
            self.decide('withdraw','music-3')
        self.assertFalse(review.has_access(self.bucket, previous,'global'))
        review.process(self.bucket, 'global', source_run='retry')
        _, docs, files = self.public()
        self.assertNotIn('Single', str(docs))
        self.assertIn('public/media/held.m4a', files)
        self.assertNotIn('public/media/single.m4a', files)
