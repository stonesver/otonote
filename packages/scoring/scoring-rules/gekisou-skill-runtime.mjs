import { createFormationCalculator } from './formation-power.mjs';
import { resolveGekisouSkills } from './gekisou-rules.mjs';
import { nativeSkillDuration } from './formal-frame-clock.mjs';
import { compileSkillConditions } from './skill-condition-program.mjs';
import { gekisouEffectOperators, compileGekisouCumulative } from './gekisou-effect-operators.mjs';
import { UnsupportedSkillMechanismError, requireSkillLevel } from './skill-mechanism-error.mjs';

export function compileGekisouEffects(rules, draft, dynamic = false, missions = null, power = createFormationCalculator(rules), onlySkill = null) {
  const maximumLife = Number(rules.tables.LiveSettings.find(r => r._key === 'life_base')._value);
  return resolveGekisouSkills(rules, draft, { missions, calculator: power, onlySkill }).flatMap(skill => {
    const family = skill.kind === 'member' ? 'GekisouSkill' : 'GekisouSupportSkill';
    requireSkillLevel(rules, family, skill.id, skill.level, skill.sourceCardId);
    const member = power.card(draft.slots[skill.slotIndex].memberCardId, 'member');
    const band = rules.tables.Character.find(c => c._id === member._characterID)._bandID;
    return skill.effects.map(effect => {
      const definition = effect.definition;
      const unsupported = (mechanism, value) => { throw new UnsupportedSkillMechanismError(
        `Unsupported Gekisou ${mechanism} ${value}`, { sourceCardId: skill.sourceCardId,
          skillId: skill.id, level: skill.level, effectId: definition._id, missionType: skill.missionType, mechanism, value }); };
      const operator = gekisouEffectOperators[definition._skillEffectType];
      if (!operator) unsupported('effect', definition._skillEffectType);
      for (const field of ['_effectValue', '_maxEffectValue', '_effectLimitCount', '_effectExecuteLimitCount']) {
        if (!Number.isInteger(definition[field]) || definition[field] < 0) throw new Error(`Invalid effect parameter ${definition._id}: ${field}`);
      }
      if (!Number.isFinite(definition._activationTimeSecond) || definition._activationTimeSecond < 0) throw new Error(`Invalid effect duration ${definition._id}`);
      if (definition._effectLimitCount && !operator.limited) unsupported('effect consumption limit', definition._skillEffectType);
      if (![1, 2].includes(definition._skillTriggerType)) unsupported('trigger type', definition._skillTriggerType);
      if (effect.phase !== 2) unsupported('phase', effect.phase);
      const programs = Object.fromEntries(Object.entries(effect.conditions).map(([key, sets]) =>
        [key, compileSkillConditions(sets, rules.tables, unsupported, key === '_effectExecuteLimitResetConditionGroup',
          key === '_skillConditionGroup' ? { draft, power } : null)]));
      const sustainedCombo = programs._skillTriggerConditionGroup.comboThreshold &&
        definition._skillTriggerType === 2 && !definition._activationTimeSecond &&
        !definition._effectExecuteLimitCount && !definition._effectLimitCount &&
        programs._skillConditionGroup.empty && programs._skillReleaseConditionGroup.empty &&
        programs._effectExecuteLimitResetConditionGroup.empty;
      // Entry/range triggers with static eligibility only need boundary
      // and expiry checks. Cumulative updates still run on every input.
      const staticRange = (skill.missionType === 3
        ? [13000, 13002, 4004, 2000, 2001].includes(definition._skillEffectType)
        : !definition._activationTimeSecond && [11001, 12000, 12004, 12006, 2001, 3004].includes(definition._skillEffectType)) &&
        effect.conditions._skillTriggerConditionGroup.every(set => set.conditions.every(c =>
          c._isPositive && [7010, 7020].includes(c._conditionType))) &&
        effect.conditions._skillConditionGroup.every(set => set.conditions.every(c =>
          c._conditionType === 5000 || skill.missionType === 3 && [3001, 4013].includes(c._conditionType))) &&
        [effect.conditions._skillReleaseConditionGroup, effect.conditions._effectExecuteLimitResetConditionGroup]
          .every(sets => sets.every(set => set.conditions.length && set.conditions.every(c => c._isPositive && c._conditionType === 7013)));
      const cumulativeProgram = compileGekisouCumulative(effect.cumulative, definition, rules.tables, unsupported);
      if (operator.needsCumulative && !cumulativeProgram) throw new Error(`Missing cumulative condition for effect ${definition._id}`);
      if (cumulativeProgram && !operator.needsCumulative) unsupported('cumulative effect combination', definition._skillEffectType);
      const targets = definition._skillTargetIDs.map(id => {
        const target = rules.tables.SkillTarget.find(t => t._id === id);
        if (!target) throw new Error(`Missing skill target ${id}`);
        if (target._skillTargetType !== 4 || ![1,2,3,4,5,6].includes(target._judgement)) unsupported('judgement target', id);
        return target._judgement;
      });
      if (targets.length && !operator.targeted) unsupported('effect target', definition._skillEffectType);
      if (operator.windowExpansion && targets.some(t => t !== 6)) unsupported('window target', targets.join(','));
      const predicates = Object.values(effect.conditions).flatMap(sets => sets.flatMap(s => s.conditions));
      const chanceConditions = predicates.filter(c => c._conditionType === 4011);
      const wake = skill.missionType === 2 ? luckWakeCondition(effect) : null;
      // Entry and draw triggers can consult LIFE only at the event. Band and
      // section flags stay fixed between draws, and RUSH changes on a draw.
      const luckEventOnly = skill.missionType === 2 && (wake?._conditionType === 7010 || wake?._conditionType === 7000 ||
        predicates.every(c => [5000, 7013, 7020, 7021].includes(c._conditionType)));
      const hasIntervals = Object.values(programs).some(p => p.intervals.length);
      const drawDriven = skill.missionType === 2 && !definition._activationTimeSecond && !hasIntervals &&
        canAdvanceOnDraw(effect, wake, staticRange);
      return { ...effect, wake, luckEventOnly, staticRange, drawDriven, hasIntervals, key: `${skill.kind}:${skill.slotIndex}:${definition._id}`, missionType: skill.missionType,
        kind: skill.kind, slotIndex: skill.slotIndex, sourceCardId: skill.sourceCardId, band, operator, targets, programs, cumulativeProgram, sustainedCombo,
        eventDriven: ([11001, 11002, 11003, 11005, 2000, 3004].includes(definition._skillEffectType) ||
          skill.missionType === 1 && [12000, 12004, 12006, 2001].includes(definition._skillEffectType) ||
          skill.missionType === 3 && [13000, 13002, 13005, 4004, 2001].includes(definition._skillEffectType)) &&
          !programs._skillTriggerConditionGroup.idleEventful &&
          !programs._skillReleaseConditionGroup.idleRandom && !programs._effectExecuteLimitResetConditionGroup.idleRandom,
        active: [programs._skillConditionGroup, programs._skillTriggerConditionGroup].every(p => p.possible({ band, life: maximumLife, dynamic })),
        random: chanceConditions.some(c => c._conditionValues[0] > 0 && c._conditionValues[0] < 100),
        probability: chanceConditions.length === 1 ? (chanceConditions[0]._isPositive ? chanceConditions[0]._conditionValues[0] : 100 - chanceConditions[0]._conditionValues[0]) : chanceConditions.length ? null : 100 };
    });
  });
}

