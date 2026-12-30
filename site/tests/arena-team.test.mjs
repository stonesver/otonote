import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';
import { applyArenaContext } from '../../packages/scoring/scoring-rules/arena-context.mjs';
import { arenaRankingSample, sectionRegret, rankArenaCandidates, extendArenaRanking } from '../../packages/scoring/scoring-rules/arena-comparison.mjs';
import { createGekisouSongCalculator } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { createPerformanceTemplate } from '../../packages/scoring/scoring-rules/formal-performance-replay.mjs';
import { generateArenaCandidates, searchArenaTeams } from '../src/lib/arena-team-search.mjs';
import { createInventoryManager } from '../src/lib/inventory-manager.mjs';
import { rankGekisouSection } from '../../packages/scoring/scoring-rules/gekisou-ranking.mjs';
import { arenaCandidateChanges, arenaCandidateOrder, arenaSongPreview } from '../src/lib/arena-team-preview.mjs';
import { arenaStageTracks } from '../src/lib/arena-song-picker.mjs';

const stage = { bandId: 1, musicType: 99, missions: [3, 3, 3], participantCount: 5 };
const section = (just, bonuses, noteScore = 100, perfectCount = 20) => ({ index: 1, missionType: 3, just, noteScore, perfectCount, bonuses });
const candidate = (id, noteScore, just) => ({ id, songs: [{ samples: [{ noteScore, sections: [section(just, [50000, 0])] }] }] });

test('candidate differences distinguish card replacement, support reassignment and captain movement', () => {
  const slots = Array.from({ length: 5 }, (_, i) => ({ memberCardId: `m${i}`, supportCardId: `s${i}` }));
  const cards = new Map(slots.map((slot, i) => [slot.memberCardId, { characterId: i }]));
  cards.set('m0-new', { characterId: 0 });
  const reference = { slots }, snapshot = structuredClone(reference);
  const diff = draft => arenaCandidateChanges(draft, reference, cards);
  const counts = result => [result.members, result.supports, result.pairings, result.leaderChanged];
  // Whole-pair permutations do not replace cards or change who a support belongs to.
  assert.deepEqual(counts(diff({ slots: [slots[1], slots[0], slots[2], slots[4], slots[3]] })), [0, 0, 0, false]);
  const captain = diff({ slots: [slots[2], slots[1], slots[0], slots[3], slots[4]] });
  assert.deepEqual(counts(captain), [0, 0, 0, true]);
  const replaced = diff({ slots: slots.map((slot, i) => i === 0 ? { memberCardId: 'm0-new', supportCardId: 'new-support' } : slot) });
  assert.deepEqual(counts(replaced), [1, 1, 0, false]);
  assert.equal(replaced.slots[0].before, slots[0]);
  assert.equal(replaced.slots[0].memberChanged, true);
  assert.equal(replaced.slots[0].supportChanged, true);
  // Swapping two existing supports is a pairing change, not two newly added cards.
  const reassigned = diff({ slots: slots.map((slot, i) => i < 2 ? { ...slot, supportCardId: slots[1 - i].supportCardId } : slot) });
  assert.deepEqual(counts(reassigned), [0, 0, 2, false]);
  assert.equal(reassigned.slots[0].supportMoved, true);
  const variant = diff({ slots: slots.map((slot, i) => i === 0 ? { ...slot, memberCardId: 'm0-new' } : slot) });
  assert.deepEqual(counts(variant), [1, 0, 0, false]);
  assert.deepEqual(reference, snapshot);
});

test('count-only benefit survives unknown-opponent comparison and changes recommendation', () => {
  const ranked = rankArenaCandidates([candidate('score', 5000000, 40), candidate('count', 4980000, 110)], [{ weight: 1 }]);
  assert.deepEqual(ranked.map(c => [c.id, c.worstLoss]), [['count', 20000], ['score', 30000]]);
  assert.equal(ranked[0].sameRankScore, 4980000);
  const unknown = arenaCandidateOrder(ranked, { mode: 'unknown' });
  assert.deepEqual(unknown.map(row => row.candidate.id), ['count', 'score']);
  assert.ok(unknown.every(row => row.score === null));
  assert.deepEqual(arenaCandidateOrder(ranked, { mode: 'unknown' }, 'score').map(row => row.candidate.id), ['score', 'count']);
});

test('arena song choices follow the league band and available charts, independent of original attributes and missions', () => {
  const tracks = [
    { id: 'a', bandIds: ['band-1'], musicType: 1, missions: [1, 2, 3] },
    { id: 'b', bandIds: ['band-2'], musicType: 99, missions: [3, 3, 3] },
    { id: 'shared', bandIds: ['band-1', 'band-2'] },
    { id: 'missing', bandIds: ['band-1'] }
  ];
  const charts = ['a', 'b', 'shared'].map(trackId => ({ trackId, analysisDataUrl: '/chart.json' }));
  const ids = band => arenaStageTracks(tracks, charts, band).map(track => track.id);
  assert.deepEqual(ids(1), ['a', 'shared']);
  assert.deepEqual(ids('2'), ['b', 'shared']);
});

test('same task counts use score/perfect tie-breakers; identical tuples must share ranks', () => {
  const a = section(100, [90, 50, 10]), b = section(100, [95, 55, 15]);
  assert.equal(sectionRegret(a, b).loss, 5);
  assert.equal(sectionRegret(a, { ...b, noteScore: 101 }).loss, 85);
  assert.equal(sectionRegret(a, { ...b, perfectCount: 21 }).loss, 85);
  for (const opponents of [[a, a], [b], [{ ...a, just: 99 }, { ...a, just: 101 }]]) {
    const ra = rankGekisouSection(a, opponents, 3), rb = rankGekisouSection(b, opponents, 3);
    assert.ok(b.bonuses[rb - 1] - a.bonuses[ra - 1] <= sectionRegret(a, b).loss);
  }
});

test('regret uses one fixed alternative across songs, not a per-song oracle', () => {
  const make = (id, values) => ({ id, songs: values.map(noteScore => ({ samples: [{ noteScore, sections: [section(1, [0, 0])] }] })) });
  const result = rankArenaCandidates([make('A', [120, 60]), make('B', [100, 100]), make('C', [60, 120])], [{ weight: 1 }, { weight: 1 }]);
  assert.equal(result[0].id, 'B'); assert.equal(result[0].worstLoss, 0);
  assert.equal(result.find(c => c.id === 'A').worstLoss, 10);
  const weighted = rankArenaCandidates([make('A', [120, 60]), make('B', [100, 100]), make('C', [60, 120])], [{ weight: 3 }, { weight: 1 }]);
  assert.equal(weighted[0].id, 'A');
  assert.equal(weighted.find(c => c.id === 'B').worstLoss, 5);
});

test('ranking is performed before averaging operation samples', () => {
  const a = candidate('A', 100, 10), b = candidate('B', 100, 10);
  a.songs[0].samples = [0, 20].map(just => ({ noteScore: 100, sections: [section(just, [50, 0])] }));
  b.songs[0].samples = [10, 10].map(just => ({ noteScore: 100, sections: [section(just, [50, 0])] }));
  assert.equal(rankArenaCandidates([a, b], [{ weight: 1 }])[0].worstLoss, 25);
});

