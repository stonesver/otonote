import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, compileTestEffect } from './fixtures/gekisou-skill-fixture.mjs';
import { replayGekisouFrames } from '../../packages/scoring/scoring-rules/gekisou-frame-replay.mjs';
import { createGekisouSongCalculator, gekisouOrderSeed } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { skillOrdersFor } from '../../packages/scoring/scoring-rules/skill-order-sampling.mjs';
import { createPerformanceScenario } from '../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { createPerformanceTemplate } from '../../packages/scoring/scoring-rules/formal-performance-replay.mjs';

const { rules } = fixture();
const effect = options => compileTestEffect(rules, { missionType: 2, ...options });
const plain = value => JSON.parse(JSON.stringify(value));
const ranges = [0, 1, 2].map(i => ({ index: i + 1, missionType: 2, startMs: 1000 + i * 4000, endMs: 3000 + i * 4000 }));
const timeline = { events: [], skillTimes: [1200, 2100, 5100, 6100, 9100] };
const skills = Array.from({ length: 5 }, () => ({ liveEffects: [], supportEffects: [] }));
skills[0].liveEffects.push({ id: 1, type: 2000, condition: { kind: 'life_at_least', threshold: 700, positive: true },
  rate: .5, durationRawMs: 1000, targets: [] });
skills[0].supportEffects.push({ id: 2, type: 3001, condition: { kind: 'always', active: true }, value: 200 });
skills[1].supportEffects.push({ id: 3, type: 12006, condition: { kind: 'always', active: true },
  durationRawMs: 100, targets: [1, 2, 4], value: 5, limitCount: 2 });
skills[2].supportEffects.push({ id: 4, type: 12006, condition: { kind: 'always', active: true },
  startup: true, durationRawMs: 50, targets: [1], value: 3, limitCount: 1 });

function compare(effects, { seed = 1, frameRate = 60, explicit = false, grades = [5], missions = [2, 2, 2], offsets = [-30, 0, 50], ordinarySkills = skills } = {}) {
  const times = [0, 20, 60, 990, 1000, 1001, 1050, 1199, 1200, 1250, 1999, 2100, 2200, 2300, 2999,
    3000, 3001, 5000, 5010, 5100, 6100, 7000, 9000, 9010, 9100, 11000, 11001];
  const events = times.map((timeMs, i) => ({ scoreIndex: i, timeMs, type: i % 4 === 0 ? 21 : 1,
    inputFrame: Math.max(0, Math.ceil((timeMs + offsets[i % offsets.length]) * frameRate / 1000)),
    originalJudgement: grades[i % grades.length] }));
  const t = { ...timeline, events };
  const scenario = { ranks: [1, 3, 5], frameRate, timingOffsetMs: 0,
    ...(explicit ? { frames: Array.from({ length: frameRate * 15 }, (_, i) => ({ timeMs: Math.floor(i * 1000 / frameRate), deltaSeconds: 1 / frameRate })) } : {}) };
  const args = [rules, t, ranges.map((range, i) => ({ ...range, missionType: missions[i] })), effects, scenario, seed];
  const options = { trace: true, performanceInput: { judgements: events }, ordinarySkills, skillOrder: [0, 1, 2, 3, 4] };
  const dense = replayGekisouFrames(...args, options);
  const sparse = replayGekisouFrames(...args, { ...options, eventDriven: true });
  assert.deepEqual(plain(sparse), plain(dense), `seed ${seed}, FPS ${frameRate}`);
}

test('LUCK sparse replay visits overlapping LIFE guard expirations between inputs', () => {
  const ordinarySkills = structuredClone(skills);
  for (const slot of [2, 3]) ordinarySkills[slot].supportEffects.push({ id: 100 + slot, type: 3003,
    guardThreshold: 2, condition: { kind: 'constant', active: true }, durationRawMs: slot === 2 ? 2500 : 5000 });
  for (const frameRate of [30, 60, 120]) compare([], { ordinarySkills, frameRate, grades: [2, 1, 5] });
});

