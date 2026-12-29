"""Offline contract tests at the real client, producer and R2 CLI boundaries."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from tools import arena_review_inputs, global_update, jp_update, r2_functional_check
from tools import r2_production_gate as gate, r2_run_record as record
from tools.client_compatibility import diagnose, diagnostic_fields, REASONS
from tools.r2_run_summary import NEXT_STEPS, summarize
from tools.resource_pipeline.adapters.global_public import ProtocolError, decode_grpc
from tools.resource_pipeline.adapters.jp_public import decode_jp_grpc
from tools.resource_pipeline.transport import TransportError


def classified(reason, detail=None, message='private-secret'):
    error = ValueError(message)
    error.reason_code = reason
    error.detail_code = detail
    return error


class ClientCompatibilityTests(unittest.TestCase):
    def test_two_releases_per_region_share_a_key_but_rpc_failure_is_not_an_upgrade(self):
        for region, decode in [('global', decode_grpc), ('jp', decode_jp_grpc)]:
            for version, date in [('1.0.3', '2026_10_02'), ('1.0.6', '2026_10_19')]:
                path = f'games/BanGDreamOurNotes_{version}_{date}.apk'
                headers = ('HTTP/2 200\r\ngrpc-status: 2\r\ngrpc-message: client%20update%20required\r\n'
                           f'x-client-recommended-version: {version}\r\n'
                           f'x-client-download-url: https://pkg.biligame.com/{path}\r\n')
                with self.assertRaises(ProtocolError) as caught:
                    decode(headers, b'')
                self.assertEqual(diagnose(region, caught.exception), {
                    'reasonCode': 'client_update_required', 'action': 'upgrade',
                    'issueKey': f'{region}:client:client_update_required'})
                with self.assertRaises(ProtocolError) as refused:
                    decode(headers.replace('HTTP/2 200', 'HTTP/2 503'), b'')
                self.assertEqual(diagnose(region, refused.exception), {})

    def test_known_inner_cause_survives_suppression_and_generic_wrapper(self):
        for code, (_, action) in REASONS.items():
            with self.subTest(code=code):
                try:
                    try:
                        raise classified(code, 'private_value')
                    except ValueError:
                        raise gate.GateError('sanitized') from None
                except gate.GateError as wrapped:
                    outer = classified('unknown_client_contract')
                    outer.__cause__ = wrapped
                    self.assertEqual(diagnose('jp', outer), diagnostic_fields('jp', code))
                    self.assertEqual(diagnose('jp', outer)['action'], action)
        self.assertEqual(set(NEXT_STEPS), set(REASONS))
        for error in (TimeoutError(), TransportError('network'), ProtocolError('RPC HTTP status 503'),
                      ValueError('package_layout_changed'), classified('private_value')):
            self.assertEqual(diagnose('global', error), {})


class ProductionCliTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.child = self.root / 'compiler.json'
        self.enterContext(patch.dict(os.environ, OURNOTES_R2_COMPILE_RESULT=str(self.child)))

    def assert_failure(self, main, argv, region, stage, name, expected_key):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, 'argv', ['test', *argv]), redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(main(), 1)
        self.assertNotIn('private-secret', stdout.getvalue() + stderr.getvalue())
        result = json.loads(stdout.getvalue())
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(result['issueKey'], expected_key)
        (self.root / name).write_text(stdout.getvalue())
        run = record.build(region, 10, 1, 'a'*40, 'failure', {stage: {'outcome': 'failure'}},
                           directory=self.root)
        self.assertEqual(run['failedStage'], stage)
        self.assertEqual(run['issueKey'], expected_key)
        self.assertEqual(run['reasonCode'], result['reasonCode'])
        report = summarize(self.root, 'failure')
        self.assertIn(expected_key, report)
        self.assertIn(NEXT_STEPS[result['reasonCode']], report)
        self.assertNotIn('private-secret', report + json.dumps(run))
        return result

    def test_wrapped_jp_failure_keeps_gate_blocked(self):
        seed = self.root / 'seed'
        (seed / 'apks').mkdir(parents=True)
        metadata, unity = seed / 'metadata.v39.dat', seed / 'unity-version.txt'
        metadata.touch()
        unity.touch()
        with (patch.object(gate, 'ROOT', self.root.resolve()),
              patch('tools.jp_client_upgrade.ensure_current', return_value={}),
              patch('tools.jp_client_profile.validate_package',
                    side_effect=classified('package_layout_changed', 'metadata'))):
            result = self.assert_failure(gate.main, [
                'probe', '--region', 'jp', '--root', str(self.root), '--metadata', str(metadata),
                '--apk-root', str(seed / 'apks'), '--unity-version-file', str(unity)],
                'jp', 'production_gate', 'gate-probe.json', 'jp:client:package_layout_changed:metadata')
        self.assertIs(result['skip'], False)
        self.assertEqual(result['reason'], 'probe_failed')

    def test_global_current_inputs_group_by_shape_not_path_or_id(self):
        from tools.global_remote_sync import _update
        config = dict(workspace=self.root, clientVersion='1.0.3', completeContent=True,
                      baseline=self.root/'baseline', inputPlan=self.root/'plan')
        with (patch.object(global_update, 'load_config', return_value=config),
              patch.object(global_update, 'doctor'), patch.object(global_update, 'package_check'),
              patch.object(global_update, 'update', _update),
              patch.object(global_update.GlobalPublicClient, 'discover') as discover,
              patch('tools.release_preflight.load_plan', return_value=[dict(id='global-production', masterRoot='master')]),
              patch('tools.global_remote_sync.snapshot'), patch('tools.current_content_inputs.refresh_current') as refresh):
            for version, ident in [('1.0.3', 104), ('1.0.6', 291)]:
                discover.return_value = dict(resourceVersion=version, masterVersion='b'*32, catalogHash='c'*32)
                refresh.side_effect = classified('resource_layout_changed', 'characters',
                                                 f'private-secret/{version}/character-{ident}')
                self.assert_failure(global_update.main, ['run'], 'global', 'produce', 'production.json',
                                    'global:resource:resource_layout_changed:characters')
            self.assertEqual(refresh.call_count, 2)
        self.assertFalse((self.root/'state.json').exists())

    def test_private_compiler_log_locates_unclassified_failure_without_raw_error(self):
        from tools import release_candidates
        stderr = io.StringIO()
        with (patch.dict(os.environ, REGION='global'),
              patch.object(sys, 'argv', ['compile', '--output', str(self.root/'out'), '--keep-failed']),
              patch.object(release_candidates, 'build_candidates', side_effect=ValueError('private-secret')),
              redirect_stderr(stderr)):
            self.assertEqual(release_candidates.main(), 1)
        self.assertRegex(stderr.getvalue(), r'ValueError.*release_candidates\.py:\d+')
        self.assertNotIn('private-secret', stderr.getvalue())
        self.assertNotIn(str(release_candidates.ROOT), stderr.getvalue())
        self.assertEqual(json.loads(self.child.read_text()), {'status': 'blocked', 'region': 'global'})

    def test_compiler_subprocess_reaches_jp_producer_without_exposing_the_error(self):
        # Inject only the failing compiler operation, keeping the CLI and process boundary.
        script = """