test('visible rank previews preserve sample rank ranges and score the same scenario', () => {
  const song = { samples: [0, 20].map(just => ({ noteScore: 100, sections: [section(just, [50, 0])] })) };
  const opponents = [[{ just: 10, noteScore: 0, perfectCount: 0 }]];
  assert.deepEqual(arenaSongPreview(song, { opponents }), {
    score: 125, sections: [{ just: 10, minRank: 1, maxRank: 2 }]
  });
  assert.deepEqual(arenaSongPreview(song, { rank: 2 }), {
    score: 100, sections: [{ just: 10, minRank: 2, maxRank: 2 }]
  });
  assert.equal(arenaSongPreview(song, { rank: 1 }).score, 150);
  assert.equal(arenaSongPreview(song, { opponents: [[{ just: 0, noteScore: 0, perfectCount: 0 }]] }).score, 150);
});

test('candidate score order follows the displayed rank scenario without changing recommendation order', () => {
  const count = { ...candidate('count', 100, 20), sameRankScore: 100, firstRankScore: 50100 };
  const score = { ...candidate('score', 1000, 0), sameRankScore: 1000, firstRankScore: 51000 };
  const middle = { ...candidate('middle', 2000, 0), sameRankScore: 2000, firstRankScore: 22000 };
  middle.songs[0].samples[0].sections[0].bonuses = [20000, 0];
  const tied = { ...structuredClone(score), id: 'tied' }, candidates = [count, score, middle, tied];
  const ids = rows => rows.map(row => row.candidate.id);
  assert.deepEqual(ids(arenaCandidateOrder(candidates, { mode: 'same' })), ['middle', 'score', 'tied', 'count']);
  assert.deepEqual(ids(arenaCandidateOrder(candidates, { mode: 'first' })), ['score', 'tied', 'count', 'middle']);
  const preview = { mode: 'opponents', songIndex: 0, opponents: new Map([[0, [[{ just: 10, noteScore: 0, perfectCount: 0 }]]]]) };
  const rows = arenaCandidateOrder(candidates, preview);
  assert.deepEqual(rows.map(row => [row.candidate.id, row.score]), [['count', 50100], ['middle', 2000], ['score', 1000], ['tied', 1000]]);
  assert.deepEqual(ids(arenaCandidateOrder(candidates, preview, 'recommendation')), ['count', 'score', 'middle', 'tied']);
  assert.deepEqual(candidates.map(c => c.id), ['count', 'score', 'middle', 'tied']);
});

test('stage view is immutable, distinguishes fallback from ALL and keeps mixed missions', () => {
  const { rules } = fixture({ missions: [1, 2, 3] }), original = structuredClone(rules.tables.LiveMusic);
  const { rules: effective } = applyArenaContext(rules, { ...stage, missions: [3, 0, 1] });
  const song = effective.tables.LiveMusic.find(m => m._id === 100001);
  assert.equal(song._musicType, 99); assert.deepEqual([song._gekisouMission1, song._gekisouMission2, song._gekisouMission3], [3, 2, 1]);
  assert.deepEqual(rules.tables.LiveMusic, original);
  assert.equal(applyArenaContext(rules, { ...stage, musicType: 0 }).rules.tables.LiveMusic[0]._musicType, original[0]._musicType);
});

test('sample ranking rewards reproduce complete scoring for all rank combinations', () => {
  const f = fixture(), rules = applyArenaContext(f.rules, stage).rules;
  for (const m of rules.tables.MemberCard) m._gekisouSkillID = 0;
  const performance = createPerformanceTemplate(rules, f.chart);
  const result = createGekisouSongCalculator(rules, f.chart, { performance }).calculate(f.draft, { includeRankingSamples: true });
  const sample = arenaRankingSample(rules, result.rankingSamples[0], stage.missions, 5);
  for (let a = 1; a <= 5; a++) for (let b = 1; b <= 5; b++) for (let c = 1; c <= 5; c++) {
    const ranks = [a, b, c];
    const actual = createGekisouSongCalculator(rules, f.chart, { performance, scenario: { ranks } }).calculate(f.draft);
    assert.equal(sample.noteScore + sample.sections.reduce((sum, s, i) => sum + s.bonuses[ranks[i] - 1], 0), actual.expectedScore);
  }
  const changed = applyArenaContext(f.rules, { ...stage, musicType: 1 }).rules;
  for (const m of changed.tables.MemberCard) m._gekisouSkillID = 0;
  assert.notEqual(createGekisouSongCalculator(changed, f.chart, { performance }).calculate(f.draft).inputHash, result.inputHash);
});

test('equal COMBO section scores keep distinct peak counts and PERFECT tie-breaks', () => {
  const { rules } = fixture({ missions: [1, 1, 1] });
  const cache = [new Map()];
  const sample = (combo, perfectCount) => arenaRankingSample(rules, { noteScore: 1000,
    sections: [{ index: 1, missionType: 1, noteScore: 500, combo, perfectCount, just: 0, luckPoints: 0 }]
  }, [1, 1, 1], 5, cache).sections[0];
  const first = sample(30, 18), stronger = sample(31, 18), tied = sample(31, 19);
  assert.deepEqual([first, stronger, tied].map(s => [s.combo, s.perfectCount]), [[30, 18], [31, 18], [31, 19]]);
  assert.ok(sectionRegret(first, stronger).loss > 0);
  assert.ok(sectionRegret(stronger, tied).loss > 0);
});

test('a required arena member compares actual leader bonuses after matching', async () => {
  const { rules: source, chart } = fixture({ missions: [3, 3, 3], copies: 0 });
  const { rules } = applyArenaContext(source, stage), t = rules.tables;
  t.GekisouSkill.push({ _id: 991, _gekisouMissionType: 3 });
  t.MemberCard[0]._gekisouSkillID = 991;
  t.MemberCard.push({ ...t.MemberCard[0], _id: 91, _performancePowerMax: 10, _technicPowerMax: 10, _visualPowerMax: 10 });
  // Member 2 gets 60% per matching character, capped at two. Only one
  // can be present, so member 3's fixed 80% beats the apparent 120%.
  t.SkillTarget.push({ _id: 990, _skillTargetType: 3, _characterID: 1 });
  t.SkillCumulativeCondition.push({ _id: 991, _skillCumulativeConditionType: 3000,
    _conditionValues: [1], _conditionTargetIDs: [990], _maxCumulativeCount: 2 });
  t.MemberCard[1]._leaderSkillID = 991;
  t.MemberCard[2]._leaderSkillID = 992;
  t.LeaderSkillEffect.push(
    { _id: 991, _leaderSkillID: 991, _level: 5, _skillEffectType: 1500, _effectValue: 6000, _skillCumulativeConditionID: 991, _skillTargetIDs: [] },
    { _id: 992, _leaderSkillID: 992, _level: 5, _skillEffectType: 1000, _effectValue: 8000, _skillTargetIDs: [] });
  const songs = [{ trackId: chart.trackId, difficulty: chart.difficulty, chart, weight: 1 }];
  const rows = await generateArenaCandidates(rules, null, stage, songs, { cardScope: 'reference' });
  const leaders = rows.filter(r => r.draft.slots.some(s => s.memberCardId === 'member-card-91'))
    .map(r => r.draft.slots[2].memberCardId);
  assert.deepEqual(leaders, ['member-card-91', 'member-card-3']);
});

