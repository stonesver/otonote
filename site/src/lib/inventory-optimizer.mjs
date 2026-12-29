import { createFormationCalculator } from "./scoring-rules/formation-power.mjs";
import { createFormalSongCalculator } from "./scoring-rules/formal-song-score.mjs";
import { createFormalSkillResolver } from "./scoring-rules/formal-skills.mjs";
import { createGekisouSongCalculator } from "./scoring-rules/gekisou-song-score.mjs";
import { maximumPairing, partitionPairing } from "./scoring-rules/maximum-pairing.mjs";
import { resolveSearchInput } from "./scoring-rules/formation-input.mjs";
import { stableSnapshotHash } from "./scoring-engine.mjs";

const emptySlots = () => Array.from({ length: 5 }, () => ({ memberCardId: null, supportCardId: null }));
const metric = { expected_song_score: "expectedScore", minimum_song_score: "minimumScore", maximum_song_score: "maximumScore" };
const keyOf = (m, s) => `${m}|${s}`;
const jobModels = new WeakMap();
export { gekisouPlacements } from "./scoring-rules/formation-placements.mjs";
import { createCandidateEvaluator } from "./formation-candidate-evaluator.mjs";
import { SearchQueue } from "./scoring-rules/search-queue.mjs";
import { createOrdinaryScoreBound } from '../../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import { compileGekisouEffects } from '../../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { requireSkillLevel, skillMechanismIssue, skillReferences } from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';

export function* blockedSkillIssues(rules, input, missions) {
  if (!rules.skillSemantics) return;
  for (const id of [...input.inventory.memberCardIds, ...input.inventory.supportCardIds]) {
    for (const { family, skillId, level, missionType } of skillReferences(rules, id, input.draft.modifiers.growth?.[id])) {
      if (missionType != null && !missions.includes(missionType)) continue;
      if (family === 'LeaderSkill' && input.constraints.leaderId && id !== input.constraints.leaderId) continue;
      try { requireSkillLevel(rules, family, skillId, level, id); }
      catch (error) { yield skillMechanismIssue(error); }
    }
  }
}

// Arena and trial seeds inspect single cards before they have a complete
// matching. Filter only the skills in use and keep fixed teams out of here.
export function supportedSkillPool(rules, input, missions) {
  const excludedSkills = [...blockedSkillIssues(rules, input, missions)];
  if (!excludedSkills.length) return input;
  const blockedCards = new Set(), blockedLeaders = new Set();
  for (const { family, sourceCardId } of excludedSkills) {
    (family === 'LeaderSkill' ? blockedLeaders : blockedCards).add(sourceCardId);
  }
  const memberCardIds = input.inventory.memberCardIds.filter(id => !blockedCards.has(id));
  const supportCardIds = input.inventory.supportCardIds.filter(id => !blockedCards.has(id));
  const leaderIds = memberCardIds.filter(id => !blockedLeaders.has(id));
  if (!leaderIds.length || memberCardIds.length < 5 || supportCardIds.length < 5) {
    throw Error('部分技能暂不支持，剩余卡牌无法按当前条件组队。');
  }
  return { ...input, inventory: { ...input.inventory, memberCardIds, supportCardIds }, leaderIds, excludedSkills };
}

// An unsupported leader can still participate in any other slot. Keep the
// original inventory and never replace an explicitly required leader.
export async function supportedLeaderIds(calculator, input, unsupported, { signal, yieldControl } = {}) {
  const leaders = [];
  for (const leader of input.constraints.leaderId ? [input.constraints.leaderId] : input.inventory.memberCardIds) {
    if (signal?.aborted) break;
    const slots = emptySlots();
    slots[2].memberCardId = leader;
    try { calculator.calculateSlot({ ...input.draft, slots }, 2); leaders.push(leader); }
    catch (error) { unsupported.push({ sourceCardId: leader, ...skillMechanismIssue(error) }); }
    await yieldControl?.();
  }
  return leaders;
}