// On the fixed ranking path, no interval counters, mid-section
// expirations or conditional gauge windows can depend on the next note.
function canAdvanceOnDraw({ definition, conditions }, wake, staticRange) {
  switch (definition._skillEffectType) {
    case 11001: {
      const triggers = conditions._skillTriggerConditionGroup;
      return staticRange && triggers.length > 0 && triggers.every(set => set.conditions.length);
    }
    case 3004: return staticRange;
    case 11005: return wake?._conditionType === 7010;
    case 11002: case 11003: return wake?._conditionType === 7000;
    case 2000: return wake?._conditionType === 7021;
    default: return false;
  }
}

// For fixed LUCK inputs, entry, a specific draw and a RUSH transition
// each wake only the effects that can observe them. Expiry and close always
// use the normal controller. Compound/interval predicates stay on that path.
function luckWakeCondition({ conditions, definition }) {
  const triggers = conditions._skillTriggerConditionGroup;
  const closeOnly = sets => sets.every(set => set.conditions.some(c => c._isPositive && c._conditionType === 7013));
  if (!closeOnly(conditions._skillReleaseConditionGroup) || !closeOnly(conditions._effectExecuteLimitResetConditionGroup) ||
      triggers.length !== 1 || triggers[0].conditions.length !== 1) return null;
  const [c] = triggers[0].conditions;
  if (!c._isPositive) return null;
  if (c._conditionType === 7010 || c._conditionType === 7000) return c;
  if (c._conditionType === 7021 && !definition._activationTimeSecond &&
      conditions._skillConditionGroup.every(set => set.conditions.every(row => [5000, 2001].includes(row._conditionType)))) return c;
  return null;
}

