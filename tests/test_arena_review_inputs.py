import base64
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tools.arena_content import read_arena_review,build_arena_content
from tools.arena_review_inputs import prepare, LIMIT, ReviewRenewalRequired
from tools.r2_content import canonical,digest
from tools import r2_production_gate as gate
from tools import global_update


class ArenaReviewInputTests(unittest.TestCase):
    def test_pinned_private_input_reaches_normal_build_and_other_release_fails_closed(self):
        image=b'RIFF'+bytes(4)+b'WEBP'+b'test'
        review=dict(schemaVersion=1,region='global',sourceReleaseId='test',masterVersion='a'*32,
                    tables={},serverScopes=['global-hmt'],rankIcons=[dict(tier=1,path='rank-icons/rank-1.webp',sha256=digest(image))])
        raw=canonical(dict(review=review,files={'rank-icons/rank-1.webp':base64.b64encode(image).decode()}))
        class Client:
            def get_object(self,**kwargs):
                self.request=kwargs
                return dict(ContentLength=len(raw),Body=io.BytesIO(raw))
        client=Client();bucket=SimpleNamespace(client=client,bucket='private-example')
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);env=root/'github-env'
            prepare(root,digest(raw),bucket,env)
            binding=dict(line.split('=',1) for line in env.read_text().splitlines())
            with patch.dict(os.environ,binding):
                selected=read_arena_review(dict(region='global',contentReleaseId='test'),root)
                value=build_arena_content(root,'test','global',review=selected)
                self.assertTrue(value['rankIcons'][0]['image'].startswith('data:image/webp;base64,'))
                self.assertNotIn(str(root),json.dumps(value))
                with self.assertRaisesRegex(ValueError,'arena review renewal required'):
                    read_arena_review(dict(region='global',contentReleaseId='next-master'),root)
            self.assertEqual(client.request['Key'],'state/objects/'+digest(raw))
            with self.assertRaises(ValueError):prepare(root,'0'*64,bucket,env)

    def test_review_digest_changes_the_production_gate_and_oversized_input_is_not_read(self):
        with patch('tools.jp_update.fingerprint',return_value='a'*64):
            with patch.dict(os.environ,{'OURNOTES_ARENA_REVIEW_BUNDLE_SHA256':'b'*64}):first=gate.code_fingerprints(gate.ROOT)
            with patch.dict(os.environ,{'OURNOTES_ARENA_REVIEW_BUNDLE_SHA256':'c'*64}):second=gate.code_fingerprints(gate.ROOT)
            self.assertEqual(first[0],second[0]);self.assertNotEqual(first[1],second[1])
        with patch.dict(os.environ,{'OURNOTES_ARENA_REVIEW_BUNDLE_SHA256':'b'*64}):first=global_update.chart_projection_fingerprint()
        with patch.dict(os.environ,{'OURNOTES_ARENA_REVIEW_BUNDLE_SHA256':'c'*64}):second=global_update.chart_projection_fingerprint()
        self.assertNotEqual(first,second,'review changes must not reuse an older sealed candidate')
        class Body:
            def read(self,*args):raise AssertionError('oversized input must not be read')
            def close(self):pass
        client=SimpleNamespace(get_object=lambda **kwargs:dict(ContentLength=LIMIT+1,Body=Body()))
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError):prepare(Path(folder),'a'*64,SimpleNamespace(client=client,bucket='private-example'),Path(folder)/'env')

    def test_same_master_resource_update_rebinds_only_verified_tables_and_same_client(self):
        from tests.test_arena_content import ArenaContentTests
        fixture=ArenaContentTests();fixture.setUp();self.addCleanup(fixture.doCleanups)
        root=fixture.root
        old='global-prod-remote-1-1-0-100-abcdef01-12345678-'+('a'*32)+'-c'+('b'*12)
        new='global-prod-remote-1-1-0-200-abcdef02-87654321-'+('a'*32)+'-c'+('b'*12)
        review=fixture.review;review.update(sourceReleaseId=old,masterVersion='a'*32)
        raw=canonical(review);(root/'review.json').write_bytes(raw)
        binding={'OURNOTES_ARENA_REVIEW_PATH':'review.json','OURNOTES_ARENA_REVIEW_SHA256':digest(raw)}
        source=dict(region='global',contentReleaseId=new,masterRoot='.')
        with patch.dict(os.environ,binding):
            selected=read_arena_review(source,root)
            self.assertEqual(selected['sourceReleaseId'],new)
            self.assertEqual(json.loads((root/'review.json').read_bytes())['sourceReleaseId'],old)
            value=build_arena_content(root,new,'global',review=selected)
            self.assertTrue(value['capabilities']['conditions'])
            for changed in (new.replace('a'*32,'c'*32),new.replace('b'*12,'d'*12)):
                with self.assertRaisesRegex(ValueError,'arena review renewal required'):
                    read_arena_review(dict(source,contentReleaseId=changed),root)
            (root/'MasterArenaSeason.json').write_text('{}')
            with self.assertRaisesRegex(ValueError,'table changed'):
                read_arena_review(source,root)
        # Explicit per-source reviews remain exact, even on the same Master.
        with self.assertRaisesRegex(ValueError,'identity mismatch'):
            read_arena_review(dict(source,arenaReview={'path':'review.json','sha256':digest(raw)}),root)


