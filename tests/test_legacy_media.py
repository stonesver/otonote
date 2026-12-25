import json
from pathlib import Path
import tempfile
import unittest

from tests.test_r2_content import fixture, sha
from tests.test_r2_shared_media import TrackedBucket, reseal
from tools import legacy_media, publication_review as review, r2_content


class LegacyMediaTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        b = self.bucket = TrackedBucket()
        self.clean, self.old = 'a' * 24, 'b' * 24
        for rid in (self.clean, self.old):
            root = Path(tmp.name) / rid
            pointer = fixture(root, 'jp', rid)
            media = root / 'releases' / rid / 'public/media'
            (media / 'same.webp').write_bytes(b'same')
            (media / 'changed.webp').write_bytes(rid.encode())
            (media / ('moved.webp' if rid == self.clean else 'original.webp')).write_bytes(b'moved')
            (media / 'denied.webp').write_bytes(b'denied')
            reseal(root, rid)
            r2_content.upload_release(b, root, 'jp', shared_media=True)
            value = json.loads(pointer.read_bytes())
            review.grant(b, value, 'jp')
        review.save(b, 'jp', {'schemaVersion': 1, 'region': 'jp', 'revision': 1, 'status': 'published',
                              'releaseId': self.old, 'manifestSha256': value['sha256'], 'summary': {}}, None)
        policy, _ = review.read_revocations(b, 'jp')
        review.save_revocations(b, policy, None, legacyReleases=[self.old], blobs=[sha(b'denied')],
                                releases=['c' * 24], paths=['en/music-charts/chart.json'])

    def test_exact_path_and_content_intersection_is_sealed_once(self):
        before = self.bucket.objects.copy()
        plan = legacy_media.seal(self.bucket, 'jp', self.clean)
        self.assertEqual(before, self.bucket.objects)
        with self.assertRaisesRegex(ValueError, 'missing'):
            legacy_media.verify(self.bucket, 'jp')
        digest = plan['planSha256']
        legacy_media.seal(self.bucket, 'jp', self.clean, expected=digest)
        legacy_media.verify(self.bucket, 'jp')
        key = legacy_media.index_key('jp', digest)
        raw = self.bucket.get(key)[0]
        self.assertEqual(sha(raw), digest)
        index = json.loads(raw)
        self.assertEqual(index['releases'], [self.old])
        for path, data, accepted in [('same', b'same', True), ('denied', b'denied', False),
                                     ('changed', self.old.encode(), False), ('original', b'moved', False),
                                     ('moved', b'moved', False)]:
            pair = sha(f'public/media/{path}.webp\0{sha(data)}'.encode())
            self.assertEqual(pair in index['pairs'], accepted)
        changed = {k for k, v in self.bucket.objects.items() if v != before.get(k)}
        self.assertEqual(changed, {key, 'content/reviews/jp/revoked.json'})
        policy, etag = review.read_revocations(self.bucket, 'jp')
        self.assertEqual(policy['legacyMediaSha256'], digest)
        self.assertEqual(policy['blobs'], [sha(b'denied')])
        self.assertEqual(policy['releases'], ['c' * 24])
        legacy_media.seal(self.bucket, 'jp', self.clean, expected=digest)
        self.assertEqual(review.read_revocations(self.bucket, 'jp')[1], etag)
        self.bucket.objects[key] = b'{}'
        with self.assertRaisesRegex(ValueError, 'damaged'):
            legacy_media.verify(self.bucket, 'jp')

    def test_unconfirmed_or_changed_scope_cannot_write(self):
        before = self.bucket.objects.copy()
        with self.assertRaisesRegex(ValueError, 'changed'):
            legacy_media.seal(self.bucket, 'jp', self.clean, expected='0' * 64)
        with self.assertRaisesRegex(ValueError, 'revoked'):
            legacy_media.seal(self.bucket, 'jp', self.old)
        self.assertEqual(before, self.bucket.objects)
        policy, tag = review.read_revocations(self.bucket, 'jp')
        review.save_revocations(self.bucket, policy, tag, pendingWithdrawal={'id': 'outstanding'})
        with self.assertRaisesRegex(ValueError, 'outstanding'):
            legacy_media.seal(self.bucket, 'jp', self.clean)

    def test_corrupt_or_cross_region_source_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'grant mismatch'):
            legacy_media.media_pairs(self.bucket, 'global', self.clean)
        self.bucket.objects[f'content/releases/{self.old}/manifest.json'] = b'{}'
        with self.assertRaisesRegex(ValueError, 'grant mismatch'):
            legacy_media.seal(self.bucket, 'jp', self.clean)

    def test_index_readback_must_succeed_before_binding(self):
        plan = legacy_media.seal(self.bucket, 'jp', self.clean)
        digest = plan['planSha256']
        self.bucket.put_new(legacy_media.index_key('jp', digest), b'corrupt')
        before = review.read_revocations(self.bucket, 'jp')
        with self.assertRaisesRegex(ValueError, 'readback'):
            legacy_media.seal(self.bucket, 'jp', self.clean, expected=digest)
        self.assertEqual(review.read_revocations(self.bucket, 'jp'), before)
