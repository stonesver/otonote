import json
import tempfile
import os
import subprocess
import sys
import textwrap
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from tools import publication_review as review, r2_content as content, r2_publication as publication
from tests.test_r2_content import fixture, sha
from tests.test_r2_shared_media import TrackedBucket


class PublicationReviewTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bucket = TrackedBucket()
        review.bootstrap(self.bucket)

    def prepare(self, region='global', identifier='a'*24, run='123_1'):
        store = self.root/identifier
        pointer = fixture(store, region=region, release_id=identifier)
        content.upload_release(self.bucket, store, region, shared_media=True)
        current = self.bucket.get(content.pointer_key(region))
        publication.record(self.bucket, store, region, run, sha(current[0]) if current else 'none')
        return store, json.loads(pointer.read_bytes())

    def test_grants_ignore_retired_metadata_but_reject_revoked_and_mismatched_snapshots(self):
        pointer = json.loads(fixture(self.root).read_bytes())
        region = 'global'
        release = pointer['manifest'].split('/')[3]
        key = review.access_key(release)
        grant = {'schemaVersion': 1, 'region': region, 'releaseId': release,
                 'manifestSha256': pointer['sha256'], 'epoch': 'b' * 24}
        self.bucket.put_new(key, content.canonical(grant))
        review.grant(self.bucket, pointer, region)
        self.assertTrue(review.has_access(self.bucket, pointer, region))
        self.assertFalse(review.has_access(self.bucket, pointer, 'jp'))
        self.assertFalse(review.has_access(self.bucket, dict(pointer, sha256='0' * 64), region))
        policy, tag = review.read_revocations(self.bucket, region)
        review.save_revocations(self.bucket, policy, tag, legacyReleases=[release])
        self.assertFalse(review.has_access(self.bucket, pointer, region))
        del self.bucket.objects['content/reviews/global/revoked.json']
        with self.assertRaisesRegex(ValueError, 'missing revocation'):
            review.has_access(self.bucket, pointer, region)

    def test_shared_charts_purge_logical_urls_and_restore_only_the_new_snapshot(self):
        from tests.test_light_compile import chart_inputs
        from tools.light_compile import light_compile
        private, allow = chart_inputs(self.root, self.bucket)
        old = light_compile(private, self.bucket, 'global', '1_1', allow, self.root / 'old')
        review.grant(self.bucket, old, 'global')
        root = old['manifest'].removesuffix('manifest.json')
        paths = {f'{locale}/music-charts/music-chart-{i}.json'
                 for locale in ('en', 'zh-CN') for i in range(1, 5)}
        urls = {root + path for path in paths}
        direct = {'/' + key for key in self.bucket.list_identities(root.lstrip('/'))}
        self.assertTrue(urls.isdisjoint(direct))

        def withdraw(files, media):
            review.revoke_withdrawn_files(self.bucket, 'global', old, files, media, 'withdraw')

        with patch('tools.cf_purge.purge_files') as purge:
            light_compile(private, self.bucket, 'global', '1_1', dict(allow, entities={}),
                          self.root / 'clean', before_upload=withdraw)
            purge.assert_called_once_with(sorted(urls))
        policy, _ = review.read_revocations(self.bucket, 'global')
        self.assertCountEqual(policy['paths'], paths)
        self.assertEqual(policy['blobs'], [])
        self.assertTrue(review.has_access(self.bucket, old, 'global'))

        with patch('tools.cf_purge.purge_files', side_effect=[OSError('interrupted'), None]) as purge:
            with self.assertRaises(OSError):
                review.revoke_replaced_release(self.bucket, 'global', old)
            self.assertFalse(review.has_access(self.bucket, old, 'global'))
            review.revoke_replaced_release(self.bucket, 'global', old)
            self.assertEqual(purge.call_count, 2)
            for call in purge.call_args_list:
                self.assertCountEqual(call.args[0], direct | urls)

        new = light_compile(private, self.bucket, 'global', '1_1', allow,
                            self.root / 'new', operation_id='reapprove')
        review.grant(self.bucket, new, 'global')
        with patch.object(review.time, 'sleep'):
            review.restore_references(self.bucket, 'global', new)
        self.assertEqual(review.read_revocations(self.bucket, 'global')[0]['paths'], [])
        self.assertTrue(review.has_access(self.bucket, new, 'global'))
        self.assertFalse(review.has_access(self.bucket, old, 'global'))

    def test_unmigrated_jp_cannot_publish_a_due_legacy_candidate(self):
        self.bucket = TrackedBucket()
        store, pointer = self.prepare(region='jp')
        review.bootstrap(self.bucket)
        row = {'schemaVersion': 1, 'region': 'jp', 'releaseId': 'a' * 24,
               'manifestSha256': pointer['sha256'], 'revision': 3, 'publication': '123_1',
               'status': 'scheduled', 'publishAt': 1, 'summary': {}}
        review.save(self.bucket, 'jp', row, None)
        review.migrate_allowlist(self.bucket, 'global')
        before = self.bucket.objects.copy()
        for action in (
            lambda: self.prepare(region='jp', identifier='b'*24, run='124_1'),
            lambda: review.decide(self.bucket, 'jp', '123_1', 3, 'publish'),
            lambda: review.process(self.bucket, 'jp', source_run='due'),
            lambda: content.promote(self.bucket, store, 'jp', 'none', source_run='promote'),
            lambda: publication.retry(self.bucket, 'jp', '123_1', source_run='retry', publish=True),
        ):
            with self.assertRaisesRegex(review.AllowlistMigrationRequired, 'migrate-allowlist'):
                action()
        with patch.object(review.S3Bucket, 'from_environment', return_value=self.bucket):
            with self.assertRaisesRegex(SystemExit, 'migrate-allowlist'):
                review.main(['process', '--region', 'jp', '--publication', '123_1', '--revision', '3'])
        self.assertFalse(review.pending_matches(self.bucket, 'jp', pointer, 'none'))
        with self.assertRaisesRegex(ValueError, 'outstanding'):
            review.migrate_allowlist(self.bucket, 'jp')
        for key in (review.review_key('jp'), review.allowlist_key('jp'), review.access_key('a'*24),
                    content.pointer_key('jp')):
            self.assertEqual(self.bucket.objects.get(key), before.get(key))

    def test_jp_migration_preserves_cover_holds_and_requires_a_new_sealed_candidate(self):
        row = {'schemaVersion': 1, 'region': 'jp', 'releaseId': 'a'*24,
               'manifestSha256': 'b'*64, 'revision': 4, 'publication': '123_1', 'status': 'held',
               'summary': {'items': {'music-99': {'state': 'held'}}}, 'coverHolds': {'music-99': {}}}
        review.save(self.bucket, 'jp', row, None)
        self.assertEqual(review.migrate_allowlist(self.bucket, 'jp')['status'], 'migrated')
        ledger = review.read_allowlist(self.bucket, 'jp')
        self.assertEqual(ledger[0]['entities'], {'music-99': {'status': 'revoked', 'holdCoverSticker': True}})
        self.assertEqual(review.migrate_allowlist(self.bucket, 'jp')['status'], 'unchanged')
        self.assertEqual(review.read_allowlist(self.bucket, 'jp'), ledger)
        self.assertEqual(review.read_allowlist(self.bucket, 'global'), (None, None))
        with self.assertRaisesRegex(ValueError, 'sealed candidate'):
            review.decide(self.bucket, 'jp', '123_1', 4, 'publish', target='remaining')
        self.assertEqual(review.process(self.bucket, 'jp', source_run='retry')['status'], 'awaiting_sealed_candidate')
        self.assertIsNone(self.bucket.get(content.pointer_key('jp')))

    def test_activation_preserves_only_verified_current_and_previous(self):
        self.bucket = TrackedBucket()
        store, pointer = self.prepare()
        content.promote(self.bucket, store, 'global', 'none', source_run='existing')
        previous_bytes = self.bucket.get('content/current.json')[0]
        next_store, next_pointer = self.prepare(identifier='b'*24, run='124_1')
        content.promote(self.bucket, next_store, 'global', sha(previous_bytes), source_run='next')
        self.prepare(identifier='c'*24, run='125_1')
        review.bootstrap(self.bucket)
        self.assertTrue(review.has_access(self.bucket, pointer, 'global'))
        self.assertTrue(review.has_access(self.bucket, next_pointer, 'global'))
        self.assertIsNone(self.bucket.get(review.access_key('c'*24)))
        self.assertEqual(review.bootstrap(self.bucket)['status'], 'enabled')
        current = self.bucket.get('content/current.json')[0]
        with self.assertRaisesRegex(review.AllowlistMigrationRequired, 'migrate-allowlist'):
            content.rollback(self.bucket, 'global', sha(current), source_run='rollback')
        self.assertEqual(self.bucket.get('content/current.json')[0], current)
        review.migrate_allowlist(self.bucket, 'global')
        content.rollback(self.bucket, 'global', sha(current), source_run='rollback')
        self.assertEqual(self.bucket.get('content/current.json')[0], previous_bytes)

    def test_workflow_light_gate_accepts_pending_without_claiming_publication(self):
        source = (Path(__file__).resolve().parents[1]/'.github/workflows/content-r2.yml').read_text()
        inline = source.split('python - "$RUNNER_TEMP/light-check.json"')[1].split("<<'PY'", 1)[1].split('\n          PY', 1)[0]
        script = textwrap.dedent(inline)
        for status, skip in [('awaiting_review', True), ('unchanged', True), ('needs_full', False)]:
            path, output = self.root/'check.json', self.root/'outputs'
            path.write_text(json.dumps({'status': status, 'skip': skip}))
            output.write_text('')
            result = subprocess.run([sys.executable, '-', str(path)], input=script, text=True, capture_output=True,
                                    env={**os.environ, 'GITHUB_OUTPUT': str(output)})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output.read_text(), f'skip={str(skip).lower()}\npublicStatus={status}\n')


