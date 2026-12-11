import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_r2_content import fixture, sha
from tests.test_r2_shared_media import TrackedBucket, reseal
from tools import r2_content, r2_shared_media, seed_media_first_seen as seed


class SeedMediaFirstSeenTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.bucket = TrackedBucket()
        for key, letter, extra in [('previous', 'a', b'previous only'), ('current', 'b', b'current only')]:
            store = root / key
            identifier = letter * 24
            pointer = fixture(store, 'jp', identifier)
            (store / 'releases' / identifier / 'public/media/extra.webp').write_bytes(extra)
            reseal(store, identifier)
            r2_content.upload_release(self.bucket, store, 'jp', shared_media=True)
            self.bucket.put_new(f'content/jp/{key}.json', pointer.read_bytes())

    def test_dry_run_and_apply_only_seed_verified_current_media(self):
        now = 1_800_000_000
        stable = now - 15 * 86_400
        options = ['--region', 'jp', '--stable-timestamp', str(stable)]
        with patch.object(seed.S3Bucket, 'from_environment', return_value=self.bucket), \
                patch.object(seed.time, 'time', return_value=now):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                seed.main([*options, '--dry-run'])
            report = json.loads(output.getvalue())
            self.assertFalse(report['applied'])
            self.assertEqual(report['status'], 'planned')
            self.assertEqual((report['currentMedia'], report['baselineMedia'], report['recentMedia']), (2, 1, 1))
            self.assertEqual(r2_shared_media.load_first_seen(self.bucket, 'jp'), {})
            with contextlib.redirect_stdout(io.StringIO()) as output:
                seed.main([*options, '--apply'])
            report = json.loads(output.getvalue())
            self.assertTrue(report['applied'])
            self.assertEqual(report['status'], 'seeded')

        expected = {sha(b'public image'): stable, sha(b'current only'): now}
        self.assertEqual(r2_shared_media.load_first_seen(self.bucket, 'jp'), expected)
        self.assertEqual(r2_shared_media.load_first_seen(self.bucket, 'global'), {})
        ledger = self.bucket.get(r2_shared_media.first_seen_key('jp'))
        self.assertEqual(json.loads(ledger[0])['updatedAt'], now)
        seed.apply(self.bucket, 'jp', now=now + 100)
        self.assertEqual(self.bucket.get(r2_shared_media.first_seen_key('jp')), ledger)

    def test_unverified_manifest_cannot_seed_the_ledger(self):
        pointer = json.loads(self.bucket.objects['content/jp/current.json'])
        pointer['sha256'] = '0' * 64
        self.bucket.objects['content/jp/current.json'] = json.dumps(pointer).encode()
        with self.assertRaisesRegex(ValueError, 'manifest digest'):
            seed.apply(self.bucket, 'jp', now=1_800_000_000)
        self.assertEqual(r2_shared_media.load_first_seen(self.bucket, 'jp'), {})
