"""Exercise the Actions JSON boundary with the production reader on both editions."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from backend.admin.update_health import read_health
from tests.test_r2_content import MemoryBucket
from tools import r2_production_gate as gate, r2_run_record as records, update_health
from tools.arena_content import ReviewRenewalRequired
from tools.client_compatibility import blocked_result, diagnose
from tools.resource_pipeline.adapters import global_public, jp_public
from tools.resource_pipeline.adapters.global_public import check_package_version
from tools.r2_run_summary import summarize


class ClientUpdatePipelineTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.bucket = MemoryBucket()
        self.previous = {}

    def record(self, region, run_id, stage):
        env = dict(REGION=region, GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT='1',
                   GITHUB_SHA='a' * 40, GITHUB_EVENT_NAME='schedule', SCHEDULED_FOR='',
                   RUN_STEPS=json.dumps({stage: {'outcome': 'failure'}}))
        args = ['r2_run_record', '--status', 'failure', '--directory', str(self.root)]
        with patch.dict(os.environ, env), patch('sys.argv', args), redirect_stdout(StringIO()), \
                patch.object(records.S3Bucket, 'from_environment', return_value=self.bucket):
            records.main()

    def sample(self):
        now = time.time()
        observed = update_health.sample(self.bucket, self.root/'delivery', self.root/'ranking', self.root, 1, now)
        self.previous, _ = update_health.advance(observed, self.previous, now)
        update_health.write_atomic(self.root/'update-health.json', self.previous)
        return read_health(self.root)

    def test_mirror_lag_survives_gate_receipt_and_sampling_but_not_a_different_failure(self):
        for run, version in enumerate(('1.10', '2.10'), 1):
            for region in ('global', 'jp'):
                with self.subTest(region=region, version=version):
                    # The official version and mirror change between attempts.
                    def probe(*args, **kwargs):
                        check_package_version(version.replace('.10', '.9'), version)

                    with (self.root/'gate-probe.json').open('w') as output, redirect_stdout(output), \
                            redirect_stderr(StringIO()), patch.object(gate, 'probe', probe):
                        code = gate.main(['probe', '--root', str(self.root), '--region', region])
                    self.assertNotEqual(code, 0)
                    self.record(region, run, 'production_gate')
            view = self.sample()
            for region in ('global', 'jp'):
                key = f'{region}:client:package_mirror_lagging'
                self.assertEqual(view['runs'][region]['action'], 'retry_next_run')
                self.assertEqual(view['runs'][region]['issueKey'], key)
                self.assertEqual(view['clientIssues'][region][key]['count'], run)

        # A different step failed. A probe file left in the runner cannot explain it.
        self.record('jp', 3, 'upload')
        jp = self.sample()['runs']['jp']
        self.assertEqual(jp['failedStage'], 'upload')
        self.assertNotIn('reasonCode', jp)

    def test_jp_network_binding_review_survives_probe_without_exposing_config(self):
        from tools.jp_client_profile import NETWORK_BINDINGS_ENV, reviewed_network_indices
        def probe(*args, **kwargs):
            reviewed_network_indices('1.2.0', 'a' * 64)

        with patch.dict(os.environ, {NETWORK_BINDINGS_ENV: 'private-fixture'}), \
                (self.root/'gate-probe.json').open('w') as output, redirect_stdout(output), \
                redirect_stderr(StringIO()), patch.object(gate, 'probe', probe):
            self.assertNotEqual(gate.main(['probe', '--root', str(self.root), '--region', 'jp']), 0)
        report = summarize(self.root, 'failure', 'jp')
        self.assertIn('NetworkConfig', report)
        self.assertNotIn('private-fixture', report)
        self.record('jp', 1, 'production_gate')
        row = self.sample()['runs']['jp']
        self.assertEqual(row['action'], 'review')
        self.assertEqual(row['issueKey'], 'jp:client:unknown_client_contract:metadata')

    def test_arena_review_items_survive_production_without_exposing_private_fields(self):
        for region in ('global', 'jp'):
            error = ReviewRenewalRequired('private-fixture', 'rules_changed',
                                          changes={'MasterArenaLeagueRegulation': 'rules_changed'})
            result = blocked_result(region, error)
            self.assertNotIn('private-fixture', json.dumps(result))
            result['changes'].update(private='rules_changed', MasterText='private-fixture')
            (self.root/'production.json').write_text(json.dumps(result))
            summary = summarize(self.root, 'failure', region)
            self.assertIn('MasterArenaLeagueRegulation', summary)
            self.assertNotIn('private', summary)
            self.record(region, 1, 'produce')
            row = self.sample()['runs'][region]
            self.assertEqual(row['action'], 'review')
            self.assertEqual(row['issueKey'], f'{region}:arena:arena_review_required:rules_changed')

    def test_new_contracts_require_review_without_relabeling_http_errors(self):
        client = global_public.GlobalPublicClient()
        with patch.object(client, 'rpc', return_value=({}, b'')), self.assertRaises(global_public.ProtocolError) as error:
            client.discover()
        self.assertEqual(diagnose('global', error.exception)['issueKey'],
                         'global:client:unknown_client_contract:version_rpc')
        with self.assertRaises(global_public.ProtocolError) as error:
            jp_public.resource_version('{"live":{"private-fixture":"changed"}}', '1.4.0')
        self.assertEqual(diagnose('jp', error.exception)['issueKey'],
                         'jp:client:unknown_client_contract:asset_version')
        for region in ('global', 'jp'):
            self.assertEqual(diagnose(region, global_public.ProtocolError('RPC HTTP status 503')), {})

    def test_two_unrecognized_download_pages_are_distinct_from_temporary_outages(self):
        client = global_public.GlobalPublicClient()
        with patch.object(client, 'rpc', return_value=({}, b'')), patch.object(client, 'get') as get:
            get.return_value.body = b'{}'
            with self.assertRaises(global_public.ClientContractError) as changed:
                global_public.discover_package(client)
            self.assertEqual(diagnose('global', changed.exception)['issueKey'],
                             'global:client:unknown_client_contract:package_source')
            get.side_effect = TimeoutError()
            with self.assertRaises(global_public.PackageSourceUnavailable) as transient:
                global_public.discover_package(client)
            self.assertEqual(diagnose('global', transient.exception)['action'], 'retry_next_run')
