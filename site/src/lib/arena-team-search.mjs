import { createGridPairingFactory } from './scoring-rules/maximum-pairing.mjs';
import { arenaComboCombinations, arenaLineupReplacements, arenaSlotReplacements, arenaSupportReplacements } from './arena-team-replacements.mjs';
import { comboReference, comboScreenOrders, compareComboTeams, scoreComboSong, screenComboSeeds, scoreComboTeams, summarizeComboPool } from './arena-combo-comparison.mjs';
import { applyArenaContext, arenaTeamMission } from '../../../packages/scoring/scoring-rules/arena-context.mjs';
import { createArenaRankingSampler, extendArenaRanking } from '../../../packages/scoring/scoring-rules/arena-comparison.mjs';
import { skillOrdersFor } from '../../../packages/scoring/scoring-rules/skill-order-sampling.mjs';
import { createGekisouSongCalculator, createGekisouTeamResolver, gekisouOrderSeed } from './scoring-rules/gekisou-song-score.mjs';
import { preparePlayerSamples, normalizePerformanceScenario } from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { createFormationCalculator } from './scoring-rules/formation-power.mjs';
import { resolveSearchInput } from './scoring-rules/formation-input.mjs';
import { compilePairingModels, draftFromPairing, supportedSkillPool } from './inventory-optimizer.mjs';
import { createTeamDraft } from './team-draft.mjs';
import { stableSnapshotHash } from './scoring-engine.mjs';
import { UnsupportedSkillMechanismError } from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import { arenaSavedCandidate } from './arena-luck-candidates.mjs';
import { createArenaLuckSearch } from './arena-luck-search.mjs';
import { normalizeArenaSkillPreferences, createArenaSkillPolicy, matchArenaSkills, arenaPreferredCandidate } from './arena-skill-policy.mjs';

function arenaInput(rules, profile, context, songs, cardScope, prepareSeeds = true) {
  if (!['owned', 'reference'].includes(cardScope)) throw Error('未知的卡库范围');
  const base = createTeamDraft({ selectedSongId: songs[0].trackId, selectedDifficulty: songs[0].difficulty,
    modifiers: { ...structuredClone(profile?.account ?? {}), growth: structuredClone(profile?.inventory?.growth ?? {}) } });
  const input = resolveSearchInput(rules, base, { scope: cardScope, inventory: profile?.inventory,
    constraints: { bandId: context.bandId } });
  return prepareSeeds ? supportedSkillPool(rules, input, [arenaTeamMission(rules, songs[0].trackId)]) : input;
}

// Always read replacement growth from the full inventory, even though each
// candidate carries only its own ten cards across worker boundaries.
function teamModifiers(draft, ids) {
  const pick = values => Object.fromEntries(ids.map(id => [id, values[id]]));
  const { growth, planningResult } = draft.modifiers;
  const modifiers = { ...draft.modifiers, growth: pick(growth) };
  if (planningResult) modifiers.planningResult = { ...planningResult, actualGrowth: pick(planningResult.actualGrowth) };
  return modifiers;
}

/** Power seeds under different mission requirements preserve count, conversion,
 * window and score cards. They generate candidates; power never ranks the
 * final results. This bounded search has no global optimality certificate. */
export async function generateArenaCandidates(rules, profile, context, songs, options = {}) {
  const input = arenaInput(rules, profile, context, songs, options.cardScope ?? 'owned');
  const { candidates, windowTeams } = await generateSeeds(rules, input, songs, options);
  return candidates.concat(windowTeams);
}

