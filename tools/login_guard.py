"""Host-local admission for the web gateway and ranking worker. No credentials on disk."""
import argparse
import fcntl
import json
import os
import re
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from tools.growth_login import LoginError
from tools.global_game_config import GLOBAL_SERVERS

DEFAULT_DIR = Path('/run/login-control')
SOURCES = ('web', 'event', 'finalize', 'arena', 'population', 'live')
LIMIT = 24  # Share the gateway's rolling minute budget with every SDK caller.
SDK_ERROR = re.compile(r'sdk_(?:service_-?\d{1,10}|http_\d{3}|network_or_tls_error|response_too_large|operation_refused)')
SDK_STOPS = ('sdk_service_800000', 'sdk_http_429', 'rate_limited', 'verification_required')
REASONS = ('initial', 'manual', 'interrupted', *SDK_STOPS)
CHANNEL_ACTIONS = {'pause-web': ('webPaused', True), 'resume-web': ('webPaused', False),
                   'pause-ranking-login': ('rankingPaused', True), 'resume-ranking-login': ('rankingPaused', False)}


def reuse_allowed(state):
    # Only a known SDK rejection permits reads while the global gate is closed.
    return not state['paused'] or state.get('reason') in SDK_STOPS


def login_paused(state, source):
    return state['paused'] or state.get('webPaused' if source == 'web' else 'rankingPaused', False)


