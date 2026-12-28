"""Read-only update health sampling; bounded alerts go to private state and logs."""
import argparse
from contextlib import closing
import datetime as dt
from http.client import HTTPException, HTTPSConnection
import json
import math
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
from urllib.parse import urlsplit

from tools.client_compatibility import FIELDS, result_fields
from tools.materialize_r2_content import parse_pointer
from tools.r2_content import S3Bucket, baseline, digest
from tools.r2_run_record import key, validate
from tools.r2_schedule import GRACE_SECONDS, EXTERNAL_GRACE_SECONDS, last_due_slot, parse_slot

REGIONS = ('global', 'jp')
CODES = {'worker_errors', 'worker_budget', 'worker_metrics_stale', 'schedule_stale', 'receipt_missing', 'poll_stale', 'run_stuck', 'run_failed', 'delivery_unknown',
         'delivery_lag', 'remote_unavailable', 'ranking_stale', 'ranking_paused', 'disk_budget',
         'trigger_failed', 'trigger_unconfirmed', 'trigger_stale'}


def timestamp(value):
    result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('timezone required')
    return result.timestamp()


def read_json(path, now, max_age=None, *, limit=1024 * 1024):
    path = Path(path)
    stat = path.stat()
    if path.is_symlink() or not path.is_file() or stat.st_size > limit:
        raise ValueError('unsafe sample')
    if max_age is not None and not -60 <= now - stat.st_mtime <= max_age:
        raise ValueError('stale sample')
    with path.open('rb') as source:
        raw = source.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('oversized sample')
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError('invalid sample')
    return value


def site_receipt(data, region):
    code = data['codeId']
    if data['schemaVersion'] != 1 or data['region'] != region or not re.fullmatch('[a-f0-9]{24}', code):
        raise ValueError('invalid static site receipt')
    pointer, release = parse_pointer(json.dumps(data['pointer']), region)
    row = {'releaseId': release, 'manifestSha256': pointer['sha256'], 'renderPair': data['pair']}
    snapshot = release
    if 'libraryPointers' in pointer:
        other = 'jp' if region == 'global' else 'global'
        libraries = pointer['libraryPointers']
        if not isinstance(libraries, dict) or libraries.keys() != {other}:
            raise ValueError('invalid library pointers')
        if libraries[other] is not None:
            library, identity = parse_pointer(json.dumps(libraries[other]), other)
            row['library'] = {'releaseId': identity, 'manifestSha256': library['sha256']}
        # publish_prerender.read_inputs includes the counterpart in the HTML identity.
        vector = json.dumps(libraries, ensure_ascii=False, separators=(',', ':'))
        snapshot = digest((release + vector).encode())[:24]
    if row['renderPair'] != code + '-' + snapshot:
        raise ValueError('mismatched static site receipt')
    return row


def site_delivery(origin):
    rows = {}
    try:
        url = urlsplit(origin)
        if not url.hostname or url.username is not None or origin != 'https://' + url.netloc:
            return rows
        port = url.port
    except ValueError:
        return rows
    for region in REGIONS:
        try:
            # A direct GET cannot follow a redirect to another host or to the origin.
            with closing(HTTPSConnection(url.hostname, port, timeout=4)) as connection:
                connection.request('GET', f'/site-status/{region}.json',
                                   headers={'User-Agent': 'OurNotes-Static-Delivery/1.0', 'Cache-Control': 'no-cache'})
                with connection.getresponse() as response:
                    if response.status != 200 or response.headers.get('X-OurNotes-Delivery') != 'static-assets':
                        continue
                    raw = response.read(256 * 1024 + 1)
                    if len(raw) <= 256 * 1024:
                        rows[region] = site_receipt(json.loads(raw), region)
        except (HTTPException, OSError, ValueError, TypeError, KeyError, RecursionError):
            continue
    return rows


