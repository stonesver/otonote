import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
const f32 = Math.fround;
const validFactor = value => value === undefined || Number.isFinite(value);
const emptyDelta = () => ({ power: 0, combo: 0, general: 0, just: 0, perfect: 0, great: 0, good: 0, luck: 0 });
export const scoreFrame = timeMs => Math.max(0, Math.ceil(f32(f32(timeMs) / 40)));
const byTime = (a, b) => a.timeMs - b.timeMs;
const byNote = (a, b) => byTime(a, b) || (a.nativeNoteId ?? a.sourceIndex ?? 0) - (b.nativeNoteId ?? b.sourceIndex ?? 0);
// Most 40 ms buckets contain two simultaneous notes, already in order.
// Rewinds visit the same buckets repeatedly. Avoid a sort buffer for these
// tiny lists and keep insertion order for identical timestamps and IDs.
function orderBucket(entries, count, compare) {
  if (count > 16) {
    entries.length = count;
    return entries.sort(compare);
  }
  for (let i = 1; i < count; i++) {
    const value = entries[i];
    let j = i;
    while (j && compare(entries[j - 1], value) > 0) {
      entries[j] = entries[j - 1];
      j--;
    }
    entries[j] = value;
  }
}
const byOwner = (a, b) => byTime(a, b) || a.ownerId - b.ownerId;
export const compareScoreFactors = (a, b) => byOwner(a, b) || (a.sequence ?? 0) - (b.sequence ?? 0);

/** Incremental scoring, independently reconstructed from global build 25:
 * Calculate 0x55e4108, ExecuteCommand 0x55e46c0, UndoCommand 0x55e43bc,
 * ApplyFactorCommand 0x55e2a14, ScoreFactorState.UndoDiff 0x55e5268.
 * Buckets are invalidation units, NOT a rounding of command timestamps.
 * scoreNote must not accumulate side effects: a bucket may execute repeatedly.
 * External count history may change between frames, just as in the client.
 */
