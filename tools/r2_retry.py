"""Host-only handoff for validated work from a failed pre-upload attempt."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import tempfile

from botocore.exceptions import BotoCoreError, ClientError

from tools.conversion_cache import MAX_RETRY_BYTES, pack_retry, unpack_retry
from tools.r2_production_gate import image_digest, read_json, valid_probe
from tools.r2_state import PrivateS3Bucket, SHA256, canonical, digest, hash_file, region_name
from tools.retry_inputs import strong_etag


LIMIT = {'client': 2_000_000_000, 'conversions': MAX_RETRY_BYTES}


def scope(directory, region, step, image, revision):
    state = read_json(directory / 'state-restore.json')
    if (state.get('status') != 'restored' or state.get('region') != region
            or not isinstance(state.get('manifestSha256'), str) or not SHA256.fullmatch(state['manifestSha256'])):
        raise ValueError('retry needs a verified private restore')
    dependencies = {'region': region, 'step': step, 'manifest': state['manifestSha256'],
                    'image': image_digest(image)}
    if step == 'client':
        # A fresh RPC and matching package source are still required inside the image.
        dependencies['revision'] = revision
    else:
        probe = read_json(directory / 'gate-probe.json')
        if not valid_probe(probe, region) or probe['imageDigest'] != dependencies['image']:
            raise ValueError('retry needs a complete producer probe')
        dependencies['probe'] = probe
    return digest(canonical(dependencies))


def client_fields(info):
    if (not isinstance(info, dict) or not isinstance(info.get('sourceSha256'), str)
            or not SHA256.fullmatch(info['sourceSha256']) or not strong_etag(info.get('etag'))):
        raise ValueError('invalid signed package reference')
    return {'sourceSha256': info['sourceSha256'], 'etag': info['etag']}


def transfer(bucket, directory, region, step, identity, action):
    prefix = f'state/retry/v1/{region_name(region)}/{step}/'
    key = prefix + identity + '.json'
    restored = directory / (step + '.restored')
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp)
        file = stage / 'inputs'
        if action == 'save':
            if step == 'client':
                signed = directory / 'signed'
                if not signed.exists():
                    return 'empty', 0
                if signed.is_symlink() or any((signed / name).is_symlink() for name in ('input.json', 'package')):
                    raise ValueError('linked signed package input')
                info = read_json(signed / 'input.json')
                fields = client_fields(info)
                file = signed / 'package'
                count = 1
            else:
                fields = {}
                count = pack_retry(directory / 'conversions', file)
                if not count:
                    return 'empty', 0
            sha, size = hash_file(file)
            if step == 'client' and sha != info.get('sha256'):
                raise ValueError('signed package changed')
            if not 0 < size <= LIMIT[step]:
                raise ValueError('invalid retry payload size')
            record = canonical(dict(scope=identity, sha256=sha, size=size, **fields))
            # A surviving index alone does not prove the payload still exists.
            if restored.is_file() and restored.read_bytes() == record:
                return 'unchanged', count
            old = bucket.read_small(key)
            blob = prefix + sha
            bucket.put_file_new(blob, file, sha, size)
            if not bucket.verify_file(blob, sha, size):
                raise ValueError('private retry readback failed')
            bucket.replace_small(key, record, old[1] if old else None)
            return 'saved', count

        item = bucket.read_small(key)
        if not item:
            return 'miss', 0
        info = json.loads(item[0])
        if (not isinstance(info, dict) or info.get('scope') != identity
                or not isinstance(info.get('sha256'), str) or not SHA256.fullmatch(info['sha256'])
                or type(info.get('size')) is not int or not 0 < info['size'] <= LIMIT[step]):
            raise ValueError('invalid retry payload reference')
        bucket.download_file(prefix + info['sha256'], file, info['sha256'], info['size'])
        inputs = stage / step
        if step == 'client':
            fields = client_fields(info)
            inputs.mkdir()
            file.rename(inputs / 'package')
            (inputs / 'input.json').write_bytes(canonical(dict(sha256=info['sha256'], size=info['size'], **fields)))
            count = 1
        else:
            count = unpack_retry(file, inputs)
        inputs.rename(directory / step)
        restored.write_bytes(item[0])
        return 'prepared', count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('restore', 'save'))
    parser.add_argument('step', choices=LIMIT)
    args = parser.parse_args()
    try:
        region = os.environ['REGION']
        identity = scope(Path(os.environ['RUNNER_TEMP']), region, args.step,
                         os.environ['OURNOTES_UPDATE_IMAGE'], os.environ['GITHUB_SHA'])
        status, count = transfer(PrivateS3Bucket.from_environment(), Path(os.environ['OURNOTES_RETRY_DIR']),
                                 region, args.step, identity, args.action)
    except (BotoCoreError, ClientError, OSError, KeyError, ValueError, RecursionError):
        # Do not print raw exception text, paths, package sources or private results.
        status, count = 'unavailable', 0
    print(json.dumps(dict(step=args.step, retry=status, entries=count)))


if __name__ == '__main__':
    main()
