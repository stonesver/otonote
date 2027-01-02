import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from tools import update_health as health
from deploy.admin.export_ranking_health import export as export_ranking
from tools import r2_run_record as records
from tools.client_compatibility import DETAIL_CODES, REASONS, diagnostic_fields
from backend.admin.node import profile_state
from backend.admin.update_health import CLIENT_DETAILS, CLIENT_REASONS, read_health
from tests.test_r2_content import MemoryBucket

class HealthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.now = int(dt.datetime(2026, 10, 19, 7, 0, 1, tzinfo=dt.timezone.utc).timestamp())
        self.observed = {'conditions': [], 'runs': {}, 'versions': {}, 'diskFreeBytes': 5000, 'diskRequiredBytes': 4000}

    def test_private_review_survives_sampling_and_expires_with_health(self):
        from tools import publication_review as review
        bucket = MemoryBucket()
        bucket.put_new(review.POLICY_KEY, json.dumps(review.POLICY).encode())
        row = {'schemaVersion': 1, 'region': 'global', 'publication': '123_1', 'releaseId': 'a'*24,
               'manifestSha256': 'b'*64, 'contentReleaseId': 'fixture', 'revision': 1, 'status': 'pending',
               'publishAt': None, 'serverScopes': review.SCOPES['global'], 'updatedAt': self.now,
               'summary': {'changedProjectionCount': 1, 'changedProjections': ['projection/catalog.json'], 'entities': []}}
        bucket.put_new(review.review_key('global'), json.dumps(row).encode())
        observed = health.sample(bucket, self.root/'absent', self.root/'absent', self.root, 1, self.now)
        report, _ = health.advance(observed, {}, self.now)
        health.write_atomic(self.root/'update-health.json', report)
        with patch('backend.admin.update_health.time.time', return_value=self.now):
            self.assertEqual(read_health(self.root)['publicationReviews']['regions']['global']['summary'], row['summary'])
        with patch('backend.admin.update_health.time.time', return_value=self.now+361):
            self.assertEqual(read_health(self.root), {'status': 'unavailable'})

    def test_delivery_combines_attempt_remote_pointer_and_served_version(self):
        pointer = {'schemaVersion': 1, 'manifest': '/content/releases/'+'a'*24+'/manifest.json', 'sha256': 'b'*64}
        local = {'releaseId': 'a'*24, 'manifestSha256': 'b'*64}
        for status, steps, served, expected in (
                ('success', {'promote': {'outcome': 'success'}}, local, 'delivered'),
                ('success', {'light_gate': {'outcome': 'success'}}, local, 'unchanged'),
                ('success', {'promote': {'outcome': 'success'}}, {**local, 'releaseId': 'c'*24}, 'awaiting_delivery'),
                ('success', {'produce': {'outcome': 'success'}}, local, 'produced'),
                ('failure', {'promote': {'outcome': 'failure'}}, local, 'failed'),
                ('running', {}, local, 'running')):
            with self.subTest(expected=expected):
                bucket = MemoryBucket()
                records.publish(bucket, 'global', 1, 1, 'a'*40, status, steps,
                    now=dt.datetime.fromtimestamp(self.now, dt.timezone.utc), event='schedule')
                bucket.put_new('content/current.json', json.dumps(pointer).encode())
                delivery = self.root/'delivery.json'
                delivery.write_text(json.dumps({'status':'passed','delivery':{'status':'ready','regions':{'global':served}}}))
                os.utime(delivery, (self.now, self.now))
                result = health.sample(bucket, delivery, self.root/'absent', self.root, 1, self.now)
                self.assertEqual(result['delivery']['global']['status'], expected)
                report, _ = health.advance(result, {}, self.now)
                health.write_atomic(self.root/'update-health.json', report)
                with patch('backend.admin.update_health.time.time', return_value=self.now):
                    self.assertEqual(read_health(self.root)['delivery']['global']['status'], expected)
                if expected == 'delivered':
                    stale_time = self.now + 86400
                    os.utime(delivery, (stale_time, stale_time))
                    stale = health.sample(bucket, delivery, self.root/'absent', self.root, 1, stale_time)
                    stale_report, _ = health.advance(stale, {}, stale_time)
                    health.write_atomic(self.root/'update-health.json', stale_report)
                    with patch('backend.admin.update_health.time.time', return_value=stale_time):
                        row = read_health(self.root)['delivery']['global']
                        self.assertEqual(row['status'], 'unavailable')
                        self.assertTrue(row['currentDelivered'])
                delivery.unlink()
                unavailable = health.sample(bucket, delivery, self.root/'absent', self.root, 1, self.now)
                self.assertNotIn(unavailable['delivery']['global']['status'], ('delivered', 'unchanged'))

    def test_duration_dedup_recovery(self):
        self.observed['conditions'] = [{'id': 'jp:run_failed', 'region': 'jp', 'code': 'run_failed', 'grace': 900}]
        first, log = health.advance(self.observed, {}, self.now)
        self.assertEqual(first['status'], 'waiting');self.assertEqual(log, [])
        firing, log = health.advance(self.observed, first, self.now + 901)
        self.assertEqual(firing['status'], 'attention');self.assertEqual(log[0]['transition'], 'opened')
        repeated, log = health.advance(self.observed, firing, self.now + 1200)
        self.assertEqual(log, [])
        self.observed['conditions'] = []
        recovered, log = health.advance(self.observed, repeated, self.now + 1300)
        self.assertEqual(recovered['status'], 'healthy');self.assertEqual(log[0]['transition'], 'recovered')
        self.assertEqual(len(recovered['history']), 2)

    def test_external_trigger_health_distinguishes_acceptance_from_running(self):
        now = self.now - 1800  # 06:30, beyond external 10-minute grace.
        planned = '2026-10-19T06:00:00Z'
        bucket = MemoryBucket()
        old = dt.datetime.fromtimestamp(now-7200,dt.timezone.utc)
        records.publish(bucket,'global',1,1,'a'*40,'success',{},now=old,event='schedule')
        trigger = self.root/'global.json'
        def sample(status):
            health.write_atomic(trigger,{'region':'global','status':status,'checkedAt':now,
                'scheduledFor':planned,'runId':2})
            os.utime(trigger,(now,now))
            return health.sample(bucket,self.root/'absent',self.root/'absent',self.root,1,now,trigger_dir=self.root)
        accepted = sample('accepted')
        self.assertIn('global:schedule_stale',{r['id'] for r in accepted['conditions']})
        self.assertIn('global:trigger_failed',{r['id'] for r in sample('failed')['conditions']})
        self.assertIn('global:trigger_unconfirmed',{r['id'] for r in sample('unknown')['conditions']})
        records.publish(bucket,'global',2,1,'a'*40,'success',{},
            now=dt.datetime.fromtimestamp(now,dt.timezone.utc),scheduled_for=planned)
        completed = sample('accepted')
        self.assertNotIn('global:schedule_stale',{r['id'] for r in completed['conditions']})
        self.assertEqual(completed['runs']['global']['origin'],'external')
        report,_ = health.advance(completed,{},now)
        health.write_atomic(self.root/'update-health.json',report)
        with patch('backend.admin.update_health.time.time',return_value=now):
            self.assertEqual(read_health(self.root)['runs']['global']['origin'],'external')

    def test_private_view_rejects_stale_future_and_invalid_data_and_strips_secrets(self):
        report, _ = health.advance(self.observed, {}, self.now)
        report['secret'] = 'never-display'
        path = self.root / 'update-health.json'
        health.write_atomic(path, report)
        with patch('backend.admin.update_health.time.time', return_value=self.now):
            self.assertEqual(read_health(self.root)['status'], 'healthy')
            self.assertNotIn('never-display', json.dumps(read_health(self.root)))
        for clock in (self.now + 361, self.now - 61):
            with patch('backend.admin.update_health.time.time', return_value=clock):
                self.assertEqual(read_health(self.root), {'status': 'unavailable'})
        report['alerts'] = [{'code': 'private-value', 'region': 'jp'}]
        health.write_atomic(path, report)
        with patch('backend.admin.update_health.time.time', return_value=self.now):
            self.assertEqual(read_health(self.root), {'status': 'unavailable'})

    def test_running_grace_and_release_lag_are_separate(self):
        bucket = MemoryBucket()
        stamp = dt.datetime.fromtimestamp(self.now - 4000, dt.timezone.utc)
        for region in ('global', 'jp'):
            records.publish(bucket, region, 1, 1, 'a' * 40, 'running' if region == 'jp' else 'success', {}, now=stamp)
            pointer = {'schemaVersion': 1, 'manifest': '/content/releases/' + 'a' * 24 + '/manifest.json', 'sha256': 'b' * 64}
            bucket.put_new('content/current.json' if region == 'global' else 'content/jp/current.json', json.dumps(pointer).encode())
        ranking = self.root / 'ranking.json'
        ranking.write_text(json.dumps({'status': 'complete', 'observedAt': dt.datetime.fromtimestamp(self.now, dt.timezone.utc).isoformat()}))
        with patch('tools.update_health.read_json', side_effect=lambda path, *_: json.loads(Path(path).read_text())):
            result = health.sample(bucket, self.root / 'missing', ranking, self.root, 1, self.now)
        codes = {c['id'] for c in result['conditions']}
        self.assertIn('global:poll_stale', codes)
        self.assertNotIn('jp:poll_stale', codes)
        self.assertNotIn('jp:run_stuck', codes)
        self.assertIn('all:delivery_unknown', codes)
        self.assertIn('jp:delivery_lag', codes)
        self.assertNotIn('all:ranking_stale', codes)

    def test_retry_start_does_not_claim_recovery_before_success(self):
        bucket = MemoryBucket()
        stamp = dt.datetime.fromtimestamp(self.now, dt.timezone.utc)
        records.publish(bucket, 'jp', 1, 1, 'a' * 40, 'failure', {'restore': {'outcome': 'failure'}}, now=stamp)
        records.publish(bucket, 'jp', 2, 1, 'a' * 40, 'running', {}, now=stamp)
        result = health.sample(bucket, self.root / 'absent', self.root / 'absent', self.root, 1, self.now)
        self.assertIn('jp:run_failed', {c['id'] for c in result['conditions']})
        self.assertEqual(result['runs']['jp']['failedStage'], 'restore')

    def test_ranking_export_is_whitelisted_and_replaces_broken_success(self):
        source = self.root / 'capture.json';target = self.root / 'export.json'
        source.write_text(json.dumps({'status': 'complete', 'paused': False, 'observedAt': '2026-10-13T07:25:00Z', 'account': 'private'}))
        export_ranking(source, target)
        self.assertEqual(set(json.loads(target.read_text())), {'status', 'paused', 'observedAt'})
        source.write_text('')
        export_ranking(source, target)
        self.assertEqual(json.loads(target.read_text()), {'status': 'unavailable'})

    def test_legacy_no_event_wait_ages_from_the_capture_file_not_the_export(self):
        source, target = self.root/'capture.json', self.root/'ranking.json'
        idle = {'status': 'waiting', 'paused': False, 'reason': 'no_active_event'}
        source.write_text(json.dumps(idle))
        os.utime(source, (self.now, self.now))
        for age in (0, 901):
            now = self.now + age
            export_ranking(source, target)
            os.utime(target, (now, now))
            observed = health.sample(MemoryBucket(), self.root/'absent', target, self.root, 1, now)
            self.assertEqual('all:ranking_stale' in {c['id'] for c in observed['conditions']}, age > 900)
            if not age:
                self.assertEqual(observed['ranking'], {'status': 'waiting', 'observedAt': self.now})
        stamp = '2026-10-13T07:25:00Z'
        source.write_text(json.dumps({**idle, 'observedAt': stamp}))
        export_ranking(source, target)
        self.assertEqual(json.loads(target.read_text())['observedAt'], stamp)
        for invalid in ({'status': 'complete'}, {'status': 'failed'}, {'reason': 'unknown'}, {'paused': True},
                        {'observedAt': None}):
            source.write_text(json.dumps({**idle, **invalid}))
            export_ranking(source, target)
            self.assertEqual(json.loads(target.read_text()), {'status': 'unavailable'})

    def test_public_site_receipt_is_opt_in_and_separate_from_origin_and_alerts(self):
        def sample(origin=None):
            return health.sample(MemoryBucket(), self.root/'absent', self.root/'absent', self.root,
                                 4000, self.now, site_origin=origin)

        with patch.object(health, 'HTTPSConnection') as connect:
            previous = sample()
            self.assertNotIn('siteDelivery', health.advance(previous, {}, self.now)[0])
            for invalid in ('http://site.test', 'https://user@site.test', 'https://site.test/path',
                            'https://site.test?query', 'https://site.test#fragment', 'https://site.test:bad'):
                self.assertEqual(sample(invalid)['siteDelivery'], {})
            connect.assert_not_called()

            other = {'schemaVersion': 1, 'manifest': '/content/releases/' + 'b'*24 + '/manifest.json',
                     'sha256': 'd'*64}
            pointer = {'schemaVersion': 1, 'manifest': '/content/releases/' + 'a'*24 + '/manifest.json',
                       'sha256': 'c'*64, 'libraryPointers': {'jp': other}}
            vector = json.dumps(pointer['libraryPointers'], separators=(',', ':'))
            pair = 'e'*24 + '-' + health.digest(('a'*24 + vector).encode())[:24]
            response = io.BytesIO(json.dumps({'schemaVersion': 1, 'region': 'global', 'codeId': 'e'*24,
                                              'pair': pair, 'pointer': pointer, 'extra': 'private'}).encode())
            response.headers = {'X-OurNotes-Delivery': 'static-assets'}
            response.status = 200
            connection = connect.return_value
            connection.getresponse.side_effect = [response, TimeoutError('private')]
            observed = sample('https://site.test')
            self.assertEqual([call.args for call in connection.request.call_args_list],
                             [('GET', '/site-status/global.json'), ('GET', '/site-status/jp.json')])
            self.assertEqual(observed['conditions'], previous['conditions'])
            self.assertEqual(observed['delivery'], previous['delivery'])
            report, _ = health.advance(observed, {}, self.now)
            self.assertNotIn('private', json.dumps(report))
            report['siteDelivery']['global']['extra'] = 'private'
            report['siteDelivery']['jp'] = {'releaseId': 'private'}
            health.write_atomic(self.root/'update-health.json', report)
            with patch('backend.admin.update_health.time.time', return_value=self.now):
                self.assertEqual(read_health(self.root)['siteDelivery'], {
                    'global': {'releaseId': 'a'*24, 'manifestSha256': 'c'*64, 'renderPair': pair,
                               'library': {'releaseId': 'b'*24, 'manifestSha256': 'd'*64}}})

    def test_public_site_rejects_redirect_origin_fallback_oversize_and_invalid_receipt(self):
        pointer = {'schemaVersion': 1, 'manifest': '/content/releases/' + 'a'*24 + '/manifest.json',
                   'sha256': 'b'*64}
        receipt = {'schemaVersion': 1, 'region': 'global', 'codeId': 'c'*24,
                   'pair': 'c'*24 + '-' + 'a'*24, 'pointer': pointer}
        for change in ({'schemaVersion': 2}, {'region': 'jp'}, {'codeId': 'e'*24},
                       {'pair': 'c'*24 + '-' + 'd'*24}, {'pointer': {**pointer, 'sha256': 'bad'}},
                       {'pointer': {**pointer, 'manifest': '/private/manifest.json'}}):
            with self.assertRaises(ValueError):
                health.site_receipt({**receipt, **change}, 'global')
        for status, header, padding in ((302, 'static-assets', 0), (200, None, 0), (200, 'static-assets', 300000)):
            with patch.object(health, 'HTTPSConnection') as connect:
                response = io.BytesIO(json.dumps(receipt).encode() + b' ' * padding)
                response.status = status
                response.headers = {'X-OurNotes-Delivery': header, 'Location': 'https://elsewhere.test/'}
                connect.return_value.getresponse.side_effect = [response, OSError()]
                self.assertEqual(health.site_delivery('https://site.test'), {})
                self.assertEqual(connect.call_count, 2)

    def test_ranking_and_disk_summary_track_the_sample_without_exposing_raw_rows(self):
        path = self.root / 'ranking.json'
        for status, paused, expected, alert in (
                ('complete', False, 'complete', None), ('waiting', False, 'waiting', None),
                ('running', False, 'running', 'ranking_stale'), ('failed', False, 'failed', 'ranking_stale'),
                ('waiting', True, 'paused', 'ranking_paused')):
            with self.subTest(status=status, paused=paused):
                stamp = self.now - 880
                health.write_atomic(path, {'status': status, 'paused': paused, 'account': 'private',
                                           'observedAt': dt.datetime.fromtimestamp(stamp, dt.timezone.utc).isoformat()})
                os.utime(path, (self.now, self.now))
                observed = health.sample(MemoryBucket(), self.root / 'absent', path, self.root, 4000, self.now)
                report, _ = health.advance(observed, {}, self.now)
                self.assertNotIn('private', json.dumps(report))
                health.write_atomic(self.root / 'update-health.json', report)
                with patch('backend.admin.update_health.time.time', return_value=self.now):
                    view = read_health(self.root)
                self.assertEqual(view['ranking'], {'status': expected, 'observedAt': stamp})
                self.assertEqual(view['diskFreeBytes'], observed['diskFreeBytes'])
                self.assertEqual(view['diskRequiredBytes'], 4000)
                self.assertEqual([a['code'] for a in view['alerts'] if a['code'].startswith('ranking_')],
                                 [alert] if alert else [])
                with patch('backend.admin.update_health.time.time', return_value=self.now + 21):
                    self.assertEqual(read_health(self.root)['ranking'], {'status': 'unavailable'})

    def test_missing_or_invalid_optional_summaries_do_not_hide_other_health(self):
        report, _ = health.advance(self.observed, {}, self.now)
        for key in ('ranking', 'diskFreeBytes', 'diskRequiredBytes'):
            report.pop(key, None)
        for extra in ({}, {'ranking': {'status': 'private', 'observedAt': self.now},
                            'diskFreeBytes': 'private', 'diskRequiredBytes': 1}):
            health.write_atomic(self.root / 'update-health.json', {**report, **extra})
            with patch('backend.admin.update_health.time.time', return_value=self.now):
                view = read_health(self.root)
            self.assertEqual(view['status'], 'healthy')
            self.assertEqual(view['ranking'], {'status': 'unavailable'})
            self.assertNotIn('diskFreeBytes', view)
            self.assertNotIn('diskRequiredBytes', view)

    def test_sampling_cannot_wait_for_long_running_publication_units(self):
        unit = Path(__file__).resolve().parents[1] / 'deploy/admin/ournotes-update-health.service'
        relationships = [line for line in unit.read_text().splitlines() if line.startswith(('After=', 'Requires=', 'Wants='))]
        self.assertFalse(any('prerender' in line or 'delivery-state' in line for line in relationships))

    def test_recent_manual_success_does_not_mask_a_stale_native_schedule(self):
        bucket = MemoryBucket()
        old = dt.datetime.fromtimestamp(self.now-7200, dt.timezone.utc)
        current = dt.datetime.fromtimestamp(self.now, dt.timezone.utc)
        records.publish(bucket, 'jp', 1, 1, 'a'*40, 'success', {}, now=old, event='schedule')
        records.publish(bucket, 'jp', 2, 1, 'a'*40, 'success', {}, now=current, event='workflow_dispatch')
        result = health.sample(bucket, self.root/'missing', self.root/'missing', self.root, 1, self.now)
        codes = {item['id'] for item in result['conditions']}
        self.assertIn('jp:schedule_stale', codes)
        self.assertNotIn('jp:poll_stale', codes)

    def test_fixed_schedule_respects_overnight_gap_and_each_slot_grace(self):
        def epoch(value):
            return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()

        for previous, check, stale in (
                ('2026-10-18T19:02:00Z', '2026-10-19T06:59:59Z', False),
                ('2026-10-18T19:02:00Z', '2026-10-19T07:00:01Z', True),
                ('2026-10-19T06:02:00Z', '2026-10-19T11:59:59Z', False),
                ('2026-10-19T06:02:00Z', '2026-10-19T12:00:01Z', True),
                ('2026-10-19T11:02:00Z', '2026-10-19T19:59:59Z', False),
                ('2026-10-19T11:02:00Z', '2026-10-19T20:00:01Z', True),
                ('2026-10-19T19:02:00Z', '2026-10-20T06:59:59Z', False),
                ('2026-10-19T11:02:00Z', '2026-10-20T06:59:59Z', True)):
            with self.subTest(previous=previous, check=check):
                bucket = MemoryBucket()
                records.publish(bucket, 'jp', 1, 1, 'a' * 40, 'success', {},
                                now=dt.datetime.fromtimestamp(epoch(previous), dt.timezone.utc), event='schedule')
                result = health.sample(bucket, self.root/'missing', self.root/'missing', self.root, 1, epoch(check))
                codes = {item['id'] for item in result['conditions']}
                self.assertEqual('jp:schedule_stale' in codes, stale)
                self.assertEqual('jp:poll_stale' in codes, stale)


class ClientHealthTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = dt.datetime(2026, 10, 19, 7, 5, tzinfo=dt.timezone.utc)
        self.profile = {'id': 'content', 'productionSource': 'github-actions-r2', 'stateWorkspace': self.root}
        self.previous = {}

    def receipt(self, region, run_id, reason=None, detail=None, status='failure', attempt=1, **extra):
        stage, name = {
            'resource_layout_changed': ('produce', 'production.json'),
            'arena_review_required': ('arena', 'arena.json'),
        }.get(reason, ('production_gate', 'gate-check.json'))
        if reason:
            result = {'status': 'blocked', **diagnostic_fields(region, reason, detail), **extra}
            (self.root/name).write_text(json.dumps(result))
        return records.build(region, run_id, attempt, 'a'*40, status, {stage: {'outcome': status}},
                             now=self.now, event='schedule', directory=self.root if reason else None)

    def sample(self, *receipts):
        bucket = MemoryBucket()
        for row in receipts:
            bucket.put_new(records.key(row['region']), json.dumps(row).encode())
        now = self.now.timestamp()
        observed = health.sample(bucket, self.root/'absent', self.root/'absent', self.root, 1, now)
        self.previous, log = health.advance(observed, self.previous, now)
        self.assertNotRegex(json.dumps([self.previous, log]), 'private[-_]fixture')
        return self.view()

    def view(self):
        health.write_atomic(self.root/'update-health.json', self.previous)
        with patch('backend.admin.update_health.time.time', return_value=self.now.timestamp()):
            result = profile_state(self.profile)['health']
        self.assertNotRegex(json.dumps(result), 'private[-_]fixture')
        return result

    def test_independent_admin_labels_cover_the_producer_contract(self):
        self.assertEqual({key: row[:2] for key, row in CLIENT_REASONS.items()}, REASONS)
        self.assertEqual(set(CLIENT_DETAILS), DETAIL_CODES)

    def test_blocked_global_download_and_stale_jp_recommendation_across_versions(self):
        # #226 HEAD succeeds but GET is blocked. #217 a forced update still recommends the old version.
        for run_id, version, hint in ((101, '1.3.1', '1.0.5'), (203, '2.4.0', '2.1.9')):
            rows = (self.receipt('global', run_id, 'package_source_unavailable',
                                 download=f'private-fixture/{version}/client.apk'),
                    self.receipt('jp', run_id, 'package_mirror_lagging',
                                 recommendation=f'private-fixture/{hint}'))
            first = self.sample(*rows)
            self.assertEqual(self.sample(*rows)['clientIssues'], first['clientIssues'])
        self.assertEqual(first['clientIssues']['global']['global:client:package_source_unavailable']['count'], 2)
        self.assertEqual(first['clientIssues']['jp']['jp:client:package_mirror_lagging']['count'], 2)
        self.assertEqual(first['runs']['global']['action'], 'retry_next_run')
        # A different APK or an untrusted replacement cannot be presented as a successful adaptation.
        rejected = self.sample(self.receipt('global', 204, 'package_version_mismatch', 'version'),
                               self.receipt('jp', 204, 'package_identity_mismatch', 'signer'))
        for region in ('global', 'jp'):
            self.assertEqual(rejected['runs'][region]['action'], 'review')
            self.assertEqual(len(rejected['clientIssues'][region]), 2)

    def test_only_a_confirmed_new_package_reports_an_adaptation(self):
        # #217 stale hints are not evidence of an upgrade. Only the recorded replacement counts.
        def package(version):
            return hashlib.sha256(version.encode()).hexdigest()

        for run_id, (old, new) in enumerate((('1.0.5', '1.0.6'), ('2.1.9', '2.2.0'), ('2.2.0', '2.2.0')), 1):
            light = {'status': 'needs_full', 'region': 'jp', **diagnostic_fields('jp', 'client_update_required'),
                     'clientSha256': package(old), 'recommendation': old}
            receipt = {'status': 'recorded', 'region': 'jp', 'clientSha256': package(new)}
            (self.root/'light-check.json').write_text(json.dumps(light))
            (self.root/'gate-record.json').write_text(json.dumps(receipt))
            row = records.build('jp', run_id, 1, 'a'*40, 'success', {'receipt': {'outcome': 'success'}},
                                now=self.now, event='schedule', directory=self.root)
            view = self.sample(row)
            self.assertEqual(view['runs']['jp'].get('action'), 'auto_adapted' if old != new else None)
            self.assertNotIn(package(new), json.dumps(view))
        self.assertEqual(view['clientIssues']['jp']['jp:client:client_update_required']['count'], 2)

    def test_dedicated_item_bundles_and_ambiguous_catalog_in_both_regions(self):
        # #119 changed texture addresses and bundle IDs can share a diagnosis across releases.
        for run_id, version, item in ((301, '1.2.0', 31), (402, '1.4.0', 57)):
            view = self.sample(*(self.receipt(region, run_id, 'resource_layout_changed', 'bundle',
                                              path=f'private-fixture/{version}/Image/Campaign/{item}')
                                 for region in ('global', 'jp')))
        for region in ('global', 'jp'):
            self.assertEqual(view['runs'][region]['action'], 'review')
            key = f'{region}:resource:resource_layout_changed:bundle'
            self.assertEqual(view['runs'][region]['issueKey'], key)
            self.assertEqual(view['clientIssues'][region][key]['count'], 2)
        ambiguous = self.sample(self.receipt('global', 402, 'resource_layout_changed', 'catalog', attempt=2),
                                self.receipt('jp', 403, 'client_update_required'))
        self.assertEqual(ambiguous['runs']['global']['action'], 'review')
        self.assertEqual(ambiguous['clientIssues']['global']['global:resource:resource_layout_changed:catalog']['count'], 1)
        self.assertEqual(len(ambiguous['clientIssues']['global']), 2)
        self.assertEqual(ambiguous['runs']['jp']['action'], 'upgrade')

    def test_running_retry_keeps_the_last_arena_failure_without_counting_it_again(self):
        failure = self.receipt('global', 1, 'arena_review_required', 'table_digest')
        self.sample(failure)
        retry = records.build('global', 2, 1, 'a'*40, 'running', {}, previous=failure, now=self.now)
        view = self.sample(retry)
        self.assertEqual(view['runs']['global']['failedStage'], 'arena')
        self.assertEqual(view['runs']['global']['action'], 'review')
        self.assertEqual(view['clientIssues']['global']['global:arena:arena_review_required:table_digest']['count'], 1)

    def test_old_unknown_and_unconfirmed_diagnoses_never_reuse_success(self):
        view = self.sample(self.receipt('global', 1, status='success'),
                           self.receipt('jp', 1, 'unknown_client_contract'))
        self.assertNotIn('reasonCode', view['runs']['global'])
        self.assertEqual(view['runs']['jp']['action'], 'review')
        for status in ('failure', 'running', 'cancelled', 'skipped', 'success'):
            with self.subTest(status=status):
                self.previous['runs']['global'].update(status=status, reasonCode='client_update_required',
                                                       action='auto_adapted', issueKey='global:client:client_update_required')
                self.assertNotIn('action', self.view()['runs']['global'])
        self.assertNotIn('action', self.sample(self.receipt('jp', 2, status='success'))['runs']['jp'])

    def test_malformed_diagnostics_are_filtered_on_both_sides_of_the_health_file(self):
        for extra in ({'reasonCode': 'private-fixture'}, {'action': 'private-fixture'},
                      {'detailCode': 'private_fixture', 'issueKey': 'jp:client:package_layout_changed:private_fixture'},
                      {'issueKey': 'global:client:package_layout_changed'}, {'issueKey': 'private-fixture'},
                      {'reasonCode': ['private-fixture']}):
            with self.subTest(extra=extra):
                row = self.receipt('jp', 1, 'package_layout_changed') | extra
                self.sample(row)
                self.previous['runs']['jp'] = row
                self.previous['clientSamples'] = {'jp': [{'runId': 1, 'attempt': 1, 'issueKey': 'private-fixture'}]}
                view = self.view()
                self.assertEqual(view['runs']['jp']['status'], 'failure')
                self.assertNotIn('action', view['runs']['jp'])
                self.assertFalse(view['clientIssues']['jp'])
                self.assertNotIn('global:client:', json.dumps(view))

    def test_diagnostic_window_is_bounded_and_expires_with_the_sample(self):
        for run_id in range(1, 23):
            view = self.sample(self.receipt('jp', run_id, 'master_schema_changed', 'cards'))
        self.assertEqual(view['clientIssues']['jp']['jp:master:master_schema_changed:cards']['count'], 20)
        self.now += dt.timedelta(seconds=361)
        self.assertEqual(self.view(), {'status': 'unavailable'})