export function createGekisouEffectState(effect, budget = { uses: 0 }) {
  return new GekisouEffectState(effect, budget);
}

// Keep the shared execution budget behind prototype accessors. Per-instance
// accessor literals force dictionary properties in V8's hottest frame loop.
class GekisouEffectState {
  constructor(effect, budget) {
    Object.assign(this, effect);
    this.budget = budget;
    this.pending = 0; this.executing = false; this.triggered = false; this.windows = [];
    this.scoreFactor = 0; this.startMs = null; this.endMs = Infinity; this.cumulativeRaw = 0;
    this.exhaustedFrame = -1; this.counters = {}; this.wasMatched = false;
  }
  get uses() { return this.budget.uses; }
  set uses(value) { this.budget.uses = value; }
}

function endEffect(e, ctx, timeMs) {
  e.operator.stop?.(e, ctx, timeMs);
  ctx.factor(e, 0, timeMs);
  e.executing = false; e.endMs = timeMs;
  e.windows.at(-1).endMs = timeMs;
  ctx.dirty(e); ctx.trace(e, 'end', undefined, timeMs);
}

function consumeEvent(program, e, ctx) {
  if (program.empty) return false;
  for (let i = -1; i < ctx.section.previousLots.length; i++) {
    const event = i < 0 ? ctx : { ...ctx, lot: ctx.section.previousLots[i] };
    const branch = program.match(event, ctx.random);
    if (branch) { program.consume(branch, e.counters); return branch; }
  }
  return false;
}

// Capture current LIFE and the previous Gekisou.Update counter once before
// applying any handle. A high/low pair must observe the same snapshot.
export function advanceGekisouEffects(effects, ctx, maximumLife) {
  ctx.life = ctx.lifeReplay?.at(ctx.timeMs) ?? maximumLife;
  for (const e of effects) {
    if (e.sustainedCombo) e.triggerSnapshot = e.programs._skillTriggerConditionGroup.match(ctx);
  }
  for (let i = 0; i < effects.length; i++) {
    const e = effects[i];
    if ((ctx.fixedCombo || ctx.fixedJust || ctx.skipIdleEffects) && !ctx.entering && ctx.frame < ctx.section.endFrame) {
      if (e.staticRange && (!e.executing || ctx.frame < e.endFrame)) {
        if (e.executing) e.operator.update?.(e, ctx);
        continue;
      }
      if (ctx.fixedCombo && e.sustainedCombo && e.operator.countChannel && Boolean(e.triggerSnapshot) === e.executing) continue;
    }
    if (ctx.skipIdleEffects && e.wake && !ctx.entering && !ctx.closing && !(e.executing && ctx.frame >= e.endFrame)) {
      if (e.wake._conditionType === 7010) continue;
      if (e.wake._conditionType === 7000 && !ctx.section.previousLots.some(lot => lot.result === e.wake._conditionValues[0])) continue;
      if (e.wake._conditionType === 7021 && !ctx.rushChanged) continue;
    }
    if (e !== effects[0] && !e.sustainedCombo) ctx.life = ctx.lifeReplay?.at(ctx.timeMs) ?? maximumLife;
    // An entry shield can be backdated ahead of damage on this frame.
    // Each later grant must reroll with the LIFE it actually observed.
    if (ctx.entering && ctx.section.entryLife) ctx.life = ctx.section.entryLife[i] ??= ctx.life;
    advanceGekisouEffect(e, ctx, e.triggerSnapshot);
  }
}

/** The sole activation/lifetime controller. Context holds current inputs and
 * previous Gekisou.Update counters/lots; operators only change game state. */
