import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
import { createScoreReplay, compareScoreFactors, createIdealFactorReplay, scoreFrame } from './formal-score-replay.mjs';
import { createOrdinarySkillLifecycle } from './formal-performance-state.mjs';
import { calculateFormalNoteCore } from './formal-note-core.mjs';
import { createTimingJudgementResolver } from './performance-scenarios.mjs';

/** Score generated AP policies without exporting and parsing a judgement file
 * for every order/clock. Null delegates to explicit performance replay. */
export function createApTimingReplay(rules, timeline, { power, skills, pipeline }, clocks = new Map()) {
  const { events, skillTimes, convertedNoteCount, difficultyFactor } = timeline;
  const perfect = rules.tables.LiveJudgementParameter.find(row => row._noteSimulateJudgement === 5);
  const setting = key => Number(rules.tables.LiveSettings.find(row => row._key === key)?._value);
  const maximumLife = setting('life_base');
  const judge = createTimingJudgementResolver(rules);
  // A life threshold reachable only through overheal needs the explicit
  // life controller and its input-time queries. Other thresholds have a
  // constant truth value throughout the full-life to double-life range.
  const needsOverheal = ({ condition }) => condition.kind === 'life_at_least'
    && condition.threshold > maximumLife && condition.threshold <= 2 * maximumLife;
  if (perfect._damage !== 0 || !(maximumLife > 0 && maximumLife <= 0x3fffffff)
    || pipeline.context.effects.some(e => e.phase === 'note_score' || e.phase === 'fixed_score')
    || skills.some(s => s.liveEffects.some(needsOverheal) || s.supportEffects.some(e =>
      (e.type === 12006 && e.targets.includes(5) && e.value !== 5)
      || (e.type === 3001 && !(e.value >= 0 && e.value <= 0x7fffffff - 2 * maximumLife))))
    || events.some(event => judge({ ...event, timingOffsetMs: 0 }) !== 5)) return null;

  // AP and nonnegative recovery keep life positive. Combo at the final
  // execution is the strict chart-time prefix even for out-of-order arrivals:
  // inserting an earlier note invalidates its own and every later bucket.
  const common = { totalPower: power.total.total, scoreAdjustmentFactor: setting('note_score_adjustment_factor'),
    musicScoreLevelFactor: difficultyFactor, judgementFactorPercent: perfect._scorePercent, convertedNoteCount,
    luckScoreFactorPercent: 100, eventBonusFactor: 1, lifeOnusFactor: setting('note_score_life_onus_factor'),
    assistModeNoteScoreFactor: 1, currentLife: maximumLife };
  const groups = new Map();
  const notes = events.map(event => {
    const key = event.weight + '|' + event.comboFactor;
    if (!groups.has(key)) groups.set(key, new Map());
    return { ...event, judgement: 5, values: groups.get(key), frame: 0, bucket: scoreFrame(event.timeMs) };
  });
  function scoreAt(note, factor) {
    let result = note.values.get(factor);
    if (!result) {
      result = calculateFormalNoteCore({ ...common, noteFactorPercent: note.weight,
        comboBonusFactor: note.comboFactor, scoreUpFactor: factor });
      note.values.set(factor, result);
    }
    return result;
  }
  const scoreNote = (note, state) => scoreAt(note, Math.fround(state.general + state.perfect));
  const factors = new Float32Array(notes.length);
  const independent = !skills.some(s => s.liveEffects.some(e => e.cumulative || e.release?.includes(5)));
  const musicLengthMs = Math.max(events.at(-1).timeMs, ...skillTimes);
  const life = { at: () => maximumLife, add: () => {} };
  const ordered = notes.slice();
  // Consecutive policies consume the score immediately, so the native replay
  // can clear and reuse its 40 ms buckets across clocks and skill orders.
  const compact = { buckets: [] };
  // On an untouched stretch chart order equals arrival order. Reuse the
  // sum of individually rounded notes, keyed by the exact post-rewind factor.
  const spans = [];
  function fixedSpan(first, endBucket, factor) {
    const byEnd = spans[first] ??= new Map();
    let byFactor = byEnd.get(endBucket);
    if (!byFactor) byEnd.set(endBucket, byFactor = new Map());
    let span = byFactor.get(factor);
    if (!span) {
      let score = 0, next = first;
      while (next < notes.length && notes[next].bucket < endBucket) {
        const value = scoreAt(notes[next++], factor).score;
        if (value < 0) throw new Error('Invalid replay note score');
        score += value;
      }
      byFactor.set(factor, span = { next, score });
    }
    return span;
  }
  return ({ order, adjustments }, { frameRate, phaseMs = 0, biasMs = 0 }) => {
    const key = frameRate + '/' + phaseMs;
    if (!clocks.has(key)) clocks.set(key, { clock: createFrameClock({ frameRate, phaseMs }) });
    const schedule = clocks.get(key), { clock } = schedule;
    const onTime = independent && !adjustments.length;
    const replay = onTime ? null : createScoreReplay({ musicLengthMs, retainNotes: false, scoreNote, compact });
    const lifecycle = createOrdinarySkillLifecycle({ skills, skillTimes, skillOrder: order, clock, life,
      skillEndFrame, trace: false, onFactor: replay?.addFactor });
    const boundaries = [0];
    let firstCount = Infinity, lastCount = -1;
    for (const [position, start] of skillTimes.entries()) {
      boundaries.push(clock.indexAt(start));
      const skill = skills[order[position]];
      for (const effect of skill.liveEffects) {
        const end = skillEndFrame(clock, start, effect.durationRawMs);
        boundaries.push(end.frame);
        if (effect.cumulative || effect.release?.includes(5)) {
          firstCount = Math.min(firstCount, end.startFrame);
          lastCount = Math.max(lastCount, end.frame);
        }
      }
    }
    boundaries.sort((a,b) => a-b);
    if (onTime) {
      // Without a count or PERFECT release, only activation and expiry
      // can emit commands. The ordinary ideal replay still handles every
      // arrival and float32 rewind using this exact clock phase.
      if (clock.indexAt(notes.at(-1).timeMs) >= 100000) return null;
      for (let i=0;i<boundaries.length;i++) if (boundaries[i]!==boundaries[i-1]) lifecycle.advance(boundaries[i]);
      schedule.replay ??= createIdealFactorReplay(events, frameRate, clock);
      schedule.replay(lifecycle.commands.sort(compareScoreFactors), factors);
      let score=0;
      for (let i=0;i<notes.length;i++) score+=scoreAt(notes[i], factors[i]).score;
      return score;
    }
    schedule.frames ??= Int32Array.from(events, e => clock.indexAt(e.timeMs));
    for (let i=0;i<notes.length;i++) notes[i].frame=schedule.frames[i];
    let firstDynamic = firstCount, lastDynamic = lastCount;
    for (const row of adjustments) {
      const note = notes[row.scoreIndex], timingOffsetMs = row.timingOffsetMs + biasMs;
      if (judge({ ...note, timingOffsetMs }) !== 5) return null;
      note.frame = clock.indexAt(note.timeMs + timingOffsetMs);
      firstDynamic = Math.min(firstDynamic, note.frame, schedule.frames[row.scoreIndex]);
      lastDynamic = Math.max(lastDynamic, note.frame, schedule.frames[row.scoreIndex]);
    }
    // AP shifts only move notes past nearby neighbours. Insert into a
    // reusable buffer, keeping chart order on equal arrival frames.
    const inputs = adjustments.length ? ordered : notes;
    if (adjustments.length) for (let i=0;i<notes.length;i++) {
      const note = notes[i];
      let j = i;
      while (j && inputs[j - 1].frame > note.frame) {
        inputs[j] = inputs[j - 1];
        j--;
      }
      inputs[j] = note;
    }
    if (inputs.at(-1).frame >= 100000) return null;
    let i = 0, j = 0, frame = 0, settled = 0;
    while (i < inputs.length || j < boundaries.length) {
      frame = Math.min(inputs[i]?.frame ?? Infinity, boundaries[j] ?? Infinity);
      // Between skill boundaries, outside both chart and arrival times of
      // moved notes, whole on-time buckets have one final factor. Keep both
      // boundary buckets in native replay: expiry may be stamped as early
      // as the preceding clock tick, and a rewind can leave f32 residue.
      if (frame !== boundaries[j] && (frame < firstDynamic || frame > lastDynamic)) {
        const from = Math.max(boundaries[j - 1], frame > lastDynamic ? lastDynamic : -1);
        const to = Math.min(boundaries[j] ?? Infinity, frame < firstDynamic ? firstDynamic : Infinity);
        const end = to === Infinity ? Infinity : scoreFrame(clock.timeAt(to - 1));
        if (inputs[i].bucket > scoreFrame(clock.timeAt(from)) && inputs[i].bucket < end) {
          replay.calculate(clock.timeAt(frame));
          const factor = Math.fround(replay.state.general + replay.state.perfect);
          const span = fixedSpan(i, end, factor);
          settled += span.score;
          i = span.next;
          frame = inputs[i - 1].frame;
          continue;
        }
      }
      const advance = boundaries[j] === frame || (frame >= firstCount && frame <= lastCount);
      while (boundaries[j] === frame) j++;
      const now = clock.timeAt(frame);
      const first = i;
      while (i < inputs.length && inputs[i].frame === frame) replay.addNote(inputs[i++]);
      // Empty frames only move the cursor forward. No new commands can
      // arrive there. The two calculations at a skill frame stay distinct.
      replay.calculate(now);
      if (advance && lifecycle.advance(frame, inputs.slice(first, i))) replay.calculate(now);
    }
    return settled + replay.calculate(Math.max(musicLengthMs, clock.timeAt(frame + 1)));
  };
}
