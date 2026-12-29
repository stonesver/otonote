import io
from pathlib import Path
import os
import shutil
import tarfile
import tempfile
import unittest

from tests.test_r2_state import FakePrivateBucket
from tools.compile_bundle import bundle_key, pack, unpack
from tools.content_publication import write
from tools.r2_content import canonical, digest


class CompileBundleTests(unittest.TestCase):
    def test_deterministic_archive_and_verified_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, bucket = root / 'source', FakePrivateBucket()
            write(source / 'bundle.json', dict(schemaVersion=1, region='global', publication='1_1'))
            write(source / 'master/MasterEvent.json', {'_allData': []})
            (source / 'scores').mkdir()
            sha = pack(source, root / 'first', bucket)
            os.utime(source / 'bundle.json', (7200, 7200))
            self.assertEqual(pack(source, root / 'second', bucket), sha)
            unpack(bucket, 'global', '1_1', root / 'unpacked')
            self.assertTrue((root / 'unpacked/scores').is_dir())
            self.assertEqual(
                (root / 'unpacked/master/MasterEvent.json').read_bytes(),
                (source / 'master/MasterEvent.json').read_bytes(),
            )
            key = bundle_key('global', '1_1')
            bucket.objects[key] += b'corrupt'
            with self.assertRaises(ValueError):
                unpack(bucket, 'global', '1_1', root / 'bad')
            self.assertFalse((root / 'bad').exists())

    def test_producer_seals_original_review_and_only_bound_media_metadata(self):
        from tools.arena_content import build_arena_content
        from tools.compile_bundle import prepare, read
        from tools.content_publication import inventory
        from tools.r2_production_gate import state_path
        from tools.resource_pipeline.golden import _master_aggregate
        from tests.test_r2_content import fixture
        from tests.test_r2_shared_media import TrackedBucket
        from tests.test_card_recognition_slice import recognition_fixture
        from tools.r2_content import upload_release

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            store = root / 'store'
            pointer = read(fixture(store))
            release = store / 'releases' / ('a' * 24)
            manifest = read(release / 'manifest.json')
            master = root / 'raw'
            table = master / 'MasterEvent.json'
            write(table, {'_allData': [{'_id': 200}]})
            raw_sha = digest(table.read_bytes())
            review = dict(
                schemaVersion=1,
                region='global',
                sourceReleaseId='sample',
                tables={'MasterEvent': {'sha256': raw_sha, 'publishedIds': []}},
            )
            write(root / 'review.json', review)
            recognition = root / 'recognition'
            recognition_fixture(recognition, [('member-card-1', 'art')])
            index = read(recognition / 'card-recognition.json')
            index['sourceReleaseId'] = 'sample'
            (release / 'recognition').mkdir()
            shutil.copyfile(recognition / 'features.bin.gz', release / 'recognition/features.bin.gz')
            write(root / 'assets.json', {'assets': []})
            aggregate = _master_aggregate([{'logicalName': table.name, 'sha256': raw_sha}])
            write(
                root / 'baseline.json',
                dict(
                    master={'aggregateSha256': aggregate},
                    objects={'assetManifest': {'sha256': digest((root / 'assets.json').read_bytes())}},
                ),
            )
            source = dict(
                id='global-production',
                region='global',
                channel='production',
                contentReleaseId='sample',
                masterRoot='raw',
                manifest='baseline.json',
                assetManifest='assets.json',
                manifestSha256=digest((root / 'baseline.json').read_bytes()),
                arenaReview={'path': 'review.json', 'sha256': digest((root / 'review.json').read_bytes())},
            )
            plan = root / 'output/inputs.json'
            write(plan, dict(schemaVersion=1, environments=[source]))
            write(
                state_path(root, 'global'),
                dict(inputPlan=str(plan), inputPlanSha256=digest(plan.read_bytes())),
            )
            verified = {}
            for locale in manifest['locales']:
                lang = release / locale
                verified[locale] = build_arena_content(master, 'sample', 'global', locale, review)
                write(lang / 'arena.json', verified[locale])
                write(
                    lang / 'catalog.json',
                    dict(release={'id': 'sample'}, assets=[], musicTracks=[], generatedAt='fixture'),
                )
                write(lang / '_supplemental/card-recognition.json', index)
                write(lang / 'bgm.json', {'tracks': []})
                write(lang / 'media-index.json', {'records': []})
                write(lang / 'game-modes.json', {'events': {'records': [
                    {'id': 199},
                    {'id': 200, 'globalAchievements': [{'id': 3}, {'id': 4}],
                     'regionalGoals': {'global-en': [5_000_000_000, 9_000_000_000]}},
                ]}})
            manifest['releaseRecord'] = {'sourceReleaseId': 'sample'}
            write(release / 'manifest.json', manifest)
            write(
                store / 'current.json', dict(pointer, sha256=digest((release / 'manifest.json').read_bytes()))
            )
            write(release / '.receipt.json', {'files': inventory(release, exclude=('.receipt.json',))})
            bucket = TrackedBucket()
            upload_release(bucket, store, 'global', shared_media=True)
            prepare(root, store, 'global', '1_1', root / 'inputs', bucket)
            self.assertEqual(read(root / 'inputs/bundle.json')['regionalGoals'], {
                '200': {'global-en': {'3': 5_000_000_000, '4': 9_000_000_000}},
            })
            self.assertEqual(read(root / 'inputs/arena-verified.json'), verified)
            self.assertEqual((root / 'inputs/master/MasterEvent.json').read_bytes(), table.read_bytes())
            self.assertIn('public/media/sample.webp', read(root / 'inputs/media-blobs.json'))
            self.assertFalse(list((root / 'inputs').rglob('*.webp')))
            # Change only the private review pin. The verified candidate and
            # aggregate Master digest still match, so the Arena verifier must reject it.
            review['tables']['MasterEvent']['sha256'] = '0' * 64
            write(root / 'review.json', review)
            source['arenaReview']['sha256'] = digest((root / 'review.json').read_bytes())
            write(plan, dict(schemaVersion=1, environments=[source]))
            write(
                state_path(root, 'global'),
                dict(inputPlan=str(plan), inputPlanSha256=digest(plan.read_bytes())),
            )
            with self.assertRaisesRegex(ValueError, 'arena reviewed table changed'):
                prepare(root, store, 'global', '2_1', root / 'bad', bucket)

    def test_verified_archive_still_rejects_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, bucket = Path(tmp), FakePrivateBucket()
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode='w:gz') as tar:
                tar.addfile(tarfile.TarInfo('../escaped'))
            key, raw = bundle_key('global', '2_1'), stream.getvalue()
            bucket.objects[key] = raw
            bucket.objects[key + '.json'] = canonical({'sha256': digest(raw), 'bytes': len(raw)})
            with self.assertRaises((tarfile.FilterError, ValueError)):
                unpack(bucket, 'global', '2_1', root / 'bad')
            self.assertFalse((root / 'bad').exists())
