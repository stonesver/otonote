import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools import r2_content as content
from tools import r2_shared_media as shared
from tests.test_r2_content import MemoryBucket, fixture, sha


class TrackedBucket(MemoryBucket):
    def __init__(self):
        super().__init__()
        self.gets, self.puts, self.lists = [], [], []

    def get(self, key):
        self.gets.append(key)
        return super().get(key)

    def put_new(self, key, data, **kwargs):
        self.puts.append(key)
        return super().put_new(key, data, **kwargs)

    def list_identities(self, prefix):
        self.lists.append(prefix)
        return {key: (len(value), self.etags[key]) for key, value in self.objects.items() if key.startswith(prefix)}


def reseal(store, release_id):
    release = store / 'releases' / release_id
    files = {str(p.relative_to(release)): sha(p.read_bytes()) for p in release.rglob('*')
             if p.is_file() and p.name != '.receipt.json'}
    (release / '.receipt.json').write_text(json.dumps({'schemaVersion': 1, 'files': files}))


class SharedMediaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bucket = TrackedBucket()

    def build(self, identifier='a' * 24):
        fixture(self.root, release_id=identifier)
        return self.root / 'releases' / identifier

    def upload(self):
        return content.upload_release(self.bucket, self.root, 'global', shared_media=True, workers=3)

    def promote(self, baseline='none'):
        return content.promote(self.bucket, self.root, 'global', baseline, source_run='test', workers=3)

    def test_cross_release_only_changed_media_is_transferred(self):
        self.build()
        first = self.upload()
        self.promote()
        baseline = content.baseline(self.bucket, 'global')['currentSha256']
        new = self.build('b' * 24)
        (new / 'public/media/new.webp').write_bytes(b'one new image')
        reseal(self.root, 'b' * 24)
        self.bucket.gets.clear(); self.bucket.puts.clear(); self.bucket.lists.clear()
        second = self.upload()
        old_key = shared.blob_key(sha(b'public image'))
        self.assertEqual(first['uniqueMedia'], 1)
        self.assertEqual(second['uniqueMedia'], 2)
        self.assertEqual(second['mediaWithoutReadback'], 1)
        self.assertNotIn(old_key, self.bucket.gets)
        self.assertNotIn(old_key, self.bucket.puts)
        self.assertEqual(len([k for k in self.bucket.puts if k.startswith('content/blobs/')]), 1)
        self.promote(baseline)
        self.assertNotIn(old_key, self.bucket.gets)
        self.assertEqual(self.bucket.lists, ['content/blobs/', 'content/blobs/'])
        # The original release still points at the same bytes and remains usable.
        resolver = shared.SharedMediaResolver(lambda k: self.bucket.objects.get(k), 'a' * 24,
                                              self.bucket.objects['content/releases/' + 'a' * 24 + '/manifest.json'])
        self.assertEqual(resolver.resolve('public/media/sample.webp')['key'], old_key)

    def test_shadow_does_not_start_the_window_and_retries_keep_the_sealed_index(self):
        self.build()
        key = shared.first_seen_key('global')
        self.assertEqual(self.upload()['layout'], shared.LAYOUT_V2)
        self.assertNotIn(key, self.bucket.objects)
        descriptor = shared.descriptor_key('a' * 24)
        original = self.bucket.objects[descriptor]
        with patch('tools.r2_shared_media.time.time', return_value=1_800_000_000):
            self.promote()
        self.assertEqual(shared.load_first_seen(self.bucket, 'global'), {sha(b'public image'): 1_800_000_000})
        self.upload()
        self.assertEqual(self.bucket.objects[descriptor], original)

        release = self.build('b' * 24)
        self.upload()
        resolver = shared.SharedMediaResolver(shared._control(self.bucket), 'b' * 24,
                                             (release / 'manifest.json').read_bytes())
        self.assertEqual(resolver.resolve('public/media/sample.webp')['firstPublishedAt'], 1_800_000_000)
        self.assertNotIn(shared.first_seen_key('jp'), self.bucket.objects)

    def test_changing_ledger_after_partial_seal_keeps_the_original_shard(self):
        self.build()
        descriptor = shared.descriptor_key('a' * 24)
        prefix = descriptor.rsplit('/', 1)[0]
        shard = prefix + '/' + shared.shard_name('public/media/sample.webp') + '.json'
        original = self.bucket.put_new

        def stop_before_descriptor(key, raw, **options):
            if key == descriptor:
                raise OSError('publication interrupted')
            return original(key, raw, **options)

        with patch.object(self.bucket, 'put_new', side_effect=stop_before_descriptor):
            with self.assertRaisesRegex(OSError, 'interrupted'):
                self.upload()
        stored = self.bucket.objects[shard]
        shared.merge_first_seen(self.bucket, 'global', [sha(b'public image')], 1_800_000_000)
        self.upload()
        self.assertEqual(self.bucket.objects[shard], stored)

    def test_first_seen_round_trips_a_ledger_larger_than_a_shared_index(self):
        now = 1_800_000_000
        expected = {f'{i:064x}': now for i in range(60_000)}
        shared.merge_first_seen(self.bucket, 'global', expected, now)
        raw, _ = self.bucket.get(shared.first_seen_key('global'))
        self.assertGreater(len(raw), shared.MAX_INDEX)
        self.assertLessEqual(len(raw), shared.SMALL_LIMIT)
        self.assertEqual(shared.load_first_seen(self.bucket, 'global'), expected)

    def test_first_seen_does_not_replace_the_ledger_with_an_unreadable_object(self):
        now = 1_800_000_000
        shared.merge_first_seen(self.bucket, 'global', [sha(b'first')], now)
        key = shared.first_seen_key('global')
        before = self.bucket.get(key)
        with patch.object(shared, 'SMALL_LIMIT', len(before[0])):
            with self.assertRaisesRegex(ValueError, 'control object size limit'):
                shared.merge_first_seen(self.bucket, 'global', [sha(b'second')], now + 1)
        self.assertEqual(self.bucket.get(key), before)

    def test_many_unchanged_files_need_no_media_get_or_put(self):
        for identifier in ('a' * 24, 'b' * 24):
            release = self.build(identifier)
            for i in range(256):
                (release / f'public/media/image-{i}.webp').write_bytes(f'bytes-{i}'.encode())
            reseal(self.root, identifier)
            self.bucket.gets.clear(); self.bucket.puts.clear(); self.bucket.lists.clear()
            report = self.upload()
            if identifier[0] == 'a':
                self.promote()
            else:
                self.assertEqual(report['mediaWithoutReadback'], 257)
                self.assertFalse(any(k.startswith('content/blobs/') for k in self.bucket.gets + self.bucket.puts))
                self.assertEqual(len(self.bucket.lists), 1)

    def test_new_blob_corruption_never_seals_or_promotes(self):
        self.build()
        original = self.bucket.get
        def damaged(key):
            value = original(key)
            return (b'damaged', value[1]) if value and key.startswith('content/blobs/') else value
        self.bucket.get = damaged
        with self.assertRaisesRegex(ValueError, 'different bytes'):
            self.upload()
        self.assertNotIn(shared.descriptor_key('a' * 24), self.bucket.objects)
        self.assertNotIn('content/releases/' + 'a' * 24 + '/manifest.json', self.bucket.objects)
        self.assertNotIn('content/current.json', self.bucket.objects)

    def test_promote_rejects_removed_or_replaced_previously_verified_blob(self):
        for mutation in ('delete', 'replace'):
            with self.subTest(mutation=mutation):
                self.bucket = TrackedBucket()
                self.build(('a' if mutation == 'delete' else 'b') * 24)
                self.upload()
                key = shared.blob_key(sha(b'public image'))
                if mutation == 'delete':
                    del self.bucket.objects[key]
                else:
                    self.bucket.replace(key, b'wrong bytes', self.bucket.etags[key])
                with self.assertRaisesRegex(ValueError, 'missing or changed'):
                    self.promote()
                self.assertNotIn('content/current.json', self.bucket.objects)

    def test_absent_reused_blob_is_reuploaded_and_verified(self):
        self.build(); self.upload(); self.promote()
        key = shared.blob_key(sha(b'public image'))
        del self.bucket.objects[key]; del self.bucket.etags[key]
        self.build('b' * 24)
        self.bucket.gets.clear(); self.bucket.puts.clear()
        result = self.upload()
        self.assertEqual(result['mediaWithoutReadback'], 0)
        self.assertIn(key, self.bucket.puts)
        self.assertEqual(self.bucket.objects[key], b'public image')
        self.assertIn(key, self.bucket.gets)

    def test_changed_existing_blob_fails_without_overwrite(self):
        self.build(); self.upload(); self.promote()
        key = shared.blob_key(sha(b'public image'))
        self.bucket.replace(key, b'corrupted', self.bucket.etags[key])
        self.build('b' * 24)
        before = self.bucket.objects['content/current.json']
        with self.assertRaisesRegex(ValueError, 'different bytes'):
            self.upload()
        self.assertEqual(self.bucket.objects[key], b'corrupted')
        self.assertEqual(self.bucket.objects['content/current.json'], before)

    def test_model_json_is_shared_and_duplicate_media_has_one_blob(self):
        release = self.build()
        (release / 'public/media/model.json').write_bytes(b'{"textures":["sample.webp"]}')
        (release / 'public/media/duplicate.png').write_bytes(b'public image')
        reseal(self.root, 'a' * 24)
        report = self.upload()
        self.assertEqual(report['mediaFiles'], 3)
        self.assertEqual(report['uniqueMedia'], 2)
        self.assertNotIn('content/releases/' + 'a' * 24 + '/public/media/model.json', self.bucket.objects)
        self.assertIn(shared.blob_key(sha(b'{"textures":["sample.webp"]}')), self.bucket.objects)
        self.assertIn('content/releases/' + 'a' * 24 + '/en/catalog.json', self.bucket.objects)
        self.assertNotIn('content/releases/' + 'a' * 24 + '/public/media/sample.webp', self.bucket.objects)

    def test_old_and_shared_layout_cannot_overwrite_each_other(self):
        self.build()
        content.upload_release(self.bucket, self.root, 'global')
        with self.assertRaisesRegex(ValueError, 'cannot change'):
            self.upload()
        self.bucket = TrackedBucket()
        self.upload()
        with self.assertRaisesRegex(ValueError, 'requires --shared-media'):
            content.upload_release(self.bucket, self.root, 'global')

    def test_broken_shard_cannot_be_used_for_reuse_or_promotion(self):
        self.build(); self.upload(); self.promote()
        descriptor = json.loads(self.bucket.objects[shared.descriptor_key('a' * 24)])
        name = next(iter(descriptor['shards']))
        self.bucket.objects['content/storage/' + 'a' * 24 + '/' + name + '.json'] = b'{}'
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.promote(content.baseline(self.bucket, 'global')['currentSha256'])
        self.build('b' * 24)
        with self.assertRaisesRegex(ValueError, 'missing or damaged'):
            self.upload()

    def test_inventory_mismatch_cannot_promote(self):
        release = self.build(); self.upload()
        (release / 'public/media/unrecorded.png').write_bytes(b'another asset')
        reseal(self.root, 'a' * 24)
        with self.assertRaisesRegex(ValueError, 'inventory binding'):
            self.promote()

    def test_partial_upload_resumes_and_manifest_is_last(self):
        self.build()
        original = self.bucket.put_new
        failed = False
        def interrupt(key, data, **kwargs):
            nonlocal failed
            if key.endswith('/manifest.json') and not failed:
                failed = True
                raise OSError('simulated interruption')
            return original(key, data, **kwargs)
        self.bucket.put_new = interrupt
        with self.assertRaises(OSError):
            self.upload()
        self.assertIn(shared.descriptor_key('a' * 24), self.bucket.objects)
        self.bucket.gets.clear(); self.bucket.puts.clear()
        result = self.upload()
        self.assertEqual(result['mediaWithoutReadback'], 1)
        self.assertTrue(self.bucket.puts[-1].endswith('/manifest.json'))
        self.promote()


class ChartStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bucket = TrackedBucket()

    def build(self, identifier, region='global', *, legacy=False, count=1):
        pointer = fixture(self.root, region, identifier)
        release = self.root / 'releases' / identifier
        manifest = json.loads((release / 'manifest.json').read_bytes())
        if not legacy:
            manifest['chartStorage'] = 'sha256-v1'
        for locale, records in manifest['locales'].items():
            (release / locale / 'music-charts').mkdir()
            for i in range(count):
                relative = f'music-charts/music-chart-{i}.json'
                name = locale + '/' + relative
                data = content.canonical({'notes': [i]})
                (release / name).write_bytes(data)
                records['files']['projection/' + relative] = dict(path=name, sha256=sha(data), bytes=len(data))
        raw = content.canonical(manifest)
        (release / 'manifest.json').write_bytes(raw)
        pointer.write_bytes(content.canonical(dict(json.loads(pointer.read_bytes()), sha256=sha(raw))))
        reseal(self.root, identifier)
        return pointer.read_bytes()

    def upload(self, region='global', shared_media=True):
        self.bucket.gets.clear()
        self.bucket.puts.clear()
        self.bucket.lists.clear()
        return content.upload_release(self.bucket, self.root, region, shared_media=shared_media, workers=2)

    def test_publication_cost_across_layouts_snapshots_and_regions(self):
        def operations(keys):
            return sum('/music-charts/' in key or key.startswith('content/charts/') for key in keys)

        self.build('a' * 24, legacy=True, count=16)
        self.upload()
        self.assertEqual((operations(self.bucket.gets), operations(self.bucket.puts)), (64, 32))
        old = dict(self.bucket.objects)
        first = self.build('b' * 24, count=16)
        uploaded = self.upload()
        self.assertEqual((uploaded['chartFiles'], uploaded['uniqueCharts']), (32, 16))
        self.assertEqual((operations(self.bucket.gets), operations(self.bucket.puts)), (16, 16))
        self.assertEqual(self.bucket.lists.count('content/charts/'), 1)
        self.assertEqual(sum(k.endswith('/charts.json') for k in self.bucket.puts), 1)
        self.assertTrue(old.items() <= self.bucket.objects.items())
        self.assertEqual(content.promote(self.bucket, self.root, 'global', 'none', source_run='first')['status'],
                         'published')
        self.assertEqual(shared.load_first_seen(self.bucket, 'global').keys(), {sha(b'public image')})
        for region, letter, mode in [('global', 'c', True), ('jp', 'd', False)]:
            self.build(letter * 24, region, count=16)
            report = self.upload(region, mode)
            self.assertEqual(report['chartsWithoutReadback'], 16)
            self.assertEqual((operations(self.bucket.gets), operations(self.bucket.puts)), (0, 0))
            self.assertEqual(self.upload(region, mode)['uploaded'], 0)
            baseline = sha(first) if region == 'global' else 'none'
            content.promote(self.bucket, self.root, region, baseline, source_run='second')
            self.assertEqual((operations(self.bucket.gets), operations(self.bucket.puts)), (0, 0))
        self.assertEqual(sum(k.startswith('content/charts/') for k in self.bucket.objects), 16)

    def test_missing_or_changed_chart_blocks_retry_and_rollback_without_direct_fallback(self):
        from tools import r2_publication as publication
        old = self.build('a' * 24, legacy=True)
        self.upload()
        content.promote(self.bucket, self.root, 'global', 'none', source_run='legacy')
        new = self.build('b' * 24)
        self.upload()
        publication.record(self.bucket, self.root, 'global', '123_1', sha(old))
        retry = lambda: publication.retry(self.bucket, 'global', '123_1', source_run='test', publish=True)
        key = next(k for k in self.bucket.objects if k.startswith('content/charts/'))
        raw = self.bucket.objects.pop(key)
        with self.assertRaisesRegex(ValueError, 'verified chart'):
            retry()
        self.bucket.objects[key] = raw
        self.assertEqual(retry()['status'], 'published')
        content.rollback(self.bucket, 'global', sha(new), source_run='to-legacy')
        self.assertEqual(self.bucket.objects['content/current.json'], old)
        content.rollback(self.bucket, 'global', sha(old), source_run='to-shared')
        self.assertEqual(self.bucket.objects['content/current.json'], new)
        content.rollback(self.bucket, 'global', sha(new), source_run='restore')
        self.bucket.replace(key, b'!' * len(raw), self.bucket.etags[key])
        with self.assertRaisesRegex(ValueError, 'verified chart'):
            content.rollback(self.bucket, 'global', sha(old), source_run='damaged')
        with self.assertRaisesRegex(ValueError, 'readback'):
            self.upload()
        self.assertNotIn(key, self.bucket.puts)
        self.assertEqual(self.bucket.objects['content/current.json'], old)

    def test_interrupted_first_readback_requires_full_verification_before_reuse(self):
        self.build('a' * 24)
        original = self.bucket.get

        def interrupt(key):
            if key.startswith('content/charts/'):
                raise OSError('readback interrupted')
            return original(key)

        with patch.object(self.bucket, 'get', side_effect=interrupt), self.assertRaises(OSError):
            self.upload()
        key, = [k for k in self.bucket.objects if k.startswith('content/charts/')]
        self.assertFalse(any(k.endswith(('/manifest.json', '/charts.json')) for k in self.bucket.objects))
        report = self.upload()
        self.assertEqual(report['chartsWithoutReadback'], 0)
        self.assertEqual(self.bucket.gets.count(key), 1)
        self.assertNotIn(key, self.bucket.puts)
        evidence = next(k for k in self.bucket.objects if k.endswith('/charts.json'))
        self.bucket.objects[evidence] = b'{}'
        with self.assertRaisesRegex(ValueError, 'evidence'):
            content.promote(self.bucket, self.root, 'global', 'none', source_run='corrupt')
        self.assertNotIn('content/current.json', self.bucket.objects)

    def test_direct_media_catalog_still_binds_all_logical_charts(self):
        from tools import r2_publication as publication
        identifier = 'd' * 24
        self.build(identifier)
        self.upload(shared_media=False)
        publication.record(self.bucket, self.root, 'global', '123_1', 'none')
        self.assertEqual(publication.retry(self.bucket, 'global', '123_1', source_run='check')['status'], 'ready')
        path = self.root / 'releases' / identifier / 'en/music-charts/music-chart-0.json'
        path.write_bytes(b'x' * path.stat().st_size)
        reseal(self.root, identifier)
        with self.assertRaisesRegex(ValueError, 'chart identity'):
            self.upload(shared_media=False)
        with self.assertRaisesRegex(ValueError, 'chart identity'):
            content.promote(self.bucket, self.root, 'global', 'none', source_run='changed')
        self.assertNotIn('content/current.json', self.bucket.objects)

    def test_mixed_materialization_downloads_shared_body_once_and_checks_hash_before_switch(self):
        from tests.test_materialize_r2_content import Reader
        from tools.materialize_r2_content import materialize
        for region, letter, legacy in [('global', 'a', False), ('jp', 'b', True)]:
            self.build(letter * 24, region, legacy=legacy)
            self.upload(region)
            content.promote(self.bucket, self.root, region, 'none', source_run='test')
        reader = Reader()
        reader.objects = dict(self.bucket.objects)
        key = next(k for k in reader.objects if k.startswith('content/charts/'))
        target = self.root / 'site'
        reader.objects[key] = b'!' * len(reader.objects[key])
        with self.assertRaisesRegex(ValueError, 'differs during materialization'):
            materialize(reader, target)
        self.assertFalse((target / 'current.json').exists())
        reader.objects[key] = self.bucket.objects[key]
        reader.downloaded.clear()
        materialize(reader, target)
        self.assertEqual(reader.downloaded.count(key), 1)
        self.assertEqual(sum('/music-charts/' in k for k in reader.downloaded), 2)
        for letter in ('a', 'b'):
            for locale in ('en', 'zh-CN'):
                name = Path('releases') / (letter * 24) / locale / 'music-charts/music-chart-0.json'
                self.assertEqual((target / name).read_bytes(), (self.root / name).read_bytes())


if __name__ == '__main__':
    unittest.main()
