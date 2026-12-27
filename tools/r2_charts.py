"""Private, content-addressed chart bodies. Authorization remains per logical path."""
from __future__ import annotations

import json
import re

from tools.r2_content import SHA256, SMALL_LIMIT, _run_bounded, canonical, digest
from tools.r2_verified_release import ETAG, _immutable, _json, catalog_prefix

CHART_STORAGE = 'sha256-v1'
CHART = re.compile(r'(en|zh-CN)/music-charts/music-chart-[0-9]+\.json\Z')
PREFIX = 'content/charts/'


def chart_key(sha):
    if not SHA256.fullmatch(sha):
        raise ValueError('invalid chart digest')
    return PREFIX + sha


def chart_records(manifest):
    """Only marked snapshots resolve charts through their existing locale records."""
    if 'chartStorage' not in manifest:
        return {}
    if manifest['chartStorage'] != CHART_STORAGE:
        raise ValueError('unsupported chart storage')
    charts = {}
    sizes = {}
    for locale in ('en', 'zh-CN'):
        for key, entry in manifest['locales'][locale]['files'].items():
            path = entry['path']
            expected = locale + '/' + key.removeprefix('projection/')
            if not (CHART.fullmatch(path) or CHART.fullmatch(expected)):
                continue
            sha, size = entry['sha256'], entry['bytes']
            if (path != expected or not key.startswith('projection/')
                    or not isinstance(sha, str) or not SHA256.fullmatch(sha)
                    or type(size) is not int or not 0 < size <= SMALL_LIMIT
                    or sizes.setdefault(sha, size) != size):
                raise ValueError('invalid shared chart record')
            charts[path] = (sha, size)
    return charts


def _evidence(bucket, identifier, manifest_sha):
    item = bucket.get(catalog_prefix(identifier) + 'charts.json')
    if not item:
        return {}
    value = _json(item[0])
    etags = value.get('etags')
    if (value.get('schemaVersion') != 1 or value.get('manifestSha256') != manifest_sha
            or not isinstance(etags, dict) or not etags
            or any(not SHA256.fullmatch(sha) or not isinstance(tag, str) or not ETAG.fullmatch(tag)
                   for sha, tag in etags.items())):
        raise ValueError('invalid chart readback evidence')
    return etags


def local_charts(target, manifest, files):
    """Check logical inventory before omitting charts from the physical release tree."""
    charts = chart_records(manifest)
    if 'chartStorage' in manifest and {name for name in files if CHART.fullmatch(name)} != charts.keys():
        raise ValueError('chart inventory differs from manifest')
    for name, (sha, size) in charts.items():
        if files[name] != sha or (target / name).stat().st_size != size:
            raise ValueError('chart identity differs from manifest')
    return charts


def upload_charts(bucket, target, identifier, manifest_sha, charts, workers):
    """First use requires a SHA readback. Reuse requires that evidence and a fresh LIST."""
    if not charts:
        return {}
    unique = {sha: (target / name, size) for name, (sha, size) in charts.items()}
    present = bucket.list_identities(PREFIX)
    sealed = _evidence(bucket, identifier, manifest_sha)
    known = sealed.copy()
    existing = {sha for sha in unique if chart_key(sha) in present}
    if existing and not known:
        for key in ('content/current.json', 'content/jp/current.json', 'content/previous.json', 'content/jp/previous.json'):
            item = bucket.get(key)
            if item:
                pointer = json.loads(item[0])
                known.update(_evidence(bucket, pointer['manifest'].split('/')[3], pointer['sha256']))
                if existing <= known.keys():
                    break

    def transfer(item):
        sha, (path, size) = item
        key = chart_key(sha)
        if sha in known and present.get(key) == (size, known[sha]):
            return sha, known[sha], False, True
        created = False
        if key not in present:
            raw = path.read_bytes()
            if digest(raw) != sha:
                raise ValueError('prepared chart changed')
            created = bucket.put_new(key, raw, content_type='application/json', cache_control='no-store', sha256=sha)
        value = bucket.get(key)
        if not value or len(value[0]) != size or digest(value[0]) != sha or not ETAG.fullmatch(value[1]):
            raise ValueError('immutable chart failed readback')
        return sha, value[1], created, False

    outcomes = _run_bounded(unique.items(), transfer, workers)
    # Publisher-only evidence. The gateway never reads this catalog.
    etags = {sha: tag for sha, tag, _, _ in outcomes}
    if sealed != etags:
        _immutable(bucket, catalog_prefix(identifier) + 'charts.json',
                   canonical({'schemaVersion': 1, 'manifestSha256': manifest_sha, 'etags': etags}))
    return {'chartFiles': len(charts), 'uniqueCharts': len(unique),
            'chartsUploaded': sum(row[2] for row in outcomes),
            'chartsWithoutReadback': sum(row[3] for row in outcomes)}


def verify_charts(bucket, manifest, manifest_sha):
    charts = chart_records(manifest)
    if charts:
        etags = _evidence(bucket, manifest['root'].split('/')[3], manifest_sha)
        present = bucket.list_identities(PREFIX)
        for sha, size in charts.values():
            if sha not in etags or present.get(chart_key(sha)) != (size, etags[sha]):
                raise ValueError('verified chart is missing or changed')
    return charts