async function generateSeeds(rules, input, songs, { onProgress, yieldControl = async () => {}, skillPreferences, referenceIds, referenceOnly }) {
  const mission = arenaTeamMission(rules, songs[0].trackId);
  const label = mission === 1 ? 'COMBO' : 'JUST';
  const settings = normalizeArenaSkillPreferences(mission === 1 ? { preference: 'count' } : skillPreferences);
  const policy = createArenaSkillPolicy(rules, input, settings, mission);
  const power = createFormationCalculator(rules), t = rules.tables;
  const missionMembers = new Set(t.GekisouSkill.filter(s => s._gekisouMissionType === mission).map(s => s._id));
  const missionSupports = new Set(t.GekisouSupportSkill.filter(s => s._gekisouMissionType === mission).map(s => s._id));
  const members = input.inventory.memberCardIds.filter(id => missionMembers.has(power.card(id, 'member')._gekisouSkillID));
  // Ordinary conversion precedes the task judgement. Even a support from
  // another mission can turn a break into a hit and keep the LIFE tier.
  const corrections = new Set();
  if (mission === 1) {
    const breaks = new Set(t.SkillTarget.filter(r => r._skillTargetType === 4 && [1, 2].includes(r._judgement)).map(r => r._id));
    for (const e of t.SupportSkillEffect) if (e._skillEffectType === 12006 && e._effectValue >= 3 &&
      e._skillTargetIDs.some(id => breaks.has(id))) corrections.add(e._supportSkillID);
  }
  const correctsBreak = card => corrections.has(card._supportSkillId01) || corrections.has(card._supportSkillId02);
  const supports = input.inventory.supportCardIds.filter(id => {
    const card = power.card(id, 'support');
    return correctsBreak(card) || [card._gekisouSupportSkillId01, card._gekisouSupportSkillId02].some(id => missionSupports.has(id));
  });
  const withEffect = type => supports.filter(id => {
    const card = power.card(id, 'support'), skills = [card._gekisouSupportSkillId01, card._gekisouSupportSkillId02];
    return t.GekisouSupportSkillEffect.some(e => missionSupports.has(e._gekisouSupportSkillID) && skills.includes(e._gekisouSupportSkillID) && e._skillEffectType === type);
  });
  let tasks = [ { name: '综合力起点', members: [], supports: [] },
    ...members.map(id => ({ name: `${label} 成员组合`, members: [id], supports: [] })),
    ...supports.map(id => ({ name: `${label} 留影组合`, members: [], supports: [id] })) ];
  if (mission === 1) {
    tasks.splice(1, 0, { name: 'COMBO 计数起点', members: [], supports: [],
      prefer: edge => Number(policy.has(edge.member, 'count')) + Number(policy.has(edge.support, 'count')) });
    tasks.unshift({ name: 'COMBO 计数与得分', members: [], supports: [], reference: true,
      prefer: policy.comboPriority });
    // Seed score-heavy teams with each protection/conversion option without
    // enumerating the Cartesian product of all pairs of support cards.
    const score = new Set(withEffect(2001));
    if (score.size) {
      const prefer = edge => Number(score.has(edge.support));
      tasks.push({ name: '连击得分', members: [], supports: [], prefer });
      const ordinary = supports.filter(id => correctsBreak(power.card(id, 'support')));
      for (const id of new Set([...withEffect(12006), ...withEffect(12004), ...ordinary]))
        tasks.push({ name: '连击得分与容错组合', members: [], supports: [id], prefer });
    }
  } else {
    if (settings.preference !== 'none') tasks.splice(1, 0, { name: '技能偏好起点', members: [], supports: [],
      prefer: edge => Number(policy.has(edge.member, settings.preference)) + Number(policy.has(edge.support, settings.preference)) });
    const windows = new Set(withEffect(4004));
    // Requiring a single window can leave every other slot to power.
    // Also try several windows together with a counter or scorer.
    if (windows.size >= 2) {
      const prefer = edge => Number(windows.has(edge.support));
      for (const id of members) tasks.push({ name: '计数与扩窗组合', members: [id], supports: [], prefer, windows: true });
      for (const id of withEffect(2001)) tasks.push({ name: '得分与扩窗组合', members: [], supports: [id], prefer, windows: true });
    }
    for (const a of withEffect(13005)) for (const b of windows) if (a !== b)
      tasks.push({ name: '转换与扩窗组合', members: [], supports: [a, b] });
  }
  if (referenceOnly) tasks = tasks.filter(task => task.reference);
  const focusedCharacters = new Set(members.map(id => power.card(id, 'member')._characterID));
  const focused = new Set(input.inventory.memberCardIds.filter(id => members.includes(id) || !focusedCharacters.has(power.card(id, 'member')._characterID)));
  const candidates = new Map(), extra = new Map();
  const grid = createGridPairingFactory({ compact: false });
  const seedSongs = [...new Map(songs.map(song => {
    const music = t.LiveMusic.find(m => `music-${m._id}` === song.trackId);
    return [JSON.stringify([music._musicType, music._bestMusicTagIDs]), song];
  })).values()];
  let completed = 0;
  for (const song of seedSongs) {
    const current = { ...input, draft: { ...input.draft, selectedSongId: song.trackId, selectedDifficulty: song.difficulty } };
    const models = await compilePairingModels(rules, current, { yieldControl, leaderIds: input.leaderIds });
    for (const focus of [false, true]) {
      const choices = models.map(model => {
        const edges = focus ? model.edges.filter(edge => focused.has(edge.member)) : model.edges;
        const priority = 5 * edges.reduce((max, edge) => Math.max(max, edge.weight), 0) + 1;
        return { model, edges, priority };
      });
      for (const task of tasks) {
        const everyLeader = !task.members.length && !task.supports.length;
        let best;
        for (const { model, edges, priority } of choices) {
          const match = await matchArenaSkills({ edges, requiredMembers: [...new Set([model.leader, ...task.members])], requiredSupports: task.supports,
            weight: task.prefer ? edge => edge.weight + priority * task.prefer(edge) : undefined }, policy, yieldControl, grid);
          if (!match) continue;
          // The solver objective can include a preference bonus. Sum the
          // original edge weights for an upper bound on team power.
          const preferenceCount = task.prefer ? match.edges.reduce((sum, edge) => sum + task.prefer(edge), 0) : 0;
          const bound = match.edges.reduce((sum, edge) => sum + edge.weight, 0);
          if (best && (preferenceCount < best.preferenceCount || preferenceCount === best.preferenceCount && bound <= best.value)) continue;
          const modifiers = teamModifiers(current.draft, match.edges.flatMap(edge => [edge.member, edge.support]));
          const draft = draftFromPairing({ ...current, draft: { ...current.draft, modifiers } }, model.leader, match.edges, true);
          const skillCounts = policy?.counts(match.edges);
          // Unrestricted tasks retain every eligible leader for replay.
          if (everyLeader) {
            const id = stableSnapshotHash(draft.slots);
            if (task.reference) referenceIds?.add(id);
            if (!candidates.has(id)) candidates.set(id, { id, name: task.prefer ? `${task.name} · 队长比较` : focus ? '计数侧重 · 队长比较' : '综合力起点 · 队长比较', draft, skillCounts });
          } else {
            const value = model.powerIsUpperBound ? power.calculate(draft).total.total : bound;
            if (!best || preferenceCount > best.preferenceCount || value > best.value) best = { draft, value, skillCounts, preferenceCount };
          }
        }
        if (best) {
          const id = stableSnapshotHash(best.draft.slots);
          const target = task.windows ? extra : candidates;
          if (!target.has(id)) target.set(id, { id, name: focus ? `计数侧重 · ${task.name}` : task.name, draft: best.draft, skillCounts: best.skillCounts });
        }
        onProgress?.({ phase: 'generate', completed: ++completed, total: seedSongs.length * tasks.length * 2, candidates: candidates.size });
        await yieldControl();
      }
    }
  }
  for (const id of candidates.keys()) extra.delete(id);
  return { candidates: [...candidates.values()], windowTeams: [...extra.values()], supports, policy };
}

