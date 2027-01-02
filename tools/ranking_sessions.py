"""Ranking account only. All callers already hold the shared capture lock."""
import time
from contextlib import contextmanager
from dataclasses import replace
from hashlib import sha256

from tools.growth_login import LoginError
from tools.login_guard import LoginGuard, login_paused, record, reuse_allowed


class RankingSessions:
    def __init__(self, guard=None):
        self.guard = guard or LoginGuard()
        self._sessions = {}

    def discard(self, server):
        cached = self._sessions.pop(server, None)
        if cached:
            cached[2].clear()

    def clear(self):
        for server in list(self._sessions):
            self.discard(server)

    @contextmanager
    def admission(self, server):
        try:
            with self.guard.locked():
                state = self.guard.read()
                if not reuse_allowed(state):
                    raise LoginError('login_paused')
                cached = self._sessions.get(server)
                if cached and cached[0] != state.get('sessionGeneration', 0):
                    self.discard(server)
                    cached = None
                may_login = not login_paused(state, 'ranking')
                if not cached and not may_login:
                    raise LoginError('ranking_session_unavailable')
                yield state, cached, may_login
        except LoginError as exc:
            if str(exc) in ('login_paused', 'login_control_unavailable'):
                self.clear()
            raise

    def preflight(self, server):
        """Skip empty regions before discovery. A reuse-only job never needs a password."""
        with self.admission(server) as (_, _, may_login):
            return may_login

    @contextmanager
    def authorized(self, source, game, host, profile, account, password, sdk_factory, progress,
                   before_read=lambda: None):
        auth = None
        server = game.server_id
        # Store only the game RPC headers and a binding, never the password or SDK access key.
        binding = (host, game.client_version, sha256(account.encode()).digest())
        try:
            with self.admission(server) as (state, cached, may_login):
                reuse = cached and cached[1] == binding
                if reuse:
                    counts = state.setdefault('reuses', {})
                    counts[source] = counts.get(source, 0) + 1
                    record(state, f'reused:{server}', time.time())
                    self.guard.save(state)
                elif not may_login or password is None:
                    raise LoginError('ranking_session_unavailable')
            if reuse:
                before_read()
                game.authentication_started = True
                progress('reusing_session')
                auth = list(cached[2])
            else:
                self.discard(server)
                sdk = sdk_factory(replace(profile, version=game.client_version, language=game.server['language']))
                progress('sdk_login')
                identity, generation = self.guard.login(source, sdk, account, password, before_read)
                auth = game.authenticate(identity, sdk.device_id, host, progress)
                identity = None
                self.guard.session_event('created', server)
                self._sessions[server] = (generation, binding, list(auth))
            account = password = ''
            yield auth
        except LoginError as exc:
            if str(exc) == 'login_control_unavailable':
                self.clear()
            elif str(exc).startswith(('game_authentication_failed', 'game_rpc_unauthenticated',
                                      'game_rpc_permission_denied', 'game_rpc_resource_exhausted',
                                      'game_client_update_required', 'game_maintenance')):
                if server in self._sessions:
                    self.discard(server)
                    self.guard.session_event('invalidated', server)
            raise
        finally:
            if auth is not None:
                auth.clear()
