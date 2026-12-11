"""Dispatch one fixed publication decision workflow; never store R2 write keys."""
import json
import math
import re
import time
import logging
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from urllib.request import Request, build_opener, ProxyHandler

from .config import secret
from .transport import NoRedirect


class ReviewConfirmationRequired(ValueError):
    """Messages for this exception are public-safe and contain no item metadata."""


def opening_epoch(opening, *, earliest=False):
    """An unzoned wall time is certainly future if even UTC+14 hasn't reached it."""
    raw = opening.get('startAt')
    if not raw:
        return None
    try:
        stamp = datetime.fromisoformat(raw.replace('/', '-').replace('Z', '+00:00'))
        if stamp.tzinfo is None:
            if opening.get('timeZone'):
                stamp = stamp.replace(tzinfo=ZoneInfo(opening['timeZone']))
            elif earliest:
                stamp = stamp.replace(tzinfo=timezone(timedelta(hours=14)))
            else:
                return None
    except (ValueError, ZoneInfoNotFoundError):
        return None
    return stamp.timestamp()


def require_early_confirmation(items, keys, confirmed, now):
    if confirmed is True:
        return
    for key in keys:
        opening = opening_epoch(items[key].get('opening', {}), earliest=True)
        if opening is not None and opening > now:
            raise ReviewConfirmationRequired('目标包含未来未开放条目，立即发布需要明确确认。')


def decision_keys(row, target):
    items = row['summary']['items']
    ordered = sorted(items)
    selected = set()
    for selector in target.removeprefix('batch:').split(','):
        ordinal = re.fullmatch(r'(item|group)-([0-9]{1,6})', selector)
        if ordinal:
            index = int(ordinal[2])
            if index >= len(ordered):
                raise ValueError('unknown review target')
            selector = ('group-' if ordinal[1] == 'group' else '') + ordered[index]
        if selector.startswith('group-event-') and selector[6:] in items:
            selected.update(key for key, item in items.items() if selector[6:] in item['groups'])
        elif selector in items:
            selected.add(selector)
        else:
            raise ValueError('unknown review target')
    return selected


def validated_release_keys(row, action, target, early, updates, now):
    summary = row.get('summary', {})
    items = summary.get('items', {})
    if target == 'remaining':
        if not summary.get('allowlist'):
            return set()
        if action != 'publish' or row.get('remaining') != 'pending':
            raise ValueError('仅可发布待审的通用资料变更。')
        keys = set()
    elif not target or 'items' not in summary or action not in ('publish', 'schedule', 'withdraw', 'withdraw-cover', 'allow-cover'):
        return set()
    else:
        keys = decision_keys(row, target)
    pending_updates = {k for k, item in items.items() if item.get('update')}
    outstanding = pending_updates if action in ('withdraw-cover', 'allow-cover') else pending_updates - keys
    if any(items[k]['state'] == 'held' for k in outstanding):
        raise ReviewConfirmationRequired('存在已暂缓的公开条目更新，请先处理该更新。')
    if outstanding and updates is not True:
        raise ReviewConfirmationRequired('本次会同步已公开条目的更新，请一并选择或明确确认。')
    if action in ('publish', 'schedule'):
        keys.update(outstanding)
    if action == 'publish':
        require_early_confirmation(items, keys, early, now)
    return keys


