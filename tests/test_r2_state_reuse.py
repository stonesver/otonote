import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import Mock, patch

from tools import r2_state
from tests.test_r2_state import FakePrivateBucket


class EvidenceBucket(FakePrivateBucket):
    def __init__(self):
        super().__init__()
        self.scope = 'account-one/private-state'
        self.etags = {}
        self.list_calls = 0
        self.list_error = None
        self.include_etag = True

    def verification_identity(self):
        return self.scope

    def _etag(self, key):
        return self.etags.get(key, '"' + r2_state.digest(self.objects[key]) + '"')

    def download_file(self, key, target, sha, size):
        super().download_file(key, target, sha, size)
        return {'sha256': sha, 'size': size, 'etag': self._etag(key)} if self.include_etag else None

    def list_verified_objects(self, keys):
        self.list_calls += 1
        if self.list_error:
            raise self.list_error
        return {key: {'size': len(self.objects[key]), 'etag': self._etag(key)}
                for key in keys if key in self.objects}


class StateReuseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'root'
        self.root.mkdir()
        (self.root / 'state').mkdir()
        (self.root / 'state/a').write_bytes(b'alpha')
        (self.root / 'state/b').write_bytes(b'beta')
        self.cache = self.base / 'restore-proof.json'
        self.bucket = EvidenceBucket()
        self.first = r2_state.checkpoint(self.bucket, self.root, 'global', ['state'], 'none')
        shutil.rmtree(self.root / 'state')

    def tearDown(self):
        self.temp.cleanup()

    def restore(self, bucket=None):
        return r2_state.restore(bucket or self.bucket, self.root, 'global', ['state'],
                                verification_cache=self.cache, workers=2)

    def checkpoint(self, **kwargs):
        return r2_state.checkpoint(self.bucket, self.root, 'global', ['state'],
                                   self.first['pointerSha256'], verification_cache=self.cache, **kwargs)

    def mutate_cache(self, action):
        data = json.loads(self.cache.read_bytes())
        action(data)
        self.cache.write_bytes(r2_state.canonical(data))

    def test_changed_checkpoint_reuses_verified_restore_and_only_reads_new_content(self):
        self.restore()
        self.assertEqual(self.cache.stat().st_mode & 0o777, 0o600)
        (self.root / 'state/c').write_bytes(b'new-content')
        self.bucket.verify_calls.clear()
        self.bucket.upload_calls.clear()
        result = self.checkpoint(workers=2)
        self.assertEqual(result['uploaded'], 1)
        self.assertEqual(result['verifiedReuse'], 2)
        self.assertEqual(self.bucket.list_calls, 1)
        self.assertEqual(len(self.bucket.verify_calls), 2)
        self.assertEqual(len(self.bucket.upload_calls), 1)
        self.assertEqual({call[1] for call in self.bucket.verify_calls}, {r2_state.digest(b'new-content')})

    def test_checkpoint_metrics_distinguish_reuse_from_body_checks_and_puts(self):
        self.restore()
        (self.root / 'state/c').write_bytes(b'new-content')
        self.bucket.verify_calls.clear()
        self.bucket.upload_calls.clear()
        with patch.object(r2_state, 'monotonic', side_effect=range(7)):
            result = self.checkpoint(workers=2)
        metrics = result['checkpointMetrics']
        self.assertEqual(metrics['uniqueObjects'], 3)
        self.assertEqual(metrics['uniqueBytes'], 20)
        self.assertEqual(metrics['logicalBytes'], 20)
        self.assertEqual(metrics['verifiedReuseObjects'], 2)
        self.assertEqual(metrics['uploadedBytes'], 11)
        self.assertEqual(metrics['objectVerifyCalls'], len(self.bucket.verify_calls))
        self.assertEqual(metrics['objectPutCalls'], len(self.bucket.upload_calls))
        self.assertEqual(metrics['workers'], 2)
        for key in ('prepareSeconds', 'inventorySeconds', 'reuseLookupSeconds',
                    'transferVerifySeconds', 'sourceVerifySeconds', 'commitSeconds'):
            self.assertEqual(metrics[key], 1)
        self.assertEqual(metrics['totalSeconds'], 6)
        self.assertNotIn(str(self.root), json.dumps(metrics))

    def test_unchanged_checkpoint_metrics_preserve_pointer_and_count_fallback_reads(self):
        self.restore()
        before = self.bucket.objects[r2_state.pointer_key('global')]
        for proof_available in (True, False):
            if not proof_available:
                self.cache.unlink()
            self.bucket.verify_calls.clear()
            self.bucket.upload_calls.clear()
            result = self.checkpoint(workers=2)
            metrics = result['checkpointMetrics']
            self.assertEqual(result['status'], 'unchanged')
            self.assertNotIn('pointerSha256', result)
            self.assertEqual(self.bucket.objects[r2_state.pointer_key('global')], before)
            self.assertEqual(metrics['verifiedReuseObjects'], 2 if proof_available else 0)
            self.assertEqual(metrics['objectVerifyCalls'], 0 if proof_available else 2)
            self.assertEqual(metrics['objectPutCalls'], 0)
            self.assertEqual(metrics['uploadedBytes'], 0)

    def test_missing_cache_or_missing_get_etag_falls_back_to_full_verification(self):
        for missing in ('cache', 'etag'):
            with self.subTest(missing=missing):
                if (self.root / 'state').exists():
                    shutil.rmtree(self.root / 'state')
                self.bucket.include_etag = missing != 'etag'
                self.restore()
                if missing == 'cache':
                    self.cache.unlink()
                self.bucket.verify_calls.clear()
                self.assertEqual(self.checkpoint()['verifiedReuse'], 0)
                self.assertEqual(len(self.bucket.verify_calls), 2)

    def test_unsupported_adapter_preserves_restore_and_checkpoint(self):
        old = FakePrivateBucket()
        old.objects = self.bucket.objects
        self.restore(old)
        self.assertFalse(self.cache.exists())
        r2_state.checkpoint(old, self.root, 'global', ['state'], self.first['pointerSha256'],
                            verification_cache=self.cache)
        self.assertEqual(len(old.verify_calls), 2)

    def test_changed_etag_for_valid_content_forces_body_verification(self):
        self.restore()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        self.bucket.etags[key] = '"different-version"'
        self.bucket.verify_calls.clear()
        self.assertEqual(self.checkpoint()['verifiedReuse'], 1)
        self.assertEqual([c[0] for c in self.bucket.verify_calls], [key])

    def test_damaged_remote_content_never_advances_pointer(self):
        self.restore()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        self.bucket.objects[key] = b'wrong'
        before = self.bucket.objects[r2_state.pointer_key('global')]
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.checkpoint()
        self.assertEqual(self.bucket.objects[r2_state.pointer_key('global')], before)

    def test_missing_remote_object_is_reuploaded_and_fully_verified(self):
        self.restore()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        del self.bucket.objects[key]
        self.bucket.verify_calls.clear()
        result = self.checkpoint()
        self.assertEqual(result['verifiedReuse'], 1)
        self.assertEqual(result['uploaded'], 1)
        self.assertEqual([c[0] for c in self.bucket.verify_calls], [key, key])

    def test_corrupt_or_cross_scope_proof_is_rejected_before_writes(self):
        self.restore()
        original = self.cache.read_bytes()
        mutations = [lambda d: d.update(bucketIdentity='other-bucket'),
                     lambda d: d.update(root='/other/root'),
                     lambda d: d.update(region='jp'),
                     lambda d: d.update(manifestSha256='0' * 64),
                     lambda d: d.update(pointerSha256='0' * 64)]
        for mutate in mutations:
            with self.subTest(mutate=mutate):
                self.cache.write_bytes(original)
                self.mutate_cache(mutate)
                before = dict(self.bucket.objects)
                with self.assertRaises(ValueError):
                    self.checkpoint()
                self.assertEqual(self.bucket.objects, before)
        self.cache.write_bytes(b'{bad-json')
        with self.assertRaises(ValueError):
            self.checkpoint()

    def test_world_readable_and_symlink_proofs_are_rejected(self):
        self.restore()
        self.cache.chmod(0o644)
        with self.assertRaises(ValueError):
            self.checkpoint()
        self.cache.chmod(0o600)
        real = self.cache.with_suffix('.real')
        self.cache.rename(real)
        self.cache.symlink_to(real)
        with self.assertRaises(ValueError):
            self.checkpoint()

    def test_list_error_never_writes_objects_or_advances_pointer(self):
        self.restore()
        (self.root / 'state/c').write_bytes(b'new-content')
        before = dict(self.bucket.objects)
        self.bucket.list_error = OSError('listing unavailable')
        with self.assertRaisesRegex(OSError, 'listing unavailable'):
            self.checkpoint()
        self.assertEqual(self.bucket.objects, before)

    def test_listing_without_etag_or_with_wrong_size_forces_body_read(self):
        self.restore()
        original = self.bucket.list_verified_objects
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        for changed in ({'size': 5}, {'size': 4, 'etag': self.bucket._etag(key)}):
            with self.subTest(listed=changed):
                def listed(keys):
                    result = original(keys)
                    result[key] = changed
                    return result
                self.bucket.list_verified_objects = listed
                self.bucket.verify_calls.clear()
                self.assertEqual(self.checkpoint()['verifiedReuse'], 1)
                self.assertEqual([call[0] for call in self.bucket.verify_calls], [key])

    def test_partial_proof_preserves_full_verification_for_unrecorded_objects(self):
        self.restore()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        self.mutate_cache(lambda d: d['objects'].pop(key))
        self.bucket.verify_calls.clear()
        self.assertEqual(self.checkpoint()['verifiedReuse'], 1)
        self.assertEqual([call[0] for call in self.bucket.verify_calls], [key])

    def test_cache_inside_checkpoint_root_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'outside ROOT'):
            r2_state.restore(self.bucket, self.root, 'global', ['state'],
                             verification_cache=self.root / 'proof.json')

    def test_malformed_object_evidence_fails_closed(self):
        self.restore()
        initial = self.cache.read_bytes()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        for field, value in [('sha256', 'not-a-sha'), ('size', True), ('etag', None)]:
            with self.subTest(field=field):
                self.cache.write_bytes(initial)
                self.mutate_cache(lambda d: d['objects'][key].update({field: value}))
                before = dict(self.bucket.objects)
                with self.assertRaises(ValueError):
                    self.checkpoint()
                self.assertEqual(self.bucket.objects, before)

    def test_restore_failure_does_not_leave_stale_proof(self):
        self.restore()
        shutil.rmtree(self.root / 'state')
        self.bucket.objects[r2_state.object_key(r2_state.digest(b'alpha'))] = b'wrong'
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.restore()
        self.assertFalse(self.cache.exists())

    def test_source_second_hash_and_pointer_cas_are_not_bypassed(self):
        self.restore()
        original = self.bucket.list_verified_objects
        def changed(keys):
            result = original(keys)
            (self.root / 'state/a').write_bytes(b'changed-during-list')
            return result
        self.bucket.list_verified_objects = changed
        before = self.bucket.objects[r2_state.pointer_key('global')]
        with self.assertRaisesRegex(ValueError, 'source changed'):
            self.checkpoint()
        self.assertEqual(self.bucket.objects[r2_state.pointer_key('global')], before)
        self.bucket.list_verified_objects = original
        self.bucket.conflict_at_replace = True
        with self.assertRaisesRegex(ValueError, 'pointer changed'):
            self.checkpoint()
        self.assertEqual(self.bucket.objects[r2_state.pointer_key('global')], before)


