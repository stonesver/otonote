"""Ranking account only. All callers already hold the shared capture lock."""
import time
from contextlib import contextmanager
from dataclasses import replace
from hashlib import sha256

from tools.growth_login import LoginError
from tools.login_guard import LoginGuard, record


class RankingSessions:
    def __init__(self, guard=None):
        self.guard = guard or LoginGuard()
        self._sessions = {}

    def discard(self, server):
        cached = self._sessions.pop(server, None)
        if cached:
            cached[1].clear()

    def clear(self):
        for server in list(self._sessions):
            self.discard(server)

    @contextmanager
    def authorized(self, source, game, host, profile, account, password, sdk_factory, progress,
                   before_read=lambda: None):
        auth = None
        server = game.server_id
        # Store only the game RPC headers and a binding, never the password or SDK access key.
        binding = (host, game.client_version, sha256(account.encode()).digest())
        try:
            with self.guard.locked():
                state = self.guard.check()
                cached = self._sessions.get(server)
                reuse = cached and cached[0] == (binding, state['generation'])
                if reuse:
                    counts = state.setdefault('reuses', {})
                    counts[source] = counts.get(source, 0) + 1
                    record(state, f'reused:{server}', time.time())
                    self.guard.save(state)
            if reuse:
                before_read()
                game.authentication_started = True
                progress('reusing_session')
                auth = list(cached[1])
            else:
                self.discard(server)
                sdk = sdk_factory(replace(profile, version=game.client_version, language=game.server['language']))
                progress('sdk_login')
                identity, generation = self.guard.login(source, sdk, account, password, before_read)
                auth = game.authenticate(identity, sdk.device_id, host, progress)
                identity = None
                self.guard.session_event('created', server)
                self._sessions[server] = ((binding, generation), list(auth))
            account = password = ''
            yield auth
        except LoginError as exc:
            if str(exc) in ('login_paused', 'login_control_unavailable'):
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
