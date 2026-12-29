"""Summarize bounded public fields even when a failed step left empty JSON."""
import argparse
import math
import os
from pathlib import Path

from tools.client_compatibility import confirmed_upgrade, read_result, result_fields


FILES = (
    ('light-prepare.json', 'Light preparation'),
    ('light-probe.json', 'Light source probe'),
    ('light-check.json', 'Light unchanged gate'),
    ('gate-probe.json', 'Full source probe'),
    ('gate-check.json', 'Verified unchanged gate'),
    ('arena.json', 'Arena review'),
    ('production.json', 'Content production'),
    ('functional.json', 'Functional checks'),
    ('gate-record.json', 'Production receipt'),
    ('state-restore.json', 'Private state restore'),
    ('state-after.json', 'Private state checkpoint'),
    ('promotion.json', 'Public promotion'),
    ('jp-retention.json', 'JP working set'),
)
STATUSES = {'ready', 'needs_full', 'needs_production', 'probed', 'blocked', 'unchanged', 'checkpointed', 'promoted', 'published', 'pruned',
            'failed', 'skipped', 'uploaded', 'verified', 'complete', 'restored', 'awaiting_review',
            'verified_private_arena_input', 'content_published', 'built', 'passed', 'recorded'}
# Never copy arbitrary upstream reason strings into a public Actions summary.
REASONS = frozenset({
    'private_state_missing', 'private_pointer_changed', 'producer_state_not_seeded',
    'receipt_missing_or_legacy', 'image_changed', 'private_inputs_changed',
    'source_changed', 'configuration_changed', 'package_identity_unavailable',
    'verified_client_inventory_missing', 'client_version_unknown',
    'trusted_jp_paths_changed', 'jp_state_unmatched', 'publication_unmatched',
    'client_update_required', 'package_changed', 'resource_version_changed',
    'public_pointer_unmatched', 'pointer_changed', 'state_missing', 'state_unknown',
    'receipt_missing_or_changed', 'input_changed', 'plan_unverified',
    'state_unfinished', 'publication_changed', 'public_pointer_changed',
    'probe_failed', 'gate_failed',
})


METRIC_FIELDS = {
    'state-restore.json': ('restoreMetrics',
        ('workers', 'downloadedObjects', 'downloadedBytes', 'packHits', 'packReadBytes', 'packWrittenBytes',
         'packFallbacks', 'logicalBytes', 'hardlinkedFiles', 'copiedFiles', 'peakResidentBytes'),
        ('prepareSeconds', 'stageSeconds', 'packReadSeconds', 'packWriteSeconds', 'downloadVerifySeconds',
         'materializeSeconds', 'publishProofSeconds', 'totalSeconds')),
    'state-after.json': ('checkpointMetrics',
        ('workers', 'uniqueObjects', 'uniqueBytes', 'logicalBytes', 'verifiedReuseObjects',
         'priorReadbackReuseObjects', 'objectVerifyCalls', 'objectPutCalls', 'uploadedBytes', 'peakResidentBytes',
         'inventoryHashCalls', 'inventoryHashBytes', 'sourceVerifyHashCalls', 'sourceVerifyHashBytes'),
        ('prepareSeconds', 'inventorySeconds', 'reuseLookupSeconds', 'transferVerifySeconds',
         'sourceVerifySeconds', 'commitSeconds', 'totalSeconds')),
}


NEXT_STEPS = {
    'client_update_required': 'Verify the recommended client through full production.',
    'package_source_unavailable': 'Retry the package source on the next run.',
    'package_mirror_lagging': 'Wait for the package mirror to sync and retry on the next run.',
    'package_version_mismatch': 'Review the package version against the client recommendation.',
    'package_identity_mismatch': 'Review package identity and signing evidence before use.',
    'package_layout_changed': 'Have an Agent review the package layout and intake checks.',
    'resource_layout_changed': 'Have an Agent review the resource layout and extraction rules.',
    'master_schema_changed': 'Have an Agent review the Master schema and its consumers.',
    'arena_review_required': 'Review the Arena bindings and approved data scope.',
    'unknown_client_contract': 'Agent review required to identify the new client contract.',
}


