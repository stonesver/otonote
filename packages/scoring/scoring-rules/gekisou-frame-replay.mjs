import { createFrameClock, gekisouReleaseFrames, skillEndFrame } from './formal-frame-clock.mjs';
import { createGekisouLuckMachine, createScoringRandom, prepareLuckDraws } from './gekisou-luck.mjs';
import { formalJudgementType } from './formal-judgement.mjs';
import { createGekisouEffectState, advanceGekisouEffects } from './gekisou-skill-runtime.mjs';
import { createTimingJudgementResolver } from './performance-scenarios.mjs';
import { gekisouPreviousScoreFrameEnd } from './gekisou-timing.mjs';
import { createLifeReplay, createComboReplay, createOrdinarySkillLifecycle } from './formal-performance-state.mjs';

const f32 = Math.fround;
const sum32 = xs => xs.reduce((s, n) => f32(s + n), 0);

/** Immutable song/player event boundaries, shared across teams and lottery
 * seeds. Ordinary skill expiry still depends on the sampled skill order. */
export function prepareGekisouEventFrames(rules, timeline, ranges, scenario, performanceInput = null) {
  const clock = createFrameClock({ frameRate: scenario.frameRate, frames: scenario.frames });
  const wake = new Set([0, 1]);
  for (const event of performanceInput?.judgements ?? timeline.events) {
    const frame = event.inputFrame ?? clock.indexAt(event.timeMs + scenario.timingOffsetMs);
    wake.add(frame); wake.add(frame + 1);
    // Early input may insert a life command with a future authored time.
    wake.add(clock.indexAt(event.timeMs));
    // Querying LIFE at an early note's authored time advances its cached
    // prefix. A COMBO tier can change when the clock first reuses that
    // prefix, at the start of the note's 40 ms bucket, before the note.
    const bucketStart = clock.indexAt(gekisouPreviousScoreFrameEnd(event.timeMs) + 1);
    if (frame < bucketStart) wake.add(bucketStart);
  }
  const delay = Math.max(...rules.tables.LiveJudgementTiming.map(r => r._afterMs));
  for (const range of ranges) {
    const end = gekisouReleaseFrames(clock, range.endMs, delay);
    for (const frame of [clock.indexAt(range.startMs), end.endFrame, end.settleFrame, end.releaseFrame, end.releaseFrame + 1]) wake.add(frame);
  }
  for (const time of timeline.skillTimes ?? []) wake.add(clock.indexAt(time));
  return [...wake].sort((a, b) => a - b);
}

/** Fixed arrivals for ranking. All allowed conversions preserve ordinary
 * combo and the truth of every LIFE-dependent condition. */
export function prepareGekisouFixedInput(prepared, grades, comboRows) {
  const { clock, sections, lastFrame } = prepared;
  const events = prepared.events.map((event, judgementSequence) => ({ ...event,
    judgement: grades[judgementSequence], originalJudgement: grades[judgementSequence], windowJudgement: grades[judgementSequence],
    inputTimeMs: clock.at(event.inputFrame).timeMs, judgementSequence }));
  const frames = new Map(), combo = createComboReplay(comboRows), ordered = [];
  for (const note of events) {
    if (!frames.has(note.inputFrame)) frames.set(note.inputFrame, []);
    frames.get(note.inputFrame).push(note);
    // A late input changes strict combo queries only for later chart times.
    // Keep both answers when a score bucket can be replayed across that input.
    combo.add(note.timeMs, note.judgement);
    note.comboFactor = combo.at(note.timeMs).comboFactor;
    let i = ordered.length;
    while (i && ordered[i - 1].timeMs > note.timeMs) {
      const earlier = ordered[--i], factor = combo.at(earlier.timeMs).comboFactor;
      if (factor !== (earlier.comboChanges?.at(-1).factor ?? earlier.comboFactor))
        (earlier.comboChanges ??= []).push({ frame: note.inputFrame, factor });
    }
    ordered.splice(i, 0, note);
  }
  // Ordinary commands are replayed separately. Only section arrivals
  // and boundaries can wake the lottery from idle.
  const schedule = sections.every(s => s.missionType === 2) ? [
    ...events.filter(n => n.sectionIndex).map(n => n.inputFrame),
    ...sections.flatMap(s => [clock.indexAt(s.startMs), s.endFrame, s.releaseFrame, s.releaseFrame + 1]), lastFrame
  ].sort((a, b) => a - b) : null;
  return { events, frames, schedule, scoreNotes: { frames: [...frames], musicLengthMs: Math.max(0, ...events.map(e => e.timeMs)) } };
}

