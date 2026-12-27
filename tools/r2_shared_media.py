"""Versioned logical media paths backed by verified, shared immutable R2 bytes.

A catalog is evidence of an earlier complete SHA-256 readback. Reuse additionally
requires a fresh strongly consistent listing with the same object ETag and size.
Neither a filename hash nor self-declared object metadata is first-use evidence.
"""
from __future__ import annotations

import json
import mimetypes
from pathlib import Path
import re
import time

from tools.r2_charts import local_charts, upload_charts, verify_charts
from tools.r2_content import (SHA256, RELEASE, SMALL_LIMIT, canonical, digest, check_public_path,
                              file_hash, same_object, _run_bounded)

LAYOUT = "shared-media-v1"
LAYOUT_V2 = "shared-media-v2"
LAYOUTS = (LAYOUT, LAYOUT_V2)
MAX_INDEX = 4 * 1024 * 1024
MAX_FILES = 100_000
MEDIA_FIELDS = {"sha256", "bytes", "etag", "contentType"}
REGIONS = ("global", "jp")


def is_shared(name):
    # This includes model/motion JSON: internal blob reads preserve the logical
    # response URL, so relative texture and animation URLs keep their base.
    return name.startswith("public/")


def shard_name(name):
    return digest(name.encode())[0]


def descriptor_key(release_id):
    if not RELEASE.fullmatch(release_id):
        raise ValueError("invalid shared media release")
    return f"content/storage/{release_id}/descriptor.json"


def blob_key(sha):
    if not isinstance(sha, str) or not SHA256.fullmatch(sha):
        raise ValueError("invalid shared media digest")
    return "content/blobs/" + sha


def _json(raw, *, limit=MAX_INDEX):
    if not isinstance(raw, bytes) or len(raw) > limit:
        raise ValueError("invalid shared media index size")
    def pairs(values):
        result = {}
        for key, value in values:
            if key in result:
                raise ValueError("duplicate shared media index key")
            result[key] = value
        return result
    value = json.loads(raw, object_pairs_hook=pairs)
    if not isinstance(value, dict):
        raise ValueError("invalid shared media index")
    return value


def _record(record, layout=LAYOUT):
    if (not isinstance(record, dict) or not MEDIA_FIELDS <= set(record)
            or set(record) - MEDIA_FIELDS - {"firstPublishedAt"}
            or not isinstance(record["sha256"], str) or not SHA256.fullmatch(record["sha256"])
            or type(record["bytes"]) is not int or record["bytes"] < 0
            or not isinstance(record["etag"], str) or not re.fullmatch(r'"[A-Za-z0-9-]{1,128}"', record["etag"])
            or not isinstance(record["contentType"], str)
            or not re.fullmatch(r"[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+", record["contentType"])):
        raise ValueError("invalid shared media record")
    if "firstPublishedAt" in record:
        stamp = record["firstPublishedAt"]
        if layout != LAYOUT_V2 or type(stamp) is not int or stamp <= 0:
            raise ValueError("invalid shared media first publication time")
    return record


class SharedMediaResolver:
    """Bounded per-release control reader, also used by the prerender S3 adapter."""
    def __init__(self, control, release_id, manifest_raw):
        self.control, self.release_id = control, release_id
        self.prefix = descriptor_key(release_id).rsplit("/", 1)[0] + "/"
        raw = control(descriptor_key(release_id))
        self.descriptor = None
        self.cache = {}
        if raw is None:
            return
        value = _json(raw)
        if (value.get("schemaVersion") != 1 or value.get("layout") not in LAYOUTS
                or value.get("releaseId") != release_id
                or value.get("manifestSha256") != digest(manifest_raw)
                or not isinstance(value.get("inventorySha256"), str)
                or not SHA256.fullmatch(value["inventorySha256"])
                or not isinstance(value.get("shards"), dict) or len(value["shards"]) > 16):
            raise ValueError("shared media descriptor binding mismatch")
        for name, spec in value["shards"].items():
            if (not re.fullmatch("[a-f0-9]", name) or not isinstance(spec, dict)
                    or set(spec) != {"sha256", "bytes"} or not isinstance(spec["sha256"], str)
                    or not SHA256.fullmatch(spec["sha256"]) or type(spec["bytes"]) is not int
                    or not 0 < spec["bytes"] <= MAX_INDEX):
                raise ValueError("invalid shared media shard descriptor")
        self.descriptor = value

    def shard(self, name):
        if name in self.cache:
            return self.cache[name]
        spec = self.descriptor["shards"].get(name)
        if spec is None:
            return {}
        raw = self.control(self.prefix + name + ".json")
        if raw is None or len(raw) != spec["bytes"] or digest(raw) != spec["sha256"]:
            raise ValueError("shared media shard is missing or damaged")
        value = _json(raw)
        files = value.get("files")
        if (value.get("schemaVersion") != 1 or value.get("releaseId") != self.release_id
                or not isinstance(files, dict) or len(files) > MAX_FILES):
            raise ValueError("invalid shared media shard")
        for path, record in files.items():
            check_public_path(path)
            if not is_shared(path) or shard_name(path) != name:
                raise ValueError("invalid shared media logical path")
            _record(record, self.descriptor["layout"])
        self.cache[name] = files
        return files

    def resolve(self, name):
        check_public_path(name)
        if self.descriptor is None or not is_shared(name):
            return None
        record = self.shard(shard_name(name)).get(name)
        if record is None:
            raise FileNotFoundError("shared media path is absent")
        return {**record, "key": blob_key(record["sha256"])}

    def all_records(self):
        if self.descriptor is None:
            return {}
        files = {}
        for name in self.descriptor["shards"]:
            files.update(self.shard(name))
            if len(files) > MAX_FILES:
                raise ValueError("shared media inventory exceeds limit")
        return files


