"""Build one fresh JP content candidate from an official version observation.

The verified client seed and metadata binding are private inputs. The production
gate upgrades the seed before this producer runs; unverified clients stop before
content publication. R2 promotion is a separate step.
"""
from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from tools.global_remote_sync import file_hash, read_json, write_json
from tools.resource_pipeline.adapters.global_public import version_identity
from tools.jp_remote_sync import client_from_metadata, snapshot
from tools.jp_phone_inputs import build as build_inputs

ROOT = Path(__file__).resolve().parents[1]
# Include the whole production tool tree: JP intake, current_* extractors,
# candidate generation, publication, and their indirect Python/Node helpers.
# A commit SHA would also change for documentation-only commits, causing a new
# run directory and needless reacquisition of the same official CDN resources.
FINGERPRINT_ROOTS = {
    'tools': frozenset(('.py', '.js', '.mjs', '.cjs', '.json')),
    'analysis/crypto': frozenset(('.py', '.txt')),
    'packages/scoring': frozenset(('.js', '.mjs', '.cjs', '.json')),
    'config': frozenset(('.json', '.toml', '.yaml', '.yml')),
}
# publish-update-image.yml copies site/package*.json to the *root of its
# temporary Docker build context; there are no repository-root package files.
# Both Docker stages and their locked Python/Node inputs affect the producer.
FINGERPRINT_FILES = (
    '.dockerignore',
    '.github/workflows/publish-update-image.yml',
    'catalog/evidence/arena-client.json',
    'Dockerfile.worker',
    'requirements-worker.txt',
    'tools/card-recognition-requirements.txt',
    'analysis/requirements.txt',
    'analysis/build_skill_semantics_inventory.py',
    'analysis/crypto/requirements.txt',
    'site/package.json',
    'site/package-lock.json',
    'deploy/Dockerfile.global-update',
)
# Reviewed operations and standalone browser tests. New tools stay included
# by default. Tests reject production dependencies on these exact paths.
NON_PRODUCTION_FILES = frozenset({
    'tools/operations.py',
    'tools/render_retention.py',
    'tools/prerender_cache_retention.py',
    'tools/incoming_retention.py',
    'tools/maintenance_reports.py',
    'tools/r2_run_summary.py',
    'tools/r2_run_record.py',
    'tools/update_health.py',
    'tools/r2_dispatch.py',
    'tools/arena_browser_regression.cjs',
    'tools/inventory_batch_browser.cjs',
    'tools/playlist_browser.cjs',
    'tools/playlist_workbench_browser.cjs',
    'tools/verify_story_interactions.cjs',
    'tools/verify_story_pages.cjs',
    'tools/workbench_browser_regression.cjs',
})


