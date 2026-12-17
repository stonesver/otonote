import { scoreFrame } from './formal-score-replay.mjs';

/** LiveLifeController.ApplyCommand 0x55c7b04. Values use native int32 math.
 * Commands: note damage, skill damage, recovery, guard +/- and reduction +/-. */
export function applyLifeCommand(state, command, maximumLife) {
  let { life, guard, reduction } = state;
  const { kind, value = 0, safety = false, overHeal = false } = command;
  const damage = reduction <= 0 ? value : reduction >= 10000 ? 0
    : Math.max(0, Math.trunc(Math.imul(10000 - reduction, value) / 10000));
  if (kind === 0 && guard <= 0) life = Math.max(0, (life - damage) | 0);
  else if (kind === 1 && guard <= 0 && (life > 0 || !safety)) life = Math.max(safety ? 1 : 0, (life - damage) | 0);
  else if (kind === 2 && life > 0) life = Math.min((life + value) | 0, maximumLife * (overHeal ? 2 : 1));
  else if (kind === 3) guard = (guard + 1) | 0;
  else if (kind === 4) guard = Math.max(0, guard - 1);
  else if (kind === 5) reduction = (reduction + value) | 0;
  else if (kind === 6) reduction = Math.max(0, (reduction - value) | 0);
  return { life, guard, reduction };
}

/** GetLifeAtMs 0x55c77e4 and AddCommand 0x55c73a8.
 * Preserve the native cached prefix, including its cursor-only invalidation
 * when a late command is inserted. Rebuilding a clean historical fold would
 * differ from the client for explicitly delayed inputs. */
export function createLifeReplay(maximumLife, musicLengthMs) {
  const lastBucket = scoreFrame(musicLengthMs) + 49;
  const bucketOf = time => Math.min(lastBucket, scoreFrame(time));
  const buckets = new Map(), occupied = [];
  const lowerBucket = value => {
    let lo = 0, hi = occupied.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (occupied[mid] < value) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const initial = { life: maximumLife, guard: 0, reduction: 0 };
  let cacheBucket = -1, cache = initial;
  let lastQueryMs, lastQueryLife;
  function add(command) {
    lastQueryMs = undefined;
    const bucket = bucketOf(command.timeMs);
    if (!buckets.has(bucket)) {
      buckets.set(bucket, []);
      occupied.splice(lowerBucket(bucket), 0, bucket);
    }
    const commands = buckets.get(bucket);
    let index = commands.length;
    while (index && commands[index - 1].timeMs > command.timeMs) index--;
    commands.splice(index, 0, { ...command });
    if (cacheBucket >= bucket) cacheBucket = bucket - 1;
  }
  function at(timeMs) {
    // Several effects query the same frame. Without a new command, neither
    // the answer nor the native cached prefix changes on an identical query.
    if (timeMs === lastQueryMs) return lastQueryLife;
    const target = bucketOf(timeMs), reuse = cacheBucket >= 0 && cacheBucket < target;
    // applyLifeCommand returns a new state; neither commands nor callers can
    // mutate this prefix. Repeated frame queries need no defensive copies.
    let state = reuse ? cache : initial;
    const first = reuse ? cacheBucket + 1 : 0;
    // Empty buckets are identity transitions. Skip them without changing the
    // native cached prefix or its cursor-only invalidation after late input.
    for (let i = lowerBucket(first); i < occupied.length && occupied[i] < target; i++) {
      for (const command of buckets.get(occupied[i])) state = applyLifeCommand(state, command, maximumLife);
    }
    if (cacheBucket < target || cacheBucket < 0) { cacheBucket = target - 1; cache = state; }
    for (const command of buckets.get(target) ?? []) {
      if (command.timeMs > timeMs) break;
      state = applyLifeCommand(state, command, maximumLife);
    }
    lastQueryMs = timeMs; lastQueryLife = state.life;
    return state.life;
  }
  return { add, at };
}

/** ComboCounter.RecomputeStateFrom 0x6a57284 / GetTimingCombo 0x6a57398.
 * Entries retain arrival order within a timestamp; scoring queries are strict
 * '< chart time', so simultaneous notes share the pre-group combo. */
export function createComboReplay(bonusRows) {
  const entries = [];
  const steps = bonusRows.filter(row => row._comboBonusType === 0).sort((a, b) => a._requiredComboCount - b._requiredComboCount);
  let sum = 0;
  const bonuses = steps.map(row => ({ count: row._requiredComboCount,
    factor: Math.fround(1 + Math.min(1, sum = Math.fround(sum + Math.fround(row._bonusFactor)))) }));
  function add(timeMs, judgement) {
    let index = entries.length;
    while (index && entries[index - 1].timeMs > timeMs) index--;
    entries.splice(index, 0, { timeMs, judgement });
    let combo = index ? entries[index - 1].combo : 0;
    let maxCombo = index ? entries[index - 1].maxCombo : 0;
    let allPerfect = index ? entries[index - 1].allPerfect : true;
    let fullCombo = index ? entries[index - 1].fullCombo : true;
    for (; index < entries.length; index++) {
      const entry = entries[index];
      combo = entry.judgement <= 2 ? 0 : combo + 1;
      maxCombo = Math.max(maxCombo, combo);
      allPerfect &&= entry.judgement >= 5;
      fullCombo &&= entry.judgement >= 3;
      Object.assign(entry, { combo, maxCombo, allPerfect, fullCombo });
    }
  }
  function at(timeMs) {
    let lo = 0, hi = entries.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (entries[mid].timeMs < timeMs) lo = mid + 1; else hi = mid; }
    const combo = lo ? entries[lo - 1].combo : 0;
    return { combo, comboFactor: bonuses.findLast(step => step.count <= combo)?.factor ?? 1 };
  }
  return { add, at, get state() { return entries.at(-1) ?? { combo: 0, maxCombo: 0, allPerfect: true, fullCombo: true }; } };
}

