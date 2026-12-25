import { resolveSearchInput } from './scoring-rules/formation-input.mjs';
import { createFormationCalculator } from './scoring-rules/formation-power.mjs';
import { createFormalSkillResolver } from './scoring-rules/formal-skills.mjs';
import { pairingProfileBound } from './scoring-rules/pairing-bound.mjs';
import { createMaximumPairing,createGridPairingFactory } from './scoring-rules/maximum-pairing.mjs';
import { compilePairingModels, draftFromPairing, compareScoredFormations } from './inventory-optimizer.mjs';
import { createEventPipeline } from './scoring-rules/event-rules.mjs';
import { createCandidateEvaluator } from './formation-candidate-evaluator.mjs';
import { compileGekisouEffects } from '../../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { normalizePerformanceScenario } from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { skillMechanismIssue } from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import { createCalculationScheduler } from './calculation-scheduler.mjs';

const signature = draft => draft.slots.map(s => `${s.memberCardId}|${s.supportCardId}`).join(';');
export const practicalScoringScenario = (scenario = {}, precision = 'full') => ({ ...scenario,
  batches: precision === 'full' ? Math.max(2, scenario.batches ?? 1) : 1 });
export const PRACTICAL_PLAN = Object.freeze({ version: 3, localRounds: 1, screenOrders: 10, finalists: 6, finalOrders: 120,
  gekisouFinalists: 4, refinementSeeds: 2, refinementCandidates: 24 });
export const PRACTICAL_SEARCH_WARNINGS = Object.freeze([
  '实用推荐采用多方向起点和一轮局部粗筛，不穷举卡库，不保证全局或局部最优。',
  '粗筛中的技能特征不是分数；只有最终复算的队伍会作为推荐结果。',
  '激奏对领先的不同卡组追加一轮限量换卡模拟，按本次目标分数比较，不以 JUST 次数代替最终得分。',
  '快速模拟使用 10 种均衡技能顺序；最终使用全部 120 种。仅检查有限站位，不枚举全部 24 种站位。'
]);

// Overlapping two-standard-error intervals are a caution, not a probability
// that either team is best. Pairing correlations and model errors are unknown.
export function scoreCloseness(first, second, objective = 'expected_song_score') {
  if (!first || !second || objective !== 'expected_song_score') return null;
  const gap = Math.abs(first.value - second.value);
  if (!Number.isFinite(first.standardError) || !Number.isFinite(second.standardError)) return { kind: 'unknown', gap };
  const margin = 2 * (first.standardError + second.standardError);
  return { kind: gap <= margin ? 'close' : 'separated', gap, margin };
}

export function legalPracticalDraft(draft, input, characterFor, windowFor = () => false, maxWindowCards = 1) {
  const slots = draft.slots;
  if (slots.length !== 5 || slots.some(s => !input.inventory.memberCardIds.includes(s.memberCardId) || !input.inventory.supportCardIds.includes(s.supportCardId))) return false;
  if (new Set(slots.map(s => characterFor(s.memberCardId))).size !== 5 || new Set(slots.map(s => s.supportCardId)).size !== 5) return false;
  const c = input.constraints;
  return (!c.leaderId || slots[2].memberCardId === c.leaderId)
    && c.requiredMemberIds.every(id => slots.some(s => s.memberCardId === id))
    && c.requiredSupportIds.every(id => slots.some(s => s.supportCardId === id))
    && c.lockedPairs.every(pair => slots.some(s => s.memberCardId === pair.memberCardId && s.supportCardId === pair.supportCardId))
    && slots.filter(s => windowFor(s.supportCardId)).length <= maxWindowCards;
}

/** One fixed pass around each seed. Neighbours are feature-screened, not all
 * fully simulated, and the winner is not fed back into an unbounded loop. */
export function* practicalNeighbours(draft, inventory) {
  const change = (kind, edit) => { const next = { ...draft, slots: draft.slots.map(s => ({ ...s })) }; edit(next.slots); return { kind, draft: next }; };
  for (let slot = 0; slot < 5; slot++) {
    for (const id of inventory.memberCardIds) if (id !== draft.slots[slot].memberCardId)
      yield change('member', slots => { slots[slot].memberCardId = id; });
    for (const id of inventory.supportCardIds) if (id !== draft.slots[slot].supportCardId)
      yield change('support', slots => { slots[slot].supportCardId = id; });
  }
  for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++)
    yield change('pairing', slots => { [slots[a].supportCardId, slots[b].supportCardId] = [slots[b].supportCardId, slots[a].supportCardId]; });
  for (const slot of [0, 1, 3, 4]) yield change('leader', slots => { [slots[2], slots[slot]] = [slots[slot], slots[2]]; });
}

// Card collections compete for simulation slots separately from placement.
// This does not assert that different pairings or leaders have equal scores.
const composition = draft => ['memberCardId', 'supportCardId'].map(key =>
  draft.slots.map(slot => slot[key]).sort().join(',')).join(';');
