"""Bounded client diagnostics shared by the production gate and run receipts."""

import json
import os
from pathlib import Path
import re
import subprocess

# A logical stage stays stable across light, full and producer retries.
REASONS = {
    'client_update_required': ('client', 'upgrade'),
    'package_source_unavailable': ('client', 'retry_next_run'),
    'package_mirror_lagging': ('client', 'retry_next_run'),
    'package_version_mismatch': ('client', 'review'),
    'package_identity_mismatch': ('client', 'review'),
    'package_layout_changed': ('client', 'review'),
    'resource_layout_changed': ('resource', 'review'),
    'master_schema_changed': ('master', 'review'),
    'arena_review_required': ('arena', 'review'),
    'unknown_client_contract': ('client', 'review'),
}
DETAIL_CODES = frozenset({
    'metadata', 'split_layout', 'package_name', 'signer', 'version', 'unity',
    'catalog', 'bundle', 'atlas', 'localization', 'asset_version', 'version_rpc', 'package_source',
    'characters', 'cards', 'music', 'table_digest', 'referenced_text', 'release_identity',
    'master', 'images', 'items', 'events',
    'gacha', 'stories', 'referenced_text_changed', 'regional_bindings',
    'review_binding', 'regional_verification', 'regional_mismatch', 'structure_changed',
    'references_changed', 'rules_changed', 'reviewed_data_changed', 'behavior_missing',
    'behavior_changed', 'client_identity', 'master_identity', 'required_capabilities',
    'locale_mismatch',
})
FIELDS = ('reasonCode', 'detailCode', 'issueKey', 'action')


def diagnostic_fields(region, reason_code, detail_code=None):
    """Construct public fields from enums only. Never echo a supplied key or action."""
    if (region not in ('global', 'jp') or not isinstance(reason_code, str)
            or reason_code not in REASONS):
        return {}
    stage, action = REASONS[reason_code]
    fields = {'reasonCode': reason_code, 'action': action,
              'issueKey': f'{region}:{stage}:{reason_code}'}
    if isinstance(detail_code, str) and detail_code in DETAIL_CODES:
        fields['detailCode'] = detail_code
        fields['issueKey'] += ':' + detail_code
    return fields


def diagnose(region, error):
    """Recover explicit classifications even through sanitized 'from None' wrappers."""
    fallback = {}
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        fields = diagnostic_fields(region, getattr(error, 'reason_code', None),
                                   getattr(error, 'detail_code', None))
        if fields:
            if fields['reasonCode'] != 'unknown_client_contract':
                return fields
            fallback = fields
        error = error.__cause__ or error.__context__
    return fallback


def blocked_result(region, error):
    result = {'status': 'blocked', 'region': region, **diagnose(region, error)}
    if result.get('reasonCode') == 'arena_review_required':
        from tools.arena_content import ReviewRenewalRequired
        if isinstance(error, ReviewRenewalRequired):
            result.update(error.report())
    return result


def result_fields(region, value):
    """Rebuild diagnostic fields at each JSON boundary."""
    if value.get('region', region) != region:
        return {}
    fields = diagnostic_fields(region, value.get('reasonCode'), value.get('detailCode'))
    if value.get('issueKey', fields.get('issueKey')) != fields.get('issueKey'):
        return {}
    return fields


def read_result(path):
    if path.stat().st_size > 1024 * 1024:
        raise ValueError('oversized result')
    value = json.loads(path.read_bytes())
    if not isinstance(value, dict):
        raise ValueError('invalid result')
    return value


def producer_failure(region, error):
    """Only a failed compiler process can supply a nested diagnostic."""
    result = blocked_result(region, error)
    path = os.environ.get('OURNOTES_R2_COMPILE_RESULT')
    if path and isinstance(error, subprocess.CalledProcessError):
        try:
            child = read_result(Path(path))
        except (OSError, ValueError):
            return result
        if child.get('status') == 'blocked':
            result.update(result_fields(region, child))
    return result


def confirmed_upgrade(directory, region):
    """A full run must have verified a different package after an upgrade signal."""
    try:
        light = read_result(directory / 'light-check.json')
        receipt = read_result(directory / 'gate-record.json')
    except (OSError, ValueError):
        return {}
    fields = result_fields(region, light)
    before, after = light.get('clientSha256'), receipt.get('clientSha256')
    if (light.get('status') == 'needs_full' and fields.get('reasonCode') == 'client_update_required'
            and receipt.get('status') == 'recorded' and receipt.get('region') == region
            and all(isinstance(sha, str) and re.fullmatch('[a-f0-9]{64}', sha) for sha in (before, after))
            and before != after):
        return dict(fields, action='auto_adapted')
    return {}
