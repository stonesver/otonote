import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';
import { createPerformanceTemplate } from '../../packages/scoring/scoring-rules/formal-performance-replay.mjs';
import { createGekisouSongCalculator, gekisouOrderSeed } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { skillOrdersFor } from '../../packages/scoring/scoring-rules/skill-order-sampling.mjs';

function scenario(mission, duration = 0) {
  const { rules, chart, draft } = fixture({ missions: Array(3).fill(mission), copies: mission === 2 ? 2 : 0, duration });
  const t = rules.tables;
  for (const [i, member] of t.MemberCard.entries()) member._liveSkillID = i + 1;
  for (const row of t.LiveSkillEffect) row._effectValue = 12007 + row._id * 73;
  if (mission === 1) {
    t.MemberCard[0]._gekisouSkillID = 13;
    t.MemberCard[1]._gekisouSkillID = 19;
  }
  if (mission === 2) {
    t.MemberCard[2]._gekisouSkillID = 14;
    for (const [i, id] of [36, 71, 96].entries()) t.SupportCard[i]._gekisouSupportSkillId01 = id;
    t.LiveSettings.find(row => row._key === 'gekisou_luck_gauge_max')._value = '24';
  } else t.SupportCard[0]._gekisouSupportSkillId01 = mission === 1 ? 16 : 3;
  // At 125 BPM each tick is one millisecond. The last settlement rewinds
  // through two activations. The others can settle independently.
  chart.skillTimings = [1, 12, 23, 34, 39];
  chart.feverRanges = [{ start: 1, end: 7.013 }, { start: 12, end: 18.94 }, { start: 34, end: 40.529 }];
  const times = [500, 960, 1000, 1000, 1001, 5999, 6001, 7013, 7014,
    11990, 12000, 12001, 18940, 18941, 22999, 23000, 23001, 39000, 39000, 40529, 40530, 44900];
  for (let i = 0; i < 235; i++) times.push(1031 + i * 179);
  chart.notes = times.sort((a, b) => a - b).map((tick, i) => ({ ...chart.notes[0], tick, id: 'note-' + i }));
  const performance = createPerformanceTemplate(rules, chart);
  for (const [i, note] of performance.judgements.entries()) {
    if (mission === 3 && chart.feverRanges.some(r => note.timeMs >= r.start * 1000 && note.timeMs <= r.end * 1000))
      note.judgement = 6;
    else if (i % 8 === 0) note.judgement = 4;
    note.inputFrame += i % 5 - 2;
  }
  return { rules, chart, draft, performance };
}

for (const mission of [1, 2, 3]) test(`mission ${mission} preserves raw scores across orders, rewinds and early/late arrivals`, () => {
  const { rules, chart, draft, performance } = scenario(mission);
  const options = { performance, performanceOrder: 'sampled' };
  const calculator = createGekisouSongCalculator(rules, chart, options);
  const full = calculator.calculate(draft, { includeRankingSamples: true }).rankingSamples;
  assert.equal(full.length, 120);
  assert.ok(new Set(full.map(r => r.noteScore)).size > 10);
  assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full);
  const samplePlan = skillOrdersFor().map((order, i) => ({ order, seed: gekisouOrderSeed(i) }));
  const reversed = calculator.calculateRankingSamples(draft, { samplePlan: samplePlan.slice().reverse() });
  assert.deepEqual(reversed.rankingSamples, full.slice().reverse());
  const screen = createGekisouSongCalculator(rules, chart, { ...options, scorePrecision: 'screen' });
  const orders = skillOrdersFor().map(o => o.join());
  const indices = skillOrdersFor('screen').map(o => orders.indexOf(o.join()));
  const optionsForScreen = mission === 2 ? { samplePlan: indices.map(i => samplePlan[i]) } : {};
  assert.deepEqual(screen.calculateRankingSamples(draft, optionsForScreen).rankingSamples, indices.map(i => full[i]));
});

test('LUCK sample blocks match full seeded replay across the entry and release frames', () => {
  const order = [0, 1, 2, 3, 4];
  const samplePlan = [17, 71, 961, 17].map(seed => ({ order, seed }));
  for (const variant of ['fixed', 'timed', 'converted', 'overlap', 'late']) {
    const { rules, chart, draft } = scenario(2, variant === 'timed' ? 0.25 : 0);
    if (variant === 'converted') rules.tables.SupportCard[0]._supportSkillId01 = 31;
    if (variant === 'overlap') chart.feverRanges[1].start = 7.05;
    const performance = createPerformanceTemplate(rules, chart, { frameRate: 30 });
    performance.skillOrder = order;
    for (const note of performance.judgements) {
      if (note.timeMs === 1000) note.inputFrame--;
      if (note.timeMs > 1200 && note.timeMs < 3000) note.judgement = 4;
    }
    const finalNote = performance.judgements.findLast(note => note.timeMs <= chart.feverRanges[0].end * 1000);
    finalNote.inputFrame += variant === 'late' ? 30 : 2;
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
    const actual = calculator.calculateRankingSamples(draft, { samplePlan }).rankingSamples;
    for (const [i, { seed }] of samplePlan.entries()) {
      const full = calculator.replaySample(draft, { seed, includeReference: false, includeTrace: true });
      if (variant === 'converted') assert.ok(full.performance.convertedCount > 0);
      const sections = full.sections.map(({ index, missionType, noteScore, just, combo, luckPoints, perfectCount }) =>
        ({ index, missionType, noteScore, just, combo, luckPoints, perfectCount }));
      assert.deepEqual(actual[i], { noteScore: full.noteScore, sections }, variant + ' seed ' + seed);
    }
  }
});
