import { createFrameClock, gekisouReleaseFrames, skillEndFrame } from './formal-frame-clock.mjs';
import { createGekisouLuckMachine, createScoringRandom, prepareLuckDraws } from './gekisou-luck.mjs';
import { formalJudgementType } from './formal-judgement.mjs';
import { createGekisouEffectState, advanceGekisouEffects } from './gekisou-skill-runtime.mjs';
import { createTimingJudgementResolver } from './performance-scenarios.mjs';
import { gekisouPreviousScoreFrameEnd } from './gekisou-timing.mjs';
import { ordinaryExpiryFrames, prepareOrdinaryCombo, createLifeReplay, createComboReplay, createOrdinarySkillLifecycle } from './formal-performance-state.mjs';

const f32 = Math.fround;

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
  const events = prepared.events.map((event, judgementSequence) => ({ ...event,
    judgement: grades[judgementSequence], originalJudgement: grades[judgementSequence], windowJudgement: grades[judgementSequence],
    inputTimeMs: prepared.clock.at(event.inputFrame).timeMs, judgementSequence }));
  const input = fixedArrivals(prepared, events);
  input.scoreNotes.fixedCombo = prepareOrdinaryCombo(events, comboRows);
  if (input.schedule) input.drawSections = prepareLotterySections(prepared, events);
  if (prepared.sections.every(s => s.missionType === 3)) {
    // With only entry/range skills, no LIFE or previous-frame counter can
    // wake a skill. Keep every arrival (including early and late inputs).
    input.justFrames = [...input.frames.keys(), ...prepared.startFrames,
      ...prepared.sections.flatMap(s => [s.endFrame, s.releaseFrame, s.releaseFrame + 1])].sort((a, b) => a - b);
  }
  return input;
}

// A frame belongs to one section at a time here. Early judgements still
// count as PERFECT, but do not add gauge before that section has opened.
function prepareLotterySections({ clock, sections }, events) {
  const plans = [];
  for (const [i, s] of sections.entries()) {
    const first = clock.indexAt(s.startMs);
    if (i && first <= sections[i - 1].releaseFrame + 1) return null;
    const notes = [];
    let perfect = 0;
    for (const n of events) if (n.sectionIndex === s.index) {
      if (n.inputFrame >= s.releaseFrame) return null;
      if (n.judgement >= 5) perfect++;
      if (n.inputFrame >= first) notes.push(n);
    }
    plans.push({ first, notes, perfect });
  }
  return plans;
}

function fixedArrivals({ clock, sections, lastFrame, frameNotes }, events) {
  const frames = new Map();
  for (const [frame, indices] of frameNotes) frames.set(frame, indices.map(index => events[index]));
  // Ordinary commands are replayed separately. Only section arrivals
  // and boundaries can wake the lottery from idle.
  const active = new Set(sections.map(s => s.index));
  const schedule = sections.every(s => s.missionType === 2) ? [
    ...events.filter(n => active.has(n.sectionIndex)).map(n => n.inputFrame),
    ...sections.flatMap(s => [clock.indexAt(s.startMs), s.endFrame, s.releaseFrame, s.releaseFrame + 1]), lastFrame
  ].sort((a, b) => a - b) : null;
  return { events, frames, schedule, scoreNotes: { frames: [...frames], musicLengthMs: Math.max(0, ...events.map(e => e.timeMs)) } };
}

// The effective grades and non-LUCK sections are fixed for one history.
// Even a 100% activation can draw a random number. Replay those draws in
// the gaps between disjoint LUCK sections, then run the same lottery code.
export function prepareLuckReroll(prepared, replay) {
  const sections = [];
  let skippedDraws = 0;
  for (const state of replay.states) {
    if (state.missionType !== 2) { skippedDraws += state.skillDraws; continue; }
    sections.push({ ...prepared.sections[state.index - 1], skippedDraws, entryLife: state.entryLife });
    skippedDraws = 0;
  }
  const luck = { ...prepared, sections };
  const fixedInput = fixedArrivals(luck, replay.events);
  const commands = replay.commands.filter(c => replay.states[c.sectionIndex - 1].missionType !== 2);
  return { fixedInput, prepared: luck, combine(roll) {
    const states = replay.states.slice();
    for (const state of roll.states) states[state.index - 1] = state;
    return { ...replay, states, commands: commands.concat(roll.commands) };
  } };
}