class AllowlistFixture(unittest.TestCase):
    baseline_cards = (1,)
    candidate_events = ()

    def revise_bundle(self, bundle):
        from tools.compile_bundle import read
        from tools.content_publication import write
        path = bundle / 'master/MasterMemberCard.json'
        cards = read(path)
        cards['_allData'][0]['_rarity'] = 3
        write(path, cards)

    def setUp(self):
        from tests.test_light_compile import Bucket, bundle_fixture
        from tests.test_r2_state import FakePrivateBucket
        from tools.compile_bundle import pack, read
        from tools.content_publication import write
        from tools.light_compile import light_compile
        from tools.item_publication import item_signatures, save_signatures
        from tools.r2_content import canonical
        self.public, self.private = Bucket(), FakePrivateBucket()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        bundle = root / 'inputs'
        bundle_fixture(bundle, self.public)
        seed = FakePrivateBucket()
        pack(bundle, root / 'seed.tgz', seed)

        def snapshot(name, ids):
            path = root / name
            allow = {'schemaVersion': 1, 'region': 'global', 'entities': {
                f'member-card-{i}': {'status': 'approved'} for i in ids}}
            if name != 'baseline':
                allow['entities'].update({key: {'status': 'approved'} for key in self.candidate_events})
            ptr = light_compile(seed, self.public, 'global', '1_1', allow, path, operation_id=name)
            return path, ptr, read(path / 'manifest.json')

        path, baseline, manifest = snapshot('baseline', self.baseline_cards)
        self.public.put_new('content/current.json', canonical(baseline))
        save_signatures(self.public, 'global', baseline, item_signatures(path, manifest, {}))
        review.bootstrap(self.public)
        self.assertEqual(review.migrate_allowlist(self.public, 'global')['status'], 'migrated')
        self.assertEqual(set(review.read_allowlist(self.public, 'global')[0]['entities']),
                         {f'member-card-{card}' for card in self.baseline_cards})
        self.revise_bundle(bundle)
        seed = FakePrivateBucket()
        pack(bundle, root / 'updated.tgz', seed)
        def register_candidate(publication):
            path, ptr, manifest = snapshot(publication, [1, 87, 88])
            meta = read(bundle / 'bundle.json')
            meta.update(candidateReleaseId=ptr['manifest'].split('/')[3], publication=publication)
            write(bundle / 'bundle.json', meta)
            pack(bundle, root / (publication + '.tgz'), self.private)
            return review.register(self.public, 'global', publication, path, canonical(ptr), manifest,
                                   private_bucket=self.private)

        self.register_candidate = register_candidate
        self.row = register_candidate('1_1')
        self.assertFalse(review.has_access(self.public, self.row['candidate'], 'global'))

    def decide(self, action, target, **kwargs):
        row, _ = review.read(self.public, 'global')
        return review.decide(self.public, 'global', row['publication'], row['revision'], action, target=target, **kwargs)

    def process(self):
        return review.process(self.public, 'global', source_run='test', private_bucket=self.private)


