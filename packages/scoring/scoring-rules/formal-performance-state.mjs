import { scoreFrame } from './formal-score-replay.mjs';
import { skillEndFrame } from './formal-frame-clock.mjs';

// The note and skill-start schedule is shared across orders. Merge the few
// order-dependent expirations without copying and sorting the entire chart.
// LIFE guards are triggered by the actual play and tracked by the lifecycle.
export function ordinaryExpiryFrames(clock, times, skills, order) {
  const frames = [];
  for (let i = 0; i < times.length; i++) {
    const skill = skills?.[order[i]];
    if (!skill) continue;
    for (const effect of skill.liveEffects) {
      if (effect.durationRawMs > 0) frames.push(skillEndFrame(clock, times[i], effect.durationRawMs).frame);
    }
    for (const effect of skill.supportEffects) {
      if (effect.type !== 12006 || !(effect.durationRawMs > 0)) continue;
      if (effect.startup) frames.push(clock.at(1).timeMs >= effect.durationRawMs ? 1 :
        Math.max(2, clock.indexAt(Math.floor(effect.durationRawMs) + 1)));
      else frames.push(skillEndFrame(clock, times[i], effect.durationRawMs).frame);
    }
  }
  return frames.sort((a,b) => b-a);
}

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
  const occupied = [];
  const lowerBucket = value => {
    let lo = 0, hi = occupied.length;
    if (!hi || occupied[hi - 1].frame < value) return hi;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (occupied[mid].frame < value) lo = mid + 1; else hi = mid; }
    return lo;
  };
  // Backward queries fold from initial LIFE, independent of the native
  // forward cursor. prefix[i] is the clean state before occupied bucket i.
  // applyLifeCommand returns fresh states, so earlier prefixes stay intact.
  const prefix = [{ life: maximumLife, guard: 0, reduction: 0 }];
  let cacheBucket = -1, cursor = 0, cache = prefix[0];
  let lastQueryMs, lastQueryLife;
  function add(command) {
    lastQueryMs = undefined;
    const frame = bucketOf(command.timeMs), i = lowerBucket(frame);
    if (occupied[i]?.frame !== frame) occupied.splice(i, 0, { frame, commands: [] });
    const { commands } = occupied[i];
    let index = commands.length;
    while (index && commands[index - 1].timeMs > command.timeMs) index--;
    commands.splice(index, 0, { ...command });
    if (prefix.length > i + 1) prefix.length = i + 1;
    // A late command rewinds only the native cursor, never its LIFE value.
    if (cacheBucket >= frame) { cacheBucket = frame - 1; cursor = i; }
  }
  function at(timeMs) {
    if (timeMs === lastQueryMs) return lastQueryLife;
    const target = bucketOf(timeMs), reuse = cacheBucket >= 0 && cacheBucket < target;
    let i = reuse ? cursor : Math.min(prefix.length - 1, lowerBucket(target));
    let state = reuse ? cache : prefix[i];
    for (; i < occupied.length && occupied[i].frame < target; i++) {
      for (const command of occupied[i].commands) state = applyLifeCommand(state, command, maximumLife);
      if (!reuse) prefix[i + 1] = state;
    }
    if (cacheBucket < target || cacheBucket < 0) {
      cacheBucket = target - 1;
      cursor = i;
      cache = state;
    }
    if (occupied[i]?.frame === target) for (const command of occupied[i].commands) {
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
    const note = { timeMs, judgement, combo: 0, maxCombo: 0, allPerfect: true, fullCombo: true };
    if (index === entries.length) entries.push(note);
    else entries.splice(index, 0, note);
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
      entry.combo = combo; entry.maxCombo = maxCombo;
      entry.allPerfect = allPerfect; entry.fullCombo = fullCombo;
    }
  }
  function comboAt(timeMs) {
    let lo = 0, hi = entries.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (entries[mid].timeMs < timeMs) lo = mid + 1; else hi = mid; }
    return lo ? entries[lo - 1].combo : 0;
  }
  function factor(combo) {
    for (let i = bonuses.length - 1; i >= 0; i--) if (bonuses[i].count <= combo) return bonuses[i].factor;
    return 1;
  }
  function at(timeMs) {
    const combo = comboAt(timeMs);
    return { combo, comboFactor: factor(combo) };
  }
  return { add, at, factorAt: timeMs => factor(comboAt(timeMs)), get state() { return entries.at(-1) ?? { combo: 0, maxCombo: 0, allPerfect: true, fullCombo: true }; } };
}