export function compareScoredFormations(candidate, baseline) {
  if (!baseline) return null;
  const delta = candidate.value - baseline.value;
  return { scoreDelta: delta, powerDelta: candidate.power - baseline.power,
    noteScoreDelta: candidate.noteScore == null || baseline.noteScore == null ? null : candidate.noteScore - baseline.noteScore,
    rankingBonusDelta: candidate.rankingBonus == null || baseline.rankingBonus == null ? null : candidate.rankingBonus - baseline.rankingBonus,
    scoreChangePercent: baseline.value ? delta / baseline.value * 100 : null,
    powerChangePercent: baseline.power ? (candidate.power - baseline.power) / baseline.power * 100 : null,
    // These are differences between two WHOLE formations, not an attribution
    // of non-additive skill interactions to an individual card.
    powerSourceDeltas: Object.fromEntries(Object.entries(candidate.breakdown).map(([key, v]) => [key, v.total - (baseline.breakdown[key]?.total ?? 0)])),
    skillScoreGainDelta: candidate.skillScoreGain == null ? null : candidate.skillScoreGain - baseline.skillScoreGain,
    sectionDeltas: candidate.sections?.map((s, i) => ({ index: s.index,
      noteScore: s.noteScore - baseline.sections[i].noteScore,
      rankingBonus: s.rankingBonus - baseline.sections[i].rankingBonus,
      totalScore: s.totalScore - baseline.sections[i].totalScore })) ?? null };
}

/** Pair weights use identical native arithmetic. Formation-dependent leaders
 * use capped cumulative bonuses as a relaxation, then score actual teams. */
function reweightModels(models, musicBonuses, sign) {
  const changed = new WeakMap();
  return models.map(model => ({ ...model, rows: model.rows.map(row => {
    if (!changed.has(row)) {
      const delta = sign * musicBonuses.get(row[0].member);
      changed.set(row, delta === 0 ? row : row.map(edge => ({ ...edge, weight: edge.weight + delta })));
    }
    return changed.get(row);
  }) }));
}

