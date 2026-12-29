"""Compile the reviewed per-level decisions shared by the catalog and calculators."""
from __future__ import annotations

import argparse
from functools import lru_cache
import json
from pathlib import Path

from analysis.build_skill_semantics_inventory import (
    FAMILIES, Inventory, ROOT, level_decision, level_shape, reviewed_shapes,
)

# Narrow the input to the inventory's own tables. Event, trial and growth rows
# can have compound keys and are not part of a skill's meaning.
SKILL_TABLES = set(FAMILIES) | {f + 'Effect' for f in FAMILIES} | {
    'SkillConditionSet', 'SkillCondition', 'SkillTarget', 'SkillCumulativeCondition',
    'SkillEffectSetting', 'MemberCard', 'SupportCard', 'SupportCardRank', 'Character',
}


def inventory(tables, client_version):
    return Inventory({k: v for k, v in tables.items() if k in SKILL_TABLES}, client_version).build()


@lru_cache(maxsize=1)
def known_mechanisms():
    # Never learn approval from the incoming Master itself.
    base = json.loads((ROOT / 'packages/scoring/data/formal-scoring-rules.json').read_bytes())
    return frozenset(reviewed_shapes(inventory(base['tables'], base['ruleSetVersion'])))


def project_skill_semantics(tables, source_release_id, *, client_version=None):
    """Only include definitions referenced by the supplied (possibly filtered) pool."""
    snapshot = inventory(tables, client_version)
    known = known_mechanisms()
    levels = {f"{skill['key']}:{level}": level_decision(skill, level, known)
              for skill in snapshot['skills'] if skill['references'] for level in skill['levels']}
    return dict(modelVersion=snapshot['modelVersion'], sourceReleaseId=source_release_id,
                clientVersion=client_version, levels=levels)


def review_changes(rules, previous=None):
    """Show new references, changed effects and pending mechanisms, grouped across cards."""
    def records(data):
        snap = inventory(data['tables'], data.get('skillSemantics', {}).get('clientVersion'))
        for skill in snap['skills']:
            for level in skill['levels']:
                refs = sorted({ref['cardId'] for ref in skill['references'] if level in ref['reachableLevels']})
                if refs:
                    yield f"{skill['key']}:{level}", skill, level, refs

    def signature(skill, level, refs):
        return refs, [e['sourceClosureHash'] for e in skill['effects'] if e['level'] == level]

    before = {key: signature(s, level, refs) for key, s, level, refs in records(previous)} if previous else {}
    groups = {}
    for key, skill, level, refs in records(rules):
        decision = level_decision(skill, level, known_mechanisms())
        changed = previous and before.get(key) != signature(skill, level, refs)
        if not changed and decision['status'] != 'blocked':
            continue
        group = groups.setdefault(decision['mechanismId'], dict(
            shape=level_shape(skill, level), affected=[]))
        group['affected'].append(dict(key=key, cardIds=refs, status=decision['status'],
                                      reasonCodes=decision['reasonCodes']))
    return groups


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Inspect a published scoring rules file using the current model.')
    parser.add_argument('rules', type=Path)
    parser.add_argument('--previous', type=Path)
    args = parser.parse_args()
    changes = review_changes(json.loads(args.rules.read_bytes()),
                             json.loads(args.previous.read_bytes()) if args.previous else None)
    print(json.dumps(changes, ensure_ascii=False, indent=2))
