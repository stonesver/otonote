import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from tests.test_r2_content import fixture, sha
from tests.test_r2_shared_media import TrackedBucket, reseal
from tools import epoch_retirement as retirement, publication_review as review, r2_content


class EpochRetirementTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        b = self.bucket = TrackedBucket()
        b.client, b.bucket = Mock(), 'public'
        self.epoch, self.older = 'a' * 24, 'f' * 24
        b.put_new('content/reviews/jp/visibility.json',
                  r2_content.canonical({'epoch': self.epoch, 'previousEpoch': self.older}))
        for name, token, extra in [('a', self.epoch, b'current'), ('b', self.epoch, b'previous'),
                                   ('c', self.older, b'covered'), ('d', None, b'private'),
                                   ('e', self.older, b'covered')]:
            root, rid = Path(tmp.name) / name, name * 24
            pointer = fixture(root, 'jp', rid)
            (root / 'releases' / rid / 'public/media/extra.webp').write_bytes(extra)
            reseal(root, rid)
            r2_content.upload_release(b, root, 'jp', shared_media=True)
            value = json.loads(pointer.read_bytes())
            grant = {'schemaVersion': 1, 'releaseId': rid, 'region': 'jp', 'manifestSha256': value['sha256']}
            if name == 'a':
                active_digest = value['sha256']
            if token:
                grant['epoch'] = token
            b.put_new(review.access_key(rid), r2_content.canonical(grant))
            if name in ('a', 'b'):
                key = 'current' if name == 'a' else 'previous'
                b.put_new(f'content/jp/{key}.json', pointer.read_bytes())
        b.put_new('content/access/static/' + 'd' * 24 + '.json', b'{}')
        b.put_new(review.access_key('f' * 24), b'{"region":"global"}')
        keys = [{'Key': k} for k in b.objects if k.startswith('content/access/')]
        b.client.get_paginator.return_value.paginate.return_value = [{'Contents': keys[:2]}, {'Contents': keys[2:]}]
        review.save(b, 'jp', {'schemaVersion': 1, 'region': 'jp', 'revision': 1, 'status': 'published',
                              'releaseId': self.epoch, 'manifestSha256': active_digest, 'summary': {'allowlist': True}}, None)
        policy, _ = review.read_revocations(b, 'jp')
        review.save_revocations(b, policy, None, releases=['c' * 24], blobs=[sha(b'existing')],
                                paths=['en/music-charts/chart.json'])

    def test_only_historical_exclusive_media_and_stale_snapshots_are_added_once(self):
        before = self.bucket.objects.copy()
        result = retirement.retire(self.bucket, 'jp')
        plan = result.pop('planSha256')
        self.assertEqual(result, {'region': 'jp', 'grants': 5, 'legacy': 3, 'addReleases': 2,
                                  'addBlobs': 1, 'status': 'planned'})
        self.assertEqual(before, self.bucket.objects)
        retirement.retire(self.bucket, 'jp', expected_plan=plan)
        self.assertEqual([k for k in self.bucket.objects if self.bucket.objects[k] != before.get(k)],
                         ['content/reviews/jp/revoked.json'])
        policy, tag = review.read_revocations(self.bucket, 'jp')
        self.assertEqual(policy['releases'], ['c' * 24])
        self.assertEqual(policy['legacyReleases'], [k * 24 for k in 'de'])
        self.assertEqual(review.revoked_releases(policy), {k * 24 for k in 'cde'})
        self.assertEqual(set(policy['blobs']), {sha(b'private'), sha(b'existing')})
        self.assertEqual(policy['paths'], ['en/music-charts/chart.json'])
        again = retirement.retire(self.bucket, 'jp')
        retirement.retire(self.bucket, 'jp', expected_plan=again['planSha256'])
        self.assertEqual((again['addReleases'], again['addBlobs']), (0, 0))
        self.assertEqual(review.read_revocations(self.bucket, 'jp')[1], tag)

    def test_apply_rejects_changed_plan_even_when_counts_match(self):
        plan = retirement.retire(self.bucket, 'jp')
        policy, tag = review.read_revocations(self.bucket, 'jp')
        review.save_revocations(self.bucket, policy, tag, releases=['e' * 24])
        changed = retirement.retire(self.bucket, 'jp')
        self.assertEqual(changed['addReleases'], plan['addReleases'])
        self.assertEqual(changed['addBlobs'], plan['addBlobs'])
        before = self.bucket.objects.copy()
        with self.assertRaisesRegex(ValueError, 'migration plan changed'):
            retirement.retire(self.bucket, 'jp', expected_plan=plan['planSha256'])
        self.assertEqual(before, self.bucket.objects)

    def test_no_changes_when_previous_grant_depends_on_retired_generation(self):
        self.bucket.objects['content/jp/previous.json'] = r2_content.canonical({
            'schemaVersion': 1, 'manifest': '/content/releases/' + 'd' * 24 + '/manifest.json',
            'sha256': json.loads(self.bucket.get(review.access_key('d' * 24))[0])['manifestSha256']})
        with self.assertRaisesRegex(ValueError, 'previous grant'):
            retirement.retire(self.bucket, 'jp', expected_plan='stale')

    def test_corrupt_inventory_aborts_before_writing(self):
        key = f"content/releases/{'d' * 24}/manifest.json"
        self.bucket.objects[key] = b'{}'
        before = self.bucket.objects.copy()
        with self.assertRaisesRegex(ValueError, 'manifest'):
            retirement.retire(self.bucket, 'jp', expected_plan='stale')
        self.assertEqual(before, self.bucket.objects)

    def test_pending_withdrawal_must_finish_first(self):
        policy, tag = review.read_revocations(self.bucket, 'jp')
        review.save_revocations(self.bucket, policy, tag, pendingWithdrawal={'id': 'in-progress'})
        with self.assertRaisesRegex(ValueError, 'outstanding'):
            retirement.retire(self.bucket, 'jp', expected_plan='stale')

    def test_grants_outside_the_legacy_namespace_are_not_touched(self):
        key = 'content/access/static/' + 'd' * 24 + '.json'
        self.bucket.objects[key] = b'not a snapshot grant'
        plan = retirement.retire(self.bucket, 'jp')
        applied = retirement.retire(self.bucket, 'jp', expected_plan=plan['planSha256'])
        self.assertEqual(applied['addReleases'], 2)
        self.assertEqual(self.bucket.get(key)[0], b'not a snapshot grant')

    def test_old_controls_must_be_valid_before_applying(self):
        self.bucket.objects['content/reviews/jp/visibility.json'] = r2_content.canonical({
            'epoch': self.epoch, 'previousEpoch': 'bad'})
        with self.assertRaisesRegex(ValueError, 'visibility'):
            retirement.retire(self.bucket, 'jp', expected_plan='stale')