class AllowlistChartTests(AllowlistFixture):
    def setUp(self):
        from tests.test_light_compile import Bucket, chart_inputs
        from tests.test_r2_state import FakePrivateBucket
        from tools.compile_bundle import pack, read
        from tools.content_publication import write
        from tools.light_compile import light_compile
        self.enterContext(patch.object(review.time, 'sleep'))
        self.purge = self.enterContext(patch('tools.cf_purge.purge_files'))
        self.public, self.private = Bucket(), FakePrivateBucket()
        review.bootstrap(self.public)
        review.migrate_allowlist(self.public, 'global')
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        seed, allow = chart_inputs(root, self.public)
        path = root / 'candidate'
        pointer = light_compile(seed, self.public, 'global', '1_1', allow, path)
        meta = root / 'bundle/bundle.json'
        write(meta, dict(read(meta), candidateReleaseId=pointer['manifest'].split('/')[3]))
        pack(root / 'bundle', root / 'candidate.tgz', self.private)
        review.register(self.public, 'global', '1_1', path, content.canonical(pointer),
                        read(path / 'manifest.json'), private_bucket=self.private)

    def test_retry_checks_shared_chart_and_readback_before_grant(self):
        self.decide('publish', 'item-0')
        with patch.object(review, 'grant', side_effect=OSError('interrupted')), self.assertRaises(OSError):
            self.process()
        pending = review.read(self.public, 'global')[0]['operation']['pointer']
        release = pending['manifest'].split('/')[3]
        objects = self.public.objects
        body = next(key for key in objects if key.startswith('content/charts/'))
        manifest_key = pending['manifest'].lstrip('/')
        with patch.dict(objects):
            manifest = dict(json.loads(objects[manifest_key]), region='jp')
            objects[manifest_key] = content.canonical(manifest)
            row, _ = review.read(self.public, 'global')
            row['operation']['pointer']['sha256'] = sha(objects[manifest_key])
            objects[review.review_key('global')] = content.canonical(row)
            with self.assertRaisesRegex(ValueError, 'manifest does not match'):
                self.process()
            self.assertNotIn(review.access_key(release), objects)
        for key in (body, f'content/verification/{release}/charts.json'):
            with self.subTest(key=key), patch.dict(objects):
                del objects[key]
                with self.assertRaisesRegex(ValueError, 'chart'):
                    self.process()
                self.assertNotIn(review.access_key(release), objects)
                self.assertNotIn('content/current.json', objects)
        self.assertEqual(self.process()['status'], 'published')
        self.assertEqual(json.loads(objects['content/current.json']), pending)

    def start_withdrawal(self):
        self.decide('publish', 'item-0')
        self.process()
        first = self.public.objects['content/current.json']
        self.decide('publish', 'recompile-approved')
        self.process()
        self.decide('withdraw', 'item-0')
        return first

    def assert_rollback_denied(self):
        before = self.public.objects.copy()
        with self.assertRaises(ValueError):
            content.rollback(self.public, 'global', sha(before['content/current.json']), source_run='rollback')
        self.assertEqual(self.public.objects, before)

    def test_rollback_during_interrupted_chart_withdrawal_cannot_strand_review(self):
        first = self.start_withdrawal()
        self.purge.side_effect = OSError('interrupted')
        with self.assertRaises(OSError):
            self.process()
        self.assertIn('pendingWithdrawal', review.read_revocations(self.public, 'global')[0])
        self.assertEqual(self.public.objects['content/previous.json'], first)
        self.assert_rollback_denied()
        self.purge.side_effect = None
        self.assertEqual(self.process()['status'], 'published')
        self.assertNotIn('pendingWithdrawal', review.read_revocations(self.public, 'global')[0])

    def test_reapproval_keeps_earlier_chart_grants_stale_for_rollback(self):
        first = self.start_withdrawal()
        self.process()
        self.decide('publish', 'item-0')
        self.process()
        policy, _ = review.read_revocations(self.public, 'global')
        self.assertEqual(policy['paths'], [])
        objects = self.public.objects
        old_id = json.loads(first)['manifest'].split('/')[3]
        new_id = json.loads(objects['content/current.json'])['manifest'].split('/')[3]
        self.assertNotIn(old_id, policy['releases'])
        # The clean snapshot and the reapproved chart are both valid rollback targets.
        for run in ('clean', 'approved'):
            result = content.rollback(self.public, 'global', sha(objects['content/current.json']), source_run=run)
            self.assertEqual(result['status'], 'rolled_back')
        # Simulate an older previous pointer recovered from a promotion journal.
        self.public.replace('content/previous.json', first, self.public.etags['content/previous.json'])
        self.assert_rollback_denied()
        old = json.loads(objects[review.access_key(old_id)])
        new = json.loads(objects[review.access_key(new_id)])
        for locale in ('en', 'zh-CN'):
            revision = policy['chartRevisions'][f'{locale}/music-charts/music-chart-1.json']
            self.assertLess(old.get('chartRevision', 0), revision)
            self.assertGreaterEqual(new['chartRevision'], revision)

    def test_reapproval_preserves_chart_denies_from_a_policy_without_revisions(self):
        policy, etag = review.read_revocations(self.public, 'global')
        path = 'zh-CN/music-charts/music-chart-1.json'
        review.save_revocations(self.public, policy, etag, paths=[path])
        key = 'content/reviews/global/revoked.json'
        self.assertNotIn('chartRevisions', json.loads(self.public.objects[key]))
        self.decide('publish', 'item-0')
        self.process()
        restored = json.loads(self.public.objects[key])
        self.assertEqual(restored['paths'], [])
        self.assertEqual(restored['chartRevisions'], {path: 1})
        release = json.loads(self.public.objects['content/current.json'])['manifest'].split('/')[3]
        self.assertEqual(json.loads(self.public.objects[review.access_key(release)])['chartRevision'], 1)


