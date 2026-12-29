"""Offline producer failures, fresh runners and publication after a retry."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from tests.test_jp_auto_upgrade import metadata_fixture
from tests.test_r2_content import fixture, MemoryBucket
from tests.test_r2_production_gate import IMAGE
from tests.test_r2_state import FakePrivateBucket
from tools import conversion_cache, current_client, r2_content, r2_retry, r2_production_gate as gate
from tools.resource_pipeline.transport import DownloadReceipt


class RetryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.bucket = FakePrivateBucket()
        self.probe = dict(schemaVersion=1, region='global', inputPaths={'config': 'private.json'},
                          sourceSha256='1'*64, packageSha256='2'*64, producerCodeSha256='3'*64,
                          codeSha256='4'*64, inputSha256='5'*64, imageDigest='a'*64)
        self.state = dict(status='restored', region='global', manifestSha256='6'*64)
        self.environment = patch.dict(os.environ, REGION='global', GITHUB_SHA='7'*40,
                                      RUNNER_TEMP=str(self.root), OURNOTES_UPDATE_IMAGE=IMAGE)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.fresh('original')

    def fresh(self, name):
        self.retry = self.root / name
        self.retry.mkdir()
        os.environ['OURNOTES_RETRY_DIR'] = str(self.retry)
        os.environ['OURNOTES_CONVERSION_CACHE'] = str(self.root / ('cache-' + name))

    def run_host(self, action, step):
        (self.root / 'state-restore.json').write_text(json.dumps(self.state))
        (self.root / 'gate-probe.json').write_text(json.dumps(self.probe))
        output = io.StringIO()
        with patch.object(r2_retry.PrivateS3Bucket, 'from_environment', return_value=self.bucket), \
                patch('sys.argv', ['r2_retry', action, step]), redirect_stdout(output):
            r2_retry.main()
        result = json.loads(output.getvalue())
        self.assertEqual(set(result), {'step', 'retry', 'entries'})
        self.assertEqual(result['step'], step)
        self.assertTrue(all(key.startswith('state/retry/v1/') for key in self.bucket.objects))
        return result['retry']

    def test_global_signed_input_survives_failure_but_verification_runs_again(self):
        jar = self.root / 'verifier'
        jar.write_bytes(b'fixture')
        body = io.BytesIO()
        with zipfile.ZipFile(body, 'w') as package:
            package.writestr('assets/global-metadata.dat', metadata_fixture())
        data = body.getvalue()
        source = dict(source='official', url='https://pkg.biligame.com/games/client.apk',
                      clientVersion='1.2.3', byteSize=len(data), etag='"example"', lastModified='date',
                      packageIdentityVerified=False)
        identity = dict(packageName='com.bilibili.sirius', certificateSha256=current_client.CERTIFICATE,
                        versionName='1.2.3', versionCode=123)

        def download(request, stream):
            stream.write(data)
            return DownloadReceipt(200, {'etag': 'example'}, len(data))

        with patch.object(current_client, 'APKSIG_SHA256', current_client.file_hash(jar)), \
                patch('tools.global_remote_sync.HttpTransport.download', side_effect=download) as get, \
                patch.object(current_client, 'inspect_apk', return_value=identity), \
                patch.object(current_client, 'verify_apk_signature') as signature, \
                patch.object(current_client, '_resolve_current_binding', return_value=('a'*64, None)), \
                patch('tools.extract_global_stories.command_enum', side_effect=[ValueError('interrupted'), None]):
            with self.assertRaisesRegex(ValueError, 'interrupted'):
                current_client.intake(source, self.root / 'first', jar, retry=True)
            self.assertEqual(self.run_host('save', 'client'), 'saved')
            self.assertNotIn(source['url'].encode(), b''.join(self.bucket.objects.values()))
            self.fresh('next')
            self.assertEqual(self.run_host('restore', 'client'), 'prepared')
            self.assertFalse((self.retry / 'signed').exists())
            signature.side_effect = ValueError('signature failed')
            with self.assertRaisesRegex(ValueError, 'signature failed'):
                current_client.intake(source, self.root / 'rejected', jar, retry=True)
            self.assertEqual(self.run_host('save', 'client'), 'empty')
            signature.side_effect = None
            result = current_client.intake(source, self.root / 'second', jar, retry=True)
            self.assertTrue(result['signatureVerified'])
            self.assertEqual(signature.call_count, 3)
            get.assert_called_once()
            for i, changes in enumerate(({'clientVersion': '1.2.4'}, {'source': 'other'}, {'lastModified': 'new'})):
                current_client.download_apk(dict(source, **changes), self.root / str(i), cache_by_source=True, retry=True)
            self.assertEqual(get.call_count, 4)
            (self.retry / 'signed/package').write_bytes(b'changed')
            self.assertEqual(self.run_host('save', 'client'), 'unavailable')
            self.fresh('new-code')
            os.environ['GITHUB_SHA'] = '8'*40
            self.assertEqual(self.run_host('restore', 'client'), 'miss')

    def test_saved_bootstrap_record_does_not_enable_retry_without_fresh_discovery(self):
        previous = self.root / 'initial.json'
        package = dict(packageIdentityVerified=False, clientVersion='1.2.3', byteSize=1,
                       url='https://pkg.biligame.com/games/client.apk', etag='"old"', lastModified='date')
        previous.write_text(json.dumps(package))
        config = dict(workspace=self.root, initialPackage=previous, apksigJar='jar',
                      intakePackages=True, clientVersion='1.2.3')
        with patch.object(gate, 'stable_root', return_value=self.root), \
             patch.object(gate, 'relative_path', return_value='config'), \
             patch.object(gate, 'safe_path', return_value=self.root/'config'), \
             patch('tools.global_update.load_config', return_value=config), \
             patch('tools.resource_pipeline.adapters.global_public.GlobalPublicClient.rpc'), \
             patch.object(current_client, 'intake', side_effect=ValueError('stop')) as intake:
            with self.assertRaisesRegex(ValueError, 'stop'):
                gate.probe(self.root, 'global', IMAGE, config='config', decoder_profile='profile')
            self.assertFalse(intake.call_args.kwargs.get('retry'))

    def convert(self):
        path = self.root / 'output'
        path.write_bytes(b'public image')
        conversion_cache.save('c'*64, 'example-1', path)

    def test_verified_conversion_replay_is_not_a_release(self):
        for region in ('global', 'jp'):
            with self.subTest(region=region):
                self.state['region'] = self.probe['region'] = os.environ['REGION'] = region
                self.fresh(region)
                self.assertEqual(self.run_host('restore', 'conversions'), 'miss')
                self.convert()
                self.assertEqual(self.run_host('save', 'conversions'), 'saved')
                self.fresh(region + '-retry')
                self.assertEqual(self.run_host('restore', 'conversions'), 'prepared')
                self.bucket.upload_calls.clear()
                self.assertEqual(self.run_host('save', 'conversions'), 'unchanged')
                self.assertFalse(self.bucket.upload_calls)
                store = self.root / (region + '-store')
                fixture(store, region)
                image = store / 'releases' / ('a'*24) / 'public/media/sample.webp'
                image.unlink()
                self.assertTrue(conversion_cache.restore('c'*64, 'example-1', image))
                public = MemoryBucket()
                r2_content.upload_release(public, store, region)
                self.assertNotIn(r2_content.pointer_key(region), public.objects)
                self.assertEqual(r2_content.promote(public, store, region, 'none', source_run='test')['status'],
                                 'published')

    def test_dependency_or_step_change_prevents_reuse(self):
        self.convert()
        self.assertEqual(self.run_host('save', 'conversions'), 'saved')
        self.fresh('next')
        for field in ('sourceSha256', 'inputSha256', 'packageSha256', 'producerCodeSha256', 'codeSha256'):
            with self.subTest(field=field), patch.dict(self.probe, {field: '8'*64}):
                self.assertEqual(self.run_host('restore', 'conversions'), 'miss')
        with patch.dict(self.state, manifestSha256='9'*64):
            self.assertEqual(self.run_host('restore', 'conversions'), 'miss')
        with patch.dict(os.environ, OURNOTES_UPDATE_IMAGE='test@sha256:'+'b'*64), \
                patch.dict(self.probe, imageDigest='b'*64):
            self.assertEqual(self.run_host('restore', 'conversions'), 'miss')
        self.assertEqual(self.run_host('restore', 'client'), 'miss')
        self.probe.pop('packageSha256')
        self.assertEqual(self.run_host('restore', 'conversions'), 'unavailable')
        self.assertFalse(self.bucket.download_calls)
        self.assertEqual(list(self.retry.iterdir()), [])

    def test_failed_readback_and_corrupt_or_missing_payload_never_install(self):
        self.convert()
        with patch.object(self.bucket, 'verify_file', return_value=False):
            self.assertEqual(self.run_host('save', 'conversions'), 'unavailable')
        self.assertFalse(any(k.endswith('.json') for k in self.bucket.objects))
        self.assertEqual(self.run_host('save', 'conversions'), 'saved')
        self.fresh('retry')
        key = next(k for k in self.bucket.objects if not k.endswith('.json'))
        self.bucket.objects[key] = b'corrupt'
        for _ in range(2):
            self.assertEqual(self.run_host('restore', 'conversions'), 'unavailable')
            self.assertEqual(list(self.retry.iterdir()), [])
            self.bucket.objects.pop(key, None)
        self.assertFalse(conversion_cache.restore('c'*64, 'example-1', self.root / 'result'))
        self.convert()
        self.assertEqual(self.run_host('save', 'conversions'), 'saved')
        self.fresh('repaired')
        self.assertEqual(self.run_host('restore', 'conversions'), 'prepared')
