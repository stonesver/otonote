import gzip
import json
import tempfile
import unittest
from pathlib import Path

from tests.test_card_recognition_slice import recognition_fixture
from tests.test_master_filter import tables
from tests.test_r2_shared_media import TrackedBucket
from tests.test_r2_state import FakePrivateBucket
from tools import band_items, character_media, game_database, game_modes, story_catalog
from tools.arena_content import build_arena_content
from tools.build_formal_scoring_rules import TABLES
from tools.build_site_catalog import stable_id
from tools.compile_bundle import pack, read
from tools.content_publication import write
from tools.light_compile import assert_no_unapproved_ids, light_compile
from tools.r2_content import digest
from tools.r2_shared_media import SharedMediaResolver, _control, blob_key, first_seen_key


class Bucket(TrackedBucket):
    def verified_etag(self, name, sha, size):
        data = self.get(name)
        return data[1] if data and len(data[0]) == size and digest(data[0]) == sha else None


def bundle_fixture(base, bucket):
    master = base / 'master'
    required = {
        *band_items.REQUIRED_TABLES,
        *game_database.REQUIRED_TABLES,
        *character_media.REQUIRED_TABLES,
        *story_catalog.REQUIRED_TABLES,
        *('Master' + name for name in TABLES),
    }
    data = {n.removeprefix('Master'): [] for n in required}
    for n in (
        'Gacha',
        'GachaLot',
        'GachaProduct',
        'Vip',
        'VipDailyPoint',
        'VipDailyReward',
        'VipRankUpReward',
        'OfflineBonusUnit',
        'OfflineBonusUnitLevel',
        'OfflineBonusExpFactor',
        'OfflineBonusItemLot',
        'Background',
        'LiveMusicCategory',
        'LiveScoreRank',
        'LiveMusicScoreReward',
        'LiveMusicComboReward',
        'Tag',
        'LiveCharacter',
    ):
        data[n] = []
    data.update(
        Band=[{'_id': 1, '_nameTextID': 'band'}],
        Character=[{'_id': 1, '_bandID': 1, '_nameTextID': 'character'}],
        MemberCard=[
            {
                '_id': i,
                '_assetID': i,
                '_characterID': 1,
                '_rarity': 2,
                '_cardType': 1,
                '_leaderSkillID': 0,
                '_liveSkillID': 0,
                '_gekisouSkillID': 0,
                '_memberCardLevelGroup': i if i >= 87 else 0,
            }
            for i in range(1, 89)
        ],
        MemberCardLevel=[{'_id': i, '_group': i, '_level': 1, '_exp': 10} for i in (87, 88)],
        GachaPrize=[{'_id': i + 1000, '_groupId': i, '_resourceType': 2, '_resourceId': i} for i in (87, 88)],
        LiveMusic=[{'_id': 99, '_jacketAssetName': 'unreleased'}],
        Degree=[{'_id': 123, '_imagePath': 'Image/Jacket/unreleased'}],
        Mission=[{'_id': 715, '_musicId': 99}],
        Event=[{'_id': 200}],
    )
    tables(master, data)
    review = {
        'schemaVersion': 1,
        'region': 'global',
        'sourceReleaseId': 'fixture',
        'tables': {
            'MasterEvent': {'sha256': digest((master / 'MasterEvent.json').read_bytes()), 'publishedIds': []}
        },
    }
    arena = build_arena_content(master, 'fixture', 'global', review=review)
    media, owners, assets, textures = {}, {}, [], []
    cards = []
    for i in (1, 87, 88):
        raw = dict(
            type='Texture2D',
            name='member_full',
            bundle='fixture',
            path_id=i,
            exported_file=f'{i}.png',
            container_path=f'Assets/AddressableResources/MemberCard/{i}/member_full.png',
        )
        textures.append(raw)
        asset = stable_id('asset', raw)
        cards.append((f'member-card-{i}', asset))
        meta = {
            'id': asset,
            'containerPath': raw['container_path'],
            'sha256': digest(bytes([i])),
            'byteSize': 1,
        }
        owners[cards[-1][0]] = []
        for field, suffix in [
            ('previewUrl', 'previews/' + asset + '.webp'),
            ('thumbnailUrl', 'thumbnails/' + asset + '.webp'),
            ('originalUrl', 'originals/' + asset + '.png'),
        ]:
            meta[field] = '/media/' + suffix
            name = 'public' + meta[field]
            owners[cards[-1][0]].append(name)
            payload = bytes([i])
            sha = digest(payload)
            bucket.put_new(blob_key(sha), payload)
            media[name] = dict(
                sha256=sha, bytes=1, etag=bucket.etags[blob_key(sha)], contentType='image/webp'
            )
        assets.append(meta)
    write(base / 'music-audio/index.json', {})
    write(base / 'asset-manifest.json', {'assets': textures})
    recognition_fixture(base / 'card-recognition', cards)
    locales = ['en', 'zh-CN']
    for locale in locales:
        dest = base / 'supplemental-data' / locale
        release = dict(
            id='fixture',
            region='global',
            channel='production',
            locale=locale,
            versionName='test',
            versionCode=1,
        )
        write(
            dest / 'catalog-media.json',
            dict(release=release, generatedAt='2026-01-01T00:00:00Z', assets=assets, musicTracks=[]),
        )
        for name, value in [
            ('bgm', {'tracks': []}),
            ('live2d-catalog', {'releaseId': 'fixture', 'models': []}),
            ('media-index', {'records': []}),
            ('music-previews', {'tracks': {}}),
            ('song-rankings', {'ordinary': [{'trackId': 'music-99'}], 'gekisou': []}),
            ('scoring-compatibility', {}),
            ('immersive-scenes', {}),
            ('auto-stage-skin', {}),
        ]:
            write(dest / (name + '.json'), value)
    for group in ('growth', 'system-banners', 'mission-rewards'):
        name = f'public/{group}/manifest.json'
        value = (
            [{'imagePath': 'Image/Jacket/unreleased', 'file': 'hidden.webp'}]
            if group == 'mission-rewards'
            else []
        )
        path = base / 'supplemental-manifests' / group / 'manifest.json'
        write(path, value)
        payload = path.read_bytes()
        sha = digest(payload)
        bucket.put_new(blob_key(sha), payload)
        media[name] = dict(
            sha256=sha, bytes=len(payload), etag=bucket.etags[blob_key(sha)], contentType='application/json'
        )

    def blob(path, payload):
        sha = digest(payload)
        bucket.put_new(blob_key(sha), payload)
        media[path] = dict(
            sha256=sha,
            bytes=len(payload),
            etag=bucket.etags[blob_key(sha)],
            contentType='application/octet-stream',
        )
        return sha

    gallery = {
        'schemaVersion': 2,
        'resourceVersion': 'fixture',
        'assets': [
            {
                'kind': 'stickers',
                'id': 123,
                'asset': 'Image/Jacket/unreleased',
                'status': 'available',
                'image': 'sticker.png',
                'thumbnail': 'sticker.webp',
                'sha256': blob('public/gallery/sticker.png', b'held sticker'),
                'thumbnailSha256': blob('public/gallery/sticker.webp', b'held thumbnail'),
            }
        ],
        'masterSha256': {
            n: digest((master / f'{n}.json').read_bytes())
            for n in ('MasterLoadingComics', 'MasterStamp', 'MasterDegree', 'MasterBackground')
        },
    }
    gallery_file = base / 'supplemental-manifests/gallery/manifest.json'
    write(gallery_file, gallery)
    blob('public/gallery/manifest.json', gallery_file.read_bytes())
    write(base / 'bgm/report.json', {'files': [{'cue_sheet_name': 'home', 'streams': [{'name': 'home'}]}]})
    audio = dict(
        url='/media/bgm/home.m4a', sha256=blob('public/media/bgm/home.m4a', b'encoded'), format='M4A'
    )
    for locale in locales:
        write(
            base / 'supplemental-data' / locale / 'bgm.json',
            {'tracks': [{'id': 'bgm-home-1', 'audio': audio}]},
        )
    write(base / 'media-blobs.json', media)
    write(base / 'media-owners.json', owners)
    write(base / 'arena-verified.json', {locale: arena for locale in locales})
    write(
        base / 'bundle.json',
        dict(
            schemaVersion=1,
            region='global',
            publication='1_1',
            contentReleaseId='fixture',
            candidateReleaseId='a' * 24,
            rawMasterSha256='b' * 64,
            locales=locales,
            hasStories=False,
            hasScores=True,
            releaseRecord={},
        ),
    )
    return arena


