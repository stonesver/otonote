"""Optional private accelerator. A pack contains concatenated bytes, never paths."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import tempfile
from time import monotonic

from botocore.exceptions import BotoCoreError, ClientError

from tools.r2_state import (
    SHA256, _etag, _read_inventory, _verification_identity, canonical, digest, hash_file, object_key,
)


MAX_MEMBER = 64 * 1024
MAX_PACK = 4 * 1024**3
CACHE_ERRORS = (BotoCoreError, ClientError, OSError, ValueError, KeyError, RecursionError)


def _members(manifest):
    # The immutable inventory is also the offset table. No archive names or links.
    return list(dict.fromkeys((row['sha256'], row['size']) for row in manifest['files']
                              if row['size'] <= MAX_MEMBER))


def _receipt_key(region, manifest_sha):
    return f'state/restore-readbacks/v1/{region}/{manifest_sha}.json'


def prior_readback(bucket, identity, region, reference):
    """Only the original GET receipt can supply an ETag, never the pack or its GET."""
    if (not isinstance(reference, dict) or not isinstance(reference.get('hits'), dict)
            or not all(isinstance(reference.get(k), str) and SHA256.fullmatch(reference[k])
                       for k in ('manifestSha256', 'sha256'))):
        raise ValueError('invalid restore readback reference')
    sha = reference['manifestSha256']
    try:
        item = bucket.read_manifest(_receipt_key(region, sha))
        if not item or digest(item[0]) != reference.get('sha256'):
            return {}
        receipt = json.loads(item[0])
        if (not isinstance(receipt, dict) or receipt.get('bucketIdentity') != identity
                or receipt.get('region') != region or receipt.get('manifestSha256') != sha
                or not isinstance(receipt.get('objects'), dict)):
            return {}
        result = {}
        for key, size in reference['hits'].items():
            row = receipt['objects'].get(key)
            if (isinstance(row, list) and len(row) == 2 and type(size) is int and type(row[0]) is int
                    and size == row[0] and _etag(row[1])):
                result[object_key(key)] = {'sha256': key, 'size': size, 'etag': row[1], 'prior': True}
        return result
    except CACHE_ERRORS:
        return {}


class RestorePack:
    def __init__(self, bucket, manifest, manifest_sha, stage, targets):
        self.bucket, self.manifest, self.manifest_sha = bucket, manifest, manifest_sha
        self.stage, self.targets = stage, targets
        self.region = manifest['region']
        self.prefix = f'state/restore-packs/v1/{self.region}/'
        self.members = _members(manifest)
        self.size = sum(size for _, size in self.members)
        self.seed_needed = False
        self.readback = None
        self.metrics = dict(packHits=0, packReadBytes=0, packWrittenBytes=0, packFallbacks=0)

    def restore(self):
        started = monotonic()
        if not self.members or self.size > MAX_PACK:
            return set()
        created = []
        try:
            item = self.bucket.read_small(self.prefix + 'base.json')
            self.etag = item[1] if item else None
            if not item:
                self.seed_needed = True
                return set()
            index = json.loads(item[0])
            if (not isinstance(index, dict) or index.get('region') != self.region
                    or not all(isinstance(index.get(k), str) and SHA256.fullmatch(index[k])
                               for k in ('manifestSha256', 'sha256'))):
                raise ValueError('invalid restore pack index')
            sha = index['manifestSha256']
            base = self.manifest if sha == self.manifest_sha else _read_inventory(
                self.bucket, Path(self.manifest['root']), self.region, self.manifest['selections'], sha)
            members = _members(base)
            size = sum(n for _, n in members)
            hits = set(members).intersection(self.targets)
            # Rebase only after substantial churn, not on every new checkpoint.
            if size > MAX_PACK or len(hits) * 2 < max(len(members), len(self.members)):
                self.seed_needed = True
                return set()
            with tempfile.TemporaryDirectory(dir=self.stage) as tmp:
                archive = Path(tmp) / 'pack'
                self.bucket.download_file(self.prefix + index['sha256'], archive, index['sha256'], size)
                self.metrics['packReadBytes'] = size
                with archive.open('rb') as stream:
                    for key, length in members:
                        data = stream.read(length)
                        if len(data) != length or digest(data) != key:
                            raise ValueError('invalid restore pack member')
                        if (key, length) in hits:
                            target = self.targets[key, length]
                            with target.open('xb') as output:
                                created.append(target)
                                output.write(data)
                            if hash_file(target) != (key, length):
                                raise ValueError('invalid staged restore member')
            if isinstance(index.get('readbackSha256'), str) and SHA256.fullmatch(index['readbackSha256']):
                self.readback = dict(manifestSha256=sha, sha256=index['readbackSha256'], hits=dict(hits))
            self.metrics['packHits'] = len(hits)
            return hits
        except CACHE_ERRORS:
            for target in created:
                target.unlink(missing_ok=True)
            self.metrics['packFallbacks'] = 1
            return set()
        finally:
            self.metrics['packReadSeconds'] = round(monotonic() - started, 3)

    def seed(self, verified, root):
        if not self.seed_needed:
            return
        started = monotonic()
        try:
            with tempfile.TemporaryDirectory(dir=self.stage) as tmp:
                archive = Path(tmp) / 'pack'
                hasher = hashlib.sha256()
                with archive.open('wb') as stream:
                    for key, size in self.members:
                        path = root / self.targets[key, size].relative_to(self.stage)
                        with path.open('rb') as source:
                            data = source.read(size + 1)
                        if len(data) != size or digest(data) != key:
                            raise ValueError('restore pack source changed')
                        stream.write(data)
                        hasher.update(data)
                sha, size = hasher.hexdigest(), self.size
                name = self.prefix + sha
                if self.bucket.put_file_new(name, archive, sha, size):
                    self.metrics['packWrittenBytes'] = size
                if not self.bucket.verify_file(name, sha, size):
                    raise ValueError('restore pack readback failed')
            index = dict(region=self.region, manifestSha256=self.manifest_sha, sha256=sha)
            # Only a cold, complete restore can create the immutable readback receipt.
            rows = {key: [size, evidence['etag']] for key, size in self.members
                    if (evidence := verified.get(object_key(key)))}
            if rows:
                receipt = canonical(dict(bucketIdentity=_verification_identity(self.bucket), region=self.region,
                                         manifestSha256=self.manifest_sha, objects=rows))
                key = _receipt_key(self.region, self.manifest_sha)
                self.bucket.put_manifest_new(key, receipt)
                item = self.bucket.read_manifest(key)
                if item and item[0] == receipt:
                    index['readbackSha256'] = digest(receipt)
            self.bucket.replace_small(self.prefix + 'base.json', canonical(index), self.etag)
        except CACHE_ERRORS:
            self.metrics['packFallbacks'] = 1
        finally:
            self.metrics['packWriteSeconds'] = round(monotonic() - started, 3)