test('event replay preserves lottery order, RUSH changes, guarantees, expiry and delayed life commands', () => {
  const effects = [
    effect({ type: 11001, definition: { _effectValue: 10000, _activationTimeSecond: .05 } }),
    effect({ type: 11003, key: 'fill', definition: { _effectValue: 100000, _activationTimeSecond: 0 } }),
    effect({ type: 11005, key: 'guarantee', definition: { _effectValue: 4, _effectLimitCount: 2, _activationTimeSecond: .1 } }),
    effect({ type: 2000, key: 'rush', trigger: [[{ type: 7021 }]], definition: { _skillTriggerType: 2, _activationTimeSecond: 0 } }),
    effect({ type: 11002, key: 'lot', trigger: [[{ type: 7000, value: 3 }, { type: 4011, value: 50 }]],
      definition: { _effectValue: 5, _activationTimeSecond: 0 } }),
    effect({ type: 3004, key: 'life', definition: { _effectValue: 2000, _activationTimeSecond: .05 } }),
    effect({ type: 2000, key: 'lot-release-reset', trigger: [[{ type: 7021 }]],
      release: [[{ type: 7000, value: 3 }, { type: 4011, value: 50 }]],
      reset: [[{ type: 7000, value: 2 }, { type: 4011, value: 50 }]],
      definition: { _effectValue: 2000, _effectExecuteLimitCount: 1 } })
  ];
  assert.ok(effects.every(e => e.eventDriven));
  for (const frameRate of [30, 60, 120]) for (const seed of [0, 1, 29, 12345, 0xffffffff]) {
    compare(effects, { seed, frameRate });
    compare(effects, { seed, frameRate, grades: [1, 2, 3, 4, 5, 6] });
  }
});

test('LUCK skips idle skill checks only when changes in LIFE cannot wake an effect', () => {
  const life = { type: 2001, value: 700 };
  const effects = [
    effect({ type: 11003, key: 'entry', condition: [[life, { type: 4011, value: 70 }]],
      definition: { _effectValue: 100000, _activationTimeSecond: 0 } }),
    effect({ type: 11001, key: 'gauge', trigger: [[{ type: 7020 }]] }),
    effect({ type: 11002, key: 'draw', trigger: [[{ type: 7000, value: 3 }]], condition: [[life]] }),
    effect({ type: 2000, key: 'rush', trigger: [[{ type: 7021 }]],
      definition: { _skillTriggerType: 2, _activationTimeSecond: 0 } })
  ];
  const gated = effect({ type: 2000, key: 'rush-life', trigger: [[{ type: 7021 }]], condition: [[life]],
    definition: { _skillTriggerType: 2, _activationTimeSecond: 0 } });
  assert.ok(effects.every(e => e.luckEventOnly));
  assert.equal(gated.luckEventOnly, false);
  for (const frameRate of [30, 60, 120]) for (const seed of [0, 29, 12345]) {
    const inputs = { seed, frameRate, grades: [1, 5, 2, 4, 6], offsets: [-120, 0, 380] };
    compare(effects, inputs);
    compare([...effects, gated], inputs);
  }
});

test('frame-driven predicates and unaudited operators keep the complete frame traversal', () => {
  const effects = [
    effect({ type: 11002, trigger: [[{ type: 7010, positive: false }]], definition: { _effectValue: 1 } }),
    effect({ type: 11002, trigger: [[{ type: 1030, value: 2 }]], definition: { _effectValue: 1 } }),
    effect({ type: 2000, release: [[{ type: 4011, value: 50 }]] }),
    effect({ type: 11002, reset: [[{ type: 4011, value: 50 }]], definition: { _effectValue: 1 } }),
    effect({ type: 4004 })
  ];
  for (const e of effects) { assert.equal(e.eventDriven, false); compare([e], { seed: 41 }); }
});

test('explicit clocks and mixed missions preserve the existing dense path', () => {
  const effects = [effect({ type: 11003, definition: { _effectValue: 100000, _activationTimeSecond: 0 } })];
  compare(effects, { explicit: true });
  compare(effects, { missions: [1, 2, 3] });
});