def arena_changes(changes):
    if not isinstance(changes, dict):
        return
    from tools.arena_content import TABLES
    for key in (*TABLES, 'client', 'probeSha256', 'conditions', 'ranks', 'basePoints', 'rewards'):
        value = changes.get(key)
        if value in ('unreferenced_text', 'encoding_only', 'structure_changed', 'references_changed',
                     'rules_changed', 'reviewed_data_changed', 'referenced_text_changed',
                     'regional_mismatch', 'client_changed', 'behavior_changed', 'table_digest'):
            yield f'Arena `{key}` · `{value}`'


def summarize(directory: Path, job_status: str, region=None) -> str:
    status = job_status if job_status in {'success', 'failure', 'cancelled', 'skipped'} else 'unknown'
    lines = [f'Workflow result: `{status}`. The Actions run is the last-attempt record.']
    diagnostic = {}
    for name, label in FILES:
        path = directory/name
        if not path.exists():
            continue
        try:
            value = read_result(path)
        except (OSError, ValueError):
            lines.append(f'{label}: `result unavailable`; consult the failing step log.')
            continue
        stage_status = value.get('status')
        lines.append(f'{label}: `{stage_status if isinstance(stage_status, str) and stage_status in STATUSES else "unknown"}`.')
        if stage_status == 'blocked' and status == 'failure':
            diagnostic = result_fields(region or value.get('region'), value)
        elif name == 'gate-record.json' and status == 'success':
            diagnostic = confirmed_upgrade(directory, region or value.get('region'))
        if name == 'arena.json' or value.get('reasonCode') == 'arena_review_required':
            lines.extend(arena_changes(value.get('changes')))
            if type(value.get('comparisonSaved')) is bool:
                lines.append('Private Arena comparison: ' + ('saved.' if value['comparisonSaved'] else 'unavailable.'))
        reason = value.get('reason')
        if isinstance(reason, str) and reason in REASONS:
            lines.append(f'Reason: `{reason}`.')
        for key in ('verifiedReuse', 'uploaded', 'manifestBytes', 'manifestLimitBytes', 'excludedGlobalRuns', 'removedRuns'):
            if type(value.get(key)) is int and value[key] >= 0:
                lines.append(f'{key}: `{value[key]}`.')
        if value.get('manifestBudgetWarning') is True:
            lines.append('Warning: private state manifest has reached 80% of its budget.')
        metric_name, count_keys, time_keys = METRIC_FIELDS.get(name, ('', (), ()))
        metrics = value.get(metric_name)
        if isinstance(metrics, dict):
            for key in count_keys:
                number = metrics.get(key)
                if type(number) is int and 0 <= number <= 2**63 - 1:
                    lines.append(f'{key}: `{number}`.')
            for key in time_keys:
                number = metrics.get(key)
                if type(number) in (int, float) and 0 <= number <= 604800 and math.isfinite(number):
                    lines.append(f'{key}: `{number:.3f}`.')
    if diagnostic:
        lines.append(' '.join(f'{key}=`{value}`' for key, value in diagnostic.items()))
        if diagnostic['action'] == 'auto_adapted':
            lines.append('Full production verified the replacement client.')
        elif diagnostic['issueKey'] == 'jp:client:unknown_client_contract:metadata':
            lines.append('Review the JP NetworkConfig binding for the signed client version and metadata digest.')
        else:
            lines.append(NEXT_STEPS[diagnostic['reasonCode']])
    return '\n\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--job-status', required=True)
    args = parser.parse_args()
    print(summarize(args.directory, args.job_status, os.environ.get('REGION')), end='')


if __name__ == '__main__':
    main()
