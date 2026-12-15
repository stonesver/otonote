"""Build a local, digest-bound repair object for a published trial."""
import argparse
import json
from copy import deepcopy
from pathlib import Path

from tools.r2_content import canonical, digest
from tools.review_data_repair import repair_trial
from tools.scoring_content import TRIAL_FIELDS


def prepare(master, release, version, event_id):
    manifest = json.loads((release / 'manifest.json').read_bytes())
    if manifest['releaseRecord']['masterVersion'] != version:
        raise ValueError('trial Master version differs from published version')
    files = manifest['locales']['zh-CN']['files']

    def published(key):
        record = files[key]
        raw = (release / record['path']).read_bytes()
        if digest(raw) != record['sha256']:
            raise ValueError(f'published file does not match manifest: {key}')
        return json.loads(raw)

    rules = published('supplemental/formal-scoring-rules.json')
    hashes = rules['masterSha256']

    def source(name):
        key = 'Master' + name
        raw = (master / (key + '.json')).read_bytes()
        if key in hashes and digest(raw) != hashes[key]:
            raise ValueError(f'{key} differs from published Master')
        return json.loads(raw)['_allData']

    if not any(r['_id'] == event_id and r['_eventType'] == 2 for r in source('Event')):
        raise ValueError('trial event missing from Master')

    def scoped(name):
        return [r for r in source(name) if r['_eventId'] == event_id]

    songs = scoped('TryMusic')
    tables = {name: scoped(name) for name in TRIAL_FIELDS}
    # Dry run the same catalog and event restrictions as the publication worker.
    repair_trial(deepcopy(rules), rules, published('projection/catalog.json'),
                 published('projection/game-modes.json')['events']['records'],
                 event_id, songs, tables)
    return {'region': manifest['region'], 'masterVersion': version, 'songs': songs, 'trialTables': tables}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--master', type=Path, required=True)
    parser.add_argument('--master-version', required=True)
    parser.add_argument('--release', type=Path, required=True)
    parser.add_argument('--event-id', type=int, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    bundle = prepare(args.master, args.release, args.master_version, args.event_id)
    body = canonical(bundle)
    key = digest(body)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / key).write_bytes(body)
    print(json.dumps({'target': f'trial-rules-{args.event_id}:{key}', 'songs': len(bundle['songs']),
                      **{name: len(rows) for name, rows in bundle['trialTables'].items()}}))


if __name__ == '__main__':
    main()