class ArenaReviewRenewalTests(unittest.TestCase):
    def setUp(self):
        import copy
        from tests.test_arena_content import ArenaContentTests
        from tools.global_game_config import GLOBAL_SERVERS
        from tools.growth_login import message
        from tools.ranking_regions import CDN
        fixture = ArenaContentTests(); fixture.setUp(); self.addCleanup(fixture.doCleanups)
        self.root = fixture.root
        # An unapproved future row must stay excluded after renewal.
        fixture.tables['MasterArenaSeason'][0]['_nameTextId'] = 'season'
        fixture.tables['MasterArenaSeason'].append(dict(fixture.tables['MasterArenaSeason'][0], _id=2))
        fixture.tables['MasterArenaSeason'][1]['_nameTextId'] = 'future'
        fixture.tables['MasterArenaLeague'][0]['_nameTextId'] = 'league'
        fixture.tables['MasterArenaRank'][0]['_nameTextId'] = 'rank'
        self.texts = fixture.tables['MasterText']
        self.texts.extend(dict(_id=k, _english=k, _simplifiedChinese=k)
                          for k in ('season', 'league', 'rank', 'future'))
        fixture.seal()
        self.review = fixture.review
        self.review['tables']['MasterArenaSeason']['publishedIds'] = [1]
        self.old = dict(zip(GLOBAL_SERVERS, ('a'*32, 'b'*32, 'c'*32)))
        self.new = dict(zip(GLOBAL_SERVERS, ('d'*32, 'e'*32, 'f'*32)))
        self.release = 'global-prod-remote-1-1-0-100-abcdef01-12345678-' + self.old['global-hmt'] + '-c' + '1'*12
        self.review.update(sourceReleaseId=self.release, masterVersion=self.old['global-hmt'],
                           serverScopes=list(GLOBAL_SERVERS))
        hashes = {name: row['sha256'] for name, row in self.review['tables'].items()}
        self.review['serverMasters'] = {s: dict(version=v, tables=dict(hashes)) for s,v in self.old.items()}
        files = {name+'.json': base64.b64encode((self.root/(name+'.json')).read_bytes()).decode()
                 for name in self.review['tables']}
        self.bundle = dict(review=self.review, files=files)
        self.manifests = {}
        self.servers = b''
        self.rpc_calls = []
        for server, definition in GLOBAL_SERVERS.items():
            prefix, hosts = CDN[server]
            cdn = 'https://' + hosts[0] + '/prod/' + prefix + '_' + '9'*32
            self.servers += message(1, message(1, definition['name']) + message(2, cdn)
                                    + message(3, 'https://' + definition['hosts'][0]) + message(8, definition['wireId']))
            rows = [dict(name=name+'.bin', hash=digest(name.encode()), size=100) for name in self.review['tables']]
            for version in (self.old[server], self.new[server]):
                self.manifests[cdn+'/master/'+version+'/MasterManifest.json'] = dict(version=version, files=copy.deepcopy(rows))
        def rpc(game, host, method, payload=b'', auth=()):
            self.rpc_calls.append((method, payload, auth))
            if method.endswith('/GetServerList'): return self.servers
            if method.endswith('/Version'): return message(1, self.new[game.server_id])
            raise AssertionError('unexpected RPC')
        def open_manifest(request, timeout):
            return io.BytesIO(canonical(self.manifests[request.full_url]))
        from unittest.mock import Mock
        self.rpc_patch = patch('tools.growth_login.GameClient.rpc', rpc)
        self.http_patch = patch('tools.ranking_regions.build_opener', return_value=Mock(open=open_manifest))
        self.rpc_patch.start(); self.addCleanup(self.rpc_patch.stop)
        self.http_patch.start(); self.addCleanup(self.http_patch.stop)

    def prepare(self):
        raw = canonical(self.bundle)
        client = SimpleNamespace(get_object=lambda **kw: dict(ContentLength=len(raw), Body=io.BytesIO(raw)))
        env = self.root/'github-env'
        result = prepare(self.root, digest(raw), SimpleNamespace(client=client, bucket='private'), env,
                         renew_unchanged=True)
        binding = dict(line.split('=', 1) for line in env.read_text().splitlines())
        return result, binding

    def test_new_masters_reach_both_locales_without_expanding_scope_or_changing_pin(self):
        before = canonical(self.bundle)
        result, binding = self.prepare()
        target = self.release.replace(self.old['global-hmt'], self.new['global-hmt']).replace('1-1-0-100', '1-1-0-200')
        source = dict(region='global', contentReleaseId=target, masterRoot='.')
        with patch.dict(os.environ, binding):
            selected = read_arena_review(source, self.root)
            for locale in ('zh-CN', 'en'):
                value = build_arena_content(self.root, target, 'global', locale, selected)
                self.assertEqual(value['sourceMasterVersions'], self.new)
                self.assertEqual(value['sourceReleaseId'], target)
                self.assertEqual([r['id'] for r in value['seasons']], ['1'])
                self.assertTrue(value['capabilities']['conditions'])
            with self.assertRaisesRegex(ValueError, 'renewal required'):
                read_arena_review(dict(source, contentReleaseId=target.replace('1'*12, '2'*12)), self.root)
        self.assertEqual(canonical(self.bundle), before)
        self.assertEqual(result['renewal'], 'renewed')
        self.assertTrue(all(not payload and not auth for _,payload,auth in self.rpc_calls))

    def test_repeated_master_renewal_keeps_the_first_behavior_reference(self):
        original = self.release.replace(self.old['global-hmt'], '0'*32)
        self.review['renewedFrom'] = original
        _, binding = self.prepare()
        renewed = json.loads((self.root / binding['OURNOTES_ARENA_REVIEW_PATH']).read_bytes())
        self.assertEqual(renewed['renewedFrom'], original)
        self.assertIn(self.new['global-hmt'], renewed['sourceReleaseId'])

    def test_unchanged_versions_keep_original_review_bytes(self):
        self.new = dict(self.old)
        result, binding = self.prepare()
        self.assertEqual(result['renewal'], 'unchanged')
        self.assertEqual((self.root/binding['OURNOTES_ARENA_REVIEW_PATH']).read_bytes(), canonical(self.review))

    def change_text_manifest(self, rows):
        raw = canonical({'_allData': rows})
        for manifest in self.manifests.values():
            if manifest['version'] in self.new.values():
                entry = next(r for r in manifest['files'] if r['name'] == 'MasterText.bin')
                entry.update(hash=digest(raw), size=len(raw))
        return raw

    def test_only_texts_used_by_approved_rows_follow_the_new_master(self):
        before = canonical(self.bundle)
        raw = self.change_text_manifest([dict(_id='unrelated')] + self.texts[:-1][::-1])
        with patch('tools.arena_review_inputs.fetch_master_text', return_value=raw) as fetch:
            result, binding = self.prepare()
        fetch.assert_called_once()
        self.assertEqual(result['renewal'], 'renewed')
        self.assertEqual(canonical(self.bundle), before)
        path = self.root / binding['OURNOTES_ARENA_REVIEW_PATH']
        self.assertEqual((path.parent/'MasterText.json').read_bytes(), raw)
        (self.root/'MasterText.json').write_bytes(raw)
        target = self.release.replace(self.old['global-hmt'], self.new['global-hmt'])
        with patch.dict(os.environ, binding):
            selected = read_arena_review(dict(region='global', contentReleaseId=target, masterRoot='.'), self.root)
        self.assertEqual(selected['tables']['MasterText']['publishedIds'], ['item', 'season', 'league', 'rank'])
        for locale in ('zh-CN', 'en'):
            value = build_arena_content(self.root, target, 'global', locale, selected)
            self.assertEqual(value['seasons'][0]['name'], 'season')
            self.assertEqual(value['leagues'][0]['name'], 'league')
            self.assertEqual(value['ranks'][0]['name'], 'rank')
            self.assertTrue(value['capabilities']['rewards'])
        (self.root/'MasterText.json').write_bytes(raw + b' ')
        with self.assertRaisesRegex(ValueError, 'table changed'):
            build_arena_content(self.root, target, 'global', review=selected)

    def test_referenced_text_changes_missing_rows_and_duplicates_require_review(self):
        for row in self.texts[:-1]:
            rest = [r for r in self.texts if r != row]
            for change in ([], [row, row], [dict(row, _english='changed')]):
                with self.subTest(text=row['_id'], count=len(change)):
                    raw = self.change_text_manifest(rest + change)
                    with patch('tools.arena_review_inputs.fetch_master_text', return_value=raw):
                        with self.assertRaisesRegex(ValueError, 'renewal required'):
                            self.prepare()
                    self.assertFalse((self.root/'github-env').exists())

    def test_unverified_text_download_blocks_environment_binding(self):
        self.change_text_manifest(self.texts)
        with patch('tools.arena_review_inputs.fetch_master_text', side_effect=ValueError('digest mismatch')):
            with self.assertRaisesRegex(ValueError, 'regional Master verification failed'):
                self.prepare()
        self.assertFalse((self.root/'github-env').exists())

    def test_one_region_diverging_blocks_binding_before_text_download(self):
        import copy
        original = copy.deepcopy(self.manifests)
        for server, version in self.new.items():
            for name in self.review['tables']:
                with self.subTest(server=server, table=name):
                    self.manifests = copy.deepcopy(original)
                    target = next(v for v in self.manifests.values() if v['version']==version)
                    next(row for row in target['files'] if row['name']==name+'.bin')['hash'] = '0'*64
                    with patch('tools.arena_review_inputs.fetch_master_text') as fetch:
                        with self.assertRaisesRegex(ValueError, 'reviewed tables changed'):
                            self.prepare()
                        fetch.assert_not_called()
                    self.assertFalse((self.root/'github-env').exists())

    def test_manifest_failure_or_incomplete_region_review_blocks_renewal(self):
        import copy
        original = copy.deepcopy(self.manifests)
        for fault in ('missing', 'version', 'duplicate', 'size', 'offline', 'region'):
            with self.subTest(fault=fault):
                self.manifests = copy.deepcopy(original)
                target = next(v for v in self.manifests.values() if v['version']==self.new['global-en'])
                if fault=='missing': target['files'].pop()
                elif fault=='version': target['version']='0'*32
                elif fault=='duplicate': target['files'].append(target['files'][0])
                elif fault=='size': target['files'][0]['size'] += 1
                elif fault=='offline': self.manifests.clear()
                elif fault=='region': self.review['serverMasters'].pop('global-en')
                with self.assertRaisesRegex(ValueError, 'renewal required'):
                    self.prepare()
                self.assertFalse((self.root/'github-env').exists())

    def test_modified_local_input_still_fails_after_remote_verification(self):
        _, binding = self.prepare()
        (self.root/'MasterArenaSeason.json').write_text('{}')
        target = self.release.replace(self.old['global-hmt'], self.new['global-hmt'])
        with patch.dict(os.environ, binding):
            with self.assertRaisesRegex(ValueError, 'table changed'):
                selected = read_arena_review(dict(region='global',contentReleaseId=target,masterRoot='.'),self.root)
                build_arena_content(self.root, target, 'global', review=selected)

    def mark_changed(self, *names):
        for manifest in self.manifests.values():
            if manifest['version'] in self.new.values():
                for row in manifest['files']:
                    if row['name'] in names:
                        row['hash'] = digest(('wire-' + row['name']).encode())

    def test_equal_decoded_data_keeps_all_original_non_text_pins(self):
        names = ('MasterArenaLeagueRegulation.bin', 'MasterArenaRank.bin')
        self.mark_changed(*names)
        def fetch(cdn, version, name, entry):
            self.assertEqual(version, self.new['global-hmt'])
            return (self.root / Path(name).with_suffix('.json')).read_bytes()
        with patch('tools.arena_review_inputs.fetch_master_table', fetch):
            result, env = self.prepare()
        self.assertEqual(result['changes'], {Path(name).stem: 'encoding_only' for name in names})
        self.assertIn('client_behavior', result['pending'])
        renewed = json.loads((self.root / env['OURNOTES_ARENA_REVIEW_PATH']).read_bytes())
        self.assertEqual(renewed['tables'], self.review['tables'])
        self.assertEqual(renewed['serverMasters']['global-kr']['version'], self.new['global-kr'])

    def test_manual_shadow_preserves_changed_tables_privately_and_still_blocks(self):
        from contextlib import redirect_stdout
        from tests.test_r2_content import MemoryBucket
        from tools.arena_review_inputs import main
        from tools.r2_run_summary import summarize
        raw = canonical(self.bundle)
        bucket = MemoryBucket()
        bucket.client = SimpleNamespace(get_object=lambda **kw: dict(ContentLength=len(raw), Body=io.BytesIO(raw)))
        self.mark_changed('MasterArenaSeason.bin')
        texts = self.change_text_manifest(self.texts + [dict(_id='private-future')])
        season = canonical({'_allData': []})
        env = self.root/'github-env'
        args = ['arena', '--root', str(self.root), '--github-env', str(env),
                '--bundle-sha256', digest(raw), '--renew-unchanged', '--save-changes']
        with patch.dict(os.environ, R2_PRIVATE_BUCKET='private', GITHUB_RUN_ID='42', GITHUB_RUN_ATTEMPT='2'), \
                patch('sys.argv', args), patch('tools.arena_review_inputs.S3Bucket.from_environment', return_value=bucket), \
                patch('tools.arena_review_inputs.fetch_master_table', return_value=season), \
                patch('tools.arena_review_inputs.fetch_master_text', return_value=texts), \
                (self.root/'arena.json').open('w') as output, redirect_stdout(output):
            self.assertEqual(main(), 1)
        self.assertFalse(env.exists())
        key = 'diagnostics/global/42/2/arena-changes.json'
        self.assertEqual(list(bucket.objects), [key])
        comparison = json.loads(bucket.objects[key])
        self.assertEqual(comparison['versions'], self.new)
        self.assertEqual(comparison['previousBundleSha256'], digest(raw))
        self.assertNotIn('review', comparison)
        self.assertEqual({k: base64.b64decode(v) for k,v in comparison['files'].items()},
                         {'MasterArenaSeason.json': season, 'MasterText.json': texts})
        summary = summarize(self.root, 'failure', 'global')
        self.assertIn('Private Arena comparison: saved.', summary)
        self.assertIn('references_changed', summary)
        self.assertNotIn(self.new['global-en'], summary)
        self.assertNotIn('private-future', summary)

    def test_structural_reference_and_rule_changes_report_only_safe_categories(self):
        edits = {'MasterArenaLeagueRegulation': {'_gekisouMission3': 'private-text'},
                 'MasterArenaRank': {'_bandId': 987654},
                 'MasterBattleLivePlace': {'_basePoint': -71},
                 'MasterArenaSeason': {'_rankingCountEndAt': '2026/11/29 14:59:59'}}
        self.mark_changed(*(k+'.bin' for k in edits))
        def fetch(cdn, version, name, entry):
            table = Path(name).stem
            current = json.loads((self.root / (table + '.json')).read_bytes())
            current['_allData'][0].update(edits[table])
            return canonical(current)
        with patch('tools.arena_review_inputs.fetch_master_table', fetch):
            with self.assertRaises(ReviewRenewalRequired) as caught:
                self.prepare()
        report = caught.exception.report()
        self.assertEqual(report['reasonCode'], 'arena_review_required')
        self.assertEqual(report['action'], 'review')
        self.assertEqual(report['changes'], {'MasterArenaLeagueRegulation': 'structure_changed',
                                             'MasterArenaRank': 'references_changed',
                                             'MasterBattleLivePlace': 'rules_changed',
                                             'MasterArenaSeason': 'rules_changed'})
        self.assertEqual(report['pending'], ['references_changed', 'rules_changed', 'structure_changed'])
        for field in ('_gekisouMission3', 'private-text', '987654', self.new['global-en']):
            self.assertNotIn(field, json.dumps(report))
        self.assertFalse((self.root / 'github-env').exists())