test('sparse empty intervals preserve native life-prefix queries after early and delayed inputs', () => {
  const effects = [effect({ type: 3004, definition: { _effectValue: 6500, _activationTimeSecond: .2 } }),
    effect({ type: 2000, key: 'life-score', trigger: [[{ type: 2001, value: 700 }]], definition: { _activationTimeSecond: .1 } })];
  for (let seed = 0; seed < 40; seed++) compare(effects, { seed, frameRate: [30, 60, 120][seed % 3],
    grades: [1, 1, 2, 3, 4, 5], offsets: [-333, 1300, 50, -30, -1500, seed * 13] });
});

test('ranking reuses fixed PERFECT inputs without changing full replay scores or delayed combo queries', () => {
  const context = fixture();
  for (const row of context.rules.tables.LiveSkillEffect) row._effectValue = row._id % 3 * 1000 + 12000;
  for (const frameRate of [30, 60, 120]) for (const seed of [1, 29, 12345]) {
    const performance = createPerformanceTemplate(context.rules, context.chart, { frameRate });
    for (const [i, note] of performance.judgements.entries()) note.inputFrame = Math.max(0,
      Math.ceil((note.timeMs + [-50, 300, -333, 800][i % 4]) * frameRate / 1000));
    performance.skillOrder = [4, 1, 2, 3, 0];
    const calculator = createGekisouSongCalculator(context.rules, context.chart, { performance, scenario: { seed } });
    const full = calculator.calculate(context.draft, { includeRankingSamples: true });
    const ranking = calculator.calculateRankingSamples(context.draft, { samplePlan: [{ order: performance.skillOrder,
      seed: (seed + 2654435761) >>> 0 }] });
    assert.deepEqual(ranking.rankingSamples, full.rankingSamples);
  }
});

test('LUCK mixed grades preserve delayed combo, timed conversion, lottery and ranking across all orders', () => {
  const { rules, chart, draft } = fixture();
  const t = rules.tables;
  t.LiveComboScoreBonus.find(row => row._comboBonusType === 0)._requiredComboCount = 2;
  t.LiveSettings.find(row => row._key === 'gekisou_luck_gauge_max')._value = '10';
  t.LiveSettings.find(row => row._key === 'gekisou_luck_gauge_max_rush')._value = '5';
  t.MemberCard[0]._liveSkillID = 4;
  t.MemberCard[1]._gekisouSkillID = 14;
  t.SupportCard[0]._supportSkillId01 = 31;
  for (const row of t.LiveSkillEffect) row._effectValue = 11000;
  const seed = 777, samplePlan = skillOrdersFor('full').map((order, i) => ({ order, seed: gekisouOrderSeed(i, seed) }));
  for (const frameRate of [30, 60, 120]) {
    const performance = createPerformanceTemplate(rules, chart, { frameRate });
    for (const [i, note] of performance.judgements.entries()) note.judgement = [5, 3, 4, 4][i % 4];
    performance.judgements[0].inputFrame = performance.judgements[2].inputFrame + 1;
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled', scenario: { seed } });
    const full = calculator.calculate(draft, { includeRankingSamples: true });
    const samples = full.rankingSamples;
    assert.ok(new Set(samples.map(s => s.sections[0].perfectCount)).size > 1, 'skill order changes the effective grades');
    assert.ok(new Set(samples.map(s => s.sections[0].luckPoints)).size > 1, 'the lottery must run');
    assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan }).rankingSamples, samples);
    assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan: samplePlan.slice(0, 2) }).rankingSamples, samples.slice(0, 2));
  }
});