class AllowlistPublicationTests(AllowlistFixture):
    def test_recompile_preserves_pending_new_items_and_all_decisions(self):
        from tools.item_publication import remote_items
        self.decide('publish', 'item-0')
        self.process()
        row = review.read(self.public, 'global')[0]
        before = review.read_allowlist(self.public, 'global')
        self.assertEqual((row['status'], row['remaining']), ('pending', 'published'))
        queued = self.decide('publish', 'recompile-approved')
        self.assertEqual(queued['operation']['keys'], [])
        with patch.object(review, 'grant', side_effect=OSError('interrupted')), self.assertRaises(OSError):
            self.process()
        self.assertEqual(review.read_allowlist(self.public, 'global'), before)
        self.assertEqual(self.process()['status'], 'published')
        after = review.read(self.public, 'global')[0]
        self.assertNotEqual(after['public'], row['public'])
        self.assertEqual(after['summary']['items'], row['summary']['items'])
        self.assertEqual(after['status'], 'pending')
        self.assertEqual(set(remote_items(self.public, after['public'], 'global')), {'member-card-1'})
        self.assertEqual(review.read_allowlist(self.public, 'global'), before)

    def test_recompile_rejects_changed_scope_before_grant_and_on_retry(self):
        self.decide('publish', 'item-0')
        self.process()
        before = self.public.get('content/current.json')
        ledger = review.read_allowlist(self.public, 'global')
        row = self.decide('publish', 'recompile-approved')
        # A faulty compiler returns the full candidate, including unapproved cards.
        with patch('tools.light_compile.light_compile', return_value=row['candidate']), patch.object(review, 'grant') as grant:
            for _ in range(2):
                with self.assertRaisesRegex(ValueError, 'published item scope'):
                    self.process()
            grant.assert_not_called()
        self.decide('cancel', None)
        self.process()
        self.assertEqual(self.public.get('content/current.json'), before)
        self.assertEqual(review.read_allowlist(self.public, 'global'), ledger)

    def test_recompile_rejects_visible_updates_holds_schedules_and_withdrawals(self):
        self.decide('publish', 'item-0')
        self.process()
        baseline = review.read(self.public, 'global')[0]
        for changes in (dict(visible=True), dict(update=True), dict(state='held'),
                        dict(state='scheduled', at=300), dict(state='withdrawing')):
            with self.subTest(changes=changes):
                row, etag = review.read(self.public, 'global')
                row['summary']['items']['member-card-87'] = {**baseline['summary']['items']['member-card-87'], **changes}
                review.save(self.public, 'global', row, etag)
                with self.assertRaisesRegex(ValueError, 'recompilation'):
                    self.decide('publish', 'recompile-approved', confirmApprovedUpdates=True)
        row, etag = review.read(self.public, 'global')
        review.save(self.public, 'global', baseline, etag)
        policy, etag = review.read_revocations(self.public, 'global')
        review.save_revocations(self.public, policy, etag, pendingWithdrawal={'id': 'unresolved', 'paths': [], 'blobs': []})
        with self.assertRaisesRegex(ValueError, 'recompilation'):
            self.decide('publish', 'recompile-approved')

    def test_update_hold_and_explicit_selection(self):
        self.decide('hold', 'item-0')
        self.process()
        with self.assertRaisesRegex(ValueError, '暂缓'):
            self.decide('publish', 'item-1', confirmApprovedUpdates=True)
        self.decide('publish', 'batch:item-0,item-1')
        self.assertEqual(self.process()['status'], 'published')
        row, _ = review.read(self.public, 'global')
        self.assertFalse(row['summary']['items']['member-card-1']['update'])
        self.decide('publish', 'item-2')
        self.process()

    def test_confirm_updates_retry_withdraw_and_reapprove(self):
        from tools.item_publication import load_signatures
        from tools.r2_shared_media import load_first_seen
        for action in ('publish', 'schedule'):
            with self.assertRaisesRegex(ValueError, '更新'):
                self.decide(action, 'item-1', publish_at=200, now=100)
        self.decide('publish', 'item-1', confirmApprovedUpdates=True)
        seen = load_first_seen(self.public, 'global')
        old_current = self.public.get('content/current.json')
        interrupted = []
        def fail_after_compile(bucket, region, row, etag):
            interrupted.append(row['operation']['pointer'])
            raise OSError('lost saved compilation')
        with patch.object(review, 'save', side_effect=fail_after_compile):
            with self.assertRaises(OSError):
                self.process()
        with patch.object(review, 'grant', side_effect=OSError('interrupted')):
            with self.assertRaises(OSError):
                self.process()
        row, _ = review.read(self.public, 'global')
        first = row['operation']['pointer']
        self.assertEqual(interrupted, [first])
        self.assertFalse(review.has_access(self.public, first, 'global'))
        self.assertEqual(load_first_seen(self.public, 'global'), seen)
        with patch('tools.r2_shared_media.record_first_published', side_effect=OSError('ledger unavailable')):
            with self.assertRaises(OSError):
                self.process()
        self.assertTrue(review.has_access(self.public, first, 'global'))
        self.assertEqual(self.public.get('content/current.json'), old_current)
        self.process()
        self.assertTrue(review.has_access(self.public, first, 'global'))
        allow, _ = review.read_allowlist(self.public, 'global')
        self.assertEqual(allow['entities']['member-card-1']['signature'],
                         load_signatures(self.public, 'global', row['candidate'])['member-card-1'])
        self.assertTrue(load_first_seen(self.public, 'global'))
        self.assertEqual(review.migrate_allowlist(self.public, 'global')['status'], 'unchanged')
        self.assertEqual(allow, review.read_allowlist(self.public, 'global')[0])
        self.decide('withdraw', 'item-1')
        self.process()
        self.assertFalse(review.has_access(self.public, first, 'global'))
        self.decide('publish', 'item-1')
        self.process()
        current = json.loads(self.public.get('content/current.json')[0])
        self.assertNotEqual(current['manifest'], first['manifest'])
        self.assertTrue(review.has_access(self.public, current, 'global'))

    def test_due_publication_keeps_updated_card_until_deadline(self):
        self.decide('schedule', 'item-1', publish_at=200, now=100, confirmApprovedUpdates=True)
        with patch.object(review.time, 'time', return_value=100):
            self.process()
            self.assertEqual(self.process()['status'], 'scheduled')
            allow, _ = review.read_allowlist(self.public, 'global')
            self.assertEqual(allow['entities']['member-card-1']['status'], 'approved')
            self.assertEqual(allow['entities']['member-card-87']['status'], 'scheduled')
        with patch.object(review.time, 'time', return_value=200):
            self.assertEqual(self.process()['status'], 'published')
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities']['member-card-87']['status'], 'approved')

    def test_actions_rechecks_future_targets_using_the_reviewed_zone(self):
        row, etag = review.read(self.public, 'global')
        row['summary']['items']['member-card-87']['opening'] = {
            'startAt': '2030/01/01 09:00:00', 'timeZone': 'Asia/Tokyo'}
        review.save(self.public, 'global', row, etag)
        with self.assertRaisesRegex(ValueError, '未来'):
            self.decide('publish', 'item-1', now=1893455999, confirmApprovedUpdates=True)
        with self.assertRaisesRegex(ValueError, 'boolean'):
            self.decide('publish', 'item-1', confirmApprovedUpdates=True, confirmEarlyPublish='true')
        self.decide('publish', 'item-1', now=1893455999, confirmApprovedUpdates=True, confirmEarlyPublish=True)
        self.assertEqual(self.process()['status'], 'published')

    def test_missing_bundle_keeps_registered_queue_and_allowlist_byte_for_byte(self):
        from tools.compile_bundle import bundle_key
        from tools.r2_content import canonical
        from tests.test_r2_state import FakePrivateBucket
        raw = canonical(self.row['candidate'])
        for receipt_only in (False, True):
            private = FakePrivateBucket()
            if receipt_only:
                private.put_small_new(bundle_key('global', '2_1') + '.json',
                                      canonical({'sha256':'0' * 64, 'bytes':1}))
            before = dict(self.public.objects), dict(self.public.etags)
            with self.assertRaisesRegex(review.MissingCompileBundleRunFullProduction, '完整生产'):
                review.register(self.public, 'global', '2_1', None, raw, {}, private_bucket=private)
            self.assertEqual((self.public.objects, self.public.etags), before)

    def test_cancel_before_authorization_restores_approved_state(self):
        before = review.read_allowlist(self.public, 'global')[0]['entities']
        self.decide('publish', 'batch:item-0,item-1')
        with patch.object(review, 'grant', side_effect=OSError('offline')):
            with self.assertRaises(OSError):
                self.process()
        self.decide('cancel', None)
        self.process()
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities'], before)
        self.assertNotIn('operation', review.read(self.public, 'global')[0])

    def test_shadow_with_only_new_items_waits_for_explicit_release(self):
        from backend.admin.publications import publish_due
        self.decide('publish', 'item-0')
        self.process()
        self.decide('withdraw', 'item-0')
        self.process()
        before, _ = review.read(self.public, 'global')
        active = self.public.get('content/current.json')
        fresh = self.register_candidate('2_1')
        self.assertFalse(any(item.get('update') for item in fresh['summary']['items'].values()))
        self.assertEqual(fresh['status'], 'pending')
        self.assertIsNone(fresh['publishAt'])
        self.assertEqual(fresh['remaining'], 'pending')
        send = Mock()
        reviews = {'status': 'ready', 'regions': {'global': fresh}}
        state = {'profiles': [{'productionOwner': 'github-actions-r2', 'health': {'publicationReviews': reviews}}]}
        publish_due({'nodes': [{'id': 'test', 'publishUsers': ['owner']}], 'publicationReview': {}},
                    lambda *_: state, {}, send=send, now=fresh['updatedAt'] + 120)
        send.assert_not_called()
        self.assertEqual(self.process()['status'], 'pending')
        self.assertEqual(self.public.get('content/current.json'), active)
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities']['member-card-1']['status'], 'revoked')
        self.decide('publish', 'remaining')
        self.assertEqual(self.process()['status'], 'published')
        final, _ = review.read(self.public, 'global')
        self.assertNotEqual(final['public'], before['public'])
        self.assertEqual(final['remaining'], 'published')
        self.assertEqual(final['summary']['items']['member-card-87']['state'], 'pending')
        with self.assertRaises(ValueError):
            self.decide('publish', 'remaining')

    def test_remaining_requires_confirmation_and_respects_held_updates(self):
        with self.assertRaisesRegex(ValueError, '明确确认'):
            self.decide('publish', 'remaining')
        self.decide('hold', 'item-0')
        self.process()
        with self.assertRaisesRegex(ValueError, '暂缓'):
            self.decide('publish', 'remaining', confirmApprovedUpdates=True)
        self.decide('schedule', 'item-0', now=100, publish_at=200)
        self.process()
        self.decide('publish', 'remaining', confirmApprovedUpdates=True)
        self.process()
        row, _ = review.read(self.public, 'global')
        self.assertEqual(row['remaining'], 'published')
        self.assertIsNone(row['publishAt'])


