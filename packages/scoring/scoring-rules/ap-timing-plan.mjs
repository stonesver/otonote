import { createFormalSongCalculator, prepareFormalChart } from './formal-song-score.mjs';
import { createPerformanceSongCalculator } from './formal-performance-replay.mjs';
import { createApTimingReplay } from './ap-timing-replay.mjs';
import { createFrameClock } from './formal-frame-clock.mjs';
import { formalJudgementType } from './formal-judgement.mjs';
import { skillOrdersFor } from './skill-order-sampling.mjs';
import { stableSnapshotHash } from '../scoring-engine.mjs';

export const AP_TIMING_PLAN_VERSION = 'ap-timing-plan-v3';
const timingVersion = 'ournotes-performance-timing-v1';
const frameRates = [60, 120];
const toleranceMs = 5;
const policies = [0,-20,-25,-30,-40,20];
export const apPolicyWindow = { early: -Math.min(...policies) - toleranceMs, late: Math.max(...policies) + toleranceMs };
export const apPolicyNote = (time, start, duration) => time > start + 50 && time < start + duration;
const identity = order => order.join(',');
const better = (a, b) => b.minimum - a.minimum || b.margin - a.margin || a.adjustments.length - b.adjustments.length;

/** These are uniform reference clocks, not a recording or a device guarantee.
 * 60/120 Hz timestamps have three fractional residues. Midpoints cover all
 * integer timestamp alignments; zero is retained as the published reference. */
export function apTimingClocks(frameRate) {
  return [0, ...Array.from({ length: frameRate === 60 ? 50 : 25 }, (_, i) => (i + .5) / 3)];
}

export function apTimingPerformance(timeline, plan, { frameRate = 60, phaseMs = 0, biasMs = 0 } = {}) {
  const offsets = new Map(plan.adjustments.map(row => [row.scoreIndex, row.timingOffsetMs + biasMs]));
  const clock = createFrameClock({ frameRate, phaseMs });
  return { version: timingVersion, chartId: timeline.chartId, chartHash: timeline.chartHash,
    frameRate, framePhaseMs: phaseMs, skillOrder: [...plan.order],
    judgements: timeline.events.map(({ scoreIndex, timeMs }) => {
      const timingOffsetMs = offsets.get(scoreIndex) ?? 0;
      return { scoreIndex, timeMs, timingOffsetMs, missed: false, inputFrame: clock.indexAt(timeMs + timingOffsetMs) };
    }) };
}

/** Exact comparison of the declared uniform policies and every skill order,
 * retaining the operation-reduced witnesses from the previous search. This
 * finite policy model does not enumerate independent per-key AP offsets. */
