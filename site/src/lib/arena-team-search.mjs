import { arenaComboCombinations, arenaSlotReplacements } from './arena-team-replacements.mjs';
import { skillOrdersFor } from '../../../packages/scoring/scoring-rules/skill-order-sampling.mjs';
import { applyArenaContext, arenaTeamMission } from '../../../packages/scoring/scoring-rules/arena-context.mjs';
import { arenaRankingSample, extendArenaRanking, rankArenaCandidates } from '../../../packages/scoring/scoring-rules/arena-comparison.mjs';
import { createGekisouSongCalculator } from './scoring-rules/gekisou-song-score.mjs';
import { createPerformanceScenario, normalizePerformanceScenario } from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { createFormationCalculator } from './scoring-rules/formation-power.mjs';
import { resolveSearchInput } from './scoring-rules/formation-input.mjs';
import { compilePairingModels, draftFromPairing } from './inventory-optimizer.mjs';
import { createTeamDraft } from './team-draft.mjs';
import { stableSnapshotHash } from './scoring-engine.mjs';
import { UnsupportedSkillMechanismError } from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import { arenaSavedCandidate } from './arena-luck-candidates.mjs';
import { createArenaLuckSearch } from './arena-luck-search.mjs';
import { normalizeArenaSkillPreferences, createArenaSkillPolicy, matchArenaSkills, arenaPreferredCandidate } from './arena-skill-policy.mjs';

function arenaInput(rules, profile, context, songs, cardScope) {
  if (!['owned', 'reference'].includes(cardScope)) throw Error('未知的卡库范围');
  const base = createTeamDraft({ selectedSongId: songs[0].trackId, selectedDifficulty: songs[0].difficulty,
    modifiers: { ...structuredClone(profile?.account ?? {}), growth: structuredClone(profile?.inventory?.growth ?? {}) } });
  return resolveSearchInput(rules, base, { scope: cardScope, inventory: profile?.inventory,
    constraints: { bandId: context.bandId } });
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
  return generateSeeds(rules, input, songs, options);
}

async function generateSeeds(rules, input, songs, { onProgress, yieldControl = async () => {}, skillPreferences }) {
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
  const tasks = [ { name: '综合力起点', members: [], supports: [] },
    ...members.map(id => ({ name: `${label} 成员组合`, members: [id], supports: [] })),
    ...supports.map(id => ({ name: `${label} 留影组合`, members: [], supports: [id] })) ];
  if (mission === 1) {
    tasks.splice(1, 0, { name: 'COMBO 计数起点', members: [], supports: [],
      prefer: edge => Number(policy.has(edge.member, 'count')) + Number(policy.has(edge.support, 'count')) });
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
    for (const a of withEffect(13005)) for (const b of withEffect(4004)) if (a !== b)
      tasks.push({ name: '转换与扩窗组合', members: [], supports: [a, b] });
  }
  const focusedCharacters = new Set(members.map(id => power.card(id, 'member')._characterID));
  const focused = new Set(input.inventory.memberCardIds.filter(id => members.includes(id) || !focusedCharacters.has(power.card(id, 'member')._characterID)));
  const candidates = new Map();
  const seedSongs = [...new Map(songs.map(song => {
    const music = t.LiveMusic.find(m => `music-${m._id}` === song.trackId);
    return [JSON.stringify([music._musicType, music._bestMusicTagIDs]), song];
  })).values()];
  let completed = 0;
  for (const song of seedSongs) {
    const current = { ...input, draft: { ...input.draft, selectedSongId: song.trackId, selectedDifficulty: song.difficulty } };
    const models = await compilePairingModels(rules, current, { yieldControl });
    for (const focus of [false, true]) for (const task of tasks) {
      let best;
      for (const model of models) {
        const edges = focus ? model.edges.filter(edge => focused.has(edge.member)) : model.edges;
        const priority = task.prefer ? 5 * edges.reduce((max, edge) => Math.max(max, edge.weight), 0) + 1 : 0;
        const match = await matchArenaSkills({ edges, requiredMembers: [...new Set([model.leader, ...task.members])], requiredSupports: task.supports,
          weight: task.prefer ? edge => edge.weight + priority * task.prefer(edge) : undefined }, policy, yieldControl);
        if (!match) continue;
        const modifiers = teamModifiers(current.draft, match.edges.flatMap(edge => [edge.member, edge.support]));
        const draft = draftFromPairing({ ...current, draft: { ...current.draft, modifiers } }, model.leader, match.edges);
        const value = power.calculate(draft).total.total;
        const skillCounts = policy?.counts(match.edges);
        const preferenceCount = task.prefer ? match.edges.reduce((sum, edge) => sum + task.prefer(edge), 0) : 0;
        if (!best || preferenceCount > best.preferenceCount || preferenceCount === best.preferenceCount && value > best.value) best = { draft, value, skillCounts, preferenceCount };
        // Keep every eligible leader for both unrestricted and mission-focused
        // starting lineups; choosing a captain is not a power-only decision.
        if (!task.members.length && !task.supports.length) {
          const id = stableSnapshotHash(draft.slots);
          if (!candidates.has(id)) candidates.set(id, { id, name: task.prefer ? `${task.name} · 队长比较` : focus ? '计数侧重 · 队长比较' : '综合力起点 · 队长比较', draft, skillCounts });
        }
      }
      if (best) {
        const id = stableSnapshotHash(best.draft.slots);
        if (!candidates.has(id)) candidates.set(id, { id, name: focus ? `计数侧重 · ${task.name}` : task.name, draft: best.draft, skillCounts: best.skillCounts });
      }
      onProgress?.({ phase: 'generate', completed: ++completed, total: seedSongs.length * tasks.length * 2, candidates: candidates.size });
      await yieldControl();
    }
  }
  return [...candidates.values()];
}

