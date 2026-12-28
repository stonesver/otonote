"""Bounded, fail-closed view of private operational health. No raw error text."""
import json
import math
from pathlib import Path
import re
import time

CODES = {'worker_errors', 'worker_budget', 'worker_metrics_stale', 'schedule_stale', 'receipt_missing', 'poll_stale', 'run_stuck', 'run_failed', 'delivery_unknown',
         'delivery_lag', 'remote_unavailable', 'ranking_stale', 'ranking_paused', 'disk_budget',
         'trigger_failed', 'trigger_unconfirmed', 'trigger_stale'}

STAGES = ('configuration', 'prepare', 'baseline', 'image', 'proxy', 'light_prepare',
          'light_gate', 'restore', 'capacity', 'client', 'production_gate', 'arena',
          'produce', 'functional', 'upload', 'receipt', 'retention', 'checkpoint', 'publication', 'promote')

# The node is deployed independently of the producer. Only these labels and their
# corresponding codes can cross from the health file into the admin response.
CLIENT_REASONS = {
    'client_update_required': ('client', 'upgrade', '客户端需要更新'),
    'package_source_unavailable': ('client', 'retry_next_run', '安装包来源不可用'),
    'package_mirror_lagging': ('client', 'retry_next_run', '安装包镜像尚未同步'),
    'package_version_mismatch': ('client', 'review', '安装包版本不匹配'),
    'package_identity_mismatch': ('client', 'review', '安装包身份不匹配'),
    'package_layout_changed': ('client', 'review', '安装包结构变化'),
    'resource_layout_changed': ('resource', 'review', '资源结构变化'),
    'master_schema_changed': ('master', 'review', '主数据结构变化'),
    'arena_review_required': ('arena', 'review', '激奏舞台数据待复核'),
    'unknown_client_contract': ('client', 'review', '客户端变化尚未识别'),
}
CLIENT_DETAILS = {
    'metadata': '元数据', 'split_layout': '拆分包结构', 'package_name': '包名', 'signer': '签名',
    'version': '版本', 'unity': 'Unity', 'catalog': '资源目录', 'bundle': '资源包', 'atlas': '图集',
    'localization': '本地化', 'asset_version': '资源版本', 'package_source': '下载来源', 'version_rpc': '版本接口',
    'characters': '角色', 'cards': '卡牌', 'music': '歌曲', 'table_digest': '表摘要',
    'referenced_text': '引用文本', 'release_identity': '发布标识',
    'master': '主数据', 'images': '图片', 'items': '道具', 'events': '活动',
    'gacha': '招募', 'stories': '剧情', 'referenced_text_changed': '引用文本变化', 'regional_bindings': '区服绑定不完整',
    'review_binding': '审核资料绑定', 'regional_verification': '区域版本核对', 'regional_mismatch': '区域版本不一致', 'structure_changed': '表结构变化',
    'references_changed': '引用关系变化', 'rules_changed': '规则变更', 'reviewed_data_changed': '受审数据变化', 'behavior_missing': '缺少新版行为证据',
    'behavior_changed': '客户端行为变化', 'client_identity': '客户端身份', 'master_identity': '主数据版本', 'required_capabilities': '必需能力缺失',
    'locale_mismatch': '多语言规则不一致',
}


def client_diagnosis(region, row):
    reason, detail = row.get('reasonCode'), row.get('detailCode')
    if not isinstance(reason, str) or reason not in CLIENT_REASONS:
        return {}
    stage, action, label = CLIENT_REASONS[reason]
    fields = {'reasonCode': reason, 'issueKey': f'{region}:{stage}:{reason}', 'diagnosisLabel': label}
    if detail is not None:
        if not isinstance(detail, str) or detail not in CLIENT_DETAILS:
            return {}
        fields.update(detailCode=detail, issueKey=fields['issueKey'] + ':' + detail,
                      diagnosisLabel=label + ' · ' + CLIENT_DETAILS[detail])
    if row.get('issueKey', fields['issueKey']) != fields['issueKey']:
        return {}
    if row.get('action') == action:
        fields['action'] = action
    elif (row.get('action') == 'auto_adapted' and reason == 'client_update_required'
          and row.get('status') == 'success' and not row.get('failedStage')
          and isinstance(row.get('stages'), dict) and row['stages'].get('receipt') == 'success'):
        fields['action'] = 'auto_adapted'
    return fields


def client_issues(value, region):
    history = value.get('clientSamples', {})
    rows = history.get(region) if isinstance(history, dict) else None
    issues = {}
    if isinstance(rows, list):
        for row in reversed(rows[-20:]):
            fields = client_diagnosis(region, row) if isinstance(row, dict) else {}
            if fields:
                group = issues.setdefault(fields['issueKey'], {'label': fields['diagnosisLabel'], 'count': 0})
                group['count'] += 1
    return issues


def content_identity(row):
    if not isinstance(row, dict):
        return None
    release, checksum = row.get('releaseId'), row.get('manifestSha256')
    if (isinstance(release, str) and re.fullmatch('[a-f0-9]{24}', release)
            and isinstance(checksum, str) and re.fullmatch('[a-f0-9]{64}', checksum)):
        return {'releaseId': release, 'manifestSha256': checksum}