export async function compilePairingModels(rules, input, { signal, yieldControl, onProgress, eventAdapters = [], pairCache, pairCacheKey, modelCache, leaderIds, groupedRows = false, eventYield = false } = {}) {
  // A fresh token belongs to one optimizer call. Practical seeds and exact
  // refinement share immutable models without copying another full edge matrix.
  const modelKey = modelCache ? JSON.stringify({ input, leaderIds }) : null, saved = modelCache && jobModels.get(modelCache);
  // A ceiling witness only needs the shared rows. Build a flat matrix
  // lazily if the follow-up search actually needs one for each leader.
  const modelsFor = entry => {
    if (groupedRows) return entry.grouped;
    return entry.models ??= entry.grouped.map(({ rows, ...model }) => {
      const edges = new Array(rows.length * input.inventory.supportCardIds.length);
      let i = 0;
      for (const row of rows) for (const edge of row) edges[i++] = edge;
      return { ...model, edges };
    });
  };
  if (saved?.rules === rules && saved.key === modelKey && saved.adapters.length === eventAdapters.length
    && saved.adapters.every((adapter,i) => adapter === eventAdapters[i])) {
    await yieldControl?.();
    return signal?.aborted ? null : modelsFor(saved);
  }
  const remember = grouped => {
    const entry = { rules, key: modelKey, adapters: [...eventAdapters], grouped };
    if (modelCache) jobModels.set(modelCache, entry);
    return modelsFor(entry);
  };
  const calculator = createFormationCalculator(rules, { eventAdapters }), members = input.inventory.memberCardIds, supports = input.inventory.supportCardIds;
  const memberRows = new Map(members.map((id) => [id, calculator.card(id, "member")]));
  const variants = new Map();
  const evaluateSlot = (member, support, leader) => {
    const slots = emptySlots(), index = member === leader ? 2 : 0;
    if (leader) slots[2].memberCardId = leader;
    slots[index] = { memberCardId: member, supportCardId: support };
    return calculator.calculateSlotUpperBound({ ...input.draft, slots }, index);
  };
  // The event worker persists candidate formations and skips this model namespace.
  const cacheKey = pairCacheKey == null ? null : "power:" + JSON.stringify([pairCacheKey, leaderIds]);
  const cached=cacheKey==null?null:pairCache?.get(cacheKey);
  if(cached){
    const musicBonuses=new Map();
    for(const [i,member] of members.entries()){
      if(signal?.aborted)return null;
      const slot=evaluateSlot(member,null,null);
      musicBonuses.set(member,slot.breakdown.musicType.total+slot.breakdown.musicTag.total);
      onProgress?.({phase:'pair_weights',completed:i+1,total:members.length});await yieldControl?.();
    }
    return remember(reweightModels(cached.models, musicBonuses, 1));
  }
  const weights = eventYield || !eventAdapters.length ? calculator.eventPairWeights(input.draft) : null;
  const musicBonuses=new Map();
  for (const [i, member] of members.entries()) {
    if (signal?.aborted) return null;
    const pairs = [];
    variants.set(member, new Map([[0, pairs]]));
    const base = weights && evaluateSlot(member,null,null);
    for (const support of supports) {
      const slot=base || evaluateSlot(member,support,null);
      musicBonuses.set(member,slot.breakdown.musicType.total+slot.breakdown.musicTag.total);
      pairs.push({key:keyOf(member,support),member,support,character:memberRows.get(member)._characterID,weight:weights ? weights.pair(member,slot,support) : slot.total.total});
    }
    onProgress?.({ phase: "pair_weights", completed: i + 1, total: members.length });
    await yieldControl?.();
  }
  const leaders = (input.constraints.leaderId ? [input.constraints.leaderId] : members)
    .filter(id => !leaderIds || leaderIds.includes(id));
  const models = [];
  // The leader bonus is constant across a member's supports. Intern whole
  // rows so repeated leaders need only one reference per eligible member.
  for (const [i, leader] of leaders.entries()) {
    if (signal?.aborted) return null;
    const rows = [];
    for (const member of members) {
      if (member !== leader && memberRows.get(member)._characterID === memberRows.get(leader)._characterID) continue;
      const bonus = weights ? weights.leaderBonus(member, leader) : evaluateSlot(member, null, leader).breakdown.leader.total;
      const byBonus = variants.get(member);
      if (!byBonus.has(bonus)) byBonus.set(bonus, byBonus.get(0).map(edge => ({ ...edge, weight: edge.weight + bonus })));
      rows.push(byBonus.get(bonus));
    }
    models.push({leader,rows,powerIsUpperBound:calculator.leaderDependsOnFormation(leader)});
    onProgress?.({ phase: "leader_weights", completed: i + 1, total: leaders.length });
    await yieldControl?.();
  }
  // Song/type bonuses use only the member base, independently of support and
  // leader. This optional job cache is only used with the audited event adapter.
  if(cacheKey!=null)pairCache?.set(cacheKey,{models:reweightModels(models, musicBonuses, -1)});
  return remember(models);
}

export function draftFromPairing(input, leader, edges, shareModifiers = false) {
  const slots = emptySlots();
  const others = edges.filter((e) => e.member !== leader);
  const captain = edges.find((e) => e.member === leader);
  if (!captain) throw new Error("Matching omitted required leader");
  slots[2] = { memberCardId: captain.member, supportCardId: captain.support };
  for (const i of [0, 1, 3, 4]) {
    const e = others.shift(); slots[i] = { memberCardId: e.member, supportCardId: e.support };
  }
  return { ...(shareModifiers ? input.draft : structuredClone(input.draft)), slots };
}