export function createApTimingCalculator(rules, chart, { scorePrecision = 'full', eventAdapters = [] } = {}) {
  const timeline = prepareFormalChart(rules, { ...chart, sourceReleaseId: chart.sourceReleaseId ?? rules.sourceReleaseId });
  const ideal = createFormalSongCalculator(rules, chart, { scorePrecision, eventAdapters, sparseFactors: true, timeline });
  const clocks = new Map();
  const rulesHash = stableSnapshotHash(rules);
  const engine = createPerformanceSongCalculator(rules, chart, {
    eventAdapters, _context: { timeline }, performance: apTimingPerformance(timeline, { order: [0,1,2,3,4], adjustments: [] }) });
  const manual = timeline.events.filter(event => [1,20,40].includes(event.type) && event.kind === 'authored');
  const sources = new Map(chart.notes.map(note => [note.id,note]));
  const windowFor = event => rules.tables.LiveJudgementTiming.find(row => row._assistLevel === 0 && row._noteSimulateJudgement === 5
    && row._noteJudgementType === formalJudgementType(event.type, event.critical));
  const adjustmentFor = (event, offset) => {
    const window=windowFor(event),source=sources.get(event.noteId),node=source?.nodes?.[event.nodeIndex??0]??source;
    const next=event.type===20?timeline.events.find(n=>n.noteId===event.noteId&&n.timeMs>event.timeMs):null;
    const margin=Math.min(window._beforeMs+offset,window._afterMs-offset,event.timeMs+offset,next?next.timeMs-event.timeMs-offset-1:Infinity);
    return {scoreIndex:event.scoreIndex,noteId:event.noteId,nodeIndex:event.nodeIndex??null,timeMs:event.timeMs,
      position:node?.position??0,size:node?.size??1,timingOffsetMs:offset,apEarlyMs:window._beforeMs,apLateMs:window._afterMs,apMarginMs:margin};
  };
  function calculate(draft, { includeTrace = false } = {}) {
    const regular = ideal.calculate(draft);
    const skills = regular.skills;
    const cumulative = skills.flatMap((skill, slot) => skill.liveEffects.filter(effect => effect.active && effect.cumulative).map(effect => ({ slot, effect })));
    const context = stableSnapshotHash({ version: AP_TIMING_PLAN_VERSION, search: 'cumulative-timing-benefit-v1', rulesHash, chartHash: timeline.chartHash,
      power: regular.power, skills, event: draft.modifiers?.event ?? null });
    const saved = draft.modifiers?.apTimingPlan;
    const prepared = engine.prepare(draft);
    const scorePolicy = saved ? null : createApTimingReplay(rules, timeline, prepared, clocks);
    let plan;
    const scores = new WeakMap(), onTimeInputs = [];
    const run = (candidate, condition, trace = false) => {
      const inputs = candidate.adjustments.length ? candidate.adjustments : onTimeInputs;
      let cached = scores.get(inputs);
      if (!cached) scores.set(inputs,cached=new Map());
      const key = `${candidate.order}|${condition.frameRate??60}|${condition.phaseMs??0}|${inputs.length ? condition.biasMs??0 : 0}`;
      if (!trace && cached.has(key)) return {expectedScore:cached.get(key)};
      const replay = () => engine.withPerformance(apTimingPerformance(timeline, candidate, condition));
      if (trace) return replay().calculate(draft, { includeTrace: true });
      const expectedScore = scorePolicy?.(candidate, condition) ?? replay().calculateScore(draft, prepared);
      cached.set(key,expectedScore); return {expectedScore};
    };
    const nominal = { frameRate: 60, phaseMs: 0, biasMs: 0 };
    const otherScreens = [{ ...nominal, phaseMs: 1 }, { ...nominal, frameRate: 120 }, { ...nominal, frameRate: 120, phaseMs: 1 }];
    // A prefix below the cutoff already loses. Never use a partial
    // minimum as a score, or prune equality before the policy tie-breaks.
    const minimum = (candidate, conditions, cutoff = -Infinity, value = Infinity) => {
      for (const condition of conditions) {
        if (value < cutoff) return -Infinity;
        value = Math.min(value, run(candidate, condition).expectedScore);
      }
      return value;
    };
    const quickConditions = frameRates.flatMap(frameRate => [0,1].flatMap(phaseMs => [-toleranceMs,0,toleranceMs].map(biasMs => ({ frameRate, phaseMs, biasMs }))));
    const assess = (candidate, incumbent = null) => {
      const rates=[];
      for (const frameRate of frameRates) {
        const outcomes=[];
        // Bias applies only to moved inputs. On time all three conditions
        // coincide, and the extrema tie-break selects zero bias.
        const biases = candidate.adjustments.length ? [-toleranceMs,0,toleranceMs] : [0];
        for (const phaseMs of apTimingClocks(frameRate)) for (const biasMs of biases) {
          const condition={frameRate,phaseMs,biasMs},score=run(candidate,condition).expectedScore;
          // The robust score is the minimum over ALL conditions. Any one is
          // an upper bound, so a losing prefix safely excludes this policy.
          if (incumbent && (score < incumbent.minimum || score === incumbent.minimum
            && (candidate.margin < incumbent.margin || candidate.margin === incumbent.margin
              && candidate.adjustments.length >= incumbent.adjustments.length))) return null;
          outcomes.push({...condition,score});
        }
        const nominal=outcomes.filter(row=>row.biasMs===0),favorable=nominal.reduce((a,b)=>b.score>a.score?b:a);
        const ranked=[...outcomes].sort((a,b)=>a.score-b.score||Math.abs(a.biasMs)-Math.abs(b.biasMs)||a.phaseMs-b.phaseMs);
        const lowest=ranked[0],highest=[...outcomes].sort((a,b)=>b.score-a.score||Math.abs(a.biasMs)-Math.abs(b.biasMs)||a.phaseMs-b.phaseMs)[0];
        rates.push({frameRate,referenceScore:nominal[0].score,minimumScore:lowest.score,maximumScore:highest.score,
          minimumCondition:{phaseMs:lowest.phaseMs,biasMs:lowest.biasMs},maximumCondition:{phaseMs:highest.phaseMs,biasMs:highest.biasMs},
          baselineScore:run({...candidate,adjustments:[]},{frameRate}).expectedScore,favorable:{phaseMs:favorable.phaseMs,score:favorable.score}});
      }
      return {rates,minimum:Math.min(...rates.map(row=>row.minimumScore))};
    };
    if (scorePrecision !== 'screen' && saved?.version === AP_TIMING_PLAN_VERSION && saved.context === context) {
      // Stored scores are derived data. Rebuild operations and rescore them.
      const seen=new Set();
      const adjustments=saved.adjustments.map(row=>{
        const event=manual.find(n=>n.scoreIndex===row.scoreIndex);
        if(!event||seen.has(row.scoreIndex)||!Number.isSafeInteger(row.timingOffsetMs))throw Error('保存的微操音符无效');
        seen.add(row.scoreIndex);const adjustment=adjustmentFor(event,row.timingOffsetMs);
        if(adjustment.apMarginMs<toleranceMs)throw Error('保存的微操超出 AP 操作余量');return adjustment;
      });
      plan={...structuredClone(saved),adjustments,toleranceMs,chartId:timeline.chartId,chartHash:timeline.chartHash};
      const checked=assess(plan);plan.rates=checked.rates;plan.score=checked.minimum;
      plan.apMarginMs=adjustments.length?Math.min(...adjustments.map(row=>row.apMarginMs)):50;
      // A shared plan is only a witness. Its stored proof is not trusted.
      plan.search={screenedOrders:0,refinedOrders:1,policies:[],phaseClasses:77,optimality:'saved_witness'};
    } else {
      const empty = order => ({ order, adjustments: [], margin: 50 });
      let candidates;
      // Fixed boosts retain chart-time coverage. Native float32 rollback can
      // alter rounding, but that alone does not warrant an input guide.
      // The independent AP window solver still retains those exact differences.
      if (!cumulative.length) candidates = [...new Map([regular.bestOrder,...skillOrdersFor(scorePrecision)].map(order=>[identity(order),order])).values()].map(empty);
      else {
        // Every sampled order gets timing policies before any order is cut.
        // Full scoring checks all 120 orders; screening uses 10 balanced orders.
        const selected = [...new Map([regular.bestOrder,...skillOrdersFor(scorePrecision)].map(order=>[identity(order),order])).values()];
        // Only the positions of cumulative effects determine movable notes.
        // Each order still has its own score and stable place in the shortlist.
        const byPosition = new Map();
        function policiesAt(positions) {
          const windows = cumulative.map(({ effect }, i) => ({ start: timeline.skillTimes[positions[i]], duration: effect.durationMs }));
          const adjustable = manual.filter(event => windows.some(w => apPolicyNote(event.timeMs, w.start, w.duration)));
          return policies.map(offset => {
            const adjustments = offset === 0 ? [] : adjustable
              .flatMap(event => {
                const adjustment=adjustmentFor(event,offset);
                return adjustment.apMarginMs<toleranceMs?[]:[adjustment];
              });
            return { adjustments, margin: adjustments.length ? Math.min(...adjustments.map(row => row.apMarginMs)) : 50 };
          });
        }
        candidates = selected.flatMap(order => {
          const positions = cumulative.map(({ slot }) => order.indexOf(slot));
          const key = identity(positions);
          if (!byPosition.has(key)) byPosition.set(key, policiesAt(positions));
          return byPosition.get(key).map(policy => ({ order, ...policy }));
        });
      }
      // Only the first six and the best on-time policy enter reduction.
      // Keep the nominal 60 Hz score as an independent upper bound on the
      // robust objective, even for policies outside that shortlist.
      const shortlistSize = 6, leaders = [];
      let bestOnTime = -Infinity;
      for (const candidate of candidates) {
        const cutoff = leaders[shortlistSize - 1] ?? -Infinity;
        candidate.upper = run(candidate, nominal).expectedScore;
        candidate.minimum = minimum(candidate, otherScreens,
          candidate.adjustments.length ? cutoff : Math.min(cutoff, bestOnTime), candidate.upper);
        if (!candidate.adjustments.length) bestOnTime = Math.max(bestOnTime, candidate.minimum);
        if (candidate.minimum > cutoff) {
          leaders.push(candidate.minimum);
          leaders.sort((a,b) => b-a);
          if (leaders.length > shortlistSize) leaders.pop();
        }
      }
      const ranked = [...candidates].sort(better);
      if(scorePrecision==='screen'){
        const best=ranked[0];
        return {...regular,expectedScore:best.minimum,minimumScore:best.minimum,maximumScore:best.minimum,
          bestOrder:best.order,scoreDistribution:undefined,performanceScenario:{profile:'ap_timing'},
          apTimingScreen:{score:best.minimum,onTimeScore:bestOnTime,
            order:best.order,adjustments:best.adjustments,orders:new Set(candidates.map(c=>identity(c.order))).size},
          scorePrecision:'screen'};
      }
      // Prune unnecessary operations against both rates and timing perturbations.
      // The final comparison below rechecks complete uniform phase classes.
      const shortlist = ranked.slice(0,shortlistSize).map(candidate => ({...candidate}));
      for(const candidate of shortlist)candidate.minimum=minimum(candidate,quickConditions);
      shortlist.sort(better);shortlist.splice(3);
      const onTime = ranked.find(candidate=>candidate.adjustments.length===0);
      if (onTime) shortlist.push({ ...onTime });
      for (const candidate of shortlist) {
        for (const adjustment of [...candidate.adjustments]) {
          const reduced = { ...candidate, adjustments: candidate.adjustments.filter(row => row !== adjustment) };
          const value = minimum(reduced, quickConditions, candidate.minimum);
          if (value >= candidate.minimum) { candidate.adjustments = reduced.adjustments; candidate.minimum = value; }
        }
        candidate.margin = candidate.adjustments.length ? Math.min(...candidate.adjustments.map(row => row.apMarginMs)) : 50;
        Object.assign(candidate,assess(candidate));
      }
      shortlist.sort(better);
      let best = shortlist[0];
      // Restore the original stable screen order for possible winners.
      // Phase 1 here is a heuristic only, never a proof condition.
      const contenders = candidates.filter(candidate => candidate.upper >= best.minimum);
      for (const candidate of contenders) if (candidate.minimum === -Infinity)
        candidate.minimum = minimum(candidate, otherScreens, -Infinity, candidate.upper);
      contenders.sort(better);
      for (const candidate of contenders) {
        const checked = assess(candidate,best);
        if (checked) {
          Object.assign(candidate,checked);
          if (better(candidate,best)<0) best=candidate;
        }
      }
      plan = { version: AP_TIMING_PLAN_VERSION, context, chartId: timeline.chartId, chartHash: timeline.chartHash,
        order: best.order, adjustments: best.adjustments, score: best.minimum, apMarginMs: best.margin, toleranceMs,
        rates: best.rates, search: { screenedOrders: new Set(candidates.map(c => identity(c.order))).size, refinedOrders: new Set(candidates.map(c => identity(c.order))).size,
          policies: cumulative.length ? policies : [0], phaseClasses: 77, optimality: 'policy_order_proven' } };
    }
    // Saved inputs are rescored too: an offset alone is not evidence of a gain.
    // Compare the same order across the same clocks, retaining robustness gains.
    if(plan.adjustments.length){
      const onTime=assess({...plan,adjustments:[]});
      plan.onTimeMinimumScore=onTime.minimum;
      if(!cumulative.length||plan.score<=onTime.minimum){
        plan={...plan,adjustments:[],apMarginMs:50,score:onTime.minimum,rates:onTime.rates};
      }
    }else plan.onTimeMinimumScore=plan.score;
    plan.minimumScore=plan.score;
    plan.maximumScore=Math.max(...plan.rates.map(rate=>rate.maximumScore));
    const reference = engine.withPerformance(apTimingPerformance(timeline, plan, { frameRate: 60 })).calculate(draft, { includeTrace });
    const result = { ...reference, expectedScore: plan.score, minimumScore: plan.minimumScore, maximumScore: plan.maximumScore,
      scoreDistribution: undefined, scorePrecision: 'ap_timing', orderCount: plan.search.refinedOrders,
      apTimingPlan: plan, performanceScenario: { profile: 'ap_timing' },
      performanceSummary: plan.adjustments.length ? '60／120 帧共用 AP 操作；按已检查时钟与统一 -5／0／+5 毫秒偏移中的较低分比较。' : '固定技能顺序的正拍 AP 估分。',
      warnings: [...reference.warnings, ...(plan.adjustments.length ? ['微操比较覆盖预设策略与技能顺序；不包含任意逐键独立时机，时钟与统一偏移情景不代表设备实测或逐键独立误差的保底。'] : [])] };
    if (includeTrace) {
      const variants = plan.rates.flatMap(rate => [
        { frameRate: rate.frameRate, phaseMs: 0, kind: 'reference' },
        ...(rate.favorable.score > rate.referenceScore ? [{ frameRate: rate.frameRate, phaseMs: rate.favorable.phaseMs, kind: 'alignment' }] : [])
      ]).map(condition => {
        const replay = run(plan, condition, true);
        return { ...replay.skillPlayback.variants[0], kind: 'explicit', timingCondition: condition };
      });
      result.skillPlayback = { ...reference.skillPlayback, variants };
    }
    return result;
  }
  return { calculate, timeline };
}