def fingerprint(*, exclude_paths=()):
    """Hash producer sources, optionally excluding separately bound inputs.

    Private Global inputs are bound separately by the gate. Both regions omit
    reviewed operations and browser tests. All other production inputs stay.
    """
    excluded = frozenset(exclude_paths)
    if any(not isinstance(name, str) or not name or name.startswith('/')
           or any(part in ('', '.', '..') for part in name.split('/')) for name in excluded):
        raise ValueError('invalid producer fingerprint exclusion')
    files = {}
    for dirname, suffixes in FINGERPRINT_ROOTS.items():
        directory = ROOT / dirname
        if not directory.is_dir() or directory.is_symlink():
            raise ValueError('JP producer source directory missing or linked: ' + dirname)
        for path in directory.rglob('*'):
            if path.suffix not in suffixes:
                continue
            if path.is_symlink() or not path.is_file():
                raise ValueError('JP producer source file missing or linked: ' + str(path.relative_to(ROOT)))
            name = path.relative_to(ROOT).as_posix()
            if name not in excluded and name not in NON_PRODUCTION_FILES:
                files[name] = file_hash(path)
    for name in FINGERPRINT_FILES:
        path = ROOT / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('JP producer toolchain file missing or linked: ' + name)
        files[name] = file_hash(path)
    # A changed review must invalidate the sealed candidate as well as the R2 gate.
    if review := os.environ.get('OURNOTES_ARENA_REVIEW_BUNDLE_SHA256'):
        files['arenaReviewBundleSha256'] = review
    return hashlib.sha256(json.dumps({'schemaVersion': 2, 'files': files},
                                     sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def run(*, metadata: Path, apk_root: Path, unity_version_file: Path,
        workspace: Path, content_store: Path, minimum_free_bytes=0, card_recognition=False):
    metadata, apk_root, unity_version_file, workspace, content_store = (
        Path(path).resolve() for path in (metadata, apk_root, unity_version_file, workspace, content_store))
    if (ROOT/'output').resolve() not in workspace.parents or workspace == content_store or workspace in content_store.parents or content_store in workspace.parents:
        raise ValueError('JP workspace must be isolated under output/')
    if any(path.is_symlink() for path in (metadata, apk_root, unity_version_file, workspace, content_store)):
        raise ValueError('linked JP input or output root')
    workspace.mkdir(parents=True, exist_ok=True)
    if minimum_free_bytes and shutil.disk_usage(workspace).free < minimum_free_bytes:
        raise ValueError('insufficient runner disk; JP current content preserved')
    client = client_from_metadata(metadata, authorize_builtin_credentials=True)
    observation = client.discover()
    source_id = version_identity(observation)
    code_id = fingerprint()
    state_path = workspace/'state.json'
    previous = read_json(state_path) if state_path.exists() else None
    if (previous and previous.get('status') == 'built' and (content_store/'jp/current.json').is_file() and
            tuple(previous.get('versionIdentity', ())) == source_id and previous.get('codeFingerprint') == code_id
            and previous.get('cardRecognition', False) == card_recognition):
        return {'status':'unchanged','region':'jp','observation':{k:observation[k] for k in ('clientVersion','masterVersion','resourceVersion','catalogHash')},
                'publication':previous['publication']}
    run_id = hashlib.sha256(json.dumps({'source':source_id,'code':code_id},sort_keys=True).encode()).hexdigest()[:24]
    folder = workspace/'runs'/run_id
    folder.mkdir(parents=True, exist_ok=True)
    source = folder/'snapshot'
    if not source.exists(): snapshot(client, source)
    snap = read_json(source/'report.json')
    if (snap.get('status') != 'verified_snapshot' or
            version_identity(snap['observation']) != source_id):
        raise ValueError('JP cached snapshot does not match the official observation')
    inputs = folder/'inputs'
    if not inputs.exists():
        reuse = {}
        if previous and previous.get('status') == 'built':
            from tools.jp_state_retention import _inside, verified_run
            prior_run, prior_catalog = verified_run(ROOT, workspace, previous)
            prior_cache = _inside(ROOT, prior_run/'inputs/.cache/remote')
            if prior_cache.is_dir():
                if prior_cache.is_symlink(): raise ValueError('linked JP prior resource cache')
                reuse = {'reuse_catalog': prior_catalog, 'reuse_cache': (prior_cache,)}
        build_inputs(source, source/'master-json', metadata, apk_root, inputs,
                     remote=True, unity_version_file=unity_version_file, **reuse)
    plan = inputs/'release-inputs.json'
    from tools.release_preflight import inspect_plan
    if inspect_plan(plan, require_production=True)['status'] != 'passed':
        raise ValueError('JP production input preflight failed')
    candidate = folder/'candidate'
    if not candidate.exists():
        subprocess.run([sys.executable, 'tools/release_candidates.py', '--plan', str(plan),
                        '--output', str(candidate), '--keep-failed',
                        '--conversion-cache', str(workspace / 'cache/image-conversions')], cwd=ROOT, check=True,
                       stdout=subprocess.DEVNULL)
    if read_json(candidate/'candidate.json').get('inputPlanSha256') != file_hash(plan):
        raise ValueError('JP candidate input plan mismatch')
    from tools.scoring_content import bind_source_scoring_rules
    from tools.content_publication import publish_content
    source_binding = read_json(plan)['environments'][0]
    rules = bind_source_scoring_rules(ROOT, source_binding)
    rules_path = folder/'formal-scoring-rules.json'
    write_json(rules_path, rules)
    options = {}
    if card_recognition:
        from tools.card_recognition import prepare_candidate_index
        options['recognition_index'] = prepare_candidate_index(candidate, workspace/'cache/card-recognition')
    if version_identity(client.discover()) != source_id:
        raise ValueError('JP source changed before content publication')
    publication = publish_content(candidate, content_store, scoring_rules=rules_path,
                                  ranking_cache=workspace/'cache/song-rankings', source_observation=observation, **options)
    result = {'schemaVersion':1,'status':'built','region':'jp',
              'versionIdentity':list(source_id),'codeFingerprint':code_id,
              'cardRecognition':card_recognition,'runId':run_id,'inputPlanSha256':file_hash(plan),
              'publication':publication,
              'observation':{k:observation[k] for k in ('clientVersion','masterVersion','resourceVersion','catalogHash')}}
    write_json(state_path, result)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--metadata', type=Path, required=True)
    parser.add_argument('--apk-root', type=Path, required=True)
    parser.add_argument('--unity-version-file', type=Path, required=True)
    parser.add_argument('--workspace', type=Path, required=True)
    parser.add_argument('--content-store', type=Path, required=True)
    parser.add_argument('--minimum-free-bytes', type=int, default=0)
    parser.add_argument('--card-recognition', action='store_true', help='require a current screenshot index')
    args = parser.parse_args(argv)
    try:
        with redirect_stdout(sys.stderr):
            result = run(metadata=args.metadata, apk_root=args.apk_root,
                         unity_version_file=args.unity_version_file, workspace=args.workspace,
                         content_store=args.content_store, minimum_free_bytes=args.minimum_free_bytes, card_recognition=args.card_recognition)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        if os.environ.get('OURNOTES_R2_COMPILE_RESULT'):
            from tools.client_compatibility import producer_failure
            print(json.dumps(producer_failure('jp', error)))
        elif isinstance(error, (OSError, ValueError, subprocess.CalledProcessError)):
            print(json.dumps({'status':'blocked','region':'jp','error':str(error)}, ensure_ascii=False), file=sys.stderr)
        else:
            raise
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