/** Search full candidate inventory. A budgeted result is explicitly incomplete.
 * Lawler subspaces partition the whole legal space; no top-K power prefilter.
 * @param {import("./calculation/optimizer-types.ts").OptimizerOptions} options
 * @returns {Promise<import("./calculation/optimizer-types.ts").OptimizerReport>} */
export async function optimizeInventory({ rules, draft, scope = "selected", inventory, constraints, theoreticalGrowth,
  chart, objective = "formation_power", mode = "ordinary", gekisouScenario, topN = 10, maxEvaluations = 500, checkpoint,
  signal, onProgress, evaluateBatch, batchSize = 1, yieldControl = () => new Promise((r) => setTimeout(r, 0)) }) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 4) throw new Error("Invalid batch size");
  if (!Number.isInteger(topN) || topN < 1 || topN > 100) throw new Error("Invalid topN");
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 0) throw new Error("Invalid search budget");
  if (objective !== "formation_power" && !metric[objective]) throw new Error("Unknown optimizer objective");
  if (!["ordinary", "gekisou"].includes(mode)) throw new Error("Unknown performance mode");
  const input = resolveSearchInput(rules, draft, { scope, inventory, constraints, theoreticalGrowth });
  const calculator = createFormationCalculator(rules);
  const song = metric[objective] ? (mode === "gekisou" ? createGekisouSongCalculator(rules, chart, { scenario: gekisouScenario }) : createFormalSongCalculator(rules, chart)) : null;
  const inputHash = stableSnapshotHash({ input, objective, mode, scenario: song?.scenario, topN, chartHash: song?.timeline.chartHash,
    placementSearchVersion: 1, boundVersion: 5, ruleSetVersion: rules.ruleSetVersion, rulesHash: stableSnapshotHash(rules) });
  if (checkpoint && (checkpoint.inputHash !== inputHash || checkpoint.schemaVersion !== 1)) throw new Error("checkpoint input_mismatch");
  const unsupportedLeaders = [], unsupportedPairs = [];
  const leaderIds = await supportedLeaderIds(calculator, input, unsupportedLeaders, { signal, yieldControl });
  const models = await compilePairingModels(rules, input, { signal, yieldControl, onProgress, leaderIds });
  if (!models) return { status: "cancelled", results: [], evaluated: 0, warnings: [], optimality: "incomplete", upperBound: null, optimalityGap: null, topNComplete: false };
  const modelById = new Map(models.map((m) => [m.leader, m]));
  let factorBound = 1;
  const pairSkills = new Map();
  if (song) {
    const resolve = createFormalSkillResolver(rules), resolveJust = createFormalSkillResolver(rules, { judgement: 6 }), maxima = [];
    const music = mode === "gekisou" && rules.tables.LiveMusic.find(row => `music-${row._id}` === song.timeline.trackId);
    const missions = music && [music._gekisouMission1, music._gekisouMission2, music._gekisouMission3];
    // Every start AND removal is bounded by adding the absolute command value.
    // This intentionally loose float32 bound covers rounding history after end.
    for (const member of input.inventory.memberCardIds) {
      let max = 0;
      for (const support of input.inventory.supportCardIds) {
        const pair = { selectedSongId: input.draft.selectedSongId, slots: [{ memberCardId: member, supportCardId: support }], modifiers: input.draft.modifiers };
        let skill, justEffects;
        try {
          skill = resolve(pair)[0];
          justEffects = missions ? resolveJust(pair)[0].liveEffects : [];
          if (missions) compileGekisouEffects(rules, pair, false, missions, calculator);
        } catch (error) {
          unsupportedPairs.push({ ...pair.slots[0], ...skillMechanismIssue(error) });
          continue;
        }
        pairSkills.set(keyOf(member, support), skill);
        const effects = skill.liveEffects;
        const sum = effects.filter((e, i) => e.active || e.formationDependent || justEffects[i]?.active).reduce((s, e) => s + Math.abs(Math.fround(Math.floor(Math.fround(e.rate * 100000)) / 100000)), 0);
        max = Math.max(max, sum);
      }
      maxima.push(max);
      await yieldControl();
    }
    // Ten starts/ends at most per currently supported member (two effects each).
    // Factor > any reachable sum, including a generous float32 rounding margin.
    factorBound = Math.fround((1 + 2 * maxima.sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0)) * 1.0001);
    if (unsupportedPairs.length) for (const model of models) model.edges = model.edges.filter(edge => pairSkills.has(edge.key));
  }
  const covered = !unsupportedLeaders.length && !unsupportedPairs.length;
  const boundCache = new Map();
  const ordinaryBound = song && mode === 'ordinary' ? createOrdinaryScoreBound({ song, pairSkills,
    legacyFactor: factorBound, input, metric: metric[objective] }) : null;
  const bound = (power) => {
    if (!song) return power;
    if (!boundCache.has(power)) {
      if (boundCache.size >= 8192) boundCache.delete(boundCache.keys().next().value);
      boundCache.set(power, song.upperBound(power, factorBound));
    }
    return boundCache.get(power);
  };
  const solve = (state) => {
    const model = modelById.get(state.leader);
    if (!model) throw new Error("Invalid checkpoint leader");
    const solution = maximumPairing({ edges: model.edges, required: state.required, forbidden: state.forbidden,
      requiredMembers: [...input.constraints.requiredMemberIds, state.leader], requiredSupports: input.constraints.requiredSupportIds });
    return solution ? { ...state, solution, upperBound: ordinaryBound
      ? ordinaryBound(state, model, solution, () => draftFromPairing(input, state.leader, solution.edges))
      : bound(solution.weight) } : null;
  };
  const required = input.constraints.lockedPairs.map((p) => keyOf(p.memberCardId, p.supportCardId));
  const tie = (a,b) => a.leader.localeCompare(b.leader)
    || JSON.stringify([a.required,a.forbidden]).localeCompare(JSON.stringify([b.required,b.forbidden]));
  // Preserve the previous power-first expansion order for short budgets. A
  // second heap tracks the certificate, independently of candidate priority.
  const priority = (a,b) => b.solution.weight-a.solution.weight || tie(a,b);
  const frontier = new SearchQueue((checkpoint?.frontier ?? models.map(m => ({leader:m.leader,required,forbidden:[]}))).map(solve).filter(Boolean), priority);
  let boundFrontier = new SearchQueue(frontier.snapshot(), (a,b) => b.upperBound-a.upperBound || priority(a,b));
  const active = new Set(frontier.snapshot());
  const push = state => { frontier.push(state); boundFrontier.push(state); active.add(state); };
  const remainingBound = () => {
    while (boundFrontier.length && !active.has(boundFrontier.peek())) boundFrontier.pop();
    // Discard buried stale entries so memory remains proportional to the live frontier.
    if (boundFrontier.length > 2 * active.size + 128)
      boundFrontier = new SearchQueue([...active], (a,b) => b.upperBound-a.upperBound || priority(a,b));
    return boundFrontier.peek()?.upperBound ?? 0;
  };
  const evaluator = createCandidateEvaluator({rules,chart,mode,objective,gekisouScenario},{calculator,song});
  const scoreDraft = evaluator.score;
  let baselineResult = null;
  try { baselineResult = scoreDraft(draft); } catch { /* A new inventory needs no preexisting full formation. */ }
  const baseline = baselineResult?.value ?? null;
  const withComparison = (value) => ({ ...value, comparison: compareScoredFormations(value, baselineResult) });
  const results = (checkpoint?.results ?? []).map((r) => ({ ...r, ...withComparison(scoreDraft(r.draft)) }));
  const resultSort = () => results.sort((a, b) => b.value - a.value || a.id.localeCompare(b.id));
  resultSort(); results.splice(topN);
  let evaluated = checkpoint?.evaluated ?? 0, runEvaluated = 0;
  const prune = () => {
    if (results.length === topN && remainingBound() <= results.at(-1).value) {
      frontier.clear(); boundFrontier.clear(); active.clear();
    }
  };
  prune();
  while (frontier.length && !signal?.aborted && (!maxEvaluations || runEvaluated < maxEvaluations)) {
    const states = [];
    const width = Math.min(batchSize, maxEvaluations ? maxEvaluations-runEvaluated : batchSize);
    while (states.length < width && frontier.length) {
      const state=frontier.pop(); active.delete(state);
      if (results.length === topN && state.upperBound <= results.at(-1).value) continue;
      states.push(state);
    }
    if (!states.length) break;
    const drafts = states.map(state => draftFromPairing(input,state.leader,state.solution.edges));
    const values = evaluateBatch ? await evaluateBatch(drafts) : await Promise.all(drafts.map(candidate => evaluator.evaluate(candidate, {
      signal,yieldControl,onProgress:p=>onProgress?.({...p,evaluated})
    })));
    if (!Array.isArray(values) || values.length !== states.length) throw new Error("Invalid candidate batch response");
    for (const [i,state] of states.entries()) {
      const value = values[i];
      // Every uncompleted subspace survives cancellation and can be resumed.
      if (!value) { if (!signal?.aborted) throw new Error("Candidate batch did not complete"); push(state); continue; }
      if (modelById.get(state.leader).powerIsUpperBound ? value.power > state.solution.weight : value.power !== state.solution.weight) throw new Error("Pairing model disagrees with native power calculator");
      if (value.value > state.upperBound) throw new Error("Search bound below evaluated candidate");
      const id = `${state.leader}:${state.solution.edges.map(e=>e.key).join(",")}`;
      results.push({id,...withComparison(value),delta:baseline==null?null:value.value-baseline});
      resultSort(); results.splice(topN);
      for (const child of partitionPairing(state,state.solution)) {
        const solved=solve({leader:child.leader,required:child.required,forbidden:child.forbidden});
        if(solved) push(solved);
      }
      evaluated++; runEvaluated++;
    }
    prune();
    onProgress?.({phase:"search",completed:evaluated,frontier:frontier.length,concurrency:batchSize,
      best:results[0]?.value??null,upperBound:covered ? Math.max(results[0]?.value??0,remainingBound()) : undefined,
      // A small live preview, never the entire growing search frontier.
      bestCandidate:results[0]??null});
    await yieldControl();
  }
  const finished = frontier.length === 0;
  const complete = covered && finished;
  const upperBound = covered ? Math.max(results[0]?.value ?? 0, remainingBound()) : null;
  return { status: finished ? (results.length || !covered ? "completed" : "no_feasible_formation") : signal?.aborted ? "cancelled" : "budget_exhausted", objective, mode,
    searchScope: scope, inputHash, sourceReleaseId: rules.sourceReleaseId, ruleSetVersion: rules.ruleSetVersion,
    optimality: complete ? (results.length ? (mode === "gekisou" && song ? "best_within_simulation" : "proven_within_model") : "infeasible") : "incomplete", topNComplete: complete, upperBound,
    optimalityGap: results.length && covered ? upperBound - results[0].value : null,
    scoringCoverage: { complete: covered, unsupportedLeaders, unsupportedPairs },
    evaluated, baseline, baselineResult, results, warnings: [...input.assumptions, ...(song?.timeline.warnings ?? []),
      ...(!covered ? ['部分卡片配对暂无法计算，结果只覆盖可完整计算的队伍。'] : [])],
    ...(finished ? {} : { checkpoint: { schemaVersion: 1, inputHash, evaluated,
      results: results.map(({ id, draft, delta }) => ({ id, draft, delta })),
      frontier: frontier.snapshot().map(({ leader, required, forbidden }) => ({ leader, required, forbidden })) } }) };
}