const screenPlan = skillOrdersFor('screen').map((order, i) => ({ order, seed: gekisouOrderSeed(i) }));

// One cache per search worker. Refinement revisits the same charts.
// Count player inputs as separate histories and stream charts over budget.
export function createArenaEvaluationCache() {
  const charts = new WeakMap(), teams = new WeakMap();
  let remaining = globalThis.navigator?.deviceMemory <= 4 ? 8000 : 32000;
  return (rules, context, performance, song, scorePrecision) => {
    const { chart } = song;
    const cached = charts.get(chart);
    if (cached && (cached.combo || scorePrecision === 'full') && cached.rules === rules && cached.performance === performance && cached.context === context) return cached;
    const { timeline, inputs } = preparePlayerSamples(rules, chart, performance);
    const music = rules.tables.LiveMusic.find(row => `music-${row._id}` === timeline.trackId);
    const missions = [music._gekisouMission1, music._gekisouMission2, music._gekisouMission3];
    const combo = missions.every(mission => mission === 1);
    const key = JSON.stringify([music._musicType, music._bestMusicTagIDs, music._bandIDs, missions]);
    const resolve = createGekisouTeamResolver(rules);
    function resolveTeam(draft, missions, options) {
      // A private draft spans this batch only. Power depends on the effective
      // attribute and tags, and the skill compiler filters by mission.
      const previous = teams.get(draft);
      if (previous?.key === key) return previous.team;
      const team = resolve(draft, missions, options);
      teams.set(draft, { key, team });
      return team;
    }
    const calculators = inputs.map(input => createGekisouSongCalculator(rules, chart, {
      timeline, resolveTeam, performance: input, performanceOrder: 'sampled',
      scenario: { ranks: Array(3).fill(context.participantCount), frameRate: performance.frameRate },
      scorePrecision: combo ? 'full' : scorePrecision
    }));
    const setup = { rules, context, performance, calculators, combo };
    const cost = timeline.events.length * inputs.length;
    if ((combo || scorePrecision === 'full') && cost <= remaining) {
      remaining -= cost;
      charts.set(chart, setup);
    }
    return setup;
  };
}