def _control(bucket):
    def read(key):
        value = bucket.get(key)
        return value[0] if value else None
    return read


def first_seen_key(region):
    if region not in REGIONS:
        raise ValueError("invalid shared media region")
    return f"content/reviews/{region}/media-first-seen.json"


def _first_seen(raw, region):
    value = _json(raw, limit=SMALL_LIMIT)
    entries = value.get("bySha256")
    if (value.get("schemaVersion") != 1 or value.get("region") != region
            or type(value.get("updatedAt")) is not int or value["updatedAt"] <= 0
            or not isinstance(entries, dict)):
        raise ValueError("invalid media first seen ledger")
    for sha, stamp in entries.items():
        if not SHA256.fullmatch(sha) or type(stamp) is not int or stamp <= 0:
            raise ValueError("invalid media first seen entry")
    return entries


def load_first_seen(bucket, region):
    """Read the public first-publication ledger. A missing ledger is empty."""
    item = bucket.get(first_seen_key(region))
    return _first_seen(item[0], region) if item else {}


def merge_first_seen(bucket, region, shas, now, *, first_published_at=None):
    """Append newly public media without changing already recorded times."""
    stamp = now if first_published_at is None else first_published_at
    if type(now) is not int or type(stamp) is not int or not 0 < stamp <= now:
        raise ValueError("invalid media first seen timestamp")
    key = first_seen_key(region)
    shas = set(shas)
    if any(not isinstance(sha, str) or not SHA256.fullmatch(sha) for sha in shas):
        raise ValueError("invalid shared media digest")
    for _ in range(8):
        item = bucket.get(key)
        merged = _first_seen(item[0], region) if item else {}
        added = shas - merged.keys()
        if not added:
            return merged
        merged.update(dict.fromkeys(added, stamp))
        raw = canonical({"schemaVersion": 1, "region": region, "updatedAt": now, "bySha256": merged})
        if len(raw) > SMALL_LIMIT:
            raise ValueError("media first seen ledger exceeds R2 control object size limit")
        try:
            bucket.replace(key, raw, item[1] if item else None,
                           content_type="application/json", cache_control="no-store")
        except ValueError:
            continue  # A concurrent grant recorded its own media first.
        return merged
    raise ValueError("media first seen ledger changed during publication")


def snapshot_media_shas(bucket, pointer, region):
    """Read the verified shared inventory bound to the public pointer."""
    key = pointer["manifest"].lstrip("/")
    identifier = key.split("/")[2]
    read = _control(bucket)
    if read(descriptor_key(identifier)) is None:
        return set()
    raw = read(key)
    if raw is None:
        raise ValueError("verified public manifest is missing")
    from tools.materialize_r2_content import parse_manifest
    parse_manifest(raw, pointer, identifier, region)
    resolver = SharedMediaResolver(read, identifier, raw)
    return {record["sha256"] for record in resolver.all_records().values()}


def record_first_published(bucket, pointer, region):
    """Start the cache window after authorization and before the public pointer CAS."""
    shas = snapshot_media_shas(bucket, pointer, region)
    if shas:
        merge_first_seen(bucket, region, shas, int(time.time()))


def _verified_etag(bucket, key, sha, size):
    if hasattr(bucket, "verified_etag"):
        return bucket.verified_etag(key, sha, size)
    value = bucket.get(key)
    return value[1] if value and len(value[0]) == size and digest(value[0]) == sha else None


def _immutable(bucket, key, raw, *, mime="application/json"):
    if len(raw) > MAX_INDEX:
        raise ValueError("shared media control object exceeds limit")
    old = bucket.get(key)
    if old is None:
        bucket.put_new(key, raw, content_type=mime, cache_control="public, max-age=31536000, immutable", sha256=digest(raw))
        old = bucket.get(key)
    if old is None or old[0] != raw:
        raise ValueError("immutable shared media index differs")