export function createScoreReplay({ musicLengthMs, scoreNote, retainNotes = true, _checkpoint, compact }) {
  if (!Number.isSafeInteger(musicLengthMs) || musicLengthMs < 0) throw new Error('Invalid score replay length');
  const lastFrame = scoreFrame(musicLengthMs) + 49;
  const frameOf = compact?.index ? time => compact.index[Math.min(lastFrame, scoreFrame(time))]
    : time => Math.min(lastFrame, scoreFrame(time));
  const buckets = _checkpoint?.buckets ?? compact?.buckets ?? [], notes = _checkpoint?.notes ?? [];
  // Consecutive score-only orders consume their totals before the next one
  // starts. Keep bucket storage local to that one prepared timeline.
  const occupied = !_checkpoint && compact ? (compact.occupied ??= []) : null;
  if (occupied && !_checkpoint) for (const bucket of occupied) {
    // Preserve the backing arrays. Every replay overwrites its own prefix.
    bucket.noteCount = bucket.factorCount = 0;
    clearDelta(bucket);
    bucket.score = bucket.fixed = 0;
    bucket.hasFixed = false;
  }
  const state = _checkpoint?.state ?? { ...emptyDelta(), general: 1 };
  let previous = _checkpoint?.previous ?? -1, changed = _checkpoint?.changed ?? Infinity,
    total = _checkpoint?.total ?? 0, sequence = _checkpoint?.sequence ?? 0, pendingFixed = _checkpoint?.pendingFixed;
  const bucketAt = frame => {
    if (!buckets[frame]) {
      const bucket = buckets[frame] = { factors: [], notes: [], factorCount: 0, noteCount: 0, spare: null, delta: null, score: 0, fixed: 0, hasFixed: false };
      occupied?.push(bucket);
    }
    return buckets[frame];
  };
  function addFactor(command) {
    if (!Number.isSafeInteger(command.ownerId)) throw new Error('Invalid factor owner');
    if (!validFactor(command.general) || !validFactor(command.luck) || !validFactor(command.combo) ||
        !validFactor(command.just) || !validFactor(command.perfect) || !validFactor(command.great) ||
        !validFactor(command.good) || !validFactor(command.power)) throw new Error('Invalid factor delta');
    if (!Number.isSafeInteger(command.timeMs)) throw new Error('Invalid score command timestamp');
    // Stable sort preserves insertion order for equal owners and times.
    const frame = frameOf(command.timeMs), bucket = bucketAt(frame);
    bucket.factors[bucket.factorCount++] = compact ? command : { ...command, sequence: sequence++ };
    changed = Math.min(changed, frame);
  }
  function addNote(note) {
    if (!Number.isSafeInteger(note.timeMs)) throw new Error('Invalid score command timestamp');
    const frame = frameOf(note.timeMs), bucket = bucketAt(frame);
    // Score-only callers never mutate a note or read its sequence.
    const entry = retainNotes ? { ...note, sequence } : note;
    sequence++;
    bucket.notes[bucket.noteCount++] = entry;
    changed = Math.min(changed, frame);
    if (retainNotes) notes.push(entry);
    return entry;
  }
  function clearDelta(bucket) {
    if (compact && bucket.delta) {
      // A rewind must subtract the completed f32 diff before it can be
      // reused. No in-progress diff is shared with a forked replay.
      const delta = bucket.spare = bucket.delta;
      delta.power = delta.luck = delta.combo = delta.general = 0;
      delta.just = delta.perfect = delta.great = delta.good = 0;
    }
    bucket.delta = null;
  }
  function apply(command, delta) {
    // JUST orders sharing this schedule can replay the same ordered f32
    // operations with different skill strengths. Observe the pre-add diff.
    compact?.operations?.apply(command, delta);
    // Keep the f32 and signed-integer additions in their native lanes.
    // Direct field access avoids boxing each intermediate during rewinds.
    if (command.general !== undefined) {
      state.general = f32(state.general + command.general);
      delta.general = f32(delta.general + command.general);
    }
    if (command.luck !== undefined) {
      state.luck = (state.luck + command.luck) | 0;
      delta.luck = (delta.luck + command.luck) | 0;
    }
    if (command.combo !== undefined) {
      state.combo = f32(state.combo + command.combo);
      delta.combo = f32(delta.combo + command.combo);
    }
    if (command.just !== undefined) {
      state.just = f32(state.just + command.just);
      delta.just = f32(delta.just + command.just);
    }
    if (command.perfect !== undefined) {
      state.perfect = f32(state.perfect + command.perfect);
      delta.perfect = f32(delta.perfect + command.perfect);
    }
    if (command.great !== undefined) {
      state.great = f32(state.great + command.great);
      delta.great = f32(delta.great + command.great);
    }
    if (command.good !== undefined) {
      state.good = f32(state.good + command.good);
      delta.good = f32(delta.good + command.good);
    }
    if (command.power !== undefined) {
      state.power = (state.power + command.power) | 0;
      delta.power = (delta.power + command.power) | 0;
    }
  }
  function calculate(timeMs) {
    if (!Number.isSafeInteger(timeMs)) throw new Error('Invalid score calculation timestamp');
    const target = frameOf(timeMs), retain = Math.min(target, changed - 1);
    if (retain < previous) {
      for (let frame = previous; frame > retain; frame--) {
        const bucket = buckets[frame];
        if (!bucket) continue;
        total -= bucket.score;
        // Native subtracts each bucket's accumulated diff ONCE. Restoring a
        // state snapshot, or reversing individual commands, loses f32 residue.
        if (bucket.delta) {
          const { delta } = bucket;
          compact?.operations?.undo(delta);
          state.general = f32(state.general - delta.general);
          state.luck = (state.luck - delta.luck) | 0;
          state.combo = f32(state.combo - delta.combo);
          state.just = f32(state.just - delta.just);
          state.perfect = f32(state.perfect - delta.perfect);
          state.great = f32(state.great - delta.great);
          state.good = f32(state.good - delta.good);
          state.power = (state.power - delta.power) | 0;
          clearDelta(bucket);
        }
        bucket.score = 0;
      }
      previous = retain;
    }
    for (let frame = previous + 1; frame <= target; frame++) {
      const bucket = buckets[frame];
      if (!bucket) continue;
      if (bucket.factorCount > 1) orderBucket(bucket.factors, bucket.factorCount, compact ? byOwner : compareScoreFactors);
      // A captured native stream can supply its actual ID. Projected charts
      // retain the explicit ideal source order, not a fabricated native ID.
      if (bucket.noteCount > 1) orderBucket(bucket.notes, bucket.noteCount, byNote);
      let cursor = 0;
      if (bucket.factorCount) bucket.delta = bucket.spare ?? emptyDelta();
      for (let i = 0; i < bucket.noteCount; i++) {
        const note = bucket.notes[i];
        while (cursor < bucket.factorCount && bucket.factors[cursor].timeMs <= note.timeMs) apply(bucket.factors[cursor++], bucket.delta);
        const result = scoreNote(note, state);
        if (retainNotes) note.result = result;
        const score = !retainNotes && typeof result === 'number' ? result : result.score;
        if (!Number.isSafeInteger(score) || score < 0) throw new Error('Invalid replay note score');
        bucket.score += score;
      }
      while (cursor < bucket.factorCount) apply(bucket.factors[cursor++], bucket.delta);
      bucket.score += bucket.fixed;
      total += bucket.score;
    }
    previous = target; changed = Infinity;
    // AddFixedScore stores one pending command. Calculate installs it AFTER
    // executing notes; later rewind/forward includes its bucket contribution.
    if (pendingFixed) {
      const bucket = bucketAt(frameOf(pendingFixed.timeMs));
      if (bucket.hasFixed) throw new Error('Duplicate fixed-score bucket');
      bucket.hasFixed = true; bucket.fixed = pendingFixed.score;
      bucket.score += pendingFixed.score; total += pendingFixed.score;
      pendingFixed = undefined;
    }
    return total;
  }
  function addFixedScore(command) {
    if (!Number.isSafeInteger(command.timeMs) || !Number.isSafeInteger(command.score) || command.score < 0) throw new Error('Invalid fixed score');
    pendingFixed = { ...command };
  }
  return { addFactor, addNote, addFixedScore, calculate, notes, state, get score() { return total; },
    fork({ scoreNote: nextScoreNote = scoreNote } = {}) {
      const copied = retainNotes ? structuredClone({buckets,notes,state,previous,changed,total,sequence,pendingFixed})
        : { buckets: Object.fromEntries(Object.entries(buckets).map(([key,bucket])=>[key,{
          ...bucket, spare:null, factors:bucket.factors.slice(0,bucket.factorCount), notes:bucket.notes.slice(0,bucket.noteCount), delta:bucket.delta&&{...bucket.delta}
        }])), notes:[], state:{...state}, previous, changed, total, sequence, pendingFixed };
      return createScoreReplay({musicLengthMs,scoreNote:nextScoreNote,retainNotes,compact,_checkpoint:copied});
    },
    // The caller proves that no later note/factor can reach an earlier bucket.
    // Closed score becomes an additive DP value; f32 continuation state stays.
    sealBefore(timeMs) {
      let settled=0;const cutoff=frameOf(timeMs);
      for(const key of Object.keys(buckets))if(Number(key)<cutoff){settled+=buckets[key].score;delete buckets[key];}
      total-=settled;return settled;
    },
    frontierKey() {
      // Absolute command sequence numbers only break same-owner/time ties.
      // Array order retains those ties; future commands always come last.
      return JSON.stringify([state,previous,changed,pendingFixed,Object.entries(buckets).map(([frame,bucket])=>[
        frame,bucket.delta,bucket.score,bucket.fixed,bucket.hasFixed,
        (compact ? bucket.factors.slice(0, bucket.factorCount) : bucket.factors).map(({sequence,...factor})=>factor),
        (compact ? bucket.notes.slice(0, bucket.noteCount) : bucket.notes).map(note=>note.scoreIndex)
      ])]);
    }
  };
}