export async function evaluateArenaCandidates({ rules, context, songs, performance, candidates, scorePrecision = 'full' }, { onProgress, yieldControl = async () => {}, screenRooms, cache = createArenaEvaluationCache() } = {}) {
  const evaluated = candidates.map(candidate => ({ ...candidate, songs: [] })), omitted = new Map();
  const drafts = candidates.map(({ draft }) => ({ ...draft }));
  for (const [s, song] of songs.entries()) {
    const { calculators, combo } = cache(rules, context, performance, song, scorePrecision);
    const samplePlan = combo && scorePrecision === 'screen' ? screenPlan : null;
    let rankSample;
    for (const [index, candidate] of evaluated.entries()) {
      if (!omitted.has(candidate.id)) try {
        const samples = [], sectionCache = [new Map(), new Map(), new Map()];
        let power;
        const draft = drafts[index];
        draft.selectedSongId = song.trackId;
        draft.selectedDifficulty = song.difficulty;
        for (const calculator of calculators) {
          const result = calculator.calculateRankingSamples(draft, { samplePlan });
          if (result.randomSampling) throw Error('当前任务比较暂不支持带随机效果的候选');
          power = result.power;
          rankSample ??= createArenaRankingSampler(rules, result.rankingSamples[0].sections.map(section => section.missionType), context.participantCount);
          for (const sample of result.rankingSamples) samples.push(rankSample(sample, sectionCache));
          await yieldControl();
        }
        candidate.songs.push(screenRooms
          ? { power, screening: scoreComboSong(samples, screenRooms[s]) }
          : { power, samples });
      } catch (error) {
        if (!(error instanceof UnsupportedSkillMechanismError)) throw error;
        candidate.songs = [];
        omitted.set(candidate.id, { id: candidate.id, reason: error.message, ...error.detail });
      }
      onProgress?.({ phase: 'evaluate', completed: s * candidates.length + index + 1, total: candidates.length * songs.length, candidates: candidates.length });
    }
  }
  return { evaluated: evaluated.filter(candidate => !omitted.has(candidate.id)),
    omitted: candidates.filter(candidate => omitted.has(candidate.id)).map(candidate => omitted.get(candidate.id)) };
}

