import { scoreFrame } from './formal-score-replay.mjs';
import { skillEndFrame } from './formal-frame-clock.mjs';
import { createComboReplay, createLifeReplay, createOrdinarySkillLifecycle } from './formal-performance-state.mjs';

// A single full replay proves order independence by induction over inputs.
// Until a converter can change a pre-conversion grade or a LIFE predicate can
// flip, every order observes the same windows, grades and Gekisou transitions.
export function prepareGekisouOrders(replay, skills, timeline, prepared, comboRows) {
  const { maximumLife, musicLengthMs, clock } = prepared;
  if (replay.performance.totalDamage) return null;
  const grades = new Set(replay.events.map(n => n.windowJudgement));
  if (skills.some(skill => skill.supportEffects.some(e =>
    e.type === 12006 && e.targets.some(j => grades.has(j) && j !== e.value)))) return null;

  const frames = [...prepared.frameNotes].map(([frame, indices]) => [frame, indices.map(i => replay.events[i])]);
  const scoreNotes = { frames, musicLengthMs: Math.max(...replay.events.map(n => n.timeMs)) };
  scoreNotes.fixedCombo = prepareOrdinaryCombo(replay.events, comboRows);

  // Five rotations cover every (activation position, owner) once. A skill's
  // cumulative and release conditions still see the original frame's notes.
  // Same-time factors are ordered by owner, then by that owner's sequence.
  const { skillTimes } = timeline;
  const commands = skills.map(() => skills.map(() => []));
  const byFrame = new Map(frames);
  for (let shift = 0; shift < skills.length; shift++) {
    const skillOrder = skills.map((_, i) => (i + shift) % skills.length);
    const life = createLifeReplay(maximumLife, musicLengthMs);
    const lifecycle = createOrdinarySkillLifecycle({ skills, skillTimes, skillOrder, clock, life, skillEndFrame });
    const wake = new Set([0, ...byFrame.keys()]);
    for (const [i, slot] of skillOrder.entries()) {
      const start = skillTimes[i];
      wake.add(clock.indexAt(start));
      for (const e of skills[slot].liveEffects) wake.add(skillEndFrame(clock, start, e.durationRawMs).frame);
    }
    for (const frame of [...wake].sort((a, b) => a - b)) lifecycle.advance(frame, byFrame.get(frame));
    for (const c of lifecycle.commands) {
      const slot = Math.floor(c.ownerId / 100);
      commands[skillOrder.indexOf(slot)][slot].push(c);
    }
  }
  if (scoreNotes.fixedCombo && replay.states.every(s => s.missionType === 3)) {
    scoreNotes.frames = groupScoreNotes(replay, commands.flat(2));
  }
  return { replay, scoreNotes, commandsFor: order => order.flatMap((slot, i) => commands[i][slot]) };
}

// With chronological arrivals, later inputs cannot change a strict
// earlier-time combo query, even when the score cursor rolls back.
function prepareOrdinaryCombo(events, comboRows) {
  if (events.some((n, i) => i && n.timeMs < events[i - 1].timeMs)) return false;
  const combo = createComboReplay(comboRows);
  for (const note of events) {
    note.comboFactor = combo.at(note.timeMs).comboFactor;
    combo.add(note.timeMs, note.judgement);
  }
  return true;
}

export function prepareComboOrders(replay, commands, comboRows) {
  let scoreNotes;
  if (prepareOrdinaryCombo(replay.events, comboRows)) {
    const factors = commands.flat(2);
    const frames = groupScoreNotes(replay, factors, true);
    const musicLengthMs = Math.max(...replay.events.map(n => n.timeMs));
    // Only note, factor and fixed-award buckets can carry score or rollback
    // state. Map every other query to the preceding occupied bucket.
    const all = factors.concat(replay.commands);
    const last = scoreFrame(Math.max(musicLengthMs, ...all.map(c => c.timeMs))) + 49;
    const buckets = new Int32Array(last + 1);
    for (const [, notes] of frames) for (const n of notes) buckets[scoreFrame(n.timeMs)] = 1;
    for (const c of all) {
      const frame = scoreFrame(c.timeMs);
      buckets[frame] = 1;
      // A shorter order may clamp a late fixed award here.
      buckets[frame + 49] = 1;
    }
    for (const s of replay.states) buckets[Math.min(last, scoreFrame(s.endMs))] = 1;
    buckets[scoreFrame(musicLengthMs) + 49] = 1;
    let index = -1;
    for (let i = 0; i <= last; i++) {
      index += buckets[i];
      buckets[i] = index;
    }
    scoreNotes = { fixedCombo: true, frames, musicLengthMs, compact: { index: buckets, buckets: [] }, arrivals: new Map() };
  }
  return { replay, scoreNotes, commandsFor: order => order.flatMap((slot, i) => commands[i][slot]) };
}

