import { prepareGekisouOrders, prepareComboOrders, prepareLuckScoreGroups } from './gekisou-order-replay.mjs';
import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';
import { liveSkillCommands, replayScoreTimeline, compareScoreFactors } from './formal-score-replay.mjs';
import { summarizeScoreDistribution, SCORE_DISTRIBUTION_VERSION } from './score-distribution.mjs';
import { SCORE_MODEL_VERSION } from './model-version.mjs';
import { skillOrdersFor } from './skill-order-sampling.mjs';
import { createFormationCalculator, requireInteger } from './formation-power.mjs';
import { prepareFormalChart } from './formal-song-score.mjs';
import { requiresOrdinarySkillReplay, createFormalSkillResolver } from './formal-skills.mjs';
import { calculateFormalNoteCore } from './formal-note-core.mjs';
import { gekisouTimingCombo, gekisouScoreSection } from './gekisou-timing.mjs';
import { normalizeGekisouOpponents, rankGekisouSection } from './gekisou-ranking.mjs';
import { gekisouRankingBonus, createGekisouComboFactor } from './gekisou-rules.mjs';
import { replayGekisouFrames, prepareGekisouReplay, prepareGekisouEventFrames, prepareGekisouFixedInput } from './gekisou-frame-replay.mjs';
import { gekisouSettlementActions } from './gekisou-score-settlement.mjs';
import { createEventPipeline } from './event-rules.mjs';
import { validateAgainstTimeline } from './formal-performance-replay.mjs';
import { createComboReplay, createOrdinarySkillLifecycle } from './formal-performance-state.mjs';
import { createPerformanceScenario, createTimingJudgementResolver } from './performance-scenarios.mjs';
import { stableSnapshotHash } from '../scoring-engine.mjs';
import { compileGekisouEffects } from './gekisou-skill-runtime.mjs';
export { compileGekisouEffects } from './gekisou-skill-runtime.mjs';

// Damage-free LUCK inputs keep their combo even when a timed support
// upgrades a judgement. Replay those conversions before the skill phase,
// copying only changed arrivals so later orders see the original grades.
function replayLuckSkills(skills, order, times, { clock, maximumLife }, input) {
  const ordinary = createOrdinarySkillLifecycle({ skills, skillTimes: times, skillOrder: order,
    clock, life: { at: () => maximumLife }, skillEndFrame });
  const frames = new Set(), targets = new Set();
  for (const [i, start] of times.entries()) {
    const skill = skills[order[i]];
    frames.add(clock.indexAt(start));
    for (const effect of [...skill.liveEffects, ...skill.supportEffects]) {
      frames.add(skillEndFrame(clock, start, effect.durationRawMs).frame);
    }
    for (const effect of skill.supportEffects) for (const target of effect.targets) targets.add(target);
  }
  if (targets.size) for (const note of input.events) if (targets.has(note.judgement)) frames.add(note.inputFrame);
  const changed = new Map();
  for (const frame of [...frames].sort((a, b) => a - b)) {
    const notes = input.frames.get(frame);
    if (notes && ordinary.converters.length) for (const [i, note] of notes.entries()) {
      const result = ordinary.convert(note.judgement);
      if (!result.convertedBy) continue;
      if (!changed.has(frame)) changed.set(frame, notes.slice());
      changed.get(frame)[i] = { ...note, ...result };
    }
    ordinary.advance(frame);
  }
  if (!changed.size) return { commands: ordinary.commands, input };
  const scoreNotes = { ...input.scoreNotes, frames: input.scoreNotes.frames.map(pair =>
    changed.has(pair[0]) ? [pair[0], changed.get(pair[0])] : pair) };
  return { commands: ordinary.commands, input: { ...input, scoreNotes, frames: new Map(scoreNotes.frames) } };
}

// Once effective judgements and LIFE at each activation are fixed, ordinary
// score commands depend only on the slot and its activation position. Run
// the existing lifecycle for five rotations to cover every such pair.
function scoreCommandsByPosition(skills, times, replay, life, frameNotes) {
  const { clock, events } = replay;
  const scores = skills.map(({ liveEffects }) => ({ liveEffects, supportEffects: [] }));
  const frames = new Set(times.map(t => clock.indexAt(t)));
  for (const skill of scores) for (const effect of skill.liveEffects) {
    if (effect.durationRawMs > 0) for (const t of times) frames.add(skillEndFrame(clock, t, effect.durationRawMs).frame);
    if (effect.cumulative || effect.release) for (const f of frameNotes.keys()) frames.add(f);
  }
  const sequence = [...frames].sort((a, b) => a - b).map(frame => [frame, frameNotes.get(frame)?.map(i => events[i]) ?? []]);
  const table = times.map(() => scores.map(() => []));
  for (let shift = 0; shift < scores.length; shift++) {
    const order = scores.map((_, i) => (i + shift) % scores.length);
    const ordinary = createOrdinarySkillLifecycle({ skills: scores, skillTimes: times, skillOrder: order,
      clock, life: { at: t => life.get(t) }, skillEndFrame });
    for (const [frame, notes] of sequence) ordinary.advance(frame, notes);
    for (const command of ordinary.commands) {
      const slot = Math.floor(command.ownerId / 100);
      table[order.indexOf(slot)][slot].push(command);
    }
  }
  return table;
}

