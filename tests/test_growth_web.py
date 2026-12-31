import http.client
import json
import threading
from tests.login_fixture import login_guard
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from tools.growth_export import extract_growth
from tools.growth_login import LoginError, Profile, SdkIdentity
from tools.growth_web import GrowthGateway, ROOT, diagnostic_error
from tests.test_growth_export import account_response
from tests.test_gacha_history import execution
from tools.gacha_history import extract_history
from tools.game_service_status import GameServiceStatus
from tools.global_game_config import export_source, GLOBAL_SERVERS


class FakeSdk:
    device_id = 'FAKE-DEVICE'
    def __init__(self, profile):
        pass
    def login(self, account, password):
        if password == 'reject':
            raise LoginError('sdk_service_500002', reason='credentials_rejected',
                             diagnostic_message='帳號或密碼錯誤', message_state='original')
        return SdkIdentity('FAKE-UID', 'FAKE-TOKEN')


class FakeGame:
    def __init__(self, server_id='global-hmt'):
        self.server_id = server_id
        self.client_version = '1.0.3'
    def discover(self):
        return 'fake-host'
    def export(self, identity, device, host, progress):
        progress('reading_growth')
        result=extract_growth(account_response())
        result['source']=export_source(self.server_id,self.client_version)
        return result


class FakeHistory(FakeGame):
    def export(self, identity, device, host, progress):
        progress('reading_gacha_history')
        return extract_history(execution(51, 51),server_id=self.server_id,client_version=self.client_version)