test('LUCK entry grants see the LIFE after a shield backdated over same-frame damage', () => {
  const { rules, chart, draft } = fixture({ missions: [1, 2, 3] });
  const t = rules.tables;
  const id = 900010;
  t.SkillCondition.push({ _id: id, _conditionType: 2001, _conditionValues: [1010], _isPositive: true, _conditionTargetIDs: [] });
  t.SkillConditionSet.push({ _id: id, _group: id, _conditionIds: [id] });
  t.GekisouSkillEffect.push({ ...t.GekisouSkillEffect.find(row => row._id === 900004),
    _id: id, _skillEffectType: 11003, _skillConditionGroup: id, _activationTimeSecond: 0, _effectValue: 10000 });
  t.SupportCard[0]._supportSkillId01 = 51;
  for (const row of t.SupportSkillEffect.filter(e => e._supportSkillID === 51)) {
    row._effectValue = 100; row._skillConditionGroup = 0;
  }
  chart.feverRanges[1].start = 7.99;
  chart.notes[7].tick = 7996;
  const performance = createPerformanceTemplate(rules, chart);
  performance.judgements[0].judgement = performance.judgements[7].judgement = 1;
  const plan = skillOrdersFor('full').filter(order => [0, 4].includes(order.indexOf(0)))
    .map((order, i) => ({ order, seed: gekisouOrderSeed(i, 321) }));
  const expected = plan.map(({ order, seed }) => {
    const result = createGekisouSongCalculator(rules, chart, { performance: { ...performance, skillOrder: order } })
      .replaySample(draft, { seed, includeTrace: true });
    const { skillTransitions } = result.skillPlayback.variants[0];
    assert.equal(skillTransitions.some(e => e.action === 'gauge'), order[0] === 0);
    return { noteScore: result.noteScore, sections: result.sections.map(
      ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount }) =>
        ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount })) };
  });
  const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
  assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan: plan }).rankingSamples, expected);
});

test('LUCK scoring gaps preserve RUSH changes, early factors, delayed awards and rounding across orders', () => {
  const { rules, chart, draft } = fixture();
  const t = rules.tables;
  chart.notes = Array.from({ length: 200 }, (_, i) => ({ ...chart.notes[0], id: 'tap-' + i, tick: 960 + i * 51 }));
  for (const [index, id] of [36, 71, 96].entries()) t.SupportCard[index]._gekisouSupportSkillId01 = id;
  t.MemberCard[1]._gekisouSkillID = 14;
  t.MemberCard[2]._liveSkillID = 4;
  for (const row of t.LiveSkillEffect) row._effectValue = 10000 + row._id * 17;
  t.LiveSettings.find(row => row._key === 'gekisou_luck_gauge_max')._value = '24';
  const seed = 923, samplePlan = skillOrdersFor('screen').map((order, i) => ({ order, seed: gekisouOrderSeed(i, seed) }));
  for (const frameRate of [30, 60, 120]) {
    const performance = createPerformanceTemplate(rules, chart, { frameRate });
    for (const [i, note] of performance.judgements.entries()) {
      note.inputFrame = Math.ceil((note.timeMs + [-22, 20, -8, 15][i % 4]) * frameRate / 1000);
      if (i % 7 === 0) note.judgement = 4;
    }
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled',
      scorePrecision: 'screen', scenario: { seed, confirmationDelayFrames: [120, 4, 0] } });
    const full = calculator.calculate(draft, { includeRankingSamples: true, includeTrace: true });
    assert.ok(full.bestSample.luckEvents.some(event => event.result === 3));
    assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan }).rankingSamples, full.rankingSamples);
  }
});

test('fixed-input ranking preserves recovery, harmless conversion and reachable life-threshold branches', () => {
  for (const threshold of [0, 700, 1500]) for (const damaged of [false, true]) {
    const { rules, chart, draft } = fixture({ duration: 0 });
    const recovery = rules.tables.SupportSkillEffect.find(e => e._skillEffectType === 3001 && e._level === 1);
    const converter = rules.tables.SupportSkillEffect.find(e => e._skillEffectType === 12006 && e._level === 1 && e._effectValue === 5);
    rules.tables.SupportCard[0]._supportSkillId01 = recovery._supportSkillID;
    rules.tables.SupportCard[1]._supportSkillId01 = converter._supportSkillID;
    for (const row of rules.tables.SupportSkillEffect.filter(e => e._supportSkillID === recovery._supportSkillID)) {
      row._effectValue = 1000; row._skillConditionGroup = 0;
    }
    for (const row of rules.tables.LiveSkillEffect) row._effectValue = 13000;
    if (threshold) {
      const id = 900030;
      rules.tables.SkillCondition.push({ _id: id, _conditionType: 2001, _conditionValues: [threshold], _isPositive: true, _conditionTargetIDs: [] });
      rules.tables.SkillConditionSet.push({ _id: id, _group: id, _conditionIds: [id] });
      for (const row of rules.tables.LiveSkillEffect) row._skillConditionGroup = id;
      for (const row of rules.tables.GekisouSkillEffect.filter(e => e._gekisouSkillID === 900004)) row._skillConditionGroup = id;
    }
    const performance = createPerformanceTemplate(rules, chart);
    if (damaged) performance.judgements[0].judgement = 1;
    const calculator = createGekisouSongCalculator(rules, chart, { performance, scenario: { seed: 7 } });
    const full = calculator.calculate(draft, { includeRankingSamples: true, includeTrace: true });
    assert.ok(full.bestSample.performance.life > 1500, 'the recovery must cross the tested threshold');
    const ranking = calculator.calculateRankingSamples(draft, { samplePlan: [{ order: performance.skillOrder, seed: (7 + 2654435761) >>> 0 }] });
    assert.deepEqual(ranking.rankingSamples, full.rankingSamples, `threshold ${threshold}, damaged ${damaged}`);
  }
});

