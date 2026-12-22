import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
const f32 = Math.fround;
const floatFields = ['combo', 'general', 'just', 'perfect', 'great', 'good'];
const intFields = ['power', 'luck'];
const factorFields = [...floatFields, ...intFields];
const emptyDelta = () => ({ power: 0, combo: 0, general: 0, just: 0, perfect: 0, great: 0, good: 0, luck: 0 });
export const scoreFrame = timeMs => Math.max(0, Math.ceil(f32(f32(timeMs) / 40)));
const byTime = (a, b) => a.timeMs - b.timeMs;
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
  const frameOf = compact ? time => compact.index[Math.min(lastFrame, scoreFrame(time))]
    : time => Math.min(lastFrame, scoreFrame(time));
  const buckets = _checkpoint?.buckets ?? compact?.buckets ?? [], notes = _checkpoint?.notes ?? [];
  // Consecutive score-only orders consume their totals before the next one
  // starts. Keep bucket storage local to that one prepared timeline.
  if (compact && !_checkpoint) for (const bucket of buckets) if (bucket) {
    bucket.notes.length = bucket.factors.length = 0;
    bucket.delta = null;
    bucket.score = bucket.fixed = 0;
    bucket.hasFixed = false;
  }
  const state = _checkpoint?.state ?? { ...emptyDelta(), general: 1 };
  let previous = _checkpoint?.previous ?? -1, changed = _checkpoint?.changed ?? Infinity,
    total = _checkpoint?.total ?? 0, sequence = _checkpoint?.sequence ?? 0, pendingFixed = _checkpoint?.pendingFixed;
  const bucketAt = frame => {
    return buckets[frame] ??= { factors: [], notes: [], delta: null, score: 0, fixed: 0 };
  };
  function register(command, kind) {
    if (!Number.isSafeInteger(command.timeMs)) throw new Error('Invalid score command timestamp');
    const frame = frameOf(command.timeMs), entry = { ...command, sequence: sequence++ };
    bucketAt(frame)[kind].push(entry);
    changed = Math.min(changed, frame);
    return entry;
  }
  function addFactor(command) {
    if (!Number.isSafeInteger(command.ownerId)) throw new Error('Invalid factor owner');
    for (const key of factorFields) if (command[key] !== undefined && !Number.isFinite(command[key])) throw new Error('Invalid factor delta');
    if (!compact) { register(command, 'factors'); return; }
    if (!Number.isSafeInteger(command.timeMs)) throw new Error('Invalid score command timestamp');
    // Stable sort preserves insertion order for equal owners and times.
    const frame = frameOf(command.timeMs);
    bucketAt(frame).factors.push(command);
    changed = Math.min(changed, frame);
  }
  function addNote(note) {
    // Score-only callers do not inspect sequence/result fields. Stable sorting
    // preserves registration order for tied native IDs without copying notes.
    if (!retainNotes) {
      if (!Number.isSafeInteger(note.timeMs)) throw new Error('Invalid score command timestamp');
      const frame = frameOf(note.timeMs);
      bucketAt(frame).notes.push(note); sequence++; changed = Math.min(changed, frame);
      return note;
    }
    const entry = register(note, 'notes');
    notes.push(entry);
    return entry;
  }
  function apply(command, delta) {
    for (const key of floatFields) if (command[key] !== undefined) {
      state[key] = f32(state[key] + command[key]);
      delta[key] = f32(delta[key] + command[key]);
    }
    for (const key of intFields) if (command[key] !== undefined) {
      state[key] = (state[key] + command[key]) | 0;
      delta[key] = (delta[key] + command[key]) | 0;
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
          for (const key of floatFields) state[key] = f32(state[key] - bucket.delta[key]);
          for (const key of intFields) state[key] = (state[key] - bucket.delta[key]) | 0;
          bucket.delta = null;
        }
        bucket.score = 0;
      }
      previous = retain;
    }
    for (let frame = previous + 1; frame <= target; frame++) {
      const bucket = buckets[frame];
      if (!bucket) continue;
      if (bucket.factors.length > 1) bucket.factors.sort(compact ? byOwner : compareScoreFactors);
      // A captured native stream can supply its actual ID. Projected charts
      // retain the explicit ideal source order, not a fabricated native ID.
      if (bucket.notes.length > 1) bucket.notes.sort((a, b) => byTime(a, b) || (a.nativeNoteId ?? a.sourceIndex ?? 0) - (b.nativeNoteId ?? b.sourceIndex ?? 0) || (retainNotes ? a.sequence - b.sequence : 0));
      let cursor = 0;
      for (const note of bucket.notes) {
        while (cursor < bucket.factors.length && bucket.factors[cursor].timeMs <= note.timeMs) apply(bucket.factors[cursor++], bucket.delta ??= emptyDelta());
        const result = scoreNote(note, state);
        if (retainNotes) note.result = result;
        if (!Number.isSafeInteger(result.score) || result.score < 0) throw new Error('Invalid replay note score');
        bucket.score += result.score;
      }
      while (cursor < bucket.factors.length) apply(bucket.factors[cursor++], bucket.delta ??= emptyDelta());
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
          ...bucket, factors:[...bucket.factors], notes:[...bucket.notes], delta:bucket.delta&&{...bucket.delta}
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
        bucket.factors.map(({sequence,...factor})=>factor),bucket.notes.map(note=>note.scoreIndex)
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
export function replayScoreTimeline({ events, commands, frameRate = 60, scoreNote, frameActions = [], clock: clockInput = null, beforeInputs = () => {}, retainNotes = true, preparedNotes = null }) {
  const clock = clockInput ?? createFrameClock({ frameRate });
  const arrivals = preparedNotes?.arrivals ?? new Map();
  // COMBO orders on the same timeline share the arrival lists. Empty
  // positions must not add a clock update when the next order skips them.
  const active = [];
  function enqueue(frame, kind, value) {
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('Invalid arrival frame');
    if (!arrivals.has(frame)) arrivals.set(frame, { notes: [], before: [], skill: [], after: [], actions: [] });
    const entry = arrivals.get(frame);
    if (preparedNotes?.arrivals && !entry.active) {
      entry.active = true;
      active.push([frame, entry]);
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
  const replay = createScoreReplay({ musicLengthMs, scoreNote, retainNotes, compact: preparedNotes?.compact });
  let previousFrame = -1;
  const dynamicFrames = (preparedNotes?.arrivals ? active : [...arrivals]).sort((a,b)=>a[0]-b[0]), noteFrames = preparedNotes?.frames ?? [];
  const empty = { notes: [], before: [], skill: [], after: [], actions: [] };
  let dynamicIndex = 0, noteIndex = 0;
  while (dynamicIndex < dynamicFrames.length || noteIndex < noteFrames.length) {
    const frame = Math.min(dynamicFrames[dynamicIndex]?.[0] ?? Infinity, noteFrames[noteIndex]?.[0] ?? Infinity);
    const entries = dynamicFrames[dynamicIndex]?.[0] === frame ? dynamicFrames[dynamicIndex++][1] : empty;
    const inputNotes = noteFrames[noteIndex]?.[0] === frame ? noteFrames[noteIndex++][1] : entries.notes;
    if (frame > previousFrame + 1) {
      // A query can leave the cursor in the past, and an after-score command
      // can invalidate a bucket. Flush on the actual next frame, not on the
      // previous frame again or only when the next judgement arrives.
      if (previousFrame >= 0) replay.calculate(clock.at(previousFrame + 1).timeMs);
      if (frame > previousFrame + 2) replay.calculate(clock.at(frame - 1).timeMs);
    }
    entries.before.forEach(replay.addFactor);
    beforeInputs(inputNotes, frame);
    inputNotes.forEach(replay.addNote);
    replay.calculate(clock.at(frame).timeMs);
    if (entries.skill.length) {
      entries.skill.forEach(replay.addFactor);
      replay.calculate(clock.at(frame).timeMs);
    }
    entries.after.forEach(replay.addFactor);
    for (const run of entries.actions) run(replay);
    if (entries.active) {
      entries.before.length = entries.skill.length = entries.after.length = entries.actions.length = 0;
      entries.active = false;
    }
    previousFrame = frame;
  }
  // Include authored timestamps ahead of early AP input and delayed releases.
  replay.calculate(Math.max(musicLengthMs, clock.at(previousFrame + 1).timeMs));
  return replay;
}

// Ideal inputs arrive in timestamp order. A note outside a factor bucket
// cannot rewind a factor: every previously registered command is dated at
// or before its arrival clock, strictly before this note. Keep every note
// in factor buckets (including later arrivals that undo a bucket), plus the
// first note in each constant-factor gap. The native replay still handles
// owner order, command arrivals and float32 undo. Only the final factors
// are shared; the calculator scores every note with its own combo and weight.
export function createIdealFactorReplay(events,frameRate){
 const frames=events.map(event=>scoreFrame(event.timeMs));
 function lowerBound(frame){
  let lo=0,hi=frames.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid]<frame)lo=mid+1;else hi=mid;}
  return lo;
 }
 const clock=createFrameClock({frameRate});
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
  replayScoreTimeline({events:notes,commands,frameRate,retainNotes:false,scoreNote(note,state){
   factors[note.scoreIndex]=Math.fround(state.general+state.perfect);
   return {score:0};
  }});
  for(let i=0;i<notes.length;i++){
   const start=notes[i].scoreIndex,end=notes[i+1]?.scoreIndex??events.length;
   if(end>start+1)factors.fill(factors[start],start+1,end);
  }
 };
}