def chart_inputs(root, public):
    bundle = root / 'bundle'
    private = FakePrivateBucket()
    bundle_fixture(bundle, public)
    reward = dict(_group=1, _resourceType=1, _resourceId=1, _resourceCount=1)
    tables(bundle / 'master', {
        'Text': [{'_id': 'title', '_english': 'Track'}],
        'LiveMusic': [
            {'_id': 99, '_jacketAssetName': 'unreleased'},
            dict(_id=100, _titleTextID='title', _easyID=1, _normalID=2, _hardID=3, _expertID=4,
                 _liveScoreRankGroup=1, _scoreRankRewardGroup=1, _comboRewardGroup=1,
                 _gekisouMission1=1, _gekisouMission2=2, _gekisouMission3=3),
        ],
        'LiveMusicScore': [dict(_id=i, _musicScoreTextFileName='sample', _fullComboCount=1)
                           for i in range(1, 5)],
        'LiveScoreRank': [dict(_group=1, _liveScoreRank=1, _requiredScore=10)],
        'LiveMusicScoreReward': [dict(reward, _liveScoreRank=1)],
        'LiveMusicComboReward': [dict(reward, _difficulty=0, _comboRateType=0)],
    })
    score = dict(
        events={'bpm': [{'t': 0, 'bpm': 120}]},
        notes=[dict(type='tap', t=480, pos=2, size=3)],
    )
    (bundle / 'scores').mkdir()
    (bundle / 'scores/sample.bytes').write_bytes(
        gzip.compress(json.dumps({'meta': {'version': 100}, 'score': score}).encode())
    )
    pack(bundle, root / 'inputs.tgz', private)
    allow = {'schemaVersion': 1, 'region': 'global', 'entities': {'music-100': {'status': 'approved'}}}
    return private, allow


