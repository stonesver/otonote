"""Loopback requests with synthetic SDK and game responses only."""
import http.client
import json
import threading
import unittest
from unittest.mock import Mock, patch

from tests.test_arena_personal import response as rank_response
from tests.test_gacha_history import execution
from tests.test_global_account_reads import server_list
from tests.test_growth_export import account_response
from tests.test_growth_web import FakeSdk
from tools.growth_login import GameClient, LoginError, Profile, integer, message
from tools.growth_login_local import LoginServer


class LocalPersonalSyncTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.failure = None
        self.sessions = []

        def rpc(game, host, method, payload=b'', auth=()):
            name = method.split('/')[-1]
            self.calls.append(name)
            if name in ('GetPlayerData', 'History', 'ArenaMyRank'):
                self.assertTrue(auth)
                self.sessions.append(auth)
            if name == self.failure:
                raise LoginError('game_authentication_failed')
            return {
                'GetServerList': server_list(), 'Version': message(1, 'a' * 32),
                'PlayerPreLogin': integer(1, 1),
                'PlayerLogin': message(1, message(1, 'FAKE-PLAYER') + message(2, 'FAKE-CREDENTIAL')),
                'GetPlayerData': account_response(), 'History': execution(51, 51),
                'ArenaMyRank': rank_response(),
            }[name]

        fake_rpc = patch.object(GameClient, 'rpc', rpc)
        fake_rpc.start()
        self.addCleanup(fake_rpc.stop)
        self.sdk = Mock(wraps=FakeSdk(Profile('fake')), device_id='FAKE-DEVICE')
        self.server = LoginServer(Profile('fake'), sdk_factory=lambda profile: self.sdk)
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True).start()
        self.addCleanup(self.server.shutdown)

    def request(self, path, data=None):
        connection = http.client.HTTPConnection(self.server.authority, timeout=3)
        try:
            if data is None:
                connection.request('GET', path)
            else:
                connection.request('POST', path, json.dumps(dict(
                    account='FAKE-ACCOUNT', password='FAKE-PASSWORD', serverId='global-en', **data)),
                    {'Content-Type': 'application/json', 'Origin': self.server.origin,
                     'X-Local-Nonce': self.server.nonce})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def export(self, **data):
        self.assertEqual(self.request('/export', data)[0], 202)
        self.assertTrue(self.server.lock.acquire(timeout=3))
        self.server.lock.release()
        return self.request('/download')

    def test_all_sections_share_one_login_and_clear_credentials(self):
        status, file = self.export(services=['growth', 'gacha', 'arena'], seasonId='6', bandId='1')
        self.assertEqual(status, 200, self.server.state)
        self.sdk.login.assert_called_once()
        self.assertEqual(self.calls, ['GetServerList', 'Version', 'PlayerPreLogin', 'PlayerLogin',
                                      'GetPlayerData', 'History', 'ArenaMyRank'])
        self.assertTrue(all(auth is self.sessions[0] and not auth for auth in self.sessions))
        self.assertEqual(file['format'], 'otonote-personal-sync')
        self.assertEqual(file['schemaVersion'], 1)
        self.assertEqual(file['serverId'], 'global-en')
        results = file['results']
        self.assertEqual({s['source']['serverId'] for s in results.values()}, {'global-en'})
        self.assertEqual(results['growth']['growth']['memberCards'][0]['masterId'], 101)
        self.assertEqual(len(results['gacha']['batches'][0]['prizes']), 2)
        arena = results['arena']
        self.assertEqual((arena['seasonId'], arena['bandId'], arena['rank']), ('6', '1', 12345))
        self.assertEqual(arena['source']['masterVersion'], 'a' * 32)
        self.assertNotRegex(json.dumps([file, self.request('/status')]), 'FAKE|PRIVATE|7654321|987654321')

    def test_subsets_and_legacy_growth(self):
        self.assertEqual(self.export()[1]['format'], 'ournotes-growth-snapshot')
        self.assertEqual(self.export(services=['growth'])[1]['format'], 'ournotes-growth-snapshot')
        self.calls.clear()
        self.assertEqual(set(self.export(services=['gacha'])[1]['results']), {'gacha'})
        self.assertEqual(self.calls[4:], ['History'])
        self.calls.clear()
        file = self.export(services=['arena'], seasonId='4', bandId='2')[1]
        self.assertEqual(file['results']['arena']['status'], 'unranked')
        self.assertEqual(self.calls[4:], ['ArenaMyRank'])

    def test_invalid_selections_rejected_before_login(self):
        for data in [{'services': v} for v in ([], ['arena'], ['growth', 'growth'], ['unknown'], 'gacha')] + [
                dict(services=['arena'], seasonId='0', bandId='1'),
                dict(services=['arena'], seasonId='1', bandId=1),
                dict(services=['growth'], seasonId='1'), dict(services=['gacha'], playerId='2')]:
            with self.subTest(data=data):
                self.assertEqual(self.request('/export', data)[0], 400)
        self.assertEqual(self.calls, [])
        self.sdk.login.assert_not_called()

    def test_failed_batch_never_returns_a_previous_or_partial_file(self):
        self.assertEqual(self.export(services=['gacha'])[0], 200)
        self.failure = 'History'
        self.calls.clear()
        self.assertEqual(self.export(services=['growth', 'gacha', 'arena'], seasonId='6', bandId='1')[0], 404)
        self.assertEqual(self.calls[4:], ['GetPlayerData', 'History'])
        self.assertEqual(self.server.state['failedStage'], 'reading_gacha_history')
        self.assertFalse(self.sessions[-1])