def sample(bucket, delivery_path, ranking_path, disk_path, budget, now, worker_path=None, trigger_dir=None,
           site_origin=None):
    conditions, runs, versions, deliveries = [], {}, {}, {}

    def condition(code, region='all', grace=600):
        conditions.append({'id': region + ':' + code, 'code': code, 'region': region, 'grace': grace})

    try:
        delivery = read_json(delivery_path, now, 360)
        if delivery.get('status') != 'passed' or delivery.get('delivery', {}).get('status') != 'ready':
            raise ValueError('delivery unavailable')
        local = delivery['delivery']['regions']
    except (OSError, ValueError, TypeError, KeyError):
        local = {}
        condition('delivery_unknown')
    for region in REGIONS:
        grace = EXTERNAL_GRACE_SECONDS if trigger_dir else GRACE_SECONDS
        due_slot = last_due_slot(now, grace=grace)
        if trigger_dir:
            try:
                trigger = read_json(Path(trigger_dir) / (region + '.json'), now, 360)
                if (trigger.get('region') != region or trigger.get('status') not in ('accepted', 'pending', 'unknown', 'failed')
                        or not -60 <= now - trigger['checkedAt'] <= 360):
                    raise ValueError('invalid trigger receipt')
                planned = parse_slot(trigger['scheduledFor'])
                if planned > now:
                    raise ValueError('future trigger')
                if planned <= now - grace:
                    due_slot = max(due_slot, planned)
                if trigger['status'] == 'failed':
                    condition('trigger_failed', region, 0)
                elif trigger['status'] in ('pending', 'unknown'):
                    condition('trigger_unconfirmed', region, grace)
            except (OSError, ValueError, KeyError, TypeError):
                condition('trigger_stale', region, 0)
        try:
            raw = bucket.get(key(region))
            if raw is None or len(raw[0]) > 16384:
                raise ValueError('missing operational receipt')
            run = validate(json.loads(raw[0]))
            age = now - timestamp(run['observedAt'])
            if run['region'] != region or age < -60:
                raise ValueError('invalid operational receipt')
            runs[region] = {name: run[name] for name in
                            ('runId', 'attempt', 'sourceSha', 'status', 'outcome', 'failedStage', 'consecutiveFailures', 'observedAt', 'stages')}
            runs[region]['event'] = run.get('event', 'unknown')
            runs[region]['origin'] = 'external' if run.get('scheduledFor') else run.get('event', 'unknown')
            runs[region].update({name: run[name] for name in FIELDS if name in run})
            if run['status'] != 'running':
                scheduled = run.get('lastScheduledAt')
                if scheduled is None:
                    condition('schedule_stale', region, grace)
                elif timestamp(scheduled) < due_slot or timestamp(scheduled) > now + 60:
                    condition('schedule_stale', region, 0)
            if run['status'] == 'running':
                if age > 6 * 3600:
                    condition('run_stuck', region, 0)
            elif timestamp(run['observedAt']) < due_slot:
                condition('poll_stale', region, 0)
            if run['status'] == 'failure' or (run['status'] != 'success' and run['consecutiveFailures'] > 0):
                condition('run_failed', region, 0 if run['consecutiveFailures'] >= 2 else 900)
        except Exception:
            # Fixed condition codes only: no credentials or raw SDK failures.
            condition('receipt_missing', region)
        try:
            remote = baseline(bucket, region)['pointer']
            if remote is None:
                raise ValueError('no remote pointer')
            versions[region] = remote['manifest'].split('/')[3]
            row = local.get(region, {})
            matched = row.get('releaseId') == versions[region] and row.get('manifestSha256') == remote['sha256']
            if not matched:
                condition('delivery_lag', region)
            run = runs.get(region, {})
            if run.get('status') == 'running':
                state = 'running'
            elif run.get('status') in ('failure', 'cancelled'):
                state = 'failed'
            elif not run or timestamp(run['observedAt']) < due_slot:
                state = 'unavailable'
            elif run.get('outcome') == 'produced':
                state = 'produced'
            elif not local:
                state = 'unavailable'
            elif not matched:
                state = 'awaiting_delivery'
            elif run.get('outcome') == 'unchanged':
                state = 'unchanged'
            else:
                state = 'delivered'
            deliveries[region] = {'status': state, 'releaseId': versions[region],
                                  'manifestSha256': remote['sha256'], 'currentDelivered': matched}
        except Exception:
            condition('remote_unavailable', region)
            deliveries[region] = {'status': 'unavailable'}
    ranking_summary = {'status': 'unavailable'}
    try:
        ranking = read_json(ranking_path, now, 900)
        captured = timestamp(ranking['observedAt'])
        fresh = -60 <= now - captured <= 900
        state, paused = ranking.get('status'), ranking.get('paused') is True
        if fresh and state in ('complete', 'waiting', 'running', 'failed', 'paused'):
            ranking_summary = {'status': 'paused' if paused else state, 'observedAt': captured}
        if paused:
            condition('ranking_paused', grace=900)
        elif not fresh or state not in ('complete', 'waiting'):
            condition('ranking_stale', grace=600)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        condition('ranking_stale', grace=600)
    worker = {'status': 'not_configured'}
    if worker_path is not None:
        try:
            data = read_json(worker_path, now, 360)
            if data.get('schemaVersion') != 1 or data.get('status') not in ('ready', 'not_configured'):
                raise ValueError('worker metrics unavailable')
            if not -60 <= now - data['observedAt'] <= 360:
                raise ValueError('worker metrics stale')
            if data['status'] == 'ready':
                fields = ('recentRequests', 'recentErrors', 'cpuTimeP99Us', 'utcDayRequests', 'dailyRequestBudget')
                if any(type(data.get(k)) not in (int, float) or not math.isfinite(data[k]) or not 0 <= data[k] <= 10**15 for k in fields):
                    raise ValueError('invalid worker metrics')
                worker = {k: data[k] for k in fields};worker['status'] = 'ready'
                if worker['recentErrors'] > worker['recentRequests']:
                    raise ValueError('contradictory worker metrics')
                if worker['recentErrors'] >= 5 and worker['recentErrors'] / max(worker['recentRequests'], 1) >= 0.01:
                    condition('worker_errors', grace=0)
                if worker['dailyRequestBudget'] > 0 and worker['utcDayRequests'] >= worker['dailyRequestBudget'] * 0.8:
                    condition('worker_budget', grace=0)
        except (OSError, ValueError, TypeError, KeyError):
            worker = {'status': 'unavailable'}
            condition('worker_metrics_stale')
    free = shutil.disk_usage(disk_path).free
    if free < budget:
        condition('disk_budget', grace=0)
    from tools.publication_review import enabled, read
    try:
        reviews = {'status': 'ready', 'regions': {region: read(bucket, region)[0] for region in REGIONS}} if enabled(bucket) else {'status': 'disabled'}
    except Exception:
        reviews = {'status': 'unavailable'}
    result = {'conditions': conditions, 'runs': runs, 'versions': versions, 'delivery': deliveries,
              'publicationReviews': reviews, 'ranking': ranking_summary,
              'diskFreeBytes': free, 'diskRequiredBytes': budget, 'worker': worker}
    if site_origin:
        result['siteDelivery'] = site_delivery(site_origin)
    return result


