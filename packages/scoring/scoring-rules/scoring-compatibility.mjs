import { compileGekisouEffects } from './gekisou-song-score.mjs';
import { createFormalSkillResolver } from './formal-skills.mjs';
import { createFormationCalculator } from './formation-power.mjs';
import { skillReferences, UnsupportedSkillMechanismError } from './skill-mechanism-error.mjs';

/** Diagnostic of the public pool, independent from permission to publish
 * catalog content. Reference rankings do not exercise any card skills. */
export function inspectPublishedSkillsCompatibility(rules, catalog) {
  if (!Array.isArray(catalog.memberCards) || !Array.isArray(catalog.supportCards)) {
    return { status: 'unavailable', checks: 0, issues: [{ message: 'Missing published card catalog for scoring compatibility' }] };
  }
  const members = [...new Set(catalog.memberCards.map(card => card.id))];
  const supports = [...new Set(catalog.supportCards.map(card => card.id))];
  if (!members.length || !supports.length) return { status: 'unavailable', checks: 0, issues: [{ message: 'Empty published card pool for scoring compatibility' }] };
  const resolvers = [createFormalSkillResolver(rules), createFormalSkillResolver(rules, { judgement: 6 }),
    createFormalSkillResolver(rules, { dynamic: true })];
  const power = createFormationCalculator(rules);
  const selectedSongId = rules.tables.LiveMusic.length ? 'music-' + rules.tables.LiveMusic[0]._id : null;
  const issues = [], pending = new Map(), seen = new Set();
  let checks = 0, leaderChecks = 0;

  function record(error, context, ref) {
    const issue = { ...context, ...ref, code: error.code ?? 'invalid_skill_data', ...error.detail, message: error.message };
    if (ref && error instanceof UnsupportedSkillMechanismError) {
      const { family, skillId, level, sourceCardId } = ref;
      const key = `${family}:${skillId}:${level}`;
      const reference = sourceCardId + ':' + key;
      if (seen.has(reference)) return;
      seen.add(reference);
      const entry = rules.skillSemantics?.levels[key];
      // Older snapshots have no structural identifier. Keep their diagnostics
      // separate rather than treating unrelated errors as the same mechanism.
      const mechanismId = entry?.mechanismId ?? key;
      const reasonCodes = error.detail.reasonCodes ?? ['runtime_unsupported'];
      const group = pending.get(mechanismId) ?? { mechanismId, reasonCodes: [], affected: [] };
      group.reasonCodes = [...new Set([...group.reasonCodes, ...reasonCodes])];
      group.affected.push({ sourceCardId, family, skillId, level });
      pending.set(mechanismId, group);
      Object.assign(issue, { mechanismId, reasonCodes });
    }
    issues.push(issue);
  }

  function checkLeader(memberCardId, rank) {
    const slots = Array.from({ length: 5 }, (_, i) => i === 2 ? { memberCardId } : {});
    const draft = { slots, modifiers: { growth: { [memberCardId]: { rank } } } };
    leaderChecks++;
    let ref;
    try {
      ref = skillReferences(rules, memberCardId, { rank }).find(r => r.family === 'LeaderSkill');
      const exact = power.calculateSlot(draft, 2);
      const upper = power.calculateSlotUpperBound(draft, 2);
      if (upper.total.total < exact.total.total) throw new Error('Leader power exceeds search upper bound');
    } catch (error) {
      record(error, { memberCardId, rank }, ref);
    }
  }

  function check(memberCardId, supportCardId, level) {
    checks++;
    const growth = { [memberCardId]: { rank: level, skillLevel: level, gekisouSkillLevel: level }, [supportCardId]: { rank: level } };
    const draft = { selectedSongId, slots: [{ memberCardId, supportCardId }], modifiers: { growth } };
    function probe(ref = null) {
      if (!ref || !ref.family.startsWith('Gekisou')) {
        for (const resolve of resolvers) resolve(draft, null, ref);
      }
      if (!ref || ref.family.startsWith('Gekisou')) {
        compileGekisouEffects(rules, draft, false, null, power, ref);
        compileGekisouEffects(rules, draft, true, null, power, ref);
      }
    }

    try {
      probe();
    } catch (pairError) {
      // Only isolate failures. A fixed partner or the first support slot
      // must not hide a second issue or implicate unrelated cards.
      let isolated = false;
      for (const id of [memberCardId, supportCardId]) {
        let refs;
        try {
          refs = skillReferences(rules, id, growth[id]);
        } catch (error) {
          record(error, { memberCardId, supportCardId, level, sourceCardId: id });
          return;
        }
        for (const ref of refs) {
          if (ref.family === 'LeaderSkill') continue;
          try {
            probe(ref);
          } catch (error) {
            isolated = true;
            record(error, { memberCardId, supportCardId, rank: level }, ref);
          }
        }
      }
      if (!isolated) record(pairError, { memberCardId, supportCardId, level });
    }
  }

  for (let level = 1; level <= 5; level++) {
    for (const member of members) {
      check(member, supports[0], level);
      checkLeader(member, level);
    }
    for (const support of supports.slice(1)) check(members[0], support, level);
  }
  return { status: issues.length ? 'partial' : 'compatible', sourceReleaseId: rules.sourceReleaseId,
    memberCards: members.length, supportCards: supports.length, checks, leaderChecks, issues,
    pendingMechanisms: [...pending.values()] };
}