class LightCompileTests(unittest.TestCase):
    def test_bilingual_charts_keep_logical_urls_and_share_verified_bodies_on_retry(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            public = Bucket()
            private, allow = chart_inputs(root, public)
            dest = root / 'out'
            pointer = light_compile(private, public, 'global', '1_1', allow, dest)
            manifest = read(dest / 'manifest.json')
            self.assertEqual(manifest['chartStorage'], 'sha256-v1')
            bodies = set()
            for locale in ('en', 'zh-CN'):
                charts = read(dest / locale / 'catalog.json')['musicCharts']
                self.assertEqual(len(charts), 4)
                for chart in charts:
                    relative = f"music-charts/{chart['id']}.json"
                    path = f'{locale}/{relative}'
                    data = (dest / path).read_bytes()
                    record = manifest['locales'][locale]['files']['projection/' + relative]
                    self.assertEqual(record, dict(path=path, sha256=digest(data), bytes=len(data)))
                    self.assertEqual(chart['analysisDataUrl'], manifest['root'] + path)
                    self.assertNotIn(chart['analysisDataUrl'].lstrip('/'), public.objects)
                    key = 'content/charts/' + digest(data)
                    self.assertEqual(public.objects[key], data)
                    bodies.add(key)
            self.assertEqual(len(bodies), 4)
            for calls in (public.puts, public.gets):
                self.assertCountEqual([key for key in calls if key.startswith('content/charts/')], bodies)
            public.puts.clear()
            public.gets.clear()
            retry = light_compile(private, public, 'global', '1_1', allow, root / 'retry')
            self.assertEqual(retry, pointer)
            self.assertTrue(bodies.isdisjoint(public.gets + public.puts))

    def test_only_approved_arena_activity_periods_are_published(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / 'bundle'
            private, public = FakePrivateBucket(), Bucket()
            bundle_fixture(bundle, public)
            master = bundle / 'master'
            tables(
                master,
                {
                    'Event': [
                        {'_id': i, '_startAt': '2026/01/01 00:00:00', '_endAt': '2026/01/02 23:59:59'}
                        for i in (199, 200)
                    ]
                },
            )
            review = {
                'schemaVersion': 1,
                'region': 'global',
                'sourceReleaseId': 'fixture',
                'activityTime': {'semanticsVersion': 'inclusive-second-v1', 'timeZone': 'UTC'},
                'tables': {
                    'MasterEvent': {
                        'sha256': digest((master / 'MasterEvent.json').read_bytes()),
                        'publishedIds': [199, 200],
                    }
                },
            }
            sealed = {
                lang: build_arena_content(master, 'fixture', 'global', lang, review)
                for lang in ('en', 'zh-CN')
            }
            self.assertEqual([row['id'] for row in sealed['en']['activityPeriods']], ['199', '200'])
            write(bundle / 'arena-verified.json', sealed)
            pack(bundle, root / 'inputs.tgz', private)
            allow = {
                'schemaVersion': 1,
                'region': 'global',
                'entities': {
                    'event-199': {'status': 'approved'},
                    'event-200': {'status': 'revoked'},
                },
            }
            dest = root / 'out'
            light_compile(private, public, 'global', '1_1', allow, dest)
            for lang, arena in sealed.items():
                self.assertEqual(
                    read(dest / lang / 'arena.json'),
                    {
                        **arena,
                        'activityPeriods': arena['activityPeriods'][:1],
                    },
                )

    def test_regional_goals_follow_approved_events_and_remaining_rewards(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / 'bundle'
            private, public = FakePrivateBucket(), Bucket()
            bundle_fixture(bundle, public)
            tables(bundle / 'master', {
                **{name.removeprefix('Master'): [] for name in game_modes.REQUIRED_TABLES},
                'LiveFreeReward': [],
                'Text': [{'_id': 'Mission_Description_ArenaPlay', '_english': 'Play Arena'}],
                'Event': [{'_id': i} for i in (198, 199, 200)],
                'Reward': [{'_id': 1, '_resourceType': 2, '_resourceId': 88, '_resourceCount': 1}],
                'EventGlobalAchievementReward': [
                    dict(_id=1, _eventId=198, _eventPoint=100, _rewardIds=[1]),
                    dict(_id=2, _eventId=199, _eventPoint=100, _rewardIds=[1]),
                    dict(_id=3, _eventId=199, _eventPoint=200, _rewardIds=[]),
                    dict(_id=4, _eventId=200, _eventPoint=300, _rewardIds=[]),
                ],
            })
            meta = read(bundle / 'bundle.json')
            meta['regionalGoals'] = {
                '198': {'global-en': {'1': 111}},
                '199': {'global-en': {'2': 222, '3': 333}, 'global-kr': {'2': 444, '3': 555}},
                '200': {'global-en': {'4': 666}},
            }
            write(bundle / 'bundle.json', meta)
            pack(bundle, root / 'inputs.tgz', private)
            allow = dict(schemaVersion=1, region='global',
                         entities={f'event-{i}': {'status': 'approved'} for i in (198, 199)})
            dest = root / 'out'
            light_compile(private, public, 'global', '1_1', allow, dest)
            for locale in meta['locales']:
                records = read(dest / locale / 'game-modes.json')['events']['records']
                self.assertEqual([row['id'] for row in records], [198, 199])
                self.assertNotIn('regionalGoals', records[0])
                self.assertEqual(records[1]['regionalGoals'], {'global-en': [333], 'global-kr': [555]})

    def test_missing_optional_supplemental_files_and_manifests(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bundle = root / 'bundle'
            private, public = FakePrivateBucket(), Bucket()
            bundle_fixture(bundle, public)
            names = (
                'live2d-catalog',
                'song-rankings',
                'immersive-scenes',
                'auto-stage-skin',
                'music-previews',
            )
            for name in names:
                (bundle / 'supplemental-data/en' / (name + '.json')).unlink()
            groups = ('growth', 'system-banners', 'mission-rewards')
            media = read(bundle / 'media-blobs.json')
            for group in groups:
                (bundle / 'supplemental-manifests' / group / 'manifest.json').unlink()
                del media[f'public/{group}/manifest.json']
            write(bundle / 'media-blobs.json', media)
            pack(bundle, root / 'inputs.tgz', private)
            dest = root / 'out'
            light_compile(
                private,
                public,
                'global',
                '1_1',
                {'schemaVersion': 1, 'region': 'global', 'entities': {}},
                dest,
            )
            locales = read(dest / 'manifest.json')['locales']
            for name in names:
                key = f'supplemental/{name}.json'
                self.assertNotIn(key, locales['en']['files'])
                self.assertIn(key, locales['zh-CN']['files'])
            for locale in locales.values():
                self.assertIn('projection/costumes.json', locale['files'])
                for group in groups:
                    self.assertNotIn(f'public/{group}/manifest.json', locale['files'])

    def test_approval_and_removal_recompile_all_outputs(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            private, public = FakePrivateBucket(), Bucket()
            arena = bundle_fixture(root / 'bundle', public)
            pack(root / 'bundle', root / 'bundle.tgz', private)
            known = digest(bytes([87]))
            key = first_seen_key('global')
            from tools.r2_shared_media import merge_first_seen

            merge_first_seen(public, 'global', {known}, 100)
            ledger = public.get(key)
            allow = dict(
                schemaVersion=1,
                region='global',
                entities={f'member-card-{i}': {'status': 'approved'} for i in range(1, 88)},
            )
            for approved in (True, False):
                if not approved:
                    del allow['entities']['member-card-87']
                dest = root / str(approved)
                pointer = light_compile(private, public, 'global', '1_1', allow, dest)
                files = read(dest / 'manifest.json')['locales']['en']['files']
                doc = lambda key: read(dest / files[key]['path'])
                catalog = doc('projection/catalog.json')
                rules = doc('supplemental/formal-scoring-rules.json')
                self.assertEqual(rules['skillSemantics']['sourceReleaseId'], catalog['release']['id'])
                self.assertEqual(rules['skillSemantics']['levels'], {})
                systems = doc('projection/global-systems.json')
                expected = list(range(1, 88 if approved else 87))
                self.assertEqual(sorted(r['masterId'] for r in catalog['memberCards']), expected)
                self.assertEqual([r['_id'] for r in rules['tables']['MemberCard']], expected)
                self.assertEqual(
                    [r['resourceId'] for r in systems['gachaHistoryPrizes']], [87] if approved else []
                )
                self.assertEqual(systems['missions'], [])
                self.assertEqual(rules['tables']['Event'], [])
                self.assertEqual(rules['tables']['LiveMusic'], [])
                self.assertEqual(catalog['musicTracks'], [])
                self.assertEqual(doc('projection/arena.json'), arena)
                self.assertNotIn('projection/character-media.json', files)
                self.assertNotIn('projection/story-database.json', files)
                self.assertFalse(doc('supplemental/song-rankings.json')['ordinary'])
                self.assertFalse(doc('public/mission-rewards/manifest.json'))
                self.assertEqual(doc('projection/gallery.json')['stickers'], [])
                self.assertTrue(
                    doc('projection/bgm.json')['tracks'][0]['audio']['url'].endswith(
                        '/public/media/bgm/home.m4a'
                    )
                )
                manifest = (dest / 'manifest.json').read_bytes()
                resolver = SharedMediaResolver(_control(public), pointer['manifest'].split('/')[3], manifest)
                records = resolver.all_records()
                self.assertEqual(resolver.descriptor['layout'], 'shared-media-v2')
                self.assertIn('public/media/bgm/home.m4a', records)
                self.assertNotIn('public/gallery/sticker.webp', records)
                self.assertNotIn(digest(bytes([88])), {r['sha256'] for r in records.values()})
                indexed = doc('supplemental/card-recognition.json')['cards']
                self.assertEqual(
                    [r['id'] for r in indexed],
                    ['member-card-1', 'member-card-87'] if approved else ['member-card-1'],
                )
                self.assertEqual(
                    [r['_group'] for r in rules['tables']['MemberCardLevel']], [87] if approved else []
                )
                self.assertEqual(
                    (dest / 'recognition/features.bin.gz').stat().st_size,
                    doc('supplemental/card-recognition.json')['compressedBytes'],
                )
                if approved:
                    stamps = [r.get('firstPublishedAt') for r in records.values() if r['sha256'] == known]
                    self.assertEqual(stamps, [100, 100, 100])
                    stored = dict(public.objects)
                    retry = light_compile(private, public, 'global', '1_1', allow, root / 'retry')
                    self.assertEqual(retry, pointer)
                    self.assertEqual(public.objects, stored)
                else:
                    self.assertNotIn(known, {r['sha256'] for r in records.values()})
                self.assertFalse(any(k.endswith('current.json') or '/access/' in k for k in public.objects))
                self.assertEqual(ledger, public.get(key))

    def test_fuse_rejects_leaks_without_writing_public_objects(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            private, public = FakePrivateBucket(), Bucket()
            bundle_fixture(root / 'bundle', public)
            write(
                root / 'bundle/supplemental-data/en/immersive-scenes.json', {'link': '/cards/member-card-88/'}
            )
            pack(root / 'bundle', root / 'bundle.tgz', private)
            before = dict(public.objects)
            with self.assertRaisesRegex(ValueError, 'withheld'):
                light_compile(
                    private,
                    public,
                    'global',
                    '1_1',
                    {'region': 'global', 'schemaVersion': 1, 'entities': {}},
                    root / 'out',
                )
            self.assertEqual(public.objects, before)
            self.assertFalse((root / 'out').exists())

    def test_fuse_checks_numeric_reward_names_and_digest(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for payload in (
                {'unrelated': 88, 'rewards': [{'resourceType': 2, 'resourceId': 88}]},
                {'media': {'sha256': 'ab' * 32}},
                {'/route/event-200/': {}},
            ):
                write(root / 'sample.json', payload)
                with self.assertRaisesRegex(ValueError, 'withheld'):
                    assert_no_unapproved_ids(root, {'member-card-88', 'event-200'}, {'ab' * 32})