/** Native RecalculateBonusDependentCounts judgement block, build 25,
 * 0x55d6d20..0x55d6e8c. Protection affects task combo only. */
export function applyGekisouComboJudgement(state, judgement, gain, guards = []) {
  let protectedCombo = false;
  const remaining = guards.map(guard => {
    if (judgement > 2 || guard.remaining === 0 || !guard.targets.includes(judgement)) return guard.remaining;
    protectedCombo = true;
    return guard.remaining === null ? null : guard.remaining - 1;
  });
  const combo = judgement >= 3 ? state.combo + Math.floor(gain) : protectedCombo ? state.combo : 0;
  return { combo, maxCombo: Math.max(state.maxCombo, combo), protectedCombo, remaining };
}

export function prepareGekisouReplay(rules, timeline, ranges, scenario, performanceInput = null) {
  const clock = createFrameClock({ frameRate: scenario.frameRate, frames: scenario.frames });
  const maximumLife = Number(rules.tables.LiveSettings.find(row => row._key === 'life_base')._value);
  const musicLengthMs = Math.max(...timeline.events.map(e => e.timeMs), ...(timeline.skillTimes ?? []));
  const events = (performanceInput?.judgements ?? timeline.events).map(event => ({ ...event,
    inputFrame: event.inputFrame ?? clock.indexAt(event.timeMs + scenario.timingOffsetMs),
    sectionIndex: ranges.findIndex(r => event.timeMs >= r.startMs && event.timeMs <= r.endMs) + 1,
    judgement: 5 })).sort((a,b) => a.inputFrame - b.inputFrame || (a.inputSequence ?? a.scoreIndex) - (b.inputSequence ?? b.scoreIndex));
  const slowJudgeDelay = Math.max(...rules.tables.LiveJudgementTiming.map(r => r._afterMs));
  const sections = ranges.map(range => ({ ...range,
    lastInputFrame: Math.max(clock.indexAt(range.endMs), ...events.filter(n => n.sectionIndex === range.index).map(n => n.inputFrame)),
    ...gekisouReleaseFrames(clock, range.endMs, slowJudgeDelay) }));
  const frameNotes = new Map();
  for (const [index, note] of events.entries()) {
    if (!frameNotes.has(note.inputFrame)) frameNotes.set(note.inputFrame, []);
    frameNotes.get(note.inputFrame).push(index);
  }
  const activeFrames = new Set(frameNotes.keys());
  for (const s of sections) for (let frame = clock.indexAt(s.startMs); frame <= s.releaseFrame + 1; frame++) activeFrames.add(frame);
  return { clock, maximumLife, musicLengthMs, events, sections, frameNotes, activeFrames, draws: prepareLuckDraws(rules),
    lastFrame: Math.max(...activeFrames), judgeTiming: createTimingJudgementResolver(rules),
    windows: new Map(rules.tables.LiveJudgementTiming.filter(r => r._assistLevel === 0 && r._noteSimulateJudgement === 6).map(r => [r._noteJudgementType, r])),
    damages: new Map(rules.tables.LiveJudgementParameter.map(row => [row._noteSimulateJudgement, row._damage])),
    justWindows: sections.filter(s => s.missionType === 3).map(s => ({ start: clock.indexAt(s.startMs),
      end: Math.max(clock.indexAt(s.startMs) + 1, clock.indexAt(s.endMs)) })) };
}

/** AP replay on an explicit ideal device clock. Native order:
 * BeforeUpdate -> judgements -> skill phase 2 -> Gekisou.Update.
 * Score commands retain their native authored/override timestamps and are
 * replayed separately, so a later frame can change an earlier note's score.
 * This is not a recording of the game's input scheduler or random stream. */
