from pathlib import Path
import json
from tempfile import TemporaryDirectory
import unittest

from tools.r2_run_summary import summarize


class SummaryTests(unittest.TestCase):
    def test_restore_summary_exposes_only_bounded_numeric_metrics(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'state-restore.json').write_text(json.dumps({
                'status': 'restored', 'root': 'private-path',
                'restoreMetrics': {'workers': 8, 'downloadedObjects': 123, 'downloadedBytes': 456,
                                   'packHits': 20, 'packReadBytes': 300, 'packWrittenBytes': 0,
                                   'packFallbacks': 0, 'packReadSeconds': 0.15,
                                   'logicalBytes': True, 'hardlinkedFiles': -1, 'copiedFiles': 2**100,
                                   'prepareSeconds': float('nan'), 'stageSeconds': float('inf'),
                                   'downloadVerifySeconds': 12.34, 'materializeSeconds': 'private-secret',
                                   'publishProofSeconds': -2, 'totalSeconds': 999999999,
                                   'unreviewedField': 'private-secret'}}))
            result = summarize(root, 'success')
            self.assertIn('Private state restore: `restored`', result)
            for expected in ('workers: `8`', 'downloadedObjects: `123`', 'downloadedBytes: `456`',
                             'packHits: `20`', 'packReadSeconds: `0.150`', 'downloadVerifySeconds: `12.340`'):
                self.assertIn(expected, result)
            for hidden in ('private-', 'logicalBytes', 'hardlinkedFiles', 'copiedFiles', 'prepareSeconds',
                           'stageSeconds', 'materializeSeconds', 'publishProofSeconds', 'totalSeconds', 'unreviewedField'):
                self.assertNotIn(hidden, result)

    def test_checkpoint_summary_exposes_only_bounded_numeric_metrics(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'state-after.json').write_text(json.dumps({
                'status': 'checkpointed', 'checkpointMetrics': {
                    'workers': 8, 'uniqueObjects': 123, 'verifiedReuseObjects': 120, 'priorReadbackReuseObjects': 75,
                    'objectVerifyCalls': 6, 'objectPutCalls': 3, 'uploadedBytes': 456,
                    'inventorySeconds': 4.5, 'reuseLookupSeconds': 6.7,
                    'sourceVerifySeconds': 8.9, 'totalSeconds': 20,
                    'uniqueBytes': True, 'logicalBytes': -1, 'peakResidentBytes': 2**100,
                    'prepareSeconds': float('nan'), 'transferVerifySeconds': float('inf'),
                    'commitSeconds': 'private-secret', 'privatePath': 'private-secret'}}))
            result = summarize(root, 'success')
            for expected in ('uniqueObjects: `123`', 'verifiedReuseObjects: `120`', 'priorReadbackReuseObjects: `75`',
                             'objectVerifyCalls: `6`', 'objectPutCalls: `3`',
                             'inventorySeconds: `4.500`', 'reuseLookupSeconds: `6.700`',
                             'sourceVerifySeconds: `8.900`', 'totalSeconds: `20.000`'):
                self.assertIn(expected, result)
            for hidden in ('private-', 'uniqueBytes', 'logicalBytes', 'peakResidentBytes',
                           'prepareSeconds', 'transferVerifySeconds', 'commitSeconds'):
                self.assertNotIn(hidden, result)

    def test_known_gate_reasons_and_failed_probes_are_visible_but_untrusted_reasons_are_hidden(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'light-probe.json').write_text('{"status":"blocked","skip":false,"reason":"probe_failed"}')
            (root/'light-check.json').write_text('{"status":"needs_full","reason":"resource_version_changed"}')
            (root/'gate-check.json').write_text('{"status":"needs_production","reason":"token=private-secret"}')
            result = summarize(root, 'failure')
            self.assertIn('Light source probe: `blocked`', result)
            self.assertIn('Reason: `probe_failed`', result)
            self.assertIn('Reason: `resource_version_changed`', result)
            self.assertIn('Verified unchanged gate: `needs_production`', result)
            self.assertNotIn('private-secret', result)

    def test_unknown_client_requires_agent_and_ignores_untrusted_fields(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            result = dict(status='blocked', region='jp', reasonCode='unknown_client_contract',
                          detailCode='private_secret', action='auto_adapted', message='private_secret')
            (root/'gate-probe.json').write_text(json.dumps(result))
            report = summarize(root, 'failure')
            self.assertIn('Agent review required', report)
            self.assertIn('jp:client:unknown_client_contract', report)
            self.assertIn('action=`review`', report)
            self.assertNotIn('auto_adapted', report)
            self.assertNotIn('private', report)
            (root/'gate-probe.json').write_text(json.dumps(dict(result, issueKey='private_secret')))
            self.assertNotIn('private', summarize(root, 'failure'))
            self.assertNotIn('Agent review', summarize(root, 'success'))

    def test_incomplete_outputs_do_not_hide_original_failure(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            for content in ('', '{', '[]', '{"status": []}', '{"status":"private-secret"}'):
                (root/'state-after.json').write_text(content)
                result = summarize(root, 'failure')
                self.assertIn('Workflow result: `failure`', result)
                self.assertNotIn('private-secret', result)

    def test_manifest_budget_is_reported_without_raw_errors(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'state-after.json').write_text('{"status":"checkpointed","manifestBytes":100,"manifestLimitBytes":120,"manifestBudgetWarning":true,"error":"secret"}')
            result = summarize(root, 'success')
            self.assertIn('manifestBytes: `100`', result)
            self.assertIn('80%', result)
            self.assertNotIn('secret', result)