/** Shared ordinary-skill lifecycle for both live modes. Call convert before
 * note damage, then advance after this frame's inputs. Recovery is phase 1;
 * life-conditioned score skills are phase 2; converters expire after input. */
export function createOrdinarySkillLifecycle({ skills, skillTimes, skillOrder, clock, life, skillEndFrame, onFactor = () => {}, withoutSkills = false }) {
  const triggers = new Map(), endings = new Map(), converters = [], skillTrace = [], commands = [], scores = [];
  const guards = [], guardEnds = new Set();
  if (!withoutSkills) skills.forEach((skill, slot) => {
    for (const effect of skill.supportEffects) if (effect.guardThreshold && effect.condition.active) guards.push({ slot, effect });
  });
  let recoveryAmount = 0, lastFrame = 0;
  const enqueue = (map, frame, value) => { if (!map.has(frame)) map.set(frame, []); map.get(frame).push(value); lastFrame = Math.max(lastFrame, frame); };
  for (let i = 0; i < 5; i++) enqueue(triggers, clock.indexAt(skillTimes[i]), { slot: skillOrder[i], startMs: skillTimes[i] });
  const matches = condition => condition.kind === 'life_at_least'
    ? (life.at(currentTime) >= condition.threshold) === Boolean(condition.positive) : condition.active;
  const fields = { 3: 'good', 4: 'great', 5: 'perfect', 6: 'just' };
  let currentTime = 0;
  const addFactor = (command, frame) => { const full = { ...command, arrivalFrame: frame }; commands.push(full); onFactor(full); };
  function endAt(effect, startMs, entry, startFrame) {
    if (!(effect.durationRawMs > 0) || !Number.isFinite(effect.durationRawMs)) throw new Error(`不支持的持续技能时长：${effect.id}`);
    const end = skillEndFrame(clock, startMs, effect.durationRawMs, Infinity, startFrame);
    enqueue(endings, end.frame, { ...entry, timeMs: end.timeMs });
    return end.frame;
  }
  return {
    commands, skillTrace, converters,
    get nextGuardEndFrame() { return guardEnds.size ? Math.min(...guardEnds) : Infinity; },
    get lastFrame() { return lastFrame; }, get recoveryAmount() { return recoveryAmount; },
    convert(judgement) {
      for (const converter of converters) {
        if (!converter.active || converter.remaining === 0 || !converter.effect.targets.includes(judgement) || converter.effect.value === judgement) continue;
        if (converter.remaining !== null && --converter.remaining === 0) converter.active = false;
        return { judgement: converter.effect.value, convertedBy: { slotIndex: converter.slot, effectId: converter.effect.id, kind: 'ordinary' } };
      }
      return { judgement, convertedBy: null };
    },
    advance(frame, notes = []) {
      currentTime = clock.at(frame).timeMs;
      // Between note, activation and expiry frames, score/conversion state is
      // unchanged. Cumulative counts and release predicates consume notes;
      // ordinary life conditions are evaluated at activation, not each frame.
      if (!notes.length && frame !== 0 && !triggers.has(frame) && !endings.has(frame)) {
        let expires = false;
        for (const converter of converters) if (converter.active && converter.effect.startup &&
          (frame === 1 ? currentTime >= converter.effect.durationRawMs : currentTime > converter.effect.durationRawMs)) { expires = true; break; }
        if (!expires) return false;
      }
      let changed = false;
      const startup = !withoutSkills && frame === 0 ? skills.flatMap((skill, slot) => skill.supportEffects.filter(e => e.startup).map(effect => ({ slot, effect }))) : [];
      const fired = withoutSkills ? [] : (triggers.get(frame) ?? []).sort((a, b) => a.slot - b.slot);
      for (const { slot, startMs } of fired) for (const effect of skills[slot].supportEffects.filter(e => e.type === 3001)) {
        const active = matches(effect.condition);
        skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, active });
        if (active) { life.add({ timeMs: startMs, kind: 2, value: effect.value, overHeal: true }); recoveryAmount += effect.value; changed = true; }
      }
      // Trigger on final judgements after this frame's damage. Each eligible
      // support can install its own guard once, independently of skill order.
      for (let i = guards.length - 1; i >= 0; i--) {
        const { slot, effect } = guards[i];
        const hit = notes.findLast(note => note.judgement <= effect.guardThreshold);
        if (!hit) continue;
        guards.splice(i, 1);
        life.add({ timeMs: hit.timeMs, kind: 3 });
        guardEnds.add(endAt(effect, hit.timeMs, { kind: 'guard', slot, effectId: effect.id }, frame));
        skillTrace.push({ frame, timeMs: hit.timeMs, slotIndex: slot, effectId: effect.id, type: effect.type, active: true });
        changed = true;
      }
      for (const { slot, startMs } of fired) for (const effect of skills[slot].liveEffects) {
        const currentLife = effect.condition.kind === 'life_at_least' ? life.at(currentTime) : null, active = matches(effect.condition);
        skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, currentLife, active });
        if (!active) continue;
        const rawRate = effect.cumulative ? 0 : effect.rate;
        const rate = Math.fround(Math.floor(Math.fround(Math.fround(rawRate) * 100000)) / 100000);
        if (![2000, 2001].includes(effect.type) && effect.targets.some(target => !fields[target])) throw new Error(`不支持的得分判定目标：${effect.id}`);
        const delta = [2000, 2001].includes(effect.type) ? { general: rate } : Object.fromEntries(effect.targets.map(target => [fields[target], rate]));
        const ownerId = slot * 100 + (effect.sourceKind === 'support' ? 2 : 1);
        const state = { effect, slot, ownerId, delta, count: 0, active: true, startFrame: frame,
          endFrame: skillEndFrame(clock, startMs, effect.durationRawMs).frame };
        scores.push(state);
        addFactor({ timeMs: startMs, ownerId, ...delta }, frame);
        endAt(effect, startMs, { kind: 'score', ownerId, delta, slot, effectId: effect.id, state });
        changed = true;
      }
      // UpdateStay and UpdateExecuteFrame both accumulate. Release is checked
      // only in UpdateExecuting, beginning two frames after activation.
      for (const state of scores) {
        if (!state.active) continue;
        const { effect } = state;
        let released = null;
        if (frame > state.startFrame + 1 && effect.release) {
          for (const note of notes) if (effect.release.includes(note.judgement)) released = note;
        }
        if (released) {
          addFactor({ timeMs: released.timeMs, ownerId: state.ownerId,
            ...Object.fromEntries(Object.entries(state.delta).map(([key,value]) => [key,-value])) }, frame);
          state.active = false; changed = true;
          skillTrace.push({ frame, timeMs: released.timeMs, slotIndex: state.slot, effectId: effect.id, action: 'release' });
        } else if (effect.cumulative && frame < state.endFrame) {
          for (const note of notes) if (effect.cumulative.targets.includes(note.judgement)) state.count++;
          const count = Math.min(effect.cumulative.maximum, Math.floor(Math.fround(Math.fround(state.count) / Math.fround(effect.cumulative.unit))));
          const raw = Math.fround(Math.min(effect.cumulative.maximumBP, Math.imul(count, effect.cumulative.stepBP)) / 10000);
          const rate = Math.fround(Math.floor(Math.fround(raw * 100000)) / 100000);
          const old = state.delta.general;
          if (rate !== old) {
            // Native disposes the old handle before adding its replacement.
            addFactor({ timeMs: currentTime, ownerId: state.ownerId, general: -old }, frame);
            addFactor({ timeMs: currentTime, ownerId: state.ownerId, general: rate }, frame);
            state.delta.general = rate; changed = true;
            skillTrace.push({ frame, timeMs: currentTime, slotIndex: state.slot, effectId: effect.id, action: 'cumulative', count, rate });
          }
        }
      }
      for (const ending of (endings.get(frame) ?? []).sort((a, b) => a.slot - b.slot)) {
        if (ending.kind === 'score' && !ending.state.active) continue;
        if (ending.kind === 'score') { ending.state.active = false; addFactor({ timeMs: ending.timeMs, ownerId: ending.ownerId,
          ...Object.fromEntries(Object.entries(ending.delta).map(([key, value]) => [key, -value])) }, frame); }
        else if (ending.kind === 'guard') {
          guardEnds.delete(frame);
          life.add({ timeMs: ending.timeMs, kind: 4 });
          skillTrace.push({ frame, timeMs: ending.timeMs, slotIndex: ending.slot, effectId: ending.effectId, action: 'release' });
        } else ending.converter.active = false;
        changed = true;
      }
      for (const converter of converters) if (converter.active && converter.effect.startup
        && (frame === 1 ? currentTime >= converter.effect.durationRawMs : currentTime > converter.effect.durationRawMs)) {
        converter.active = false; changed = true;
      }
      const conversions = [...startup, ...fired.flatMap(({slot,startMs}) => skills[slot].supportEffects.filter(e => e.type === 12006 && !e.startup).map(effect => ({slot,startMs,effect})))];
      for (const { slot, startMs = 0, effect } of conversions) {
        const active = matches(effect.condition);
        skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, active });
        if (!active) continue;
        const converter = { slot, effect, active: true, remaining: effect.limitCount > 0 ? effect.limitCount : null };
        converters.push(converter);
        // Startup expiration is checked in-place without seeking beyond an
        // explicit clock or extending replay by a 99999-second lifetime.
        if (!effect.startup) endAt(effect, startMs, { kind: 'conversion', slot, converter });
        changed = true;
      }
      return changed;
    },
  };
}
