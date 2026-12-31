"""Same-origin, memory-only gateway for the website's account growth import.

Run behind the supplied HTTPS reverse proxy. Never expose the development
login UI or its shared snapshot/status endpoints as a multi-user service.
"""
from __future__ import annotations

import argparse
import json
import re
import secrets
import threading
import time
from collections import deque
from datetime import datetime, timezone
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from tools.growth_export import ExportError
from tools.growth_login import GameClient, LoginError, Profile, SdkClient
from tools.gacha_history import GachaHistoryClient, HISTORY_METHOD, read_history
from tools.login_guard import LIMIT as MAX_LOGIN_STARTS_PER_MINUTE, LoginGuard
from tools.arena_personal import ArenaPersonalClient, arena_scope
from tools.game_service_status import GameServiceStatus
from tools.global_game_config import GLOBAL_SERVERS

ROOT = '/api/growth-export/'
DIAGNOSTIC_STAGES = frozenset({
    'request', 'discovering', 'sdk_login', 'checking_existing_account',
    'game_login', 'reading_growth', 'reading_gacha_history', 'reading_arena_rank',
})
DIAGNOSTIC_ERRORS = frozenset({
    'login_paused', 'login_control_unavailable', 'login_budget_exhausted',
    'origin_refused', 'not_found', 'invalid_request', 'request_too_large',
    'busy', 'rate_limited', 'upstream_unavailable', 'invalid_sdk_profile',
    'game_maintenance', 'game_client_update_required', 'invalid_client_version',
    'unsupported_game_server', 'selected_server_not_unique',
    'unsupported_sdk_profile', 'invalid_auth_response',
    'sdk_parameter_override_refused', 'sdk_operation_refused',
    'sdk_response_too_large', 'sdk_network_or_tls_error',
    'invalid_sdk_response', 'invalid_account_input', 'invalid_password_input',
    'invalid_rsa_key', 'sdk_rsa_encryption_failed', 'invalid_game_text',
    'game_target_refused', 'game_authentication_failed',
    'unexpected_game_server', 'tw_server_not_unique',
    'no_existing_role_in_selected_server', 'unexpected_new_role_response',
    'response_too_large', 'truncated_varint', 'varint_overflow',
    'too_many_fields', 'invalid_field_number', 'truncated_field',
    'unsupported_wire_type', 'ambiguous_or_invalid_growth_field',
    'growth_integer_out_of_range', 'missing_public_master_id',
    'expected_one_uncompressed_grpc_frame', 'invalid_player_data',
    'expected_exactly_one_player_data', 'invalid_growth_message',
    'too_many_growth_records', 'duplicate_tgw_message',
    'duplicate_public_master_id', 'invalid_history_field',
    'missing_history_prize_id', 'invalid_history_collection',
    'too_many_history_records', 'unsupported_history_response',
    'invalid_arena_personal_scope', 'invalid_arena_personal_response',
    'missing_history_pool_id', 'invalid_history_prize', 'empty_history_batch',
})
DIAGNOSTIC_REASONS = frozenset({
    'credentials_rejected', 'account_not_found', 'verification_required', 'rate_limited',
})
GRPC_ERROR_CODES = frozenset({
    'cancelled', 'unknown', 'invalid_argument', 'deadline_exceeded', 'not_found',
    'already_exists', 'permission_denied', 'resource_exhausted',
    'failed_precondition', 'aborted', 'out_of_range', 'unimplemented',
    'internal', 'unavailable', 'data_loss', 'unauthenticated',
})


def diagnostic_error(value):
    """Only emit codes produced by this gateway, never exception text."""
    if not isinstance(value, str):
        return 'other'
    if value in DIAGNOSTIC_ERRORS:
        return value
    if re.fullmatch(r'sdk_service_-?[0-9]{1,10}|sdk_http_[0-9]{3}', value):
        return value
    if value.startswith('game_rpc_') and value[9:] in GRPC_ERROR_CODES:
        return value
    if value.startswith('invalid_game_response_field_'):
        return 'invalid_game_response_field'
    return 'other'


def diagnostic_request_id(value):
    return value if isinstance(value, str) and re.fullmatch(r'[0-9a-f]{32}', value) else secrets.token_hex(16)