test('COMBO event frames preserve thresholds, LIFE switches, guards, conversions and score commands', () => {
  const combo = options => compileTestEffect(rules, { missionType: 1, ...options });
  const gate = { type: 7005, value: 1 };
  const tier = positive => combo({ key: 'life-' + positive, type: 12000,
    trigger: [[gate, { type: 2001, value: 950, positive }]],
    definition: { _skillTriggerType: 2, _activationTimeSecond: 0, _effectValue: positive ? 3 : 1 } });
  const effects = [
    tier(true), tier(false),
    combo({ key: 'threshold', type: 12000, trigger: [[{ type: 7005, value: 2 }]],
      definition: { _skillTriggerType: 2, _activationTimeSecond: 0, _effectValue: 4 } }),
    combo({ key: 'guard', type: 12004, targets: [1], definition: { _effectLimitCount: 1, _activationTimeSecond: .85 } }),
    combo({ key: 'convert', type: 12006, targets: [2, 4], definition: { _effectLimitCount: 2, _effectValue: 5 } }),
    combo({ key: 'score', type: 2001, cumulative: { _skillCumulativeConditionType: 7001, _maxCumulativeCount: 5,
      _conditionValues: [2], _conditionTargetIDs: [] }, definition: { _effectValue: 300, _activationTimeSecond: 0 } })
  ];
  assert.ok(effects.every(e => e.eventDriven));
  for (const frameRate of [30, 60, 120]) for (const delay of [0, 15, 70, 250, 1000]) {
    compare(effects, { missions: [1, 1, 1], frameRate, grades: [5, 5, 1, 5, 4, 2, 3, 1],
      offsets: [0, delay, -delay, 0, 20] });
  }
});

test('COMBO ranking matches full replay for all 120 orders with perfect, delayed and broken streaks', () => {
  const { rules, chart, draft } = fixture({ missions: [1, 1, 1] });
  for (const [i, id] of [13, 18, 19].entries()) rules.tables.MemberCard[i]._gekisouSkillID = id;
  for (const [i, id] of [16, 56, 86].entries()) rules.tables.SupportCard[i]._gekisouSupportSkillId01 = id;
  for (const row of rules.tables.LiveSkillEffect) row._effectValue = row._id * 100 + 1000;
  for (const c of rules.tables.SkillCondition.filter(c => c._conditionType === 7005 && c._conditionValues[0] > 1))
    c._conditionValues = [2];
  for (const damaged of [false, true]) {
    const performance = createPerformanceTemplate(rules, chart);
    for (const [i, note] of performance.judgements.entries()) {
      note.inputFrame = Math.max(0, note.inputFrame + [-3, 2, 0, 5][i % 4]);
      if (damaged && [2, 4, 7].includes(i)) note.judgement = 1;
    }
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
    const full = calculator.calculate(draft, { includeRankingSamples: true });
    assert.equal(full.rankingSamples.length, 120);
    assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full.rankingSamples);
  }
});