function distinctCompositions(candidates) {
  const seen = new Set();
  return candidates.filter(candidate => {
    const key = composition(candidate.draft);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

function replacementScore(power, indices, profile) {
  let rank = 0;
  for (const i of indices) rank = rank + profile.powerWeight * power[i] + profile.features[i];
  return rank;
}

// Rank replacements using the existing seed profiles, then round-robin over
// profiles, edit kinds and seeds before taking a second choice from any bucket.
function refinementNeighbours(seeds, input, legal, excluded, limit, weights) {
  const { powers, pairIndex, profiles } = weights;
  // Every profile ranks the same legal neighbours. Resolve five row indices
  // and the tie-break key once, then sort only references and scalar scores.
  const pools = seeds.map(seed => {
    const pool = [];
    for (const candidate of practicalNeighbours(seed.draft, input.inventory)) {
      const { draft } = candidate;
      const key = signature(draft), power = powers.get(draft.slots[2].memberCardId);
      if (excluded.has(key) || !power || !legal(draft)) continue;
      const indices = draft.slots.map(slot => pairIndex.get(`${slot.memberCardId}|${slot.supportCardId}`));
      pool.push({ candidate, key, power, indices });
    }
    return pool;
  });
  const buckets = [];
  for (const profile of profiles) for (const kind of ['member', 'support', 'pairing', 'leader']) for (const neighbours of pools) {
    const bucket = [];
    for (const { candidate, key, power, indices } of neighbours) {
      if (candidate.kind !== kind) continue;
      bucket.push({ candidate, key, rank: replacementScore(power, indices, profile) });
    }
    if (bucket.length) buckets.push(bucket.sort((a,b) => b.rank-a.rank || a.key.localeCompare(b.key)));
  }
  const selected = [];
  for (let index = 0; selected.length < limit; index++) {
    let found = false;
    for (const bucket of buckets) {
      const entry = bucket[index];
      if (!entry) continue;
      found = true;
      const { key, candidate, rank } = entry;
      if (excluded.has(key)) continue;
      excluded.add(key);
      selected.push({ ...candidate, rank, origins: new Set(['score-refinement']) });
      if (selected.length === limit) break;
    }
    if (!found) break;
  }
  return selected;
}

/** @param {import("./calculation/optimizer-types.ts").OptimizerOptions} options
 * @returns {Promise<import("./calculation/optimizer-types.ts").OptimizerReport>} */
export async function optimizePractical({ rules, draft, scope = 'selected', inventory, constraints = {}, theoreticalGrowth, chart,
  mode = 'ordinary', objective = 'expected_song_score', gekisouScenario = {}, performanceScenario, maxWindowCards = 1, resultLimit = 3, eventAdapters = [], extraProfiles = [], eventYield = false, transformScore = value => value, compareCandidates = (a,b) => b.value-a.value || (b.apTimingPlan?.apMarginMs??0)-(a.apTimingPlan?.apMarginMs??0) || (a.apTimingPlan?.adjustments.length??0)-(b.apTimingPlan?.adjustments.length??0),
  finalistLimit = mode === 'gekisou' && objective !== 'formation_power' ? PRACTICAL_PLAN.gekisouFinalists : PRACTICAL_PLAN.finalists,
  retainedOrigins = [], candidateCache, candidateCacheKey, pairCache, pairCacheKey, modelCache, scoreCache, fullEvaluator, signal, onProgress = () => {}, yieldControl = createCalculationScheduler() }) {
  if(!Number.isInteger(finalistLimit)||finalistLimit<2||finalistLimit>24)throw Error('Invalid finalist limit');
  if(!Number.isInteger(maxWindowCards)||maxWindowCards<0||maxWindowCards>5)throw Error('扩窗卡上限应为 0–5');
  if(!Number.isInteger(resultLimit)||resultLimit<1||resultLimit>24)throw Error('Invalid result limit');
  if(objective==='formation_power'&&performanceScenario?.profile==='ap_timing')performanceScenario=undefined;
  const input = resolveSearchInput(rules, draft, { scope, inventory, constraints, theoreticalGrowth });
  if (!['ordinary', 'gekisou'].includes(mode)) throw new Error('演出模式无效');
  const player = mode === 'gekisou' && objective === 'expected_song_score' && performanceScenario
    ? normalizePerformanceScenario(performanceScenario) : null;
  const verificationScenario = player && player.profile !== 'explicit' && (player.timingSpreadMs > 0 || player.missRate > 0)
    ? { ...player, seed: (player.seed + 1) >>> 0 } : null;
  const refinementLimit = Math.max(0, PRACTICAL_PLAN.refinementCandidates - (verificationScenario ? finalistLimit : 0));
  const stages = [{ id: 'prepare', label: '准备卡片与技能', completed: 0, total: null },
    { id: 'seeds', label: '生成不同配队起点', completed: 0, total: null },
    { id: 'neighbours', label: '检查一轮换卡与配对', completed: 0, total: null },
    { id: 'screen', label: '快速模拟候选', completed: 0, total: null },
    { id: 'final', label: '完整复算领先队伍', completed: 0, total: null }];
  if (verificationScenario) stages.push({ id: 'verify', label: '复核发挥样本', completed: 0, total: null });
  const report = { plan: {...PRACTICAL_PLAN, finalists: finalistLimit, refinementCandidates: refinementLimit}, stages, directions: [], neighbourChecks: 0, neighbourGenerated: 0, screened: 0, refined: 0, verified: 0, finalists: 0, scoreCacheHits: 0, scoreCalculations: 0, fullScoreCalculations: 0, screenScoreCalculations: 0, unsupportedPairs: [], unsupportedCandidates: [], unsupportedLeaders: [] };
  const results = [], warnings = [...input.assumptions, ...PRACTICAL_SEARCH_WARNINGS];
  if(performanceScenario?.profile==='ap_timing')warnings[warnings.length-1]='结果限于已比较的候选队伍，未证明全局最优。';
  let baselineResult = null;
  const result = status => ({ status, searchMethod: 'practical', objective, searchScope: scope, mode,
    sourceReleaseId: rules.sourceReleaseId, ruleSetVersion: rules.ruleSetVersion,
    optimality: status === 'completed' && !report.unsupportedPairs.length && !report.unsupportedCandidates.length && !report.unsupportedLeaders.length ? 'practical_checked' : 'incomplete', evaluated: report.finalists,
    results: [...results].sort(compareCandidates).slice(0, resultLimit), baseline: baselineResult?.value ?? null,
    baselineResult, warnings: [...warnings, ...(report.unsupportedPairs.length || report.unsupportedCandidates.length || report.unsupportedLeaders.length
      ? [`部分卡片配对含尚未实现的计分机制，已跳过 ${report.unsupportedPairs.length} 个配对、${report.unsupportedCandidates.length} 个候选、${report.unsupportedLeaders.length} 位队长；推荐仅覆盖可完整计算的队伍。`] : [])],
    scoringCoverage: { complete: !report.unsupportedPairs.length && !report.unsupportedCandidates.length && !report.unsupportedLeaders.length,
      unsupportedPairs: report.unsupportedPairs, unsupportedCandidates: report.unsupportedCandidates, unsupportedLeaders: report.unsupportedLeaders },
    practical: structuredClone(report), checkpoint: null,
    closeness: mode === 'gekisou' ? scoreCloseness([...results].sort(compareCandidates)[0], [...results].sort(compareCandidates)[1], objective) : null });
  const update = (index, completed, total) => {
    Object.assign(stages[index], { completed, total });
    onProgress({ phase: 'practical', stage: stages[index].label, completed, total, stages: structuredClone(stages) });
  };
  // Explicit job-scoped key: the caller must include every preparation input.
  // Only candidate slots are reused; each chart is screened and fully rescored.
  let prepared = candidateCacheKey == null ? null : candidateCache?.get(candidateCacheKey);
  if (prepared) {
    Object.assign(report,structuredClone(prepared.report),{candidateCacheHit:true});
  } else {
    const candidates=await prepareCandidates({rules,input,mode,maxWindowCards,eventAdapters,extraProfiles,eventYield,pairCache,pairCacheKey,modelCache,signal,yieldControl,update,report,objective,performanceScenario});
    if(!candidates||signal?.aborted)return result('cancelled');
    prepared={...candidates,report:{directions:report.directions,neighbourChecks:report.neighbourChecks,neighbourGenerated:report.neighbourGenerated,unsupportedPairs:report.unsupportedPairs,unsupportedLeaders:report.unsupportedLeaders}};
    if(candidateCacheKey!=null)candidateCache?.set(candidateCacheKey,structuredClone(prepared));
    report.candidateCacheHit=false;
  }
  const missions=prepared.missions;
  const screenDrafts = new Map(prepared.rows.map((c,i)=>[i,{...c,draft:{...input.draft,slots:structuredClone(c.slots)},origins:new Set(c.origins)}]));
  // Caller owns a cache bound to the exact rules, chart and personal inputs.
  // Cache only raw simulation values: reward transforms always run afresh.
  const evaluators = new Map();
  if (fullEvaluator) evaluators.set('full', fullEvaluator);
  const rawScore = (draft, precision) => {
    const key=precision+':'+signature(draft);
    if(scoreCache?.has(key)){report.scoreCacheHits++;return scoreCache.get(key);}
    if(!evaluators.has(precision))evaluators.set(precision,createCandidateEvaluator({rules,chart,mode,objective,eventAdapters,sparseFactors:eventYield,
      performanceScenario:precision==='verify'?verificationScenario:performanceScenario,scorePrecision:precision==='verify'?'screen':precision,
      gekisouScenario:practicalScoringScenario(gekisouScenario,precision)}));
    const evaluator=evaluators.get(precision), hits=evaluator.work.cacheHits;
    let value;
    try { value=evaluator.score(draft); }
    catch (error) {
      const issue = skillMechanismIssue(error);
      report.unsupportedCandidates.push({ ...issue, slots: draft.slots });
      return null;
    }
    if(evaluator.work.cacheHits>hits)report.scoreCacheHits++;
    else {report.scoreCalculations++;report[precision==='full'?'fullScoreCalculations':'screenScoreCalculations']++;}
    scoreCache?.set(key,value);return value;
  };
  const screened = [];
  for (const candidate of screenDrafts.values()) {
    if (signal?.aborted) return result('cancelled');
    const value = rawScore(candidate.draft,'screen');
    if (value) screened.push({ ...candidate, ...transformScore(value,candidate.draft) }); report.screened++;
    update(3, report.screened, screenDrafts.size); await yieldControl();
  }
  screened.sort(compareCandidates);
  const initialBest = screened[0];
  const refine = mode === 'gekisou' && objective !== 'formation_power';
  if (refine && initialBest) {
    stages[3].label = '模拟换卡与配对';
    const pairs = prepared.refinementWeights.pairIndex, windows = new Set(prepared.windows);
    const characters = new Map(rules.tables.MemberCard.map(card => [`member-card-${card._id}`, card._characterID]));
    const legal = d => legalPracticalDraft(d, input, id => characters.get(id), id => windows.has(id), maxWindowCards)
      && d.slots.every(s => pairs.has(`${s.memberCardId}|${s.supportCardId}`));
    const neighbours = refinementNeighbours(distinctCompositions(screened).slice(0, PRACTICAL_PLAN.refinementSeeds), input, legal,
      new Set([...screenDrafts.values()].map(c => signature(c.draft))), refinementLimit, prepared.refinementWeights);
    const total = report.screened + neighbours.length;
    for (const candidate of neighbours) {
      if (signal?.aborted) return result('cancelled');
      const value = rawScore(candidate.draft, 'screen');
      if (value) screened.push({ ...candidate, ...transformScore(value, candidate.draft) });
      report.screened++; report.refined++;
      update(3, report.screened, total); await yieldControl();
    }
    screened.sort(compareCandidates);
  }
  // Refined Gekisou searches reserve score leaders and different card sets.
  // Other searches retain their mission profiles. All finals are rescored.
  const finalists = [], seen = new Set();
  const choose = c => { if (c && !seen.has(signature(c.draft)) && finalists.length < finalistLimit) { seen.add(signature(c.draft)); finalists.push(c); } };
  choose(screened[0]);
  if(performanceScenario?.profile==='ap_timing'){
    choose(screened.find(c=>c.origins.has('current')));
    choose(screened.find(c=>c.origins.has('cumulative')));
    choose([...screened].sort((a,b)=>(b.apTimingScreen.score-b.apTimingScreen.onTimeScore)-(a.apTimingScreen.score-a.apTimingScreen.onTimeScore))[0]);
  }
  if(!refine && performanceScenario)choose([...screened].sort((a,b)=>(b.scoreDistribution?.p10??b.minimumScore??b.value)-(a.scoreDistribution?.p10??a.minimumScore??a.value))[0]);
  // Always retain the current legal team so screening cannot recommend a
  // strictly worse replacement under the final scoring model.
  choose(screened.find(c => c.origins.has('current')));
  if (refine) choose(initialBest);
  for (const id of refine ? retainedOrigins : [...retainedOrigins, ...missions.map(t => `mission-${t}`), ...(missions.includes(3) ? ['window'] : [])]) choose(screened.find(c => c.origins.has(id)));
  if (refine) for (const c of distinctCompositions(screened)) choose(c);
  for (const c of screened) choose(c);
  // Each precision owns the chart, player inputs and replay buffers.
  // The following stages only need the selected scores and drafts.
  evaluators.delete('screen');
  if (screened.some(c=>c.origins.has('current'))) {
    const value = rawScore(input.draft,'full');
    if (value) baselineResult = { ...transformScore(value,input.draft), draft: input.draft };
    await yieldControl();
  }
  for (const candidate of finalists) {
    if (signal?.aborted) return result('cancelled');
    const raw = baselineResult && signature(candidate.draft) === signature(input.draft) ? baselineResult : rawScore(candidate.draft,'full');
    if (!raw) continue;
    const value = raw === baselineResult ? baselineResult : { ...transformScore(raw,candidate.draft), draft: candidate.draft };
    if (value.apTimingPlan) value.draft = { ...value.draft, modifiers: { ...value.draft.modifiers, performanceScenario: { profile: 'ap_timing' }, apTimingPlan: value.apTimingPlan } };
    results.push({ ...value, id: signature(candidate.draft), origins: [...candidate.origins],
      delta: baselineResult ? value.value - baselineResult.value : null, comparison: compareScoredFormations(value, baselineResult) });
    report.finalists++; update(4, report.finalists, finalists.length);
    onProgress({ phase: 'practical-result', completed: report.finalists, bestCandidate: [...results].sort(compareCandidates)[0] }); await yieldControl();
  }
  if (signal?.aborted) return result('cancelled');
  if (verificationScenario && results.length) {
    evaluators.delete('full');
    const checked = [];
    for (const candidate of results) {
      if (signal?.aborted) return result('cancelled');
      const raw = rawScore(candidate.draft, 'verify');
      if (raw) checked.push({ ...transformScore(raw, candidate.draft), id: candidate.id });
      report.verified++; update(5, report.verified, results.length); await yieldControl();
    }
    if (signal?.aborted) return result('cancelled');
    const winner = [...results].sort(compareCandidates)[0];
    const alternative = checked.sort(compareCandidates)[0];
    winner.performanceCheck = { status: checked.length !== results.length ? 'incomplete'
      : alternative.id === winner.id ? 'unchanged' : 'reversed',
      seed: verificationScenario.seed, samples: verificationScenario.samples,
      orderCount: PRACTICAL_PLAN.screenOrders, candidateCount: checked.length };
  }
  return result('completed');
}

/** Cheap song screening uses the same legal, skill-aware seed generation as
 * full team search; it does not run neighbours or certify a song optimum. */
export async function preparePracticalSongSeeds({rules,draft,inventory,constraints={},mode='gekisou',maxWindowCards=5,
  performanceScenario,pairCache,pairCacheKey,signal,yieldControl=createCalculationScheduler()}) {
  const input=resolveSearchInput(rules,draft,{scope:'owned',inventory,constraints});
  const report={directions:[],neighbourChecks:0,neighbourGenerated:0,unsupportedPairs:[],unsupportedLeaders:[]};
  const prepared=await prepareCandidates({rules,input,mode,maxWindowCards,performanceScenario,
    eventAdapters:[],extraProfiles:[],objective:'expected_song_score',pairCache,pairCacheKey,
    signal,yieldControl,update:()=>{},report,seedOnly:true});
  return prepared&&{draft:input.draft,rows:prepared.rows,complete:!report.unsupportedPairs.length&&!report.unsupportedLeaders.length};
}

async function prepareCandidates({rules,input,mode,maxWindowCards,eventAdapters,extraProfiles,eventYield,pairCache,pairCacheKey,modelCache,signal,yieldControl,update,report,objective,performanceScenario,seedOnly=false}) {
  const calculator = createFormationCalculator(rules, { eventAdapters }), members = new Map(rules.tables.MemberCard.map(r => [`member-card-${r._id}`, r]));
  const supports = new Map(rules.tables.SupportCard.map(r => [`support-card-${r._id}`, r]));
  const characterFor = id => members.get(id)._characterID;
  const memberSkills = new Map(rules.tables.GekisouSkill.map(r => [r._id, r._gekisouMissionType]));
  const supportSkills = new Map(rules.tables.GekisouSupportSkill.map(r => [r._id, r._gekisouMissionType]));
  const maxima = new Map();
  for (const e of [...rules.tables.GekisouSkillEffect, ...rules.tables.GekisouSupportSkillEffect])
    maxima.set(e._skillEffectType, Math.max(maxima.get(e._skillEffectType) ?? 1, Math.abs(e._effectValue)));
  const memberFeatures = new Map(), supportFeatures = new Map();
  const effectFeatures = effects => {
    const result = { window: false, missions: [0, 0, 0, 0] };
    for (const { mission, effect } of effects) {
      if (effect._skillEffectType === 4004) result.window = true;
      // Counts/percentages are normalized separately by effect type. This is
      // a diversity feature, not a conversion from task quantities to points.
      if ([1, 2, 3].includes(mission) && ![12004, 12006, 4004].includes(effect._skillEffectType))
        result.missions[mission] += 0.5 + Math.abs(effect._effectValue) / maxima.get(effect._skillEffectType);
    }
    return result;
  };
  for (const id of input.inventory.memberCardIds) {
    const card = members.get(id), level = input.draft.modifiers.growth?.[id]?.gekisouSkillLevel ?? 1;
    memberFeatures.set(id, effectFeatures(rules.tables.GekisouSkillEffect.filter(e => e._gekisouSkillID === card._gekisouSkillID && e._level === level)
      .map(effect => ({ mission: memberSkills.get(card._gekisouSkillID), effect }))));
  }
  for (const id of input.inventory.supportCardIds) {
    const card = supports.get(id), rank = calculator.resolveGrowth(card, 'Support', input.draft.modifiers.growth?.[id]).rankRow;
    supportFeatures.set(id, effectFeatures([1, 2].flatMap(i => rules.tables.GekisouSupportSkillEffect
      .filter(e => e._gekisouSupportSkillID === card[`_gekisouSupportSkillId0${i}`] && e._level === rank[`_gekisouSupportSkill0${i}Level`])
      .map(effect => ({ mission: supportSkills.get(card[`_gekisouSupportSkillId0${i}`]), effect })))));
  }
  const isWindow = id => mode === 'gekisou' && supportFeatures.get(id)?.window;
  // Validate leader power before constructing all pair weights. A known gap
  // excludes only that leader choice; malformed data still fails the job.
  const leaderIds = [];
  for (const leader of input.constraints.leaderId ? [input.constraints.leaderId] : input.inventory.memberCardIds) {
    if (signal?.aborted) return null;
    const slots = Array.from({ length: 5 }, () => ({ memberCardId: null, supportCardId: null }));
    slots[2].memberCardId = leader;
    try { calculator.calculateSlot({ ...input.draft, slots }, 2); leaderIds.push(leader); }
    catch (error) { report.unsupportedLeaders.push({ sourceCardId: leader, ...skillMechanismIssue(error) }); }
    await yieldControl();
  }
  const legal = d => leaderIds.includes(d.slots[2]?.memberCardId) && legalPracticalDraft(d,input,characterFor,isWindow,maxWindowCards) && d.slots.every(s => features.has(`${s.memberCardId}|${s.supportCardId}`));
  const memberCount = input.inventory.memberCardIds.length;
  let leaderCount = input.constraints.leaderId ? 1 : memberCount;
  // An unrestricted leader list must share the exact stage's model key.
  let models = await compilePairingModels(rules, input, { eventYield, signal, yieldControl, eventAdapters, pairCache, pairCacheKey, modelCache,
    leaderIds: report.unsupportedLeaders.length ? leaderIds : undefined,
    onProgress: p => {
      if (p.phase === 'leader_weights') leaderCount = p.total;
      update(0, p.completed + (p.phase === 'leader_weights' ? memberCount : 0), 2 * memberCount + leaderCount);
    } });
  if (!models || signal?.aborted) return null;
  const resolver = createFormalSkillResolver(rules), features = new Map();
  const dynamicResolver = performanceScenario ? createFormalSkillResolver(rules, { dynamic: true }) : null;
  const music = createEventPipeline(rules, input.draft.modifiers.event, eventAdapters).apply('song_context',
    rules.tables.LiveMusic.find(m => `music-${m._id}` === input.draft.selectedSongId), { draft: input.draft });
  const missions = mode === 'gekisou' ? [...new Set([1, 2, 3].map(i => music?.[`_gekisouMission${i}`]))].filter(m => [1, 2, 3].includes(m)) : [];
  // Include all pairs, even those excluded by the first leader's character.
  for (const [index, m] of input.inventory.memberCardIds.entries()) {
    if (signal?.aborted) return null;
    for (const s of input.inventory.supportCardIds) {
      const pair = { slots: [{ memberCardId: m, supportCardId: s }], modifiers: input.draft.modifiers };
      let skill, gekisou = [];
      try {
        // Power-only work does not depend on any skill execution capability.
        if (objective === 'formation_power') skill = { liveEffects: [], extensionMs: 0 };
        else {
          skill = resolver(pair)[0]; dynamicResolver?.(pair);
          if (mode === 'gekisou') gekisou = compileGekisouEffects(rules, pair, Boolean(performanceScenario), missions, calculator);
        }
      } catch (error) {
        report.unsupportedPairs.push({ memberCardId: m, supportCardId: s, ...skillMechanismIssue(error) });
        continue;
      }
      features.set(`${m}|${s}`, { slot: pair.slots[0], cumulative:skill.liveEffects.filter(e=>e.active&&e.cumulative).reduce((n,e)=>n+e.rate*e.durationMs/1000,0), live: skill.liveEffects.filter(e => e.active).reduce((n, e) => n + e.rate * e.durationMs / 1000, 0),
        extension: skill.extensionMs / 1000, attribute: members.get(m)._cardType === music?._musicType ? 1 : 0,
        missions: mode === 'gekisou' && objective !== 'formation_power'
          ? effectFeatures(gekisou.filter(e => e.active).map(e => ({ mission: e.missionType, effect: e.definition }))).missions
          : [0, 1, 2, 3].map(t => memberFeatures.get(m).missions[t] + supportFeatures.get(s).missions[t]) });
    }
    update(0, memberCount + leaderCount + index + 1, 2 * memberCount + leaderCount);
    await yieldControl();
  }
  // Exclude before seed generation so an unsupported high-power card cannot
  // occupy every seed and hide otherwise valid alternatives. Keep constraints.
  const grid=!report.unsupportedPairs.length&&!input.constraints.lockedPairs.length
    ?createGridPairingFactory({compact:false}):null;
  if(report.unsupportedPairs.length)models = models.map(model => ({ ...model, edges: model.edges.filter(e => features.has(e.key)) }));
  const scale = Math.max(1, ...(models[0]?.edges ?? []).map(e => e.weight));
  const featureMax = field => Math.max(1, ...[...features.values()].map(f => f[field]));
  const liveMax = featureMax('live'), extensionMax = featureMax('extension'), cumulativeMax=featureMax('cumulative');
  const missionMax = [0, 1, 2, 3].map(t => Math.max(1, ...[...features.values()].map(f => f.missions[t])));
  const requiredWindows = [...new Set([...input.constraints.requiredSupportIds, ...input.constraints.lockedPairs.map(p => p.supportCardId)])].filter(isWindow);
  const profiles = [{ id: 'power', label: '综合力', feature: () => 0 },
    { id: 'live', label: '普通加分技能', feature: f => f.live / liveMax },
    ...(performanceScenario?.profile==='ap_timing'&&[...features.values()].some(f=>f.cumulative>0)?[{id:'cumulative',label:'累积技能微操潜力',featureWeight:1,feature:f=>f.cumulative/cumulativeMax}]:[]),
    ...(mode === 'ordinary' ? [{ id: 'extension', label: '留影延时', feature: f => f.extension / extensionMax }] : []),
    { id: 'attribute', label: '歌曲同属性', feature: f => f.attribute },
    ...missions.map(t => ({ id: `mission-${t}`, label: `${['', 'COMBO', 'LUCK', 'JUST'][t]} 技能${t === 3 ? (requiredWindows.length ? ' · 保留必选判卡' : ' · 无判卡') : ''}`, feature: f => f.missions[t] / missionMax[t] })),
    ...(missions.includes(3) && maxWindowCards ? [{ id: 'window', label: 'JUST · 判定改善', window: true, feature: f => f.missions[3] / missionMax[3] }] : []),
    ...(missions.includes(3) && maxWindowCards>1 ? [{id:'window-combination',label:'JUST · 多张扩窗搭配',allWindows:true,feature:f=>f.missions[3]/missionMax[3]}] : []), ...extraProfiles];
  if (requiredWindows.length > maxWindowCards) throw new Error('必选扩窗卡超过本次设置的上限，请调整配队条件。');
  const seedRows = [], screenDrafts = new Map();
  const pairingSolvers = new Map();
  const refinementProfiles = !seedOnly && mode === 'gekisou' && objective !== 'formation_power' ? [] : null;
  const add = (d, profile, kind) => { if (legal(d)) { const key = signature(d); const existing = screenDrafts.get(key);
    if (existing) existing.origins.add(profile.id); else screenDrafts.set(key, { draft: d, origins: new Set([profile.id]), kind }); } };
  // Solver profiles share the valid-pair iteration order. Build one numeric
  // row per used leader. Reuse it for refinements and cloned candidate caches.
  const pairIndex = new Map();
  for (const key of features.keys()) pairIndex.set(key, pairIndex.size);
  const powers = new Map(), modelsByLeader = new Map(models.map(m => [m.leader, m]));
  const weightsFor = leader => {
    if (!powers.has(leader)) {
      const row = new Float64Array(pairIndex.size).fill(-1e12);
      for (const edge of modelsByLeader.get(leader).edges) row[pairIndex.get(edge.key)] = edge.weight;
      powers.set(leader, row);
    }
    return powers.get(leader);
  };
  for (const [index, profile] of profiles.entries()) {
    if (signal?.aborted) return null;
    const featureWeights = new Float64Array(pairIndex.size);
    let i = 0;
    for (const feature of features.values())
      featureWeights[i++] = scale * (profile.featureWeight ?? 0.4) * profile.feature(feature, feature.slot);
    const ranking = { powerWeight: profile.powerWeight ?? 1, features: featureWeights };
    refinementProfiles?.push(ranking);
    const rows = grid && mode === 'ordinary' ? { width: input.inventory.supportCardIds.length, maxima: new WeakMap() } : null;
    const weights = eventYield ? null : new WeakMap();
    const weight = edge => {
      if(!weights)return Math.round((profile.powerWeight??1)*edge.weight+featureWeights[pairIndex.get(edge.key)]);
      let value=weights.get(edge);
      if(value===undefined)weights.set(edge,value=Math.round((profile.powerWeight??1)*edge.weight+featureWeights[pairIndex.get(edge.key)]));
      return value;
    };
    let best;
    const windows = profile.window ? (requiredWindows.length ? requiredWindows : input.inventory.supportCardIds.filter(isWindow)) : [requiredWindows[0] ?? null];
    for (const windowId of windows) for (const model of models) {
      if (signal?.aborted) return null;
      // A bounded multi-window seed chooses its best distinct windows before pairing.
      // This is a heuristic seed; the legality limit still applies to every neighbour.
      const allowedWindows = new Set(requiredWindows);
      if (windowId) allowedWindows.add(windowId);
      if (profile.allWindows) {
        const ranked = [...model.edges].filter(e => isWindow(e.support)).sort((a,b) =>
          (b.weight + scale * 0.4 * profile.feature(features.get(b.key))) - (a.weight + scale * 0.4 * profile.feature(features.get(a.key))));
        for (const edge of ranked) { if (allowedWindows.size >= maxWindowCards) break; allowedWindows.add(edge.support); }
      }
      const edges = mode==='ordinary'?model.edges:model.edges.filter(e => !isWindow(e.support) || allowedWindows.has(e.support));
      if (best && pairingProfileBound(edges,model.leader,5,weight,rows) <= best.weight) {
        report.prunedLeaders=(report.prunedLeaders??0)+1; await yieldControl(); continue;
      }
      // Profiles change weights, not topology. Keep separate solvers for each
      // leader/window constraint; solve resets all residual capacities.
      if (!pairingSolvers.has(model)) pairingSolvers.set(model, new Map());
      const solvers = pairingSolvers.get(model), key = JSON.stringify([windowId, [...allowedWindows].sort()]);
      if (!solvers.has(key)) solvers.set(key, grid
        ? grid(edges,[...new Set([...input.constraints.requiredMemberIds,model.leader])],[...new Set([...input.constraints.requiredSupportIds,...(windowId?[windowId]:[])])])
        : createMaximumPairing({ edges,
        required: input.constraints.lockedPairs.map(p => `${p.memberCardId}|${p.supportCardId}`),
        requiredMembers: [...input.constraints.requiredMemberIds, model.leader], requiredSupports: [...input.constraints.requiredSupportIds, ...(windowId ? [windowId] : [])] }));
      const solution = solvers.get(key)(weight);
      if (solution && (!best || solution.weight > best.weight)) best = { draft: draftFromPairing(input, model.leader, solution.edges), weight: solution.weight };
      await yieldControl();
    }
    report.directions.push({ id: profile.id, label: profile.label, status: best ? 'generated' : 'unavailable' });
    if (best) { seedRows.push({ draft: best.draft, profile, ranking }); add(best.draft, profile, 'seed'); }
    update(1, index + 1, profiles.length);
  }
  if (!seedRows.length && !report.unsupportedPairs.length && !report.unsupportedLeaders.length) throw new Error('当前筛选与必选条件下无法生成实用候选');
  if (legal(input.draft)) add(input.draft, { id: 'current' }, 'current');
  if (seedOnly) return {rows:[...screenDrafts.values()].map(c=>({slots:c.draft.slots,origins:[...c.origins],kind:c.kind}))};
  const neighboursPerSeed = 5 * (input.inventory.memberCardIds.length - 1 + input.inventory.supportCardIds.length - 1) + 14;
  const totalNeighbours = seedRows.length * neighboursPerSeed;
  for (const seed of seedRows) {
    const winners = new Map();
    for (const candidate of practicalNeighbours(seed.draft, input.inventory)) {
      if (signal?.aborted) return null;
      report.neighbourGenerated++;
      if (legal(candidate.draft)) {
        report.neighbourChecks++;
        const power = weightsFor(candidate.draft.slots[2].memberCardId);
        const indices = candidate.draft.slots.map(slot => pairIndex.get(`${slot.memberCardId}|${slot.supportCardId}`));
        const score = replacementScore(power, indices, seed.ranking), previous = winners.get(candidate.kind);
        if (!previous || score > previous.score) winners.set(candidate.kind, { ...candidate, score });
      }
      if (report.neighbourGenerated % 50 === 0) { update(2, report.neighbourGenerated, totalNeighbours); await yieldControl(); }
    }
    for (const candidate of winners.values()) add(candidate.draft, seed.profile, candidate.kind);
    if (mode === 'gekisou') for (const [a, b] of [[0, 1], [1, 3], [3, 4]]) {
      const d = { ...seed.draft, slots: [...seed.draft.slots] }; [d.slots[a], d.slots[b]] = [d.slots[b], d.slots[a]]; add(d, seed.profile, 'position');
    }
  }
  update(2, report.neighbourGenerated, totalNeighbours);
  if (refinementProfiles) for (const model of models) weightsFor(model.leader);
  const refinementWeights = refinementProfiles && { powers, pairIndex, profiles: refinementProfiles };
  return {missions, refinementWeights, windows: input.inventory.supportCardIds.filter(isWindow),
    rows:[...screenDrafts.values()].map(c=>({slots:c.draft.slots,origins:[...c.origins],kind:c.kind}))};
}