const f32 = Math.fround;
const scoreFields = { 3: 'good', 4: 'great', 5: 'perfect', 6: 'just' };
const noteRate = (factor, judgement) => f32(factor.general + (factor[scoreFields[judgement]] ?? 0));
const defaultSeed = 20260927;

export function gekisouOrderSeed(index, seed = defaultSeed) {
  return (seed + Math.imul(index + 1, 2654435761)) >>> 0;
}

export function normalizeGekisouScenario(input = {}) {
  const ranks = input.ranks ?? [1, 1, 1];
  if (!Array.isArray(ranks) || ranks.length !== 3) throw new Error('请指定三个激奏段的名次');
  ranks.forEach(r => requireInteger(r, 'section rank', 1, 5));
  const timingOffsetMs = input.timingOffsetMs ?? 0;
  requireInteger(timingOffsetMs, 'AP timing offset ms', -50, 50);
  const batches = requireInteger(input.batches ?? 1, 'simulation batches', 1, 32);
  const seed = requireInteger(input.seed ?? defaultSeed, 'simulation seed', 0, 0xffffffff);
  const frameRate = input.frameRate ?? 60;
  const clock = createFrameClock({ frameRate, frames: input.frames });
  const confirmationDelayFrames = input.confirmationDelayFrames ?? [0, 0, 0];
  if (!Array.isArray(confirmationDelayFrames) || confirmationDelayFrames.length !== 3) throw new Error('请指定三个段落的确认延迟');
  confirmationDelayFrames.forEach(value => requireInteger(value, 'confirmation delay frames', 0, 3600));
  const opponents = normalizeGekisouOpponents(input.opponents);
  return { ranks: [...ranks], timingOffsetMs, batches, seed, frameRate, opponents, confirmationDelayFrames: [...confirmationDelayFrames], ...(clock.frames ? { frames: clock.frames } : {}),
    replayVersion: 7, settlementModel: confirmationDelayFrames.some(Boolean) ? 'multiplayer_explicit_confirmation_delay' : 'multiplayer_first_eligible_frame',
    judgement: 'all_perfect_or_just', life: 'full', assist: false,
    timingModel: clock.frames ? 'explicit_clock_native_phase_order' : 'ideal_clock_native_phase_order', rankingModel: opponents.length ? 'opponent_section_results' : 'fixed_section_ranks' };
}

// A pool uses one rules snapshot. Only the most recent formation's skills
// are retained across songs. Song attributes and tags still affect power.
export function createGekisouTeamResolver(rules, eventAdapters = []) {
  const powerCalculator = createFormationCalculator(rules, { eventAdapters });
  const perfectSkills = createFormalSkillResolver(rules), justSkills = createFormalSkillResolver(rules, { judgement: 6 });
  const dynamicSkills = createFormalSkillResolver(rules, { dynamic: true });
  let lastKey, lastSkills;
  return (draft, missions, { dynamic, mutedCardId, reuse }) => {
    const formation = powerCalculator.calculate(draft);
    const growth = draft.modifiers?.growth;
    const key = reuse && JSON.stringify([missions, draft.slots.map(({ memberCardId, supportCardId }) =>
      [memberCardId, supportCardId, growth?.[memberCardId], growth?.[supportCardId]])]);
    if (key && key === lastKey) return { formation, ...lastSkills };
    const perfect = perfectSkills(draft, mutedCardId), just = justSkills(draft, mutedCardId);
    const compiled = compileGekisouEffects(rules, draft, dynamic, missions, powerCalculator);
    const effects = mutedCardId ? compiled.filter(effect => effect.sourceCardId !== mutedCardId) : compiled;
    const ordinarySkills = dynamic || requiresOrdinarySkillReplay(perfect) ? dynamicSkills(draft, mutedCardId) : null;
    const skills = { perfect, just, effects, ordinarySkills };
    if (key) { lastKey = key; lastSkills = skills; }
    return { formation, ...skills };
  };
}

/** Conditional AP score calculator. Replays skill/Gekisou phases on an explicit
 * ideal clock, then resolves timestamped score commands. Device input order,
 * random stream and opponent outcomes remain separate scenario assumptions. */