class AllowlistCommonProjectionTests(AllowlistFixture):
    baseline_cards = (1, 87, 88)

    def revise_bundle(self, bundle):
        from tools.content_publication import write
        write(bundle / 'supplemental-data/zh-CN/immersive-scenes.json', {'scenes': []})

    def test_recompile_only_rebuilds_an_already_published_batch(self):
        with self.assertRaisesRegex(ValueError, 'fully published'):
            self.decide('publish', 'recompile-approved')
        self.decide('publish', 'remaining')
        self.process()
        before = review.read_allowlist(self.public, 'global')[0]['entities']
        current = self.public.get('content/current.json')
        with self.assertRaisesRegex(ValueError, 'fully published'):
            self.decide('withdraw', 'recompile-approved')
        queued = self.decide('publish', 'recompile-approved')
        self.assertEqual(queued['operation']['keys'], [])
        self.assertEqual(self.process()['status'], 'published')
        self.assertNotEqual(self.public.get('content/current.json'), current)
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities'], before)

    def test_common_only_candidate_requires_explicit_publish_with_empty_selection(self):
        self.assertIn('supplemental/immersive-scenes.json', self.row['summary']['changedProjections'])
        self.assertTrue(all(item['state'] == 'published' for item in self.row['summary']['items'].values()))
        current = self.public.get('content/current.json')
        self.assertEqual(self.process()['status'], 'pending')
        self.assertEqual(self.public.get('content/current.json'), current)
        queued = self.decide('publish', 'remaining')
        self.assertEqual(queued['operation']['keys'], [])
        self.assertTrue(queued['summary']['processing'])
        self.assertIsNone(queued['publishAt'])
        self.process()
        row, _ = review.read(self.public, 'global')
        self.assertEqual((row['status'], row['remaining']), ('published', 'published'))
        self.assertNotEqual(self.public.get('content/current.json'), current)
        manifest = json.loads(self.public.get(row['public']['manifest'].lstrip('/'))[0])
        record = manifest['locales']['zh-CN']['files']['supplemental/immersive-scenes.json']
        self.assertEqual(json.loads(self.public.get(manifest['root'].strip('/') + '/' + record['path'])[0]), {'scenes': []})