function comboFinalists(extra, proposals, reserve) {
  const ids = new Set(extra.slice(0, 12).map(c => c.id));
  // Keep count specialists and raw score leaders even if the ten sampled
  // orders miss the skill positions on which they win a section.
  for (const c of [...extra].sort((a, b) => b.comboCount - a.comboCount).slice(0, 4)) ids.add(c.id);
  for (const c of [...extra].sort((a, b) => b.firstRankScore - a.firstRankScore).slice(0, 4)) ids.add(c.id);
  for (const name of new Set(extra.map(c => c.name))) ids.add(extra.find(c => c.name === name).id);
  // Recheck the next band in full. Splitting the same ten orders into
  // subsets cannot reveal interactions absent from all ten.
  reserve.push(...extra.filter(c => !ids.has(c.id)).slice(0, 12).map(c => proposals.get(c.id)));
  return extra.filter(c => ids.has(c.id)).map(c => proposals.get(c.id));
}

// Power matching can change a counter's paired support. Expand the initial
// winner before adding multi-window hands, so its direct swaps survive too.
// Settle cheaper lineup changes before trying each unused JUST support.
async function refineJust({ rules, input, seeds, songs, ranked, bounds, omitted, evaluate, yieldControl }) {
  const power = createFormationCalculator(rules);
  const { policy, supports, windowTeams } = seeds;
  const seen = new Set([...seeds.candidates, ...windowTeams].map(c => c.id));
  const expanded = new Set(), complete = new Set();
  let round = 0;
  while (!complete.has(ranked[0].id)) {
    const winner = ranked[0], proposals = round ? [] : windowTeams.slice();
    const addSupports = expanded.has(winner.id);
    if (addSupports) complete.add(winner.id);
    else expanded.add(winner.id);
    for (const i of winner.draft.slots.keys()) {
      const changes = addSupports
        ? arenaSupportReplacements(winner.draft.slots, i, supports)
        : arenaLineupReplacements(winner.draft.slots, i, input.inventory, power);
      for (const { slots, name } of changes) {
        if (input.leaderIds && !input.leaderIds.includes(slots[2].memberCardId)) continue;
        const id = stableSnapshotHash(slots);
        if (seen.has(id)) continue;
        seen.add(id);
        const skillCounts = policy?.counts(slots.map(s => ({ member: s.memberCardId, support: s.supportCardId })));
        if (policy?.limits.some(({ kind, role, min, max }) => skillCounts[kind][role] < min || skillCounts[kind][role] > max)) continue;
        const modifiers = teamModifiers(input.draft, slots.flatMap(s => [s.memberCardId, s.supportCardId]));
        proposals.push({ id, name, draft: { ...winner.draft, slots, modifiers }, skillCounts });
      }
      await yieldControl();
    }
    if (!proposals.length) continue;
    const batch = await evaluate(proposals, 'just-refine', 'full', ++round);
    omitted.push(...batch.omitted);
    ranked = extendArenaRanking(ranked, batch.evaluated, songs, bounds);
  }
  return ranked;
}

