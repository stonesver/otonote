"""Run the read-only publication workbench on loopback with synthetic data."""
import argparse
import datetime as dt
import time
from zoneinfo import ZoneInfo

from backend.admin.app import create_admin


def review(region, now):
    global_server = region == 'global'
    event = '星光练习室' if global_server else '海边的安可曲'
    song = '晚风来信' if global_server else '蓝色节拍'
    zone = ZoneInfo('Asia/Shanghai' if global_server else 'Asia/Tokyo')
    hour = now // 3600 * 3600
    scheduled = hour + 24 * 3600
    items = {}

    def add(key, kind, name, state='pending', *, group=None, opens=None, update=False, **opening):
        if opens:
            opening.update(startAt=dt.datetime.fromtimestamp(opens, zone).strftime('%Y-%m-%d %H:%M:%S'),
                           timeZone=zone.key)
        groups = [group] if group else []
        items[key] = {'id': key, 'kind': kind, 'name': name, 'state': state, 'opening': opening,
                      'groups': groups, 'events': groups, 'visible': state == 'published' or update, 'update': update}
        if state == 'scheduled':
            items[key]['at'] = scheduled

    add('event-1', 'events', event, group='event-1', opens=hour - 3600)
    add('member-card-1', 'memberCards', '排练日记', 'pending' if global_server else 'held',
        group='event-1', opens=hour - 3600)
    add('story-entry-main-1', 'stories', '第一话 · 相遇', 'scheduled', group='event-1', eventPoints={'event-1': 500})
    add('music-2', 'musicTracks', song, 'published', opens=hour - 7 * 86400)
    if global_server:
        add('event-2', 'events', '雪落在最后一场演出之前', group='event-2', opens=hour + 72 * 3600)
        add('music-1', 'musicTracks', '幕布升起时', group='event-1', opens=hour - 3600)
        add('music-3', 'musicTracks', '放学后的回声', update=True, opens=hour - 3 * 86400)
        add('story-entry-main-2', 'stories', '第二话 · 未寄出的邀请函', group='event-2', eventPoints={'event-2': 1500})
        add('support-card-1', 'supportCards', '散场后的合影', 'held')
    projections = ['projection/catalog.json', 'projection/game-modes.json', 'projection/story-library.json']
    entities = []
    for kind in ('memberCards', 'supportCards', 'musicTracks'):
        names = [item['name'] for item in items.values() if item['kind'] == kind and not item['visible']]
        entities.append({'kind': kind, 'added': len(names), 'names': names})
    return {
        'region': region, 'serverScopes': ['global-hmt', 'global-kr', 'global-en'] if global_server else ['jp'],
        'publication': '101_1' if global_server else '102_1', 'revision': 1, 'status': 'scheduled',
        'updatedAt': now, 'publishAt': scheduled, 'remaining': 'pending', 'contentReleaseId': f'{region}-demo-03',
        'releaseId': ('d' if global_server else 'e') * 24, 'manifestSha256': ('d' if global_server else 'e') * 64,
        'summary': {'items': items, 'allowlist': True, 'changedProjectionCount': len(projections),
                    'changedProjections': projections, 'entities': entities},
    }


def notices(now):
    hour = now // 3600 * 3600

    def notice(number, title, body, region, paths, *, kind='info', href='', start=None, end=None,
               published=1, revision=1, title_en='', body_en=''):
        return {'id': str(number) * 32, 'revision': revision, 'kind': kind, 'region': region, 'paths': paths,
                'title': title, 'body': body, 'titleEn': title_en, 'bodyEn': body_en, 'href': href,
                'updatedAt': hour - number * 3600, 'updatedBy': '演示编辑',
                'startsAt': start, 'endsAt': end,
                'published': {'revision': published, 'startsAt': start, 'endsAt': end} if published else None}

    return [
        notice(1, '活动「星光练习室」资料已更新', '活动奖励、演出曲目和剧情解锁条件已收录。\n打开活动详情，查看每一话需要的活动积分。',
               'global', ['/events/', '/stories/events/'], href='/events/', start=hour - 3600, end=hour + 7 * 86400,
               title_en='Starlight Studio event guide', body_en='Browse event rewards, songs and story unlock requirements.'),
        notice(2, '玩家排行榜短时维护', '维护期间暂停刷新榜单，仍可查看最近一次采集的排名。维护结束后自动恢复更新。',
               'all', ['/rankings/'], kind='maintenance', start=hour + 24 * 3600, end=hour + 25 * 3600),
        notice(3, '日服新曲「蓝色节拍」已收录', '歌曲页已补齐各难度的谱面数据。可以直接跳到歌曲计算，试算不同卡组的得分。',
               'jp', ['/music/', '/tools/song-calculator/'], href='/music/', published=None),
        notice(4, '卡组配队新增筛选条件', '现在可以按乐队和属性筛选成员卡，已保存的卡组不受影响。',
               'all', ['/tools/deck-builder/'], href='/updates/', start=hour - 2 * 86400, revision=2),
        notice(5, '资料查询服务已恢复', '部分页面曾出现加载缓慢的情况，现已恢复。打开过这些页面的用户可以刷新后重试。',
               'all', ['/'], kind='incident', start=hour - 5 * 86400, end=hour - 4 * 86400),
    ]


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
        '/notices/preview': {'notices': notices(now)},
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
