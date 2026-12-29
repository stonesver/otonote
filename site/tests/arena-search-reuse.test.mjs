import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';
import { createArenaEvaluationCache, evaluateArenaCandidates } from '../src/lib/arena-team-search.mjs';
import { createLuckCandidateSource } from '../src/lib/arena-luck-candidates.mjs';
import { createLuckReferenceTeams } from '../src/lib/arena-luck-reference-teams.mjs';
import { createArenaRankingSampler } from '../../packages/scoring/scoring-rules/arena-comparison.mjs';
import { createGekisouSongCalculator } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { normalizePerformanceScenario, preparePlayerSamples } from '../../packages/scoring/scoring-rules/performance-scenarios.mjs';

function pool(mission) {
  const missions = [mission, mission, mission];
  const { rules, chart, draft } = fixture({ missions, copies: 0 });
  rules.tables.MemberCard[0]._liveSkillID = 2;
  for (const effect of rules.tables.LiveSkillEffect) if (effect._liveSkillID === 2) effect._effectValue = 2000;
  const songs = [100001, 100002, 100003, 100004].map((id, i) => {
    const row = rules.tables.LiveMusic.find(r => r._id === id);
    for (let n = 1; n <= 3; n++) row[`_gekisouMission${n}`] = mission;
    row._musicType = i < 2 ? 1 : 99;
    row._bestMusicTagIDs = i === 3 ? [2] : [1];
    const trackId = `music-${id}`;
    const next = { ...structuredClone(chart), id: `music-chart-${id}03`, trackId };
    next.notes[0].tick += i * 10;
    return { chart: next, trackId, difficulty: chart.difficulty, weight: 1 };
  });
  return { rules, context: { participantCount: 5, missions }, songs, candidates: [{ id: 'team', draft }],
    performance: normalizePerformanceScenario({ profile: 'steady', samples: 2, seed: 7 }) };
}

function independent({ rules, context, performance, candidates, songs, scorePrecision }) {
  const rank = createArenaRankingSampler(rules, context.missions, context.participantCount);
  return songs.map(({ chart, trackId, difficulty }) => {
    const { timeline, inputs } = preparePlayerSamples(rules, chart, performance);
    let power;
    const samples = inputs.flatMap(input => {
      const calculator = createGekisouSongCalculator(rules, chart, { timeline, performance: input, performanceOrder: 'sampled',
        scenario: { ranks: Array(3).fill(context.participantCount), frameRate: performance.frameRate }, scorePrecision });
      const result = calculator.calculateRankingSamples({ ...candidates[0].draft, selectedSongId: trackId, selectedDifficulty: difficulty });
      power = result.power;
      return result.rankingSamples.map(sample => rank(sample));
    });
    return { power, samples };
  });
}

test('COMBO screening and refinement share setup but preserve all seeded orders and per-song power', async () => {
  const input = pool(1), cache = createArenaEvaluationCache();
  const draft = input.candidates[0].draft;
  for (const scorePrecision of ['full', 'screen', 'full']) {
    const batch = { ...input, scorePrecision };
    const before = structuredClone(draft);
    const { evaluated: [{ songs }] } = await evaluateArenaCandidates(batch, { cache });
    assert.deepEqual(songs, independent(batch));
    assert.deepEqual(draft, before);
    const orders = scorePrecision === 'screen' ? 10 : 120;
    assert.equal(songs[0].samples.length, orders * 2);
    assert.ok(new Set(songs[0].samples.slice(0, orders).map(sample => sample.noteScore)).size > 1);
    assert.equal(songs[0].power, songs[1].power);
    assert.notEqual(songs[1].power, songs[2].power);
    assert.notEqual(songs[2].power, songs[3].power);
    if (scorePrecision === 'screen') draft.modifiers.tgwCardRank = 5;
  }
});

test('the same chart can be evaluated with new player inputs, room size and mission', async () => {
  const input = pool(1), cache = createArenaEvaluationCache();
  input.songs = input.songs.slice(0, 1);
  await evaluateArenaCandidates(input, { cache });
  input.performance = normalizePerformanceScenario('ideal');
  for (const change of [{}, { context: { ...input.context, participantCount: 2 } }, { rules: pool(3).rules }]) {
    Object.assign(input, change);
    const { evaluated: [{ songs }] } = await evaluateArenaCandidates(input, { cache });
    assert.deepEqual(songs, independent(input));
  }
});