export function replayGekisouFrames(rules, timeline, ranges, effects, scenario, seed, { trace = false, performanceInput = null, ordinarySkills = null, skillOrder = [0,1,2,3,4], eventDriven = false, eventFrames = null, fixedInput = null, skillLife = null, prepared = prepareGekisouReplay(rules, timeline, ranges, scenario, performanceInput) } = {}) {
  const random = createScoringRandom(seed);
  const { clock, maximumLife, musicLengthMs, windows, damages, justWindows, judgeTiming: resolveJudgement } = prepared;
  const life = performanceInput || ordinarySkills ? createLifeReplay(maximumLife, musicLengthMs) : null;
  const combo = performanceInput ? createComboReplay(rules.tables.LiveComboScoreBonus) : null;
  const ordinary = ordinarySkills ? createOrdinarySkillLifecycle({ skills: ordinarySkills, skillTimes: timeline.skillTimes, skillOrder,
    clock, life, skillEndFrame }) : null;
  let lowestLife = maximumLife, totalDamage = 0, convertedCount = 0;
  const judgementCounts = Object.fromEntries([1,2,3,4,5,6].map(j => [j,0]));
  const stateTrace = [];
  const commands = [], comboUpdates = [], luckEvents = [], transitions = [];
  // CreateGekisouLiveSettings: maximum Master AfterMs, then 500 ms complete
  // delay. BeforeUpdate enters state 8 one frame after state 7 releases skills.
  const budgets = new Map(effects.map(e => [e.key, { uses: 0 }]));
  const states = prepared.sections.map((range, i) => ({ ...range, rank: scenario.ranks[i], combo: 0, maxCombo: 0, just: 0, rawJust: 0,
    justBase: 0, perfectCount: 0, noteScore: 0, baseNoteScore: 0, entered: false, closed: false,
    history: [], comboHistory: [], countCommands: [], previousLots: [], rushFactor: 0,
    effects: effects.filter(e => e.active && e.missionType === range.missionType).map(e => createGekisouEffectState(e, budgets.get(e.key))), luck: createGekisouLuckMachine(rules, { random, draws: prepared.draws }) }));
  const allEffects = states.flatMap(s => s.effects);
  const sparse = eventDriven && !clock.frames && (ranges.every(r => r.missionType === 1) ||
    ranges.every(r => r.missionType === 2)) && allEffects.every(e => e.eventDriven);
  let changed = false;
  // Operators consume the context synchronously. Reuse its callbacks instead
  // of allocating a context and four closures for every effect on every frame.
  const contexts = states.map(s => ({ section: s, clock, random, lifeReplay: life, gaugeEffects: s.effects.filter(e => e.operator.gaugeFactor),
    dirty() { s.countsDirty = true; changed = true; },
    count(effect, timeMs, value) {
      s.countCommands.push({ timeMs, sequence: judgementSequence - 1, value, channel: effect.operator.countChannel });
    },
    factor: (effect, value, at) => updateScoreFactor(s, effect, value, at),
    trace(effect, action, value, at) {
      if (trace) transitions.push({ frame: currentFrame, timeMs: at ?? clock.at(currentFrame).timeMs,
        sectionIndex: s.index, source: effect.key, action, ...(value === undefined ? {} : { value }) });
    },
  }));
  const emptyNotes = [];
  const events = fixedInput?.events ?? prepared.events.map(event => ({ ...event }));
  const frames = fixedInput?.frames ?? new Map([...prepared.frameNotes].map(([frame, indices]) => [frame, indices.map(index => events[index])]));
  function command(s, e, timeMs, value, type = 2000, phase = 'skill') {
    commands.push({ timeMs, arrivalFrame: currentFrame, arrivalTimeMs: clock.at(currentFrame).timeMs,
      ownerId: e ? e.slotIndex * 100 + (e.kind === 'support' ? 2 : 1) : -1, type, value, perfect: true, just: true, ending: value < 0,
      sectionIndex: s.index, source: e?.key ?? 'rush', phase, sequence: commands.length });
  }
  function updateScoreFactor(s, e, value, timeMs) {
    if (value === e.scoreFactor) return;
    // Native replaces the old handle, preserving float32 subtraction/addition.
    if (e.scoreFactor) command(s, e, timeMs, -e.scoreFactor);
    if (value) command(s, e, timeMs, value);
    if (trace) transitions.push({ frame: currentFrame, timeMs, sectionIndex: s.index, source: e.key, action: 'factor', value });
    e.scoreFactor = value;
  }
  function recount(s) {
    // RecalculateBonusDependentCounts merges timestamped bonus commands with
    // authored note history; threshold skills can backdate their first bonus.
    // Append-only frames extend the previous result. Only a new/backdated
    // command invalidates that prefix; replay it then to preserve native order.
    if (!s.countReplay || s.countsDirty) {
      s.countReplay = { sorted: s.countCommands.slice().sort((a, b) => a.timeMs - b.timeMs || a.sequence - b.sequence),
        cursor: 0, processed: 0, comboGain: 1, justGain: 1, protectionUses: new Map(), judgementCounts: {} };
      s.combo = s.maxCombo = s.just = s.justBase = s.rawJust = 0; s.comboHistory = [];
    }
    const cache = s.countReplay, sorted = cache.sorted;
    let i = cache.cursor, comboGain = cache.comboGain, justGain = cache.justGain;
    for (let n = cache.processed; n < s.history.length; n++) {
      const note = s.history[n];
      cache.judgementCounts[note.judgement] = (cache.judgementCounts[note.judgement] ?? 0) + 1;
      while (i < sorted.length && (sorted[i].timeMs < note.timeMs ||
        sorted[i].timeMs === note.timeMs && sorted[i].sequence <= note.judgementSequence)) {
        const c = sorted[i++];
        if (c.channel === 'combo') comboGain = f32(comboGain + c.value);
        else justGain = f32(justGain + c.value);
      }
      if (s.missionType === 1) {
        const guards = note.judgement > 2 ? [] : s.effects.filter(e => e.operator.comboGuard).flatMap(guard => guard.windows.flatMap((window, index) =>
          note.timeMs >= window.startMs && note.timeMs < window.endMs ? [{ key: `${guard.key}:${index}`,
            targets: guard.targets?.length ? guard.targets : [1, 2],
            remaining: guard.definition._effectLimitCount > 0 ? Math.max(0, guard.definition._effectLimitCount - (cache.protectionUses.get(`${guard.key}:${index}`) ?? 0)) : null,
          }] : []));
        const next = applyGekisouComboJudgement(s, note.judgement, comboGain, guards);
        guards.forEach((guard, i) => { if (guard.remaining !== null) cache.protectionUses.set(guard.key,
          (cache.protectionUses.get(guard.key) ?? 0) + guard.remaining - next.remaining[i]); });
        note.gekisouComboProtected = next.protectedCombo;
        s.combo = next.combo; s.maxCombo = next.maxCombo;
        s.comboHistory.push({ timeMs: note.timeMs, combo: s.combo });
      }
      if (note.judgement === 6) {
        s.rawJust++; const gain = Math.floor(justGain); s.justBase += gain;
        cache.judgementCounts[6] = s.justBase;
        const extra = s.effects.filter(e => e.operator.justBonus && e.windows.some(w =>
          note.timeMs >= w.startMs && note.timeMs < w.endMs)).reduce((sum, e) => sum +
          e.operator.justBonus(e, { section: s, counts: cache.judgementCounts }), 0);
        s.just += gain + extra;
      }
    }
    Object.assign(cache, { cursor: i, processed: s.history.length, comboGain, justGain });
    if (s.missionType === 1) comboUpdates.push({ frame: currentFrame, sectionIndex: s.index,
      // Appends preserve this prefix. Recounts allocate a new array, so earlier
      // frame views never see future/backdated bonuses before they arrive.
      history: s.comboHistory, length: s.comboHistory.length });
  }
  function consume(s, timeMs, origin, nextLots) {
    if (!s.luck.state.pendingLots) return false;
    const before = s.luck.scoreFactorPercent();
    const result = s.luck.consume();
    const after = s.luck.scoreFactorPercent();
    if (after !== before) command(s, null, timeMs, after - before, 'luck', 'after');
    s.rushFactor = after - 100;
    nextLots.push({ result, timeMs });
    if (trace) luckEvents.push({ sectionIndex: s.index, inputFrame: currentFrame, timeMs, origin, result, ...structuredClone(s.luck.state) });
    return true;
  }
  let currentFrame = 0, judgementSequence = 0;
  // FeverEventUpdater advances at most one state per frame. BeforeUpdate
  // enables grade 6 globally at Start and disables it at End, before inputs.
  const lastFrame = Math.max(prepared.lastFrame, ordinary?.lastFrame ?? 0);
  const scheduled = fixedInput?.schedule ?? [];
  if (sparse && !fixedInput?.schedule) {
    scheduled.push(...(eventFrames ?? prepareGekisouEventFrames(rules, timeline, ranges, scenario, performanceInput)), lastFrame);
    for (const [i, startMs] of (timeline.skillTimes ?? []).entries()) {
      const skill = ordinarySkills?.[skillOrder[i]];
      if (!skill) continue;
      for (const effect of [...skill.liveEffects, ...skill.supportEffects.filter(e => e.type === 12006)]) {
        if (!(effect.durationRawMs > 0) || !Number.isFinite(effect.durationRawMs)) continue;
        if (effect.startup) scheduled.push(clock.at(1).timeMs >= effect.durationRawMs ? 1 : Math.max(2, clock.indexAt(Math.floor(effect.durationRawMs) + 1)));
        else scheduled.push(skillEndFrame(clock, startMs, effect.durationRawMs).frame);
      }
    }
    scheduled.sort((a, b) => a - b);
  }
  const skipIdleEffects = fixedInput?.schedule && allEffects.every(e => !e.hasIntervals);
  let cursor = 0;
  for (let frame = 0; frame <= Math.max(lastFrame, ordinary?.lastFrame ?? 0); frame++) {
    if (!sparse && !performanceInput && !ordinary && !prepared.activeFrames.has(frame)) continue;
    const frameNotes = frames.get(frame) ?? emptyNotes;
    currentFrame = frame;
    const timeMs = clock.at(frame).timeMs;
    changed = false;
    if (!fixedInput) for (let i = 0; i < frameNotes.length; i++) frameNotes[i].judgementSequence = judgementSequence + i;
    // Judgements see the PREVIOUS skill phase's converters and window handles.
    const justEnabled = justWindows.some(w => frame >= w.start && frame < w.end);
    const judgementEffects = !fixedInput && frameNotes.length ? allEffects.filter(e => e.executing) : emptyNotes;
    if (!fixedInput) for (const note of frameNotes) {
      note.inputTimeMs = timeMs;
      const offset = note.timingOffsetMs ?? scenario.timingOffsetMs;
      const expansionFor = base => sum32(judgementEffects.filter(e => e.operator.windowExpansion).map(e => e.operator.windowExpansion(e, base)));
      if (performanceInput) note.judgement = resolveJudgement(note, { justEnabled, justExpansion: expansionFor });
      else {
        const window = windows.get(formalJudgementType(note.type, note.critical));
        if (window) {
          const baseWindow = offset < 0 ? window._beforeMs : window._afterMs;
          if (justEnabled && Math.abs(offset) <= baseWindow + expansionFor(baseWindow)) note.judgement = 6;
        }
      }
      note.originalJudgement = performanceInput ? resolveJudgement(note, { justEnabled }) : 5;
      note.windowJudgement = note.judgement;
      // Ordinary converters resolve first in owner/activation order, then
      // Gekisou converters consume only a matching, actually changed grade.
      if (ordinary) Object.assign(note, ordinary.convert(note.judgement));
      for (const effect of judgementEffects) {
        const converted = effect.operator.convert?.(effect, note.judgement, frame);
        if (converted != null) {
          note.judgement = converted;
          note.convertedBy = { source: effect.key, effectId: effect.definition._id, kind: 'gekisou' };
          break;
        }
      }
      if (performanceInput) {
        if (note.convertedBy) convertedCount++;
        judgementCounts[note.judgement]++;
        combo.add(note.timeMs, note.judgement);
        const damage = rules.tables.LiveJudgementParameter.find(row => row._noteSimulateJudgement === note.judgement)?._damage;
        if (!Number.isInteger(damage) || damage < 0) throw new Error('缺少判定生命参数');
        if (damage) { life.add({ timeMs: note.timeMs, kind: 0, value: damage }); totalDamage += damage; }
        note.lifeAtInput = life.at(note.timeMs); lowestLife = Math.min(lowestLife, note.lifeAtInput);
      }
    }
    // Score skills see LIFE before an expiring guard is removed. If the two
    // frames coincide, the post-update sample cannot stand in for that query.
    if (skillLife?.has(timeMs) && ordinary.nextGuardEndFrame === frame) skillLife.clear();
    changed = ordinary?.advance(frame, frameNotes) ?? false;
    if (performanceInput) {
      const currentLife = life.at(timeMs);
      lowestLife = Math.min(lowestLife, currentLife);
      if (skillLife?.has(timeMs)) skillLife.set(timeMs, currentLife);
      if (trace && (frameNotes.length || ordinary?.skillTrace.at(-1)?.frame === frame)) stateTrace.push({ frame, timeMs, life: life.at(timeMs), combo: combo.state.combo, maxCombo: combo.state.maxCombo });
    }
    for (const s of states) {
      const notes = frameNotes.length === 1 ? (frameNotes[0].sectionIndex === s.index ? frameNotes : emptyNotes)
        : frameNotes.length ? frameNotes.filter(n => n.sectionIndex === s.index) : emptyNotes;
      if (s.closed || (!s.entered && timeMs < s.startMs)) {
        // Early AP input retains authored section membership. Start effects
        // are not yet installed; recount after entry can still backdate them.
        if (notes.length) {
          s.history.push(...notes);
          for (const note of notes) if (note.judgement >= 5) s.perfectCount++;
        }
        continue;
      }
      const entering = !s.entered;
      s.entered = true;
      const closing = frame >= s.releaseFrame;
      if (frame > s.releaseFrame) {
        if (s.rushFactor) command(s, null, timeMs, -s.rushFactor, 'luck', 'before');
        s.closed = true; continue;
      }
      // Skill phase: previous-frame counters/lots, current judgement results.
      const ctx = contexts[s.index - 1];
      ctx.notes = notes; ctx.entering = entering; ctx.closing = closing; ctx.frame = frame; ctx.timeMs = timeMs;
      // LUCK notes affect gauge, not skill predicates. Without intervals
      // or LIFE changes, only a lottery, expiry or transition can change
      // the skill state. Still process every note and pending draw below.
      if (s.effects.length && (!skipIdleEffects || entering || closing || s.previousLots.length || frame >= s.nextEffectFrame)) {
        ctx.skipIdleEffects = skipIdleEffects;
        const rush = s.luck.state.rushCombo > 0;
        ctx.rushChanged = rush !== ctx.rush;
        ctx.rush = rush;
        advanceGekisouEffects(s.effects, ctx, maximumLife);
        if (skipIdleEffects) {
          s.nextEffectFrame = entering || s.countsDirty ? frame + 1 : Infinity;
          for (const e of s.effects) if (e.executing) s.nextEffectFrame = Math.min(s.nextEffectFrame, e.endFrame);
        }
      }
      if (closing) {
        continue;
      }
      // Gekisou.Update: append judgements, recalculate count history, lottery.
      if (notes.length) {
        s.history.push(...notes);
        for (const note of notes) if (note.judgement >= 5) s.perfectCount++;
      }
      // LUCK ranking points live in the lottery machine.
      if (notes.length || s.countsDirty) { if (s.missionType !== 2) recount(s); s.countsDirty = false; }
      const nextLots = notes.length || s.luck.state.pendingLots ? [] : emptyNotes;
      if (s.missionType === 2) {
        for (const note of notes) {
          let gauge = 0;
          for (const e of ctx.gaugeEffects) if (e.windows.some(w =>
            note.timeMs >= w.startMs && note.timeMs < w.endMs)) gauge = f32(gauge + e.operator.gaugeFactor(e));
          s.luck.addNote(note.type, note.judgement, gauge);
          consume(s, note.timeMs, 'note', nextLots);
        }
        // State 3 is the entry frame; pending-only lotteries require state 4.
        if (!entering && !nextLots.length && timeMs < s.endMs) consume(s, timeMs, 'empty_frame', nextLots);
      }
      s.previousLots = nextLots;
    }
    judgementSequence += frameNotes.length;
    if (sparse && !changed) {
      while (cursor < scheduled.length && scheduled[cursor] <= frame) cursor++;
      let next = Math.min(scheduled[cursor] ?? Infinity, ordinary?.nextGuardEndFrame ?? Infinity, Math.max(lastFrame, ordinary?.lastFrame ?? 0));
      for (const s of states) if (s.entered && !s.closed) {
        if (s.previousLots.length || s.luck.state.pendingLots && timeMs < s.endMs) { next = frame + 1; break; }
        if (skipIdleEffects) next = Math.min(next, s.nextEffectFrame ?? Infinity);
        else for (const e of s.effects) if (e.executing) next = Math.min(next, e.endFrame);
      }
      if (next > frame + 1) {
        // Empty life queries have no commands between these event boundaries.
        // Advance the native cached prefix to the last skipped frame, preserving
        // its delayed-command invalidation before the next input arrives.
        if (life) {
          const value = life.at(clock.at(next - 1).timeMs);
          if (performanceInput) lowestLife = Math.min(lowestLife, value);
        }
        frame = next - 1;
      }
    }
  }
  return { clock, states, events, commands, comboUpdates, ordinaryCommands: ordinary?.commands,
    ...(performanceInput ? { performance: { ...combo.state, life: life.at(clock.at(Math.max(lastFrame, ordinary?.lastFrame ?? 0)).timeMs), lowestLife, totalDamage,
      recoveryAmount: ordinary?.recoveryAmount ?? 0, judgementCounts, convertedCount } } : {}),
    ...(trace ? { luckEvents, transitions, stateTrace, ordinarySkillTrace: ordinary?.skillTrace } : {}) };
}
