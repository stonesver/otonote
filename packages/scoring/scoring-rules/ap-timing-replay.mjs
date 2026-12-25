import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
import { createScoreReplay, compareScoreFactors, createIdealFactorReplay } from './formal-score-replay.mjs';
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
    return { ...event, judgement: 5, values: groups.get(key), frame: 0 };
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
  const frameNotes = [];
  return ({ order, adjustments }, { frameRate, phaseMs = 0, biasMs = 0 }) => {
    const key = frameRate + '/' + phaseMs;
    if (!clocks.has(key)) clocks.set(key, { clock: createFrameClock({ frameRate, phaseMs }) });
    const schedule = clocks.get(key), { clock } = schedule;
    const onTime = independent && !adjustments.length;
    const replay = onTime ? null : createScoreReplay({ musicLengthMs, retainNotes: false, scoreNote });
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
    for (const row of adjustments) {
      const note = notes[row.scoreIndex], timingOffsetMs = row.timingOffsetMs + biasMs;
      if (judge({ ...note, timingOffsetMs }) !== 5) return null;
      note.frame = clock.indexAt(note.timeMs + timingOffsetMs);
    }
    const inputs = adjustments.length ? notes.slice().sort((a,b) => a.frame - b.frame) : notes;
    if (inputs.at(-1).frame >= 100000) return null;
    let i = 0, j = 0, frame = 0;
    while (i < inputs.length || j < boundaries.length) {
      frame = Math.min(inputs[i]?.frame ?? Infinity, boundaries[j] ?? Infinity);
      // Outside cumulative/release windows only activation and expiry
      // can change factors. All inputs still reach native score rollback.
      const advance = boundaries[j] === frame || (frame >= firstCount && frame <= lastCount);
      while (boundaries[j] === frame) j++;
      const now = clock.at(frame).timeMs;
      frameNotes.length = 0;
      while (inputs[i]?.frame === frame) {
        const note = inputs[i++];
        frameNotes.push(note);
        replay.addNote(note);
      }
      // Empty frames only move the cursor forward. No new commands can
      // arrive there. The two calculations at a skill frame stay distinct.
      replay.calculate(now);
      if (advance && lifecycle.advance(frame, frameNotes)) replay.calculate(now);
    }
    return replay.calculate(Math.max(musicLengthMs, clock.at(frame + 1).timeMs));
  };
}