test('owned growth is preserved, band restriction applies only to members, and search is complete per candidate', async () => {
  const { rules: source, chart } = fixture(), rules = applyArenaContext(source, stage).rules;
  // Add an out-of-band member and make one of the five required supports
  // belong to that other band. Only the member should be excluded.
  rules.tables.MemberCard.push({ ...rules.tables.MemberCard[4], _id: 6, _characterID: 6 });
  rules.tables.SupportCard[4]._characterIDs = [6];
  for (const m of rules.tables.MemberCard) m._gekisouSkillID = 0;
  const manager = createInventoryManager(rules), inventory = manager.empty();
  for (const kind of ['member', 'support']) for (const row of rules.tables[kind === 'member' ? 'MemberCard' : 'SupportCard']) {
    const id = `${kind}-card-${row._id}`; inventory[`${kind}CardIds`].push(id); inventory.growth[id] = manager.preset(id, kind, 'minimum');
  }
  const profile = { inventory, account: { characterRanks: { 1: 3 }, tgwCardRank: 1 } };
  const second = { ...structuredClone(chart), id: 'music-chart-10000203', trackId: 'music-100002' };
  const snapshot = structuredClone(profile), songs = [chart, second].map((chart, i) => ({ trackId: chart.trackId, difficulty: chart.difficulty, weight: i + 1, chart }));
  const generated = await generateArenaCandidates(rules, profile, stage, songs);
  assert.ok(generated.length);
  assert.ok(generated.every(c => c.draft.slots.every(s => s.memberCardId !== 'member-card-6')));
  assert.ok(generated.every(c => c.draft.slots.some(s => s.supportCardId === 'support-card-5')));
  for (const c of generated) for (const slot of c.draft.slots) {
    assert.deepEqual(c.draft.modifiers.growth[slot.memberCardId], inventory.growth[slot.memberCardId]);
    assert.deepEqual(c.draft.modifiers.growth[slot.supportCardId], inventory.growth[slot.supportCardId]);
  }
  const result = await searchArenaTeams({ rules, profile, stage, songs, performanceScenario: { profile: 'ideal' } });
  assert.equal(result.orderCount, 120);
  assert.ok(result.candidates.every(c => c.songs.length === 2 && c.songs.every(s => s.samples.length === 120)));
  assert.deepEqual(profile, snapshot);
  assert.equal(result.poolMode, 'one_difficulty_per_song');
  assert.equal(result.weightMeaning, 'evaluation_importance');
  const fullPool = Array.from({ length: 6 }, (_, i) => {
    const id = 990001 + i;
    rules.tables.LiveMusic.push({ ...rules.tables.LiveMusic.find(m => m._id === 100001), _id: id });
    rules.tables.LiveMusicScore.push({ ...rules.tables.LiveMusicScore.find(m => m._id === 10000103), _id: id * 100 + 3, _liveMusicID: id });
    const copiedChart = { ...structuredClone(chart), id: `music-chart-${id}03`, trackId: `music-${id}` };
    return { trackId: copiedChart.trackId, difficulty: copiedChart.difficulty, weight: i + 1, chart: copiedChart };
  });
  const expanded = await searchArenaTeams({ rules, profile, stage: { ...stage, participantCount: 2 }, songs: fullPool, performanceScenario: { profile: 'ideal' } });
  assert.equal(expanded.songs.length, 6);
  assert.ok(expanded.candidates.every(c => c.songs.length === 6 && c.songs.every(s => s.samples.length === 120)));
  const inherited = await searchArenaTeams({ rules, profile, stage: { ...stage, missions: [0, 0, 0] }, songs, performanceScenario: { profile: 'ideal' } });
  assert.deepEqual(inherited.candidates.map(c => [c.id, c.sameRankScore, c.firstRankScore, c.worstLoss]), result.candidates.map(c => [c.id, c.sameRankScore, c.firstRankScore, c.worstLoss]));
  await assert.rejects(searchArenaTeams({ rules, profile, stage, songs: [songs[0], { ...songs[0], difficulty: 'hard' }] }), /每首歌曲只选一档难度/);
  await assert.rejects(searchArenaTeams({ rules, profile, stage: { ...stage, missions: [1, 3, 3] }, songs }), /混段/);
  await assert.rejects(searchArenaTeams({ rules, profile, stage, songs: [songs[0], { ...songs[0], chart: null, trackId: 'music-unknown' }] }), /谱面/);
});

test('ranking-only evaluation preserves every full replay sample, including non-AP and mixed missions', () => {
  for (const missions of [[3, 3, 3], [1, 2, 3]]) {
    const { rules, chart, draft } = fixture({ missions });
    const performance = createPerformanceTemplate(rules, chart);
    performance.judgements[2].judgement = 1;
    const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
    const full = calculator.calculate(draft, { includeRankingSamples: true });
    assert.deepEqual(calculator.calculateRankingSamples(draft), {
      power: full.power, randomSampling: full.randomSampling, rankingSamples: full.rankingSamples
    });
  }
});

test('parallel evaluation retains every candidate, song and skill-order sample in serial order', async () => {
  const { Worker } = await import('node:worker_threads');
  const { evaluateArenaCandidates } = await import('../src/lib/arena-team-search.mjs');
  const { createArenaCandidateEvaluator } = await import('../src/lib/arena-team-parallel.mjs');
  const { normalizePerformanceScenario } = await import('../../packages/scoring/scoring-rules/performance-scenarios.mjs');
  const { rules, chart, draft } = fixture({ missions: [3, 3, 3] });
  const candidates = Array.from({ length: 3 }, (_, i) => ({ id: `candidate-${i}`, draft: { ...draft,
    slots: [...draft.slots.slice(i), ...draft.slots.slice(0, i)] } }));
  const second = { ...structuredClone(chart), id: 'music-chart-10000203', trackId: 'music-100002' };
  const music = rules.tables.LiveMusic.find(row => row._id === 100002);
  for (let i = 1; i <= 3; i++) music[`_gekisouMission${i}`] = 3;
  const input = { rules, context: stage, candidates, performance: normalizePerformanceScenario({ profile: 'steady' }),
    songs: [chart, second].map(chart => ({ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart })) };
  const createWorker = () => {
    const worker = new Worker(new URL('./fixtures/arena-evaluation-worker.mjs', import.meta.url));
    return { postMessage: data => worker.postMessage(data), terminate: () => worker.terminate(),
      addEventListener: (type, fn) => worker.on(type, type === 'message' ? data => fn({ data }) : fn) };
  };
  for (const mission of [3, 1]) {
    const context = { ...stage, missions: Array(3).fill(mission) };
    const session = createArenaCandidateEvaluator({ size: 4, createWorker });
    const effective = applyArenaContext(rules, context).rules;
    try {
      for (const scorePrecision of mission === 1 ? ['full', 'screen', 'full'] : ['full']) {
        const batch = { ...input, rules: effective, context, mission, scorePrecision,
          candidates: scorePrecision === 'screen' ? candidates.slice(1) : candidates };
        const serial = await evaluateArenaCandidates(batch), progress = [];
        const parallel = await session.evaluate(batch, { onProgress: p => progress.push(p) });
        assert.deepEqual(parallel, serial);
        if (scorePrecision === 'screen') {
          const { scoreComboTeams } = await import('../src/lib/arena-combo-comparison.mjs');
          const rooms = serial.evaluated[0].songs.map(({ samples }) =>
            samples.map(({ sections }) => sections.map(section => [section, section])));
          const compact = await session.evaluate(batch, { screenRooms: rooms });
          const scores = teams => scoreComboTeams(teams, input.songs, rooms).map(({ songs, ...row }) =>
            ({ ...row, songs: songs.map(({ power, contest }) => ({ power, contest })) }));
          assert.deepEqual(scores(compact.evaluated), scores(serial.evaluated));
          for (const team of compact.evaluated) for (const song of team.songs) assert.ok(!('samples' in song));
        }
        assert.equal(progress.at(-1).workers, batch.candidates.length);
        assert.equal(progress.at(-1).completed, batch.candidates.length * input.songs.length);
        assert.ok(progress.every((p, i) => !i || p.completed >= progress[i - 1].completed));
      }
    } finally { session.close(); }
  }
});

