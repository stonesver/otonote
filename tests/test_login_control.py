"""Offline guard, session ownership and private worker transport tests."""
import socketserver
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

from tests.login_fixture import login_guard
from tools import collect_arena_rankings, collect_player_rankings, ranking_worker
from tools.growth_login import LoginError, Profile
from tools.login_guard import LIMIT, LoginGuard, diagnostics
from tools.ranking_sessions import RankingSessions


class LoginControlTests(unittest.TestCase):
    def setUp(self):
        self.guard = login_guard(self)
        self.second = LoginGuard(self.guard.directory)
        self.sdk = Mock()

    def submit(self, guard, source):
        return guard.login(source, self.sdk, 'PRIVATE-ACCOUNT', 'PRIVATE-PASSWORD')

    def test_private_rolling_windows_exclude_rejections_and_arbitrary_error_text(self):
        with patch('tools.login_guard.time.time', return_value=120):
            self.submit(self.guard, 'web')
        with patch('tools.login_guard.time.time', return_value=3600):
            self.submit(self.guard, 'event')
        with patch('tools.login_guard.time.time', return_value=86400):
            for code in ('PRIVATE', 'sdk_service_800000', 'login_paused'):
                self.sdk.login.side_effect = LoginError(code)
                with self.assertRaisesRegex(LoginError, code):
                    self.submit(self.guard, 'web')
            view = diagnostics(self.guard.read())
            self.assertEqual(view['hour']['attempts']['web'], 2)
            self.assertEqual(view['hour']['successes'], 0)
            self.assertEqual(view['day']['successes'], 2)
            self.assertEqual(view['day']['errors'], {'other': 1, 'sdk_service_800000': 1})
            self.assertEqual(view['lastSuccessAt'], 3600)
            self.assertEqual(view['source'], 'web')
            self.assertNotIn('PRIVATE', self.guard.path.read_text())
        with patch('tools.login_guard.time.time', return_value=86520):
            self.assertEqual(diagnostics(self.guard.read())['day']['successes'], 1)

    def test_first_trip_blocks_waiting_caller_and_survives_restart(self):
        entered, release = threading.Event(), threading.Event()

        def reject(*args):
            entered.set()
            self.assertTrue(release.wait(3))
            raise LoginError('sdk_service_800000', diagnostic_message='PRIVATE-MESSAGE')

        self.sdk.login.side_effect = reject
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.submit, self.guard, 'web')
            self.assertTrue(entered.wait(3))
            self.assertEqual(self.second.public_status(), 'checking')
            waiting = pool.submit(self.submit, self.second, 'event')
            release.set()
            with self.assertRaisesRegex(LoginError, 'sdk_service_800000'):
                first.result()
            with self.assertRaisesRegex(LoginError, 'login_paused'):
                waiting.result()
        self.sdk.login.assert_called_once()
        new = LoginGuard(self.guard.directory)
        self.assertEqual(new.command('status')['counts'], {'web': 1})
        self.assertNotIn('PRIVATE', new.path.read_text())
        with self.assertRaisesRegex(LoginError, 'login_paused'):
            new.available()
        new.command('resume')
        self.second.available()

    def test_only_explicit_upstream_signals_trip(self):
        for code, reason, paused in (
                ('sdk_http_429', None, True), ('sdk_service_1', 'verification_required', True),
                ('sdk_service_2', 'rate_limited', True), ('sdk_service_500002', 'credentials_rejected', False),
                ('sdk_network_unavailable', None, False)):
            self.guard.command('resume')
            self.sdk.login.side_effect = LoginError(code, reason=reason)
            with self.assertRaisesRegex(LoginError, code):
                self.submit(self.guard, 'population')
            self.assertEqual(self.second.read()['paused'], paused)

    def test_interruption_and_uninitialized_state_fail_closed(self):
        self.sdk.login.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            self.submit(self.guard, 'arena')
        self.assertEqual(self.second.read()['reason'], 'interrupted')
        with self.assertRaisesRegex(LoginError, 'login_paused'):
            self.submit(self.second, 'web')
        for bad in ('{', '{}', '{"paused": false}', None):
            if bad is None:
                self.guard.path.unlink()
            else:
                self.guard.path.write_text(bad)
            with self.assertRaisesRegex(LoginError, 'login_control_unavailable'):
                self.submit(self.second, 'web')
        self.assertTrue(self.guard.command('init')['paused'])
        self.sdk.login.assert_called_once()

    def test_shared_rolling_minute_budget(self):
        with patch('tools.login_guard.time.time', return_value=100):
            for _ in range(LIMIT):
                self.submit(self.guard, 'web')
            with self.assertRaisesRegex(LoginError, 'login_budget_exhausted'):
                self.submit(self.second, 'live')
        with patch('tools.login_guard.time.time', return_value=161):
            self.submit(self.second, 'live')
        self.assertEqual(self.guard.read()['counts'], {'web': LIMIT, 'live': 1})

    def test_rank_jobs_share_only_matching_sessions_and_never_replay(self):
        sessions = RankingSessions(self.guard)
        game = Mock(server_id='global-en', server={'language': 'en'}, client_version='1')
        game.discover.return_value = 'host'
        game.authenticate.side_effect = lambda *_: [('key', 'PRIVATE-GAME')]
        opts = dict(sessions=sessions, game_factory=lambda plan: game, sdk_factory=lambda profile: self.sdk,
                    publisher=lambda data, *_: data)
        args = (Profile('fake'), 'PRIVATE-ACCOUNT', 'PRIVATE-PASSWORD', None)
        event = collect_player_rankings.run_capture
        arena = collect_arena_rankings.run_capture
        event({}, *args, **opts)
        event({'finalize': True}, *args, **opts)
        arena({}, *args, **opts)
        before = Mock()
        arena({'populationThresholds': {}}, *args, before_login=before, **opts)
        before.assert_called_once()
        self.assertEqual(self.guard.read()['reuses'], {'finalize': 1, 'arena': 1, 'population': 1})
        self.assertEqual(diagnostics(self.guard.read())['hour']['regions']['global-en'],
                         {'created': 1, 'reused': 3, 'invalidated': 0})
        game.authenticate.assert_called_once()
        game.read_boards.side_effect = LoginError('game_rpc_unauthenticated')
        with self.assertRaisesRegex(LoginError, 'game_rpc_unauthenticated'):
            arena({}, *args, **opts)
        self.sdk.login.assert_called_once()
        game.read_boards.side_effect = None
        event({}, *args, **opts)
        game.client_version = '2'
        event({}, *args, **opts)
        game.server_id = 'global-kr'
        event({}, *args, **opts)
        game.discover.return_value = 'other-host'
        event({}, *args, **opts)
        event({}, args[0], 'PRIVATE-OTHER', *args[2:], **opts)
        self.assertEqual(self.sdk.login.call_count, 6)
        regions = diagnostics(self.guard.read())['day']['regions']
        self.assertEqual(regions['global-en']['invalidated'], 1)
        self.assertEqual(regions['global-kr']['created'], 3)
        self.guard.command('pause')
        self.guard.command('resume')
        event({}, *args, **opts)
        self.assertEqual(self.sdk.login.call_count, 7)
        self.second.command('pause')
        with self.assertRaisesRegex(LoginError, 'login_paused'):
            arena({}, *args, **opts)
        self.assertFalse(sessions._sessions)
        self.assertNotIn('PRIVATE', self.guard.path.read_text())

    def test_worker_only_dispatches_predefined_jobs_with_shared_sessions(self):
        sessions = RankingSessions(self.guard)
        with patch.object(collect_player_rankings, 'main', return_value=0) as event, \
                patch.object(collect_arena_rankings, 'main', return_value=0) as arena:
            for job in ranking_worker.JOBS:
                ranking_worker.dispatch(sessions, job, 'global-en')
                call = (event if job in ('event', 'finalize') else arena).call_args
                args = call.args[0]
                self.assertIs(call.kwargs['sessions'], sessions)
                self.assertIn('/state/global-en', args)
                self.assertNotIn('--resume', args)
                self.assertEqual('--population' in args, job == 'population')
                self.assertEqual('finalize' in args, job == 'finalize')
            for job, region in (('--resume', 'global-en'), ('event', '../')):
                with self.assertRaises(ValueError):
                    ranking_worker.dispatch(sessions, job, region)

    def test_paused_worker_does_not_clear_existing_job_status(self):
        sessions = RankingSessions(self.guard)
        self.guard.command('pause')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = ['--server', 'global-hmt', '--root', tmp, '--state-dir', tmp,
                    '--lock-dir', tmp, '--sdk-resources', str(root/'absent'), '--resume']
            for module, filename, extra in (
                    (collect_player_rankings, 'status.json', ['--event', 'auto']),
                    (collect_arena_rankings, 'arena-global-hmt-status.json', [])):
                path = root/filename
                previous = '{"paused":true,"error":"sdk_http_429"}'
                path.write_text(previous)
                self.assertEqual(module.main(args+extra, sessions=sessions), 2)
                self.assertEqual(path.read_text(), previous)
                path.unlink()

    def test_worker_round_trip(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            path = str(Path(tmp) / 'jobs.sock')
            with socketserver.UnixStreamServer(path, ranking_worker.JobHandler) as server, \
                    patch.object(ranking_worker, 'dispatch', return_value=0) as dispatch:
                server.sessions = object()
                thread = threading.Thread(target=server.handle_request, daemon=True)
                thread.start()
                self.assertEqual(ranking_worker.submit('arena', 'global-hmt', path), 0)
                thread.join(2)
                dispatch.assert_called_once_with(server.sessions, 'arena', 'global-hmt')
