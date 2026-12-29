import { createOrdinaryScoreBound } from './ordinary-score-bound.mjs';
import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
import { formalJudgementType } from './formal-judgement.mjs';
import { apTimingClocks, apPolicyNote, apPolicyWindow } from './ap-timing-plan.mjs';

const manual = event => [1,20,40].includes(event.type) && event.kind === 'authored';

// Every policy is scored at every declared phase. Automatic notes cannot
// move earlier to advance a cumulative boost before their own timestamp.
// Prefer a clock with few such exact hits, shared by the entire search.
function boundClock(events) {
  const fixed = events.filter(event => !manual(event));
  let best, fewest = Infinity;
  for (const phaseMs of apTimingClocks(60)) {
    const clock = createFrameClock({frameRate:60, phaseMs});
    let hits = 0;
    for (const {timeMs} of fixed) if (clock.at(clock.indexAt(timeMs)).timeMs === timeMs) hits++;
    if (hits < fewest) { best = clock; fewest = hits; }
    if (!fewest) break;
  }
  return best;
}

// Once a bucket has executed, only an insertion into it or an earlier
// bucket can replay it. A note must lie in the bucket's 40 ms interval
// extended backwards by its maximum lag. Multiple inputs in one frame
// cause at most one rewind. Skill commands have their own arrival lag.
function applicationLimit(events, noteLag, skillLag) {
  let left = 0, peak = 0;
  for (let i = 0; i < events.length; i++) {
    while (events[i].timeMs - events[left].timeMs >= 40 + noteLag) left++;
    peak = Math.max(peak, i - left + 1);
  }
  const frames = lag => Math.ceil((40 + lag) * 60 / 1000) + 1;
  return 1 + Math.min(peak, frames(noteLag)) + frames(skillLag);
}

/** The robust plan score is <= its replay at any one tested clock. Relax each
 * manual input to its entire AP window in that clock. For each skill, count
 * every note at its earliest possible frame at/after activation, including
 * notes whose windows straddle activation. Independent choices overestimate
 * concurrent counters; they never remove a legal timing plan. */
export function createApTimingScoreBound({ rules, policyOnly = false, ...options }) {
  const { song, pairSkills } = options;
  const { events } = song.timeline;
  const maximumLife = Number(rules.tables.LiveSettings.find(r => r._key === 'life_base')._value);
  const relaxedSkills = new Map();
  for (const [key, skill] of pairSkills) {
    if (skill.supportEffects.some(e => e.type === 12006 && e.targets.includes(5) && e.value !== 5)
      || skill.liveEffects.some(e => e.release?.includes(5) || e.rate < 0)) return null;
    // Recovery can activate an overheal condition. Granting every potentially
    // active positive effect relaxes the team/order-dependent life history.
    const liveEffects = skill.liveEffects.map(e => ({...e, active: e.active ||
      e.condition?.kind === 'life_at_least' && e.condition.positive && e.condition.threshold <= 2 * maximumLife}));
    relaxedSkills.set(key, {...skill,liveEffects});
  }
  const durations = new Set();
  let duration = 0;
  for (const {liveEffects} of relaxedSkills.values()) for (const effect of liveEffects) {
    durations.add(effect.durationRawMs);
    if (effect.cumulative) duration = Math.max(duration, effect.durationMs);
  }
  function compile(clock, policy) {
    let noteLag = 0, skillLag = 0;
    const choices = events.map(event => {
      const window = manual(event) ? rules.tables.LiveJudgementTiming.find(row => row._assistLevel === 0
        && row._noteSimulateJudgement === 5 && row._noteJudgementType === formalJudgementType(event.type,event.critical)) : null;
      let early = window?._beforeMs ?? 0, late = window?._afterMs ?? 0;
      // At the tested positive bias, an adjusted key stays within these
      // extrema. A removed adjustment or an unadjusted key stays at zero.
      if (policy && window) {
        if (song.timeline.skillTimes.some(start => apPolicyNote(event.timeMs, start, duration))) {
          early = Math.min(early, apPolicyWindow.early);
          late = Math.min(late, apPolicyWindow.late);
        } else early = late = 0;
      }
      const first = clock.indexAt(Math.max(0,event.timeMs-early));
      const last = clock.indexAt(event.timeMs+late);
      noteLag = Math.max(noteLag,clock.at(last).timeMs-event.timeMs);
      return {first,last};
    });
    const starts = song.timeline.skillTimes;
    const lastFrames = starts.map(start => clock.indexAt(start));
    for (const [i, start] of starts.entries()) for (const raw of durations) {
      const end = skillEndFrame(clock,start,raw);
      lastFrames[i] = Math.max(lastFrames[i], end.frame);
      skillLag = Math.max(skillLag,clock.at(end.frame).timeMs-end.timeMs,clock.at(end.startFrame).timeMs-start);
    }
    const lag = Math.max(noteLag, skillLag);
    const regular = events.every(e => Number.isSafeInteger(e.timeMs) && e.timeMs >= 0 && e.timeMs+lag < 2**20);
    const inputWindows = {clock, choices, applicationLimit: Infinity};
    if (regular && policy) {
      // Even during a rewind a previous skill has expired before the
      // next starts if its last possible end command has already arrived.
      inputWindows.maxOverlap = Math.max(...starts.map(start => starts.filter((other,i) =>
        other <= start && lastFrames[i] >= clock.indexAt(start)).length));
      inputWindows.applicationLimit = applicationLimit(events, noteLag, skillLag);
      inputWindows.possibleFrames = new Set();
      for (const {first,last} of choices)
        for (let frame = first; frame <= last; frame++) inputWindows.possibleFrames.add(frame);
    } else if (regular) {
      inputWindows.applicationLimit = 2 * (Math.ceil((40 + lag) * 60 / 1000) + 2) + 1;
    }
    return createOrdinaryScoreBound({...options,pairSkills:relaxedSkills,metric:'maximumScore',frameRate:60,inputWindows});
  }

  if (policyOnly) return compile(boundClock(events), true);
  // Independent per-key window queries keep the phase-zero bound. Only
  // a robust policy score is bounded by any one of the tested clocks.
  const bound = compile(createFrameClock({frameRate:60}), false);
  let policyBound;
  bound.withPolicyCutoff = (...args) => {
    policyBound ??= compile(boundClock(events), true);
    return policyBound.withCutoff(...args);
  };
  return bound;
}