function arenaSkillCards(rules) {
  const cards = new Map();
  for (const kind of ['member', 'support']) for (const native of rules.tables[kind === 'member' ? 'MemberCard' : 'SupportCard']) {
    const id = `${kind}-card-${native._id}`, skillId = kind === 'member' ? native._gekisouSkillID : native._gekisouSupportSkillId01;
    const parent = rules.tables[kind === 'member' ? 'GekisouSkill' : 'GekisouSupportSkill'].find(s => s._id === skillId);
    cards.set(id, { id, kind, masterId: native._id, skills: parent ? [{ kind: kind === 'member' ? 'gekisou' : 'gekisou_support',
      slot: kind === 'member' ? 'gekisou' : 'gekisou_support_1', mission: parent._gekisouMissionType,
      levels: [1, 2, 3, 4, 5].map(level => ({ level, summary: `效果等级 ${level}` })) }] : [] });
  }
  return cards;
}

test('team skills use actual member levels and support ranks, and separate inactive missions and durations', async () => {
  const { buildArenaTeamSkills } = await import('../src/lib/arena-team-skills.mjs');
  const { rules, draft } = fixture({ missions: [3, 3, 3] });
  rules.tables.MemberCard[0]._gekisouSkillID = rules.tables.MemberCard[1]._gekisouSkillID = 1;
  rules.tables.MemberCard[2]._gekisouSkillID = rules.tables.GekisouSkill.find(s => s._gekisouMissionType === 2)._id;
  const windowSkill = rules.tables.GekisouSupportSkillEffect.find(e => e._skillEffectType === 4004)._gekisouSupportSkillID;
  rules.tables.SupportCard[0]._gekisouSupportSkillId01 = rules.tables.SupportCard[1]._gekisouSupportSkillId01 = windowSkill;
  draft.modifiers.growth = { 'member-card-1': { gekisouSkillLevel: 1 }, 'member-card-2': { gekisouSkillLevel: 5 },
    'support-card-1': { rank: 1 }, 'support-card-2': { rank: 5 } };
  const cards = arenaSkillCards(rules);
  const skills = buildArenaTeamSkills(rules, draft, cards, [3]);
  assert.equal(skills.byCard.get('member-card-1')[0].summary, '效果等级 1');
  assert.equal(skills.byCard.get('member-card-2')[0].summary, '效果等级 5');
  assert.equal(skills.byCard.get('member-card-3')[0].active, false);
  assert.equal(skills.byCard.get('support-card-1')[0].level, 1);
  assert.equal(skills.byCard.get('support-card-2')[0].level, 5);
  assert.ok(skills.groups.every(g => g.mission === 3));
  const count = skills.groups.find(g => g.role === '计数');
  assert.equal(count.sources.length, 2);
  assert.equal(count.entries.length, 2, 'different durations must not be added into a whole-section bonus');
});


test('compact JUST summaries retain level caps, paired-band branches, conversion selectors and separate budgets', async () => {
  const { buildArenaTeamSkills } = await import('../src/lib/arena-team-skills.mjs');
  const { rules, draft } = fixture({ missions: [3, 3, 3] });
  rules.tables.MemberCard[0]._gekisouSkillID = 11;
  rules.tables.MemberCard[1]._gekisouSkillID = 16;
  rules.tables.MemberCard[2]._gekisouSkillID = 19;
  rules.tables.SupportCard[0]._gekisouSupportSkillId01 = 76;
  draft.modifiers.growth = { 'member-card-1': { gekisouSkillLevel: 3 }, 'member-card-2': { gekisouSkillLevel: 5 },
    'support-card-1': { rank: 5 } };
  const cards = arenaSkillCards(rules), build = () => buildArenaTeamSkills(rules, draft, cards, [3]);
  const first = build();
  assert.equal(first.byCard.get('member-card-1')[0].compactSummary, '每 4 次 JUST，额外计数 +1（最多 +5）');
  assert.equal(first.byCard.get('member-card-1')[0].summary, '效果等级 3', 'native text remains available');
  assert.equal(first.byCard.get('member-card-3')[0].compactSummary, '', 'inactive COMBO is not presented as a JUST effect');
  const life = first.byCard.get('member-card-2')[0].compactSummary;
  assert.match(life, /入段 LIFE < 700：每次 JUST 额外 \+1/);
  assert.match(life, /入段 LIFE ≥ 700：每次 JUST 额外 \+3/);
  assert.equal(first.byCard.get('support-card-1')[0].compactSummary,
    '每 30 次 PERFECT，下 1 次 PERFECT～MISS → JUST；每段最多 4 轮');
  const character = rules.tables.Character.find(c => c._id === rules.tables.MemberCard[0]._characterID);
  rules.tables.MemberCard[0]._characterID = rules.tables.Character.find(c => c._bandID !== character._bandID)._id;
  assert.match(build().byCard.get('support-card-1')[0].compactSummary, /^每 50 次 PERFECT/);
  for (const e of rules.tables.GekisouSupportSkillEffect.filter(e => e._gekisouSupportSkillID === 76)) {
    e._effectExecuteLimitResetConditionGroup = 0; e._effectLimitCount = 2;
  }
  assert.equal(build().byCard.get('support-card-1')[0].compactSummary,
    '每 50 次 PERFECT，下 2 次 PERFECT～MISS → JUST；整曲最多 4 轮');
  const trigger = rules.tables.GekisouSkillEffect.find(e => e._gekisouSkillID === 11 && e._level === 3)._skillTriggerConditionGroup;
  const branch = rules.tables.SkillConditionSet.find(s => s._group === trigger);
  rules.tables.SkillConditionSet.push({ ...branch, _id: 999999 });
  assert.equal(build().byCard.get('member-card-1')[0].compactSummary, '效果等级 3', 'a template cannot flatten an unhandled OR program');
});

test('COMBO stage searches the band, previews combo and reproduces each rank bonus',async()=>{
  const {calculateArenaTeamReplay}=await import('../src/lib/arena-team-replay.mjs');
  const missions=[1,1,1], {rules,chart}=fixture({missions,copies:0});
  for(const member of rules.tables.MemberCard)member._gekisouSkillID=4;
  const song={trackId:chart.trackId,difficulty:chart.difficulty,weight:1,chart};
  const input={rules,stage:{...stage,missions},performanceScenario:{profile:'ideal'},cardScope:'reference'};
  const result=await searchArenaTeams({...input,songs:[song],skillPreferences:{limits:{member:{window:{min:5}}}}});
  const {draft,songs}=result.candidates[0],samples=songs[0].samples;
  assert.equal(samples.length,120);
  assert.ok(samples[0].sections.every(s=>s.missionType===1&&s.combo>0));
  const preview=arenaSongPreview(songs[0],{rank:2});
  assert.ok(preview.sections[0].combo>0);
  const {replay}=calculateArenaTeamReplay({...input,song,songIndex:0,draft,ranks:[2,2,2]});
  assert.equal(replay.score,samples[0].sections.reduce((n,s)=>n+s.bonuses[1],samples[0].noteScore));
});

