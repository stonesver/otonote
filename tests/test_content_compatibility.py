"""Offline regressions for the shared JP/Global input and projection path."""
import gzip
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

from tools.content_master import MasterSchemaError
from tools.current_content_inputs import core_image_targets, extract_images, extract_scores, extract_stories
from tools.current_content_media import immersive, note_skin_bundle, scene_inputs
from tools.current_resources import CurrentResources, ResourceLayoutError
from tools.gallery import project_gallery
from tools.gallery_sources import TABLES
from tools.global_remote_sync import file_hash, read_json, write_json
from tools.jp_phone_inputs import PhoneResources
from tools.master_catalog import build_master_entities, load_master_data
from tools.master_filter import filter_master
from tools.resource_pipeline.catalog_adapter import CatalogAdapter
from tools.resource_pipeline.transport import DownloadReceipt
from tools.score_inputs import read_score_inputs
from tools.scoring_content import BASELINE, bind_scoring_rules
from tools.story_text import project_library, read_story_inputs


ROOT = 'Assets/AddressableResources/'
EDITIONS = (('jp', PhoneResources), ('global', CurrentResources))
IMAGE_TABLES = ('Character', 'MemberCard', 'SupportCard', 'LiveMusic', 'Event', 'Gacha', 'Item', 'BandItem')


def inputs(root, cls, tables, locations):
    resource = cls.__new__(cls)
    resource.master = root / 'master'
    for name, rows in {**dict.fromkeys(IMAGE_TABLES, []), **tables}.items():
        write_json(resource.master / f'Master{name}.json', {'_allData': rows})
    resource.catalog = CatalogAdapter().parse_bytes(json.dumps({'locations': locations}).encode())
    resource.by_key, resource.locations = {}, {}
    for loc in resource.catalog.locations:
        resource.by_key.setdefault(loc.primary_key, []).append(loc)
        resource.locations.setdefault(loc.primary_key, loc)
    return resource


def bundle(name, region='global'):
    prefix = '{Fwk.Resource.RemoteAssetDir}/' if region == 'jp' else 'https://dummy.net/asset/Android/'
    return dict(primaryKey=name, internalId=prefix + name, resourceType='AssetBundle',
                providerId='UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider',
                expectedSize=4, expectedHash='a' * 32)


def asset(reference, name, kind='UnityEngine.Texture2D', suffix='.png'):
    return dict(primaryKey=reference, internalId=ROOT + reference + suffix,
                resourceType=kind, dependencies=[name],
                providerId='UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider')


def song(i):
    return dict(_id=i, _titleTextId='title', _musicType=1, _musicSoundId=i, _bestMusicTagIds=[i],
                _jacketAssetName=f'jacket_{i}', _gekisouMission1=2, _gekisouMission2=1, _gekisouMission3=3,
                _easyId=i, _normalID=i+1, _hardID=i+2, _expertID=i+3)


def member(i):
    return dict(_id=i, _assetId=i+1, _characterId=i, _rarity=3, _cardType=1, _futureFlag=800,
                _leaderSkillID=0, _liveSkillId=0, _gekisouSkillID=0)