// Only combine arrivals inside a gap with no possible factor or settlement
// boundary. Both authored and arrival buckets must lie in that same gap:
// removing a late input across a factor would skip its float32 undo/reapply.
// Boundary notes always go through the original individual bucket replay.
function groupScoreNotes(replay, commands, cacheSingles = false) {
  const boundaries = new Set();
  for (const c of [...commands, ...replay.commands]) {
    boundaries.add(scoreFrame(c.timeMs));
    boundaries.add(scoreFrame(replay.clock.at(c.arrivalFrame).timeMs));
  }
  for (const s of replay.states) {
    boundaries.add(scoreFrame(s.startMs));
    boundaries.add(scoreFrame(s.endMs));
    boundaries.add(scoreFrame(replay.clock.at(s.releaseFrame).timeMs));
  }
  const cuts = [...boundaries].sort((a, b) => a - b);
  const frames = new Map();
  let next = 0, group;
  for (const note of replay.events) {
    const bucket = scoreFrame(note.timeMs), arrival = scoreFrame(note.inputTimeMs);
    while (cuts[next] < bucket) next++;
    const inside = bucket !== cuts[next] && arrival > (cuts[next - 1] ?? -1) && arrival < (cuts[next] ?? Infinity);
    if (inside && group?.gap === next && group.judgement === note.judgement) {
      group.groupNotes.push(note);
      continue;
    }
    group = inside ? { timeMs: note.timeMs, judgement: note.judgement, gap: next, groupNotes: [note], scores: new Map() } : null;
    if (!frames.has(note.inputFrame)) frames.set(note.inputFrame, []);
    frames.get(note.inputFrame).push(group ?? (cacheSingles
      ? { timeMs: note.timeMs, judgement: note.judgement, groupNotes: [note], scores: new Map() }
      : note));
  }
  return [...frames];
}

// Fixed LUCK scores have no mutable combo queries. Between two boundaries
// there is no factor to undo or historical total to observe. Group only
// interior arrivals. Preserve the original 40 ms buckets for all rewinds.
export function prepareLuckScoreGroups(input, prepared, delays) {
  const { clock, sections } = prepared;
  const cuts = sections.flatMap((s, i) => [scoreFrame(s.startMs), scoreFrame(s.endMs),
    scoreFrame(clock.at(s.releaseFrame).timeMs), scoreFrame(clock.at(s.releaseFrame + 1 + delays[i]).timeMs)]);
  const types = new Map();
  const notes = input.events.map(note => {
    const key = [note.weight, note.judgement, note.comboFactor].join('/');
    if (!types.has(key)) types.set(key, { note, rate: NaN, luck: 0, score: 0 });
    return { note, type: types.get(key), bucket: scoreFrame(note.timeMs), arrival: scoreFrame(note.inputTimeMs) };
  });
  return commands => {
    for (const type of types.values()) type.rate = NaN;
    const boundaries = cuts.slice();
    for (const c of commands) boundaries.push(scoreFrame(c.timeMs), scoreFrame(clock.at(c.arrivalFrame).timeMs));
    boundaries.sort((a, b) => a - b);
    const frames = [];
    let next = 0, group;
    for (const { note, type, bucket, arrival } of notes) {
      while (boundaries[next] < arrival) next++;
      // A note crossing a boundary can invalidate a factor on arrival.
      const inside = arrival !== boundaries[next] && bucket > (boundaries[next - 1] ?? -1) && bucket < (boundaries[next] ?? Infinity);
      if (inside && group?.gap === next) {
        group.luckNotes.push(type);
        continue;
      }
      group = inside ? { timeMs: note.timeMs, gap: next, luckNotes: [type] } : null;
      if (frames.at(-1)?.[0] !== note.inputFrame) frames.push([note.inputFrame, []]);
      frames.at(-1)[1].push(group ?? note);
    }
    return { frames, musicLengthMs: input.scoreNotes.musicLengthMs };
  };
}