test('every sampled skill order matches full scoring across section boundaries and delayed inputs', () => {
  for (const mission of [3, 1]) {
    const { rules, chart, draft } = fixture({ missions: Array(3).fill(mission) });
    const t = rules.tables;
    t.MemberCard.forEach((row, i) => { row._liveSkillID = i + 1; });
    for (const row of t.LiveSkillEffect) row._effectValue = 13000 + row._id % 7 * 123;
    t.SupportCard[0]._supportSkillId01 = t.SupportSkillEffect.find(e => e._skillEffectType === 3001)._supportSkillID;
    t.SupportCard[1]._supportSkillId01 = t.SupportSkillEffect.find(e => e._skillEffectType === 12006 && e._effectValue === 5)._supportSkillID;
    if (mission === 3) t.SupportCard[2]._gekisouSupportSkillId01 = t.GekisouSupportSkillEffect.find(e => e._skillEffectType === 4004)._gekisouSupportSkillID;
    chart.notes = Array.from({ length: 89 }, (_, i) => ({ ...chart.notes[0], id: 'tap-' + i, tick: 500 + i * 137 }));
    for (const variant of ['ordered', 'late', 'conversion']) {
      const performance = createPerformanceTemplate(rules, chart);
      for (const [i, note] of performance.judgements.entries()) {
        if (mission === 3 && i % 6 < 3) note.judgement = 6;
        if (variant === 'late' && i % 7 === 0) note.inputFrame += 25;
        if (variant === 'conversion' && i % 4 === 0) note.judgement = 4;
      }
      const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled' });
      const full = calculator.calculate(draft, { includeRankingSamples: true });
      assert.equal(full.rankingSamples.length, 120);
      assert.ok(new Set(full.rankingSamples.map(r => r.noteScore)).size > 1);
      assert.deepEqual(calculator.calculateRankingSamples(draft).rankingSamples, full.rankingSamples, mission + ' ' + variant);
    }
  }
});

test('JUST keeps the earliest tied rival even when a later bound is larger', () => {
  const songs = [{ weight: 1 }];
  const team = (id, bonuses) => ({ id, songs: [{ samples: bonuses.map(row =>
    ({ noteScore: 100, sections: [section(10, row)] })) }] });
  const a = team('a', [[40, 10], [40, 10]]);
  const b = team('b', [[60, 30], [40, 10]]);
  // Same mission tuple forces equal ranks. C has much more spread across
  // orders but its exact average gain over A is still only ten points.
  const c = team('c', [[60, 0], [0, 10]]);
  const expected = { songIndex: 0, meanLoss: 10, worstSample: { sampleIndex: 0, delta: 20, ranks: [[1, 1]] } };
  const cache = new WeakMap();
  const prior = extendArenaRanking([], [a, b], songs, cache);
  for (const ranked of [rankArenaCandidates([a, b, c], songs), extendArenaRanking(prior, [c], songs, cache)]) {
    const left = ranked.find(t => t.id === 'a');
    assert.equal(left.alternativeId, 'b');
    assert.deepEqual(left.witness, [expected]);
  }
});

test('both loss directions and first tied witness match exhaustive rank pairs with nonmonotone bonuses', () => {
  const songs = [{ weight: 3 }, { weight: 2 }];
  const teams = Array.from({ length: 6 }, (_, x) => ({
    id: String(x), songs: songs.map((_, s) => ({ samples: Array.from({ length: 5 }, (_, i) => ({
      noteScore: 100 + x * i,
      sections: [0, 1, 2].map(j => section((x + i * s + j) % 3, [20 + x, 25 - x, 11, 11, 0], 100 + (x % 2)))
    })) }))
  }));
  // The first song repeats every section. The second revisits its tuples
  // after two intervening orders. Both still have distinct full-song scores.
  for (const { songs: [steady, changing] } of teams) {
    for (const sample of steady.samples) sample.sections = steady.samples[0].sections;
    changing.samples[3].sections = changing.samples[0].sections;
    changing.samples[4].sections = changing.samples[1].sections;
  }
  for (const team of rankArenaCandidates(teams, songs)) {
    let worstLoss = 0, alternativeId = team.id, witness = [];
    for (const other of teams) {
      if (team.id === other.id) continue;
      const rows = team.songs.map((row, s) => {
        const samples = row.samples.map((a, i) => {
          const b = other.songs[s].samples[i];
          const regrets = a.sections.map((u, j) => sectionRegret(u, b.sections[j]));
          return { sampleIndex: i, delta: b.noteScore - a.noteScore + regrets.reduce((n, r) => n + r.loss, 0),
            ranks: regrets.map(r => r.ranks) };
        });
        return { songIndex: s, meanLoss: samples.reduce((n, r) => n + r.delta, 0) / samples.length,
          worstSample: samples.reduce((a, b) => b.delta > a.delta ? b : a) };
      });
      const loss = rows.reduce((sum, row, i) => sum + row.meanLoss * songs[i].weight / 5, 0);
      if (loss > worstLoss) { worstLoss = loss; alternativeId = other.id; witness = rows; }
    }
    assert.deepEqual([team.worstLoss, team.alternativeId, team.witness], [worstLoss, alternativeId, witness]);
  }
});

test('COMBO shuffles whole opponent replays within each operation and matches screen order indices', async () => {
  const { comboReference, screenComboSeeds } = await import('../src/lib/arena-combo-comparison.mjs');
  const { skillOrdersFor } = await import('../../packages/scoring/scoring-rules/skill-order-sampling.mjs');
  const songs = [{ weight: 1 }];
  const make = i => ({ noteScore: i, sections: [1, 2, 3].map(index =>
    ({ index, combo: i, noteScore: i, perfectCount: 1, bonuses: [10, 0] })) });
  const samples = Array.from({ length: 240 }, (_, i) => make(i));
  const team = { id: 'one', draft: { slots: [] }, songs: [{ samples }] };
  const { rooms } = comboReference([team], songs, 1, 42);
  for (const start of [0, 120]) {
    const block = rooms[0].slice(start, start + 120);
    assert.deepEqual(block.map(row => row[0][0].combo).sort((a, b) => a - b), samples.slice(start, start + 120).map(s => s.noteScore));
    assert.ok(block.every(row => row.every(([section]) => section.combo === row[0][0].combo)));
  }
  const full = skillOrdersFor('full').map(order => order.join());
  const indices = [0, 120].flatMap(start => skillOrdersFor('screen').map(order => start + full.indexOf(order.join())));
  const expected = indices.reduce((sum, i) => sum + i + (i >= rooms[0][i][0][0].combo ? 30 : 0), 0) / indices.length;
  assert.equal(screenComboSeeds([team], songs, rooms)[0].comboScore, expected);
});