/** Owner = member position * 100 + native owner kind (member 1, support 2).
 * SkillStatus.CreateLiveSkillDictionary passes the deck position to LiveSkill;
 * ConvertOwnerId's native lookup maps LiveSkill (1) and GekisouSkill (4) to 1.
 * Arrival clock is explicitly ideal; no device timing is inferred here.
 */
export function liveSkillCommands(order, perfectSkills, times, frameRate, justSkills = perfectSkills, clockInput = null) {
  const clock = clockInput ?? createFrameClock({ frameRate });
  return order.flatMap((slot, i) => perfectSkills[slot].liveEffects.flatMap((effect, j) => {
    const just = justSkills[slot].liveEffects[j];
    if (!effect.active && !just.active) return [];
    const value = f32(Math.floor(f32(f32(effect.rate) * 100000)) / 100000);
    const start = times[i], ending = skillEndFrame(clock, start, effect.durationRawMs ?? effect.durationMs);
    const end = ending.timeMs;
    const delta = effect.type === 2000 ? { general: value } : { perfect: effect.active ? value : 0, just: just.active ? value : 0 };
    return [{ timeMs: start, arrivalFrame: clock.indexAt(start), arrivalTimeMs: clock.at(clock.indexAt(start)).timeMs, ownerId: slot * 100 + 1, ...delta },
      { timeMs: end, arrivalFrame: ending.frame, arrivalTimeMs: clock.at(ending.frame).timeMs, ownerId: slot * 100 + 1,
        ...Object.fromEntries(Object.entries(delta).map(([key, value]) => [key, -value])) }];
  }));
}

