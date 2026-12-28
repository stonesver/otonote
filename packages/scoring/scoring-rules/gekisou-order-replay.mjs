import { scoreFrame } from './formal-score-replay.mjs';
import { skillEndFrame } from './formal-frame-clock.mjs';
import { prepareOrdinaryCombo, createLifeReplay, createOrdinarySkillLifecycle } from './formal-performance-state.mjs';

// Without guards, reduction or conversion, an interval of damage can
// exhaust even the overheal cap. Count only inputs already received and
// strictly between the two LIFE buckets. Later recovery commands cannot
// revive a player at zero, even when a late input rewinds the LIFE cursor.
export function recoveryPositions({ clock, events, originalGrades, damages, maximumLife }, times) {
  for (let i = 0; i < times.length; i++) {
    const after = i ? scoreFrame(times[i - 1]) : -1;
    const before = scoreFrame(times[i]), activation = clock.indexAt(times[i]);
    let life = maximumLife * (i ? 2 : 1);
    for (let j = 0; j < events.length && events[j].inputFrame <= activation; j++) {
      const frame = scoreFrame(events[j].timeMs);
      if (frame <= after || frame >= before) continue;
      life -= damages.get(originalGrades[j]);
      if (life <= 0) return i;
    }
  }
  return times.length;
}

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
  scoreNotes.fixedCombo = replay.scoreNotes.fixedCombo ?? prepareOrdinaryCombo(replay.events, comboRows);

  // Five rotations cover every (activation position, owner) once. A skill's
  // cumulative and release conditions still see the original frame's notes.
  // Same-time factors are ordered by owner, then by that owner's sequence.
  const { skillTimes } = timeline;
  const commands = skills.map(() => skills.map(() => []));
  const byFrame = new Map(frames);
  for (let shift = 0; shift < skills.length; shift++) {
    const skillOrder = skills.map((_, i) => (i + shift) % skills.length);
    const life = createLifeReplay(maximumLife, musicLengthMs);
    const lifecycle = createOrdinarySkillLifecycle({ skills, skillTimes, skillOrder, clock, life, skillEndFrame, trace: false });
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
  return { replay, scoreNotes, table: commands, commandsFor: order => order.flatMap((slot, i) => commands[i][slot]) };
}

export function prepareComboOrders(replay, commands, comboRows, delays) {
  if (replay.scoreNotes?.fixedCombo == null) prepareOrdinaryCombo(replay.events, comboRows);
  const factors = commands.flat(2);
  const frames = groupScoreNotes(replay, factors, true, delays);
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
  const scoreNotes = { fixedCombo: true, frames, musicLengthMs, compact: { index: buckets, buckets: [] } };
  return { replay, scoreNotes, table: commands, commandsFor: order => order.flatMap((slot, i) => commands[i][slot]) };
}