// A late input only changes strict combo queries at later chart times.
// Keep the earlier factor for scores replayed before this input arrives.
export function prepareOrdinaryCombo(events, comboRows, combo = createComboReplay(comboRows)) {
  const ordered = [];
  for (const note of events) {
    combo.add(note.timeMs, note.judgement);
    note.comboFactor = combo.factorAt(note.timeMs);
    let i = ordered.length;
    while (i && ordered[i - 1].timeMs > note.timeMs) {
      const earlier = ordered[--i], factor = combo.factorAt(earlier.timeMs);
      if (factor !== (earlier.comboChanges?.at(-1).factor ?? earlier.comboFactor))
        (earlier.comboChanges ??= []).push({ frame: note.inputFrame, factor });
    }
    if (i === ordered.length) ordered.push(note);
    else ordered.splice(i, 0, note);
  }
  return !events.some(n => n.comboChanges);
}

/** Shared ordinary-skill lifecycle for both live modes. Call convert before
 * note damage, then advance after this frame's inputs. Recovery is phase 1;
 * life-conditioned score skills are phase 2; converters expire after input. */
export function createOrdinarySkillLifecycle({ skills, skillTimes, skillOrder, clock, life, skillEndFrame, onFactor = () => {}, withoutSkills = false, trace = true }) {
  const timeAt = clock.timeAt ?? (frame => clock.at(frame).timeMs);
  const triggers = new Map(), endings = new Map(), converters = [], skillTrace = [], commands = [], listeners = new Set();
  const guards = [], guardEnds = new Set(), empty = [];
  const bySlot = (a, b) => a.slot - b.slot;
  if (!withoutSkills) skills.forEach((skill, slot) => {
    for (const effect of skill.supportEffects) if (effect.guardAtMost && effect.active) guards.push({ slot, effect });
  });
  let recoveryAmount = 0, lastFrame = 0;
  const enqueue = (map, frame, value) => { if (!map.has(frame)) map.set(frame, []); map.get(frame).push(value); lastFrame = Math.max(lastFrame, frame); };
  for (let i = 0; i < 5; i++) enqueue(triggers, clock.indexAt(skillTimes[i]), { slot: skillOrder[i], startMs: skillTimes[i] });
  const matches = condition => condition.kind === 'life_at_least'
    ? (life.at(currentTime) >= condition.threshold) === Boolean(condition.positive) : condition.active;
  const fields = { 3: 'good', 4: 'great', 5: 'perfect', 6: 'just' };
  let currentTime = 0;
  function addFactor(command, frame) {
    command.arrivalFrame = frame;
    commands.push(command);
    onFactor(command);
  }
  function stopScore(state, timeMs, frame) {
    state.active = false;
    listeners.delete(state);
    const command = { timeMs, ownerId: state.ownerId };
    for (const key of Object.keys(state.delta)) command[key] = -state.delta[key];
    addFactor(command, frame);
  }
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
    advance(frame, notes = empty) {
      currentTime = timeAt(frame);
      // Between note, activation and expiry frames, score/conversion state is
      // unchanged. Cumulative counts and release predicates consume notes;
      // ordinary life conditions are evaluated at activation, not each frame.
      if ((!notes.length || !listeners.size && !guards.length) && frame !== 0 && !triggers.has(frame) && !endings.has(frame)) {
        let expires = false;
        for (const converter of converters) if (converter.active && converter.effect.startup &&
          (frame === 1 ? currentTime >= converter.effect.durationRawMs : currentTime > converter.effect.durationRawMs)) { expires = true; break; }
        if (!expires) return false;
      }
      let changed = false;
      const startup = !withoutSkills && frame === 0 ? skills.flatMap((skill, slot) => skill.supportEffects.filter(e => e.startup).map(effect => ({ slot, effect }))) : empty;
      const fired = withoutSkills ? empty : triggers.get(frame) ?? empty;
      if (fired.length > 1) fired.sort(bySlot);
      for (const { slot, startMs } of fired) for (const effect of skills[slot].supportEffects) {
        if (effect.type !== 3001) continue;
        const active = matches(effect.condition);
        if (trace) skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, active });
        if (active) { life.add({ timeMs: startMs, kind: 2, value: effect.value, overHeal: true }); recoveryAmount += effect.value; changed = true; }
      }
      // Trigger on final judgements after this frame's damage. Each eligible
      // support can install its own guard once, independently of skill order.
      for (let i = guards.length - 1; i >= 0; i--) {
        const { slot, effect } = guards[i];
        const hit = notes.findLast(note => note.judgement <= effect.guardAtMost);
        if (!hit) continue;
        guards.splice(i, 1);
        life.add({ timeMs: hit.timeMs, kind: 3 });
        guardEnds.add(endAt(effect, hit.timeMs, { kind: 'guard', slot, effectId: effect.id }, frame));
        if (trace) skillTrace.push({ frame, timeMs: hit.timeMs, slotIndex: slot, effectId: effect.id, type: effect.type, active: true });
        changed = true;
      }
      for (const { slot, startMs } of fired) for (const effect of skills[slot].liveEffects) {
        const currentLife = trace && effect.condition.kind === 'life_at_least' ? life.at(currentTime) : null, active = matches(effect.condition);
        if (trace) skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, currentLife, active });
        if (!active) continue;
        const rawRate = effect.cumulative ? 0 : effect.rate;
        const rate = Math.fround(Math.floor(Math.fround(Math.fround(rawRate) * 100000)) / 100000);
        if (![2000, 2001].includes(effect.type) && effect.targets.some(target => !fields[target])) throw new Error(`不支持的得分判定目标：${effect.id}`);
        const delta = {};
        if (effect.type === 2000 || effect.type === 2001) delta.general = rate;
        else for (const target of effect.targets) delta[fields[target]] = rate;
        const ownerId = slot * 100 + (effect.sourceKind === 'support' ? 2 : 1);
        const state = { effect, slot, ownerId, delta, count: 0, active: true, startFrame: frame,
          endFrame: 0 };
        if (effect.cumulative || effect.release) listeners.add(state);
        addFactor({ timeMs: startMs, ownerId, ...delta }, frame);
        state.endFrame = endAt(effect, startMs, { kind: 'score', slot, state });
        changed = true;
      }
      // UpdateStay and UpdateExecuteFrame both accumulate. Release is checked
      // only in UpdateExecuting, beginning two frames after activation.
      for (const state of listeners) {
        const { effect } = state;
        let released = null;
        if (frame > state.startFrame + 1 && effect.release) {
          for (const note of notes) if (effect.release.includes(note.judgement)) released = note;
        }
        if (released) {
          stopScore(state, released.timeMs, frame);
          changed = true;
          if (trace) skillTrace.push({ frame, timeMs: released.timeMs, slotIndex: state.slot, effectId: effect.id, action: 'release' });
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
            if (trace) skillTrace.push({ frame, timeMs: currentTime, slotIndex: state.slot, effectId: effect.id, action: 'cumulative', count, rate });
          }
        }
      }
      const endingNow = endings.get(frame) ?? empty;
      if (endingNow.length > 1) endingNow.sort(bySlot);
      for (const ending of endingNow) {
        if (ending.kind === 'score' && !ending.state.active) continue;
        if (ending.kind === 'score') stopScore(ending.state, ending.timeMs, frame);
        else if (ending.kind === 'guard') {
          guardEnds.delete(frame);
          life.add({ timeMs: ending.timeMs, kind: 4 });
          if (trace) skillTrace.push({ frame, timeMs: ending.timeMs, slotIndex: ending.slot, effectId: ending.effectId, action: 'release' });
        } else ending.converter.active = false;
        changed = true;
      }
      for (const converter of converters) if (converter.active && converter.effect.startup
        && (frame === 1 ? currentTime >= converter.effect.durationRawMs : currentTime > converter.effect.durationRawMs)) {
        converter.active = false; changed = true;
      }
      const conversions = fired.length ? [...startup, ...fired.flatMap(({slot,startMs}) => skills[slot].supportEffects
        .filter(e => e.type === 12006 && !e.startup).map(effect => ({slot,startMs,effect})))] : startup;
      for (const { slot, startMs = 0, effect } of conversions) {
        const active = matches(effect.condition);
        if (trace) skillTrace.push({ frame, timeMs: startMs, slotIndex: slot, effectId: effect.id, type: effect.type, active });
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
