import datetime as dt
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from tools import r2_run_record as record
from tests.test_r2_content import MemoryBucket

class RunRecordTests(unittest.TestCase):
    def setUp(self):
        self.bucket = MemoryBucket()
        self.now = dt.datetime(2026, 10, 13, tzinfo=dt.timezone.utc)

    def publish(self, run, status, attempt=1, **steps):
        return record.publish(self.bucket, 'global', run, attempt, 'a' * 40, status, steps, self.now)

    def current(self):
        return json.loads(self.bucket.get(record.key('global'))[0])

    def test_repeated_and_late_finalization_cannot_duplicate_failure(self):
        self.publish(1, 'running')
        self.publish(1, 'failure', restore={'outcome': 'failure', 'outputs': {'internal': 'private-value'}})
        self.assertEqual(self.current()['consecutiveFailures'], 1)
        self.assertEqual(self.current()['failedStage'], 'restore')
        self.assertNotIn('private-value', json.dumps(self.current()))
        self.assertEqual(self.publish(1, 'failure')['status'], 'superseded')
        self.publish(2, 'running')
        self.assertEqual(self.publish(1, 'success')['status'], 'superseded')
        self.publish(2, 'failure')
        self.assertEqual(self.current()['consecutiveFailures'], 2)
        self.publish(3, 'success', light_gate={'outcome': 'success'})
        self.assertEqual(self.current()['outcome'], 'unchanged')
        self.assertEqual(self.current()['consecutiveFailures'], 0)

    def test_final_cli_records_only_the_failed_step_and_clears_it_after_recovery(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / 'light-check.json').write_text(json.dumps(dict(
                status='needs_full', region='global', reasonCode='client_update_required')))
            (directory / 'gate-probe.json').write_text(json.dumps(dict(
                status='blocked', region='global', reasonCode='package_source_unavailable',
                detailCode='private_value', action='auto_adapted', error='private-secret')))
            steps = {'light_gate': {'outcome': 'success'}, 'production_gate': {'outcome': 'failure'}}
            with (patch.dict(os.environ, REGION='global', GITHUB_RUN_ID='1', GITHUB_RUN_ATTEMPT='1',
                             GITHUB_SHA='a'*40, GITHUB_EVENT_NAME='workflow_dispatch', RUN_STEPS=json.dumps(steps)),
                  patch.object(sys, 'argv', ['test', '--directory', tmp, '--status', 'failure']),
                  patch.object(sys, 'stdout', io.StringIO()),
                  patch.object(record.S3Bucket, 'from_environment', return_value=self.bucket)):
                record.main()
            failed = self.current()
            self.assertEqual(failed['action'], 'retry_next_run')
            self.assertEqual(failed['issueKey'], 'global:client:package_source_unavailable')
            self.assertNotIn('private', json.dumps(failed))
            self.publish(2, 'running')
            self.assertEqual(self.current()['issueKey'], failed['issueKey'])
            record.publish(self.bucket, 'global', 2, 1, 'a'*40, 'failure',
                           {'restore': {'outcome': 'failure'}}, directory=directory)
            self.assertNotIn('reasonCode', self.current())
            self.publish(3, 'success')
            self.assertNotIn('issueKey', self.current())

    def test_incomplete_or_wrong_region_result_does_not_suppress_failure_record(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'production.json'
            for raw in ('', '{', '[]', ' ' * (1024*1024 + 1),
                        '{"status":"blocked","region":"jp","reasonCode":"package_layout_changed"}',
                        '{"status":"blocked","reasonCode":"private_value"}',
                        '{"status":"built","reasonCode":"package_layout_changed"}'):
                path.write_text(raw)
                result = record.build('global', 1, 1, 'a'*40, 'failure',
                                      {'produce': {'outcome': 'failure'}}, directory=path.parent)
                self.assertEqual(result['failedStage'], 'produce')
                self.assertNotIn('reasonCode', result)

    def test_success_requires_a_verified_replacement_after_the_upgrade_signal(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'light-check.json').write_text(json.dumps(dict(
                status='needs_full', region='jp', reasonCode='client_update_required', clientSha256='a'*64)))
            def finish(status, receipt):
                return record.build('jp', 1, 1, 'a'*40, status, {
                    'produce': {'outcome': 'success'}, 'receipt': {'outcome': receipt}}, directory=root)

            for sha in ('a'*64, 'b'*64):
                (root/'gate-record.json').write_text(json.dumps(dict(
                    status='recorded', region='jp', clientSha256=sha)))
                self.assertNotIn('action', finish('failure', 'success'))
                self.assertNotIn('action', finish('success', 'skipped'))
                result = finish('success', 'success')
                if sha == 'a'*64:
                    self.assertNotIn('action', result)
                else:
                    self.assertEqual(result['action'], 'auto_adapted')
                    self.assertEqual(result['issueKey'], 'jp:client:client_update_required')
                    with self.assertRaises(ValueError):
                        record.validate(dict(result, status='failure'))
                    with self.assertRaises(ValueError):
                        record.validate(dict(result, issueKey='jp:client:private_value'))

    def test_retry_same_run_uses_attempt(self):
        self.publish(1, 'failure')
        self.publish(1, 'running', attempt=2)
        self.assertEqual(self.current()['status'], 'running')
        self.publish(1, 'success', attempt=2, promote={'outcome': 'success'})
        self.assertEqual(self.current()['outcome'], 'promoted')
        self.assertIsNotNone(self.current()['lastSuccessAt'])

    def test_awaiting_review_is_not_reported_as_promoted(self):
        self.publish(1, 'success', promote={'outcome': 'success', 'outputs': {'publicStatus': 'awaiting_review'}})
        self.assertEqual(self.current()['outcome'], 'produced')
        self.publish(2, 'success', light_gate={'outcome': 'success', 'outputs': {'publicStatus': 'awaiting_review'}})
        self.assertEqual(self.current()['outcome'], 'produced')

    def test_cross_region_fails_closed(self):
        self.publish(1, 'running')
        raw = self.current();raw['region'] = 'jp'
        self.bucket.objects[record.key('global')] = json.dumps(raw).encode()
        with self.assertRaisesRegex(ValueError, 'cross-region'):
            self.publish(2, 'running')
        self.assertNotIn('content/operations/jp/latest.json', self.bucket.objects)

    def test_manual_runs_preserve_native_schedule_timestamp(self):
        record.publish(self.bucket, 'global', 1, 1, 'a'*40, 'success', {}, self.now, event='schedule')
        scheduled = self.current()['lastScheduledAt']
        later = self.now + dt.timedelta(hours=2)
        record.publish(self.bucket, 'global', 2, 1, 'a'*40, 'success', {}, later, event='workflow_dispatch')
        self.assertEqual(self.current()['lastScheduledAt'], scheduled)
        self.assertNotEqual(self.current()['observedAt'], scheduled)
        self.assertEqual(self.current()['event'], 'workflow_dispatch')

    def test_external_schedule_keeps_planned_time_separate_from_actual_start(self):
        planned = '2026-10-13T06:00:00Z'
        started = self.now + dt.timedelta(hours=6, minutes=2)
        record.publish(self.bucket,'global',1,1,'a'*40,'success',{},started,scheduled_for=planned)
        self.assertEqual(self.current()['scheduledFor'],planned)
        self.assertEqual(self.current()['lastScheduledAt'],planned)
        record.publish(self.bucket,'global',2,1,'a'*40,'success',{},started+dt.timedelta(hours=1))
        self.assertEqual(self.current()['lastScheduledAt'],planned)
        self.assertNotIn('scheduledFor',self.current())
        with self.assertRaisesRegex(ValueError,'external schedule'):
            record.build('global',3,1,'a'*40,'success',{},now=started,scheduled_for='2026-10-14T06:00:00Z')