class CurrentContentTests(unittest.TestCase):
    def test_note_skin_uses_the_typed_atlas_and_one_note_bundle_per_edition(self):
        key = 'Live/Note/skin001/skin001'
        names = ['live-note_assets_everything' + tag + 'live-note-skin001_' + digit * 32 + '.bundle'
                 for tag, digit in (('', 'a'), ('initialdownload', 'b'))]
        for region, cls in EDITIONS:
            with TemporaryDirectory() as folder:
                bundles = [dict(bundle(n, region), providerId='Fwk.Crypt.AssetBundleCryptProvider') for n in names]
                for name in names:
                    atlas = asset(key, name, 'UnityEngine.U2D.SpriteAtlas')
                    atlas['dependencies'] = ['shared_monoscripts.bundle', name, 'shader.bundle']
                    rows = [*bundles, asset(key, names[0]), atlas]
                    self.assertEqual(note_skin_bundle(inputs(Path(folder), cls, {}, rows)), name)
                    with self.assertRaises(ResourceLayoutError):
                        note_skin_bundle(inputs(Path(folder), cls, {}, [bundle(name, region), atlas]))
                    for deps in ([], names, [name.replace('skin001', 'skin002')]):
                        with self.assertRaises(ResourceLayoutError):
                            note_skin_bundle(inputs(Path(folder), cls, {}, [*bundles, dict(atlas, dependencies=deps)]))

    def test_scene_prefab_and_mesh_can_share_an_address_in_both_editions(self):
        spot = dict(_id=7, _bandId=1, _nameTextId='label', _thumbnailAssetPath='Spot/thumbnail',
                    _backgroundAssetPath='Spot/bg', _situationAssetPath='Spot/scene')
        name = 'spot_scene.bundle'
        background = asset('Spot/bg', name, 'UnityEngine.GameObject', '.prefab')
        scene = asset('Spot/scene', name, 'UnityEngine.GameObject', '.prefab')
        mesh = dict(scene, resourceType='UnityEngine.Mesh')
        for region, cls in EDITIONS:
            with self.subTest(region=region), TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / name).write_bytes(b'spot')
                base = [bundle(name, region), background, mesh]
                tables = dict(HomeSpot=[spot], Text=[dict(_id='label', _japanese='spot')], Band=[])
                resource = inputs(root, cls, tables, base + [scene])
                resource.get = lambda loc: root / loc.primary_key
                resource.report = {'catalogSha256': 'a' * 64}
                resource.prior_supplemental = root / 'previous'
                resource.image = lambda _: (None, unittest.mock.MagicMock())

                def export(row, locations, sources, load, *, public, release):
                    self.assertEqual(locations['Spot/scene'].resource_type, 'UnityEngine.GameObject')
                    self.assertEqual(sources, {name: {'bundle': name, 'sha256': file_hash(root / name)}})
                    write_json(public / 'scene-7-v1/manifest.json', {'durationSeconds': 1, 'files': []})

                with patch.dict('sys.modules', {'tools.export_immersive_scenes': SimpleNamespace(export_scene=export)}):
                    self.assertEqual(immersive(resource, 'test', root / 'public', root), 1)
                self.assertEqual(read_json(root / 'immersive-scenes.json')['scenes'][0]['totalBundles'], 1)
                for records in ([], [scene, dict(scene, dependencies=['spot_other.bundle'])]):
                    with self.assertRaises(ResourceLayoutError):
                        scene_inputs(inputs(root, cls, {}, base + records), spot)

    def test_relocated_images_bind_master_ids_and_keep_nonplayable_characters(self):
        for edition, cls in EDITIONS:
            for i in (121, 367):
                with self.subTest(edition=edition, version=i), TemporaryDirectory() as directory:
                    root = Path(directory)
                    path = f'event_{i}/new' + ('&more' if edition == 'jp' else ' artwork')
                    name = path + '_' + 'a' * 32 + '.bundle'
                    tables = dict(
                        Character=[dict(_id=i, _nameTextId='name', _bandId=1),
                                   dict(_id=i+1, _nameTextID='npc', _bandID=1, _isNonPlayable=True)],
                        Band=[dict(_id=1, _nameTextId='band')], Text=[],
                        MemberCard=[member(i)],
                        SupportCard=[dict(_id=i, _assetID=i, _characterIds=[i], _rarity=4, _cardType=2,
                                          _supportSkillId01=0, _supportSkillId02=0,
                                          _gekisouSupportSkillId01=0, _gekisouSupportSkillId02=0)],
                        LiveMusic=[song(i)], Event=[dict(_id=i, _eventType=1, _logoAsset=f'{i}/Logo/header')],
                        Gacha=[dict(_bannerAssetName=f'Gacha/{i}/banner')], BandItem=[dict(_id=i, _bandID=1)],
                        Item=[dict(_imagePath=f'Image/Campaign/{i}')])
                    references = [f'Character/Image/{i}/character_{role}' for role in ('thumbnail', 'face_icon', 'sprite')]
                    references.extend([f'MemberCard/{i+1}/member_full', f'SupportCard/{i}/snap_full',
                                       f'Image/Jacket/jacket_{i}', f'Image/Event/{i}/Logo/header', f'Gacha/{i}/banner',
                                       f'Band/1/BandItem/{i}/band_item', f'Image/Campaign/{i}'])
                    locations = [bundle(name, edition), asset(references[0], name, 'UnityEngine.Sprite'),
                                 *(asset(ref, name) for ref in references)]
                    locations[-2]['primaryKey'] = 'new-address'  # exact Unity container still identifies the band item
                    resource = inputs(root, cls, tables, locations)
                    write_json(root / 'old.json', {'assets': []})
                    image = SimpleNamespace(width=2, height=3, save=lambda p, fmt: p.write_bytes(b'png'))
                    objects = {}
                    for index, ref in enumerate(references):
                        data = SimpleNamespace(m_Name=Path(ref).name, image=image)
                        objects[ROOT + ref + '.png'] = SimpleNamespace(
                            type=SimpleNamespace(name='Texture2D'), path_id=index, read=lambda d=data: d)
                    resource.environment = {name: SimpleNamespace(container=objects)}.__getitem__
                    output = root / 'assets'
                    extract_images(resource, {'assetManifest': str(root / 'old.json')}, output)
                    records = read_json(output / 'manifest.json')['assets']
                    self.assertEqual({r['container_path']: r['bundle'] for r in records}, dict.fromkeys(objects, name))
                    for record in records:
                        record['source_file'] = record['exported_file']
                    entities, _ = build_master_entities(load_master_data(resource.master), records,
                                                        {r['source_file']: str(r['path_id']) for r in records}, str(i))
                    self.assertEqual(entities['memberCards'][0]['assetId'], i+1)
                    self.assertEqual(entities['memberCards'][0]['characterId'], f'character-{i}')
                    self.assertTrue(entities['memberCards'][0]['primaryAssetId'])
                    self.assertTrue(entities['supportCards'][0]['primaryAssetId'])
                    self.assertEqual([len(c['portraitAssetIds']) for c in entities['characters']], [3, 0])
                    self.check_cache(resource, edition, root, name, i)

    def check_cache(self, resource, edition, root, name, i):
        resource.cache, resource.used, resource.downloaded = root / 'cache', {}, 0
        urls = []

        def download(url, stream, *_):
            urls.append(url if isinstance(url, str) else url.url)
            stream.write(b'data')
            return DownloadReceipt(200, {}, 4)

        if edition == 'jp':
            resource.encrypted, resource.cached, resource.shared, resource.packaged = {}, {}, {}, {}
            resource.max_download_bytes = 8
            resource.remote_client = SimpleNamespace(download=download)
            resource.report = {'observation': {'resourceVersion': f'1.0.0.{i}/' + 'b' * 32}}
        else:
            resource.imports, resource.budget = {}, 4
            resource.report = {'catalogSha256': str(i), 'observation': {
                'cdnRoot': 'https://l14-prod-hk-patch-sirius.gamerfusiontech.com/prod/hk_' + 'a' * 32}}
        with patch('tools.global_remote_sync.HttpTransport.download', side_effect=download):
            location = resource.locate(name)
            path = resource.get(location)
            self.assertEqual(resource.get(location), path)
        self.assertEqual(len(urls), 1)
        self.assertTrue(urls[0].endswith('/' + name.replace(' ', '%20')))
        self.assertIn(name, resource.used)

    def test_invalid_typed_binding_never_falls_back_to_a_plausible_old_bundle(self):
        ref = 'MemberCard/9/member_full'
        old = 'membercard_assets_membercard_9_member_full_' + 'c' * 32 + '.bundle'
        name = 'moved.bundle'
        for problem in ('wrong-type', 'different-card', 'ambiguous', 'no-bundle', 'two-bundles', 'fake-bundle'):
            with self.subTest(problem=problem), TemporaryDirectory() as tmp:
                texture = asset(ref, name)
                locations = [bundle(old), bundle(name), texture]
                if problem == 'wrong-type':
                    texture['resourceType'] = 'UnityEngine.Sprite'
                elif problem == 'different-card':
                    texture['internalId'] = ROOT + 'MemberCard/10/member_full.png'
                elif problem == 'ambiguous':
                    locations.append(dict(texture, internalId=ROOT + 'other.png'))
                elif problem == 'fake-bundle':
                    locations[1]['resourceType'] = 'UnityEngine.Texture2D'
                else:
                    texture['dependencies'] = [] if problem == 'no-bundle' else [name, old]
                resource = inputs(Path(tmp), CurrentResources, {'MemberCard': [member(8)]}, locations)
                with self.assertRaises(ResourceLayoutError) as error:
                    core_image_targets(resource)
                self.assertEqual(error.exception.reason_code, 'resource_layout_changed')
                self.assertNotIn(name, str(error.exception))

    def test_master_schema_errors_are_feature_specific_and_do_not_expose_values(self):
        for table, row, field, feature in (
            ('MemberCard', dict(member(4), _assetID=123456), '_assetID', 'cards'),
            ('MemberCard', dict(member(4), _assetID=True, _assetId=1), '_assetID', 'cards'),
            ('MemberCard', dict(member(4), _assetId='123456'), '_assetID', 'cards'),
            ('MemberCard', dict(member(4), _rarity=123456), '_rarity', 'cards'),
            ('MemberCard', dict(member(4), _assetId=None, _unrelatedID=123456), '_assetID', 'cards'),
            ('Event', dict(_id=4, _eventType=123456), '_eventType', 'events'),
            ('Event', dict(_id=4), '_eventType', 'events'),
            ('LiveMusic', dict(song(4), _gekisouMission2=123456), '_gekisouMission2', 'music'),
            ('LiveMusic', dict(song(4), _bestMusicTagIds=[True]), '_bestMusicTagIDs', 'music'),
            ('LiveMusic', dict(song(4), _musicSoundID=123456), '_musicSoundID', 'music'),
        ):
            with self.subTest(table=table, field=field), TemporaryDirectory() as tmp:
                resource = inputs(Path(tmp), PhoneResources, {table: [row]}, [])
                with self.assertRaises(MasterSchemaError) as error:
                    core_image_targets(resource)
                self.assertEqual((error.exception.reason_code, error.exception.detail_code),
                                 ('master_schema_changed', feature))
                self.assertIn(field, str(error.exception))
                self.assertNotIn('123456', str(error.exception))

    def test_full_inputs_require_music_type_even_when_optional_scoring_can_degrade(self):
        row = song(8)
        del row['_musicType']
        with TemporaryDirectory() as tmp:
            resource = inputs(Path(tmp), CurrentResources, {'LiveMusic': [row]}, [])
            with self.assertRaisesRegex(MasterSchemaError, 'music: MasterLiveMusic._musicType is required'):
                core_image_targets(resource)

    def test_event_conflict_reaches_the_producer_before_candidate_compilation(self):
        for _, cls in EDITIONS:
            with self.subTest(cls=cls), TemporaryDirectory() as tmp:
                resource = inputs(Path(tmp), cls, dict(ChallengeMusic=[dict(_stratAt='old', _startAt='new')]), [])
                with self.assertRaises(MasterSchemaError) as error:
                    resource.check_projection_tables()
                self.assertEqual(error.exception.detail_code, 'events')

    def test_shared_score_bundle_uses_each_exact_text_asset(self):
        for i, (edition, cls) in enumerate(EDITIONS, 44):
            with self.subTest(edition=edition), TemporaryDirectory() as directory:
                root = Path(directory)
                name = f'moved-{i}.bundle'
                locations = [bundle(name, edition)]
                rows, objects, expected = [], {}, {}
                for j in range(i, i+4):
                    logical = f'{i}/{j}'
                    rows.append(dict(_id=j, _musicScoreTextFileName=logical, _fullComboCount=11))
                    loc = asset('Live/MusicScore/' + logical, name, 'UnityEngine.TextAsset', '.bytes')
                    locations.append(loc)
                    payload = gzip.compress(json.dumps({'score': {'index': j}}).encode())
                    expected[logical + '.bytes'] = payload
                    objects[loc['internalId']] = SimpleNamespace(type=SimpleNamespace(name='TextAsset'),
                                                                read=lambda b=payload: SimpleNamespace(m_Script=b))
                resource = inputs(root, cls, dict(LiveMusic=[song(i)], LiveMusicScore=rows), locations)
                resource.environment = {name: SimpleNamespace(container=objects)}.__getitem__
                source = dict(region=edition, channel='production', contentReleaseId=f'fixture-{i}')
                with patch.dict('sys.modules', {'UnityPy': ModuleType('UnityPy')}):
                    extract_scores(resource, source, root / 'scores')
                source['scoreInputs'] = dict(index='scores/index.json', sha256=file_hash(root / 'scores/index.json'))
                self.assertEqual(read_score_inputs(source, root), expected)

    def test_audio_extraction_and_published_track_use_the_same_sound_id(self):
        from tests.test_music_audio import a_report_record, write_report
        from tools.music_audio import build_music_audio
        with patch.dict('sys.modules', {'wannacri.usm': SimpleNamespace(OpMode=None, Usm=None)}):
            from tools.import_global_music_audio import song_bundles
        for i, (edition, cls) in enumerate(EDITIONS, 135):
            with self.subTest(edition=edition), TemporaryDirectory() as directory:
                root = Path(directory)
                cue = f'music_{i}'
                name = 'cri_assets_cri_sound_' + cue + '_' + 'c' * 32 + '.bundle'
                resource = inputs(root, cls, dict(LiveMusic=[song(i)],
                    Sound=[dict(_id=i, _soundCueSheetId=i+10, _cueName=cue)],
                    SoundCueSheet=[dict(_id=i+10, _cueSheetName=cue)]), [bundle(name, edition)])
                self.assertEqual(song_bundles(resource.master, resource.catalog.locations),
                                 [(i, cue, resource.locate(name))])
                flac = root / 'audio.flac'
                flac.write_bytes(b'audio')
                report = write_report(root, [a_report_record(cue, flac_path=str(flac))], str(root))
                audio = build_music_audio(resource.master, report)
                self.assertEqual(set(audio.overlays), {f'music-{i}'})

    def test_story_alias_and_relocated_text_feed_the_bound_reader(self):
        for i, (edition, cls) in enumerate(EDITIONS, 61):
            with self.subTest(edition=edition), TemporaryDirectory() as directory:
                root = Path(directory)
                name = f'story_{i}'
                original = f'adv_assets_adv_episode_{name}_{name}_' + 'a' * 32 + '.bundle'
                moved = f'new-{i}.bundle'
                ref = f'Adv/Episode/{name}/{name}-Text'
                resource = inputs(root, cls, dict(
                    StoryEpisode=[dict(_id=i, _advID=i+4, _chapterId=2, _episodeNumber=1)],
                    StoryChapter=[dict(_id=2, _bandId=1, _nameTextId='title')],
                    Adv=[dict(_id=i+4, _advEpisodeAsset=name, _titleTextId='title')],
                    StoryFriendshipEpisode=[], CharacterFriendship=[], Band=[], Text=[]),
                    [bundle(original), bundle(moved), asset(ref, moved, 'UnityEngine.TextAsset', '.txt')])
                resource.used = {n: {'sha256': 'c' * 64} for n in (original, moved)}
                resource.report = {'catalogSha256': resource.catalog.catalog_hash}
                resource.metadata, resource.metadata_path = None, root / 'metadata'
                resource.metadata_path.write_bytes(b'fixture')
                script = SimpleNamespace(type=SimpleNamespace(name='MonoBehaviour'), read_typetree=lambda: {
                    'm_Name': name, 'Collection': [dict(Index=1, Command=2, AdvTextID='line')]})
                text = SimpleNamespace(type=SimpleNamespace(name='TextAsset'), read=lambda: SimpleNamespace(
                    m_Name=name + '-Text', m_Script=b'{"_allData":[{"_id":"line","_japanese":"body"}]}'))
                resource.environment = {original: SimpleNamespace(objects=[script]),
                                        moved: SimpleNamespace(objects=[text])}.__getitem__
                source = dict(region=edition, masterRoot='master', contentReleaseId=f'fixture-{i}')
                with patch.dict('sys.modules', {'UnityPy': ModuleType('UnityPy')}), \
                        patch('tools.extract_global_stories.command_enum', return_value={}):
                    extract_stories(resource, source, root / 'stories')
                source['storyInputs'] = dict(index='stories/index.json', sha256=file_hash(root / 'stories/index.json'))
                docs = read_story_inputs(source, root)
                _, entries = project_library(resource.master, source['contentReleaseId'], 'ja', docs)
                self.assertEqual(entries[f'story-entry-main-{i}']['lines'][0]['text'], 'body')

    def test_review_and_scoring_share_card_aliases_and_existing_skill_decisions(self):
        baseline = read_json(BASELINE)
        tables = baseline['tables']
        music = tables['LiveMusic'][0]
        music['_bestMusicTagIds'] = music.pop('_bestMusicTagIDs')
        card = tables['MemberCard'][0]
        skill = card.pop('_liveSkillID')
        card['_liveSkillId'] = skill
        card['_assetId'] = card.pop('_assetID')
        card['_unrelated'] = 'added'
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for name, rows in tables.items():
                write_json(root / 'raw' / f'Master{name}.json', {'_allData': rows})
            path = root / 'raw/MasterMemberCard.json'
            digest = file_hash(path)
            rules = bind_scoring_rules(root / 'raw', 'new-content')
            self.assertEqual(rules['masterSha256']['MasterMemberCard'], digest)
            self.assertEqual(rules['tables']['LiveMusic'][0]['_bestMusicTagIDs'], music['_bestMusicTagIds'])
            self.assertEqual(rules['tables']['MemberCard'][0]['_unrelated'], 'added')
            self.assertIn(f'LiveSkill:{skill}:1', rules['skillSemantics']['levels'])
            filter_master(root / 'raw', root / 'reviewed',
                          {'entities': {f"member-card-{card['_id']}": {'status': 'approved'}}})
            reviewed = read_json(root / 'reviewed/MasterMemberCard.json')['_allData']
            self.assertEqual([r['_assetID'] for r in reviewed], [card['_assetId']])
            self.assertEqual([r['_id'] for r in read_json(root / 'reviewed/MasterLiveSkill.json')['_allData']], [skill])
            self.assertEqual(file_hash(path), digest)
            card['_liveSkillID'] = 123456
            write_json(path, {'_allData': tables['MemberCard']})
            with self.assertRaises(MasterSchemaError):
                bind_scoring_rules(root / 'raw', 'conflicting-content')

    def test_gallery_keeps_character_and_band_links_with_alternate_id_spelling(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for table in TABLES.values():
                write_json(root / f'{table}.json', {'_allData': []})
            write_json(root / 'MasterCharacter.json', {'_allData': [dict(_id=19, _nameTextId='c', _bandId=3)]})
            write_json(root / 'MasterBand.json', {'_allData': [dict(_id=3, _nameTextId='b')]})
            write_json(root / 'MasterText.json', {'_allData': [dict(_id='c', _english='Cast'), dict(_id='b', _english='Band')]})
            manifest = dict(schemaVersion=2, masterSha256={t: file_hash(root / f'{t}.json') for t in TABLES.values()},
                            assets=[], resourceVersion='v1')
            gallery = project_gallery(root, 'fixture', 'en', verified_manifest=manifest)
            self.assertEqual(gallery['characters'], [dict(id=19, name='Cast', bandId=3)])
            self.assertEqual(gallery['bands'], [dict(id=3, name='Band')])