def _catalogs(bucket, release_id, manifest_raw):
    read = _control(bucket)
    candidates = {release_id: manifest_raw}
    # Both regions may reuse each other's already verified immutable bytes.
    for key in ("content/current.json", "content/previous.json", "content/jp/current.json", "content/jp/previous.json"):
        pointer_raw = read(key)
        if pointer_raw is None:
            continue
        pointer = _json(pointer_raw)
        match = re.fullmatch(r"/content/releases/([a-f0-9]{24})/manifest.json", pointer.get("manifest", ""))
        if pointer.get("schemaVersion") != 1 or not match or not isinstance(pointer.get("sha256"), str) or not SHA256.fullmatch(pointer["sha256"]):
            raise ValueError("invalid shared media reuse pointer")
        raw = read(pointer["manifest"].lstrip("/"))
        if raw is None or digest(raw) != pointer["sha256"]:
            raise ValueError("shared media reuse manifest is missing or damaged")
        candidates[match[1]] = raw
    known = {}
    for identifier, raw in candidates.items():
        resolver = SharedMediaResolver(read, identifier, raw)
        for record in resolver.all_records().values():
            key = blob_key(record["sha256"])
            value = (record["bytes"], record["etag"])
            if key in known and known[key] != value:
                raise ValueError("conflicting shared media validation records")
            known[key] = value
    return known


def seal_media_index(bucket, release_id, manifest_raw, files, media, region):
    """Seal immutable shards, carrying publication times from the region's ledger."""
    read = _control(bucket)
    resolver = SharedMediaResolver(read, release_id, manifest_raw)
    layout = resolver.descriptor["layout"] if resolver.descriptor else LAYOUT_V2
    first_seen = load_first_seen(bucket, region) if layout == LAYOUT_V2 else {}
    descriptor = {"schemaVersion": 1, "layout": layout, "releaseId": release_id,
                  "manifestSha256": digest(manifest_raw), "inventorySha256": digest(canonical(files)), "shards": {}}
    shards = {}
    for name, row in media.items():
        record = {field: row[field] for field in MEDIA_FIELDS}
        shards.setdefault(shard_name(name), {})[name] = _record(record, layout)

    for name, records in sorted(shards.items()):
        key = resolver.prefix + name + ".json"
        raw = read(key)
        if raw is None:
            for record in records.values():
                if record["sha256"] in first_seen:
                    record["firstPublishedAt"] = first_seen[record["sha256"]]
            raw = canonical({"schemaVersion": 1, "releaseId": release_id, "files": records})
        else:
            # A retry preserves a previously written shard even if another
            # publication has added timestamps since this upload began.
            value = _json(raw)
            stored = value.get("files")
            if (value.get("schemaVersion") != 1 or value.get("releaseId") != release_id
                    or not isinstance(stored, dict) or stored.keys() != records.keys()):
                raise ValueError("immutable shared media index differs")
            for path, row in stored.items():
                _record(row, layout)
                if any(row[field] != records[path][field] for field in MEDIA_FIELDS):
                    raise ValueError("immutable shared media index differs")
        _immutable(bucket, key, raw)
        descriptor["shards"][name] = {"sha256": digest(raw), "bytes": len(raw)}
    _immutable(bucket, descriptor_key(release_id), canonical(descriptor))
    return layout