// Only combine arrivals inside a gap with no possible factor or settlement
// boundary. Both authored and arrival buckets must lie in that same gap:
// removing a late input across a factor would skip its float32 undo/reapply.
// Boundary notes always go through the original individual bucket replay.
function groupScoreNotes(replay, commands, cacheSingles = false, delays) {
  const boundaries = new Set();
  for (const c of [...commands, ...replay.commands]) {
    boundaries.add(scoreFrame(c.timeMs));
    boundaries.add(scoreFrame(replay.clock.at(c.arrivalFrame).timeMs));
  }
  for (const s of replay.states) {
    boundaries.add(scoreFrame(s.startMs));
    boundaries.add(scoreFrame(s.endMs));
    boundaries.add(scoreFrame(replay.clock.at(s.releaseFrame).timeMs));
    if (delays) boundaries.add(scoreFrame(replay.clock.at(s.releaseFrame + 1 + delays[s.index - 1]).timeMs));
  }
  // A late input can change the combo of an earlier arrival. Keep the
  // affected note and every arrival that changes it in their own frames.
  // Other notes in constant-factor gaps can still share a cached score.
  for (const note of replay.events) if (note.comboChanges) {
    boundaries.add(scoreFrame(note.timeMs));
    for (const change of note.comboChanges) boundaries.add(scoreFrame(replay.clock.at(change.frame).timeMs));
  }
  const cuts = [...boundaries].sort((a, b) => a - b);
  const frames = new Map();
  let next = 0, gap = -1;
  const groups = [];
  for (const note of replay.events) {
    const bucket = scoreFrame(note.timeMs), arrival = scoreFrame(note.inputTimeMs);
    while (cuts[next] < arrival) next++;
    const inside = arrival !== cuts[next] && bucket > (cuts[next - 1] ?? -1) && bucket < (cuts[next] ?? Infinity);
    // Within a gap the factor history is constant even if judgements
    // alternate. Any boundary or crossing input starts a fresh group.
    if (!inside || gap !== next) groups.length = 0;
    gap = next;
    let group = groups[note.judgement];
    if (group) {
      group.groupNotes.push(note);
      continue;
    }
    if (inside) groups[note.judgement] = group = { timeMs: note.timeMs, judgement: note.judgement, groupNotes: [note], scores: new Map() };
    if (!frames.has(note.inputFrame)) frames.set(note.inputFrame, []);
    frames.get(note.inputFrame).push(group ?? (cacheSingles && !note.comboChanges
      ? { timeMs: note.timeMs, judgement: note.judgement, groupNotes: [note], scores: new Map() }
      : note));
  }
  return [...frames];
}

// Fixed LUCK scores have no mutable combo queries. Between two boundaries
// there is no factor to undo or historical total to observe. Group only
// interior arrivals. Preserve the original 40 ms buckets for all rewinds.
export function prepareLuckScoreGroups(input, prepared, delays) {
  // A late note can move an earlier arrival across a combo tier. Its own
  // frame must still wake scoring, even when that late note has a fixed tier.
  const fixedCombo = !input.events.some(note => note.comboChanges);
  if (!fixedCombo) return (_, converted) => converted
    ? { ...input.scoreNotes, frames: input.scoreNotes.frames.map(([frame, notes]) =>
        [frame, notes.map(note => converted.get(note) ?? note)]) }
    : input.scoreNotes;
  const { clock, sections } = prepared;
  const cuts = sections.flatMap((s, i) => [scoreFrame(s.startMs), scoreFrame(s.endMs),
    scoreFrame(clock.at(s.releaseFrame).timeMs), scoreFrame(clock.at(s.releaseFrame + 1 + delays[i]).timeMs)]);
  const types = new Map();
  function typeFor(note) {
    // Task combo changes on rollback. Its notes cannot represent an
    // equivalent arrival outside COMBO.
    if (sections[note.sectionIndex - 1]?.missionType === 1) return null;
    const key = [note.weight, note.judgement, note.comboFactor, note.lifeAtInput === 0].join('/');
    if (!types.has(key)) types.set(key, { note, rate: NaN, luck: 0, score: 0 });
    return types.get(key);
  }
  const notes = input.events.map(note => ({ note, type: typeFor(note),
    bucket: scoreFrame(note.timeMs), arrival: scoreFrame(note.inputTimeMs) }));
  return (commands, converted) => {
    for (const type of types.values()) type.rate = NaN;
    const boundaries = new Float64Array(cuts.length + 2 * commands.length);
    boundaries.set(cuts);
    let i = cuts.length;
    for (const c of commands) {
      boundaries[i++] = scoreFrame(c.timeMs);
      boundaries[i++] = scoreFrame(clock.timeAt(c.arrivalFrame));
    }
    boundaries.sort();
    const frames = [];
    let next = 0, group;
    for (const entry of notes) {
      const { bucket, arrival } = entry;
      const note = converted?.get(entry.note) ?? entry.note;
      const type = note === entry.note ? entry.type : typeFor(note);
      while (boundaries[next] < arrival) next++;
      // A note crossing a boundary can invalidate a factor on arrival.
      const inside = type && arrival !== boundaries[next] && bucket > (boundaries[next - 1] ?? -1) && bucket < (boundaries[next] ?? Infinity);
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