function nextCombo(combo, judgement, gain, protectedCombo) {
  return judgement >= 3 ? combo + Math.floor(gain) : protectedCombo ? combo : 0;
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
  const combo = nextCombo(state.combo, judgement, gain, protectedCombo);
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
  const startFrames = sections.map(s => clock.indexAt(s.startMs));
  const lastFrame = Math.max(events.at(-1)?.inputFrame ?? 0, ...sections.map(s => s.releaseFrame + 1));
  const justWindows = sections.filter(s => s.missionType === 3).map(s => ({ start: clock.indexAt(s.startMs),
    end: Math.max(clock.indexAt(s.startMs) + 1, clock.indexAt(s.endMs)) }));
  const judgeTiming = createTimingJudgementResolver(rules);
  const originalGrades = performanceInput && events.map(note => judgeTiming(note, {
    justEnabled: justWindows.some(w => note.inputFrame >= w.start && note.inputFrame < w.end)
  }));
  return { clock, maximumLife, musicLengthMs, lastNoteMs: Math.max(...events.map(e => e.timeMs)), events, sections, frameNotes, startFrames, draws: prepareLuckDraws(rules),
    lastFrame, judgeTiming, originalGrades, justWindows,
    windows: new Map(rules.tables.LiveJudgementTiming.filter(r => r._assistLevel === 0 && r._noteSimulateJudgement === 6).map(r => [r._noteJudgementType, r])),
    damages: new Map(rules.tables.LiveJudgementParameter.map(row => [row._noteSimulateJudgement, row._damage])),
  };
}

/** AP replay on an explicit ideal device clock. Native order:
 * BeforeUpdate -> judgements -> skill phase 2 -> Gekisou.Update.
 * Score commands retain their native authored/override timestamps and are
 * replayed separately, so a later frame can change an earlier note's score.
 * This is not a recording of the game's input scheduler or random stream. */
