"""Private dashboard BFF. Credentials and machine endpoints stay on the server."""
import re
import urllib.error
import hmac
import time
import asyncio
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from urllib.parse import quote, urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

from .collector import small_json
from .config import secret, validate_config
from .transport import request_json

STATIC = Path(__file__).parent / 'static'


def create_admin(config, transport=request_json, publication_dispatch=None):
    c = validate_config(config, 'admin')
    preview = c['auth']['mode'] == 'preview'
    proxy_key = None if preview else secret(c['auth']['proxyTokenEnv'])
    if not preview and not c['auth'].get('users'):
        raise ValueError('an explicit administrator allowlist is required')
    sources = {s['id']: s for s in c.get('sources', [])}
    nodes = {n['id']: n for n in c.get('nodes', [])}
    sites = {s['id']: s for s in c.get('sites', [])}
    @asynccontextmanager
    async def lifespan(app):
        async def review_timer():
            from .publications import publish_due, dispatch
            from starlette.concurrency import run_in_threadpool
            attempts = {}
            while True:
                await run_in_threadpool(publish_due, c, transport, attempts, send=publication_dispatch or dispatch)
                await asyncio.sleep(60)
        task = asyncio.create_task(review_timer()) if c.get('publicationReview') and not preview else None
        try:
            yield
        finally:
            if task:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.middleware('http')
    async def boundary(request, call_next):
        if request.headers.get('host') != urlsplit(c['origin']).netloc:
            return JSONResponse({'error': 'host_not_allowed'}, status_code=403)
        actor = 'local-preview'
        if not preview:
            actor = request.headers.get('x-admin-user', '')
            if not hmac.compare_digest(request.headers.get('x-admin-proxy', ''), proxy_key) or actor not in c['auth']['users']:
                return JSONResponse({'error': 'administrator_authentication_required'}, status_code=401)
        request.state.actor = actor
        if request.method not in {'GET', 'HEAD'}:
            if preview:
                return JSONResponse({'error': 'preview_is_read_only'}, status_code=403)
            if request.headers.get('origin') != c['origin'] or request.headers.get('x-ournotes-request') != '1':
                return JSONResponse({'error': 'request_origin_not_allowed'}, status_code=403)
        response = await call_next(request)
        response.headers.update({'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
                                 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
                                 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"})
        return response

    @app.get('/')
    def index():
        return FileResponse(STATIC / 'index.html')

    @app.get('/assets/{name}')
    def asset(name: str):
        if name not in {'admin.css', 'admin.mjs', 'delivery.mjs', 'notices.mjs', 'notice-controls.mjs', 'request.mjs', 'publication-review.mjs'}:
            raise HTTPException(404)
        return FileResponse(STATIC / name, media_type='text/javascript' if name.endswith('mjs') else 'text/css')

    @app.get('/api/config')
    def public_config(request: Request):
        return {'preview': preview, 'publicationReview': bool(c.get('publicationReview')),
                'sites': [{**{k: s[k] for k in ('id', 'name', 'timezone', 'nodes') if k in s},
                           'noticesEnabled': bool(s.get('noticeNode'))} for s in sites.values()],
                'nodes': [{'id': n['id'], 'name': n.get('name', n['id']), 'writable': bool(n.get('writeTokenEnv')) and not preview, 'canPublish': not preview and request.state.actor in n.get('publishUsers', [])} for n in nodes.values()],
                'connection': 'SSH 本地端口转发'}

    def notice_node(site_id):
        node_id = sites.get(site_id, {}).get('noticeNode')
        if not node_id:
            raise HTTPException(404, 'notices are not configured for this site')
        return nodes[node_id]

    @app.get('/api/notices/{site_id}')
    def notices(site_id: str, request: Request):
        node = notice_node(site_id)
        try:
            result = transport(node, '/notices/' + quote(site_id))
            return {**result, 'canWrite': not preview and bool(node.get('writeTokenEnv'))
                    and request.state.actor in node.get('noticeUsers', [])}
        except (OSError, ValueError):
            raise HTTPException(503, 'notices unavailable')

    @app.post('/api/notices/{site_id}')
    async def change_notice(site_id: str, request: Request):
        node = notice_node(site_id)
        if not node.get('writeTokenEnv') or request.state.actor not in node.get('noticeUsers', []):
            raise HTTPException(403, 'notice publication not allowed')
        data = await small_json(request, 65536)
        if 'actor' in data:
            raise HTTPException(400, 'unexpected notice actor')
        from starlette.concurrency import run_in_threadpool
        try:
            return await run_in_threadpool(transport, node, '/notices/' + quote(site_id),
                                         {**data, 'actor': request.state.actor}, True)
        except urllib.error.HTTPError as exc:
            if exc.code in {400, 403, 404, 409, 413}:
                raise HTTPException(exc.code, 'notice rejected')
            raise HTTPException(503, 'notice outcome unknown; reload before retrying')
        except (OSError, ValueError):
            raise HTTPException(503, 'notice outcome unknown; reload before retrying')

    @app.get('/api/growth/{site_id}')
    def growth(site_id: str):
        if site_id not in sites:
            raise HTTPException(400, 'unknown site')
        try:
            return transport(sources[sites[site_id]['source']], '/growth/' + quote(site_id))
        except (OSError, ValueError):
            return {'status': 'unavailable', 'data': None}

    def login_control(site_id, actor, command=None):
        control = sites.get(site_id, {}).get('loginControl')
        if not control:
            if command is not None:
                raise HTTPException(403, 'login control disabled')
            return {'status': 'unconfigured'}
        writable = not preview and actor in control.get('users', [])
        if command is not None and not writable:
            raise HTTPException(403, 'login control read only')
        from tools.login_guard import LoginError, LoginGuard, diagnostics
        guard = LoginGuard(control['directory'])
        try:
            state = (guard.command('status') if command is None else
                     guard.command(command['action'], expected_generation=command['generation']))
            return {'status': 'ok', 'canWrite': writable, 'data': diagnostics(state)}
        except LoginError as exc:
            if str(exc) == 'login_control_changed':
                raise HTTPException(409, 'login control changed')
            if command is not None:
                raise HTTPException(503, 'login control unavailable')
            return {'status': 'unavailable'}

    @app.get('/api/login-control/{site_id}')
    def read_login_control(site_id: str, request: Request):
        return login_control(site_id, request.state.actor)

    @app.post('/api/login-control/{site_id}')
    async def change_login_control(site_id: str, request: Request):
        from starlette.concurrency import run_in_threadpool
        command = await small_json(request)
        if (set(command) != {'action', 'generation'} or command['action'] not in ('pause', 'resume')
                or type(command['generation']) is not int):
            raise HTTPException(400, 'invalid login control action')
        return await run_in_threadpool(login_control, site_id, request.state.actor, command)

    @app.get('/api/nodes/{node_id}')
    def node_state(node_id: str):
        if node_id not in nodes:
            raise HTTPException(404)
        try:
            return {'status': 'ok', 'data': transport(nodes[node_id], '/state')}
        except (OSError, ValueError):
            return {'status': 'unavailable', 'data': None}

    @app.post('/api/nodes/{node_id}/tasks')
    async def submit(node_id: str, request: Request):
        if node_id not in nodes or not nodes[node_id].get('writeTokenEnv'):
            raise HTTPException(403, 'node is read only')
        data = await small_json(request)
        if set(data) not in ({'profile', 'action', 'key'}, {'profile', 'action', 'key', 'candidate'}) or any(not isinstance(v, str) for v in data.values()):
            raise HTTPException(400, 'invalid task')
        if data['action'] not in nodes[node_id].get('capabilities', ['check']) or data['profile'] not in nodes[node_id].get('profiles', []):
            raise HTTPException(403, 'capability not allowed')
        if data['action'] == 'publish':
            if request.state.actor not in nodes[node_id].get('publishUsers', []): raise HTTPException(403, 'publication not allowed')
            if not re.fullmatch('[a-f0-9]{64}', data.get('candidate', '')): raise HTTPException(400, 'candidate required')
        elif 'candidate' in data:
            raise HTTPException(400, 'unexpected candidate')
        from starlette.concurrency import run_in_threadpool
        try:
            return await run_in_threadpool(transport, nodes[node_id], '/tasks', {**data, 'actor': request.state.actor}, True)
        except urllib.error.HTTPError as exc:
            if exc.code in {400, 403, 409}: raise HTTPException(exc.code, 'task rejected')
            raise HTTPException(503, 'submission_unknown_check_task_list')
        except (OSError, ValueError):
            # A timeout is an unknown submission outcome, never an invitation to duplicate it.
            raise HTTPException(503, 'submission_unknown_check_task_list')

    @app.post('/api/nodes/{node_id}/publication-review')
    async def review_publication(node_id: str, request: Request):
        node = nodes.get(node_id)
        if not c.get('publicationReview') or not node or request.state.actor not in node.get('publishUsers', []):
            raise HTTPException(403, 'publication review not allowed')
        from .publications import dispatch, validate_decision, validated_release_keys
        from starlette.concurrency import run_in_threadpool
        try:
            decision = validate_decision(await small_json(request, 4096))
        except ValueError:
            raise HTTPException(400, 'invalid publication decision')
        try:
            state = await run_in_threadpool(transport, node, '/state')
            rows = [profile.get('health', {}).get('publicationReviews', {})
                    for profile in state['profiles'] if profile.get('productionOwner') == 'github-actions-r2']
            candidates = [row.get('regions', {}).get(decision['region']) for row in rows if row.get('status') == 'ready']
            row = next((row for row in candidates if row and row['publication'] == decision['publication'] and row['revision'] == decision['revision']
                       and (row['status'] in ('pending', 'scheduled', 'held') or
                            row['status'] == 'published' and 'items' in row.get('summary', {}))
                       and ('items' not in row.get('summary', {}) or decision.get('target') or decision['action'] in ('process', 'cancel'))
                       ), None)
            if row is None:
                raise HTTPException(409, 'publication review changed or unavailable; reload')
            try:
                validated_release_keys(row, decision['action'], decision.get('target'),
                                       decision.get('confirmEarlyPublish'), decision.get('confirmApprovedUpdates'), time.time())
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            return await run_in_threadpool(publication_dispatch or dispatch, c['publicationReview'], decision)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 422):
                raise HTTPException(502, 'workflow dispatch rejected; check publication configuration')
            raise HTTPException(503, 'submission outcome unknown; check Actions before retrying')
        except (OSError, ValueError, KeyError, TypeError):
            raise HTTPException(503, 'submission outcome unknown; check Actions before retrying')
    return app