def read_health(workspace):
    unavailable = {'status': 'unavailable'}
    try:
        path = Path(workspace) / 'update-health.json'
        now = time.time()
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 3 * 1024 * 1024:
            return unavailable
        value = json.loads(path.read_text())
        observed = value.get('observedAt')
        if (value.get('schemaVersion') != 1 or type(observed) not in (int, float)
                or not math.isfinite(observed) or not -60 <= now - observed <= 360
                or value.get('status') not in ('healthy', 'waiting', 'attention')):
            return unavailable
        result = {'status': value['status'], 'observedAt': observed, 'alerts': [], 'history': [], 'runs': {}, 'delivery': {}}
        free, required = value.get('diskFreeBytes'), value.get('diskRequiredBytes')
        if type(free) is int and free >= 0 and type(required) is int and required > 0:
            result.update(diskFreeBytes=free, diskRequiredBytes=required)
        result['ranking'] = {'status': 'unavailable'}
        ranking = value.get('ranking')
        if isinstance(ranking, dict) and ranking.get('status') in ('complete', 'waiting', 'running', 'failed', 'paused'):
            captured = ranking.get('observedAt')
            if type(captured) in (int, float) and now - 900 <= captured <= now + 60:
                result['ranking'] = {'status': ranking['status'], 'observedAt': captured}
        reviews = value.get('publicationReviews', {'status': 'unavailable'})
        if reviews.get('status') not in ('ready', 'disabled', 'unavailable'):
            return unavailable
        result['publicationReviews'] = {'status': reviews['status']}
        if reviews['status'] == 'ready':
            fields = ('region', 'publication', 'releaseId', 'manifestSha256', 'contentReleaseId',
                      'revision', 'status', 'publishAt', 'serverScopes', 'updatedAt', 'summary')
            result['publicationReviews']['regions'] = {
                region: ({key: row[key] for key in fields} | ({'remaining': row['remaining']} if 'remaining' in row else {})) if row else None
                for region in ('global', 'jp')
                for row in [reviews['regions'].get(region)]}
        for region, row in value.get('delivery', {}).items():
            if region not in ('global', 'jp') or row.get('status') not in (
                    'unavailable', 'running', 'failed', 'produced', 'awaiting_delivery', 'delivered', 'unchanged'):
                return unavailable
            clean = {'status': row['status']}
            if row['status'] != 'unavailable' or 'currentDelivered' in row:
                identity = content_identity(row)
                if not identity or type(row.get('currentDelivered')) is not bool:
                    return unavailable
                clean.update(identity, currentDelivered=row['currentDelivered'])
            result['delivery'][region] = clean
        if 'siteDelivery' in value:
            result['siteDelivery'] = {}
            site = value['siteDelivery']
            for region in ('global', 'jp'):
                row = site.get(region) if isinstance(site, dict) else None
                identity = content_identity(row)
                if not identity:
                    continue
                pair = row.get('renderPair')
                if not isinstance(pair, str) or not re.fullmatch('[a-f0-9]{24}-[a-f0-9]{24}', pair):
                    continue
                if 'library' in row:
                    library = content_identity(row['library'])
                    if not library:
                        continue
                    identity['library'] = library
                result['siteDelivery'][region] = {**identity, 'renderPair': pair}
        for field in ('alerts', 'history'):
            rows = value.get(field)
            if not isinstance(rows, list) or len(rows) > 40:
                return unavailable
            for row in rows:
                if not isinstance(row, dict) or row.get('code') not in CODES or row.get('region') not in ('all', 'global', 'jp'):
                    return unavailable
                clean = {'code': row['code'], 'region': row['region']}
                if field == 'alerts':
                    if row.get('state') not in ('pending', 'firing'):
                        return unavailable
                    clean['state'] = row['state']
                    keys = ('firstSeen', 'lastSeen')
                else:
                    if row.get('transition') not in ('opened', 'recovered'):
                        return unavailable
                    clean['transition'] = row['transition']
                    keys = ('at',)
                for key in keys:
                    stamp = row.get(key)
                    if type(stamp) not in (int, float) or not math.isfinite(stamp) or not 0 <= stamp <= now + 60:
                        return unavailable
                    clean[key] = stamp
                result[field].append(clean)
        result['clientIssues'] = {}
        for region in ('global', 'jp'):
            result['clientIssues'][region] = client_issues(value, region)
            row = value.get('runs', {}).get(region)
            if row is None:
                continue
            if (not isinstance(row, dict) or type(row.get('runId')) is not int or not 0 < row['runId'] < 10**20
                    or row.get('status') not in ('running', 'success', 'failure', 'cancelled', 'skipped')
                    or not isinstance(row.get('sourceSha'), str) or not re.fullmatch('[a-f0-9]{40}', row['sourceSha'])):
                return unavailable
            if row.get('failedStage') not in (None,) + STAGES or row.get('event', 'unknown') not in ('unknown', 'schedule', 'workflow_dispatch'):
                return unavailable
            result['runs'][region] = {key: row[key] for key in ('runId', 'status', 'sourceSha')}
            result['runs'][region].update(event=row.get('event', 'unknown'), failedStage=row.get('failedStage'))
            origin = row.get('origin', row.get('event', 'unknown'))
            if origin not in ('unknown', 'schedule', 'workflow_dispatch', 'external'):
                return unavailable
            result['runs'][region]['origin'] = origin
            result['runs'][region].update(client_diagnosis(region, row))
        worker = value.get('worker', {'status': 'not_configured'})
        if not isinstance(worker, dict) or worker.get('status') not in ('ready', 'not_configured', 'unavailable'):
            return unavailable
        result['worker'] = {'status': worker['status']}
        if worker['status'] == 'ready':
            for key in ('recentRequests', 'recentErrors', 'cpuTimeP99Us', 'utcDayRequests', 'dailyRequestBudget'):
                number = worker.get(key)
                if type(number) not in (int, float) or not math.isfinite(number) or not 0 <= number <= 10**15:
                    return unavailable
                result['worker'][key] = number
            if worker['recentErrors'] > worker['recentRequests']:
                return unavailable
        expected = 'attention' if any(row['state'] == 'firing' for row in result['alerts']) else ('waiting' if result['alerts'] else 'healthy')
        if result['status'] != expected:
            return unavailable
        return result
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return unavailable