/** Compile immutable chart arrivals once for repeated ideal skill-order replays.
 * Dynamic commands, rollback buckets, score state and trace notes remain per run. */
export function createScoreTimelineReplay(events, frameRate = 60) {
  const clock = createFrameClock({ frameRate }), arrivals = new Map();
  for (const event of events) {
    const frame = event.inputFrame ?? clock.indexAt(event.timeMs);
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('Invalid arrival frame');
    if (!arrivals.has(frame)) arrivals.set(frame, []);
    arrivals.get(frame).push(event);
  }
  const preparedNotes = { frames: [...arrivals].sort((a,b)=>a[0]-b[0]), musicLengthMs: Math.max(0,...events.map(e=>e.timeMs)) };
  return options => replayScoreTimeline({ ...options, events, frameRate, clock, preparedNotes });
}

/** Native update order: before-update factors, input/score, skill factors/score,
 * then Gekisou state updates and historical queries. After-score factors and
 * pending awards are evaluated on the NEXT frame. Empty frames with no state
 * changes may be skipped, preserving the first and last frame of each gap.
 * frameActions run after scoring; callers can update count-history views,
 * query endpoints, or enqueue a fixed award without a second scoring engine.
 */
export function replayScoreTimeline({ events, commands, frameRate = 60, scoreNote, frameActions = [], clock: clockInput = null, beforeInputs = () => {}, retainNotes = true, preparedNotes = null, scratch = null, initialFactors = null }) {
  const clock = clockInput ?? createFrameClock({ frameRate });
  const timeAt = clock.timeAt ?? (frame => clock.at(frame).timeMs);
  const compact = preparedNotes && !retainNotes ? preparedNotes.compact ?? scratch : null;
  const arrivals = compact ? compact.arrivals ??= new Map() : new Map();
  // COMBO orders on the same timeline share the arrival lists. Empty
  // positions must not add a clock update when the next order skips them.
  const active = [];
  function enqueue(frame, kind, value) {
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('Invalid arrival frame');
    let entry = arrivals.get(frame);
    if (!entry) {
      entry = { frame, notes: [], before: [], skill: [], after: [], actions: [], active: false };
      arrivals.set(frame, entry);
    }
    if (!entry.active) {
      entry.active = true;
      active.push(entry);
    }
    entry[kind].push(value);
  }
  if (!preparedNotes) for (const event of events) enqueue(event.inputFrame ?? clock.indexAt(event.timeMs), 'notes', event);
  for (const command of commands) {
    const phase = command.phase ?? 'skill';
    if (!['before', 'skill', 'after'].includes(phase)) throw new Error('Invalid factor phase');
    enqueue(command.arrivalFrame ?? clock.indexAt(command.arrivalTimeMs ?? command.timeMs), phase, command);
  }
  for (const action of frameActions) enqueue(action.frame, 'actions', action.run);
  const musicLengthMs = Math.max(preparedNotes?.musicLengthMs ?? Math.max(0, ...events.map(e => e.timeMs)), ...commands.map(c => c.timeMs));
  const replay = createScoreReplay({ musicLengthMs, scoreNote, retainNotes, compact });
  if (initialFactors) Object.assign(replay.state, initialFactors);
  let previousFrame = -1;
  const dynamicFrames = active.sort((a,b)=>a.frame-b.frame), noteFrames = preparedNotes?.frames ?? [];
  const empty = { notes: [], before: [], skill: [], after: [], actions: [] };
  let dynamicIndex = 0, noteIndex = 0;
  while (dynamicIndex < dynamicFrames.length || noteIndex < noteFrames.length) {
    const frame = Math.min(dynamicFrames[dynamicIndex]?.frame ?? Infinity, noteFrames[noteIndex]?.[0] ?? Infinity);
    const entries = dynamicFrames[dynamicIndex]?.frame === frame ? dynamicFrames[dynamicIndex++] : empty;
    const inputNotes = noteFrames[noteIndex]?.[0] === frame ? noteFrames[noteIndex++][1] : entries.notes;
    if (frame > previousFrame + 1) {
      // A query can leave the cursor in the past, and an after-score command
      // can invalidate a bucket. Flush on the actual next frame, not on the
      // previous frame again or only when the next judgement arrives.
      if (previousFrame >= 0) replay.calculate(timeAt(previousFrame + 1));
      if (frame > previousFrame + 2) replay.calculate(timeAt(frame - 1));
    }
    for (let i = 0; i < entries.before.length; i++) replay.addFactor(entries.before[i]);
    beforeInputs(inputNotes, frame);
    for (let i = 0; i < inputNotes.length; i++) replay.addNote(inputNotes[i]);
    replay.calculate(timeAt(frame));
    if (entries.skill.length) {
      for (let i = 0; i < entries.skill.length; i++) replay.addFactor(entries.skill[i]);
      replay.calculate(timeAt(frame));
    }
    for (let i = 0; i < entries.after.length; i++) replay.addFactor(entries.after[i]);
    for (const run of entries.actions) run(replay);
    if (compact && entries.active) {
      if (entries.before.length) entries.before.length = 0;
      if (entries.skill.length) entries.skill.length = 0;
      if (entries.after.length) entries.after.length = 0;
      if (entries.actions.length) entries.actions.length = 0;
      entries.active = false;
    }
    previousFrame = frame;
  }
  // Include authored timestamps ahead of early AP input and delayed releases.
  replay.calculate(Math.max(musicLengthMs, timeAt(previousFrame + 1)));
  return replay;
}

