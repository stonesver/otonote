import base64
import hashlib
import json
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from io import BytesIO
from email.message import Message

from tools.publish_arena_band_icons import publish, canonical, verify_public
from tools.r2_content import S3Bucket


class Bucket:
    def __init__(self):
        self.objects = {}

    def put_new(self, key, raw, **kwargs):
        self.objects.setdefault(key, raw)

    def get(self, key):
        return (self.objects[key], 'etag') if key in self.objects else None

    def list_identities(self, prefix):
        return {key for key in self.objects if key.startswith(prefix)}


class ArenaBandIconTests(unittest.TestCase):
    def test_static_inventory_accepts_public_files_only_under_versioned_prefix(self):
        client = Mock()
        bucket = S3Bucket(client, 'assets')
        version = 'b' * 24
        prefix = f'content/static/{version}/'
        key = prefix + 'public/images/filter-bands/band-1.png'
        item = {'Key': key, 'ETag': 'etag', 'Size': 20}
        client.list_objects_v2.return_value = {'Contents': [item]}
        self.assertEqual(bucket.list_identities(prefix), {key: (20, 'etag')})
        client.list_objects_v2.assert_called_once_with(Bucket='assets', Prefix=prefix, MaxKeys=1000)
        client.reset_mock()
        for invalid in ('content/static/', 'content/static/bad/', f'content/access/{version}/',
                        f'content/reviews/{version}/'):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'namespace'):
                bucket.list_identities(invalid)
        client.list_objects_v2.assert_not_called()
        item['Key'] = prefix + 'public/../private'
        with self.assertRaisesRegex(ValueError, 'unsafe public content path'):
            bucket.list_identities(prefix)

    def test_checked_in_release_identity_matches_published_manifest(self):
        inventory = json.loads((Path(__file__).resolve().parents[1] / 'site/src/lib/arena-band-icons.json').read_text())
        manifest = canonical({'schemaVersion': 1, 'kind': 'arena-band-icons', 'files': inventory['files']})
        self.assertEqual(hashlib.sha256(manifest).hexdigest()[:24], inventory['releaseId'])

    def fixture(self):
        files = {f'public/images/filter-bands/band-{i}.png': f'badge-{i}'.encode() for i in range(1, 6)}
        hashes = {key: hashlib.sha256(raw).hexdigest() for key, raw in files.items()}
        manifest = canonical({'schemaVersion': 1, 'kind': 'arena-band-icons', 'files': hashes})
        return {key: base64.b64encode(raw).decode() for key, raw in files.items()}, {
            'releaseId': hashlib.sha256(manifest).hexdigest()[:24], 'files': hashes}

    def test_all_bytes_are_reviewed_before_any_remote_write(self):
        payload, inventory = self.fixture()
        payload[next(reversed(payload))] = base64.b64encode(b'wrong').decode()
        bucket = Bucket()
        with self.assertRaises(ValueError):
            publish(bucket, payload, inventory)
        self.assertEqual(bucket.objects, {})

    def test_conditional_upload_readback_and_no_pointer_writes(self):
        payload, inventory = self.fixture()
        bucket = Bucket()
        self.assertEqual(publish(bucket, payload, inventory)['verifiedObjects'], 6)
        identifier = inventory['releaseId']
        access = f'content/access/static/{identifier}.json'
        prefix = f'content/static/{identifier}/'
        manifest = bucket.objects[prefix + 'manifest.json']
        self.assertEqual(json.loads(bucket.objects[access]), {
            'schemaVersion': 1, 'kind': 'static-asset', 'releaseId': identifier,
            'manifestSha256': hashlib.sha256(manifest).hexdigest(),
        })
        expected_paths = {prefix + key for key in payload} | {access, prefix + 'manifest.json'}
        self.assertEqual(set(bucket.objects), expected_paths)
        before = dict(bucket.objects)
        publish(bucket, None, inventory)
        self.assertEqual(bucket.objects, before)
        bucket.objects[next(iter(bucket.objects))] = b'conflicting remote bytes'
        with self.assertRaises(ValueError):
            publish(bucket, payload, inventory)

    def test_backfill_rejects_extra_objects_before_grant(self):
        payload, inventory = self.fixture()
        bucket = Bucket()
        publish(bucket, payload, inventory)
        identifier = inventory['releaseId']
        access = f'content/access/static/{identifier}.json'
        del bucket.objects[access]
        bucket.objects[f'content/static/{identifier}/public/other.png'] = b'other'
        with self.assertRaises(ValueError):
            publish(bucket, None, inventory)
        self.assertNotIn(access, bucket.objects)

    def test_public_verification_requires_expected_bytes_and_immutable_caching(self):
        payload, inventory = self.fixture()
        response_headers = {'Cache-Control': 'public, max-age=31536000, immutable'}

        def serve(request, timeout):
            self.assertEqual(request.get_header('User-agent'), 'OurNotes-Release-Verification/1.0')
            url = request.full_url
            prefix = f"https://example.invalid/content/static/{inventory['releaseId']}/"
            self.assertTrue(url.startswith(prefix))
            name = url.removeprefix(prefix)
            response = BytesIO(base64.b64decode(payload[name]))
            response.status = 200
            response.geturl = lambda: url
            response.headers = Message()
            response.headers['Content-Type'] = 'image/png'
            for header, value in response_headers.items():
                response.headers[header] = value
            return response
        with patch('tools.publish_arena_band_icons.urlopen', side_effect=serve) as request:
            self.assertEqual(verify_public('https://example.invalid', inventory), 5)
            self.assertEqual(request.call_count, 5)
            for cache_headers in [{}, {'Cache-Control': 'public, max-age=31536000'},
                                  {**response_headers, 'CDN-Cache-Control': 'public, no-store'}]:
                with self.subTest(cache_headers=cache_headers):
                    with patch.dict(response_headers, cache_headers, clear=True), self.assertRaises(ValueError):
                        verify_public('https://example.invalid', inventory)
            payload[next(iter(payload))] = base64.b64encode(b'wrong')
            with self.assertRaises(ValueError):
                verify_public('https://example.invalid', inventory)

    def test_unreviewed_path_is_rejected(self):
        payload, inventory = self.fixture()
        payload['current.json'] = base64.b64encode(b'{}').decode()
        with self.assertRaises(ValueError):
            publish(Bucket(), payload, inventory)