class AllowlistWithdrawalTests(AllowlistFixture):
    baseline_cards = (1, 87)

    def test_can_withdraw_the_held_update_itself(self):
        self.decide('hold', 'item-0')
        self.process()
        self.decide('withdraw', 'item-0')
        self.process()
        entries = review.read_allowlist(self.public, 'global')[0]['entities']
        self.assertEqual(entries['member-card-1']['status'], 'revoked')
        self.assertEqual(entries['member-card-87']['status'], 'approved')

    def test_media_referenced_under_another_public_path_is_not_revoked_or_purged(self):
        old = self.row['public']
        direct, resolver = review.snapshot_inventory(self.public, 'global', old)
        media = resolver.all_records()
        sha = content.digest(bytes([87]))
        aliases = [name for name, record in media.items() if record['sha256'] == sha]
        self.assertTrue(aliases)
        clean = {name: record for name, record in media.items() if record['sha256'] != sha}
        clean['public/media/other-owner.png'] = media[aliases[0]]
        with patch('tools.cf_purge.purge_files') as purge:
            review.revoke_withdrawn_files(self.public, 'global', old, direct, clean, 'withdraw')
        policy, _ = review.read_revocations(self.public, 'global')
        self.assertNotIn(sha, policy['blobs'])
        purge.assert_not_called()

    def test_revocation_precedes_purge_allowlist_and_upload_and_reapproval_retries_after_grant(self):
        from tools.r2_content import digest
        card_hash = digest(bytes([87]))
        detail = 'en/database-shards/member-cards/member-card-87.json'
        original = self.public.get('content/current.json')
        old = json.loads(original[0])
        old_id = old['manifest'].split('/')[3]
        root = old['manifest'].removesuffix('manifest.json')
        _, resolver = review.snapshot_inventory(self.public, 'global', old)
        media_urls = {root + path for path, record in resolver.all_records().items() if record['sha256'] == card_hash}
        self.assertTrue(media_urls)
        already_blocked = detail.replace('en/', 'zh-CN/')
        policy, etag = review.read_revocations(self.public, 'global')
        review.save_revocations(self.public, policy, etag, paths=[already_blocked])
        self.decide('withdraw', 'item-1', confirmApprovedUpdates=True)
        purge_calls = []
        def failed_purge(paths):
            purge_calls.append(paths)
            policy, _ = review.read_revocations(self.public, 'global')
            self.assertNotIn(old_id, policy['releases'])
            self.assertTrue(review.has_access(self.public, json.loads(original[0]), 'global'))
            self.assertIn(card_hash, policy['blobs'])
            self.assertNotIn(digest(bytes([1])), policy['blobs'])
            self.assertIn(detail, policy['paths'])
            self.assertIn(root + detail, paths)
            self.assertNotIn(root + already_blocked, paths)
            self.assertTrue(media_urls.issubset(paths))
            self.assertNotIn(f'/content/releases/{old_id}/en/catalog.json', paths)
            self.assertNotIn(f'/content/releases/{old_id}/manifest.json', paths)
            self.assertNotIn(f'/content/releases/{old_id}/public/media/bgm/home.m4a', paths)
            self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities']['member-card-87']['status'], 'approved')
            raise OSError('purge interrupted')
        with patch('tools.cf_purge.purge_files', side_effect=failed_purge), self.assertRaises(OSError):
            self.process()
        with self.assertRaisesRegex(ValueError, 'withdrawal already effective'):
            self.decide('cancel', None)
        with patch('tools.cf_purge.purge_files', side_effect=purge_calls.append), patch(
                'tools.light_compile.upload_auxiliary', side_effect=OSError('upload interrupted')), self.assertRaises(OSError):
            self.process()
        self.assertEqual(purge_calls[0], purge_calls[1])
        self.assertEqual(self.public.get('content/current.json'), original)
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities']['member-card-87']['status'], 'revoked')
        with self.assertRaisesRegex(ValueError, 'withdrawal already effective'):
            self.decide('cancel', None)
        self.process()
        sealed = review.read_revocations(self.public, 'global')
        self.assertIn(old_id, sealed[0]['releases'])
        clean = self.public.get('content/current.json')
        self.decide('publish', 'item-1')
        with patch.object(review, 'grant', side_effect=OSError('access unavailable')), self.assertRaises(OSError):
            self.process()
        self.assertEqual(review.read_revocations(self.public, 'global'), sealed)
        with patch('tools.light_compile.light_compile', side_effect=AssertionError('recompiled')), patch(
                'tools.r2_shared_media.record_first_published', side_effect=OSError('interrupted before current CAS')), self.assertRaises(OSError):
            self.process()
        restored, _ = review.read_revocations(self.public, 'global')
        self.assertEqual(restored['releases'], sealed[0]['releases'])
        self.assertNotIn(card_hash, restored['blobs'])
        self.assertNotIn(detail, restored['paths'])
        self.assertEqual(self.public.get('content/current.json'), clean)
        self.process()
        self.assertNotEqual(self.public.get('content/current.json'), clean)

    def test_current_is_accessible_at_every_write_and_post_cas_retry_finishes_purge(self):
        region = 'global'
        self.decide('publish', 'item-0')
        self.process()
        old = json.loads(self.public.get('content/current.json')[0])
        old_id = old['manifest'].split('/')[3]
        old_root = old['manifest'].removeprefix('/').removesuffix('manifest.json')
        expected_purge = {'/' + name for name in self.public.list_identities(old_root)}
        self.assertIn(old['manifest'], expected_purge)
        self.assertIn('/' + old_root + 'en/catalog.json', expected_purge)
        self.decide('withdraw', 'item-1')
        checkpoints = []

        def assert_accessible():
            pointer = json.loads(self.public.get('content/current.json')[0])
            identifier = pointer['manifest'].split('/')[3]
            self.assertNotIn(identifier, review.read_revocations(self.public, region)[0]['releases'])
            access = json.loads(self.public.get(review.access_key(identifier))[0])
            self.assertEqual(access, {'schemaVersion': 1, 'region': region, 'releaseId': identifier,
                                      'manifestSha256': pointer['sha256']})
            self.assertEqual(content.digest(self.public.get(pointer['manifest'].lstrip('/'))[0]), pointer['sha256'])
            return identifier

        def observe(write):
            def wrapped(key, *args, **kwargs):
                before = assert_accessible()
                result = write(key, *args, **kwargs)
                after = assert_accessible()
                if key == 'content/current.json':
                    self.assertEqual(before, old_id)
                    self.assertNotEqual(after, old_id)
                checkpoints.append((key, after))
                return result
            return wrapped

        promote = content._promote_verified_pointer
        def stop_after_cas(*args, **kwargs):
            self.assertEqual(promote(*args, **kwargs)['status'], 'published')
            raise OSError('stopped after CAS')

        with patch.object(self.public, 'put_new', side_effect=observe(self.public.put_new)), patch.object(
                self.public, 'replace', side_effect=observe(self.public.replace)), patch.object(
                content, '_promote_verified_pointer', side_effect=stop_after_cas), patch('tools.cf_purge.purge_files'), self.assertRaisesRegex(OSError, 'after CAS'):
            self.process()
        new_id = assert_accessible()
        self.assertNotIn(old_id, review.read_revocations(self.public, region)[0]['releases'])
        self.assertIn(('content/reviews/global/revoked.json', old_id), checkpoints)
        self.assertIn((f'content/releases/{new_id}/manifest.json', old_id), checkpoints)
        self.assertIn((review.access_key(new_id), old_id), checkpoints)
        self.assertIn(('content/current.json', new_id), checkpoints)

        with patch('tools.light_compile.light_compile', side_effect=AssertionError('recompiled')), patch.object(
                content, '_promote_verified_pointer', side_effect=AssertionError('repeated CAS')), patch(
                'tools.cf_purge.purge_files', side_effect=[OSError('purge interrupted'), None]) as purge:
            with self.assertRaisesRegex(OSError, 'purge interrupted'):
                self.process()
            self.assertIn(old_id, review.read_revocations(self.public, region)[0]['releases'])
            self.assertEqual(assert_accessible(), new_id)
            self.assertEqual(self.process()['status'], 'published')
        self.assertEqual([set(call.args[0]) for call in purge.call_args_list], [expected_purge, expected_purge])
        self.assertEqual(assert_accessible(), new_id)
        self.assertFalse(review.authorize(self.public, old, region, write=True))

    def test_withdraw_confirms_and_clears_only_the_synchronized_update(self):
        from tools.item_publication import load_signatures
        self.decide('hold', 'item-0')
        self.process()
        with self.assertRaisesRegex(ValueError, '暂缓'):
            self.decide('withdraw', 'item-1', confirmApprovedUpdates=True)
        self.decide('schedule', 'item-0', now=100, publish_at=200)
        self.process()
        with self.assertRaisesRegex(ValueError, '明确确认'):
            self.decide('withdraw', 'item-1')
        self.decide('withdraw', 'item-1', confirmApprovedUpdates=True)
        self.process()
        row, _ = review.read(self.public, 'global')
        items = row['summary']['items']
        entries = review.read_allowlist(self.public, 'global')[0]['entities']
        entry = entries['member-card-1']
        self.assertEqual(entry['status'], 'approved')
        self.assertEqual(entry['signature'], load_signatures(self.public, 'global', row['candidate'])['member-card-1'])
        self.assertFalse({'decision', 'publishAt', 'scheduledSignature'} & entry.keys())
        item = items['member-card-1']
        self.assertEqual((item['state'], item['visible'], item['update']), ('published', True, False))
        self.assertNotIn('at', item)
        self.assertEqual(entries['member-card-87']['status'], 'revoked')
        self.assertFalse(items['member-card-87']['visible'])
        self.assertEqual(row['remaining'], 'published')
        self.assertIsNone(row['publishAt'])