// Ideal inputs arrive in timestamp order. A note outside a factor bucket
// cannot rewind a factor: every previously registered command is dated at
// or before its arrival clock, strictly before this note. Keep every note
// in factor buckets (including later arrivals that undo a bucket), plus the
// first note in each constant-factor gap. The native replay still handles
// owner order, command arrivals and float32 undo. Only the final factors
// are shared; the calculator scores every note with its own combo and weight.
export function createIdealFactorReplay(events,frameRate,clock=createFrameClock({frameRate})){
 const frames=events.map(event=>scoreFrame(event.timeMs));
 function lowerBound(frame){
  let lo=0,hi=frames.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid]<frame)lo=mid+1;else hi=mid;}
  return lo;
 }
 const notesAt=events.map(event=>clock.indexAt(event.timeMs));
 const arrivals=[];
 return (commands,factors)=>{
  let previous=-1;
  for(let i=0;i<commands.length;i++){
   const c=commands[i],frame=c.arrivalFrame??clock.indexAt(c.arrivalTimeMs??c.timeMs);
   // A late command crossing a newer command, or a non-skill phase, needs
   // the general timeline. Normal AP skill commands are monotone arrivals.
   if(frame<previous||frame<clock.indexAt(c.timeMs)||(c.phase??'skill')!=='skill')return replay(commands,factors);
   arrivals[i]=previous=frame;
  }
  let general=1,perfect=0,start=0,note=0;
  while(start<commands.length){
   const bucket=scoreFrame(commands[start].timeMs);
   const first=lowerBound(bucket),last=lowerBound(bucket+1);
   factors.fill(f32(general+perfect),note,first);
   let end=start+1;
   while(end<commands.length&&scoreFrame(commands[end].timeMs)===bucket)end++;
   // In one bucket, notes arrive before skills on each frame. Each update
   // after the first command replays and undoes the preceding prefix ONCE.
   // Intermediate note scores are overwritten, but the f32 residue survives.
   let cursor=start,index=first;
   while(cursor<end||index<last){
    const input=index<last?notesAt[index]:Infinity;
    const skill=cursor<end?arrivals[cursor]:Infinity;
    if(cursor>start){
     let dg=0,dp=0;
     for(let i=start;i<cursor;i++){
      const c=commands[i];
      if(c.general!==undefined){general=f32(general+c.general);dg=f32(dg+c.general);}
      if(c.perfect!==undefined){perfect=f32(perfect+c.perfect);dp=f32(dp+c.perfect);}
     }
     general=f32(general-dg);perfect=f32(perfect-dp);
    }
    if(input<=skill){do index++;while(index<last&&notesAt[index]===input);}
    else {do cursor++;while(cursor<end&&arrivals[cursor]===skill);}
   }
   // Only the final execution of this bucket contributes note factors.
   note=first;
   for(let i=start;i<end;i++){
    const c=commands[i];
    while(note<last&&events[note].timeMs<c.timeMs)factors[note++]=f32(general+perfect);
    if(c.general!==undefined)general=f32(general+c.general);
    if(c.perfect!==undefined)perfect=f32(perfect+c.perfect);
   }
   start=end;
  }
  factors.fill(f32(general+perfect),note);
 };
 function replay(commands,factors){
  const notes=[events[0]];
  let last=-1;
  for(const command of commands){
   const bucket=scoreFrame(command.timeMs);
   if(bucket===last)continue;
   last=bucket;
   const start=lowerBound(bucket),end=lowerBound(bucket+1);
   for(let i=Math.max(start,notes.at(-1).scoreIndex+1);i<=end&&i<events.length;i++)notes.push(events[i]);
  }
  replayScoreTimeline({events:notes,commands,clock,frameRate,retainNotes:false,scoreNote(note,state){
   factors[note.scoreIndex]=Math.fround(state.general+state.perfect);
   return {score:0};
  }});
  for(let i=0;i<notes.length;i++){
   const start=notes[i].scoreIndex,end=notes[i+1]?.scoreIndex??events.length;
   if(end>start+1)factors.fill(factors[start],start+1,end);
  }
 };
}