export function replayGekisouFrames(rules, timeline, ranges, effects, scenario, seed, { trace = false, performanceInput = null, ordinarySkills = null, skillOrder = [0,1,2,3,4], eventDriven = false, eventFrames = null, fixedInput = null, fixedJust = false, skillLife = null, settledCombo = false, scratch = null, prepared = prepareGekisouReplay(rules, timeline, ranges, scenario, performanceInput) } = {}) {
  const random = createScoringRandom(seed);
  const { clock, maximumLife, musicLengthMs, windows, damages, justWindows, judgeTiming: resolveJudgement } = prepared;
  const life = performanceInput || ordinarySkills ? createLifeReplay(maximumLife, musicLengthMs) : null;
  const combo = performanceInput ? createComboReplay(rules.tables.LiveComboScoreBonus) : null;
  const ordinary = ordinarySkills ? createOrdinarySkillLifecycle({ skills: ordinarySkills, skillTimes: timeline.skillTimes, skillOrder,
    clock, life, skillEndFrame, trace }) : null;
  let lowestLife = maximumLife, totalDamage = 0, convertedCount = 0;
  const judgementCounts = Object.fromEntries([1,2,3,4,5,6].map(j => [j,0]));
  const stateTrace = [];
  const commands = [], comboUpdates = [], luckEvents = [], transitions = [];
  // CreateGekisouLiveSettings: maximum Master AfterMs, then 500 ms complete
  // delay. State 5 ends play, state 7 resets limits and reads the score.
  const budgets = new Map(effects.map(e => [e.key, { uses: 0 }]));
  const states = prepared.sections.map(range => ({ ...range, rank: scenario.ranks[range.index - 1], skillDraws: 0, combo: 0, maxCombo: 0, just: 0, rawJust: 0,
    justBase: 0, perfectCount: 0, noteScore: 0, baseNoteScore: 0, entered: false, closed: false,
    history: [], comboHistory: [], countCommands: [], previousLots: [], rushFactor: 0,
    effects: effects.filter(e => e.active && e.missionType === range.missionType).map(e => createGekisouEffectState(e, budgets.get(e.key))), luck: createGekisouLuckMachine(rules, { random, draws: prepared.draws }) }));
  for (const s of states) {
    s.comboGuards = s.effects.filter(e => e.operator.comboGuard);
    s.justBonuses = s.effects.filter(e => e.operator.justBonus);
  }
  const allEffects = states.flatMap(s => s.effects);
  // The schedule includes the first frame after each judgement (including
  // a charged JUST conversion), all section boundaries and every expiry.
  // A single frame-sensitive predicate keeps the complete clock.
  const sparse = eventDriven && !clock.frames && allEffects.every(e => e.eventDriven);
  let changed = false;
  // Operators consume the context synchronously. Reuse its callbacks instead
  // of allocating a context and four closures for every effect on every frame.
  const contexts = states.map(s => ({ section: s, clock, lifeReplay: life, fixedCombo: fixedInput && settledCombo, fixedJust,
    random: skillLife && s.missionType !== 2 ? () => { s.skillDraws++; return random(); } : random,
    gaugeEffects: s.effects.filter(e => e.operator.gaugeFactor),
    timedEffects: s.effects.filter(e => e.definition._activationTimeSecond),
    dirty(effect) {
      changed = true;
      s.countsDirty = true;
      // Score and conversion handles never change a previous judgement.
      const op = effect.operator;
      if (op.countChannel || op.comboGuard || op.justBonus) s.countReplay = null;
    },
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
  // Operators are fixed for the replay. Their executing state changes in
  // the skill phase, after all judgements for the current frame.
  const converters = allEffects.filter(e => e.operator.convert);
  const expansions = allEffects.filter(e => e.operator.windowExpansion);
  // Simultaneous notes usually belong to one section. Only an input
  // straddling a boundary needs a separate list for that section.
  function notesInSection(notes, index) {
    if (!notes.length) return emptyNotes;
    const first = notes[0].sectionIndex === index;
    for (let i = 1; i < notes.length; i++) {
      if ((notes[i].sectionIndex === index) !== first) return notes.filter(n => n.sectionIndex === index);
    }
    return first ? notes : emptyNotes;
  }
  function expansionFor(base) {
    let total = 0;
    for (const e of expansions) if (e.executing)
      total = f32(total + e.operator.windowExpansion(e, base));
    return total;
  }
  // A score-only caller consumes one history completely before starting
  // the next. Input timestamps and frame membership never depend on the
  // team. Keep that storage local to one player and overwrite every grade,
  // conversion and LIFE value on arrival. Playback always owns its notes.
  const events = fixedInput?.events ?? scratch?.events ?? prepared.events.map(event => ({ ...event }));
  const frames = fixedInput?.frames ?? scratch?.frames ?? new Map();
  if (!fixedInput && !scratch?.frames) {
    for (const [frame, indices] of prepared.frameNotes) frames.set(frame, indices.map(index => events[index]));
    if (scratch) { scratch.events = events; scratch.frames = frames; }
  }
  function command(s, e, timeMs, value, type = 2000, phase = 'skill') {
    commands.push({ timeMs, arrivalFrame: currentFrame, arrivalTimeMs: clock.timeAt(currentFrame),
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
    if (!s.countReplay) {
      s.countReplay = { sorted: s.countCommands.slice().sort((a, b) => a.timeMs - b.timeMs || a.sequence - b.sequence),
        cursor: 0, processed: 0, comboGain: 1, justGain: 1, remaining: new Map(), judgementCounts: {} };
      s.combo = s.maxCombo = s.just = s.justBase = s.rawJust = 0;
      if (!settledCombo) s.comboHistory = [];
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
        if (note.judgement <= 2 && s.comboGuards.length) {
          const guards = [];
          for (const guard of s.comboGuards) for (const window of guard.windows) {
            if (note.timeMs < window.startMs || note.timeMs >= window.endMs) continue;
            const limit = guard.definition._effectLimitCount;
            guards.push({ window, targets: guard.targets.length ? guard.targets : [1, 2],
              remaining: limit > 0 ? cache.remaining.get(window) ?? limit : null });
          }
          const next = applyGekisouComboJudgement(s, note.judgement, comboGain, guards);
          for (let i = 0; i < guards.length; i++) cache.remaining.set(guards[i].window, next.remaining[i]);
          note.gekisouComboProtected = next.protectedCombo;
          s.combo = next.combo;
        } else {
          note.gekisouComboProtected = false;
          s.combo = nextCombo(s.combo, note.judgement, comboGain, false);
        }
        s.maxCombo = Math.max(s.combo, s.maxCombo);
        if (s.comboHistory[n]) s.comboHistory[n].combo = s.combo;
        else s.comboHistory.push({ timeMs: note.timeMs, combo: s.combo });
      }
      if (note.judgement === 6) {
        s.rawJust++; const gain = Math.floor(justGain); s.justBase += gain;
        cache.judgementCounts[6] = s.justBase;
        s.just += gain;
        for (const e of s.justBonuses) {
          for (const window of e.windows) if (note.timeMs >= window.startMs && note.timeMs < window.endMs) {
            s.just += e.operator.justBonus(e, { section: s, counts: cache.judgementCounts });
            break;
          }
        }
      }
    }
    cache.cursor = i; cache.processed = s.history.length;
    cache.comboGain = comboGain; cache.justGain = justGain;
    if (!settledCombo && s.missionType === 1) comboUpdates.push({ frame: currentFrame, sectionIndex: s.index,
      // Appends preserve this prefix. Recounts allocate a new array, so earlier
      // frame views never see future/backdated bonuses before they arrive.
      history: s.comboHistory, length: s.comboHistory.length });
  }
  function consume(s, timeMs, origin) {
    if (!s.luck.state.pendingLots) return;
    const before = s.luck.scoreFactorPercent();
    const result = s.luck.consume();
    const after = s.luck.scoreFactorPercent();
    if (after !== before) command(s, null, timeMs, after - before, 'luck', 'after');
    s.rushFactor = after - 100;
    if (s.previousLots === emptyNotes) s.previousLots = [];
    s.previousLots.push({ result, timeMs });
    if (trace) luckEvents.push({ sectionIndex: s.index, inputFrame: currentFrame, timeMs, origin, result, ...structuredClone(s.luck.state) });
  }
  let currentFrame = 0, judgementSequence = 0;
  // FeverEventUpdater advances at most one state per frame. BeforeUpdate
  // enables grade 6 globally at Start and disables it at End, before inputs.
  const lastFrame = Math.max(prepared.lastFrame, ordinary?.lastFrame ?? 0);
  // With fixed, disjoint sections and no timers, only the boundaries
  // and the frame following a draw can wake a skill. Keep one random
  // stream, including all entry draws, and the ordinary skill controller.
  if (fixedInput?.drawSections && sparse && !trace && !performanceInput && !ordinary && allEffects.every(e => e.drawDriven)) {
    for (const [i, ctx] of contexts.entries()) {
      const s = ctx.section, { first, notes, perfect } = fixedInput.drawSections[i];
      s.perfectCount = perfect;
      const listeners = s.effects.filter(e => e.wake?._conditionType === 7000 || e.wake?._conditionType === 7021);
      let cursor = 0, gauge = 0;
      currentFrame = first;
      while (currentFrame <= s.releaseFrame) {
        const timeMs = clock.timeAt(currentFrame), entering = currentFrame === first;
        const ending = currentFrame === s.endFrame, closing = currentFrame === s.releaseFrame;
        const boundary = entering || ending || closing;
        if (boundary || s.previousLots.length && listeners.length) {
          const rush = s.luck.state.rushCombo > 0;
          ctx.notes = emptyNotes; ctx.entering = entering; ctx.closing = closing;
          ctx.frame = currentFrame; ctx.timeMs = timeMs;
          ctx.skipIdleEffects = !ending; ctx.rushChanged = rush !== ctx.rush; ctx.rush = rush;
          advanceGekisouEffects(boundary ? s.effects : listeners, ctx, maximumLife);
        }
        if (closing) break;
        // Eligible gauge handles cover [startMs, endMs] in full, even
        // when the input for the final note arrives after the end frame.
        if (entering) for (const e of ctx.gaugeEffects) {
          if (e.executing) gauge = f32(gauge + e.operator.gaugeFactor(e));
        }
        s.previousLots = emptyNotes;
        while (cursor < notes.length && notes[cursor].inputFrame === currentFrame) {
          const note = notes[cursor++];
          s.luck.addNote(note.type, note.judgement, gauge);
          consume(s, note.timeMs, 'note');
        }
        if (!entering && !s.previousLots.length && timeMs < s.endMs) consume(s, timeMs, 'empty_frame');
        if (s.previousLots.length || s.luck.state.pendingLots && timeMs < s.endMs) currentFrame++;
        else currentFrame = Math.min(notes[cursor]?.inputFrame ?? Infinity,
          currentFrame < s.endFrame ? s.endFrame : s.releaseFrame);
      }
      currentFrame = s.releaseFrame + 1;
      if (s.rushFactor) command(s, null, clock.timeAt(currentFrame), -s.rushFactor, 'luck', 'before');
    }
    return { clock, states, events, commands, comboUpdates, scoreNotes: fixedInput.scoreNotes };
  }
  if (fixedJust && allEffects.every(e => e.staticRange)) eventFrames = fixedInput.justFrames;
  const scheduled = sparse && (fixedInput?.schedule ?? eventFrames ??
    prepareGekisouEventFrames(rules, timeline, ranges, scenario, performanceInput));
  const expirations = sparse && ordinaryExpiryFrames(clock, timeline.skillTimes ?? [], ordinarySkills, skillOrder);
  const skipIdleEffects = (fixedInput?.schedule || sparse && allEffects.every(e => e.luckEventOnly)) &&
    allEffects.every(e => !e.hasIntervals);
  function needsUpdate(frame) {
    for (let i = 0; i < prepared.sections.length; i++)
      if (frame >= prepared.startFrames[i] && frame <= prepared.sections[i].releaseFrame + 1) return true;
    return false;
  }
  function inJustWindow(frame) {
    for (let i = 0; i < justWindows.length; i++)
      if (frame >= justWindows[i].start && frame < justWindows[i].end) return true;
    return false;
  }
  let cursor = 0;
  for (let frame = 0; frame <= Math.max(lastFrame, ordinary?.lastFrame ?? 0); frame++) {
    if (!sparse && !performanceInput && !ordinary && !frames.has(frame) && !needsUpdate(frame)) continue;
    const frameNotes = frames.get(frame) ?? emptyNotes;
    currentFrame = frame;
    const timeMs = clock.timeAt(frame);
    changed = false;
    const justEnabled = (fixedJust || !fixedInput) && frameNotes.length && (expansions.length || !performanceInput && !fixedJust) && inJustWindow(frame);
    const hasExpansion = justEnabled && expansions.some(e => e.executing);
    if (!fixedInput || fixedJust) for (let i = 0; i < frameNotes.length; i++) {
      const note = frameNotes[i];
      if (!fixedJust) {
        note.judgementSequence = judgementSequence + i;
        if (scratch) note.comboChanges = null;
        note.inputTimeMs = timeMs;
      }
      const offset = note.timingOffsetMs ?? scenario.timingOffsetMs;
      if (performanceInput || fixedJust) {
        const grade = prepared.originalGrades[note.judgementSequence];
        // A prior run writes its resolved grade to the working note. Window
        // expansion must always start from the immutable raw input instead.
        note.judgement = hasExpansion
          ? resolveJudgement(prepared.events[note.judgementSequence], { justEnabled, justExpansion: expansionFor }) : grade;
      } else {
        const window = windows.get(formalJudgementType(note.type, note.critical));
        if (window) {
          const baseWindow = offset < 0 ? window._beforeMs : window._afterMs;
          if (justEnabled && Math.abs(offset) <= baseWindow + expansionFor(baseWindow)) note.judgement = 6;
        }
      }
      note.originalJudgement = performanceInput || fixedJust ? prepared.originalGrades[note.judgementSequence] : 5;
      note.windowJudgement = note.judgement;
      // Ordinary converters resolve first in owner/activation order, then
      // Gekisou converters consume only a matching, actually changed grade.
      if (ordinary?.converters.length) Object.assign(note, ordinary.convert(note.judgement));
      else if (ordinary) note.convertedBy = null;
      for (let j = 0; j < converters.length; j++) {
        const effect = converters[j];
        if (!effect.executing) continue;
        const converted = effect.operator.convert(effect, note.judgement, frame);
        if (converted != null) {
          note.judgement = converted;
          if (!fixedJust) note.convertedBy = { source: effect.key, effectId: effect.definition._id, kind: 'gekisou' };
          break;
        }
      }
      if (performanceInput) {
        if (note.convertedBy) convertedCount++;
        judgementCounts[note.judgement]++;
        if (!scratch) combo.add(note.timeMs, note.judgement);
        const damage = damages.get(note.judgement);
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
    for (let i = 0; i < contexts.length; i++) {
      const ctx = contexts[i], s = ctx.section;
      const notes = notesInSection(frameNotes, s.index);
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
      if (entering) for (let i = 0; i < s.skippedDraws; i++) random();
      s.entered = true;
      const closing = frame >= s.releaseFrame;
      if (frame > s.releaseFrame) {
        if (s.rushFactor) command(s, null, timeMs, -s.rushFactor, 'luck', 'before');
        s.closed = true; continue;
      }
      // Skill phase: previous-frame counters/lots, current judgement results.
      ctx.notes = notes; ctx.entering = entering; ctx.closing = closing; ctx.frame = frame; ctx.timeMs = timeMs;
      // Process every note and pending draw. Skip skill checks between draws
      // only when no interval or change in LIFE can wake an effect.
      const ending = frame === s.endFrame;
      if (s.effects.length && (!skipIdleEffects || entering || ending || closing || s.previousLots.length || frame >= ctx.nextEffectFrame)) {
        ctx.skipIdleEffects = fixedInput && skipIdleEffects && !ending;
        const rush = s.luck.state.rushCombo > 0;
        ctx.rushChanged = rush !== ctx.rush;
        ctx.rush = rush;
        if (entering && skillLife && s.missionType === 2) s.entryLife = [];
        advanceGekisouEffects(s.effects, ctx, maximumLife);
        if (skipIdleEffects) {
          ctx.nextEffectFrame = entering || s.countsDirty ? frame + 1 : Infinity;
          for (const e of ctx.timedEffects) if (e.executing) ctx.nextEffectFrame = Math.min(ctx.nextEffectFrame, e.endFrame);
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
      // Effects have consumed the preceding frame's draws. Allocate a
      // new list only when the lottery actually produces a result.
      s.previousLots = emptyNotes;
      if (s.missionType === 2) {
        for (const note of notes) {
          let gauge = 0;
          for (const e of ctx.gaugeEffects) for (const w of e.windows) {
            if (note.timeMs < w.startMs || note.timeMs >= w.endMs) continue;
            gauge = f32(gauge + e.operator.gaugeFactor(e));
            break;
          }
          s.luck.addNote(note.type, note.judgement, gauge);
          consume(s, note.timeMs, 'note');
        }
        // State 3 is the entry frame; pending-only lotteries require state 4.
        if (!entering && !s.previousLots.length && timeMs < s.endMs) consume(s, timeMs, 'empty_frame');
      }
    }
    judgementSequence += frameNotes.length;
    if (sparse && !changed) {
      while (cursor < scheduled.length && scheduled[cursor] <= frame) cursor++;
      while (expirations.length && expirations.at(-1) <= frame) expirations.pop();
      let next = Math.min(scheduled[cursor] ?? Infinity, expirations.at(-1) ?? Infinity,
        ordinary?.nextGuardEndFrame ?? Infinity, Math.max(lastFrame, ordinary?.lastFrame ?? 0));
      for (let i = 0; i < states.length; i++) {
        const s = states[i];
        if (!s.entered || s.closed) continue;
        if (s.previousLots.length || s.luck.state.pendingLots && timeMs < s.endMs) { next = frame + 1; break; }
        if (skipIdleEffects) next = Math.min(next, contexts[i].nextEffectFrame ?? Infinity);
        else for (let j = 0; j < s.effects.length; j++) {
          const e = s.effects[j];
          if (e.executing) next = Math.min(next, e.endFrame);
        }
      }
      if (next > frame + 1) {
        // Empty life queries have no commands between these event boundaries.
        // Advance the native cached prefix to the last skipped frame, preserving
        // its delayed-command invalidation before the next input arrives.
        if (life) {
          const value = life.at(clock.timeAt(next - 1));
          if (performanceInput) lowestLife = Math.min(lowestLife, value);
        }
        frame = next - 1;
      }
    }
  }
  const scoreNotes = fixedInput?.scoreNotes ?? scratch?.scoreNotes ?? { frames: [...frames], musicLengthMs: prepared.lastNoteMs };
  // A non-traced run needs ordinary combo only for the final summary
  // and the two score replays. Compute both from one input-order pass.
  if (scratch) {
    scratch.scoreNotes = scoreNotes;
    scoreNotes.fixedCombo = prepareOrdinaryCombo(events, rules.tables.LiveComboScoreBonus, combo);
  }
  return { clock, states, events, commands, comboUpdates, ordinaryCommands: ordinary?.commands, scoreNotes,
    ...(performanceInput ? { performance: { ...combo.state, life: life.at(clock.at(Math.max(lastFrame, ordinary?.lastFrame ?? 0)).timeMs), lowestLife, totalDamage,
      recoveryAmount: ordinary?.recoveryAmount ?? 0, judgementCounts, convertedCount } } : {}),
    ...(trace ? { luckEvents, transitions, stateTrace, ordinarySkillTrace: ordinary?.skillTrace } : {}) };
}