def recent_samples(previous, region, run):
    """Count a completed attempt only once, even when latest.json is polled repeatedly."""
    history = previous.get('clientSamples', {})
    rows = history.get(region) if isinstance(history, dict) else None
    rows = rows[-20:] if isinstance(rows, list) else []
    if run and run['status'] in ('failure', 'success'):
        rows.append(run)
    samples = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        run_id, attempt = row.get('runId'), row.get('attempt')
        fields = result_fields(region, row)
        if (fields and type(run_id) is int and 0 < run_id < 10**20
                and type(attempt) is int and 0 < attempt < 10000):
            fields.pop('action')
            samples[run_id, attempt] = dict(fields, runId=run_id, attempt=attempt)
    return list(samples.values())[-20:]


def advance(observed, previous, now):
    """Persist duration, deduplicate unchanged alerts, record bounded recoveries."""
    old = {a.get('id'): a for a in previous.get('alerts', []) if isinstance(a, dict)}
    alerts, transitions = [], []
    for item in observed['conditions']:
        prior = old.pop(item['id'], {})
        first = prior.get('firstSeen', now)
        if type(first) not in (int, float) or not math.isfinite(first) or not 0 <= first <= now:
            first = now
        state = 'firing' if now - first >= item['grace'] else 'pending'
        alert = {name: item[name] for name in ('id', 'code', 'region')}
        alert.update(state=state, firstSeen=first, lastSeen=now)
        alerts.append(alert)
        if state == 'firing' and prior.get('state') != 'firing':
            transitions.append(dict(alert, transition='opened', at=now))
    for item in old.values():
        if item.get('state') == 'firing' and item.get('code') in CODES and item.get('region') in (*REGIONS, 'all'):
            transitions.append({name: item[name] for name in ('id', 'code', 'region')} | {'transition': 'recovered', 'at': now})
    history = [h for h in previous.get('history', []) if isinstance(h, dict)
               and h.get('code') in CODES and h.get('transition') in ('opened', 'recovered')][-40:]
    report = {name: observed[name] for name in ('runs', 'versions', 'diskFreeBytes', 'diskRequiredBytes')}
    report['clientSamples'] = {region: recent_samples(previous, region, report['runs'].get(region))
                               for region in REGIONS}
    report['worker'] = observed.get('worker', {'status': 'not_configured'})
    report['ranking'] = observed.get('ranking', {'status': 'unavailable'})
    report['delivery'] = observed.get('delivery', {})
    if 'siteDelivery' in observed:
        report['siteDelivery'] = observed['siteDelivery']
    report['publicationReviews'] = observed.get('publicationReviews', {'status': 'unavailable'})
    report.update(schemaVersion=1, observedAt=now, status='attention' if any(a['state'] == 'firing' for a in alerts)
                  else ('waiting' if alerts else 'healthy'), alerts=alerts, history=(history + transitions)[-40:])
    return report, transitions


def write_atomic(path, report):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.health-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as output:
            json.dump(report, output, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--delivery', type=Path, required=True)
    parser.add_argument('--ranking', type=Path, required=True)
    parser.add_argument('--disk', type=Path, required=True)
    parser.add_argument('--budget', type=int, required=True)
    parser.add_argument('--worker', type=Path)
    parser.add_argument('--trigger-state', type=Path, help='Enable external scheduler health after cutover')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.budget <= 0:
        parser.error('budget must be positive')
    now = time.time()
    try:
        previous = read_json(args.output, now, limit=3 * 1024 * 1024)
    except (OSError, ValueError):
        previous = {}
    observed = sample(S3Bucket.from_environment(), args.delivery, args.ranking, args.disk, args.budget, now,
                      args.worker, args.trigger_state, os.environ.get('STATIC_SITE_ORIGIN'))
    report, transitions = advance(observed, previous, now)
    write_atomic(args.output, report)
    for transition in transitions:
        print(json.dumps(transition, separators=(',', ':')), flush=True)


if __name__ == '__main__':
    main()