test('COMBO score groups match individual notes across threshold recounts and settlement buckets', () => {
  const { rules, chart, draft } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  t.MemberCard[0]._gekisouSkillID = 13;
  t.MemberCard[1]._gekisouSkillID = 19;
  t.SupportCard[0]._gekisouSupportSkillId01 = 16;
  t.SupportCard[1]._supportSkillId01 = 51;
  for (const [i, member] of t.MemberCard.entries()) member._liveSkillID = i + 1;
  for (const row of t.LiveSkillEffect) row._effectValue = 12000 + row._id * 71;
  // At 125 BPM each tick is 1 ms. Include simultaneous inputs and both
  // sides of the 40 ms score buckets at the section endpoints.
  chart.notes = Array.from({ length: 150 }, (_, i) => 800 + i * 80)
    .flatMap(tick => [tick, tick, tick + 1])
    .map((tick, i) => ({ ...chart.notes[0], id: 'note-' + i, tick }));
  for (const damaged of [false, true]) {
    const performance = createPerformanceTemplate(rules, chart);
    for (const [i, note] of performance.judgements.entries()) {
      note.inputFrame += Math.floor(i / 3) % 3 - 1;
      if (damaged && i % 31 === 0) note.judgement = 1;
    }
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
    const full = calculator.calculate(draft, { includeRankingSamples: true }).rankingSamples;
    assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full);
  }
});

test('COMBO ranking keeps delayed tier changes and distinct early heals after LIFE runs out', () => {
  const { rules, chart, draft } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  for (const [i, id] of [51, 52, 53].entries()) {
    t.SupportCard[i]._supportSkillId01 = id;
    for (const row of t.SupportSkillEffect.filter(e => e._supportSkillID === id)) {
      row._effectValue = 100 + i * 200;
      row._skillConditionGroup = 0;
    }
  }
  for (const row of t.LiveSkillEffect) row._effectValue = 1500 + row._id * 137;
  t.LiveComboScoreBonus.find(row => row._comboBonusType === 0)._requiredComboCount = 2;
  chart.notes = Array.from({ length: 200 }, (_, i) => ({ ...chart.notes[0], id: 'late-' + i, tick: 700 + i * 54 }));
  for (const misses of [19, 26]) {
    const performance = createPerformanceTemplate(rules, chart);
    for (const [i, note] of performance.judgements.entries()) {
      if (i >= 8 && i < 8 + misses + 4 && ![18, 21, 24, 27].includes(i)) note.judgement = 1;
      if (i % 23 === 0) note.inputFrame += 12;
    }
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled',
      scenario: { confirmationDelayFrames: [82, 0, 13] } });
    const full = calculator.calculate(draft, { includeRankingSamples: true, includeTrace: true });
    assert.equal(full.bestSample.performance.life, 0);
    assert.ok(new Set(full.rankingSamples.map(row => row.noteScore)).size > 1);
    assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full.rankingSamples);
  }
});

test('early COMBO inputs recheck the LIFE tier on entry to the authored score bucket', () => {
  const tier = compileTestEffect(rules, { type: 12000, missionType: 1,
    trigger: [[{ type: 7005, value: 1 }, { type: 2001, value: 800, positive: false }]],
    definition: { _skillTriggerType: 2, _activationTimeSecond: 0, _effectValue: 1 } });
  // Early and late damage invalidate the cached LIFE prefix. The 1199 ms
  // PERFECT queries its bucket before the skill clock reaches it.
  const events = [[199, 5, 1], [299, 7, 1], [399, 21, 1], [99, 31, 1], [499, 42, 1],
    [700, 73, 3], [799, 75, 1], [599, 84, 3], [900, 112, 5], [999, 124, 5], [1199, 133, 5], [1300, 144, 2]]
    .map(([timeMs, inputFrame, originalJudgement], scoreIndex) => ({ timeMs, inputFrame, originalJudgement, scoreIndex, type: 1 }));
  const ordinarySkills = Array.from({ length: 5 }, () => ({ liveEffects: [], supportEffects: [] }));
  ordinarySkills[0].supportEffects.push({ type: 3001, condition: { kind: 'always', active: true }, value: 400 });
  const play = eventDriven => replayGekisouFrames(rules, { events, skillTimes: [1000, 3000, 5000, 7000, 9000] },
    [{ index: 1, startMs: 1000, endMs: 1500, missionType: 1 }], [tier],
    { ranks: [1], frameRate: 120, timingOffsetMs: 0 }, 1, { eventDriven, trace: true,
      performanceInput: { judgements: events }, ordinarySkills });
  const dense = play(false);
  assert.equal(dense.transitions.find(t => t.action === 'start')?.frame, 140);
  assert.deepEqual(plain(play(true)), plain(dense));
});

