import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
import { scoreFrame } from './formal-score-replay.mjs';
import { createJointPowerScoreBound } from './joint-power-score-bound.mjs';
import { createBonusConstrainedScoreBound } from './bonus-constrained-score-bound.mjs';

const positionMasks=[[0]];
for(let k=0;k<5;k++){
  const next=new Set();
  for(const mask of positionMasks[k])for(let i=0;i<5;i++)if(!(mask&(1<<i)))next.add(mask|(1<<i));
  positionMasks.push([...next]);
}

const unitRoundoff = 2 ** -24;
const gamma = n => n * unitRoundoff < 1 ? n * unitRoundoff / (1 - n * unitRoundoff) : Infinity;
const upward = n => Math.fround(n * (1 + 2 ** -23));

/** Each ordinary command can be reapplied only while its 40 ms bucket can
 * still receive an input. With nonnegative arrival lag <= L, a bucket ending
 * at t is immutable after t+L. There are <=2 Calculate calls per ideal frame
 * (input and skill), and one final flush. Empty-gap calls use distinct frames.
 * Below 2^20 ms scoreFrame's float32 division still equals integer ceil(t/40).
 * Unusual clocks/timestamps fall back to the chart-wide call count. */
export function ordinaryReplayApplicationLimit(timeline, profiles, frameRate = 60) {
  const clock = createFrameClock({ frameRate });
  let lag = 0;
  const include = (time, frame) => {
    const arrival = clock.at(frame).timeMs;
    if (!Number.isSafeInteger(time) || time < 0 || arrival < time || arrival >= 2 ** 20) return false;
    lag = Math.max(lag, arrival - time); return true;
  };
  for (const event of timeline.events) {
    if (event.inputFrame != null || !include(event.timeMs, clock.indexAt(event.timeMs))) return Infinity;
  }
  for (const start of timeline.skillTimes) {
    if (!include(start, clock.indexAt(start))) return Infinity;
    for (const profile of profiles) for (const effect of profile.effects) {
      const end = skillEndFrame(clock, start, effect.durationRawMs);
      if (!include(end.timeMs, end.frame)) return Infinity;
    }
  }
  return 2 * (Math.ceil((40 + lag) * frameRate / 1000) + 2) + 1;
}

// A pure-band condition is impossible as soon as a required member is
// outside its band. Only switch profiles when this holds for every target.
export function createMixedBandCheck(rules, pairSkills) {
  const targets = new Set();
  for (const {liveEffects} of pairSkills.values()) for (const effect of liveEffects)
    if (effect.pureBand) targets.add(effect.bandTarget);
  if (!targets.size) return () => false;
  const {Character, MemberCard, SkillTarget} = rules.tables;
  const bands = SkillTarget.filter(t => targets.has(t._id)).map(t => t._bandID);
  const characters = new Map(Character.map(c => [c._id, c._bandID]));
  const byCard = new Map(MemberCard.map(m => ['member-card-' + m._id, characters.get(m._characterID)]));
  return required => bands.every(band => required.some(id => byCard.get(id) !== band));
}

// Pure-band and mixed-band versions of the same boost cannot stack.
// One larger rectangle covers either branch, including its two commands.
// Keep distinct durations, targets and all other effects independent.
function upperEffects(effects) {
  const branches = effects.filter(e => e.bandTarget != null);
  if (branches.length === 2) {
    const [a,b] = branches;
    if (a.bandTarget === b.bandTarget && a.pureBand !== b.pureBand &&
      a.type === 2000 && b.type === 2000 && a.durationRawMs === b.durationRawMs && a.rate >= 0 && b.rate >= 0) {
      const weaker = a.rate < b.rate ? a : b;
      return effects.filter(e => e !== weaker);
    }
  }
  return effects;
}

/** Bound the ideal ordinary replay, including native float32 rewind residue.
 * This is not a bound for dynamic player inputs or Gekisou task rewards. */