def validate_decision(value):
    if (not isinstance(value, dict) or set(value) - {'target', 'confirmEarlyPublish', 'confirmApprovedUpdates'} != {'region', 'publication', 'revision', 'action', 'publishAt'}
            or type(value.get('confirmEarlyPublish', False)) is not bool
            or type(value.get('confirmApprovedUpdates', False)) is not bool
            or value['region'] not in ('global', 'jp')
            or not isinstance(value['publication'], str) or not re.fullmatch(r'[1-9][0-9]*_[1-9][0-9]*', value['publication'])
            or type(value['revision']) is not int or value['revision'] < 1
            or value['action'] not in ('publish', 'schedule', 'hold', 'withdraw', 'withdraw-cover', 'allow-cover', 'cancel', 'process')):
        raise ValueError('invalid publication decision')
    if 'target' in value:
        target = value['target']
        if not isinstance(target, str) or not re.fullmatch(
                r'remaining|(?:group|item)-[0-9]{1,6}|batch:(?:group|item)-[0-9]{1,6}(?:,(?:group|item)-[0-9]{1,6})*', target):
            raise ValueError('invalid review target')
        if target.startswith('batch:') and value['action'] not in ('publish', 'schedule', 'hold'):
            raise ValueError('unsupported batch review action')
    if value['action'] in ('withdraw', 'withdraw-cover', 'allow-cover') and not value.get('target'):
        raise ValueError('missing withdrawal target')
    stamp = value['publishAt']
    if value['action'] == 'schedule':
        if type(stamp) not in (int, float) or not math.isfinite(stamp) or not 0 < stamp <= 253402300799:
            raise ValueError('invalid publication time')
    elif stamp is not None:
        raise ValueError('unexpected publication time')
    return value


def dispatch(settings, decision, *, send=None):
    value = validate_decision(decision)
    inputs = {'region': value['region'], 'publication': value['publication'],
              'mode': value['action'], 'revision': str(value['revision']),
              'publish_at': str(value['publishAt']) if value['publishAt'] is not None else ''}
    if 'target' in value:
        inputs['target'] = value['target']
    if value.get('confirmEarlyPublish') is True:
        inputs['confirm_early_publish'] = 'true'
    if value.get('confirmApprovedUpdates') is True:
        inputs['confirm_approved_updates'] = 'true'
    url = 'https://api.github.com/repos/' + settings['repository'] + '/actions/workflows/retry-content-publication.yml/dispatches'
    request = Request(url, data=json.dumps({'ref': 'main', 'inputs': inputs}).encode(),
        headers={'Authorization': 'Bearer ' + secret(settings['tokenEnv']),
                 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json',
                 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'OtoNote-Publication-Review'})
    with (send or build_opener(ProxyHandler({}), NoRedirect()).open)(request, timeout=10) as response:
        if response.status not in (200, 204):
            raise ValueError('unexpected workflow response')
    return {'status': 'submitted'}


def publish_due(config, transport, attempts, *, send=dispatch, now=None):
    """One workbench tick. Actions rechecks the revision before doing any work."""
    epoch = time.time() if now is None else now
    for node in config.get('nodes', []):
        if not node.get('publishUsers'):
            continue
        try:
            state = transport(node, '/state')
            for profile in state['profiles']:
                health = profile.get('health', {})
                reviews = health.get('publicationReviews', {})
                if (profile.get('productionOwner') != 'github-actions-r2'
                        or health.get('status') == 'unavailable' or reviews.get('status') != 'ready'):
                    continue
                for region, row in reviews['regions'].items():
                    if not row or row['status'] != 'scheduled' or row['publishAt'] > epoch:
                        continue
                    # An immediate decision records its own timestamp as publishAt.
                    # Only a deadline chosen in the future belongs to this timer.
                    granular = 'items' in row.get('summary', {})
                    if row.get('summary', {}).get('processing') or row['publishAt'] == row.get('updatedAt'):
                        continue
                    key, identity = (node['id'], region), (row['publication'], row['revision'])
                    previous = attempts.get(key)
                    if previous and previous[0] == identity and epoch < previous[1]:
                        continue
                    attempts[key] = (identity, epoch + 600)
                    send(config['publicationReview'], {'region': region, 'publication': row['publication'],
                         'revision': row['revision'], 'action': 'process' if granular else 'publish', 'publishAt': None})
                    attempts[key] = (identity, math.inf)
        except (OSError, ValueError, KeyError, TypeError) as error:
            # A lost response may already have dispatched. Wait ten minutes;
            # a duplicate can only target the same revision and cannot republish.
            logging.getLogger(__name__).warning('Publication timer unavailable: %s', type(error).__name__)
