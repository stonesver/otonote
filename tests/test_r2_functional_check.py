import copy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from tools.r2_functional_check import check, DOCUMENTS

class FunctionalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.release = self.root / 'releases' / ('a' * 24);self.release.mkdir(parents=True)
        self.docs = [
            {'release': {'id': 'source'}, 'memberCards': [1], 'supportCards': [2], 'musicTracks': [3]},
            {'sourceReleaseId': 'source', 'events': {'records': []}},
            {'sourceReleaseId': 'source', 'skills': [1]},
            {'sourceReleaseId': 'source', 'verificationStatus': 'reference_compatible'},
            {'sourceReleaseId': 'source', 'status': 'compatible', 'checks': 5, 'issues': []}]
        self.recognition = None
        self.arena = None
        self.release_record = None
        self.write()

    def write(self, region='jp', *, zh_arena=None):
        source_id = self.docs[0]['release']['id']
        manifest = {'schemaVersion': 1, 'region': region, 'contentReleaseId': source_id,
                    'root': '/content/releases/' + 'a' * 24 + '/', 'locales': {}}
        for locale in ('en', 'zh-CN'):
            files = {}
            for name, source in zip(DOCUMENTS, self.docs):
                doc = copy.deepcopy(source)
                if name == DOCUMENTS[0]:
                    doc['projectionContext'] = {'contentReleaseId': source_id, 'region': region, 'channel': 'production', 'locale': locale}
                relative = locale + '/' + name
                target = self.release / relative;target.parent.mkdir(parents=True, exist_ok=True)
                raw = json.dumps(doc).encode();target.write_bytes(raw)
                files[name] = {'path': relative, 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
            if self.arena is not None:
                arena = zh_arena if locale == 'zh-CN' and zh_arena is not None else self.arena
                relative=locale+'/arena.json';raw=json.dumps(arena).encode();(self.release/relative).write_bytes(raw)
                files['projection/arena.json']={'path':relative,'bytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest()}
            if self.recognition:
                relative = locale + '/recognition.json'
                raw = json.dumps(self.recognition).encode();(self.release/relative).write_bytes(raw)
                files['supplemental/card-recognition.json'] = {'path':relative,'bytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest()}
            manifest['locales'][locale] = {'files': files}
        if self.release_record is not None:manifest['releaseRecord'] = self.release_record
        raw = json.dumps(manifest).encode();(self.release / 'manifest.json').write_bytes(raw)
        (self.root / 'jp').mkdir(exist_ok=True)
        pointer = self.root / ('current.json' if region == 'global' else 'jp/current.json')
        pointer.write_text(json.dumps({'manifest': manifest['root'] + 'manifest.json', 'sha256': hashlib.sha256(raw).hexdigest(), 'contentReleaseId': source_id}))

    def test_optional_scoring_degradation_does_not_block_new_catalog(self):
        self.docs[-1] = {'status': 'unavailable', 'issues': [{'message': 'not supported'}]}
        self.docs[-2]['verificationStatus'] = 'unavailable'
        self.write()
        result = check(self.root, 'jp')
        self.assertEqual(result['status'], 'passed')
        self.assertEqual(result['locales']['en']['scoring'], 'unavailable')
        self.assertIs(result['locales']['en']['gameplayVerified'], False)

    def test_cross_release_or_locale_damage_fails_before_upload(self):
        self.docs[2]['sourceReleaseId'] = 'wrong';self.write()
        with self.assertRaisesRegex(ValueError, 'release mismatch'):check(self.root, 'jp')
        self.docs[2]['sourceReleaseId'] = 'source';self.write()
        (self.release / 'en/projection/catalog.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):check(self.root, 'jp')

    def test_empty_success_and_missing_required_capability_rejected(self):
        self.docs[-1]['checks'] = 0;self.write()
        with self.assertRaisesRegex(ValueError, 'scoring success'):check(self.root, 'jp')
        self.docs[-1]['checks'] = 5;self.docs[0]['memberCards'] = [];self.write()
        with self.assertRaisesRegex(ValueError, 'capability absent'):check(self.root, 'jp')

    def add_recognition(self):
        import gzip
        from tools.card_recognition import ALGORITHM
        packed=gzip.compress(bytes(160))
        self.docs[0]['memberCards']=[{'id':'member-card-1','variantAssetIds':['a']}]
        self.docs[0]['supportCards']=[{'id':'support-card-2','variantAssetIds':['b']}]
        self.recognition={'schemaVersion':1,'algorithm':ALGORITHM,'region':'jp','sourceReleaseId':'source',
            'featuresPath':'recognition/features.bin.gz','compressedBytes':len(packed),'decodedBytes':160,
            'featuresSha256':hashlib.sha256(packed).hexdigest(),'cards':[{'id':'member-card-1','kind':'member','assetId':'a','count':4,'descriptorOffset':0,'pointOffset':128}],
            'missing':[{'id':'support-card-2','assetId':'b','reason':'image_missing'}]}
        (self.release/'recognition').mkdir(exist_ok=True)
        (self.release/'recognition/features.bin.gz').write_bytes(packed)
        self.write()

    def test_required_index_and_partial_coverage(self):
        with self.assertRaisesRegex(ValueError,'index absent'):check(self.root,'jp',require_recognition=True)
        self.add_recognition()
        result=check(self.root,'jp',require_recognition=True)
        for locale in ('en','zh-CN'):
            self.assertEqual(result['locales'][locale]['screenshotImport']['status'],'partial')
            self.assertEqual(result['locales'][locale]['screenshotImport']['missingCardIds'],['support-card-2'])
        self.recognition['missing']=[];self.write()
        with self.assertRaisesRegex(ValueError,'coverage is incomplete'):check(self.root,'jp')

    def test_index_cross_release_corruption_and_unknown_artwork_fail_closed(self):
        for field,value in [('sourceReleaseId','old'),('region','global'),('featuresSha256','0'*64)]:
            self.add_recognition();self.recognition[field]=value;self.write()
            with self.assertRaises(ValueError):check(self.root,'jp')
        self.add_recognition();self.recognition['cards'][0]['assetId']='foreign';self.write()
        with self.assertRaisesRegex(ValueError,'artwork is absent'):check(self.root,'jp')
        self.add_recognition();(self.release/'recognition/features.bin.gz').write_bytes(b'corrupt')
        with self.assertRaises(ValueError):check(self.root,'jp')

    def test_release_record_must_match_catalog_and_each_locale_timestamp(self):
        self.docs[0]['release'].update(versionName='1.0.5',versionCode=10059)
        self.docs[0]['generatedAt']='2026-10-13T08:00:00Z'
        record={'region':'jp','sourceReleaseId':'source','clientVersion':'1.0.5','clientVersionCode':10059,
                'generatedAtByLocale':{'en':'2026-10-13T08:00:00Z','zh-CN':'2026-10-13T08:00:00Z'}}
        self.release_record=record;self.write()
        self.assertEqual(check(self.root,'jp')['releaseRecord'],record)
        for field,value in [('clientVersion','old'),('region','global'),('generatedAtByLocale',{'en':'2026-10-13T08:00:00Z','zh-CN':'old'})]:
            self.release_record={**record,field:value};self.write()
            with self.assertRaisesRegex(ValueError,'release record mismatch'):check(self.root,'jp')

    def test_required_arena_rejects_missing_empty_unverified_and_mixed_master(self):
        from tools.arena_content import build_arena_content
        with self.assertRaisesRegex(ValueError,'Arena'):
            check(self.root,'jp',require_arena=True)
        self.arena=build_arena_content(self.root,'source','jp');self.write()
        with self.assertRaisesRegex(ValueError,'Arena'):
            check(self.root,'jp',require_arena=True)
        from tests.test_arena_content import ArenaContentTests
        fixture=ArenaContentTests();fixture.setUp();self.addCleanup(fixture.doCleanups)
        fixture.review.update(sourceReleaseId='source',region='jp',serverScopes=['jp'],masterVersion='a'*32)
        self.arena=build_arena_content(fixture.root,'source','jp',review=fixture.review)
        self.release_record={'region':'jp','sourceReleaseId':'source','clientVersion':None,'clientVersionCode':None,
                             'generatedAtByLocale':{'en':None,'zh-CN':None},'masterVersion':'a'*32}
        self.write()
        self.assertEqual(check(self.root,'jp',require_arena=True)['locales']['en']['arena']['status'],'available')
        for field in ('conditions','ranks','basePoints'):
            self.arena['capabilities'][field]=False;self.write()
            with self.assertRaisesRegex(ValueError,'Arena'):check(self.root,'jp',require_arena=True)
            self.arena['capabilities'][field]=True
        self.release_record['masterVersion']='b'*32;self.write()
        with self.assertRaisesRegex(ValueError,'Arena'):check(self.root,'jp',require_arena=True)
        self.release_record['masterVersion']='a'*32;self.write()
        (self.release/'en/arena.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'digest mismatch'):check(self.root,'jp',require_arena=True)

    def test_global_requires_review_while_optional_jp_records_unchecked_features(self):
        from tools.arena_content import ReviewRenewalRequired
        self.write('global')
        with self.assertRaises(ReviewRenewalRequired) as caught:
            check(self.root, 'global')
        self.assertEqual(caught.exception.reason_code, 'arena_review_required')
        self.assertEqual(caught.exception.detail_code, 'required_capabilities')
        self.write('jp')
        report = check(self.root, 'jp')
        self.assertEqual(report['verification']['arenaData'], 'unavailable')
        self.assertIn('arenaData', report['pending'])
        for key in ('accountSync', 'rankings', 'arenaBehavior', 'gameplay'):
            self.assertEqual(report['verification'][key], 'not_checked')
            self.assertIn(key, report['pending'])

    def test_global_compares_actual_rules_and_keeps_runtime_verification_separate(self):
        from tests.test_arena_content import ArenaContentTests
        from tools.arena_content import ReviewRenewalRequired, build_arena_content
        fixture = ArenaContentTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        fixture.review.update(sourceReleaseId='source', masterVersion='a'*32)
        self.arena = build_arena_content(fixture.root, 'source', 'global', 'en', fixture.review)
        zh = build_arena_content(fixture.root, 'source', 'global', 'zh-CN', fixture.review)
        self.release_record = dict(region='global', sourceReleaseId='source', masterVersion='a'*32,
                                   clientVersion=None, clientVersionCode=None,
                                   generatedAtByLocale={'en': None, 'zh-CN': None})
        self.write('global', zh_arena=zh)
        report = check(self.root, 'global', require_arena=True)
        self.assertEqual(report['verification']['arenaData'], 'available')
        self.assertEqual(set(report['pending']), {'accountSync', 'rankings', 'arenaBehavior', 'gameplay'})
        for field, key, changed in (('regulations', 'missions', [3, 0, 1]),
                                    ('ranks', 'threshold', 999), ('basePoints', 'points', -4)):
            with self.subTest(field=field):
                different = copy.deepcopy(zh)
                different[field][0][key] = changed
                self.write('global', zh_arena=different)
                with self.assertRaises(ReviewRenewalRequired) as caught:
                    check(self.root, 'global')
                self.assertEqual(caught.exception.detail_code, 'locale_mismatch')

    def test_native_jp_identity_survives_review_projection_and_upload_checks(self):
        from tests.test_arena_review_inputs import ArenaClientReviewTests
        from tools.arena_content import ReviewRenewalRequired, build_arena_content, read_arena_review
        fixture = ArenaClientReviewTests()
        self.addCleanup(fixture.doCleanups)
        plan, review, master = fixture.inputs('jp', 300)
        release = plan.entry['contentReleaseId']
        with fixture.binding(plan, review):
            selected = read_arena_review(plan.entry, plan.root)
        self.docs[0]['release']['id'] = release
        for doc in self.docs[1:]:
            doc['sourceReleaseId'] = release
        self.arena = build_arena_content(plan.master, release, 'jp', 'en', selected)
        zh = build_arena_content(plan.master, release, 'jp', 'zh-CN', selected)
        self.release_record = dict(region='jp', sourceReleaseId=release, masterVersion='1.0.0.300/' + master,
                                   clientVersion=None, clientVersionCode=None,
                                   generatedAtByLocale={'en': None, 'zh-CN': None})
        self.write(zh_arena=zh)
        self.assertEqual(check(self.root, 'jp')['verification']['arenaData'], 'available')
        for invalid in ('1.0.0.301/' + master, '../' + master, '1.0.0.300/' + 'c'*32, master):
            self.release_record['masterVersion'] = invalid
            self.write(zh_arena=zh)
            with self.assertRaises(ReviewRenewalRequired) as caught:
                check(self.root, 'jp')
            self.assertEqual(caught.exception.detail_code, 'master_identity')