export async function evaluateArenaCandidates({ rules, context, songs, performance, candidates, scorePrecision = 'full' }, { onProgress, yieldControl = async () => {} } = {}) {
  const evaluated = candidates.map(candidate => ({ ...candidate, songs: [] })), omitted = new Map();
  // Retain one song's replay setup per worker, independent of pool size.
  // Candidate/song/sample order in the returned matrix remains unchanged.
  for (const [s, song] of songs.entries()) {
    const calculators = Array.from({ length: performance.samples }, (_, sample) => createGekisouSongCalculator(rules, song.chart, {
      performance: createPerformanceScenario(rules, song.chart, performance, sample), performanceOrder: 'sampled',
      scenario: { ranks: Array(3).fill(context.participantCount), frameRate: performance.frameRate }, scorePrecision
    }));
    for (const [index, candidate] of evaluated.entries()) {
      if (!omitted.has(candidate.id)) try {
        const samples = [], sectionCache = [new Map(), new Map(), new Map()];
        let power;
        for (const calculator of calculators) {
          const result = calculator.calculateRankingSamples({ ...candidate.draft, selectedSongId: song.trackId, selectedDifficulty: song.difficulty });
          if (result.randomSampling) throw Error('当前任务比较暂不支持带随机效果的候选');
          power = result.power;
          const missions = result.rankingSamples[0].sections.map(section => section.missionType);
          for (const sample of result.rankingSamples) {
            samples.push(arenaRankingSample(rules, sample, missions, context.participantCount, sectionCache));
          }
          await yieldControl();
        }
        candidate.songs.push({ power, samples });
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

// Compare replacements with exactly the same ten orders for every player
// sample. A screen row never enters the final comparison or a saved replay.
function screenSampleIndices(samples) {
  const orders = skillOrdersFor('full').map(order => order.join());
  const indices = skillOrdersFor('screen').map(order => orders.indexOf(order.join()));
  return Array.from({ length: samples }, (_, i) => indices.map(j => i * orders.length + j)).flat();
}

function comboFinalists(order, proposals, reserve) {
  const extra = order.filter(c => proposals.has(c.id));
  // Keep the strongest threats, even when they cannot win themselves.
  const ids = new Set(extra.slice(0, 12).map(c => c.id));
  for (const c of order.slice(0, 12)) ids.add(c.alternativeId);
  for (const c of [...extra].sort((a, b) => b.firstRankScore - a.firstRankScore).slice(0, 4)) ids.add(c.id);
  for (const name of new Set(extra.map(c => c.name))) ids.add(extra.find(c => c.name === name).id);
  // Recheck the next band in full. Splitting the same ten orders into
  // subsets cannot reveal interactions absent from all ten.
  reserve.push(...extra.filter(c => !ids.has(c.id)).slice(0, 12).map(c => proposals.get(c.id)));
  return extra.filter(c => ids.has(c.id)).map(c => proposals.get(c.id));
}

async function refineCombo({ rules, input, songs, performance, ranked, seen, omitted, evaluate, yieldControl }) {
  const power = createFormationCalculator(rules);
  const refinement = { rounds: 0, screened: 0, rescored: 0, combined: 0, reconsidered: 0 };
  const indices = screenSampleIndices(performance.samples);
  const expanded = new Map(), combined = new Set(), reserve = [];
  while (!combined.has(ranked[0].id) || reserve.length) {
    const leader = ranked[0], proposals = new Map();
    const multi = expanded.has(leader.id);
    const add = ({ slots, name }) => {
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
    let order = ranked, finalists = [];
    if (proposals.size) {
      refinement.rounds++;
      refinement.screened += proposals.size;
      const screened = await evaluate([...proposals.values()], multi ? 'combo-combine' : 'combo-screen', 'screen', refinement.rounds);
      omitted.push(...screened.omitted);
      if (screened.evaluated.length) {
        const rows = ranked.map(c => ({ id: c.id, draft: c.draft,
          songs: c.songs.map(row => ({ samples: indices.map(i => row.samples[i]) })) }));
        order = rankArenaCandidates([...rows, ...screened.evaluated], songs);
        finalists = comboFinalists(order, proposals, reserve);
      }
    }
    if (multi) {
      refinement.reconsidered += reserve.length;
      finalists.push(...reserve.splice(0));
    } else {
      // Delay joint changes until single adjustments settle. Retain only
      // slots, not the provisional scores or the full screening matrix.
      expanded.set(leader.id, [...arenaComboCombinations(leader.draft.slots, order)]);
    }
    order = null; // Release provisional samples before the full-order pass.
    if (!finalists.length) continue;
    const complete = await evaluate(finalists, 'combo-refine', 'full', refinement.rounds);
    refinement.rescored += finalists.length;
    omitted.push(...complete.omitted);
    ranked = extendArenaRanking(ranked, complete.evaluated, songs);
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
  const input = arenaInput(rules, profile, context, songs, cardScope);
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
  const candidates = fixedTeam ? [fixedCandidate] : await generateSeeds(rules, input, songs, { onProgress, yieldControl, skillPreferences: settings });
  if (!candidates.length) throw Error('当前卡库无法组成符合技能数量限制的队伍，请调整限制或切换卡库范围。');
  const evaluate = (teams, phase, scorePrecision, round) => evaluateCandidates({ rules, context, mission, songs, performance, candidates: teams, scorePrecision },
    { onProgress: round ? p => onProgress?.({ ...p, phase, round }) : onProgress, yieldControl });
  const { evaluated, omitted } = await evaluate(candidates, 'evaluate', 'full');
  if (!evaluated.length) throw Error('候选队伍的技能暂不能完整计算，未生成推荐。');
  const summaries = songs.map(({ chart, ...song }) => ({ ...song, chartHash: stableSnapshotHash(chart) }));
  let ranked = rankArenaCandidates(evaluated, summaries), refinement;
  if (mission === 1 && !fixedTeam) {
    ({ ranked, refinement } = await refineCombo({ rules, input, songs, performance, ranked,
      seen: new Set(candidates.map(c => c.id)), omitted, evaluate, yieldControl }));
  }
  const version = mission === 1 ? 7 : 4;
  return { version, sourceReleaseId: rules.sourceReleaseId, stage: context, songs: summaries, performance,
    cardScope, fixedTeam, skillPreferences: settings, preferredCandidateId: arenaPreferredCandidate(ranked, settings.preference),
    poolMode: 'one_difficulty_per_song', weightMeaning: 'evaluation_importance',
    inputHash: stableSnapshotHash({ rules: stableSnapshotHash(sourceRules), profile, cardScope, ...(fixedCandidate ? { fixedSlots: fixedCandidate.draft.slots } : {}), skillPreferences: settings, stage: context, songs: summaries, performance, searchVersion: version }),
    method: 'pairwise_rank_envelope', generated: ranked.length + omitted.length, omitted, candidates: ranked, ...(refinement ? { refinement } : {}),
    orderCount: 120, opponentModel: 'independent_rank_envelope', optimality: 'candidate_set_only' };
}