class GrowthWebTests(unittest.TestCase):
    def setUp(self):
        self.diagnostics = []
        self.finished = threading.Event()
        def capture(record):
            self.diagnostics.append(record)
            if record['event'] == 'finish':
                self.finished.set()
        self.server = GrowthGateway(Profile('fake'), ['http://127.0.0.1:4342'], guard=login_guard(self), sdk_factory=FakeSdk,
                                    game_factory=FakeGame, history_factory=FakeHistory,
                                    diagnostic_sink=capture)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join()
    def request(self, path='read', method='POST', delta=None, body=None):
        self.finished.clear()
        headers={'Host':'127.0.0.1:4342','Origin':'http://127.0.0.1:4342','Content-Type':'application/json',
                 'X-Growth-Nonce':self.server.nonce}
        headers.update(delta or {})
        if method=='POST' and body is None:
            body=json.dumps({'account':'PRIVATE-EMAIL','password':'PRIVATE-PASSWORD'})
        connection=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=3)
        connection.request(method,ROOT+path,body,headers)
        response=connection.getresponse();result=response.status,dict(response.getheaders()),response.read()
        connection.close()
        if method=='POST' and path in ('read','gacha-history','sync'):
            self.assertTrue(self.finished.wait(1), 'diagnostic finish event missing')
        return result
    def test_batch_reads_use_one_login_per_request_and_isolate_partial_failures(self):
        from tests.test_global_account_reads import Transport
        from tools.arena_personal import ArenaPersonalClient
        from tools.growth_login import GameClient
        transport = Transport()
        self.server.game_factory = GameClient
        self.server.arena_factory = ArenaPersonalClient
        payload = dict(account='PRIVATE', password='PRIVATE-PASSWORD', serverId='global-en',
                       services=['growth', 'gacha', 'arena'], seasonId='1', bandId='1')
        with patch('grpc.secure_channel', side_effect=transport.channel):
            status, headers, data = self.request('sync', body=json.dumps(payload))
            self.assertEqual(status, 200, data)
            self.assertEqual(headers['Cache-Control'], 'no-store')
            self.assertNotIn(b'PRIVATE', data)
            self.assertNotIn(b'FAKE', data)
            self.assertEqual(set(json.loads(data)['results']), set(payload['services']))
            self.assertEqual(json.loads(data)['results']['arena']['rank'], 12)
            with patch('tools.growth_web.read_history', side_effect=LoginError('invalid_gacha_history')):
                status, _, data = self.request('sync', body=json.dumps(payload))
            self.assertEqual(status, 200, data)
            self.assertEqual(set(json.loads(data)['results']), {'growth', 'arena'})
            self.assertEqual(set(json.loads(data)['errors']), {'gacha'})
        self.assertEqual(self.server.guard.read()['counts'], {'web': 2})
        for method in ('PlayerPreLogin', 'PlayerLogin'):
            self.assertEqual(sum(c[1].endswith('/'+method) for c in transport.calls), 2)

    def test_batch_fails_closed_before_credentials(self):
        payload = dict(account='PRIVATE', password='PRIVATE-PASSWORD', serverId='global-hmt', services=['growth'])
        for delta in (dict(services=[]), dict(services=['growth']*2), dict(services=['arena']),
                      dict(services=['bogus']), dict(bandId='1'), dict(serverId='jp')):
            self.assertEqual(self.request('sync', body=json.dumps(payload | delta))[0], 400)
        self.assertEqual(self.request('sync', delta={'X-Growth-Nonce':'bad'}, body=json.dumps(payload))[0], 403)
        self.server.guard.command('pause')
        self.assertEqual(self.request('capabilities', method='GET')[0], 503)
        self.assertEqual(self.request('sync', body=json.dumps(payload))[0], 503)
        self.assertEqual(self.request()[0], 503)
        self.assertEqual(self.server.guard.read()['counts'], {})

    def test_same_origin_reads_return_only_own_snapshot_and_no_stored_session(self):
        status,headers,data=self.request()
        self.assertEqual(status,200);self.assertEqual(headers['Cache-Control'],'no-store')
        self.assertNotIn(b'PRIVATE',data);self.assertNotIn(b'FAKE',data)
        self.assertEqual(json.loads(data)['snapshot']['growth']['tgw']['point'],4000)
        self.assertFalse(hasattr(self.server,'snapshot'))
        self.assertEqual(self.request(path='download',method='GET')[0],404)
    def test_rejects_cross_origin_bad_nonce_and_oversize_without_auth(self):
        with patch.object(FakeSdk,'login') as login:
            for delta in [{'Origin':'https://evil.invalid'},{'Host':'evil.invalid'},
                          {'X-Growth-Nonce':'bad'},{'Sec-Fetch-Site':'cross-site'}]:
                self.assertEqual(self.request(delta=delta)[0],403)
            self.assertEqual(self.request(body='x'*8193)[0],413)
            login.assert_not_called()
    def test_failure_classifies_without_echoing_credentials(self):
        status,_,data=self.request(delta={'X-Request-ID':'a'*32},
                                   body=json.dumps({'account':'PRIVATE','password':'reject'}))
        self.assertEqual(status,422);self.assertNotIn(b'PRIVATE',data)
        self.assertEqual(json.loads(data),{'error':'sdk_service_500002','stage':'sdk_login','reason':'credentials_rejected'})
        self.assertEqual([(row['event'],row['stage']) for row in self.diagnostics],
                         [('start','request'),('stage','discovering'),('stage','sdk_login'),('finish','sdk_login')])
        self.assertEqual({row['requestId'] for row in self.diagnostics}, {'a'*32})
        self.assertEqual(self.diagnostics[-1]['status'],422)
        self.assertEqual(self.diagnostics[-1]['error'],'sdk_service_500002')
        self.assertEqual(self.diagnostics[-1]['reason'],'credentials_rejected')
        self.assertEqual(self.diagnostics[-1]['message'],'帳號或密碼錯誤')
        self.assertEqual(self.diagnostics[-1]['messageState'],'original')
        self.assertNotIn('PRIVATE',json.dumps(self.diagnostics))
        self.assertNotIn('"password": "reject"',json.dumps(self.diagnostics))

    def test_diagnostics_are_bounded_and_scrub_unknown_values(self):
        status,_,_=self.request(delta={'X-Request-ID':'PRIVATE-PASSWORD'})
        self.assertEqual(status,200)
        self.assertEqual(len({row['requestId'] for row in self.diagnostics}),1)
        self.assertRegex(self.diagnostics[0]['requestId'],r'^[0-9a-f]{32}$')
        self.assertEqual(self.diagnostics[-1]['status'],200)
        self.assertEqual(self.diagnostics[-1]['stage'],'reading_growth')
        self.server.diagnostic('b'*32,'growth','finish','PRIVATE-PASSWORD',1,
                               error='PRIVATE-PASSWORD')
        self.assertEqual(self.diagnostics[-1]['stage'],'other')
        self.assertEqual(self.diagnostics[-1]['error'],'other')
        self.server.diagnostic('b'*32,'growth','finish','sdk_login',1,
                               error='sdk_service_500002',reason={'private':'PRIVATE-PASSWORD'})
        self.assertEqual(self.diagnostics[-1]['reason'],'unclassified')
        self.assertEqual(diagnostic_error('game_rpc_deadline_exceeded'),'game_rpc_deadline_exceeded')
        self.assertNotIn('PRIVATE',json.dumps(self.diagnostics))
    def test_global_minute_limit_is_24_starts_and_recovers_after_window(self):
        with patch('tools.growth_web.time.monotonic', return_value=1000):
            self.assertTrue(all(self.server.admit() for _ in range(24)))
            self.assertFalse(self.server.admit())
        with patch('tools.growth_web.time.monotonic', return_value=1061):
            self.assertTrue(self.server.admit())
    def test_capacity_rejects_without_logging_in_and_recovers(self):
        self.server.capacity.acquire();self.server.capacity.acquire()
        try:
            with patch.object(FakeSdk,'login') as login:
                self.assertEqual(self.request()[0],429);login.assert_not_called()
                self.assertEqual(self.diagnostics[-1]['error'],'busy')
                self.assertEqual(self.diagnostics[-1]['stage'],'request')
        finally:
            self.server.capacity.release();self.server.capacity.release()
        self.assertEqual(self.request()[0],200)
    def test_capabilities_are_uncached_and_request_shape_is_strict(self):
        status,headers,data=self.request(path='capabilities',method='GET')
        self.assertEqual(status,200);self.assertEqual(json.loads(data)['nonce'],self.server.nonce)
        self.assertNotIn('Access-Control-Allow-Origin',headers)
        self.assertEqual(self.request(body=json.dumps({'account':'a','password':'b','url':'https://evil.invalid'}))[0],400)

    def test_public_login_state_is_live_even_with_cached_game_status(self):
        self.server.game_status = GameServiceStatus(lambda *_: {'status':'no_maintenance_signal'})
        with patch.object(FakeSdk, 'login') as login:
            for action, expected in [('pause','paused'), ('resume','available')]:
                self.server.guard.command(action)
                data = json.loads(self.request('status', method='GET')[2])
                self.assertEqual(data['loginStatus'], expected)
                self.assertEqual(set(data), {'schemaVersion','servers','checkedAt','validUntil','loginStatus'})
            self.server.guard.path.unlink()
            self.assertEqual(json.loads(self.request('status', method='GET')[2])['loginStatus'], 'unavailable')
            login.assert_not_called()

    def test_maintenance_is_public_but_blocks_both_reads_before_sdk_login(self):
        self.server.game_status = GameServiceStatus(lambda server, version: {
            'status': 'maintenance', 'source': 'official_game_response',
            'maintenance': {'total': True, 'expectedEndAt': '2026-10-18T06:00:00Z'}}, version='1.0.6')
        status, headers, data = self.request('status', method='GET')
        self.assertEqual(status, 200)
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertNotIn('nonce', json.loads(data))
        self.assertEqual(len(json.loads(data)['servers']), 3)
        self.assertEqual(self.request('status', method='GET', delta={'Host':'evil.invalid'})[0],403)
        capabilities = json.loads(self.request('capabilities', method='GET')[2])
        self.assertEqual(capabilities['gameStatus']['status'], 'maintenance')
        with patch.object(FakeSdk, 'login') as login:
            for route in ('read', 'gacha-history'):
                status, headers, data = self.request(route)
                self.assertEqual(status, 503)
                self.assertEqual(headers['Retry-After'], '60')
                self.assertEqual(json.loads(data)['error'], 'game_maintenance')
                self.assertNotIn(b'PRIVATE', data)
            login.assert_not_called()

    def test_public_status_pollers_do_not_queue_behind_a_slow_refresh(self):
        entered, release = threading.Event(), threading.Event()
        now, calls = [100], []
        def observe(server, version):
            calls.append(server)
            entered.set()
            if not release.wait(5):
                raise TimeoutError('test probe not released')
            return {'status': 'maintenance'}
        self.server.game_status = GameServiceStatus(observe, monotonic=lambda: now[0],
                                                   wall_time=lambda: now[0])
        with ThreadPoolExecutor(max_workers=1) as workers:
            for cold in (True, False):
                entered.clear(); release.clear()
                refreshing = workers.submit(self.request, 'status', 'GET')
                try:
                    self.assertTrue(entered.wait(1))
                    # More than the gateway's 16 slots must remain usable while
                    # the first request is still waiting on the public probe.
                    for _ in range(20):
                        status, headers, raw = self.request('status', 'GET')
                        if cold:
                            self.assertEqual(status, 503)
                            self.assertEqual(headers['Retry-After'], '60')
                            self.assertEqual(json.loads(raw)['error'], 'status_refreshing')
                        else:
                            self.assertEqual(status, 200)
                            self.assertEqual(json.loads(raw), previous)
                    self.assertFalse(refreshing.done())
                finally:
                    release.set()
                status, _, raw = refreshing.result(3)
                self.assertEqual(status, 200)
                previous = json.loads(raw)
                now[0] += 61
        self.assertEqual(len(calls), 6)

    def test_history_is_uncached_requires_fresh_login_and_has_no_download_endpoint(self):
        with patch.object(FakeSdk, 'login', wraps=FakeSdk(Profile('fake')).login) as login:
            for _ in range(2):
                status, headers, data = self.request(path='gacha-history')
                self.assertEqual(status, 200)
                self.assertEqual(headers['Cache-Control'], 'no-store')
                self.assertEqual(json.loads(data)['snapshot']['format'], 'otonote-gacha-history')
                self.assertNotIn(b'PRIVATE', data)
                self.assertNotIn(b'FAKE', data)
                self.assertEqual(self.diagnostics[-1]['route'], 'gacha_history')
                self.assertEqual(self.diagnostics[-1]['stage'], 'reading_gacha_history')
            self.assertEqual(login.call_count, 2)
        self.assertEqual(self.request(path='gacha-history', method='GET')[0], 404)
        with patch.object(FakeSdk, 'login') as login:
            self.assertEqual(self.request(path='gacha-history', delta={'Origin':'https://evil.invalid'})[0], 403)
            self.assertEqual(self.request(path='gacha-history', body=json.dumps({'account':'a','password':'b','session':'reuse'}))[0], 400)
            login.assert_not_called()