export function createOrdinaryScoreBound({ song, pairSkills, legacyFactor, input, metric, frameRate = 60, localRewinds = true, assignmentBound = true, jointPowerBound = false, bonusConstraintBound = false, inputWindows = null, profileIds, profileIndex, mixedBand = false }) {
  // Audit adapters before either the envelope or homogeneous-team shortcut.
  song.upperBound(0, 1, { eventContext: input.draft.modifiers?.event });
  const clock = inputWindows?.clock ?? createFrameClock({ frameRate }), profiles = new Map(), canonical = new Map(), cache = new Map();
  // An event job interns identical live effects once. Expand their commands
  // once per chart (cumulative caps depend on the chart's note count).
  const compiled=new Map();
  for (const [key, skill] of pairSkills) {
    const id=profileIds?.get(key);
    if(id!==undefined&&compiled.has(id)){profiles.set(key,compiled.get(id));continue;}
    const eligible = skill.liveEffects.filter(e => (e.active || e.formationDependent) && !(mixedBand && e.pureBand));
    const effects = upperEffects(eligible).map(e => ({ type: e.type,
      formationDependent: e.formationDependent,
      value: Math.fround(Math.floor(Math.fround(Math.fround(e.rate) * 100000)) / 100000),
      durationRawMs: e.durationRawMs ?? e.durationMs, dynamic: Boolean(e.cumulative),
      ...(e.cumulative ? {cumulative:e.cumulative,updates:Number.isInteger(e.cumulative.maximum)&&e.cumulative.maximum>=0
        ? Math.min(song.timeline.events.length,e.cumulative.maximum) : song.timeline.events.length} : {}) }));
    const signature = JSON.stringify(effects);
    if(!canonical.has(signature))canonical.set(signature,{signature:canonical.size,effects,absolute:effects.reduce((n,e)=>n+Math.abs(e.value),0),
      commands:2*effects.reduce((n,e)=>n+(e.dynamic?e.updates+1:1),0),
      magnitude:2*effects.reduce((n,e)=>n+Math.abs(e.value)*(e.dynamic?e.updates+1:1),0)});
    profiles.set(key,canonical.get(signature));
    if(id!==undefined)compiled.set(id,canonical.get(signature));
  }
  const edgeProfiles=new WeakMap();
  const profileFor=edge=>{
    let profile=edgeProfiles.get(edge);
    if(!profile)edgeProfiles.set(edge,profile=profileIndex ? compiled.get(profileIds.get(edge.key)) : profiles.get(edge.key));
    return profile;
  };
  const uniqueProfiles = [...canonical.values()];
  const applicationLimit = inputWindows ? inputWindows.applicationLimit
    : localRewinds ? ordinaryReplayApplicationLimit(song.timeline, uniqueProfiles, frameRate) : Infinity;
  const supportBudget=()=>{
    const counts=new Map(),magnitudes=new Map();
    const top=map=>[...map.values()].sort((a,b)=>b-a).slice(0,5).reduce((a,b)=>a+b,0);
    // Each support is used at most once. Independent maxima relax all
    // member/pair constraints without duplicating a rare dynamic support.
    return {
      add(support,p){
        if(!counts.has(support)||p.commands>counts.get(support))counts.set(support,p.commands);
        if(!magnitudes.has(support)||p.magnitude>magnitudes.get(support))magnitudes.set(support,p.magnitude);
      },
      total:()=>({commands:top(counts),magnitude:top(magnitudes)*(1+1e-12)})
    };
  };
  const global=supportBudget();
  if(profileIndex)for(const [id,index] of profileIndex.supportProfiles)global.add(id,compiled.get(index));
  else for(const [key,p] of profiles)global.add(key.split('|')[1]??key,p);
  const globalBudget=global.total();
  let bucketCommands=Infinity;
  const replayError = (absolute, options, limit, budget) => {
    // A cumulative handle can be replaced once per judgement frame. Both its
    // old-value removal and new-value insertion contribute to the absolute
    // command sum; bounding command COUNT alone does not bound that sum.
    // Ideal AP counts only increase. A capped counter can change its handle
    // at most maximum times, regardless of the number of later judgements.
    const commands = budget?.commands??10 * Math.max(0, ...options.map(p => p.effects.reduce((n,e) => n + (e.dynamic ? e.updates+1 : 1), 0)));
    const variation = Math.max(1,...options.flatMap(p=>p.effects.map(e=>e.dynamic?e.updates+1:1)));
    const magnitude = budget?.magnitude??2 * absolute * variation;
    const calls = Math.min(limit, 4 * (song.timeline.events.length + commands + 1)), undo = commands * calls;
    if (inputWindows?.maxOverlap) {
      absolute = Math.min(absolute, inputWindows.maxOverlap * Math.max(...options.map(p => p.absolute)));
    }
    const stateError = gamma(2 * undo + 1) * (1 + absolute)
      // Sum bucket-delta errors over their command magnitudes, then replay
      // each bucket at most calls times. Multiplying the whole-song magnitude
      // by the number of commands again counts those magnitudes twice.
      + (1 + gamma(2 * undo + 1)) * calls * gamma(Math.max(0,Math.min(commands,bucketCommands)-1)) * magnitude;
    return { commands, error: stateError + unitRoundoff * (1 + 2 * absolute + stateError) };
  };
  const linearCache = new Map(), events = song.timeline.events;
  const indexAt = time => {
    let lo=0, hi=events.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(events[mid].timeMs<time)lo=mid+1;else hi=mid;}
    return lo;
  };
  const arrivals=new Map();
  for(const event of events){const frame=clock.indexAt(event.timeMs);arrivals.set(frame,(arrivals.get(frame)??0)+1);}
  const noteFrames=[...arrivals].sort((a,b)=>a[0]-b[0]);
  const possibleFrames = new Map();
  const framesForStart = startFrame => {
    if (!inputWindows) return noteFrames;
    if (!possibleFrames.has(startFrame)) {
      const counts = new Map();
      for (const {first,last} of inputWindows.choices) if (last >= startFrame) {
        const frame = Math.max(startFrame, first);
        counts.set(frame, (counts.get(frame) ?? 0) + 1);
      }
      possibleFrames.set(startFrame, [...counts].sort((a,b) => a[0]-b[0]));
    }
    return possibleFrames.get(startFrame);
  };
  const effectSpans=(start,e)=>{
    const end=skillEndFrame(clock,start,e.durationRawMs),last=indexAt(end.timeMs),c=e.cumulative;
    const rectangle=()=>[{first:indexAt(start),last,value:Math.max(0,e.value)}];
    if(!c||!Number.isInteger(c.unit)||c.unit<1||!Number.isInteger(c.maximum)||c.maximum<1
      ||!Number.isFinite(c.stepBP)||c.stepBP<0||!Number.isFinite(c.maximumBP)||c.maximumBP<=0
      ||c.stepBP*c.maximum>0x7fffffff||!Array.isArray(c.targets)||events.some(n=>n.inputFrame!=null))return rectangle();
    if(!c.targets.includes(5))return [];
    const spans=[];let count=0,previous=0;
    // AP lifecycles are independent of order/power. Count all matching notes
    // in the activation frame, exactly as UpdateStay/UpdateExecuteFrame do.
    // Each monotone increase contributes only until the authored end command.
    for(const [frame,notes] of framesForStart(end.startFrame)){
      if(frame<end.startFrame)continue;if(frame>=end.frame)break;
      count+=notes;
      const level=Math.min(c.maximum,Math.floor(Math.fround(Math.fround(count)/Math.fround(c.unit))));
      const raw=Math.fround(Math.min(c.maximumBP,Math.imul(level,c.stepBP))/10000);
      const rate=Math.fround(Math.floor(Math.fround(raw*100000))/100000),first=indexAt(clock.at(frame).timeMs);
      if(rate>previous&&first<last)spans.push({first,last,value:rate-previous});
      previous=rate;
    }
    return spans;
  };
  const spans = new Map(uniqueProfiles.map(p => [p.signature, song.timeline.skillTimes.map(start => p.effects.flatMap(e=>effectSpans(start,e)))]));
  // Independent activation positions relax member/support uniqueness. Count
  // every possible command in each native 40 ms bucket, including zero starts.
  if((!inputWindows || inputWindows.possibleFrames) && ![...pairSkills.values()].some(s=>s.liveEffects.some(e=>e.release?.includes(5)))
    &&uniqueProfiles.every(p=>p.effects.every(e=>!e.cumulative||Array.isArray(e.cumulative.targets)&&Number.isInteger(e.cumulative.unit)&&e.cumulative.unit>0&&Number.isInteger(e.cumulative.maximum)&&e.cumulative.maximum>0))
    &&events.every(e=>e.inputFrame==null)){
    const counts=new Map();
    const lastBucket = inputWindows ? scoreFrame(Math.max(events.at(-1).timeMs,...song.timeline.skillTimes)) + 49 : Infinity;
    for(const start of song.timeline.skillTimes){
      const maximum=new Map();
      for(const profile of uniqueProfiles){
        const local=new Map(),add=(time,n=1)=>{
          const bucket=Math.min(lastBucket,scoreFrame(time));
          local.set(bucket,(local.get(bucket)??0)+n);
        };
        for(const effect of profile.effects){
          const end=skillEndFrame(clock,start,effect.durationRawMs);add(start);add(end.timeMs);
          const c=effect.cumulative;if(!c||!c.targets.includes(5))continue;
          if(inputWindows){
            // Each frame with a possible AP input can replace this handle
            // at most once, even when multiple notes arrive together.
            for (const frame of inputWindows.possibleFrames) {
              if (frame >= end.startFrame && frame < end.frame) add(clock.at(frame).timeMs, 2);
            }
            continue;
          }
          let count=0,previous=0;
          for(const [frame,notes] of noteFrames){
            if(frame<end.startFrame)continue;if(frame>=end.frame)break;
            count+=notes;
            const level=Math.min(c.maximum,Math.floor(Math.fround(Math.fround(count)/Math.fround(c.unit))));
            const raw=Math.fround(Math.min(c.maximumBP,Math.imul(level,c.stepBP))/10000);
            const rate=Math.fround(Math.floor(Math.fround(raw*100000))/100000);
            if(rate!==previous)add(clock.at(frame).timeMs,2);
            previous=rate;
          }
        }
        for(const [bucket,count] of local)maximum.set(bucket,Math.max(maximum.get(bucket)??0,count));
      }
      for(const [bucket,count] of maximum)counts.set(bucket,(counts.get(bucket)??0)+count);
    }
    bucketCommands=Math.max(0,...counts.values());
  }
  const jointBound = jointPowerBound ? createJointPowerScoreBound({
    coefficients:song.powerLinearUpperBound?.({eventContext:input.draft.modifiers?.event}),spans,profileFor,metric
  }) : null;
  const bonusBound=bonusConstraintBound?createBonusConstrainedScoreBound({
    coefficients:song.powerLinearUpperBound?.({eventContext:input.draft.modifiers?.event}),spans,profileFor,metric
  }):null;
  const linearFor = power => {
    if (!assignmentBound || !song.linearUpperBound || events.length>100000) return null;
    if (!linearCache.has(power)) {
      const coefficients=song.linearUpperBound(power,{eventContext:input.draft.modifiers?.event});
      if(coefficients.some(v=>!Number.isFinite(v)||v<0))return null;
      const prefix=[0];for(const value of coefficients)prefix.push(prefix.at(-1)+value);
      const total=prefix.at(-1), n=coefficients.length+1, u=2**-53;
      // Range subtraction uses two rounded prefixes. An absolute allowance
      // protects short intervals too; a relative-only allowance would not.
      const epsilon=total*2*n*u/(1-n*u);
      const gains=new Map([...spans].map(([signature,positions])=>[signature,positions.map(effects=>effects.reduce((sum,e)=>
        sum+Math.max(0,prefix[e.last]-prefix[e.first]+epsilon)*e.value,0))]));
      if(linearCache.size>=64)linearCache.delete(linearCache.keys().next().value);
      linearCache.set(power,{total:total+epsilon,gains});
    }
    return linearCache.get(power);
  };
  const assignedGain = (available, forced, leader, power) => {
    const linear=linearFor(power);if(!linear)return null;
    const compulsory=new Map(forced.map(e=>[e.character,e]));
    const leaderCharacter=available.find(e=>e.member===leader)?.character;
    const groups=new Map();
    for(const e of available){
      const fixed=compulsory.get(e.character);
      if(fixed && e.key!==fixed.key || e.character===leaderCharacter && e.member!==leader)continue;
      const signature=profileFor(e).signature;
      let group=groups.get(e.character);
      if(!group)groups.set(e.character,group={mandatory:Boolean(fixed)||e.character===leaderCharacter,values:Array(5).fill(0),mean:0,seen:new Set()});
      if(group.seen.has(signature))continue;
      group.seen.add(signature);
      const gains=linear.gains.get(signature);
      for(let i=0;i<5;i++)group.values[i]=Math.max(group.values[i],gains[i]);
      group.mean=Math.max(group.mean,gains.reduce((a,b)=>a+b,0)/5);
    }
    let gain;
    if(metric!=='maximumScore'){
      // Each member occurs in each skill position in exactly 24 of 120 orders.
      // The minimum score is also <= this mean. Support uniqueness is relaxed.
      const mandatory=[...groups.values()].filter(g=>g.mandatory),optional=[...groups.values()].filter(g=>!g.mandatory);
      gain=mandatory.reduce((sum,g)=>sum+g.mean,0)+optional.sort((a,b)=>b.mean-a.mean).slice(0,5-mandatory.length).reduce((sum,g)=>sum+g.mean,0);
    }else{
      // 32-mask assignment: each character at most once, every position once,
      // with locked pairs and the leader compulsory. This is a relaxation of
      // legal teams because supports may repeat; it never excludes a team.
      let dp=Array(32).fill(-Infinity);dp[0]=0;
      for(const group of groups.values()){
        const next=group.mandatory?Array(32).fill(-Infinity):[...dp];
        for(let mask=0;mask<32;mask++)if(Number.isFinite(dp[mask]))for(let i=0;i<5;i++)if(!(mask&(1<<i)))
          next[mask|(1<<i)]=Math.max(next[mask|(1<<i)],dp[mask]+group.values[i]);
        dp=next;
      }
      gain=dp[31];
    }
    return {total:linear.total,gain};
  };
  const remember = (key, calculate) => {
    if (!cache.has(key)) { if (cache.size >= 8192) cache.delete(cache.keys().next().value); cache.set(key, calculate()); }
    return cache.get(key);
  };
  const bound = function(state, model, solution, draftForSolution, includePriority = false, cutoff = -Infinity, minimumBonus, onPairing) {
    const fixed = new Set(state.required), banned = new Set(state.forbidden);
    const forced = solution.edges.filter(e => fixed.has(e.key));
    const used = field => new Set(forced.map(e => e[field]));
    const members = used('member'), supports = used('support'), characters = used('character');
    const available = !fixed.size && !banned.size ? model.edges : model.edges.filter(e => fixed.has(e.key) || !banned.has(e.key)
      && !members.has(e.member) && !supports.has(e.support) && !characters.has(e.character));
    const types = new Map(), maxima = new Map(), costs = supportBudget();
    let fixedAbsolute = 0, leaderBest = -Infinity, leaderCharacter;
    for (const e of available) {
      const p = profileFor(e);
      types.set(p.signature, p);
      costs.add(e.support, p);
      if (fixed.size && fixed.has(e.key)) fixedAbsolute += p.absolute;
      else if (p.absolute > (maxima.get(e.character) ?? -1)) maxima.set(e.character, p.absolute);
      if (e.member === state.leader) { leaderBest = Math.max(leaderBest, p.absolute); leaderCharacter = e.character; }
    }
    // All legal teams in this subspace have exactly the same command stream at
    // a given power. Positive native multiplications/floors are monotone in
    // power; the maximum-power feasible team therefore supplies an exact bound.
    if (!inputWindows && !model.powerIsUpperBound && types.size === 1 && [...types.values()][0].effects.every(e => e.value >= 0 && !e.dynamic && !e.formationDependent)) {
      const key = `exact:${[...types.keys()][0]}:${solution.weight}`;
      const value=remember(key, () => { bound.stats.fullScoreCalculations++; return song.calculate(draftForSolution())[metric]; });
      return includePriority?{upper:value,priority:value}:value;
    }
    let remaining = 5 - forced.length;
    if (!members.has(state.leader)) { fixedAbsolute += leaderBest; remaining--; maxima.delete(leaderCharacter); }
    const absolute = fixedAbsolute + [...maxima.values()].sort((a,b) => b-a).slice(0,remaining).reduce((a,b) => a+b,0);
    const factor = Math.min(legacyFactor, upward((1 + 2 * absolute) * 1.0001));
    const budget=costs.total();
    const signatures = [...types.keys()].sort(), envelopeKey = JSON.stringify([absolute, signatures,budget.commands,budget.magnitude]);
    const options = [...types.values()];
    const active = () => remember(`active:${JSON.stringify(signatures)}`, () => {
      const intervals = song.timeline.skillTimes.map(start => options.map(p => p.effects.map(e => ({
        start, end: skillEndFrame(clock, start, e.durationRawMs).timeMs, value: e.value
      }))));
      return Float64Array.from(song.timeline.events,event=>intervals.reduce((sum,choices)=>sum+Math.max(0,...choices.map(effects=>effects.reduce((n,e)=>
        n+(e.start<=event.timeMs&&event.timeMs<e.end?Math.max(0,e.value):0),0))),0));
    });
    const getEnvelope=(prefix,limit)=>remember(`${prefix}envelope:${envelopeKey}`, () => {
      // replayScoreTimeline makes at most four Calculate calls per arrival
      // (input/skill and both gap boundaries), plus the final flush. Each call
      // applies at most C commands and undoes at most C nonempty factor buckets.
      // Delta accumulation has at most C additions before every undo. Bound
      // both errors without assuming start/end cancellation is exact.
      const { error } = replayError(absolute, options, limit,budget);
      if (!Number.isFinite(error)) return null;
      // The old 1+2*A bound is safe only while its extra A also dominates
      // accumulated rewind error. Huge future charts must keep the wider bound.
      const safeFactor = error <= absolute ? factor : Infinity;
      // The joint relaxation only needs error. Delay the per-note envelope
      // until a cheaper safe bound has failed to prune this partition.
      let factors;
      return {get factors(){return factors??=active().map(value=>Math.min(safeFactor,upward(1+value+error)));},error};
    });
    const envelope=getEnvelope('',applicationLimit);
    const timedBound=(prefix,envelope)=>envelope===null?Infinity:remember(`${prefix}score:${envelopeKey}:${solution.weight}`, () => { const factors=envelope.factors; return song.upperBound(solution.weight, (_, index) => factors[index], { eventContext: input.draft.modifiers?.event }); });
    if(envelope===null)return includePriority?{upper:Infinity,priority:Infinity}:Infinity;
    if(minimumBonus)return bonusBound?bonusBound(available,forced,state.leader,solution,envelope.error,minimumBonus.forEdge,minimumBonus.value,state,cutoff):Infinity;
    const joint=jointBound ? jointBound(available,forced,state.leader,solution,envelope.error,!state.forbidden.length,cutoff,state.supportRequired,state.memberRequired,onPairing) : Infinity;
    if (!includePriority && joint <= cutoff) return joint;
    const timed=timedBound('',envelope);
    const assignment=assignedGain(available,forced,state.leader,solution.weight);
    // The small outward binary64 allowance covers the <=100000 positive sums,
    // five-effect gains and assignment additions, separately from native f32.
    let upper=assignment && Number.isFinite(assignment.gain) ? Math.min(timed,
      Math.ceil((assignment.total*(1+envelope.error)+assignment.gain)*(1+1e-10))) : timed;
    upper=Math.min(upper,joint);
    return includePriority?{upper,priority:timedBound('legacy:',getEnvelope('legacy:',Infinity))}:upper;
  };
  // A cutoff only skips additional SAFE bounds after one already proves
  // this partition cannot improve the incumbent. It never changes the domain.
  bound.withCutoff=(state,model,solution,draftForSolution,cutoff,onPairing)=>bound(state,model,solution,draftForSolution,false,cutoff,undefined,onPairing);
  bound.withMinimumBonus=(state,model,solution,draftForSolution,forEdge,value,cutoff=-Infinity)=>{
    if(bonusBound)bonusBound.witnesses=[];
    return bound(state,model,solution,draftForSolution,false,cutoff,{forEdge,value});
  };
  Object.defineProperty(bound,'bonusConstraintWitnesses',{get:()=>bonusBound?.witnesses??[]});
  bound.bonusConstraintStats=bonusBound?.stats??{matchingCalls:0};
  // This envelope covers every legal five-pair team containing the supplied
  // required members. It only proves that a chart domain cannot reach a grade;
  // it supplies no score and must retain fractional score/threshold units.
  // For minimum score, any subset of the 120 orders supplies an upper
  // bound: min(all orders) <= mean(orders with these members in fixed slots).
  // Choose slots using conservative per-member gains; this only tightens the
  // proof and never changes the scored orders or the candidate pool.
  // Each prefix occupies masks of exactly one cardinality. Keep their
  // first-insertion order for ties, with three bits per selected position.
  const maskCosts=new Float64Array(32),paths=new Uint16Array(32);
  function assignPositions(costs, onlyCost=false, sign=1){
    maskCosts.fill(Infinity);maskCosts[0]=0;
    for(let k=0;k<costs.length;k++){
      const row=costs[k];
      for(const mask of positionMasks[k])for(let i=0;i<5;i++)if(!(mask&(1<<i))){
        const target=mask|(1<<i),cost=maskCosts[mask]+sign*row[i];
        if(cost<maskCosts[target]){
          maskCosts[target]=cost;
          paths[target]=paths[mask]|(i<<(3*k));
        }
      }
    }
    if(onlyCost)return sign*maskCosts[31];
    const final=positionMasks[costs.length];
    let chosen=final[0];
    for(const mask of final)if(maskCosts[mask]<maskCosts[chosen])chosen=mask;
    return costs.map((_,i)=>(paths[chosen]>>(3*i))&7);
  }
  const conditionalGains=new Map(),memberCosts=new Map(),memberPairs=profileIndex?.memberPairs??new Map();
  if(metric==='minimumScore'&&!profileIndex)for(const pair of profiles.keys()){
    for(const card of pair.split('|')){
      if(!memberPairs.has(card))memberPairs.set(card,[]);
      memberPairs.get(card).push(pair);
    }
  }
  const costsFor=member=>{
    if(memberCosts.has(member))return memberCosts.get(member);
    const pairs=memberPairs.get(member);
    if(!pairs)return null;
    const values=Array(5).fill(0);
    for(const pair of pairs.values()){
      const gains=bonusBound.envelope.positionGainsFor({key:pair});
      for(let i=0;i<5;i++)values[i]=Math.max(values[i],gains[i]);
    }
    memberCosts.set(member,values);return values;
  };
  const minimumGainFor=(requiredMembers,witness,requiredSupports=[])=>{
    const kind=requiredSupports.length>requiredMembers.length?'support':'member';
    if(kind==='support')requiredMembers=requiredSupports;
    const members=[...new Set(requiredMembers)].sort(),key=kind+':'+members.join('|')+':'+(witness?.map(e=>e.key).join(';')??'');
    if(!members.length||members.length>5)return bonusBound.envelope.gainFor;
    if(conditionalGains.has(key))return conditionalGains.get(key);
    // The pair pool and chart gains are fixed for this bound. Only the
    // assignment of required members to positions changes between domains.
    const costs=members.map(member=>{
      const edge=witness?.find(e=>e[kind]===member);
      return edge?bonusBound.envelope.positionGainsFor(edge):costsFor(member);
    });
    if(costs.some(row=>!row))return bonusBound.envelope.gainFor;
    if(witness&&members.length<5){
      const optional=witness.filter(e=>!members.includes(e[kind]));
      if(optional.length===5-members.length){
        const baseline=Array(5).fill(0);
        for(const edge of optional){const gains=bonusBound.envelope.positionGainsFor(edge);for(let i=0;i<5;i++)baseline[i]+=gains[i]/optional.length;}
        for(let c=0;c<costs.length;c++)costs[c]=costs[c].map((value,i)=>value-baseline[i]);
      }
    }
    const positions=assignPositions(costs);
    const fixed=new Map(members.map((member,i)=>[member,positions[i]]));
    const remaining=[0,1,2,3,4].filter(i=>!positions.includes(i));
    const gainFor=edge=>{
      const gains=bonusBound.envelope.positionGainsFor(edge),position=fixed.get(edge[kind]);
      if(position!==undefined)return gains[position];
      // Unrecognized optional edges cannot belong to a five-forced-member
      // team. Keep a conservative value even if a caller includes them.
      if(!remaining.length)return Math.max(...gains);
      let sum=0;
      for(let i=0;i<remaining.length;i++)sum+=gains[remaining[i]];
      return sum/remaining.length;
    };
    if(conditionalGains.size>=64)conditionalGains.delete(conditionalGains.keys().next().value);
    gainFor.assignmentKey=kind+':'+members.map((member,i)=>member+'@'+positions[i]).join('|');
    gainFor.gainIndex=edge=>profileFor(edge).signature*6+(fixed.get(edge[kind])??5);
    conditionalGains.set(key,gainFor);return gainFor;
  };
  // Every order uses each position once. Subtract any five position
  // prices before taking each edge's maximum, then add their sum once.
  // Choose prices tight for the suggested team's best assignment. Four
  // passes cover simple paths between all five positions. Tightness only
  // affects pruning; the inequality holds for every other team too.
  const maximumPrices=edges=>{
    const key='max:'+edges.map(e=>profileFor(e).signature).sort().join(',');
    if(conditionalGains.has(key))return conditionalGains.get(key);
    const costs=edges.map(bonusBound.envelope.positionGainsFor);
    const positions=assignPositions(costs,false,-1),prices=[0,0,0,0,0];
    for(let pass=0;pass<4;pass++)for(let k=0;k<5;k++){
      const row=costs[k],slot=positions[k],diff=prices[slot]-row[slot];
      for(let i=0;i<5;i++)prices[i]=Math.max(prices[i],diff+row[i]);
    }
    const gainFor=edge=>{
      const gains=bonusBound.envelope.positionGainsFor(edge);
      let gain=0;
      for(let i=0;i<5;i++)gain=Math.max(gain,gains[i]-prices[i]);
      return gain;
    };
    const result={extra:prices.reduce((a,b)=>a+b,0),gainFor,assignmentKey:key};
    if(conditionalGains.size>=64)conditionalGains.delete(conditionalGains.keys().next().value);
    conditionalGains.set(key,result);
    return result;
  };
  let normalizedBase;
  const baseForAllTeams=()=>{
    if(normalizedBase===undefined){
      const absolute=5*Math.max(0,...uniqueProfiles.map(p=>p.absolute));
      const {error}=replayError(absolute,uniqueProfiles,applicationLimit,globalBudget);
      normalizedBase=bonusBound.envelope.baseCoefficient*(1+error);
    }
    return normalizedBase;
  };
  const skillIndex=edge=>profileFor(edge).signature;
  const normalize=(threshold,gainFor,assignmentKey,extra=0)=>{
    const baseCoefficient=(baseForAllTeams()+extra)/threshold*(1+1e-10);
    if(!Number.isFinite(baseCoefficient))return null;
    // A skill has one gain here, except in a conditional minimum where
    // each of five fixed positions and the optional cards need separate slots.
    // The same positions can have different gains once a required member
    // rules out pure-band skills. Keep both versions apart in caller caches.
    return {baseCoefficient,gainFor:edge=>gainFor(edge)/threshold*(1+1e-10),assignmentKey:mixedBand?'mixed:'+assignmentKey:assignmentKey,
      gainIndex:gainFor.gainIndex??skillIndex,gainCount:uniqueProfiles.length*(gainFor.gainIndex?6:1)};
  };
  bound.normalizedPowerEnvelope=(threshold,requiredMembers=[],witness,requiredSupports=[])=>{
    if(!bonusBound||!Number.isFinite(threshold)||threshold<=0)return null;
    if(metric==='maximumScore'&&witness){
      const {gainFor,assignmentKey,extra}=maximumPrices(witness);
      return normalize(threshold,gainFor,assignmentKey,extra);
    }
    const gainFor=metric==='minimumScore'?minimumGainFor(requiredMembers,witness,requiredSupports):bonusBound.envelope.gainFor;
    return normalize(threshold,gainFor,gainFor.assignmentKey??metric);
  };
  // The highest-score grade and the expected-score tiebreak are separate
  // requirements. A team's mean uses each position exactly 24 times.
  bound.normalizedMeanEnvelope=threshold=>bonusBound?normalize(threshold,
    edge=>bonusBound.envelope.positionGainsFor(edge).reduce((s,g)=>s+g,0)/5,'mean'):null;
  // A complete pairing fixes all five skills. Optimize the position
  // assignment directly, with no conditional envelope or cached witness.
  bound.teamScoreUpper=(power,edges)=>{
    if(!bonusBound)return Infinity;
    const {gainFor,positionGainsFor}=bonusBound.envelope;
    const gain=metric==='expectedScore'?edges.reduce((sum,e)=>sum+gainFor(e),0)
      :assignPositions(edges.map(positionGainsFor),true,metric==='maximumScore'?-1:1);
    return power*(baseForAllTeams()+gain)*(1+1e-10);
  };
  bound.stats={fullScoreCalculations:0};
  bound.withPriority=(...args)=>bound(...args,true);
  return bound;
}