class MetadataWithdrawalTests(AllowlistFixture):
    candidate_events = ('event-200',)

    def revise_bundle(self, bundle):
        from tools.content_publication import write
        from tools.game_modes import REQUIRED_TABLES
        for name in (*REQUIRED_TABLES, 'MasterLiveFreeReward'):
            path = bundle / 'master' / (name + '.json')
            if not path.exists():
                write(path, {'_allData': []})
        write(bundle / 'master/MasterText.json', {'_allData': [{'_id': 'Mission_Description_ArenaPlay'}]})

    def test_event_without_exclusive_files_purges_only_after_the_switch(self):
        self.decide('publish', 'item-0', confirmApprovedUpdates=True)
        self.process()
        old = json.loads(self.public.get('content/current.json')[0])
        row, _ = review.read(self.public, 'global')
        self.assertTrue(row['summary']['items']['event-200']['visible'])
        self.decide('withdraw', 'item-0')
        with patch('tools.cf_purge.purge_files') as purge, patch(
                'tools.light_compile.upload_auxiliary', side_effect=OSError('upload interrupted')), self.assertRaises(OSError):
            self.process()
        purge.assert_not_called()
        policy, _ = review.read_revocations(self.public, 'global')
        self.assertEqual([policy[k] for k in ('blobs', 'paths', 'releases')], [[], [], []])
        with self.assertRaisesRegex(ValueError, 'withdrawal already effective'):
            self.decide('cancel', None)
        with patch('tools.cf_purge.purge_files') as purge:
            self.process()
        purge.assert_called_once()
        self.assertIn(old['manifest'], purge.call_args.args[0])
        self.assertNotEqual(old, json.loads(self.public.get('content/current.json')[0]))
        self.assertIn(old['manifest'].split('/')[3], review.read_revocations(self.public, 'global')[0]['releases'])


