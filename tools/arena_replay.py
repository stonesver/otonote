"""Prepare and compare private Global Arena replay runs with an audited native runner."""
import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
import subprocess
import tempfile
from zoneinfo import ZoneInfo

from tools.arena_content import GLOBAL_REVIEW_RELEASE, build_arena_content
from tools.current_client import APKSIG_SHA256, CERTIFICATE, file_hash, inspect_apk, verify_apk_signature
from tools.r2_content import SHA256, canonical, digest
from tools.recompute_published_rankings import unpack_arena_review_bundle


def probes(data):
    """Supply inputs only. The client under test must resolve the answers."""
    bands = {row['id']: int(row['bandId']) for row in data['leagues']}
    edges = set()
    for row in data['seasons'] + data['regulations']:
        start, stop = (int(datetime.fromisoformat(row[key]).timestamp()) for key in ('validFrom', 'validUntil'))
        for band in ([bands[row['leagueId']]] if 'leagueId' in row else bands.values()):
            edges.update((band, t) for t in (start-1, start, stop-1, stop))
    points = {(int(row['bandId']), row['threshold'] + delta)
              for row in data['ranks'] for delta in (-1, 0, 1) if row['threshold'] + delta >= 0}
    suite = dict(conditions=[dict(bandId=b, utcSecond=t) for b, t in sorted(edges)],
                 ranks=[dict(bandId=b, points=p) for b, p in sorted(points)],
                 basePoints=[dict(tier=t, players=n, place=p) for t, n, p in
                             sorted((r['tier'], r['players'], r['place']) for r in data['basePoints'])])
    if data['dailyReward']:
        zone = ZoneInfo(data['timeZone'])
        season = max(data['seasons'], key=lambda row: row['validFrom'])
        start = datetime.fromisoformat(season['validFrom']).astimezone(zone)
        reset = (start + timedelta(days=1)).replace(hour=4, minute=0, second=0)
        if reset - timedelta(minutes=5) < start:
            reset += timedelta(days=1)
        if reset + timedelta(seconds=1) >= datetime.fromisoformat(season['validUntil']):
            raise ValueError('no in-season daily reset window')
        stamp = int(reset.timestamp())
        choices = sorted(set(bands.values()))
        if len(choices) < 2:
            raise ValueError('cross-band rewards require two bands')
        first, other = choices[:2]
        suite['rewards'] = [
            dict(priorDailyCount=count, priorBandId=first, lastRecordedUtcSecond=stamp-300,
                 bandId=band, utcSecond=stamp+delta)
            for count in range(data['dailyReward']['limit']+1)
            for band in (first, other) for delta in (-1, 0, 1)]
    if not all(suite.values()):
        raise ValueError('empty Arena probe group')
    return suite


def identity(apk, release, jar):
    package = inspect_apk(apk)
    sha = file_hash(apk)
    if (package['packageName'] not in ('com.bilibili.sirius.official', 'com.bilibili.sirius')
            or not sha.startswith(GLOBAL_REVIEW_RELEASE.fullmatch(release)[2])):
        raise ValueError('APK does not match the Global release')
    verify_apk_signature(apk, jar, CERTIFICATE)
    return dict(contentReleaseId=release, apkSha256=sha, versionName=package['versionName'],
                versionCode=package['versionCode'], packageName=package['packageName'])


def check_run(run, binding, suite):
    if run.get('status') != 'passed' or run.get('binding') != binding:
        raise ValueError('native replay failed or used a different input')
    results = run['results']
    if set(results) != set(suite):
        raise ValueError('native replay group mismatch')
    for group, cases in suite.items():
        rows = results[group]
        if not isinstance(rows, list) or len(rows) != len(cases):
            raise ValueError('incomplete native replay')
        for row in rows:
            if group == 'basePoints':
                valid = type(row) is int
            elif group == 'conditions' and row is None:
                continue  # Outside an active period.
            else:
                valid = (isinstance(row, list) and len(row) == {'conditions': 6, 'ranks': 3, 'rewards': 2}[group]
                         and all(type(n) is int for n in row))
            if not valid:
                raise ValueError('invalid native observation')
    if not any(results['conditions']):
        raise ValueError('no active stage observed')
    return results


def replay(args):
    target = json.loads(args.target.read_bytes())
    before, after = target['priorReleaseId'], target['contentReleaseId']
    if (not all(GLOBAL_REVIEW_RELEASE.fullmatch(r) for r in (before, after))
            or before == after or not SHA256.fullmatch(target['manifestSha256'])):
        raise ValueError('expected a two-release Global target')
    if file_hash(args.apksig) != APKSIG_SHA256:
        raise ValueError('unrecognized signature verifier')
    clients = [identity(args.prior_apk, before, args.apksig), identity(args.candidate_apk, after, args.apksig)]
    with tempfile.TemporaryDirectory() as d:
        root = Path(d) / 'input'
        path, _ = unpack_arena_review_bundle(args.bundle.read_bytes(), args.bundle_sha256, root)
        review = json.loads(path.read_bytes())
        if (review.get('renewedFrom', review['sourceReleaseId']) != before
                or review['masterVersion'] != GLOBAL_REVIEW_RELEASE.fullmatch(after)[1]):
            raise ValueError('review does not match target')
        if review.get('rewardGroups'):
            raise ValueError('item reward groups require additional probes')
        data = build_arena_content(root, review['sourceReleaseId'], 'global', review=review)
        if review.get('dailyReward') and not data['dailyReward']:
            raise ValueError('unverified daily reward rules')
        suite = probes(data)
    output = args.output
    output.mkdir(mode=0o700)
    raw = canonical(suite)
    (output/'probes.json').write_bytes(raw)
    for client in clients:
        client.update(probeSha256=digest(raw), bundleSha256=args.bundle_sha256)
    clients[1]['manifestSha256'] = target['manifestSha256']
    (output/'clients.json').write_bytes(canonical(clients))
    counts = {k: len(v) for k, v in suite.items()}
    if not args.runner:
        return dict(status='blocked', reason='native_runner_required', cases=counts)
    observed = []
    summaries = []
    for role, apk, binding in zip(('prior', 'candidate'), (args.prior_apk, args.candidate_apk), clients):
        request = canonical(dict(binding=binding, probes=suite))
        result = subprocess.run([str(args.runner.resolve()), str(apk.resolve())], input=request,
                                stdout=subprocess.PIPE, check=True)
        run = json.loads(result.stdout)
        results = check_run(run, binding, suite)
        observed.append(results)
        summaries.append({key: digest(canonical(rows)) for key, rows in results.items()})
        (output/(role+'.json')).write_bytes(canonical(run))
    changes = {key: [i for i, pair in enumerate(zip(observed[0][key], observed[1][key])) if pair[0] != pair[1]]
               for key in suite}
    (output/'differences.json').write_bytes(canonical(changes))
    (output/'result-hashes.json').write_bytes(canonical(dict(prior=summaries[0], candidate=summaries[1])))
    return dict(status='changed' if any(changes.values()) else 'matched', cases=counts,
                differences={key: len(v) for key, v in changes.items()})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('prior-apk', 'candidate-apk', 'apksig', 'target', 'bundle', 'output'):
        parser.add_argument('--'+name, type=Path, required=True)
    parser.add_argument('--bundle-sha256', required=True)
    parser.add_argument('--runner', type=Path, help='trusted offline test executable, no network required')
    result = replay(parser.parse_args())
    print(json.dumps(result))
    return 0 if result['status'] == 'matched' else 1


if __name__ == '__main__':
    raise SystemExit(main())