def upload(bucket, release, pointer_bytes, manifest, files, workers, *, region, progress=None):
    release_id = manifest["root"].split("/")[-2]
    base = f"content/releases/{release_id}/"
    manifest_raw = (release / "manifest.json").read_bytes()
    old_descriptor = bucket.get(descriptor_key(release_id))
    if old_descriptor is None and bucket.get(base + "manifest.json") is not None:
        raise ValueError("existing direct release cannot change its storage layout")
    charts = local_charts(release, manifest, files)
    stats = upload_charts(bucket, release, release_id, files["manifest.json"], charts, workers)
    known = _catalogs(bucket, release_id, manifest_raw)
    # Listing compares present object identities with previous complete readbacks.
    present = bucket.list_identities("content/blobs/") if known else {}
    media = {name: sha for name, sha in files.items() if is_shared(name)}
    unique = {}
    for name, sha in media.items():
        path = release / name
        size = path.stat().st_size
        if sha in unique and unique[sha][1] != size:
            raise ValueError("inconsistent shared media size")
        unique[sha] = (path, size)

    def transfer(item):
        sha, (path, size) = item
        key = blob_key(sha)
        if key in known and known[key][0] == size and present.get(key) == known[key]:
            return sha, known[key][1], False, True
        etag = _verified_etag(bucket, key, sha, size)
        created = False
        if etag is None:
            opts = dict(content_type="application/octet-stream", cache_control="public, max-age=31536000, immutable", sha256=sha)
            created = (bucket.put_file_new(key, path, size=size, **opts) if hasattr(bucket, "put_file_new")
                       else bucket.put_new(key, path.read_bytes(), **opts))
            etag = _verified_etag(bucket, key, sha, size)
            if etag is None:
                raise ValueError("immutable shared media blob has different bytes")
        _record({"sha256": sha, "bytes": size, "etag": etag, "contentType": "application/octet-stream"})
        return sha, etag, created, False

    outcomes = _run_bounded(sorted(unique.items()), transfer, workers, progress=progress)
    identities = {sha: etag for sha, etag, _, _ in outcomes}
    records = {name: {"sha256": sha, "bytes": (release / name).stat().st_size,
                      "etag": identities[sha], "contentType": mimetypes.guess_type(name)[0] or "application/octet-stream"}
               for name, sha in media.items()}

    def direct(item):
        name, sha = item
        path = release / name
        size = path.stat().st_size
        key = base + name
        if same_object(bucket, key, sha, size):
            return False
        opts = dict(content_type=mimetypes.guess_type(name)[0] or "application/octet-stream",
                    cache_control="public, max-age=31536000, immutable", sha256=sha)
        created = (bucket.put_file_new(key, path, size=size, **opts) if hasattr(bucket, "put_file_new")
                   else bucket.put_new(key, path.read_bytes(), **opts))
        if not same_object(bucket, key, sha, size):
            raise ValueError("immutable R2 content key has different bytes")
        return created

    direct_outcomes = _run_bounded(sorted((name, sha) for name, sha in files.items()
                                         if not is_shared(name) and name not in charts and name != "manifest.json"), direct, workers, progress=progress)
    from tools.content_publication import verify_tree
    verify_tree(release, files, exclude=(".receipt.json",))
    layout = seal_media_index(bucket, release_id, manifest_raw, files, records, region)
    direct_outcomes.append(direct(("manifest.json", files["manifest.json"])))
    return {"region": region, "releaseId": release_id,
            "pointerSha256": digest(pointer_bytes), "files": len(files), "layout": layout,
            **stats,
            "uploaded": sum(direct_outcomes) + sum(row[2] for row in outcomes) + stats.get("chartsUploaded", 0),
            "reused": (len(direct_outcomes) - sum(direct_outcomes) + sum(not row[2] for row in outcomes)
                       + stats.get("uniqueCharts", 0) - stats.get("chartsUploaded", 0)),
            "mediaFiles": len(media), "uniqueMedia": len(unique), "mediaWithoutReadback": sum(row[3] for row in outcomes)}


def verify_release(bucket, release, manifest, files, workers, progress=None):
    """Validate the complete logical inventory before pointer CAS; legacy fallback."""
    inventory = {name: {'sha256': sha, 'bytes': (release / name).stat().st_size}
                 for name, sha in files.items()}
    return verify_inventory(bucket, (release / 'manifest.json').read_bytes(), inventory, workers, progress)


def verify_inventory(bucket, manifest_raw, inventory, workers, progress=None):
    """Verify previously uploaded bytes from a sealed publication inventory."""
    manifest = json.loads(manifest_raw)
    files = {name: record['sha256'] for name, record in inventory.items()}
    release_id = manifest["root"].split("/")[-2]
    resolver = SharedMediaResolver(_control(bucket), release_id, manifest_raw)
    if resolver.descriptor is None:
        return False
    if resolver.descriptor["inventorySha256"] != digest(canonical(files)):
        raise ValueError("shared media inventory binding mismatch")
    charts = verify_charts(bucket, manifest, digest(manifest_raw))
    for name, (sha, size) in charts.items():
        if files.get(name) != sha or inventory[name]['bytes'] != size:
            raise ValueError("shared chart inventory mismatch")
    media = resolver.all_records()
    expected = {name: sha for name, sha in files.items() if is_shared(name)}
    if set(media) != set(expected):
        raise ValueError("shared media inventory is incomplete")
    present = bucket.list_identities("content/blobs/")
    for name, record in media.items():
        size = inventory[name]['bytes']
        if record["sha256"] != expected[name] or record["bytes"] != size:
            raise ValueError("shared media inventory differs from local content")
        if present.get(blob_key(record["sha256"])) != (size, record["etag"]):
            raise ValueError("verified shared media object is missing or changed")
    base = f"content/releases/{release_id}/"
    def verify(item):
        name, sha = item
        if not same_object(bucket, base + name, sha, inventory[name]['bytes']):
            raise ValueError("R2 release is incomplete or changed")
    _run_bounded(((name, sha) for name, sha in files.items() if not is_shared(name) and name not in charts),
                 verify, workers, progress=progress)
    return True