test('COMBO settles dense section ranks before weighing total score against count gains', async () => {
  const { scoreComboTeams, summarizeComboPool } = await import('../src/lib/arena-combo-comparison.mjs');
  const songs = [{ weight: 1 }], opponent = { combo: 100, noteScore: 100, perfectCount: 20 };
  const rooms = [[[0, 1, 2].map(() => [opponent, opponent])]];
  const team = (id, noteScore, combo, points, perfectCount = 20) => ({ id, songs: [{ samples: [{ noteScore,
    sections: [1, 2, 3].map(index => ({ index, combo, noteScore: points, perfectCount, bonuses: [100, 20, 0] })) }] }] });
  const teams = scoreComboTeams([
    team('count', 1000, 101, 50), team('power', 1100, 99, 200), team('exceptional', 1300, 99, 200),
    team('tie', 900, 100, 100), team('perfect', 900, 100, 100, 19), team('section', 900, 100, 99, 21)
  ], songs, rooms);
  summarizeComboPool(teams, songs, rooms);
  assert.deepEqual(songs[0].opponentPeaks, [100, 100, 100]);
  assert.deepEqual(teams.map(c => [c.id, c.comboScore]), [
    ['exceptional', 1360], ['count', 1300], ['tie', 1200], ['power', 1160], ['perfect', 960], ['section', 960]
  ]);
  assert.deepEqual(songs[0].comboPeaks, [101, 101, 101]);
  assert.equal(teams[2].songs[0].contest.sections[0].firsts, 1);
  assert.deepEqual(arenaCandidateOrder(teams, { mode: 'combo' }).map(c => c.score), teams.map(c => c.comboScore));
});

test('COMBO recommendation, opponent preview and card replay use the same song, sample and peak counts', async () => {
  const { calculateArenaTeamReplay } = await import('../src/lib/arena-team-replay.mjs');
  const { rules, chart } = fixture({ missions: [1, 1, 1] });
  rules.tables.MemberCard[0]._gekisouSkillID = 19;
  rules.tables.SupportCard[0]._gekisouSupportSkillId01 = 16;
  rules.tables.SupportCard[1]._gekisouSupportSkillId01 = 86;
  const second = { ...chart, id: 'music-chart-10000203', trackId: 'music-100002' };
  const music = rules.tables.LiveMusic.find(row => row._id === 100002);
  music._gekisouMission2 = 1;
  const songs = [chart, second].map((chart, i) => ({ trackId: chart.trackId, difficulty: chart.difficulty, weight: i + 1, chart }));
  const input = { rules, songs, stage: { ...stage, missions: [1, 0, 1], participantCount: 2 }, cardScope: 'reference',
    skillPreferences: { preference: 'window', limits: { member: { window: { min: 5 } } } },
    performanceScenario: { profile: 'steady', samples: 3, missRate: .1 } };
  const report = await searchArenaTeams(input);
  assert.equal(report.skillPreferences.preference, 'none');
  assert.equal(report.omitted.length, 0);
  assert.ok(report.candidates.length);
  const winner = report.candidates[0];
  assert.deepEqual(winner.songs.map(row => row.samples.length), [360, 360]);
  assert.ok(winner.songs.every(row => row.samples.every(s => s.sections.every(section => section.missionType === 1))));
  const sampleIndex = 137, row = winner.songs[1], sample = row.samples[sampleIndex];
  assert.ok(sample.sections.some(s => s.combo > 1));
  assert.equal(report.method, 'combo_reference_score');
  const reference = report.comboReference.rooms[1][sampleIndex];
  const referenceReplay = calculateArenaTeamReplay({ ...input, song: songs[1],
    songIndex: 1, sampleIndex, draft: winner.draft, opponents: reference });
  assert.equal(referenceReplay.replay.score, arenaSongPreview({ samples: [sample] }, { opponents: reference }).score);
  const locked = await searchArenaTeams({ ...input, fixedTeam: true, comparisonTeam: winner });
  assert.deepEqual(locked.comboReference, report.comboReference);
  assert.equal(locked.candidates[0].comboScore, winner.comboScore);
  const opponents = sample.sections.map(({ combo }, i) => [{ combo: combo + (i === 1 ? 1 : 0), noteScore: 0, perfectCount: 0 }]);
  const preview = arenaSongPreview({ samples: [sample] }, { opponents });
  assert.deepEqual(preview.sections.map(s => s.minRank), [1, 2, 1]);
  const replay = calculateArenaTeamReplay({ ...input, song: songs[1],
    songIndex: 1, sampleIndex, draft: winner.draft, opponents });
  assert.equal(replay.replay.score, preview.score);
  assert.deepEqual(replay.replay.skillPlayback.variants[0].sections.map(s => s.combo), preview.sections.map(s => s.combo));
  assert.equal(replay.contributions.length, 10);
  music._gekisouMission2 = 3;
  await assert.rejects(searchArenaTeams(input), /混段/);
  assert.throws(() => calculateArenaTeamReplay({ ...input, song: songs[1], songIndex: 1, draft: winner.draft, opponents }), /混段/);
  music._gekisouMission1 = music._gekisouMission3 = 3;
  await assert.rejects(searchArenaTeams({ ...input, stage: { ...stage, missions: [0, 0, 0] } }), /曲池/);
});

test('COMBO summaries separate current thresholds and LIFE tiers from protection, conversion and score caps', async () => {
  const { buildArenaTeamSkills } = await import('../src/lib/arena-team-skills.mjs');
  const { rules, draft } = fixture();
  rules.tables.MemberCard[0]._gekisouSkillID = 13;
  rules.tables.MemberCard[1]._gekisouSkillID = 19;
  for (const [i, id] of [16, 56, 86].entries()) rules.tables.SupportCard[i]._gekisouSupportSkillId01 = id;
  draft.modifiers.growth = Object.fromEntries(draft.slots.flatMap(s => [
    [s.memberCardId, { gekisouSkillLevel: 5 }], [s.supportCardId, { rank: 5 }]
  ]));
  const { byCard } = buildArenaTeamSkills(rules, draft, arenaSkillCards(rules), [1]);
  const summary = id => byCard.get(id)[0].compactSummary;
  assert.match(summary('member-card-1'), /当前 COMBO ≥ 25 时，每次额外 \+5/);
  assert.match(summary('member-card-2'), /LIFE < 700 时，每次额外 \+2/);
  assert.match(summary('member-card-2'), /LIFE ≥ 700 时，每次额外 \+4/);
  assert.match(summary('support-card-1'), /10 COMBO 得分 \+4%（最多 \+20%）/);
  assert.match(summary('support-card-2'), /GOOD／GREAT → PERFECT（最多 7 次）/);
  assert.match(summary('support-card-3'), /MISS／BAD 不中断任务 COMBO（最多 3 次）/);
});

