"""Check release-bound public capabilities before upload; preserve optional degradation."""
import argparse
import hashlib
import json
from pathlib import Path
import re

from tools.arena_content import ReviewRenewalRequired, validate_arena_publication

DOCUMENTS = ('projection/catalog.json', 'projection/game-modes.json', 'projection/game-database.json',
             'supplemental/formal-scoring-rules.json', 'supplemental/scoring-compatibility.json')


def read(path, limit=16 * 1024 * 1024):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError('missing or unsafe functional input')
    with path.open('rb') as source:
        raw = source.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('functional input exceeds limit')
    return raw


def arena_rules(value):
    """Names are translated. The rest of the reviewed projection is shared."""
    if isinstance(value, list):
        return [arena_rules(v) for v in value]
    if isinstance(value, dict):
        return {k: arena_rules(v) for k, v in value.items() if k != 'name'}
    return value


def check(store, region, *, require_recognition=False, require_arena=False):
    require_arena = require_arena or region == 'global'
    store = Path(store).resolve()
    pointer = json.loads(read(store / ('current.json' if region == 'global' else 'jp/current.json'), 4096))
    match = re.fullmatch(r'/content/releases/([a-f0-9]{24})/manifest.json', pointer.get('manifest', ''))
    if not match:
        raise ValueError('invalid functional release pointer')
    release = store / 'releases' / match[1]
    if release.is_symlink():
        raise ValueError('linked functional release')
    raw = read(release / 'manifest.json', 4 * 1024 * 1024)
    if hashlib.sha256(raw).hexdigest() != pointer.get('sha256'):
        raise ValueError('functional manifest digest mismatch')
    manifest = json.loads(raw)
    source_id = pointer.get('contentReleaseId')
    if (manifest.get('region') != region or manifest.get('contentReleaseId') != source_id
            or manifest.get('root') != '/content/releases/' + match[1] + '/'
            or not isinstance(source_id, str) or not re.fullmatch('[A-Za-z0-9_-]{1,200}', source_id)
            or set(manifest.get('locales', {})) != {'en', 'zh-CN'}):
        raise ValueError('functional manifest identity mismatch')
    locales = {}
    shared_rules = None
    for locale in ('en', 'zh-CN'):
        documents = {}
        recognition_name = 'supplemental/card-recognition.json'
        has_recognition = recognition_name in manifest['locales'][locale]['files']
        arena_name = 'projection/arena.json'
        has_arena = arena_name in manifest['locales'][locale]['files']
        if require_arena and not has_arena:
            raise ReviewRenewalRequired('required Arena projection absent', 'required_capabilities')
        if require_recognition and not has_recognition:
            raise ValueError('required screenshot recognition index absent')
        for name in (*DOCUMENTS, *((recognition_name,) if has_recognition else ()),
                     *((arena_name,) if has_arena else ())):
            entry = manifest['locales'][locale]['files'][name]
            relative = entry['path']
            if (not isinstance(relative, str) or not relative.startswith(locale + '/')
                    or any(part in ('', '.', '..') or part.startswith('.') for part in relative.split('/'))):
                raise ValueError('unsafe functional document path')
            path = release / relative
            if any(parent.is_symlink() for parent in (path, *path.parents)) or not path.resolve().is_relative_to(release):
                raise ValueError('linked functional document')
            raw = read(path)
            if len(raw) != entry['bytes'] or hashlib.sha256(raw).hexdigest() != entry['sha256']:
                raise ValueError('functional document digest mismatch')
            document = json.loads(raw)
            if not isinstance(document, dict):
                raise ValueError('invalid functional document')
            identity = document.get('release', {}).get('id') if name == DOCUMENTS[0] else document.get('sourceReleaseId')
            # Unavailable scoring diagnostics may omit source identity. Their
            # containing immutable manifest still binds them to this release.
            optional_unavailable = name == DOCUMENTS[-1] and document.get('status') == 'unavailable' and identity is None
            if identity != source_id and not optional_unavailable:
                raise ValueError('functional document release mismatch')
            documents[name] = document
        catalog, modes, database, rules, scoring = (documents[name] for name in DOCUMENTS)
        context = {'contentReleaseId': source_id, 'region': region, 'channel': 'production', 'locale': locale}
        if catalog.get('projectionContext') != context:
            raise ValueError('functional catalog context mismatch')
        record = manifest.get('releaseRecord')
        if record is not None:
            expected_record = {'region':region, 'sourceReleaseId':source_id,
                'clientVersion':catalog.get('release',{}).get('versionName'),
                'clientVersionCode':catalog.get('release',{}).get('versionCode')}
            if (any(record.get(k) != v for k,v in expected_record.items())
                    or record.get('generatedAtByLocale',{}).get(locale) != catalog.get('generatedAt')):
                raise ValueError('functional release record mismatch')
        for name in ('memberCards', 'supportCards', 'musicTracks'):
            if not isinstance(catalog.get(name), list) or not catalog[name]:
                raise ValueError('required catalog capability absent')
        if not isinstance(modes.get('events'), dict) or not isinstance(modes['events'].get('records'), list) or not isinstance(database.get('skills'), list) or not database['skills']:
            raise ValueError('required event or skill contract absent')
        if scoring.get('status') not in ('compatible', 'partial', 'unavailable') or not isinstance(scoring.get('issues'), list):
            raise ValueError('invalid scoring diagnostic')
        if scoring['status'] == 'compatible' and (scoring['issues'] or type(scoring.get('checks')) is not int or scoring['checks'] <= 0):
            raise ValueError('empty or contradictory scoring success')
        if rules.get('verificationStatus') not in ('code_audited', 'reference_compatible', 'unavailable'):
            raise ValueError('unknown scoring verification status')
        recognition = {'status': 'unavailable', 'reason': 'index_not_published'}
        arena = {'status': 'unavailable'}
        if has_arena:
            data = documents[arena_name]
            try:
                validate_arena_publication(data, source_id, region)
            except ReviewRenewalRequired:
                raise
            except (TypeError, ValueError, KeyError):
                raise ReviewRenewalRequired('invalid Arena projection', 'structure_changed') from None
            current = json.dumps(arena_rules(data), sort_keys=True)
            if shared_rules is not None and current != shared_rules:
                raise ReviewRenewalRequired('Arena rules differ across locales', 'locale_mismatch')
            shared_rules = current
            available = (all(data.get('capabilities', {}).get(k) is True for k in ('conditions', 'ranks', 'basePoints'))
                         and all(data.get(k) for k in ('seasons', 'leagues', 'regulations', 'ranks', 'basePoints', 'serverScopes')))
            if require_arena and not available:
                raise ReviewRenewalRequired('required Arena capabilities absent', 'required_capabilities')
            bound = bool(record and record.get('masterVersion')
                         and data.get('sourceMasterIdentity', data.get('sourceMasterVersion')) == record['masterVersion'])
            if (require_arena or available) and not bound:
                raise ReviewRenewalRequired('Arena Master binding absent or stale', 'master_identity')
            arena = {'status': 'available' if available else 'unavailable',
                     'seasons': len(data['seasons']), 'leagues': len(data['leagues']),
                     'regulations': len(data['regulations']), 'ranks': len(data['ranks'])}
        if has_recognition:
            from tools.card_recognition import validate_index, catalog_coverage, MAX_BYTES
            features = release/'recognition/features.bin.gz'
            if any(p.is_symlink() for p in (features, *features.parents)):
                raise ValueError('linked recognition features')
            index, _ = validate_index(documents[recognition_name], read(features, MAX_BYTES), region, source_id)
            recognition = catalog_coverage(index, catalog)
        # Optional rules do not block catalog/event publication. No gameplay
        # correctness is inferred from successful reference compatibility.
        locales[locale] = {'memberCards': len(catalog['memberCards']), 'supportCards': len(catalog['supportCards']),
                           'events': len(modes['events']['records']), 'skills': len(database['skills']),
                           'scoring': scoring['status'], 'scoringIssues': len(scoring['issues']),
                           'verificationStatus': rules['verificationStatus'], 'gameplayVerified': False,
                           'screenshotImport': recognition,
                           'arena': arena,
                           'clientVersion': catalog.get('release', {}).get('versionName'),
                           'clientVersionCode': catalog.get('release', {}).get('versionCode'),
                           'generatedAt': catalog.get('generatedAt')}
    # A content build never logs in or measures runtime behavior.
    verification = {key: 'not_checked' for key in ('arenaBehavior', 'accountSync', 'rankings', 'gameplay')}
    verification['arenaData'] = ('available' if all(v['arena']['status'] == 'available' for v in locales.values())
                                 else 'unavailable')
    return {'schemaVersion': 1, 'region': region, 'releaseId': match[1], 'contentReleaseId': source_id,
            'status': 'passed', 'locales': locales, 'releaseRecord': manifest.get('releaseRecord'),
            'verification': verification, 'pending': [k for k,v in verification.items() if v != 'available'],
            'limitations': ['formal_gameplay_not_verified']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--store', type=Path, required=True)
    parser.add_argument('--region', choices=('global', 'jp'), required=True)
    parser.add_argument('--require-recognition', action='store_true')
    parser.add_argument('--require-arena', action='store_true')
    args = parser.parse_args()
    try:
        result = check(args.store, args.region, require_recognition=args.require_recognition,
                       require_arena=args.require_arena)
    except Exception as error:
        from tools.client_compatibility import blocked_result
        print(json.dumps(blocked_result(args.region, error)))
        return 1
    print(json.dumps(result, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