class RestorePackTests(unittest.TestCase):
    prefix = 'state/restore-packs/v1/global/'

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / 'root'
        self.data = self.root / 'data'
        self.data.mkdir(parents=True)
        (self.data / 'a').write_bytes(b'alpha')
        os.link(self.data / 'a', self.data / 'hard')
        (self.data / 'copy').write_bytes(b'alpha')
        (self.data / 'b').write_bytes(b'b' * 65536)
        (self.data / 'c').write_bytes(b'')
        (self.data / 'large').write_bytes(b'l' * 65537)
        self.proof = self.root.parent / 'proof'
        self.bucket = EvidenceBucket()
        self.objects = self.bucket.objects
        self.initial = r2_state.checkpoint(self.bucket, self.root, 'global', ['data'], 'none')
        self.baseline = self.initial['pointerSha256']
        self.originals = dict(self.objects)

    def fresh(self, region='global', **kwargs):
        if self.data.exists():
            shutil.rmtree(self.data)
        self.proof.unlink(missing_ok=True)
        self.bucket.download_calls.clear()
        self.bucket.upload_calls.clear()
        return r2_state.restore(self.bucket, self.root, region, ['data'], workers=2,
                                verification_cache=self.proof, small_pack=True, **kwargs)['restoreMetrics']

    def save(self):
        self.bucket.verify_calls.clear()
        return r2_state.checkpoint(self.bucket, self.root, 'global', ['data'], self.baseline,
                                   verification_cache=self.proof)

    def test_cold_and_fresh_retry_separate_pack_from_real_gets(self):
        cold = self.fresh()
        self.assertEqual((cold['downloadedObjects'], cold['packWrittenBytes']), (4, 65541))
        self.assertTrue(self.originals.items() <= self.objects.items())
        before = dict(self.objects)
        warm = self.fresh()
        self.assertEqual((warm['downloadedObjects'], warm['packHits'], warm['packReadBytes']), (1, 3, 65541))
        self.assertEqual((warm['hardlinkedFiles'], warm['copiedFiles']), (1, 1))
        self.assertTrue((self.data / 'hard').samefile(self.data / 'a'))
        self.assertFalse((self.data / 'copy').samefile(self.data / 'a'))
        self.assertEqual(self.objects, before)
        self.assertFalse(self.bucket.upload_calls)
        proof = json.loads(self.proof.read_bytes())
        self.assertEqual(list(proof['objects']), [r2_state.object_key(r2_state.digest(b'l' * 65537))])
        self.assertEqual(self.bucket.list_calls, 0)
        saved = self.save()
        self.assertEqual(saved['status'], 'unchanged')
        self.assertEqual(saved['checkpointMetrics']['priorReadbackReuseObjects'], 3)
        self.assertEqual(self.bucket.list_calls, 1)
        self.assertEqual(self.bucket.verify_calls, [])

    def test_changed_manifest_only_fetches_delta_and_large_objects(self):
        self.fresh()
        (self.data / 'b').write_bytes(b'changed')
        (self.data / 'd').write_bytes(b'new')
        (self.data / 'copy').rename(self.data / 'other')
        self.baseline = self.save()['pointerSha256']
        warm = self.fresh()
        self.assertEqual((warm['packHits'], warm['downloadedObjects']), (2, 3))
        self.assertEqual((self.data / 'b').read_bytes(), b'changed')
        self.assertEqual((self.data / 'd').read_bytes(), b'new')
        self.assertEqual((self.data / 'other').read_bytes(), b'alpha')
        self.assertFalse((self.data / 'copy').exists())
        self.assertFalse(self.bucket.upload_calls)
        self.assertEqual(self.save()['checkpointMetrics']['priorReadbackReuseObjects'], 2)

    def test_missing_broken_or_cross_region_pack_falls_back_before_publish(self):
        self.fresh()
        saved = dict(self.objects)
        index_key = self.prefix + 'base.json'
        for damage in ('missing', 'bad-json', 'wrong-region', 'truncated', 'wrong-member', 'old-manifest'):
            with self.subTest(damage=damage):
                self.objects.update(saved)
                index = json.loads(saved[index_key])
                blob = self.prefix + index['sha256']
                if damage == 'missing':
                    del self.objects[blob]
                elif damage == 'wrong-region':
                    index['region'] = 'jp'
                elif damage == 'old-manifest':
                    index['manifestSha256'] = 'f' * 64
                elif damage == 'truncated':
                    self.objects[blob] = b'bad'
                elif damage == 'wrong-member':
                    fake = self.objects[blob][:-1] + b'x'
                    index['sha256'] = r2_state.digest(fake)
                    self.objects[self.prefix + index['sha256']] = fake
                self.objects[index_key] = b'{' if damage == 'bad-json' else r2_state.canonical(index)
                result = self.fresh()
                self.assertEqual((result['packHits'], result['downloadedObjects']), (0, 4))
                self.assertEqual((self.data / 'b').read_bytes(), b'b' * 65536)
                self.assertEqual(list(self.root.iterdir()), [self.data])

    def test_invalid_primary_object_stops_restore_or_checkpoint_without_switch(self):
        self.fresh()
        key = r2_state.object_key(r2_state.digest(b'alpha'))
        self.objects[key] = b'wrong'
        self.fresh()
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.save()
        self.assertEqual(self.baseline, r2_state.current_sha(self.bucket, 'global'))
        self.objects[r2_state.object_key(r2_state.digest(b'l' * 65537))] = b'bad'
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.fresh()
        self.assertFalse(self.proof.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_missing_get_etag_or_receipt_requires_original_get_at_checkpoint(self):
        for missing in ('etag', 'receipt', 'corrupt', 'scope'):
            with self.subTest(missing=missing):
                self.objects.clear()
                self.objects.update(self.originals)
                self.bucket.include_etag = missing != 'etag'
                self.fresh()
                self.bucket.include_etag = True
                self.assertEqual(self.fresh()['packHits'], 3)
                if missing == 'scope':
                    self.bucket.scope += '-other'
                    self.fresh()
                elif missing in ('receipt', 'corrupt'):
                    key = next(k for k in self.objects if k.startswith('state/restore-readbacks/'))
                    del self.objects[key]
                    if missing == 'corrupt':
                        self.objects[key] = b'{}'
                saved = self.save()
                self.assertEqual(saved['checkpointMetrics']['priorReadbackReuseObjects'], 0)
                self.assertEqual(len(self.bucket.verify_calls), 3)

    def test_fresh_list_still_detects_missing_and_changed_originals(self):
        self.fresh()
        self.fresh()
        self.bucket.etags[r2_state.object_key(r2_state.digest(b'alpha'))] = '"replaced"'
        del self.objects[r2_state.object_key(r2_state.digest(b''))]
        saved = self.save()
        self.assertEqual(saved['checkpointMetrics']['priorReadbackReuseObjects'], 1)
        self.assertEqual((saved['uploaded'], len(self.bucket.verify_calls)), (1, 3))
        self.bucket.list_error = OSError('list failed')
        with self.assertRaisesRegex(OSError, 'list failed'):
            self.save()
        self.bucket.list_error = None
        self.bucket.conflict_at_replace = True
        (self.data / 'new').write_bytes(b'new')
        with self.assertRaisesRegex(ValueError, 'pointer changed'):
            self.save()
        self.assertEqual(self.baseline, r2_state.current_sha(self.bucket, 'global'))

    def test_pack_upload_failure_does_not_break_restore_or_create_index(self):
        with patch.object(self.bucket, 'verify_file', return_value=False):
            self.assertEqual(self.fresh()['packFallbacks'], 1)
        self.assertNotIn(self.prefix + 'base.json', self.objects)
        self.assertEqual((self.data / 'a').read_bytes(), b'alpha')
        self.assertTrue(self.originals.items() <= self.objects.items())

    def test_region_isolated_and_legacy_readers_need_no_pack(self):
        self.fresh()
        r2_state.checkpoint(self.bucket, self.root, 'jp', ['data'], 'none')
        self.assertEqual(self.fresh('jp')['packHits'], 0)
        self.assertEqual(self.fresh('jp')['packHits'], 3)
        self.assertEqual(self.fresh()['packHits'], 3)
        shutil.rmtree(self.data)
        result = r2_state.restore(self.bucket, self.root, 'global', ['data'])
        self.assertEqual(result['restoreMetrics']['downloadedObjects'], 4)


class S3EvidenceTests(unittest.TestCase):
    def streaming_bucket(self, payloads, expected, *, http_transport=False):
        from botocore.response import StreamingBody
        streams = [io.BytesIO(payload) for payload in payloads]
        raw_streams = streams
        if http_transport:
            from urllib3.response import HTTPResponse
            raw_streams = [HTTPResponse(body=stream, headers={'Content-Length': str(len(expected))},
                                       preload_content=False, enforce_content_length=True)
                           for stream in streams]
        client = Mock()
        client.get_object.side_effect = [
            {'Body': StreamingBody(stream, len(expected)), 'ContentLength': len(expected),
             'ETag': '"response-' + str(index) + '"'}
            for index, stream in enumerate(raw_streams)]
        return r2_state.PrivateS3Bucket(client, 'private'), streams

    def test_broken_http_stream_restarts_and_removes_partial_file(self):
        from botocore.exceptions import ResponseStreamingError
        expected = b'complete verified object'
        for succeeds in (True, False):
            for download in (True, False):
                payloads = [expected[:4], expected] if succeeds else [expected[:4]] * 3
                bucket, streams = self.streaming_bucket(payloads, expected, http_transport=True)
                with self.subTest(succeeds=succeeds, download=download), tempfile.TemporaryDirectory() as tmp, \
                     patch('tools.r2_state.sleep'), patch('tools.r2_state.CHUNK', 4):
                    target = Path(tmp) / 'object'
                    def transfer():
                        if download:
                            return bucket.download_file('object', target, r2_state.digest(expected), len(expected))
                        return bucket.verify_file('object', r2_state.digest(expected), len(expected))
                    if succeeds:
                        self.assertTrue(transfer())
                        if download:
                            self.assertEqual(target.read_bytes(), expected)
                    else:
                        with self.assertRaises(ResponseStreamingError):
                            transfer()
                        self.assertFalse(target.exists())
                self.assertEqual(bucket.client.get_object.call_count, len(payloads))
                self.assertTrue(all(stream.closed for stream in streams))

    def test_truncated_stream_restarts_object_and_uses_only_successful_get_evidence(self):
        expected = b'complete verified object'
        for download in (False, True):
            with self.subTest(download=download), tempfile.TemporaryDirectory() as tmp:
                bucket, streams = self.streaming_bucket([expected[:4], expected], expected)
                target = Path(tmp) / 'object'
                with patch('tools.r2_state.sleep'):
                    if download:
                        proof = bucket.download_file('object', target, r2_state.digest(expected), len(expected))
                        self.assertEqual(target.read_bytes(), expected)
                        self.assertEqual(proof['etag'], '"response-1"')
                    else:
                        self.assertTrue(bucket.verify_file('object', r2_state.digest(expected), len(expected)))
                self.assertEqual(bucket.client.get_object.call_count, 2)
                self.assertTrue(all(stream.closed for stream in streams))

    def test_repeated_truncation_stops_after_three_attempts_and_removes_partial_file(self):
        from botocore.exceptions import IncompleteReadError
        expected = b'complete verified object'
        bucket, streams = self.streaming_bucket([expected[:4]] * 3, expected)
        with tempfile.TemporaryDirectory() as tmp, patch('tools.r2_state.sleep'):
            target = Path(tmp) / 'object'
            with self.assertRaises(IncompleteReadError):
                bucket.download_file('object', target, r2_state.digest(expected), len(expected))
            self.assertFalse(target.exists())
        self.assertEqual(bucket.client.get_object.call_count, 3)
        self.assertTrue(all(stream.closed for stream in streams))

    def test_complete_but_corrupt_object_is_not_retried(self):
        expected = b'good'
        bucket, streams = self.streaming_bucket([b'evil'], expected)
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, 'missing or damaged'):
                bucket.download_file('object', Path(tmp) / 'object', r2_state.digest(expected), len(expected))
        self.assertEqual(bucket.client.get_object.call_count, 1)
        self.assertTrue(streams[0].closed)

    def test_bucket_identity_includes_endpoint_and_bucket(self):
        class Client:
            class meta:
                endpoint_url = 'https://account-one.r2.cloudflarestorage.com'
        one = r2_state.PrivateS3Bucket(Client(), 'private')
        two = r2_state.PrivateS3Bucket(Client(), 'other')
        self.assertNotEqual(one.verification_identity(), two.verification_identity())
        initial = one.verification_identity()
        one.client.meta.endpoint_url = 'https://account-two.r2.cloudflarestorage.com'
        self.assertNotEqual(initial, one.verification_identity())

    def test_listing_is_paginated_bounded_and_returns_only_requested_keys(self):
        wanted = {r2_state.object_key('a' * 64), r2_state.object_key('b' * 64)}
        class Client:
            def __init__(self): self.calls = []
            def list_objects_v2(self, **kwargs):
                self.calls.append(kwargs)
                key = sorted(wanted)[len(self.calls) - 1]
                return {'Contents': [{'Key': key, 'Size': 3, 'ETag': '"opaque"'},
                                     {'Key': 'state/objects/not-wanted', 'Size': 2, 'ETag': '"x"'}],
                        'IsTruncated': len(self.calls) == 1, 'NextContinuationToken': 'fixture-next'}
        client = Client()
        result = r2_state.PrivateS3Bucket(client, 'private').list_verified_objects(wanted)
        self.assertEqual(set(result), wanted)
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(client.calls[1]['ContinuationToken'], 'fixture-next')
        self.assertTrue(all(c['MaxKeys'] == 1000 and c['Prefix'] == 'state/objects/' for c in client.calls))

    def test_listing_invalid_pagination_or_page_limit_fails_closed(self):
        class Client:
            def list_objects_v2(self, **kwargs):
                return {'Contents': [], 'IsTruncated': True, 'NextContinuationToken': 'fixture-same'}
        bucket = r2_state.PrivateS3Bucket(Client(), 'private')
        with self.assertRaises(ValueError):
            bucket.list_verified_objects({'state/objects/' + 'a' * 64})
        with patch.object(r2_state, 'MAX_LIST_PAGES', 1):
            with self.assertRaises(ValueError):
                bucket.list_verified_objects({'state/objects/' + 'a' * 64})

    def test_later_page_error_does_not_return_partial_evidence(self):
        key = r2_state.object_key('a' * 64)
        class Client:
            def list_objects_v2(self, **kwargs):
                if kwargs.get('ContinuationToken'):
                    raise OSError('page two failed')
                return {'Contents': [{'Key': key, 'Size': 3, 'ETag': '"opaque"'}],
                        'IsTruncated': True, 'NextContinuationToken': 'fixture-next'}
        with self.assertRaisesRegex(OSError, 'page two failed'):
            r2_state.PrivateS3Bucket(Client(), 'private').list_verified_objects({key})

    def test_listing_missing_etag_does_not_establish_evidence(self):
        key = r2_state.object_key('a' * 64)
        class Client:
            def list_objects_v2(self, **kwargs):
                return {'Contents': [{'Key': key, 'Size': 3}], 'IsTruncated': False}
        self.assertEqual(r2_state.PrivateS3Bucket(Client(), 'private').list_verified_objects({key}), {})

    def test_stream_proof_uses_same_verified_get_and_not_object_metadata(self):
        body = b'verified bytes'
        class Client:
            def __init__(self): self.calls = 0
            def get_object(self, **kwargs):
                self.calls += 1
                return {'Body': io.BytesIO(body), 'ContentLength': len(body), 'ETag': '"get-version"',
                        'Metadata': {'sha256': '0' * 64}}
        client = Client()
        bucket = r2_state.PrivateS3Bucket(client, 'private')
        with tempfile.TemporaryDirectory() as tmp:
            proof = bucket.download_file('state/objects/' + r2_state.digest(body), Path(tmp) / 'file',
                                         r2_state.digest(body), len(body))
        self.assertEqual(client.calls, 1)
        self.assertEqual(proof, {'sha256': r2_state.digest(body), 'size': len(body), 'etag': '"get-version"'})

    def test_stream_missing_etag_restores_without_proof_and_forged_metadata_does_not_validate_bytes(self):
        expected = b'good'
        class Client:
            payload = expected
            def get_object(self, **kwargs):
                return {'Body': io.BytesIO(self.payload), 'ContentLength': len(self.payload),
                        'Metadata': {'sha256': r2_state.digest(expected)}}
        client = Client()
        bucket = r2_state.PrivateS3Bucket(client, 'private')
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(bucket.download_file(r2_state.object_key(r2_state.digest(expected)),
                                                   Path(tmp) / 'good', r2_state.digest(expected), len(expected)))
            self.assertEqual((Path(tmp) / 'good').read_bytes(), expected)
            client.payload = b'evil'
            with self.assertRaisesRegex(ValueError, 'missing or damaged'):
                bucket.download_file(r2_state.object_key(r2_state.digest(expected)), Path(tmp) / 'bad',
                                     r2_state.digest(expected), len(expected))


if __name__ == '__main__':
    unittest.main()
