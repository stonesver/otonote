import io
import json
import secrets
import unittest
from contextlib import redirect_stderr
from unittest.mock import Mock, patch

from tools.cf_purge import purge_files


class PurgeTests(unittest.TestCase):
    def setUp(self):
        self.token = secrets.token_urlsafe(24)

    def test_exact_batches_use_only_the_configured_origin_and_zone(self):
        zone = 'a' * 32
        env = {'CF_ZONE_ID': zone, 'CF_PURGE_API_TOKEN': self.token, 'CF_PUBLIC_ORIGIN': 'https://example.org'}
        paths = [f"/content/releases/{'b'*24}/en/story-text/{i}.json" for i in range(61)]
        def reply(*args, **kwargs):
            response = io.BytesIO(b'{"success":true}')
            response.status = 200
            return response
        send = Mock(side_effect=reply)
        with patch.dict('os.environ', env, clear=True), redirect_stderr(io.StringIO()) as output:
            purge_files(paths, send=send)
        batches = []
        for call in send.call_args_list:
            req = call.args[0]
            self.assertEqual(req.get_method(), 'POST')
            self.assertEqual(req.full_url, f'https://api.cloudflare.com/client/v4/zones/{zone}/purge_cache')
            self.assertEqual(req.get_header('Authorization'), 'Bearer ' + self.token)
            data = json.loads(req.data)
            self.assertEqual(set(data), {'files'})
            batches.append(data['files'])
        self.assertEqual([len(b) for b in batches], [30, 30, 1])
        self.assertEqual(sum(batches, []), ['https://example.org' + p for p in paths])
        self.assertNotIn(self.token, output.getvalue())

    def test_rejects_empty_broad_and_non_public_requests_even_without_credentials(self):
        send = Mock()
        with patch.dict('os.environ', {}, clear=True):
            for value in ([], {'purge_everything': True}, ['purge_everything'], ['//example.org/file']):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    purge_files(value, send=send)
        send.assert_not_called()

    def test_unsuccessful_purge_stops_remaining_batches(self):
        response = io.BytesIO(b'{"success":false}')
        response.status = 200
        send = Mock(return_value=response)
        with patch.dict('os.environ', {'CF_ZONE_ID':'a'*32, 'CF_PURGE_API_TOKEN':self.token}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'exact cache purge failed'):
                purge_files([f"/content/releases/{'b'*24}/en/{i}.json" for i in range(31)], send=send)
        send.assert_called_once()

    def test_missing_either_credential_skips_and_preserves_stdout(self):
        for env in ({'CF_ZONE_ID': 'a'*32}, {'CF_PURGE_API_TOKEN': self.token}):
            send = Mock()
            with patch.dict('os.environ', env, clear=True), redirect_stderr(io.StringIO()) as output:
                purge_files([f"/content/releases/{'b'*24}/manifest.json"], send=send)
            send.assert_not_called()
            self.assertIn('skipped', output.getvalue())
            self.assertNotIn(self.token, output.getvalue())