test('COMBO replay groups preserve LIFE, timed conversions and score commands across all activation positions', () => {
  const { rules, chart, draft } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  for (const [i, member] of t.MemberCard.entries()) member._liveSkillID = [6, 1, 2, 3, 4][i];
  for (const e of t.LiveSkillEffect) e._effectValue = 1000 + e._id * 70;
  t.MemberCard[1]._gekisouSkillID = 19;
  t.SupportCard[0]._supportSkillId01 = 51; // LIFE recovery
  t.SupportCard[1]._supportSkillId01 = 31; // conversion at ordinary skill activation
  t.SupportCard[3]._gekisouSupportSkillId01 = 16;
  const miss = t.SkillTarget.find(row => row._skillTargetType === 4 && row._judgement === 1);
  for (const e of t.SupportSkillEffect.filter(e => e._supportSkillID === 31)) e._skillTargetIDs = [miss._id];
  for (const e of t.SkillCondition.filter(e => e._conditionType === 2001)) e._conditionValues = [950];
  const performance = createPerformanceTemplate(rules, chart);
  for (const i of [0, 3, 5, 7, 9]) performance.judgements[i].judgement = 1;
  // Two moving slots, then a third conversion or a second recovery.
  for (const thirdSkill of [1, 31, 51]) {
    t.SupportCard[2]._supportSkillId01 = thirdSkill;
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
    const full = calculator.calculate(draft, { includeRankingSamples: true }).rankingSamples;
    assert.ok(new Set(full.map(row => row.noteScore)).size > 5);
    assert.ok(new Set(full.map(row => row.sections.map(s => s.perfectCount).join())).size > 1);
    assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full);
  }
});

test('a late LUCK input wakes scoring when it changes the combo tier of an early note', () => {
  const { rules, chart, draft } = fixture({ copies: 0 });
  const tier = rules.tables.LiveComboScoreBonus.find(row => row._comboBonusType === 0);
  tier._requiredComboCount = 2;
  tier._bonusFactor = .25;
  chart.notes = [6448, 6526, 6605, 6683, 8280, 10040, 11440]
    .map((tick, i) => ({ ...chart.notes[0], id: 'tap-' + i, tick }));
  const performance = createPerformanceTemplate(rules, chart, { frameRate: 120 });
  // The third note arrives first. The second arrives on frame 788 and
  // raises its multiplier just before the third note's authored bucket.
  [786, 788, 784, 804].forEach((frame, i) => { performance.judgements[i].inputFrame = frame; });
  const calculator = createGekisouSongCalculator(rules, chart, {
    performance, performanceOrder: 'sampled', scorePrecision: 'screen', scenario: { seed: 1 }
  });
  const single = calculator.replaySample(draft, { seed: gekisouOrderSeed(0, 1) });
  const batch = calculator.calculate(draft, { includeRankingSamples: true });
  // The fixture has no score effects and no lottery during the late input.
  for (const sample of batch.rankingSamples) assert.equal(sample.noteScore, single.noteScore);
  assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, batch.rankingSamples);
});