export function advanceGekisouEffect(e, ctx, snapshot) {
  const r = e.definition, p = e.programs, trigger = p._skillTriggerConditionGroup;
  ctx.band = e.band; ctx.counters = e.counters;
  const expiring = e.executing && (ctx.closing || ctx.frame >= e.endFrame || e.operator.exhausted?.(e));
  const waiting = (!e.executing || expiring) && (e.operator.ready?.(e, ctx) ?? true);
  if (e.hasIntervals && ctx.notes.length && !ctx.closing && ctx.frame < ctx.section.settleFrame) {
    const intervals = [...(waiting ? trigger.intervals : []), ...p._skillConditionGroup.intervals,
      ...(e.executing && !expiring ? p._skillReleaseConditionGroup.intervals : []), ...p._effectExecuteLimitResetConditionGroup.intervals];
    for (const c of new Map(intervals.map(c => [c.id, c])).values()) {
      e.counters[c.id] = (e.counters[c.id] ?? 0) + ctx.notes.filter(n => c.targets.includes(n.judgement)).length;
    }
  }
  // A range completion override wins even if the duration expires on this frame.
  const release = e.executing && (!expiring || ctx.frame === ctx.section.endFrame) &&
    consumeEvent(p._skillReleaseConditionGroup, e, ctx);
  if (release) endEffect(e, ctx, p._skillReleaseConditionGroup.timestamp(release, ctx));
  else if (expiring) endEffect(e, ctx, ctx.frame >= e.endFrame && !ctx.closing ? e.endMs : ctx.timeMs);
  if (consumeEvent(p._effectExecuteLimitResetConditionGroup, e, ctx)) {
    e.uses = 0;
  }
  if (ctx.closing || release) return;
  const eligible = p._skillConditionGroup.match(ctx);
  const matched = snapshot !== undefined ? snapshot : trigger.empty ? (ctx.entering ? [] : null) : trigger.match(ctx);
  if (e.executing && e.sustainedCombo && !matched) endEffect(e, ctx, ctx.timeMs);
  else if (e.executing && r._skillTriggerType === 2 && trigger.sustained(e.activationBranch) &&
    (!trigger.stillMatches(e.activationBranch, ctx) || !eligible)) endEffect(e, ctx, ctx.timeMs);
  const lotCount = trigger.lottery || p._skillConditionGroup.lottery ? ctx.section.previousLots.length : 0;
  for (let i = -1; i < lotCount; i++) {
    // Deterministic predicates have no side effects. An executing effect
    // cannot activate, so do not construct or match another activation event.
    if (e.executing || (r._effectExecuteLimitCount > 0 && e.uses >= r._effectExecuteLimitCount)) break;
    const event = i < 0 ? ctx : { ...ctx, lot: ctx.section.previousLots[i] };
    const branch = trigger.empty ? (event.entering && !event.lot ? [] : null) : i < 0 ? matched : trigger.match(event);
    if (!branch || !(e.operator.ready?.(e, event) ?? true) ||
      (!trigger.eventful(branch) && e.wasMatched) || !p._skillConditionGroup.match(event)) continue;
    const successful = e.sustainedCombo ? branch : trigger.match(event, ctx.random);
    const activationCondition = successful && p._skillConditionGroup.match(event, ctx.random);
    if (!activationCondition) continue;
    // Preserve the established section-entry random stream even for a 100%
    // activation. Other events only draw for an actual probability predicate.
    if (event.entering && trigger.entry && !trigger.random && !p._skillConditionGroup.random) ctx.random();
    trigger.consume(successful, e.counters);
    p._skillConditionGroup.consume(activationCondition, e.counters);
    e.activationBranch = successful;
    const timeMs = trigger.timestamp(successful, event);
    e.remaining = r._effectLimitCount > 0 ? r._effectLimitCount : null;
    e.uses++; e.triggered = e.executing = true; e.startMs = timeMs; e.cumulativeRaw = 0;
    e.durationRawMs = nativeSkillDuration(r._activationTimeSecond);
    e.executeFrame = ctx.frame; e.endMs = e.endFrame = Infinity;
    if (e.durationRawMs > 0) {
      const nextMs = ctx.clock.at(ctx.frame + 1).timeMs;
      e.endFrame = Math.fround(nextMs - timeMs) >= e.durationRawMs ? ctx.frame + 1
        : Math.max(ctx.frame + 2, ctx.clock.indexAt(timeMs + Math.floor(e.durationRawMs) + 1));
      e.endMs = e.endFrame === ctx.frame + 1 ? nextMs : timeMs + Math.ceil(e.durationRawMs);
    }
    e.windows.push({ startMs: timeMs, endMs: e.endMs });
    ctx.dirty(e); e.operator.start?.(e, event, timeMs); ctx.trace(e, 'start', undefined, timeMs);
    if (e.operator.instant) e.executing = false;
  }
  e.wasMatched = Boolean(matched && eligible);
  if (e.executing) e.operator.update?.(e, ctx);
}