class WorkerHealthTests(unittest.TestCase):
    def setUp(self):
        from deploy.admin import worker_health
        self.collect = worker_health.collect
        self.now = 1791876000
        self.rows = {'recent': [{'sum': {'requests': 500, 'errors': 8}, 'quantiles': {'cpuTimeP99': 1234}}],
                     'daily': [{'sum': {'requests': 8500, 'errors': 8}}]}

    def query(self, *_):
        return {'data': {'viewer': {'accounts': [self.rows]}}}

    def test_valid_empty_unconfigured_and_failed_queries_are_distinct(self):
        result = self.collect('account', 'inert', self.now, 10000, self.query)
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(result['recentErrors'], 8)
        self.assertEqual(result['cpuTimeP99Us'], 1234)
        self.rows = {'recent': [], 'daily': []}
        self.assertEqual(self.collect('account', 'inert', self.now, query=self.query)['recentRequests'], 0)
        self.assertEqual(self.collect('account', None, self.now)['status'], 'not_configured')
        def failed(*_): raise OSError('private transport detail')
        result = self.collect('account', 'inert', self.now, query=failed)
        self.assertEqual(result, {'schemaVersion': 1, 'observedAt': self.now, 'status': 'unavailable'})
        result = self.collect('account', 'inert', self.now, query=lambda *_: {'errors': [{'message': 'private'}]})
        self.assertNotIn('private', json.dumps(result))

    def test_malformed_or_contradictory_metrics_are_unavailable(self):
        for bad in (-1, True, float('nan'), float('inf'), '8', 501):
            self.rows['recent'][0]['sum']['errors'] = bad
            self.assertEqual(self.collect('account', 'inert', self.now, query=self.query)['status'], 'unavailable')

    def test_alert_dedup_recovery_and_staleness(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp);target = root/'worker.json'
            def sample(report):
                target.write_text(json.dumps(report))
                import os
                os.utime(target, (self.now, self.now))
                return health.sample(MemoryBucket(), root/'absent', root/'absent', root, 1, self.now, target)
            observed = sample(self.collect('account', 'inert', self.now, 10000, self.query))
            relevant = lambda value: [c for c in value['conditions'] if c['code'].startswith('worker_')]
            self.assertEqual({c['code'] for c in relevant(observed)}, {'worker_errors', 'worker_budget'})
            observed['conditions'] = relevant(observed)
            fired, log = health.advance(observed, {}, self.now)
            self.assertEqual(len(log), 2)
            repeated, log = health.advance(observed, fired, self.now+120)
            self.assertEqual(log, [])
            self.rows['recent'][0]['sum']['errors'] = 0
            recovered = sample(self.collect('account', 'inert', self.now, 0, self.query))
            recovered['conditions'] = relevant(recovered)
            report, log = health.advance(recovered, repeated, self.now+240)
            self.assertEqual([r['transition'] for r in log], ['recovered', 'recovered'])
            health.write_atomic(root/'update-health.json', report)
            with patch('backend.admin.update_health.time.time', return_value=self.now+240):
                self.assertEqual(read_health(root)['worker']['recentErrors'], 0)
            stale = sample(self.collect('account', 'inert', self.now-361, query=self.query))
            self.assertEqual([c['code'] for c in relevant(stale)], ['worker_metrics_stale'])
            unconfigured = sample(self.collect('account', None, self.now))
            self.assertEqual(relevant(unconfigured), [])
            self.assertEqual(unconfigured['worker']['status'], 'not_configured')
