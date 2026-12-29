import { bandCondition } from './skill-condition-program.mjs';
import { UnsupportedSkillMechanismError, requireSkillLevel } from './skill-mechanism-error.mjs';
import { createFormationCalculator, requireInteger } from "./formation-power.mjs";

export const requiresOrdinarySkillReplay = skills => skills.some(skill => skill.liveEffects.some(effect => effect.cumulative));

// Ordinary live, All Perfect, full life. Deliberately rejects effects outside
// the audited release instead of silently treating an unknown skill as zero.
export function createFormalSkillResolver(rules, { judgement = 5, dynamic = false } = {}) {
  const t = rules.tables;
  const calculator = createFormationCalculator(rules);
  const byId = (name) => new Map(t[name].map((r) => [r._id, r]));
  const conditions = byId("SkillCondition"), targets = byId("SkillTarget");
  const characters = byId("Character");
  const conditionSets = new Map(), byLevel = new Map();
  for (const row of t.SkillConditionSet) {
    if (!conditionSets.has(row._group)) conditionSets.set(row._group, []);
    conditionSets.get(row._group).push(row);
  }
  const memberActivationGroups = new Set(), formationGroups = new Map();
  for (const [group, sets] of conditionSets) {
    if (sets.length !== 1 || sets[0]._conditionIds.length !== 1) continue;
    const trigger = conditions.get(sets[0]._conditionIds[0]);
    if (trigger?._conditionType === 3001) formationGroups.set(group, trigger);
    if (trigger?._conditionType === 4010 && trigger._isPositive && !trigger._conditionValues.length
      && !trigger._conditionTargetIDs.length) memberActivationGroups.add(group);
  }
  const life = Number(t.LiveSettings.find((r) => r._key === "life_base")._value);
  function conditionFor(group, bandId, draft) {
    // The existing static path validates the release's condition vocabulary.
    const active = matches(group, bandId, draft);
    if (!group) return { kind: 'always', active: true };
    const set = conditionSets.get(group)[0];
    const condition = conditions.get(set._conditionIds[0]);
    return condition._conditionType === 2001
      ? { kind: 'life_at_least', threshold: condition._conditionValues[0], positive: condition._isPositive }
      : { kind: 'constant', active };
  }
  function judgementTargets(row) {
    return row._skillTargetIDs.map(id => {
      const target = targets.get(id);
      if (target?._skillTargetType !== 4 || ![1, 2, 3, 4, 5, 6].includes(target._judgement)) throw new UnsupportedSkillMechanismError(`Unsupported judgement target ${id}`);
      return target._judgement;
    });
  }
  function matches(group, bandId, draft) {
    if (!group) return true;
    const sets = conditionSets.get(group) ?? [];
    if (!sets.length) throw new Error(`Missing skill condition group ${group}`);
    if (sets.length !== 1 || sets[0]._conditionIds.length !== 1) throw new UnsupportedSkillMechanismError(`Unsupported skill condition group ${group}`);
    const condition = conditions.get(sets[0]._conditionIds[0]);
    if (!condition) throw new Error(`Missing skill condition ${sets[0]._conditionIds[0]}`);
    if (condition._conditionType === 3001 || condition._conditionType === 4013) {
      if (!draft) throw new UnsupportedSkillMechanismError('Unsupported band condition role');
      return bandCondition(condition, t, draft, calculator);
    }
    let positive;
    if (condition?._conditionType === 2001 && condition._conditionValues.length === 1) {
      positive = life >= condition._conditionValues[0];
    } else if (condition?._conditionType === 5000 && condition._conditionTargetIDs.length === 1) {
      const target = targets.get(condition._conditionTargetIDs[0]);
      if (target?._skillTargetType !== 3) throw new UnsupportedSkillMechanismError("Unsupported skill condition target");
      positive = bandId === target._bandID;
    } else throw new UnsupportedSkillMechanismError(`Unsupported skill condition ${condition?._id}`);
    return condition._isPositive ? positive : !positive;
  }
  function effects(family, idField, id, level, sourceCardId, onlySkill) {
    if (!id || !level || (onlySkill && (onlySkill.sourceCardId !== sourceCardId || onlySkill.skillId !== id || onlySkill.level !== level))) return [];
    const table = family + "Effect";
    const key = `${table}|${id}|${level}`;
    if (byLevel.has(key)) return byLevel.get(key);
    const rows = t[table].filter((r) => r[idField] === id && r._level === level);
    if (!rows.length) throw new Error(`Missing skill ${id} level ${level}`);
    requireSkillLevel(rules, family, id, level, sourceCardId);
    byLevel.set(key, rows);
    return rows;
  }
  function mechanism(row, kind) {
    const fail = field => { throw new UnsupportedSkillMechanismError(`Unsupported skill effect ${row._id}: ${field}`); };
    if (row._effectExecuteLimitResetConditionGroup) fail('_effectExecuteLimitResetConditionGroup');
    // Condition 1020 compares the final judgement against an inclusive ceiling.
    function atMost(field) {
      const sets = conditionSets.get(row[field]) ?? [];
      const condition = sets.length === 1 && sets[0]._conditionIds.length === 1 ? conditions.get(sets[0]._conditionIds[0]) : null;
      if (condition?._conditionType !== 1020 || !condition._isPositive || condition._conditionValues.length
        || condition._conditionTargetIDs.length !== 1) fail(field);
      const target = targets.get(condition._conditionTargetIDs[0]);
      if (target?._skillTargetType !== 4 || ![1,2,3,4,5,6].includes(target._judgement)) fail(field);
      return target._judgement;
    }
    let release = null, cumulative = null;
    if (row._skillReleaseConditionGroup) {
      if (kind !== 'member' || row._skillEffectType !== 2004) fail('_skillReleaseConditionGroup');
      release = Array.from({length: atMost('_skillReleaseConditionGroup')}, (_, i) => i + 1);
    }
    if (kind === 'support' && row._skillEffectType === 3003) {
      const guardAtMost = atMost('_skillTriggerConditionGroup');
      if (guardAtMost !== 2 || row._effectExecuteLimitCount !== 1 || !(row._activationTimeSecond > 0)
        || row._effectLimitCount || row._skillTargetIDs.length || row._effectValue || row._maxEffectValue
        || row._skillCumulativeConditionID || conditionFor(row._skillConditionGroup, 0).kind !== 'constant') fail('life guard');
      return { guardAtMost, executeLimit: 1 };
    }
    if (row._skillCumulativeConditionID) {
      const c = t.SkillCumulativeCondition.find(r => r._id === row._skillCumulativeConditionID);
      if (kind !== 'support' || row._skillEffectType !== 2001 || c?._skillCumulativeConditionType !== 1000
        || c._conditionValues.length !== 1 || !Number.isInteger(c._conditionValues[0]) || c._conditionValues[0] < 1
        || !Number.isInteger(c._maxCumulativeCount) || c._maxCumulativeCount < 1 || row._effectValue < 0 || row._maxEffectValue < 1
        || row._skillTargetIDs.length) fail('_skillCumulativeConditionID');
      const targetJudgements = judgementTargets({ _skillTargetIDs: c._conditionTargetIDs });
      if (!targetJudgements.length) fail('_skillCumulativeConditionID');
      cumulative = { unit: c._conditionValues[0], maximum: c._maxCumulativeCount, targets: targetJudgements,
        stepBP: row._effectValue, maximumBP: row._maxEffectValue };
    } else if (row._maxEffectValue) fail('_maxEffectValue');
    if (row._skillEffectType === 2001 && !cumulative) fail('_skillCumulativeConditionID');
    const startup = kind === 'support' && !memberActivationGroups.has(row._skillTriggerConditionGroup);
    if (startup && (row._skillEffectType !== 12006 || row._effectExecuteLimitCount !== 1
      || row._skillTriggerConditionGroup !== row._skillConditionGroup
      || conditionFor(row._skillTriggerConditionGroup, 0).kind !== 'constant')) fail('_skillTriggerConditionGroup');
    if (row._effectExecuteLimitCount && !startup) fail('_effectExecuteLimitCount');
    return { ...(release ? { release } : {}), ...(cumulative ? { cumulative } : {}), ...(startup ? { startup: true, executeLimit: 1 } : {}) };
  }
  return function resolve(draft, mutedCardId = null, onlySkill = null) {
    return draft.slots.map((slot, slotIndex) => {
      const member = calculator.card(slot.memberCardId, "member");
      const support = calculator.card(slot.supportCardId, "support");
      const bandId = characters.get(member._characterID)._bandID;
      const growth = draft.modifiers?.growth ?? {};
      const memberLevel = requireInteger(growth[slot.memberCardId]?.skillLevel ?? 1, "member skillLevel", 1, 5);
      const supportRank = requireInteger(growth[slot.supportCardId]?.rank ?? 1, "support rank", 1, 5);
      const rank = t.SupportCardRank.find((r) => r._group === support._supportCardRankGroup && r._rank === supportRank);
      if (!rank) throw new Error("Missing support rank");
      const supportEffects = slot.supportCardId === mutedCardId ? [] : [1, 2].flatMap((i) => effects("SupportSkill", "_supportSkillID",
        support[`_supportSkillId0${i}`], rank[`_supportSkill0${i}Level`], slot.supportCardId, onlySkill));
      let extensionMs = 0;
      const supportTrace = supportEffects.map((r) => {
        const program = mechanism(r, 'support');
        if (r._skillTriggerType !== 1
          || ![15000, 12006, 3001, 3003, 2001].includes(r._skillEffectType)) throw new UnsupportedSkillMechanismError(`Unsupported support effect ${r._id}`);
        const active = matches(r._skillConditionGroup, bandId, draft);
        if (dynamic && r._skillEffectType !== 12006 && r._effectLimitCount) throw new UnsupportedSkillMechanismError(`Unsupported support limit ${r._id}`);
        // GOOD and PERFECT conversions need no additional timing window. JUST
        // still requires a note-type window capability gate.
        if (dynamic && r._skillEffectType === 12006 && ![3, 5].includes(r._effectValue)) throw new UnsupportedSkillMechanismError(`Unsupported judgement conversion ${r._id}`);
        if (dynamic && ![12006, 2001, 3003].includes(r._skillEffectType) && (r._skillTargetIDs.length || r._activationTimeSecond !== 0)) throw new UnsupportedSkillMechanismError(`Unsupported support target or duration ${r._id}`);
        if (dynamic && r._skillEffectType === 15000 && conditionFor(r._skillConditionGroup, bandId, draft).kind === 'life_at_least') throw new UnsupportedSkillMechanismError(`Unsupported dynamic duration condition ${r._id}`);
        if (active && r._skillEffectType === 15000) extensionMs = Math.fround(extensionMs + Math.fround(r._effectValue));
        const durationRawMs = Math.fround(Math.fround(r._activationTimeSecond) * 1000);
        return { ...program, ...(program.guardAtMost ? { durationMs: Math.ceil(durationRawMs) } : {}),
          id: r._id, type: r._skillEffectType, level: r._level, value: r._effectValue, active,
          ...(dynamic ? { condition: conditionFor(r._skillConditionGroup, bandId, draft), durationRawMs,
            limitCount: r._effectLimitCount, targets: r._skillEffectType === 12006 ? judgementTargets(r) : [],
            contribution: r._skillEffectType === 15000 ? 'duration_ms' : r._skillEffectType === 3001 ? 'life_recovery' : r._skillEffectType === 3003 ? 'life_guard' : 'judgement_conversion' } : {
            contribution: r._skillEffectType === 15000 ? "duration_ms" : "no_score_change_at_full_life_all_perfect" }) };
      });
      const memberEffects = effects("LiveSkill", "_liveSkillID", member._liveSkillID, slot.memberCardId === mutedCardId ? 0 : memberLevel, slot.memberCardId, onlySkill);
      const liveEffects = memberEffects.map((r) => {
        const program = mechanism(r, 'member');
        if (![2000, 2004].includes(r._skillEffectType) || r._effectLimitCount) throw new UnsupportedSkillMechanismError(`Unsupported live effect ${r._id}`);
        let judgementMatches = true;
        if (r._skillEffectType === 2004) {
          for (const id of r._skillTargetIDs) if (targets.get(id)?._skillTargetType !== 4) throw new UnsupportedSkillMechanismError("Unsupported judgement target");
          judgementMatches = r._skillTargetIDs.some((id) => targets.get(id)._judgement === judgement);
        } else if (r._skillTargetIDs.length) throw new UnsupportedSkillMechanismError("Unsupported score target");
        const formation = formationGroups.get(r._skillConditionGroup);
        return { ...program, id: r._id, type: r._skillEffectType,
          ...(formation ? { formationDependent: true } : {}),
          // A single pair feeds search bounds. Keep the full team's replay
          // and its saved timing-plan context free of search metadata.
          ...(formation && draft.slots.length === 1 ? { bandTarget: formation._conditionTargetIDs[0], pureBand: formation._isPositive } : {}),
          active: matches(r._skillConditionGroup, bandId, draft) && judgementMatches,
          ...(dynamic ? { condition: conditionFor(r._skillConditionGroup, bandId, draft), targets: r._skillEffectType === 2004 ? judgementTargets(r) : [] } : {}),
          rate: Math.fround(r._effectValue / rules.native.skillValueDivisor),
          // SkillEffectUpdater.UpdateExecuting (0x561f914): float32 duration
          // including extension, then fcvtps when emitting the end timestamp.
          durationRawMs: Math.fround(Math.fround(Math.fround(r._activationTimeSecond) * 1000) + extensionMs),
          durationMs: Math.ceil(Math.fround(Math.fround(Math.fround(r._activationTimeSecond) * 1000) + extensionMs)) };
      });
      for (const effect of supportTrace.filter(e => e.cumulative)) {
        const row = supportEffects.find(r => r._id === effect.id);
        const durationRawMs = Math.fround(Math.fround(Math.fround(row._activationTimeSecond) * 1000) + extensionMs);
        liveEffects.push({ id: effect.id, type: 2001, sourceKind: 'support', active: effect.active, cumulative: effect.cumulative,
          rate: Math.fround(Math.min(effect.cumulative.maximumBP, effect.cumulative.stepBP * effect.cumulative.maximum) / rules.native.skillValueDivisor),
          durationRawMs, durationMs: Math.ceil(durationRawMs),
          ...(dynamic ? { condition: effect.condition, targets: [] } : {}) });
      }
      return { slotIndex, memberCardId: slot.memberCardId, supportCardId: slot.supportCardId,
        memberLevel, supportLevels: [support._supportSkillId01 ? rank._supportSkill01Level : 0,
          support._supportSkillId02 ? rank._supportSkill02Level : 0],
        extensionMs, liveEffects, supportEffects: supportTrace };
    });
  };
}
