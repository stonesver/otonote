"""Run the read-only publication workbench on loopback with synthetic data."""
import argparse
import datetime as dt
import time

from backend.admin.app import create_admin


def review(region, now):
    global_server = region == 'global'
    event = '星光练习室' if global_server else '海边的安可曲'
    song = '晚风来信' if global_server else '蓝色节拍'
    scheduled = (now // 3600 + 24) * 3600
    opening = dt.datetime.fromtimestamp(scheduled, dt.timezone.utc).isoformat()
    entries = [
        ('event-1', 'events', event, 'pending'),
        ('member-card-1', 'memberCards', '排练日记', 'pending' if global_server else 'held'),
        ('story-entry-main-1', 'stories', '第一话 · 相遇', 'scheduled'),
        ('music-2', 'musicTracks', song, 'published'),
    ]
    items = {}
    for key, kind, name, state in entries:
        groups = [] if kind == 'musicTracks' else ['event-1']
        items[key] = {'id': key, 'kind': kind, 'name': name, 'state': state,
                      'groups': groups, 'events': groups, 'visible': state == 'published'}
        if state == 'scheduled':
            items[key].update(at=scheduled, opening={'startAt': opening, 'timeZone': 'UTC'})
    return {
        'region': region, 'serverScopes': ['global-hmt', 'global-kr', 'global-en'] if global_server else ['jp'],
        'publication': '101_1' if global_server else '102_1', 'revision': 1, 'status': 'pending',
        'updatedAt': now, 'publishAt': None, 'contentReleaseId': f'{region}-demo-03',
        'releaseId': ('d' if global_server else 'e') * 24, 'manifestSha256': ('d' if global_server else 'e') * 64,
        'summary': {'items': items, 'allowlist': True, 'changedProjectionCount': 1,
                    'changedProjections': ['projection/catalog.json'],
                    'entities': [{'kind': 'memberCards', 'added': 1, 'names': ['排练日记']}]},
    }


def node_state(now):
    local, remote, runs = {}, {}, {}
    for region, version, target, run_id in [('global', 'a', 'a', 101), ('jp', 'b', 'c', 102)]:
        local[region] = {'contentReleaseId': f'{region}-demo-01', 'releaseId': version * 24,
                         'manifestSha256': version * 64, 'renderPair': 'f' * 24 + '-' + version * 24}
        remote[region] = {'status': 'delivered' if version == target else 'awaiting_delivery',
                          'currentDelivered': version == target, 'releaseId': target * 24, 'manifestSha256': target * 64}
        runs[region] = {'runId': run_id, 'status': 'success', 'event': 'schedule', 'origin': 'schedule',
                        'failedStage': None, 'sourceSha': '1' * 40}
    health = {
        'status': 'attention', 'observedAt': now, 'runs': runs, 'delivery': remote,
        'siteDelivery': {region: {'releaseId': item['releaseId'], 'manifestSha256': item['manifestSha256'],
                                  'renderPair': 'f' * 24 + '-' + item['releaseId']}
                         for region, item in remote.items()},
        'alerts': [{'code': 'delivery_lag', 'region': 'jp', 'state': 'firing',
                    'firstSeen': now - 900, 'lastSeen': now}], 'history': [],
        'diskFreeBytes': 12 * 1024**3, 'diskRequiredBytes': 4 * 1024**3,
        'ranking': {'status': 'complete', 'observedAt': now - 90},
        'worker': {'status': 'ready', 'recentRequests': 1240, 'recentErrors': 0, 'cpuTimeP99Us': 3400,
                   'utcDayRequests': 15840, 'dailyRequestBudget': 100000},
        'publicationReviews': {'status': 'ready', 'regions': {region: review(region, now) for region in local}},
    }
    profile = {'id': 'global', 'name': 'Global / JP 内容交付', 'productionOwner': 'github-actions-r2',
               'status': 'passed', 'capabilities': [], 'publication': 'disabled', 'updatedAt': now,
               'delivery': {'status': 'ready', 'regions': local}, 'health': health}
    return {'id': 'resources', 'profiles': [profile], 'tasks': [], 'capabilities': [], 'checkedAt': now}


def preview(port):
    site = {'id': 'preview', 'name': '本地演示', 'timezone': 'Asia/Shanghai', 'source': 'preview',
            'nodes': ['resources'], 'noticeNode': 'resources'}
    config = {'schemaVersion': 1, 'role': 'admin', 'port': port, 'origin': f'http://127.0.0.1:{port}',
              'auth': {'mode': 'preview'}, 'sites': [site],
              'sources': [{'id': 'preview', 'url': 'http://127.0.0.1:18081'}],
              'nodes': [{'id': 'resources', 'name': '演示节点', 'url': 'http://127.0.0.1:18082'}]}
    now = int(time.time())
    stamp = dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat()
    responses = {
        '/state': node_state(now),
        '/notices/preview': {'notices': [{
            'id': '1' * 32, 'revision': 1, 'kind': 'info', 'region': 'global', 'paths': ['/'],
            'title': '活动资料已更新', 'body': '新活动的成员卡和歌曲已收录，可前往版本记录查看。',
            'titleEn': '', 'bodyEn': '', 'href': '/updates/', 'startsAt': None, 'endsAt': None,
            'published': {'revision': 1, 'startsAt': None, 'endsAt': None},
        }]},
        '/growth/preview': {'status': 'ok', 'data': {
            'schemaVersion': 1, 'generatedAt': stamp, 'firstRequest': stamp, 'lastRequest': stamp,
            'requests': 12, 'statusCounts': {'200': 12}, 'errorCounts': {}, 'recentFailures': [],
        }},
    }

    def transport(source, path):
        if path not in responses:
            raise ValueError('unsupported preview request')
        return responses[path]

    return create_admin(config, transport)


if __name__ == '__main__':
    import uvicorn
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=18080)
    args = parser.parse_args()
    uvicorn.run(preview(args.port), host='127.0.0.1', port=args.port, access_log=False, proxy_headers=False)