from unittest.mock import patch
from tools import release_candidates
error = ValueError('private-secret')
error.reason_code = 'master_schema_changed'
error.detail_code = 'music'
with patch.object(release_candidates, 'build_candidates', side_effect=error):
    raise SystemExit(release_candidates.main())
"""
        def compile_candidate(**kwargs):
            subprocess.run([sys.executable, '-B', '-c', script, '--output', str(self.root/'out')],
                           env=dict(os.environ, REGION='jp'), check=True, capture_output=True)

        with patch.object(jp_update, 'run', side_effect=compile_candidate):
            self.assert_failure(jp_update.main, ['--metadata', 'meta', '--apk-root', 'apks',
                '--unity-version-file', 'unity', '--workspace', 'work', '--content-store', 'store'],
                'jp', 'produce', 'production.json', 'jp:master:master_schema_changed:music')
        self.assertNotIn('private-secret', self.child.read_text())

    def test_arena_and_functional_steps_emit_bounded_diagnostics(self):
        with (patch.dict(os.environ, R2_PRIVATE_BUCKET='fixture'),
              patch.object(arena_review_inputs.S3Bucket, 'from_environment'),
              patch.object(arena_review_inputs, 'prepare',
                    side_effect=classified('arena_review_required', 'table_digest'))):
            self.assert_failure(arena_review_inputs.main, ['--root', str(self.root),
                '--bundle-sha256', 'a'*64, '--github-env', 'env', '--renew-unchanged'],
                'global', 'arena', 'arena.json', 'global:arena:arena_review_required:table_digest')
        with patch.object(r2_functional_check, 'check',
                          side_effect=r2_functional_check.ReviewRenewalRequired('private-secret', 'required_capabilities')):
            self.assert_failure(r2_functional_check.main, ['--region', 'global', '--store', str(self.root)],
                                'global', 'functional', 'functional.json', 'global:arena:arena_review_required:required_capabilities')