def record(state, key, now):
    """Minute aggregates share the guard's atomic write. Never retain individual requests."""
    minute = int(now // 60)
    state.setdefault('metricsSince', int(now))
    history = state.setdefault('minutes', {})
    if str(minute) not in history:
        history = state['minutes'] = {k: v for k, v in history.items() if int(k) > minute - 1440}
    bucket = history.setdefault(str(minute), {})
    bucket[key] = bucket.get(key, 0) + 1


def diagnostics(state):
    now = int(time.time())
    result = {k: state.get(k) for k in ('generation', 'paused', 'changedAt', 'lastSuccessAt', 'metricsSince')}
    result.update(webPaused=state.get('webPaused', False), rankingPaused=state.get('rankingPaused', False),
                  reuseAllowed=reuse_allowed(state))
    result['reason'] = state.get('reason') if state.get('reason') in REASONS else 'unknown'
    result['source'] = state.get('source') if state.get('source') in (*SOURCES, 'operator') else 'unknown'
    result['generatedAt'] = now
    result['actions'] = state.get('actions', [])
    for minutes, label in ((60, 'hour'), (1440, 'day')):
        totals = {}
        for minute, bucket in state.get('minutes', {}).items():
            if now // 60 - minutes < int(minute) <= now // 60:
                for key, value in bucket.items():
                    totals[key] = totals.get(key, 0) + value
        result[label] = {
            'attempts': {source: totals.get(source, 0) for source in SOURCES},
            'successes': totals.get('success', 0),
            'errors': {k: v for k, v in totals.items() if k == 'other' or SDK_ERROR.fullmatch(k)},
            'regions': {server: {kind: totals.get(f'{kind}:{server}', 0)
                                 for kind in ('created', 'reused', 'invalidated')} for server in GLOBAL_SERVERS},
        }
    return result


class LoginGuard:
    def __init__(self, directory=DEFAULT_DIR):
        self.directory = Path(directory)
        self.path = self.directory / 'state.json'

    @contextmanager
    def locked(self, *, read_only=False, wait=True):
        try:
            with (self.directory / 'control.lock').open('r' if read_only else 'a') as lock:
                mode = fcntl.LOCK_SH if read_only else fcntl.LOCK_EX
                fcntl.flock(lock, mode if wait else mode | fcntl.LOCK_NB)
                yield
        except OSError:
            raise LoginError('login_control_unavailable') from None

    def read(self):
        try:
            state = json.loads(self.path.read_bytes())
            if (not isinstance(state, dict) or type(state['paused']) is not bool
                    or type(state.get('webPaused', False)) is not bool
                    or type(state.get('rankingPaused', False)) is not bool
                    or type(state.get('sessionGeneration', 0)) is not int
                    or type(state['generation']) is not int or not isinstance(state['counts'], dict)
                    or not isinstance(state['starts'], list)
                    or any(type(t) not in (float, int) for t in state['starts'])
                    or any(type(value) is not int for value in state['counts'].values())
                    or not isinstance(state.get('reuses', {}), dict)
                    or any(type(value) is not int for value in state.get('reuses', {}).values())):
                raise ValueError
            return state
        except (OSError, ValueError, KeyError):
            raise LoginError('login_control_unavailable') from None

    def save(self, state):
        with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as f:
            try:
                f.write(json.dumps(state, separators=(',', ':')).encode())
                f.flush()
                os.fchmod(f.fileno(), 0o660)
                os.fsync(f.fileno())
                os.replace(f.name, self.path)
                directory = os.open(self.directory, os.O_RDONLY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                Path(f.name).unlink(missing_ok=True)

    def public_status(self):
        # Never queue public polls behind an SDK call or report its in-flight
        # crash marker as a confirmed pause.
        try:
            with (self.directory / 'control.lock').open('r') as lock:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                return 'paused' if login_paused(self.read(), 'web') else 'available'
        except BlockingIOError:
            return 'checking'
        except (OSError, LoginError):
            return 'unavailable'

    def command(self, action, *, expected_generation=None):
        # A dashboard write must not queue behind SDK calls and execute after a browser timeout.
        with self.locked(read_only=action == 'status', wait=expected_generation is None):
            if action == 'init':
                os.chmod(self.directory / 'control.lock', 0o660)
                if self.path.exists():
                    raise LoginError('login_control_already_initialized')
                state = dict(paused=True, generation=0, counts={}, starts=[], reason='initial',
                             metricsSince=int(time.time()))
            else:
                state = self.read()
                if action == 'status':
                    return state
                if action not in ('pause', 'resume', *CHANNEL_ACTIONS):
                    raise ValueError('invalid_login_command')
                if expected_generation is not None and state['generation'] != expected_generation:
                    raise LoginError('login_control_changed')
                if action in CHANNEL_ACTIONS:
                    key, value = CHANNEL_ACTIONS[action]
                    state[key] = value
                else:
                    can_change = state['paused'] if action == 'resume' else reuse_allowed(state)
                    if expected_generation is not None and not can_change:
                        raise LoginError('login_control_changed')
                    if action == 'pause' or state.get('reason') == 'interrupted':
                        state['sessionGeneration'] = state.get('sessionGeneration', 0) + 1
                    state.update(paused=action == 'pause', reason='manual')
                state['generation'] += 1
            now = int(time.time())
            if action not in CHANNEL_ACTIONS:
                state.update(changedAt=now, source='operator')
            state['actions'] = (state.get('actions', []) + [
                {'action': action, 'at': now, 'generation': state['generation']}])[-20:]
            self.save(state)
            return state

    def session_event(self, kind, server):
        with self.locked():
            state = self.read()
            record(state, f'{kind}:{server}', time.time())
            self.save(state)

    def available(self):
        with self.locked():
            return self.check()

    def check(self, source='web'):
        state = self.read()
        if login_paused(state, source):
            raise LoginError('login_paused')
        return state

    def login(self, source, sdk, account, password, before_login=lambda: None):
        # Serialize through the SDK response. A waiting caller must see a trip
        # before it is allowed to submit another password, even across processes.
        if source not in SOURCES:
            raise ValueError('unknown_login_source')
        with self.locked():
            state = self.check(source)
            now = time.time()
            state['starts'] = [t for t in state['starts'] if t > now - 60]
            if len(state['starts']) >= LIMIT:
                raise LoginError('login_budget_exhausted')
            before_login()
            state['starts'].append(now)
            counts = state['counts']
            counts[source] = counts.get(source, 0) + 1
            record(state, source, now)
            # A crash or a failed final write must not leave admission open.
            self.save(dict(state, paused=True, reason='interrupted', source=source, changedAt=int(now)))
            try:
                identity = sdk.login(account, password)
            except LoginError as exc:
                code = str(exc)
                record(state, code if SDK_ERROR.fullmatch(code) else 'other', now)
                reason = getattr(exc, 'reason', None)
                if code in ('sdk_service_800000', 'sdk_http_429') or reason in ('rate_limited', 'verification_required'):
                    state.update(paused=True, reason=reason if reason in ('rate_limited', 'verification_required') else code,
                                 source=source, changedAt=int(time.time()), generation=state['generation'] + 1)
                self.save(state)
                raise
            record(state, 'success', now)
            state['lastSuccessAt'] = int(time.time())
            self.save(state)
            return identity, state.get('sessionGeneration', 0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('init', 'status', 'pause', 'resume', *CHANNEL_ACTIONS))
    parser.add_argument('--directory', type=Path, default=DEFAULT_DIR)
    args = parser.parse_args()
    result = LoginGuard(args.directory).command(args.action)
    result.pop('minutes', None)
    print(json.dumps(result))