def read_selected(game, host, identity, device, services, arena, progress):
    """One region and game authentication per request. Keep partial read results."""
    results, errors = {}, {}
    auth = game.authenticate(identity, device, host, progress)
    try:
        for service in services:
            try:
                if service == 'growth':
                    value = game.read_growth(host, auth, progress)
                elif service == 'gacha':
                    value = read_history(game, host, auth, progress)
                else:
                    value = game.read_rank(host, auth, *arena, progress)
                results[service] = value
            except (LoginError, ExportError) as exc:
                code = diagnostic_error(str(exc))
                errors[service] = code
                if code.startswith(('game_', 'sdk_')):
                    break
        if not results and errors:
            raise LoginError(next(iter(errors.values())))
        return {'results': results, 'errors': errors}
    finally:
        auth.clear()


class GrowthGateway(ThreadingHTTPServer):

    daemon_threads = True

    def __init__(self, profile, origins, port=0, sdk_factory=SdkClient, game_factory=GameClient,
                 history_factory=GachaHistoryClient, diagnostic_sink=None, game_status=None,
                 arena_factory=ArenaPersonalClient, guard=None):
        self.guard = guard or LoginGuard()
        self.origins = set(origins)
        if not self.origins:
            raise ValueError('at_least_one_origin_required')
        self.hosts = set()
        for origin in self.origins:
            p = urlsplit(origin)
            if (p.scheme not in ('http', 'https') or not p.hostname or p.path or p.query
                    or p.fragment or p.username or p.password
                    or (p.scheme == 'http' and p.hostname not in ('127.0.0.1', 'localhost'))):
                raise ValueError('invalid_origin')
            self.hosts.add(p.netloc)
        self.profile, self.sdk_factory, self.game_factory = profile, sdk_factory, game_factory
        self.history_factory = history_factory
        self.arena_factory = arena_factory
        self.game_status = game_status
        self.nonce = secrets.token_urlsafe(32)
        self.capacity = threading.BoundedSemaphore(2)
        self.connections = threading.BoundedSemaphore(16)
        self.rate_lock, self.starts = threading.Lock(), deque()
        self.diagnostic_lock = threading.Lock()
        self.diagnostic_sink = diagnostic_sink or (lambda record: print(json.dumps(record, separators=(',', ':')), flush=True))
        super().__init__(('127.0.0.1', port), Handler)

    def diagnostic(self, request_id, route, event, stage, elapsed_ms, *, status=None, error=None,
                   reason=None, message=None, message_state=None):
        record = {'time': datetime.now(timezone.utc).isoformat(timespec='milliseconds'),
                  'requestId': request_id, 'route': route, 'event': event,
                  'stage': stage if isinstance(stage, str) and stage in DIAGNOSTIC_STAGES else 'other',
                  'elapsedMs': elapsed_ms}
        if status is not None:
            record['status'] = status
        if error is not None:
            record['error'] = diagnostic_error(error)
            if record['error'].startswith('sdk_service_'):
                record['reason'] = (reason if isinstance(reason, str) and reason in DIAGNOSTIC_REASONS
                                    else 'unclassified')
                if message_state in ('original', 'redacted', 'omitted', 'missing'):
                    record['messageState'] = message_state
                    if (message_state in ('original', 'redacted') and isinstance(message, str)
                            and 0 < len(message) <= 200 and not any(ord(c) < 32 for c in message)):
                        record['message'] = message
        try:
            with self.diagnostic_lock:
                self.diagnostic_sink(record)
        except Exception:
            pass  # Logging must never change a login result.

    def process_request(self, request, address):
        if not self.connections.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.connections.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.connections.release()

    def handle_error(self, request, client_address):
        pass  # No tracebacks or request objects in production logs.

    def admit(self):
        with self.rate_lock:
            now = time.monotonic()
            while self.starts and self.starts[0] < now - 60:
                self.starts.popleft()
            if len(self.starts) >= MAX_LOGIN_STARTS_PER_MINUTE:
                return False
            self.starts.append(now)
            return True

    def read_growth(self, account, password, *, history=False, progress_callback=None,
                    failure_callback=None, server_id='global-hmt', arena=None, services=None):
        stage = 'discovering'
        def progress(value):
            nonlocal stage
            stage = value
            if progress_callback:
                progress_callback(value)
        try:
            if server_id not in GLOBAL_SERVERS:
                raise LoginError('unsupported_game_server')
            if getattr(self, 'game_status', None) is not None:
                observation = self.game_status.server(server_id)
                if observation.get('status') == 'maintenance':
                    return 503, {'error': 'game_maintenance', 'gameStatus': observation,
                                 'stage': stage}
            self.guard.available()
            progress(stage)
            if arena is not None:
                arena_scope(*arena)
            factory = self.arena_factory if arena is not None else self.history_factory if history else self.game_factory
            game = factory(server_id=server_id)
            if services and 'gacha' in services:
                game.read_methods = game.read_methods | {HISTORY_METHOD}
            host = game.discover()
            progress('sdk_login')
            sdk = self.sdk_factory(replace(self.profile, version=game.client_version,
                                           language=GLOBAL_SERVERS[server_id]['language']))
            identity, _ = self.guard.login('web', sdk, account, password)
            account = password = ''
            if services:
                return 200, read_selected(game, host, identity, sdk.device_id, services, arena, progress)
            snapshot = (game.export_rank(identity, sdk.device_id, host, *arena, progress=progress)
                        if arena is not None else game.export(identity, sdk.device_id, host, progress))
            return 200, {'snapshot': snapshot}
        except (LoginError, ExportError) as exc:
            if failure_callback:
                failure_callback(exc)
            if str(exc) in ('login_paused', 'login_control_unavailable'):
                return 503, {'error': str(exc), 'stage': stage}
            if str(exc) == 'login_budget_exhausted':
                return 429, {'error': str(exc), 'stage': stage, 'reason': 'rate_limited'}
            return (503 if str(exc) == 'game_maintenance' else 422), {
                'error': str(exc), 'stage': stage, 'reason': getattr(exc, 'reason', None)}
        except Exception:
            return 502, {'error': 'upstream_unavailable', 'stage': stage}
        finally:
            account = password = ''
            identity = sdk = game = None


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, *args):
        pass

    def reply(self, status, payload):
        if hasattr(self, '_diagnostic'):
            self._diagnostic['status'] = status
            self._diagnostic['error'] = payload.get('error')
            self._diagnostic['reason'] = payload.get('reason')
        data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        if status in (429, 503):
            self.send_header('Retry-After', '60')
        self.end_headers()
        self.wfile.write(data)

    def valid_source(self):
        return (self.headers.get('Host') in self.server.hosts
                and self.headers.get('Sec-Fetch-Site') not in ('cross-site', 'same-site'))

    def do_GET(self):
        if not self.valid_source():
            return self.reply(403, {'error': 'origin_refused'})
        parsed = urlsplit(self.path)
        path = parsed.path.rstrip('/')
        if path == ROOT + 'status':
            if self.server.game_status is None:
                return self.reply(503, {'error': 'status_not_configured'})
            snapshot = self.server.game_status.snapshot(wait=False)
            if snapshot is None:
                return self.reply(503, {'error': 'status_refreshing'})
            return self.reply(200, {**snapshot, 'loginStatus': self.server.guard.public_status()})
        if path != ROOT + 'capabilities':
            return self.reply(404, {'error': 'not_found'})
        query = parse_qs(parsed.query, keep_blank_values=True)
        server_id = query.get('serverId', ['global-hmt'])[0]
        if (set(query) - {'serverId'} or len(query.get('serverId', ['global-hmt'])) != 1
                or server_id not in GLOBAL_SERVERS):
            return self.reply(400, {'error': 'unsupported_game_server'})
        try:
            self.server.guard.available()
        except LoginError as exc:
            code = 'login_paused' if str(exc) == 'login_paused' else 'login_control_unavailable'
            return self.reply(503, {'enabled': False, 'error': code})
        result = {'enabled': True, 'batchSync': True, 'region': 'global', 'serverId': server_id,
                  'servers': list(GLOBAL_SERVERS), 'nonce': self.server.nonce,
                  'gachaHistory': True, 'arenaPersonal': True, 'authMethods': ['email_password']}
        if self.server.game_status is not None:
            result['gameStatus'] = self.server.game_status.server(server_id)
        return self.reply(200, result)

    def do_POST(self):
        path = self.path.rstrip('/')
        route = {ROOT + 'sync': 'sync', ROOT + 'read': 'growth', ROOT + 'gacha-history': 'gacha_history', ROOT + 'arena-rank': 'arena_rank'}.get(path)
        if route is None:
            return self.reply(404, {'error': 'not_found'})
        request_id = diagnostic_request_id(self.headers.get('X-Request-ID'))
        started = time.monotonic()
        self._diagnostic = {'stage': 'request', 'status': None, 'error': None, 'reason': None,
                            'message': None, 'message_state': None}
        def elapsed():
            return max(0, round((time.monotonic() - started) * 1000))
        def progress(stage):
            self._diagnostic['stage'] = stage
            self.server.diagnostic(request_id, route, 'stage', stage, elapsed())
        def failure(exc):
            self._diagnostic['message'] = getattr(exc, 'diagnostic_message', None)
            self._diagnostic['message_state'] = getattr(exc, 'message_state', None)
        self.server.diagnostic(request_id, route, 'start', 'request', 0)
        try:
            return self._post_with_diagnostics(path, progress, failure)
        finally:
            self.server.diagnostic(request_id, route, 'finish', self._diagnostic['stage'], elapsed(),
                                   status=self._diagnostic['status'], error=self._diagnostic['error'],
                                   reason=self._diagnostic['reason'], message=self._diagnostic['message'],
                                   message_state=self._diagnostic['message_state'])

    def _post_with_diagnostics(self, path, progress, failure):
        if (not self.valid_source() or self.headers.get('Origin') not in self.server.origins
                or self.headers.get('X-Growth-Nonce') != self.server.nonce):
            return self.reply(403, {'error': 'origin_refused'})
        if (self.headers.get('Content-Type') != 'application/json'
                or self.headers.get('Transfer-Encoding') or len(self.headers.get_all('Content-Length', [])) != 1):
            return self.reply(400, {'error': 'invalid_request'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 8192:
                return self.reply(413, {'error': 'request_too_large'})
            body = json.loads(self.rfile.read(size))
            allowed = ({'account', 'password', 'serverId', 'seasonId', 'bandId'},) if path == ROOT + 'arena-rank' else ({'account', 'password'}, {'account', 'password', 'serverId'})
            services = None
            if path == ROOT + 'sync':
                services = body.get('services') if isinstance(body, dict) else None
                if (not isinstance(services, list) or not 1 <= len(services) <= 3
                        or any(k not in ('growth', 'gacha', 'arena') for k in services)
                        or len(set(services)) != len(services)):
                    return self.reply(400, {'error': 'invalid_request'})
                scope = {'seasonId', 'bandId'} if 'arena' in services else set()
                allowed = ({'account', 'password', 'serverId', 'services'} | scope,)
            if (not isinstance(body, dict) or set(body) not in allowed
                    or not isinstance(body.get('serverId', 'global-hmt'), str)
                    or body.get('serverId', 'global-hmt') not in GLOBAL_SERVERS
                    or not isinstance(body['account'], str) or not 1 <= len(body['account'].strip()) <= 320
                    or not isinstance(body['password'], str) or not 1 <= len(body['password'].encode()) <= 4096):
                return self.reply(400, {'error': 'invalid_request'})
            if 'seasonId' in body:
                arena_scope(body['seasonId'], body['bandId'])
        except (ValueError, OSError, LoginError):
            return self.reply(400, {'error': 'invalid_request'})
        if not self.server.capacity.acquire(blocking=False):
            return self.reply(429, {'error': 'busy'})
        try:
            if not self.server.admit():
                return self.reply(429, {'error': 'rate_limited'})
            account, password = body.pop('account'), body.pop('password')
            server_id = body.pop('serverId', 'global-hmt')
            arena = (body.pop('seasonId'), body.pop('bandId')) if 'seasonId' in body else None
            body.clear()
            status, result = self.server.read_growth(
                account, password, history=path == ROOT + 'gacha-history',
                progress_callback=progress, failure_callback=failure, server_id=server_id, arena=arena, services=services)
            account = password = ''
            self.reply(status, result)
        finally:
            account = password = ''
            body.clear()
            self.server.capacity.release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sdk-resources', type=Path, required=True)
    parser.add_argument('--origin', action='append', required=True)
    parser.add_argument('--port', type=int, default=18765)
    args = parser.parse_args()
    server = GrowthGateway(Profile.from_resources(args.sdk_resources), args.origin, args.port,
                           game_status=GameServiceStatus(), guard=LoginGuard())
    print('Growth gateway listening on loopback port ' + str(server.server_port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
