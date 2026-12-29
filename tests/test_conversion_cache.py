import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from tools import conversion_cache as cache
from tools.global_remote_sync import file_hash


class CacheTests(unittest.TestCase):
    def test_image_recipe_binds_encoder_versions(self):
        from tools.build_site_catalog import load_pillow
        load_pillow()
        cache.image_recipe.cache_clear()
        try:
            with patch('PIL.features.version', return_value='encoder-a'):
                first = cache.image_recipe('responsive-v1')
            cache.image_recipe.cache_clear()
            with patch('PIL.features.version', return_value='encoder-b'):
                self.assertNotEqual(cache.image_recipe('responsive-v1'), first)
        finally:
            cache.image_recipe.cache_clear()

    def test_content_reuse_recipe_changes_and_corruption(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {'OURNOTES_CONVERSION_CACHE': folder + '/cache'}):
            source, target = Path(folder) / 'source', Path(folder) / 'target'
            source.write_bytes(b'converted media')
            sha = 'a' * 64
            cache.save(sha, 'recipe-1', source)
            self.assertTrue(cache.restore(sha, 'recipe-1', target))
            self.assertEqual(target.read_bytes(), source.read_bytes())
            self.assertFalse(cache.restore(sha, 'recipe-2', target))
            self.assertFalse(cache.restore('b' * 64, 'recipe-1', target))
            (cache.directory(sha, 'recipe-1') / 'content').write_bytes(b'corrupt')
            with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
                cache.restore(sha, 'recipe-1', target)


class RetryConversionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / 'source'
        self.source.write_bytes(b'converted')
        self.archive = self.root / 'retry.zip'
        self.retry = self.root / 'retry' / 'conversions'
        self.sha = 'a' * 64
        settings = patch.dict(os.environ, {'OURNOTES_CONVERSION_CACHE': str(self.root / 'cache'),
                                           'OURNOTES_RETRY_DIR': str(self.retry.parent)})
        settings.start()
        self.addCleanup(settings.stop)

    def test_compiler_retry_reuses_completed_encodings_on_fresh_runner(self):
        from tools.build_site_catalog import load_pillow, write_media
        image = load_pillow()
        image.new('RGB', (400, 245), (11, 22, 33)).save(self.source, format='PNG')

        def build(output):
            write_media({'source_file': str(self.source)}, 'asset', output, False)
            return {p.name: file_hash(p) for p in output.rglob('*') if p.is_file()}

        with patch.dict(os.environ, {'OURNOTES_RETRY_DIR': '', 'OURNOTES_CONVERSION_CACHE': str(self.root / 'baseline')}):
            expected = build(self.root / 'clean')
        original = image.Image.save

        def interrupt(instance, path, *args, **kwargs):
            if path.parent.name == 'thumbnails':
                raise RuntimeError('interrupted')
            original(instance, path, *args, **kwargs)

        with patch.object(image.Image, 'save', interrupt), self.assertRaisesRegex(RuntimeError, 'interrupted'):
            build(self.root / 'first')
        self.assertEqual(cache.pack_retry(self.retry, self.archive), 1)
        fresh = self.root / 'fresh'
        fresh.mkdir()
        self.assertEqual(cache.unpack_retry(self.archive, fresh / 'conversions'), 1)
        with patch.dict(os.environ, {'OURNOTES_CONVERSION_CACHE': str(self.root / 'new-cache'),
                                     'OURNOTES_RETRY_DIR': str(fresh)}):
            encoded = []
            def track(instance, path, *args, **kwargs):
                encoded.append(path.parent.name)
                original(instance, path, *args, **kwargs)
            with patch.object(image.Image, 'save', track):
                self.assertEqual(build(self.root / 'retry-build'), expected)
            self.assertEqual(encoded, ['thumbnails'])

    def test_only_new_pairs_are_captured_and_primary_damage_still_fails(self):
        with patch.dict(os.environ, {'OURNOTES_RETRY_DIR': ''}):
            cache.save(self.sha, 'existing', self.source)
        cache.save(self.sha, 'existing', self.source)
        self.assertEqual(cache.pack_retry(self.retry, self.archive), 0)
        cache.save(self.sha, 'new', self.source)
        self.assertEqual(cache.pack_retry(self.retry, self.archive), 1)
        fresh = self.root / 'fresh'
        fresh.mkdir()
        cache.unpack_retry(self.archive, fresh / 'conversions')
        os.environ['OURNOTES_RETRY_DIR'] = str(fresh)
        target = self.root / 'target'
        (cache.directory(self.sha, 'new') / 'content').write_bytes(b'damaged')
        with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
            cache.restore(self.sha, 'new', target)
        os.environ['OURNOTES_CONVERSION_CACHE'] = str(self.root / 'new-cache')
        self.assertFalse(cache.restore(self.sha, 'changed', target))
        self.assertFalse(cache.restore('b' * 64, 'new', target))
        self.assertTrue(cache.restore(self.sha, 'new', target))
        entry, = (fresh / 'conversions').iterdir()
        (entry / 'content').write_bytes(b'damaged')
        self.assertFalse(cache.restore(self.sha, 'new', target))
        with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
            cache.pack_retry(fresh / 'conversions', self.archive)

    def test_interrupted_capture_leaves_only_primary_cache(self):
        with patch.object(os, 'link', side_effect=OSError('no space')):
            cache.save(self.sha, 'recipe', self.source)
        self.assertTrue(cache.restore(self.sha, 'recipe', self.root / 'target'))
        self.assertEqual(cache.pack_retry(self.retry, self.archive), 0)

    def test_legacy_cache_still_works_but_extra_receipt_data_cannot_enter_bundle(self):
        cache.save(self.sha, 'recipe', self.source)
        receipt = cache.directory(self.sha, 'recipe') / 'receipt.json'
        receipt.write_text(json.dumps({**json.loads(receipt.read_bytes()), 'extra': 'legacy'}))
        self.assertTrue(cache.restore(self.sha, 'recipe', self.root / 'target'))
        with self.assertRaisesRegex(ValueError, 'retry binding'):
            cache.pack_retry(self.retry, self.archive)

    def test_invalid_archive_members_are_not_accepted(self):
        cache.save(self.sha, 'recipe', self.source)
        entry, = self.retry.iterdir()
        receipt = (entry / 'receipt.json').read_bytes()
        for i, (key, payload) in enumerate((('../escape', b'x'), ('b' * 64, b'converted'),
                                            (entry.name, None), (entry.name, b'bad'))):
            with self.subTest(case=i):
                with zipfile.ZipFile(self.archive, 'w') as bundle:
                    bundle.writestr(key + '/receipt.json', receipt)
                    if payload is not None:
                        bundle.writestr(key + '/content', payload)
                with self.assertRaises(ValueError):
                    cache.unpack_retry(self.archive, self.root / f'extract-{i}')
                self.assertFalse((self.root / 'escape').exists())