test('owned COMBO teams face full-growth count specialists even when the skill is unowned', async () => {
  const { rules, chart, draft } = fixture({ missions: [1, 1, 1], copies: 0 });
  const manager = createInventoryManager(rules), inventory = manager.empty();
  for (const slot of draft.slots) for (const kind of ['member', 'support']) {
    const id = slot[kind + 'CardId'];
    inventory[kind + 'CardIds'].push(id);
    inventory.growth[id] = manager.preset(id, kind, 'minimum');
  }
  rules.tables.MemberCard.push({ ...rules.tables.MemberCard[0], _id: 6, _gekisouSkillID: 19 });
  const result = await searchArenaTeams({ rules, profile: { inventory }, stage: { ...stage, missions: [1, 1, 1] },
    fixedTeam: true, comparisonTeam: { draft }, performanceScenario: { profile: 'ideal' },
    songs: [{ trackId: chart.trackId, difficulty: chart.difficulty, chart, weight: 1 }] });
  assert.ok(result.comboReference.teams.every(t => t.slots.some(slot => slot.memberCardId === 'member-card-6')));
  assert.ok(result.candidates[0].songs[0].contest.sections.some(s => s.minRank > 1));
});

test('COMBO refinement finds the best captain and skill extension pairing in a small exhaustive pool', async () => {
  const { evaluateArenaCandidates } = await import('../src/lib/arena-team-search.mjs');
  const { rules, chart } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  // Four interchangeable supports and one duration extension. Power alone
  // always pairs the extension with the captain, missing a better assignment.
  t.MemberCard[0]._gekisouSkillID = 19;
  t.MemberCard[1]._liveSkillID = 2;
  t.SupportCard = t.SupportCard.map(({ _id }) => ({ ...t.SupportCard[0], _id }));
  t.SupportCard[0]._supportSkillId01 = 1;
  for (const e of t.SupportSkillEffect.filter(e => e._supportSkillID === 1)) {
    e._skillConditionGroup = 0;
    e._effectValue = 4000;
  }
  for (const e of t.LiveSkillEffect.filter(e => e._liveSkillID === 2)) e._effectValue = 5000;
  const combo = { ...stage, missions: [1, 1, 1] };
  const second = { ...chart, id: 'music-chart-10000203', trackId: 'music-100002' };
  const songs = [chart, second].map((chart, i) => ({ trackId: chart.trackId, difficulty: chart.difficulty, chart, weight: i + 1 }));
  const effective = applyArenaContext(rules, combo).rules;
  const seeds = await generateArenaCandidates(effective, null, combo, songs, { cardScope: 'reference' });
  const report = await searchArenaTeams({ rules, stage: combo, songs, cardScope: 'reference', performanceScenario: { profile: 'ideal' } });
  const recipient = draft => draft.slots.find(s => s.supportCardId === 'support-card-1');
  assert.equal(new Set(seeds.map(c => c.draft.slots[2].memberCardId)).size, 5);
  assert.ok(seeds.every(c => recipient(c.draft) === c.draft.slots[2]));
  const candidates = seeds.flatMap(c => c.draft.slots.map((slot, i) => {
    const draft = structuredClone(c.draft);
    recipient(draft).supportCardId = slot.supportCardId;
    draft.slots[i].supportCardId = 'support-card-1';
    return { id: [draft.slots[2].memberCardId, slot.memberCardId].join('/'), draft };
  }));
  const { evaluated } = await evaluateArenaCandidates({ rules: effective, context: combo, songs, performance: report.performance, candidates });
  assert.equal(evaluated.length, 25);
  const score = c => c.songs.reduce((total, row, s) => total + songs[s].weight / 3 *
    row.samples.reduce((sum, sample, i) => sum + arenaSongPreview({ samples: [sample] },
      { opponents: report.comboReference.rooms[s][i] }).score, 0) / row.samples.length, 0);
  const best = Math.max(...evaluated.map(score)), winner = report.candidates[0];
  assert.equal(recipient(winner.draft).memberCardId, 'member-card-2');
  assert.notEqual(recipient(winner.draft), winner.draft.slots[2]);
  assert.ok(Math.abs(winner.comboScore - best) < 1e-6);
  assert.equal(winner.worstLoss, 0);
  assert.ok(report.refinement.rescored > 0);
  assert.ok(report.candidates.every(c => c.songs.every(s => s.samples.length === 120)));
});

test('weighted COMBO regret and witnesses agree with enumeration of every legal rank pair', () => {
  for (let players = 2; players <= 5; players++) {
    const songs = [{ weight: 1 }, { weight: 3 }, { weight: 2 }];
    const teams = Array.from({ length: 7 }, (_, t) => ({ id: String(t), songs: songs.map((_, s) => ({
      samples: Array.from({ length: 4 }, (_, i) => ({
        noteScore: 1000 + (3 * t + i + s) % 8,
        sections: [1, 2, 3].map(index => {
          const noteScore = 100 + (t * index + i + s) % 3;
          return { missionType: 1, index, combo: (t * s + i + index) % 3, noteScore, perfectCount: (t + i) % 2,
            bonuses: [250, 190, 160, 100, 100].slice(0, players).map(p => Math.floor(noteScore * p / 100)) };
        })
      }))
    })) }));
    function enumerate(a, b) {
      const cmp = a.combo - b.combo || a.noteScore - b.noteScore || a.perfectCount - b.perfectCount;
      const options = [];
      for (let x = 1; x <= players; x++) for (let y = 1; y <= players; y++) {
        if (x === y || Math.sign(y - x) === Math.sign(cmp))
          options.push({ ranks: [x, y], loss: b.bonuses[y - 1] - a.bonuses[x - 1] });
      }
      return options.sort((x, y) => y.loss - x.loss)[0];
    }
    const ranked = rankArenaCandidates(teams, songs);
    const prior = rankArenaCandidates(teams.slice(0, 4), songs);
    const expanded = extendArenaRanking(prior, teams.slice(4), songs);
    const scores = list => list.map(c => [c.id, c.worstLoss, c.sameRankScore, c.firstRankScore]);
    assert.deepEqual(scores(expanded), scores(ranked));
    for (const a of expanded) {
      const comparisons = teams.map(b => {
        const rows = a.songs.map((row, s) => row.samples.map((sample, i) => {
          const other = b.songs[s].samples[i];
          const sections = sample.sections.map((section, j) => enumerate(section, other.sections[j]));
          return { sampleIndex: i, delta: other.noteScore - sample.noteScore + sections.reduce((n, v) => n + v.loss, 0),
            ranks: sections.map(v => v.ranks) };
        }));
        const loss = rows.reduce((sum, row, s) => sum + songs[s].weight * row.reduce((n, x) => n + x.delta, 0), 0) / 24;
        return { id: b.id, rows, loss };
      });
      assert.ok(Math.abs(a.worstLoss - Math.max(...comparisons.map(c => c.loss))) < 1e-9);
      const rival = comparisons.find(c => c.id === a.alternativeId);
      assert.ok(Math.abs(a.worstLoss - rival.loss) < 1e-9);
      assert.deepEqual(a.witness.map(w => w.worstSample), a.worstLoss ? rival.rows.map(row => row.sort((x, y) => y.delta - x.delta)[0]) : []);
    }
  }
});