test('JUST reuses a chart across converters and cumulative scores without changing any of the 120 orders', () => {
  const { rules, chart, draft } = fixture({ missions: [3, 3, 3], copies: 0 });
  const { MemberCard, LiveSkillEffect, SupportCard } = rules.tables;
  MemberCard[0]._liveSkillID = 2;
  MemberCard[1]._liveSkillID = 4;
  for (const effect of LiveSkillEffect) {
    if (effect._liveSkillID === 2) effect._effectValue = 2000;
    if (effect._liveSkillID === 4) effect._effectValue = 6000;
  }
  SupportCard[0]._gekisouSupportSkillId01 = 1;
  for (const c of rules.tables.SkillCondition) if (c._conditionType === 1030) c._conditionValues = [1];
  SupportCard.push({ ...SupportCard[1], _id: 6, _gekisouSupportSkillId01: 81 });
  const converted = structuredClone(draft);
  converted.slots[1].supportCardId = 'support-card-6';
  // The second activation shares the first skill's end bucket. Repeated
  // taps in a frame exercise charges and delayed cumulative commands.
  chart.skillTimings = [1, 6, 23, 34, 45];
  chart.feverRanges = [1, 23, 45].map(start => ({ start, end: start + 3 }));
  chart.notes = chart.skillTimings.flatMap(start => [0, 50, 51, 200, 2200, 3100].map(offset =>
    ({ ...chart.notes[0], id: `tap-${start}-${offset}`, tick: start * 1000 + offset })));
  const options = { performanceScenario: { profile: 'ideal', timingBiasMs: 30 } };
  const calculator = createGekisouSongCalculator(rules, chart, options);
  const expected = [draft, converted].map(team =>
    createGekisouSongCalculator(rules, chart, options).calculate(team, { includeRankingSamples: true }).rankingSamples);
  assert.equal(expected[0].length, 120);
  assert.ok(new Set(expected[0].map(sample => sample.noteScore)).size > 1);
  assert.ok(expected[1][0].sections.some((section, i) => section.just > expected[0][0].sections[i].just));
  for (const team of [draft, converted, draft]) {
    assert.deepEqual(calculator.calculateRankingSamples(team).rankingSamples, expected[team === draft ? 0 : 1]);
  }
});

test('JUST refreshes expanded grades and expires timed bonuses on a shared chart', () => {
  const { rules, chart, draft } = fixture({ missions: [3, 3, 3], copies: 0 });
  const { MemberCard, SupportCard } = rules.tables;
  MemberCard[0]._gekisouSkillID = 1;
  SupportCard.push({ ...SupportCard[0], _id: 6, _gekisouSupportSkillId01: 46 });
  const expanded = structuredClone(draft);
  expanded.slots[0].supportCardId = 'support-card-6';
  chart.notes = [1000, 1300, 2890, 3100, 3200, 8000, 8200, 10200, 11900]
    .map(tick => ({ ...chart.notes[0], id: 'tap-' + tick, tick }));
  const options = { performanceScenario: { profile: 'ideal', timingBiasMs: 4 } };
  const calculator = createGekisouSongCalculator(rules, chart, options);
  const full = team => createGekisouSongCalculator(rules, chart, options)
    .calculate(team, { includeRankingSamples: true }).rankingSamples;
  const wide = full(expanded), ordinary = full(draft);
  assert.ok(wide[0].sections[0].just > ordinary[0].sections[0].just);
  for (const team of [expanded, draft, expanded])
    assert.deepEqual(calculator.calculateRankingSamples(team).rankingSamples, team === expanded ? wide : ordinary);
});

test('LUCK tied leaders retain all free choices and the first constrained winner for each reference level', async () => {
  const { rules, chart } = fixture({ copies: 0 });
  const { MemberCard, SupportCard } = rules.tables;
  for (const member of MemberCard) member._leaderSkillID = 4;
  // Only the RUSH score constraint needs this weaker support. All leaders
  // attain identical power with it, so the first leader must win that task.
  SupportCard.push({ ...SupportCard[0], _id: 6, _gekisouSupportSkillId01: 31,
    _performancePowerMax: 1, _technicPowerMax: 1, _visualPowerMax: 1 });
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  const songs = [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }];
  const { seeds, generated } = await createLuckCandidateSource(rules, null, context, songs, { cardScope: 'reference' });
  const leader = team => team.draft.slots[2].memberCardId;
  assert.equal(generated, 6);
  assert.deepEqual(seeds.map(leader), [3, 1, 1, 4, 5, 2].map(id => `member-card-${id}`));
  assert.equal(seeds[2].name, 'RUSH 得分');
  assert.ok(seeds[2].draft.slots.some(slot => slot.supportCardId === 'support-card-6'));
  for (const { teams } of createLuckReferenceTeams(rules, seeds)) {
    assert.deepEqual(teams.map(team => team.draft.slots), [0, 0, 0, 2].map(i => seeds[i].draft.slots));
  }
});
