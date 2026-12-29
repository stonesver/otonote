"""Bind regional PT thresholds to the same events and rewards as the HMT catalog."""
import json
import logging
from subprocess import TimeoutExpired

from tools.arena_content import GLOBAL_REVIEW_RELEASE
from tools.arena_review_inputs import fetch_master_table
from tools.ranking_regions import fetch_manifest, server_cdn
from tools.resource_pipeline.adapters.global_public import BOOTSTRAP, GlobalPublicClient
from tools.resource_pipeline.transport import TransportError

MILESTONES = 'MasterEventGlobalAchievementReward'
SHARED = ('MasterEvent.bin', 'MasterReward.bin')
TABLES = (*SHARED, MILESTONES + '.bin')


def _goals(rows):
    events = {}
    for row in rows:
        events.setdefault(row['_eventId'], []).append(row)
    for tiers in events.values():
        tiers.sort(key=lambda r: r['_eventPoint'])
    return events


def _aligned_goals(source, target):
    def identity(tiers):
        return [(row['_id'], row['_rewardIds']) for row in tiers]

    for event, tiers in _goals(target).items():
        if identity(tiers) != identity(source.get(event, [])):
            continue
        points = [tier['_eventPoint'] for tier in tiers]
        if all(type(p) is int and 0 < p < 2**53 for p in points) and len(set(points)) == len(points):
            yield str(event), {str(row['_id']): row['_eventPoint'] for row in tiers}


def collect_goals(master, release, review, version_name):
    """Reuse only the pinned server versions, never the Arena table comparison."""
    path = master / (MILESTONES + '.json')
    binding = GLOBAL_REVIEW_RELEASE.fullmatch(release)
    versions = review.get('serverMasters', {})
    primary = 'global-hmt'
    if not path.is_file() or not binding or versions.get(primary, {}).get('version') != binding[1]:
        return {}
    source = _goals(json.loads(path.read_bytes())['_allData'])
    if not source:
        return {}
    try:
        _, servers = GlobalPublicClient(version_name).rpc(BOOTSTRAP, 'app.playerlogin.PlayerLoginService/GetServerList')
        reference = fetch_manifest(server_cdn(servers, primary), binding[1], tables=TABLES)
    except (TransportError, TimeoutExpired, OSError, ValueError):
        logging.warning('Event milestones: regional manifests unavailable')
        return {}
    result = {}
    for server in ('global-en', 'global-kr'):
        if server not in versions:
            continue
        try:
            version = versions[server]['version']
            cdn = server_cdn(servers, server)
            manifest = fetch_manifest(cdn, version, tables=TABLES)
            if any(reference[key] != manifest[key] for key in SHARED):
                logging.warning('Event milestones: %s event or reward table differs', server)
                continue
            name = MILESTONES + '.bin'
            raw = fetch_master_table(cdn, version, name, manifest[name], server=server)
            aligned = dict(_aligned_goals(source, json.loads(raw)['_allData']))
        except (OSError, ValueError, TransportError, TimeoutExpired, KeyError, TypeError):
            logging.warning('Event milestones: %s native goals unavailable', server)
            continue
        for event, points in aligned.items():
            result.setdefault(event, {})[server] = points
    return result