test('owned COMBO replacements retain growth and band restrictions across all five bands and both songs', async () => {
  const { evaluateArenaCandidates } = await import('../src/lib/arena-team-search.mjs');
  const { skillOrdersFor } = await import('../../packages/scoring/scoring-rules/skill-order-sampling.mjs');
  const full = skillOrdersFor('full');
  const indices = skillOrdersFor('screen').map(order => full.findIndex(row => String(row) === String(order)));
  const { rules, chart } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6 });
  const second = { ...chart, id: 'music-chart-10000203', trackId: 'music-100002' };
  const songs = [chart, second].map((chart, i) => ({ trackId: chart.trackId, difficulty: chart.difficulty, chart, weight: i + 1 }));
  for (const bandId of [1, 2, 3, 4, 5]) {
    const characters = t.Character.filter(c => c._bandID === bandId).map(c => c._id);
    t.MemberCard = t.MemberCard.slice(0, 5).map((c, i) => ({ ...c, _characterID: characters[i] }));
    // A captain seed can already include one replacement. Give each other
    // character an alternative too, so there are unseeded member changes.
    t.MemberCard.push(...t.MemberCard.map(c => ({ ...c, _id: c._id + 5 })),
      { ...t.MemberCard[0], _id: 11, _characterID: t.Character.find(c => c._bandID !== bandId)._id });
    const manager = createInventoryManager(rules), inventory = manager.empty();
    for (const kind of ['member', 'support']) for (const row of kind === 'member' ? t.MemberCard : t.SupportCard) {
      const id = `${kind}-card-${row._id}`;
      inventory[`${kind}CardIds`].push(id);
      inventory.growth[id] = manager.preset(id, kind, row._id === 6 ? 'maximum' : 'minimum');
    }
    const screened = new Map();
    const samples = bandId === 1 ? 3 : 1;
    const report = await searchArenaTeams({ rules, profile: { inventory }, songs,
      stage: { ...stage, bandId, missions: [1, 1, 1] }, performanceScenario: { profile: 'steady', missRate: .1, samples } },
    { evaluateCandidates: async task => {
      const result = await evaluateArenaCandidates(task);
      if (task.scorePrecision === 'screen') for (const c of result.evaluated) screened.set(c.id, c);
      return result;
    } });
    assert.equal(report.omitted.length, 0);
    assert.ok([...screened.values()].some(c => c.name === '成员替换'));
    assert.ok([...screened.values()].some(c => c.name === '留影替换'));
    for (const { draft } of screened.values()) {
      assert.equal(new Set(draft.slots.map(s => s.supportCardId)).size, 5);
      assert.equal(Object.keys(draft.modifiers.growth).length, 10);
      for (const { memberCardId, supportCardId } of draft.slots) {
        assert.notEqual(memberCardId, 'member-card-11');
        assert.deepEqual(draft.modifiers.growth[memberCardId], inventory.growth[memberCardId]);
        assert.deepEqual(draft.modifiers.growth[supportCardId], inventory.growth[supportCardId]);
      }
    }
    // Even when multiple successive improvements change the winner, the
    // search must have tried every single support change around the last one.
    const key = slots => slots.map(s => [s.memberCardId, s.supportCardId].join('/')).join(',');
    const tried = new Set([...report.candidates, ...screened.values()].map(c => key(c.draft.slots)));
    const slots = report.candidates[0].draft.slots;
    const unused = inventory.supportCardIds.find(id => !slots.some(s => s.supportCardId === id));
    for (const [i, slot] of slots.entries()) {
      assert.ok(tried.has(key(slots.with(i, { ...slot, supportCardId: unused }))));
    }
    for (const order of full) {
      const permutation = slots.map((slot, i) => ({ ...slot, supportCardId: slots[order[i]].supportCardId }));
      assert.ok(tried.has(key(permutation)));
    }
    const rescored = report.candidates.filter(c => screened.has(c.id));
    assert.equal(rescored.length, report.refinement.rescored);
    for (const c of rescored) for (const [i, song] of c.songs.entries()) {
      assert.equal(song.samples.length, samples * 120);
      const expected = Array.from({ length: samples }, (_, n) => indices.map(j => song.samples[120 * n + j])).flat();
      assert.deepEqual(screened.get(c.id).songs[i].samples, expected);
    }
  }
});

test('a weaker member and a duration support can win only when substituted together', async () => {
  const { rules, chart } = fixture({ missions: [1, 1, 1], copies: 0 });
  const t = rules.tables;
  const weak = { _performancePowerMax: 1, _technicPowerMax: 1, _visualPowerMax: 1 };
  t.MemberCard.push({ ...t.MemberCard[0], _id: 6, _liveSkillID: 2, ...weak });
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6, _supportSkillId01: 1, ...weak });
  for (const e of t.SupportSkillEffect.filter(e => e._supportSkillID === 1)) {
    e._skillConditionGroup = 0;
    e._effectValue = 6000;
  }
  for (const e of t.LiveSkillEffect.filter(e => e._liveSkillID === 2)) {
    e._activationTimeSecond = 1;
    e._effectValue = 20000;
  }
  const second = { ...chart, id: 'music-chart-10000203', trackId: 'music-100002' };
  const songs = [chart, second].map((chart, i) => ({ trackId: chart.trackId, difficulty: chart.difficulty, chart, weight: i + 1 }));
  const report = await searchArenaTeams({ rules, stage: { ...stage, missions: [1, 1, 1] }, songs,
    cardScope: 'reference', performanceScenario: { profile: 'ideal' } });
  const [winner] = report.candidates;
  const enhanced = c => c.draft.slots.some(s => s.memberCardId === 'member-card-6' && s.supportCardId === 'support-card-6');
  assert.ok(enhanced(winner));
  assert.equal(winner.name, '成员与留影同时替换');
  assert.ok(winner.worstLoss < report.candidates.find(c => !enhanced(c)).worstLoss);
  assert.ok(report.refinement.combined > 0);
  assert.ok(report.refinement.reconsidered > 0);
  assert.ok(report.candidates.every(c => c.songs.every(s => s.samples.length === 120)));
});

test('COMBO rechecks the 20th screened alternative on orders absent from both balanced halves', async () => {
  const { skillOrdersFor } = await import('../../packages/scoring/scoring-rules/skill-order-sampling.mjs');
  const { rules, chart } = fixture({ missions: [1, 1, 1], copies: 0 });
  for (let id = 6; id <= 10; id++) rules.tables.SupportCard.push({ ...rules.tables.SupportCard[0], _id: id });
  const songs = [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }];
  const screen = new Set(skillOrdersFor('screen').map(order => order.join()));
  // Controlled order-dependent scores isolate the admission decision. A
  // second pass over either half of the same ten orders cannot recover #20.
  const positions = new Map();
  let target;
  const report = await searchArenaTeams({ rules, stage: { ...stage, missions: [1, 1, 1] }, songs,
    performanceScenario: { profile: 'ideal' }, cardScope: 'reference' }, {
    async evaluateCandidates({ candidates, scorePrecision }) {
      const orders = skillOrdersFor(scorePrecision);
      if (!target && scorePrecision === 'screen') {
        const sorted = candidates.slice().sort((a, b) => a.name.localeCompare(b.name));
        sorted.forEach((c, i) => positions.set(c.id, i + 1));
        target = sorted[19].id;
      }
      return { omitted: [], evaluated: candidates.map(c => ({ ...c, songs: [{ samples: orders.map(order => ({
        noteScore: c.id === target && !screen.has(order.join()) ? 2000 : 1000 - (positions.get(c.id) ?? 0),
        sections: [1, 2, 3].map(index => ({ index, missionType: 1, combo: 1, noteScore: 1, perfectCount: 1, bonuses: [2, 1] }))
      })) }] })) };
    }
  });
  assert.equal(report.candidates[0].id, target);
  assert.equal(report.candidates[0].songs[0].samples.length, 120);
  assert.equal(report.candidates[0].worstLoss, 0);
});
