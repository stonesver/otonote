"""Host-local admission for the web gateway and ranking worker. No credentials on disk."""
import argparse
import fcntl
import json
import os
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from tools.growth_login import LoginError

DEFAULT_DIR = Path('/run/login-control')
SOURCES = ('web', 'event', 'finalize', 'arena', 'population', 'live')
LIMIT = 24  # Share the gateway's rolling minute budget with every SDK caller.


class LoginGuard:
    def __init__(self, directory=DEFAULT_DIR):
        self.directory = Path(directory)
        self.path = self.directory / 'state.json'

    @contextmanager
    def locked(self):
        try:
            with (self.directory / 'control.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                yield
        except OSError:
            raise LoginError('login_control_unavailable') from None

    def read(self):
        try:
            state = json.loads(self.path.read_bytes())
            if (not isinstance(state, dict) or type(state['paused']) is not bool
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

    def command(self, action):
        with self.locked():
            if action == 'init':
                os.chmod(self.directory / 'control.lock', 0o660)
                if self.path.exists():
                    raise LoginError('login_control_already_initialized')
                state = dict(paused=True, generation=0, counts={}, starts=[], reason='initial')
            else:
                state = self.read()
                if action == 'status':
                    return state
                if action not in ('pause', 'resume'):
                    raise ValueError('invalid_login_command')
                state.update(paused=action == 'pause', reason='manual', generation=state['generation'] + 1)
            state.update(changedAt=int(time.time()), source='operator')
            self.save(state)
            return state

    def available(self):
        with self.locked():
            return self.check()

    def check(self):
        state = self.read()
        if state['paused']:
            raise LoginError('login_paused')
        return state

    def login(self, source, sdk, account, password, before_login=lambda: None):
        # Serialize through the SDK response. A waiting caller must see a trip
        # before it is allowed to submit another password, even across processes.
        if source not in SOURCES:
            raise ValueError('unknown_login_source')
        with self.locked():
            state = self.check()
            now = time.time()
            state['starts'] = [t for t in state['starts'] if t > now - 60]
            if len(state['starts']) >= LIMIT:
                raise LoginError('login_budget_exhausted')
            before_login()
            state['starts'].append(now)
            counts = state['counts']
            counts[source] = counts.get(source, 0) + 1
            # A crash or a failed final write must not leave admission open.
            self.save(dict(state, paused=True, reason='interrupted', source=source, changedAt=int(now)))
            try:
                identity = sdk.login(account, password)
            except LoginError as exc:
                code = str(exc)
                reason = getattr(exc, 'reason', None)
                if code in ('sdk_service_800000', 'sdk_http_429') or reason in ('rate_limited', 'verification_required'):
                    state.update(paused=True, reason=reason if reason in ('rate_limited', 'verification_required') else code,
                                 source=source, changedAt=int(time.time()), generation=state['generation'] + 1)
                self.save(state)
                raise
            self.save(state)
            return identity, state['generation']


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('init', 'status', 'pause', 'resume'))
    parser.add_argument('--directory', type=Path, default=DEFAULT_DIR)
    args = parser.parse_args()
    print(json.dumps(LoginGuard(args.directory).command(args.action)))