export function createGekisouSongCalculator(rules, chart, { scenario: inputScenario, eventAdapters = [], referenceProfile = null, scorePrecision = 'full', performance = null, performanceScenario = null, performanceOrder = 'fixed', resolveTeam = createGekisouTeamResolver(rules, eventAdapters) } = {}) {
  let orders = skillOrdersFor(scorePrecision);
  // A neutral chart benchmark: identical live skills, no card-specific power
  // or Gekisou effects. Normal team calculations do not enter this branch.
  if (referenceProfile) {
    referenceProfile = { ...referenceProfile };
    requireInteger(referenceProfile.power, 'reference power', 1, 10000000);
    requireInteger(referenceProfile.skillPercent, 'reference skill percent', 0, 1000);
    requireInteger(referenceProfile.skillSeconds, 'reference skill seconds', 0, 60);
    if (eventAdapters.length) throw new Error('Reference profile cannot use event adapters');
  }
  const scenario = normalizeGekisouScenario(inputScenario);
  const timeline = prepareFormalChart(rules, performance || performanceScenario ? { ...chart, sourceReleaseId: chart.sourceReleaseId ?? rules.sourceReleaseId } : chart);
  if (performance && performanceScenario) throw new Error('请选择明确操作或发挥情景其中一种');
  performance ??= performanceScenario ? createPerformanceScenario(rules, chart, performanceScenario) : null;
  if (referenceProfile && performance) throw new Error('参考综合力基准不接受玩家操作');
  const performanceInput = performance ? validateAgainstTimeline(timeline, performance, scenario.frameRate) : null;
  if (performanceInput) {
    scenario.frameRate = performanceInput.frameRate;
    if (inputScenario?.frames && !performanceInput.clock.frames) throw new Error('逐帧时钟须放入玩家操作文件，不能与另一套输入帧混用');
    if (performanceInput.clock.frames) scenario.frames = performanceInput.clock.frames;
    else delete scenario.frames;
    scenario.judgement = performance.version; scenario.life = 'replayed'; scenario.playerInput = 'explicit_operations';
    if (!['fixed', 'sampled'].includes(performanceOrder)) throw new Error('未知技能顺序情景');
    if (performanceOrder === 'fixed' && !performanceScenario) orders = [performanceInput.skillOrder];
  }
  const music = rules.tables.LiveMusic.find(r => `music-${r._id}` === timeline.trackId);
  const missions = [1, 2, 3].map(i => music[`_gekisouMission${i}`]);
  const comboOnly = missions.every(m => m === 1);
  const canSkipIdleFrames = !scenario.frames && (comboOnly || missions.every(m => m === 2));
  const taskComboFactor = missions.includes(1) && createGekisouComboFactor(rules);
  const rawRanges = timeline.gekisouRanges;
  if (!rawRanges || rawRanges.length !== 3 || missions.some(m => ![1, 2, 3].includes(m))) throw new Error('谱面缺少三个有效激奏段');
  const ranges = rawRanges.map((r, i) => ({ index: i + 1, missionType: missions[i], ...r }));
  if (ranges.some((r, i) => !Number.isSafeInteger(r.startMs) || !Number.isSafeInteger(r.endMs) || r.startMs < 0 || r.endMs <= r.startMs || (i && r.startMs < ranges[i - 1].endMs))) throw new Error('Invalid Gekisou ranges');
  let eventFrames = null, fixedInput = null, groupLuck;
  // Only damage-free, invariant grades can be shared. LUCK also accepts
  // GREAT/GOOD here, retaining the input frame and lottery row of each note.
  const resolveJudgement = performanceInput && createTimingJudgementResolver(rules);
  const grades = performanceInput && canSkipIdleFrames && performanceInput.judgements.map(note => resolveJudgement(note));
  const gradeSet = new Set(grades || []);
  const allPerfect = gradeSet.size === 1 && gradeSet.has(5);
  const damageFree = grade => grade >= 3 && grade <= 5 &&
    rules.tables.LiveJudgementParameter.find(row => row._noteSimulateJudgement === grade)?._damage === 0;
  const stableGrades = grades && (allPerfect || !comboOnly) && [...gradeSet].every(damageFree);
  const setting = key => Number(rules.tables.LiveSettings.find(r => r._key === key)?._value);
  const judgementPercent = new Map(rules.tables.LiveJudgementParameter.map(r => [r._noteSimulateJudgement, r._scorePercent]));
  const warnings = [...timeline.warnings,
    '激奏按判定、技能、激奏更新的顺序逐帧重放；输入帧与同刻判定顺序为显式理想条件，分数与推荐是条件模拟。',
    `LUCK 积压抽奖按${scenario.frames ? '输入的逐帧时钟' : ` ${scenario.frameRate} FPS 的空帧`}处理；这是显式模拟条件，不代表客户端实际帧时序。`,
    ...(scenario.opponents.length ? ['名次按输入的对手段落数据，比较任务累计、段落得分、Perfect 数；对手数据是假设，不代表未知实战对手。'] : [
      '名次是输入情景，不由 AP 或综合力推断；实际对手可能改变名次。',
      '固定名次时，增加 JUST／COMBO 排名计数的抢榜收益不会自动转成额外奖励；可填写对手段落数据或修改名次比较。']),
    '判定偏差移动输入帧；音符计分与区段归属沿用谱面时刻，技能倍率按各自的生效时间戳回放。',
    scenario.confirmationDelayFrames.some(Boolean)
      ? `段落奖励使用上传前取得的区间分数，结果确认额外等待 ${scenario.confirmationDelayFrames.join(' / ')} 帧；延迟是输入条件，不是网络预测。`
      : '段落奖励使用上传前取得的区间分数；假设指定名次或对手结果在首个可确认帧到齐。',
    performanceInput ? (performance.version.includes('timing') ? '按相同原始偏差比较各队；判定窗口与转换技能分别生效。' : '按明确判定回放；没有原始偏差，无法据此衡量扩窗收益。') : scenario.timingOffsetMs === 0 ? 'AP＋零毫秒偏差：可判 JUST 的音符按 JUST；这比一般 AP 更理想。' : `AP＋固定 ${scenario.timingOffsetMs} 毫秒偏差；JUST 扩大和转换技能参与判定。`,
    'LUCK 按正式概率抽样，固定种子可复算；样本最低/最高分不是理论极值。至少两批才能估计抽样标准误。'];

  const preparedReplay = prepareGekisouReplay(rules, timeline, ranges, scenario, performanceInput);

  function calculate(draft, { includeTrace = false, includeRankingSamples = false, rankingOnly = false, samplePlan = null, singleReplay = null } = {}) {
    if (draft.selectedSongId !== timeline.trackId || draft.selectedDifficulty !== timeline.difficulty) throw new Error('歌曲或难度与谱面不一致');
    if (referenceProfile && draft.modifiers?.event?.id != null) throw new Error('Reference profile cannot use an event');
    const referenceSkills = referenceProfile && Array.from({ length: 5 }, () => ({ liveEffects: [{ type: 2000,
      active: referenceProfile.skillSeconds > 0, rate: referenceProfile.skillPercent / 100, durationMs: referenceProfile.skillSeconds * 1000 }] }));
    const { formation, perfect, just, effects, ordinarySkills } = referenceProfile
      ? { formation: { total: { total: referenceProfile.power } }, perfect: referenceSkills, just: referenceSkills, effects: [], ordinarySkills: null }
      : resolveTeam(draft, missions, { dynamic: Boolean(performanceInput), mutedCardId: singleReplay?.mutedCardId,
        reuse: rankingOnly && Boolean(performanceInput) });
    const randomSampling = missions.includes(2) || effects.some(e => e.active && e.random);
    // Ordinary skill order changes score commands, not the Gekisou frame
    // machine. Reuse deterministic history across all 120 order sweeps.
    const deterministicReplay = randomSampling || ordinarySkills ? null : replayGekisouFrames(rules, timeline, ranges, effects, scenario, scenario.seed, { prepared: preparedReplay });
    const pipeline = createEventPipeline(rules, draft.modifiers?.event, eventAdapters);
    const common = { totalPower: formation.total.total, scoreAdjustmentFactor: setting('note_score_adjustment_factor'),
      musicScoreLevelFactor: timeline.difficultyFactor, convertedNoteCount: timeline.convertedNoteCount,
      eventBonusFactor: 1, lifeOnusFactor: setting('note_score_life_onus_factor'), assistModeNoteScoreFactor: 1, currentLife: 1000 };
    const orderCache = new Map(), referenceCache = new Map();
    const ownerSensitive = effects.some(e => e.active && e.operator.score);
    // With no damage, recovery stays between full life and the overheal cap.
    // Only thresholds outside that interval are invariant.
    const maximumLife = setting('life_base');
    const upperLife = ordinarySkills?.some(skill => skill.supportEffects.some(e => e.type === 3001)) ? maximumLife * 2 : maximumLife;
    const fixedLifeThreshold = threshold => threshold <= maximumLife || threshold > upperLife;
    const stableLife = rankingOnly && performanceInput && pipeline.context.id == null &&
      effects.every(e => !e.active || Object.values(e.conditions).every(sets => sets.every(set => set.conditions.every(c =>
        c._conditionType !== 2001 || fixedLifeThreshold(c._conditionValues[0]))))) &&
      ordinarySkills.every(skill => skill.supportEffects.every(e => e.type !== 3001 ||
        e.value >= 0 && e.value <= 0x7fffffff - upperLife) &&
        skill.liveEffects.every(e => e.condition.kind !== 'life_at_least' || fixedLifeThreshold(e.condition.threshold)));
    const changesGrade = e => e.type === 12006 && e.targets.some(target => gradeSet.has(target) && target !== e.value);
    const fixed = stableLife && stableGrades &&
      effects.every(e => !e.active || e.eventDriven && (!e.operator.convert || !e.targets.includes(5) || e.definition._effectValue === 5)) &&
      ordinarySkills.every(skill => skill.supportEffects.every(e => e.type === 15000 || e.type === 3003 ||
        e.type === 12006 && (!changesGrade(e) || !allPerfect && !e.startup && damageFree(e.value) &&
          (e.condition.kind !== 'life_at_least' || fixedLifeThreshold(e.condition.threshold))) ||
        e.type === 3001) &&
        skill.liveEffects.every(e => !e.cumulative && (!e.release || allPerfect && !e.release.includes(5)) && e.durationRawMs > 0));
    const luckSkills = fixed && !allPerfect && ordinarySkills.map(({ liveEffects, supportEffects }) =>
      ({ liveEffects, supportEffects: supportEffects.filter(changesGrade) }));
    if (fixed && !fixedInput) {
      fixedInput = prepareGekisouFixedInput(preparedReplay, grades, rules.tables.LiveComboScoreBonus);
      if (!comboOnly && !fixedInput.events.some(note => note.comboChanges))
        groupLuck = prepareLuckScoreGroups(fixedInput, preparedReplay, scenario.confirmationDelayFrames);
    }
    if (rankingOnly && canSkipIdleFrames && (!fixed || comboOnly)) eventFrames ??= prepareGekisouEventFrames(rules, timeline, ranges, scenario, performanceInput);
    // Healing and timed conversions can alter the history. Keep the exact
    // activation positions of those slots in the key. With three such slots
    // there are already 60 histories for 120 orders, so replay directly.
    const grouped = rankingOnly && comboOnly && performanceInput && !fixed && !randomSampling &&
      !scenario.frames && !eventAdapters.length && pipeline.context.id == null &&
      effects.every(e => !e.active || e.eventDriven);
    const variable = grouped ? ordinarySkills.map(skill => skill.supportEffects.some(e =>
      (e.type === 3001 || e.type === 12006 && !e.startup) && e.condition.active !== false)) : [];
    const histories = grouped && variable.filter(Boolean).length <= 2 ? new Map() : null;
    const shareOrders = !comboOnly && stableLife && !scenario.frames && !randomSampling && !samplePlan && orders.length > 1;
    let shared, perfectReplay;
    function run(order, seed, trace = false) {
      const key = histories && order.map(slot => variable[slot] ? slot : '-').join('');
      const cached = histories?.get(key);
      const skillLife = histories && !cached ? new Map(timeline.skillTimes.map(t =>
        [preparedReplay.clock.at(preparedReplay.clock.indexAt(t)).timeMs, null])) : null;
      const luck = luckSkills ? replayLuckSkills(luckSkills, order, timeline.skillTimes, preparedReplay, fixedInput) : null;
      const inputs = fixed ? luck?.input ?? fixedInput : null;
      const replay = cached?.replay ?? ((!trace && (shared?.replay || deterministicReplay || perfectReplay)) || replayGekisouFrames(rules,
        timeline, ranges, effects, scenario, seed, { trace,
          performanceInput: fixed ? null : performanceInput, ordinarySkills: fixed ? null : ordinarySkills,
          skillOrder: order, prepared: preparedReplay, eventDriven: rankingOnly, eventFrames, fixedInput: inputs, skillLife }));
      if (skillLife?.size) histories.set(key, { replay, skillLife });
      if (comboOnly && fixed && !randomSampling && !perfectReplay) {
        perfectReplay = replay;
        if (orders.length > 1 && !eventAdapters.length) {
          const commands = timeline.skillTimes.map(time => perfect.map((_, slot) =>
            liveSkillCommands([slot], perfect, [time], scenario.frameRate, just, replay.clock)));
          shared = prepareComboOrders(replay, commands, rules.tables.LiveComboScoreBonus);
        }
      }
      if (shareOrders && shared === undefined) {
        shared = prepareGekisouOrders(replay, ordinarySkills, timeline, preparedReplay, rules.tables.LiveComboScoreBonus);
      }
      if (cached && !cached.orders) {
        const table = scoreCommandsByPosition(ordinarySkills, timeline.skillTimes, replay, cached.skillLife, preparedReplay.frameNotes);
        cached.orders = prepareComboOrders(replay, table, rules.tables.LiveComboScoreBonus);
      }
      const plan = cached?.orders ?? shared;
      const states = comboOnly && plan ? replay.states.map(({ index, missionType, startMs, endMs, releaseFrame, rank,
        comboHistory, maxCombo, perfectCount, just, luck }) =>
        ({ index, missionType, startMs, endMs, releaseFrame, rank, comboHistory, maxCombo, perfectCount, just, luck }))
        : replay.states.map(s => ({ ...s, noteScore: 0, finalNoteScore: 0 }));
      // Settlement rewinds to the start bucket, then scores through the end
      // with the completed history. In the start bucket itself the previous
      // bucket contains no section notes. Earlier provisional counts therefore
      // cannot affect either the settled or the final score.
      const settledCombo = comboOnly && plan;
      const comboViews = states.map(s => settledCombo
        ? { history: s.comboHistory, length: s.comboHistory.length } : { history: [], length: 0 });
      const ordinaryCommands = plan?.commandsFor(order) ?? replay.ordinaryCommands ??
        luck?.commands ?? liveSkillCommands(order, perfect, timeline.skillTimes, scenario.frameRate, just, replay.clock);
      const commandKey = performanceInput ? null : JSON.stringify(ordinaryCommands.slice().sort(compareScoreFactors).map(({ ownerId, ...c }) => c));
      const cacheKey = !performanceInput && !randomSampling && !trace && !eventAdapters.length && pipeline.context.id == null
        ? (ownerSensitive ? JSON.stringify(ordinaryCommands) : commandKey) : null;
      if (cacheKey !== null && orderCache.has(cacheKey)) return orderCache.get(cacheKey);
      const commands = ordinaryCommands.slice();
      if (plan?.taskCommands) commands.push(...plan.taskCommands);
      else {
        for (const factor of replay.commands) {
          const { timeMs, arrivalFrame, phase, ownerId, type, value } = factor;
          if (rankingOnly) {
            commands.push(type === 'luck' ? { timeMs, arrivalFrame, phase, ownerId, luck: value }
              : { timeMs, arrivalFrame, phase, ownerId, general: value });
          } else {
            const { perfect, just, ...command } = factor;
            commands.push({ ...command, ...(type === 'luck' ? { luck: value } : { general: value }) });
          }
        }
        if (plan) plan.taskCommands = commands.slice(ordinaryCommands.length);
      }
      const frameActions = settledCombo ? [] : replay.comboUpdates.map(update => ({ frame: update.frame,
        run() { comboViews[update.sectionIndex - 1] = update; } }));
      frameActions.push(...gekisouSettlementActions(states, s => {
        if (scenario.opponents.length) s.rank = rankGekisouSection({combo:s.maxCombo,luckPoints:s.luck.state.bonusPoints,just:s.just,noteScore:s.noteScore,perfectCount:s.perfectCount}, scenario.opponents.map(o=>o.sections[s.index-1]), s.missionType);
        const bonus = gekisouRankingBonus(rules, { missions, sectionIndex: s.index, rank: s.rank, sectionScore: s.noteScore });
        s.rankingPercent = bonus.percent;
        return bonus.additionalScore;
      }, { confirmationDelayFrames: scenario.confirmationDelayFrames }));
      const ordinaryCombo = performanceInput && !fixed && !plan?.scoreNotes?.fixedCombo ? createComboReplay(rules.tables.LiveComboScoreBonus) : null;
      let inputFrame;
      function scoreSingleNote(event, factor) {
        const s = states[event.sectionIndex - 1], judgement = event.judgement;
        const view = comboViews[event.sectionIndex - 1];
        const combo = s?.missionType === 1 ? gekisouTimingCombo(view.history, event.timeMs, view.length) : 0;
        const ordinaryComboFactor = ordinaryCombo?.at(event.timeMs).comboFactor ??
          event.comboChanges?.findLast(change => change.frame <= inputFrame)?.factor ?? event.comboFactor;
        const comboFactor = s?.missionType === 1 ? f32(ordinaryComboFactor * taskComboFactor(combo)) : ordinaryComboFactor;
        const scoreUpFactor = noteRate(factor, judgement);
        const luckPercent = 100 + factor.luck;
        const params = { totalPower: common.totalPower, scoreAdjustmentFactor: common.scoreAdjustmentFactor,
          musicScoreLevelFactor: common.musicScoreLevelFactor, convertedNoteCount: common.convertedNoteCount,
          eventBonusFactor: common.eventBonusFactor, lifeOnusFactor: common.lifeOnusFactor,
          assistModeNoteScoreFactor: common.assistModeNoteScoreFactor, currentLife: event.lifeAtInput ?? common.currentLife,
          noteFactorPercent: event.weight, judgementFactorPercent: judgementPercent.get(judgement),
          comboBonusFactor: comboFactor, scoreUpFactor, luckScoreFactorPercent: Math.min(200, luckPercent) };
        const score = calculateFormalNoteCore(pipeline.context.id == null ? params :
          pipeline.apply('note_score', params, { draft, note: event, sectionIndex: s?.index })).score;
        return { score, scoreUpFactor, comboFactor, luckPercent, combo };
      }
      const scoreReplay = replayScoreTimeline({ events: replay.events, commands, frameActions, frameRate: scenario.frameRate, clock: replay.clock, retainNotes: trace,
        preparedNotes: inputs && inputs === fixedInput && groupLuck ? groupLuck(commands) : plan?.scoreNotes ?? inputs?.scoreNotes,
        beforeInputs: (notes, frame) => { inputFrame = frame; if (ordinaryCombo) for (const note of notes) ordinaryCombo.add(note.timeMs, note.judgement); },
        scoreNote(event, factor) {
          if (event.luckNotes) {
            let score = 0;
            for (const type of event.luckNotes) {
              const rate = noteRate(factor, type.note.judgement);
              if (type.rate !== rate || type.luck !== factor.luck) {
                type.rate = rate; type.luck = factor.luck;
                type.score = scoreSingleNote(type.note, factor).score;
              }
              score += type.score;
            }
            return { score };
          }
          if (!event.groupNotes) return scoreSingleNote(event, factor);
          const rate = noteRate(factor, event.judgement);
          if (!event.scores.has(rate)) event.scores.set(rate, { score: event.groupNotes.reduce((sum, n) => sum + scoreSingleNote(n, factor).score, 0) });
          return event.scores.get(rate);
        } });
      if (settledCombo) {
        const noteScore = scoreReplay.score - states.reduce((sum, s) => sum + s.rankingBonus, 0);
        return { noteScore, sections: states.map(s => ({ index: s.index, missionType: s.missionType, noteScore: s.noteScore,
          just: s.just, combo: s.maxCombo, luckPoints: s.luck.state.bonusPoints, perfectCount: s.perfectCount })) };
      }
      let referenceSections = !performanceInput && referenceCache.get(commandKey);
      if (!rankingOnly && singleReplay?.includeReference !== false && !referenceSections) {
        const referenceStates = states.map(s => ({ ...s }));
        const referenceCombo = performanceInput ? createComboReplay(rules.tables.LiveComboScoreBonus) : null;
        replayScoreTimeline({ events: replay.events, commands: ordinaryCommands, frameRate: scenario.frameRate, clock: replay.clock,
          retainNotes: false,
          frameActions: gekisouSettlementActions(referenceStates),
          beforeInputs: notes => { for (const note of notes) referenceCombo?.add(note.timeMs, note.judgement); },
          scoreNote: (event, factor) => calculateFormalNoteCore({ ...common, noteFactorPercent: event.weight,
            judgementFactorPercent: performanceInput ? judgementPercent.get(event.judgement) : 100, currentLife: event.lifeAtInput ?? 1000, comboBonusFactor: referenceCombo?.at(event.timeMs).comboFactor ?? event.comboFactor,
            scoreUpFactor: f32(factor.general + (performanceInput ? (factor[{3:'good',4:'great',5:'perfect',6:'just'}[event.judgement]] ?? 0) : factor.perfect)), luckScoreFactorPercent: 100 }) });
        referenceSections = referenceStates.map(s => s.noteScore);
        if (!performanceInput) referenceCache.set(commandKey, referenceSections);
      }
      let total = scoreReplay.score, outsideScore = 0;
      const notes = trace ? [] : undefined;
      // Per-note copies and section reconciliation are needed only for playback.
      for (const event of scoreReplay.notes.sort((a, b) => a.scoreIndex - b.scoreIndex)) {
        const s = states[event.sectionIndex - 1], scoreSection = states[gekisouScoreSection(ranges, event.timeMs)];
        if (scoreSection) {
          scoreSection.finalNoteScore += event.result.score;
        } else outsideScore += event.result.score;
        if (trace) {
          const { result, sequence, ...note } = event;
          notes.push({ ...note, sectionIndex: s?.index ?? null, scoreSectionIndex: scoreSection?.index ?? null, ...result });
        }
      }
      const sections = states.map(s => {
        return { index: s.index, missionType: s.missionType, rank: s.rank, noteScore: s.noteScore,
          ordinaryReferenceScore: referenceSections?.[s.index - 1], rankingBonus: s.rankingBonus, totalScore: s.noteScore + s.rankingBonus,
          rankingPercent: s.rankingPercent, combo: s.maxCombo, currentCombo: s.combo, maxCombo: s.maxCombo, just: s.just, rawJust: s.rawJust, perfectCount: s.perfectCount,
          ...(trace ? { scoreQuery: s.scoreQuery, confirmationFrame: s.confirmationFrame, finalNoteScore: s.finalNoteScore, replayAdjustment: s.finalNoteScore - s.noteScore } : {}),
          luckPoints: s.luck.state.bonusPoints, luckCounts: [...s.luck.state.counts] };
      });
      const rankingBonus = sections.reduce((sum, s) => sum + s.rankingBonus, 0);
      const noteScore = total - rankingBonus;
      const score = pipeline.apply('fixed_score', total, { draft, order, sections });
      if (!Number.isSafeInteger(score) || score < 0) throw new Error('Invalid Gekisou score');
      const result = { score, performance: replay.performance, noteScore, rankingBonus, outsideScore, sections, eventFixedScore: score - total, ...(trace ? { notes, luckEvents: replay.luckEvents, skillTransitions: replay.transitions, stateTrace: replay.stateTrace, ordinarySkillTrace: replay.ordinarySkillTrace, skillTrace: replay.ordinarySkillTrace, factorCommands: commands, commands: ordinaryCommands } : {}) };
      if (cacheKey !== null) orderCache.set(cacheKey, result);
      return result;
    }
    function playback(variants) {
      return { skills: ordinarySkills ?? perfect, justSkills: just, skillTimes: timeline.skillTimes, frameRate: scenario.frameRate,
        randomSampling, ranges: ranges.map(({index,missionType,startMs,endMs})=>({index,missionType,startMs,endMs})),
        luckPointsByResult: [...rules.native.luckPointsByResult],
        effects: effects.map(e => ({ source: e.key, sourceCardId: e.sourceCardId, slotIndex: e.slotIndex,
          kind: e.kind, missionType: e.missionType, type: e.definition._skillEffectType, active: e.active,
          probability: e.probability, effectValue: e.definition._effectValue,
          conditions: e.conditions })),
        variants };
    }
    if (singleReplay) {
      const { skillOrder: order } = performanceInput;
      const seed = requireInteger(singleReplay.seed, 'replay seed', 0, 0xffffffff);
      const result = run(order, seed, includeTrace);
      return { score: result.score, noteScore: result.noteScore, rankingBonus: result.rankingBonus,
        performance: result.performance, sections: result.sections,
        power: formation.total.total, scenario,
        ...(includeTrace ? { slots: formation.slots,
          skillPlayback: playback([{ kind: 'explicit', order, seed, ...result }]) } : {}) };
    }
    const batches = randomSampling ? scenario.batches : 1;
    const samples = [], sectionSums = ranges.map(() => ({ noteScore: 0, rankingBonus: 0, totalScore: 0, ordinaryReferenceScore: 0, combo: 0, currentCombo: 0, maxCombo: 0, just: 0, rawJust: 0, luckPoints: 0, perfectCount: 0, rank: 0 }));
    const rankCounts = ranges.map(()=>[0,0,0,0,0]);
    const rankingSamples = [];
    let sum = 0, bonusSum = 0, noteSum = 0, fixedSum = 0, minimum = Infinity, maximum = -Infinity, best, worst;
    // Incremental ranking alone accepts a joint order/lottery sample plan.
    // Full scoring retains its exhaustive orders and existing variance model.
    function* runs() {
      if (rankingOnly && samplePlan) { yield* samplePlan; return; }
      for (let batch = 0; batch < batches; batch++) for (const [index, order] of orders.entries()) {
        yield { order, seed: gekisouOrderSeed(batch * orders.length + index, scenario.seed) };
      }
    }
    for (const { order, seed } of runs()) {
      const result = run(order, seed);
      if (includeRankingSamples || rankingOnly) rankingSamples.push({ noteScore: result.noteScore,
        sections: result.sections.map(({ index, missionType, noteScore, just, combo, luckPoints, perfectCount }) =>
          ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount })) });
      if (rankingOnly) continue;
      sum += result.score; bonusSum += result.rankingBonus; noteSum += result.noteScore; fixedSum += result.eventFixedScore; samples.push(result.score);
      result.sections.forEach((section, i) => { rankCounts[i][section.rank-1]++; for (const key of Object.keys(sectionSums[i])) sectionSums[i][key] += section[key]; });
      if (result.score < minimum) { minimum = result.score; worst = { order, seed }; }
      if (result.score > maximum) { maximum = result.score; best = { order, seed }; }
    }
    if (rankingOnly) return { power: formation.total.total, randomSampling, rankingSamples };
    const expectedScore = sum / samples.length;
    // Each skill order is a separate stratum, exhaustively enumerated. Only
    // variation ACROSS batches of the SAME order estimates LUCK variance.
    // A single observation per stratum cannot estimate its variance.
    let standardError = randomSampling ? null : 0;
    if (randomSampling && batches > 1) {
      let varianceSum = 0;
      for (let i = 0; i < orders.length; i++) {
        const values = Array.from({ length: batches }, (_, b) => samples[b * orders.length + i]);
        const mean = values.reduce((s, v) => s + v, 0) / batches;
        varianceSum += values.reduce((s, v) => s + (v - mean) ** 2, 0) / (batches - 1);
      }
      standardError = Math.sqrt(varianceSum / (batches * orders.length ** 2));
    }
    const bestTrace = includeTrace ? run(best.order, best.seed, true) : null;
    const worstTrace = includeTrace ? run(worst.order, worst.seed, true) : null;
    return { status: 'estimated', modelVersion: SCORE_MODEL_VERSION, scorePrecision, verificationStatus: 'source_informed_frame_replay', optimizerEligible: !referenceProfile,
      score: expectedScore, expectedScore, minimumScore: minimum, maximumScore: maximum, power: formation.total.total,
      scenario, referenceKind: performanceInput ? 'same_effective_judgements_without_gekisou_score_factors' : 'ordinary_ap_reference', event: pipeline.context, sourceReleaseId: rules.sourceReleaseId, ruleSetVersion: rules.ruleSetVersion,
      inputHash: stableSnapshotHash({ draft, performance, performanceOrder, music, chartHash: timeline.chartHash, scenario, distributionVersion: SCORE_DISTRIBUTION_VERSION, ...(scorePrecision === 'screen' ? { scorePrecision } : {}), ...(referenceProfile ? { referenceProfile } : {}) }),
      sampleCount: samples.length, orderCount: orders.length, randomSampling, standardError,
      ...(includeRankingSamples ? { rankingSamples } : {}),
      scoreDistribution: summarizeScoreDistribution(samples, { kind: randomSampling ? 'seed_samples' : 'skill_orders', complete: !randomSampling && scorePrecision === 'full' }),
      noteScore: noteSum / samples.length, eventFixedScore: fixedSum / samples.length,
      rankingBonus: bonusSum / samples.length, rankingBonusShare: sum ? bonusSum / sum : 0,
      sections: ranges.map((r, i) => ({ ...r, ...Object.fromEntries(Object.entries(sectionSums[i]).map(([k, v]) => [k, v / samples.length])), rankProbabilities:rankCounts[i].map(n=>n/samples.length), share: sum ? sectionSums[i].totalScore / sum : 0 })),
      effects: effects.map(e => ({ sourceCardId: e.sourceCardId, slotIndex: e.slotIndex, type: e.definition._skillEffectType, active: e.active, missionType: e.missionType,
        contribution: !performanceInput && [12004, 12006].includes(e.definition._skillEffectType) ? 'no_score_change_under_ap' : 'simulated' })),
      bestOrder: best.order, worstOrder: worst.order, warnings, skills: ordinarySkills ?? perfect,
      chart: { id: timeline.chartId, level: timeline.level, eventCount: timeline.events.length, chartHash: timeline.chartHash,
        difficultyFactor: timeline.difficultyFactor, convertedNoteCount: timeline.convertedNoteCount, masterFullCombo: timeline.masterFullCombo, skillTimes: timeline.skillTimes },
      ...(includeTrace ? { bestSample: bestTrace, bestSampleSeed: best.seed,
        skillPlayback: playback([{ kind: 'best', order: [...best.order], seed: best.seed, ...bestTrace },
            { kind: 'worst', order: [...worst.order], seed: worst.seed, ...worstTrace }]) } : {}) };
  }

  // Safe, deliberately loose envelope for the ideal model: released score-up
  // effects at their caps, every note JUST, maximum combo/luck/rank multipliers.
  function upperBound(power, ordinaryFactor) {
    if (eventAdapters.length) throw new Error('Event optimizer requires an audited upper bound');
    const supportBound = rules.tables.GekisouSupportSkillEffect.reduce((max, e) => Math.max(max, e._maxEffectValue, e._effectValue), 0) / 10000;
    const maxJudgement = Math.max(...judgementPercent.values());
    const maxRank = Math.max(...rules.tables.LiveGekisouRankingScoreBonus.map(r => r._scoreBonusPercent));
    return Math.ceil(timeline.events.reduce((sum, e) => sum + calculateFormalNoteCore({ totalPower: power,
      scoreAdjustmentFactor: setting('note_score_adjustment_factor'), musicScoreLevelFactor: timeline.difficultyFactor,
      noteFactorPercent: e.weight, judgementFactorPercent: maxJudgement, comboBonusFactor: f32(e.comboFactor * 2),
      scoreUpFactor: f32(ordinaryFactor + 10 * supportBound + 1), luckScoreFactorPercent: 200,
      convertedNoteCount: timeline.convertedNoteCount, eventBonusFactor: 1, lifeOnusFactor: 1, assistModeNoteScoreFactor: 1, currentLife: 1000 }).score, 0) * (1 + maxRank / 100));
  }
  function replaySample(draft, { seed, mutedCardId, includeTrace = false, includeReference = true }) {
    if (!performanceInput) throw Error('单次回放需要指定玩家操作');
    return calculate(draft, { singleReplay: { seed, mutedCardId, includeReference }, includeTrace });
  }
  return { calculate, replaySample, calculateRankingSamples: (draft, { samplePlan } = {}) => calculate(draft, { rankingOnly: true, samplePlan }), timeline: { ...timeline, warnings }, scenario, upperBound };
}