async function refineCombo({ rules, input, songs, rooms, ranked, seen, omitted, evaluate, yieldControl }) {
  const power = createFormationCalculator(rules);
  const refinement = { rounds: 0, screened: 0, rescored: 0, combined: 0, reconsidered: 0 };

  const expanded = new Map(), combined = new Set(), reserve = [];
  const compact = ({ id, draft, comboScore, firstRankScore }) => ({ id, draft: { slots: draft.slots }, comboScore, firstRankScore });
  const singles = screenComboSeeds(ranked, songs, rooms).map(compact);
  const screenRooms = rooms.map(comboScreenOrders);
  while (!combined.has(ranked[0].id) || reserve.length) {
    const leader = ranked[0], proposals = new Map();
    const multi = expanded.has(leader.id);
    const add = ({ slots, name }) => {
      if (input.leaderIds && !input.leaderIds.includes(slots[2].memberCardId)) return;
      const id = stableSnapshotHash(slots);
      if (seen.has(id)) return;
      seen.add(id);
      const modifiers = teamModifiers(input.draft, slots.flatMap(slot => [slot.memberCardId, slot.supportCardId]));
      proposals.set(id, { id, name, draft: { ...leader.draft, slots, modifiers } });
    };
    if (multi) {
      combined.add(leader.id);
      for (const proposal of expanded.get(leader.id)) add(proposal);
      refinement.combined += proposals.size;
    } else {
      for (let i = 0; i < 5; i++) {
        for (const proposal of arenaSlotReplacements(leader.draft.slots, i, input.inventory, power)) add(proposal);
        await yieldControl();
      }
    }
    let finalists = [];
    if (proposals.size) {
      refinement.rounds++;
      refinement.screened += proposals.size;
      const screened = await evaluate([...proposals.values()], multi ? 'combo-combine' : 'combo-screen', 'screen', refinement.rounds, screenRooms);
      omitted.push(...screened.omitted);
      if (screened.evaluated.length) {
        const order = scoreComboTeams(screened.evaluated, songs, screenRooms);
        if (!multi) singles.push(...order.map(compact));
        finalists = comboFinalists(order, proposals, reserve);
      }
    }
    if (multi) {
      refinement.reconsidered += reserve.length;
      finalists.push(...reserve.splice(0));
    } else {
      // Delay joint changes until single adjustments settle. Retain only
      // slots and scores, without keeping the screening matrix.
      expanded.set(leader.id, [...arenaComboCombinations(leader.draft.slots, singles.sort(compareComboTeams))]);
    }
    if (!finalists.length) continue;
    const complete = await evaluate(finalists, 'combo-refine', 'full', refinement.rounds);
    refinement.rescored += finalists.length;
    omitted.push(...complete.omitted);
    ranked.push(...scoreComboTeams(complete.evaluated, songs, rooms));
    ranked.sort(compareComboTeams);
  }
  return { ranked, refinement };
}