class AllowlistCoverRevocationTests(AllowlistFixture):
    def revise_bundle(self, bundle):
        from tools.compile_bundle import read
        from tools.content_publication import write
        # Both songs use one jacket. This bundle includes the gallery but no playable charts.
        metadata = bundle / 'bundle.json'
        write(metadata, {**read(metadata), 'hasScores': False})
        songs = bundle / 'master/MasterLiveMusic.json'
        rows = read(songs)['_allData']
        write(songs, {'_allData': [*rows, {**rows[0], '_id': 100}]})
        degrees = bundle / 'master/MasterDegree.json'
        write(degrees, {'_allData': [{**r, '_nameTextId': 'sticker'} for r in read(degrees)['_allData']]})

    def test_allow_cover_restores_only_referenced_bytes_and_keeps_old_release_blocked(self):
        from tools.r2_content import digest
        ledger, etag = review.read_allowlist(self.public, 'global')
        ledger['entities'].update({'music-99': {'status': 'revoked'}, 'music-100': {'status': 'approved'}})
        review.save_allowlist(self.public, ledger, etag)
        row, etag = review.read(self.public, 'global')
        row['summary']['items']['music-99'] = {'kind': 'musicTracks', 'visible': False, 'state': 'held'}
        review.save(self.public, 'global', row, etag)
        self.decide('publish', 'item-1')
        self.process()
        old = json.loads(self.public.get('content/current.json')[0])
        _, resolver = review.snapshot_inventory(self.public, 'global', old)
        media = resolver.all_records()
        sticker = 'public/gallery/sticker.png'
        self.assertEqual(media[sticker]['sha256'], digest(b'held sticker'))
        self.decide('withdraw-cover', 'music-99')
        self.process()
        policy, _ = review.read_revocations(self.public, 'global')
        self.assertIn(media[sticker]['sha256'], policy['blobs'])
        self.decide('allow-cover', 'music-99')
        self.process()
        active = json.loads(self.public.get('content/current.json')[0])
        self.assertIn(sticker, review.snapshot_inventory(self.public, 'global', active)[1].all_records())
        restored, _ = review.read_revocations(self.public, 'global')
        self.assertNotIn(media[sticker]['sha256'], restored['blobs'])
        self.assertIn(old['manifest'].split('/')[3], restored['releases'])
        self.assertEqual(review.read_allowlist(self.public, 'global')[0]['entities']['music-99']['status'], 'revoked')


class ReviewRelationTests(unittest.TestCase):
    def test_private_confirmation_includes_cover_stickers_and_mission_stages(self):
        from tests.test_master_filter import tables
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tables(root, {
                'LiveMusic': [{'_id': 8, '_jacketAssetName': 'cover'}],
                'Degree': [{'_id': 17, '_imagePath': 'Image/Jacket/cover'}],
                'MissionReward': [{'_id': 1, '_resourceType': 17, '_resourceId': 17}],
                'LimitedMissionGroup': [{'_id': 2, '_completeRewardIds': [1]}],
                'LimitedMission': [{'_id': 3, '_limitedMissionGroupId': 2}],
                'SeasonPassMission': [{'_id': 4, '_seasonPassId': 9, '_missionRewardIds': [1]}],
            })
            items = {'music-8': {}, 'event-5': {}}
            review.add_review_relations(items, root, [{'id': 5, 'related': {'passes': [{'id': 9}]},
                'ranking': {'rewards': [{'resourceType': 9, 'resourceId': 11}]}}])
            self.assertEqual(set(items['music-8']['dependencies']), {
                '贴纸 Degree-17', '任务 LimitedMission-3', '任务 SeasonPassMission-4'})
            self.assertEqual(set(items['event-5']['dependencies']), {
                '贴纸 Degree-17', '贴纸 Stamp-11', '任务 SeasonPassMission-4'})