if __name__=='__main__':
    unittest.main()

    def test_selected_server_controls_capabilities_reads_and_maintenance(self):
        self.server.game_status=GameServiceStatus(lambda sid,version:{'status':'maintenance' if sid=='global-hmt' else 'no_maintenance_signal'},version='1.0.6')
        for server_id in ('global-en','global-kr'):
            status,_,raw=self.request('capabilities?serverId='+server_id,'GET')
            data=json.loads(raw);self.assertEqual(status,200)
            self.assertEqual(data['serverId'],server_id);self.assertEqual(data['authMethods'],['email_password'])
            self.assertEqual(data['gameStatus']['status'],'no_maintenance_signal')
            for path in ('read','gacha-history','sync'):
                status,_,raw=self.request(path,body=json.dumps({'serverId':server_id,'account':'FAKE-ACCOUNT','password':'FAKE-PASSWORD'}))
                self.assertEqual(status,200)
                self.assertEqual(json.loads(raw)['snapshot']['source']['serverId'],server_id)
        self.assertEqual(self.request('read')[0],503)
        for server_id in (None,[],{},'jp','global-other'):
            status,_,_=self.request(body=json.dumps({'serverId':server_id,'account':'FAKE-ACCOUNT','password':'FAKE-PASSWORD'}))
            self.assertEqual(status,400)
        for query in ('serverId=jp','serverId=','serverId=global-en&serverId=global-kr','serverId=global-en&target=bad'):
            self.assertEqual(self.request('capabilities?'+query,'GET')[0],400)