export async function searchArenaTeams({ rules: sourceRules, profile, stage, songs, performanceScenario, cardScope = 'owned', skillPreferences, comparisonTeam = null, fixedTeam = false }, { onProgress, onSnapshot, onLuckSession, luckOptions = {}, yieldControl = async () => {}, evaluateCandidates = evaluateArenaCandidates } = {}) {
  const { context, rules } = applyArenaContext(sourceRules, stage);
  if (!songs?.length) throw Error('请至少选择一首歌曲作为评估范围');
  if (songs.some(s => !Number.isFinite(s.weight) || s.weight <= 0)) throw Error('曲目权重须为正数');
  const keys = songs.map(s => s.trackId);
  if (new Set(keys).size !== keys.length) throw Error('每首歌曲只选一档难度，请合并歌曲权重');
  const performance = normalizePerformanceScenario(performanceScenario);
  let mission;
  for (const song of songs) {
    if (!song.chart || song.chart.sourceReleaseId !== rules.sourceReleaseId || song.chart.trackId !== song.trackId || song.chart.difficulty !== song.difficulty) throw Error('谱面与内容版本不一致，请重新加载');
    const current = arenaTeamMission(rules, song.trackId);
    if (mission && mission !== current) throw Error('暂不支持混段，曲池中所有歌曲须为同一种任务');
    mission = current;
  }
  const input = arenaInput(rules, profile, context, songs, cardScope, !fixedTeam && mission !== 2);
  let fixedCandidate;
  if (fixedTeam) {
    if (!comparisonTeam) throw Error('请先选择要评估的已保存队伍。');
    fixedCandidate = arenaSavedCandidate(rules, input, comparisonTeam);
    fixedCandidate.name = comparisonTeam.name;
  }
  if (mission === 2) {
    const session = createArenaLuckSearch({ sourceRules, rules, profile, context, songs, performance, cardScope, comparisonTeam, fixedCandidate }, { ...luckOptions, onProgress, onSnapshot, yieldControl });
    onLuckSession?.(session);
    try { return await session.run(); } finally { if (!onLuckSession) session.close(); }
  }
  const settings = normalizeArenaSkillPreferences(!fixedTeam && mission === 3 ? skillPreferences : undefined);
  const referenceIds = new Set();
  const seeds = fixedTeam ? { candidates: [fixedCandidate] }
    : await generateSeeds(rules, input, songs, { onProgress, yieldControl, skillPreferences: settings, referenceIds });
  const { candidates } = seeds;
  if (!candidates.length) throw Error('当前卡库无法组成符合技能数量限制的队伍，请调整限制或切换卡库范围。');
  const cache = createArenaEvaluationCache();
  const evaluate = (teams, phase, scorePrecision, round, screenRooms) => evaluateCandidates({ rules, context, mission, songs, performance, candidates: teams, scorePrecision },
    { cache, onProgress: phase !== 'evaluate' ? p => onProgress?.({ ...p, phase, round }) : onProgress, yieldControl, screenRooms });
  const { evaluated, omitted } = await evaluate(candidates, 'evaluate', 'full');
  if (!evaluated.length) throw Error('候选队伍的技能暂不能完整计算，未生成推荐。');
  const summaries = songs.map(({ chart, ...song }) => ({ ...song, chartHash: stableSnapshotHash(chart) }));
  let ranked, refinement, reference;
  if (mission === 1) {
    // Full-card searches already scored the same count-focused seeds. Owned
    // inventories and locked teams never restrict the opposition.
    let opponents;
    if (cardScope === 'reference' && !fixedTeam) {
      opponents = evaluated.filter(c => referenceIds.has(c.id));
    } else {
      const pool = arenaInput(rules, profile, context, songs, 'reference');
      const referenceSeeds = await generateSeeds(rules, pool, songs, { yieldControl, referenceOnly: true });
      opponents = (await evaluate(referenceSeeds.candidates, 'combo-reference', 'full')).evaluated;
    }
    reference = comboReference(opponents, songs, context.participantCount - 1, performance.seed);
    ranked = scoreComboTeams(evaluated, songs, reference.rooms);
    if (!fixedTeam) {
      ({ ranked, refinement } = await refineCombo({ rules, input, songs, rooms: reference.rooms, ranked,
        seen: new Set(candidates.map(c => c.id)), omitted, evaluate, yieldControl }));
    }
    summarizeComboPool(ranked, summaries, reference.rooms);
  } else {
    const bounds = new WeakMap();
    ranked = extendArenaRanking([], evaluated, summaries, bounds);
    if (!fixedTeam) ranked = await refineJust({ rules, input, seeds, songs, ranked, bounds, omitted, evaluate, yieldControl });
  }
  const version = mission === 1 ? 8 : 5;
  return { version, sourceReleaseId: rules.sourceReleaseId, stage: context, songs: summaries, performance,
    cardScope, fixedTeam, skillPreferences: settings, preferredCandidateId: arenaPreferredCandidate(ranked, settings.preference),
    poolMode: 'one_difficulty_per_song', weightMeaning: 'evaluation_importance',
    inputHash: stableSnapshotHash({ rules: stableSnapshotHash(sourceRules), profile, cardScope, ...(fixedCandidate ? { fixedSlots: fixedCandidate.draft.slots } : {}), skillPreferences: settings, stage: context, songs: summaries, performance, searchVersion: version }),
    ...(reference ? { method: 'combo_reference_score', opponentModel: 'full_growth_count_teams', comboReference: reference }
      : { method: 'pairwise_rank_envelope', opponentModel: 'independent_rank_envelope' }),
    generated: ranked.length + omitted.length, omitted, excludedSkills: input.excludedSkills, candidates: ranked, ...(refinement ? { refinement } : {}),
    orderCount: 120, optimality: 'candidate_set_only' };
}