test('shared histories match independent replays for mixed missions, cumulative skills and timed conversions', () => {
  for (const missions of [[2, 2, 2], [1, 2, 3], [2, 1, 2], [3, 3, 3]]) {
    const { rules, chart, draft } = fixture({ missions, copies: 0 });
    const t = rules.tables;
    t.SupportCard[2]._supportSkillId01 = 1;
    Object.assign(t.SupportSkillEffect.find(e => e._supportSkillID === 1 && e._level === 1), {
      _skillEffectType: 2001, _effectValue: 2000, _maxEffectValue: 12000, _skillConditionGroup: 0,
      _activationTimeSecond: 4, _skillCumulativeConditionID: 990
    });
    t.SkillCumulativeCondition.push({ _id: 990, _skillCumulativeConditionType: 1000,
      _conditionValues: [4], _conditionTargetIDs: [41, 46], _maxCumulativeCount: 6 });
    t.MemberCard[1]._gekisouSkillID = 19;
    t.MemberCard[2]._gekisouSkillID = 14;
    t.SupportCard[0]._supportSkillId01 = 31;
    t.SupportCard[1]._supportSkillId01 = 51;
    for (const e of t.LiveSkillEffect) e._effectValue = 1500 + e._id * 17;
    t.LiveSettings.find(row => row._key === 'gekisou_luck_gauge_max')._value = '12';
    chart.notes = Array.from({ length: 128 }, (_, i) => ({ ...chart.notes[0], id: 'tap-' + i, tick: 800 + i * 84 }));
    const performance = createPerformanceTemplate(rules, chart, { frameRate: 60 });
    const scenario = { seed: 324, ranks: [3, 2, 4], confirmationDelayFrames: [0, 12, 70] };
    for (const [i, note] of performance.judgements.entries()) {
      note.inputFrame += [5, -2, 0][i % 3];
      if (i % 4 === 0) note.judgement = 4;
      if (missions.includes(1) && i % 21 === 0) note.judgement = 1;
    }
    const calculator = createGekisouSongCalculator(rules, chart, {
      performance, performanceOrder: 'sampled', scorePrecision: 'screen', scenario
    });
    const batch = calculator.calculate(draft, { includeRankingSamples: true });
    const plan = skillOrdersFor('screen').map((order, i) => ({ order, seed: gekisouOrderSeed(i, scenario.seed) }));
    const runs = plan.map(({ order, seed }) => createGekisouSongCalculator(rules, chart, {
      performance: { ...performance, skillOrder: order }, scenario
    }).replaySample(draft, { seed, includeTrace: true }));
    const expected = runs.map(({ noteScore, sections }) => ({ noteScore, sections: sections.map(
      ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount }) =>
        ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount })) }));
    assert.equal(batch.expectedScore, runs.reduce((sum, row) => sum + row.score, 0) / runs.length);
    assert.deepEqual(batch.rankingSamples, expected);
    assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan: plan }).rankingSamples, expected);
  }
});

test('a shared trial and ranking replay starts every JUST expansion from the original timing', () => {
  const { rules, chart, draft } = fixture({ missions: [3, 3, 3], copies: 0 });
  const t = rules.tables;
  const window = t.GekisouSupportSkillEffect.find(e => e._skillEffectType === 4004);
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6, _gekisouSupportSkillId01: window._gekisouSupportSkillID });
  const expanded = structuredClone(draft);
  expanded.slots[0].supportCardId = 'support-card-6';
  // Three ms is just outside the original two-ms JUST window.
  const performance = createPerformanceScenario(rules, chart, { profile: 'ideal', timingBiasMs: 3 });
  const calculator = createGekisouSongCalculator(rules, chart, { performance });
  const seed = 123, samplePlan = [{ order: performance.skillOrder, seed }];
  for (const team of [draft, expanded, draft, expanded]) {
    const dense = calculator.replaySample(team, { seed, includeTrace: true });
    const trial = calculator.calculateTrial(team, seed, false);
    const counts = calculator.calculateTrial(team, seed, true);
    const [ranking] = calculator.calculateRankingSamples(team, { samplePlan }).rankingSamples;
    const expected = dense.sections.map(s => s.just);
    assert.deepEqual(expected, team === expanded ? [1, 1, 1] : [0, 0, 0]);
    assert.equal(trial.score, dense.score);
    assert.equal(ranking.noteScore, dense.noteScore);
    assert.deepEqual(counts.performance, dense.performance);
    for (const sample of [trial, counts, ranking]) assert.deepEqual(sample.sections.map(s => s.just), expected);
  }
});