class ArenaClientReviewTests(unittest.TestCase):
    def inputs(self, region, version, *, hotfix=False):
        from tests.test_arena_content import ArenaContentTests
        from tests.test_release_preflight import ReleasePreflightTest
        from tools.arena_content import SERVERS
        from tools.release_preflight import _master_aggregate

        plan = ReleasePreflightTest()
        plan.setUp()
        self.addCleanup(plan.doCleanups)
        fixture = ArenaContentTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        fixture.root = plan.master
        fixture.tables['MasterArenaSeason'][0]['_id'] = 100 + version
        fixture.tables['MasterArenaLeague'][0]['_id'] = 200 + version
        fixture.tables['MasterArenaLeagueRegulation'][0]['_leagueId'] = 200 + version
        fixture.seal()
        review = fixture.review
        master = digest(f'master-{version}'.encode())[:32]
        apk = digest(f'apk-{version}'.encode())
        if region == 'global':
            prior = 'global-prod-remote-1-1-0-100-abcdef01-' + master + '-c' + (apk[:12] if hotfix else 'a'*12)
            release = f'global-prod-remote-1-2-{version}-400-1234abcd-{master}-c' + apk[:12]
            provenance = dict(apkSha256={'base.apk': apk}, remoteCodeChanged=hotfix)
            old_master = master
        else:
            prior = 'jp-prod-1-0-0-25-' + 'b'*12
            release = f'jp-prod-1-0-{version}-89-' + apk[:12]
            old_master = 'e'*32
            provenance = dict(observation=dict(masterVersion=f'1.0.0.{version}/' + master), apks={'base.apk': apk})
        plan.entry.update(region=region, id=region+'-production', contentReleaseId=release)
        plan.baseline['identity'].update(region=region, contentReleaseId=release)
        plan.baseline['master']['aggregateSha256'] = _master_aggregate(
            dict(logicalName=p.name, sha256=digest(p.read_bytes())) for p in plan.master.glob('*.json'))
        manifest = canonical(dict(plan.baseline, provenance=provenance))
        plan.manifest.write_bytes(manifest)
        plan.entry['manifestSha256'] = digest(manifest)
        plan.write_plan([plan.entry])
        hashes = {k: v['sha256'] for k,v in review['tables'].items()}
        review.update(region=region, serverScopes=sorted(SERVERS[region]), sourceReleaseId=prior,
                      masterVersion=old_master, serverMasters={
                          s: dict(version=old_master, tables=hashes) for s in SERVERS[region]})
        outputs = {k: digest(k.encode()) for k in ('probeSha256', 'conditions', 'ranks', 'basePoints', 'rewards')}
        review['behaviorEvidence'] = {prior: outputs, release: dict(outputs, manifestSha256=digest(manifest))}
        return plan, review, master

    def binding(self, plan, review):
        raw = canonical(review)
        path = plan.root / 'review.json'
        path.write_bytes(raw)
        return patch.dict(os.environ, {'OURNOTES_ARENA_REVIEW_PATH': path.name,
                                       'OURNOTES_ARENA_REVIEW_SHA256': digest(raw)})

    def test_jp_review_is_region_bound_and_invalidates_the_producer_cache(self):
        from tools import jp_update
        pins = []
        for version in (9, 17):
            plan, review, master = self.inputs('jp', version)
            files = {name + '.json': base64.b64encode((plan.master / (name + '.json')).read_bytes()).decode()
                     for name in review['tables']}
            raw = canonical(dict(review=review, files=files))
            client = SimpleNamespace(get_object=lambda **kw: dict(ContentLength=len(raw), Body=io.BytesIO(raw)))
            bucket = SimpleNamespace(client=client, bucket='fixture')
            env = plan.root / 'env'
            with self.assertRaises(ReviewRenewalRequired):
                prepare(plan.root, digest(raw), bucket, env, region='global')
            self.assertFalse(env.exists())
            prepare(plan.root, digest(raw), bucket, env, region='jp')
            binding = dict(line.split('=', 1) for line in env.read_text().splitlines())
            with patch.dict(os.environ, binding, OURNOTES_ARENA_REVIEW_BUNDLE_SHA256=digest(raw)):
                selected = read_arena_review(plan.entry, plan.root)
                self.assertEqual(selected['masterVersion'], f'1.0.0.{version}/' + master)
                self.assertEqual(gate.code_fingerprints(gate.ROOT)[0], jp_update.fingerprint())
                pins.append(jp_update.fingerprint())
        self.assertNotEqual(*pins)

    def test_pinned_matching_probe_results_reach_production_preflight_and_both_locales(self):
        from tools.release_preflight import inspect_plan
        for region in ('global', 'jp'):
            for version in (9, 17):
                with self.subTest(region=region, version=version):
                    plan, review, master = self.inputs(region, version)
                    with self.binding(plan, review):
                        report = inspect_plan(plan.plan, root=plan.root, require_production=True)
                        selected = read_arena_review(plan.entry, plan.root)
                    checks = report['environments'][0]['checks']
                    detail = next(c['detail'] for c in checks if c['name'] == 'arena_review')
                    self.assertEqual(detail, {'client': 'changed', 'behavior': 'matched'})
                    for locale in ('zh-CN', 'en'):
                        projected = build_arena_content(plan.master, plan.entry['contentReleaseId'],
                                                        region, locale, selected)
                        self.assertEqual(projected['sourceMasterVersion'], master)
                        if region == 'jp':
                            self.assertEqual(projected['sourceMasterIdentity'], f'1.0.0.{version}/' + master)
                            self.assertEqual(projected['sourceMasterVersions'], {'jp': master})
                        self.assertEqual(projected['seasons'][0]['id'], str(100+version))
                        self.assertTrue(projected['capabilities']['conditions'])
                        self.assertNotIn('behaviorEvidence', json.dumps(projected))
                    self.assertEqual((plan.root / 'review.json').read_bytes(), canonical(review))

    def test_shadow_can_recover_the_verified_target_without_publishing_it(self):
        from tools.release_preflight import inspect_plan
        from tools.r2_diagnostics import preserve
        from tests.test_r2_diagnostics import FakeClient
        from tools.client_compatibility import producer_failure
        for version in (14, 21):
            plan, review, _ = self.inputs('global', version)
            del review['behaviorEvidence']
            workspace = (plan.root / 'work').resolve()
            journal = global_update.Journal(workspace, 'run')
            with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
                journal.step('sync-inputs', lambda: inspect_plan(plan.plan, root=plan.root, require_production=True))
            target = dict(priorReleaseId=review['sourceReleaseId'], contentReleaseId=plan.entry['contentReleaseId'],
                          manifestSha256=plan.entry['manifestSha256'])
            client = FakeClient()
            self.assertEqual(preserve(workspace, client, 'private', '123', '1')['status'], 'unavailable')
            result = preserve(workspace, client, 'private', '123', '1', include_arena=True)
            key = 'diagnostics/global/123/1/arena-target.json'
            self.assertEqual(json.loads(client.objects[('private', key)][0]), target)
            for value in target.values():
                self.assertNotIn(value, json.dumps([result, producer_failure('global', caught.exception)]))

    def test_missing_stale_or_different_behavior_blocks_before_subprocess(self):
        from tools.release_preflight import inspect_plan
        import copy
        for region, hotfix in (('global', False), ('global', True), ('jp', False)):
            plan, review, _ = self.inputs(region, 14, hotfix=hotfix)
            release = plan.entry['contentReleaseId']
            for fault in ('missing', 'old_manifest', 'absent_probe', 'probeSha256', 'ranks', 'rewards'):
                with self.subTest(region=region, hotfix=hotfix, fault=fault):
                    value = copy.deepcopy(review)
                    target = value['behaviorEvidence'][release]
                    if fault == 'missing':
                        del value['behaviorEvidence'][release]
                    elif fault == 'old_manifest':
                        target['manifestSha256'] = '0'*64
                    elif fault == 'absent_probe':
                        del target['probeSha256']
                    else:
                        target[fault] = 'f'*64
                    with self.binding(plan, value), self.assertRaises(ReviewRenewalRequired) as caught:
                        inspect_plan(plan.plan, root=plan.root, require_production=True)
                    self.assertEqual(caught.exception.reason_code, 'arena_review_required')
                    self.assertEqual(caught.exception.detail_code,
                                     'behavior_changed' if fault in ('probeSha256', 'ranks', 'rewards')
                                     else 'behavior_missing')
                    self.assertNotIn(release, json.dumps(caught.exception.report()))

    def test_matching_behavior_never_approves_changed_tables_or_an_explicit_rebind(self):
        for region in ('global', 'jp'):
            plan, review, _ = self.inputs(region, 19)
            with self.binding(plan, review):
                source = dict(plan.entry, arenaReview={'path': 'review.json', 'sha256': digest(canonical(review))})
                with self.assertRaisesRegex(ReviewRenewalRequired, 'identity mismatch'):
                    read_arena_review(source, plan.root)
                (plan.master / 'MasterArenaRank.json').write_bytes(b'{}')
                with self.assertRaisesRegex(ReviewRenewalRequired, 'table changed'):
                    read_arena_review(plan.entry, plan.root)

    def test_same_release_id_cannot_hide_a_hotfix_or_rewrite_the_original_client(self):
        plan, review, master = self.inputs('global', 13, hotfix=True)
        target = plan.entry['contentReleaseId']
        review['sourceReleaseId'] = target
        evidence = review.pop('behaviorEvidence')
        with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
            read_arena_review(plan.entry, plan.root)
        self.assertEqual(caught.exception.detail_code, 'behavior_missing')
        review['behaviorEvidence'] = evidence
        report = {}
        with self.binding(plan, review):
            read_arena_review(plan.entry, plan.root, report=report)
        self.assertEqual(report['behavior'], 'reviewed')
        review['renewedFrom'] = target.replace(master, 'a'*32)
        with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
            read_arena_review(plan.entry, plan.root)
        self.assertEqual(caught.exception.detail_code, 'behavior_missing')
        evidence[review['renewedFrom']] = dict(evidence[target], conditions='a'*64)
        with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
            read_arena_review(plan.entry, plan.root)
        self.assertEqual(caught.exception.detail_code, 'behavior_changed')
        review['renewedFrom'] = target[:-12] + '0'*12
        with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
            read_arena_review(plan.entry, plan.root)
        self.assertEqual(caught.exception.detail_code, 'client_identity')

    def test_exact_jp_legacy_review_preserves_native_version_and_rejects_foreign_prefix(self):
        plan, review, master = self.inputs('jp', 300)
        review.update(sourceReleaseId=plan.entry['contentReleaseId'], masterVersion=master)
        review['serverMasters']['jp']['version'] = master
        del review['behaviorEvidence']
        with self.binding(plan, review):
            selected = read_arena_review(plan.entry, plan.root)
        self.assertEqual(selected['masterVersion'], '1.0.0.300/' + master)
        self.assertEqual(selected['serverMasters']['jp']['version'], selected['masterVersion'])
        for invalid in ('1.0.0.301/' + master, 'bad/' + master):
            review['masterVersion'] = review['serverMasters']['jp']['version'] = invalid
            with self.binding(plan, review), self.assertRaises(ReviewRenewalRequired) as caught:
                read_arena_review(plan.entry, plan.root)
            self.assertEqual(caught.exception.detail_code, 'master_identity')

    def test_local_candidate_diff_uses_only_the_pinned_reference(self):
        for region in ('global', 'jp'):
            plan, review, _ = self.inputs(region, 300)
            name = 'MasterArenaLeagueRegulation.json'
            path = plan.master / name
            (plan.root / name).write_bytes(path.read_bytes())
            current = json.loads(path.read_bytes())
            current['_allData'][0]['_gekisouMission2'] = 2
            path.write_bytes(canonical(current))
            with self.binding(plan, review):
                with self.assertRaises(ReviewRenewalRequired) as caught:
                    read_arena_review(plan.entry, plan.root)
                self.assertEqual(caught.exception.detail_code, 'rules_changed')
                (plan.root / name).write_bytes(b'{}')
                with self.assertRaises(ReviewRenewalRequired) as caught:
                    read_arena_review(plan.entry, plan.root)
                self.assertEqual(caught.exception.detail_code, 'table_digest')
