import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';
import { createInventoryManager } from '../src/lib/inventory-manager.mjs';
import { searchArenaTeams } from '../src/lib/arena-team-search.mjs';
import { createArenaLuckSearch } from '../src/lib/arena-luck-search.mjs';
import { createLuckCandidateSource } from '../src/lib/arena-luck-candidates.mjs';
import { createLuckEvaluator, luckSamplePlan, unpackLuckSamples } from '../src/lib/arena-luck-evaluator.mjs';
import { luckSectionEnvelope, rankLuckCandidates, createLuckCandidateRanker } from '../../packages/scoring/scoring-rules/arena-luck-comparison.mjs';
import { createGekisouSongCalculator } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { createPerformanceScenario, normalizePerformanceScenario } from '../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { skillOrdersFor } from '../../packages/scoring/scoring-rules/skill-order-sampling.mjs';
import { arenaRankingSample } from '../../packages/scoring/scoring-rules/arena-comparison.mjs';
import { createArenaLuckWorkers } from '../src/lib/arena-team-parallel.mjs';
import { arenaSongPreview } from '../src/lib/arena-team-preview.mjs';

function input() {
  const { rules, chart } = fixture({ missions: [2, 2, 2] });
  // The reference opponent bank exercises every published skill level. The
  // authored damage fixture normally defines only level 1 for its own tests.
  const effects = rules.tables.GekisouSkillEffect.filter(row => row._gekisouSkillID === 900004);
  for (let level = 2; level <= 5; level++) rules.tables.GekisouSkillEffect.push(...effects.map(row => ({ ...row, _id: row._id + level * 10, _level: level })));
  const manager = createInventoryManager(rules), inventory = manager.empty();
  for (const kind of ['member', 'support']) for (const card of rules.tables[kind === 'member' ? 'MemberCard' : 'SupportCard']) {
    const id = `${kind}-card-${card._id}`; inventory[`${kind}CardIds`].push(id); inventory.growth[id] = manager.preset(id, kind, 'minimum');
  }
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  return { rules, sourceRules: rules, context, stage: context, profile: { inventory, account: {} },
    songs: [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }],
    performance: normalizePerformanceScenario({ profile: 'steady', samples: 3 }) };
}

test('fixed stage evaluation preserves all five pairs without exploring replacements',async()=>{
  for(const mission of [1,2,3]){
    const data=input();
    data.stage.missions=[mission,mission,mission];
    const slots=[2,4,1,3,5].map(i=>({memberCardId:'member-card-'+i,supportCardId:'support-card-'+(6-i)}));
    const args={...data,performanceScenario:data.performance,fixedTeam:true};
    await assert.rejects(searchArenaTeams(args),/选择/);
    const comparisonTeam={id:'original',name:'原队',draft:{slots}};
    const report=await searchArenaTeams({...args,comparisonTeam});
    assert.equal(report.fixedTeam,true);
    assert.equal(report.refinement,undefined);
    assert.equal(report.candidates.length,1);
    assert.deepEqual(report.candidates[0].draft.slots,slots);
    comparisonTeam.draft.slots=slots.map(s=>({...s,memberCardId:'member-card-99'}));
    await assert.rejects(searchArenaTeams({...args,comparisonTeam}),/自配队/);
  }
});

test('opponent-threshold DP matches exhaustive dense ranking, ties and narrow integer gaps', () => {
  let state = 13579;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const sample = count => Array.from({ length: count }, () => {
    const key = BigInt(Math.floor(random() * 8));
    return { key, bonuses: [250, 190, 160, 100, 100].map(p => Math.floor((Number(key) + 10) * p / 100)) };
  }).sort((a, b) => Number(a.key - b.key));
  for (let n = 0; n < 1200; n++) {
    const h = 1 + n % 4, a = sample(1 + n % 7), b = sample(1 + n * 3 % 8);
    let minimum = Infinity, maximum = -Infinity;
    const visit = (opponents, next) => {
      const mean = rows => rows.reduce((sum, x) => sum + x.bonuses[opponents.filter(p => p > x.key).length], 0) / rows.length;
      const value = mean(b) - mean(a); minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
      if (opponents.length === h) return;
      for (let p = next; p <= 7; p++) visit([...opponents, BigInt(p)], p + 1);
    };
    visit([], 0);
    const actual = luckSectionEnvelope(a, b, h, 7n);
    assert.ok(Math.abs(actual.maximum - maximum) < 1e-9);
    assert.ok(Math.abs(actual.minimum - minimum) < 1e-9);
  }
});

const candidate = (id, points, noteScore = 100) => ({ id, songs: [{ samples: points.map(luckPoints => ({ noteScore,
  sections: [1, 2, 3].map(index => ({ index, missionType: 2, just: 0, luckPoints, noteScore: 100, perfectCount: 10, bonuses: [100, 0] })) })) }] });

test('random sample pairing cannot change a LUCK recommendation or create regret between identical distributions', () => {
  const a = candidate('A', [0, 20]), b = candidate('B', [20, 0]);
  for (const row of rankLuckCandidates([a, b], [{ weight: 1 }])) assert.equal(row.worstLoss, 0);
  for (const row of rankLuckCandidates([a, candidate('repeat', [0, 20, 0, 20, 0, 20])], [{ weight: 1 }])) assert.equal(row.worstLoss, 0);
  const c = candidate('C', [0, 10, 20], 130);
  const summarize = rows => rankLuckCandidates(rows, [{ weight: 1 }]).map(({ id, worstLoss }) => [id, worstLoss]);
  assert.deepEqual(summarize([a, b, c]), summarize([a, { ...b, songs: [{ samples: [...b.songs[0].samples].reverse() }] }, c]));
});

test('incremental pair comparisons match a fresh ranking after appends and candidate removal', () => {
  const songs = [{weight:1},{weight:3}], teams = [candidate('A',[0,20]), candidate('B',[10,15]), candidate('C',[0,30])];
  for (const team of teams) team.songs.push(structuredClone(team.songs[0]));
  const rank = createLuckCandidateRanker(songs);
  const compare = rows => assert.deepEqual(rank(rows),rankLuckCandidates(rows,songs));
  compare(teams); compare(teams);
  for (let i = 0; i < 6; i++) {
    const team = teams[i % teams.length];
    team.songs.forEach((song,s) => song.samples.push(...candidate('extra',[i, i + s * 10],100 + i * 7).songs[0].samples));
    compare(teams);
  }
  compare(teams.slice(1)); compare([...teams].reverse()); compare(teams);
});

test('LUCK regret keeps one alternative team across the entire weighted pool', () => {
  const make = (id, values) => ({ id, songs: values.map(noteScore => ({ samples: [{ noteScore,
    sections: [1, 2, 3].map(index => ({ index, missionType: 2, luckPoints: 0, noteScore: 0, perfectCount: 0, bonuses: [0, 0] })) }] })) });
  const teams = [make('A', [120, 60]), make('B', [100, 100]), make('C', [60, 120])];
  assert.equal(rankLuckCandidates(teams, [{ weight: 1 }, { weight: 1 }])[0].id, 'B');
  assert.equal(rankLuckCandidates(teams, [{ weight: 3 }, { weight: 1 }])[0].id, 'A');
});

test('explicit ranking plans reproduce existing seeded replays without changing the full calculator', () => {
  const { rules, chart, draft } = fixture();
  const performance = createPerformanceScenario(rules, chart, { profile: 'steady', samples: 1 });
  const calculator = createGekisouSongCalculator(rules, chart, { performance, performanceOrder: 'sampled', scorePrecision: 'screen', scenario: { seed: 2468 } });
  const plan = skillOrdersFor('screen').map((order, index) => ({ order, seed: (2468 + Math.imul(index + 1, 2654435761)) >>> 0 }));
  const old = calculator.calculateRankingSamples(draft);
  assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan: plan }), old);
  assert.deepEqual(calculator.calculateRankingSamples(draft), old);
  assert.deepEqual(calculator.calculateRankingSamples(draft, { samplePlan: plan.slice(3, 5) }).rankingSamples, old.rankingSamples.slice(3, 5));
  const full = calculator.calculate(draft, { includeRankingSamples: true });
  assert.deepEqual(full.rankingSamples, old.rankingSamples);
});

test('joint plans balance player strata, append reproducibly and isolate validation/songs', () => {
  const options = { seed: 123, songIndex: 0, playerCount: 3, player: 1, phase: 0 };
  const first = luckSamplePlan({ ...options, start: 0, end: 6 }), second = luckSamplePlan({ ...options, start: 6, end: 12 });
  assert.equal(first.length, 2);
  assert.deepEqual([...first, ...second], luckSamplePlan({ ...options, start: 0, end: 12 }));
  assert.notDeepEqual(first, luckSamplePlan({ ...options, start: 0, end: 6, phase: 1 }));
  assert.notDeepEqual(first, luckSamplePlan({ ...options, start: 0, end: 6, songIndex: 1 }));
});

test('LUCK candidate generation and evaluation preserve actual growth, source input and full song coverage', async () => {
  const data = input(), before = structuredClone(data.profile);
  data.rules.tables.LiveMusic.push({ ...data.rules.tables.LiveMusic[0], _id: 2 });
  data.songs.push({ ...data.songs[0], trackId: 'music-2', weight: 3, chart: { ...data.songs[0].chart, trackId: 'music-2' } });
  const source = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 6 });
  assert.ok(source.candidates.length);
  const evaluate = createLuckEvaluator(data);
  const row = await evaluate({ candidate: source.candidates[0], start: 0, end: 6, phase: 0 });
  const split = await Promise.all(data.songs.map((_, songIndex) => evaluate({ candidate: source.candidates[0], start: 0, end: 6, phase: 0, songIndex })));
  assert.deepEqual(split.map(result => result.rows[0]), row.rows);
  assert.equal(row.rows.length, data.songs.length);
  assert.equal(unpackLuckSamples(data.rules, row.rows[0].packed, 5).length, 6);
  for (const c of source.candidates) for (const slot of c.draft.slots) for (const id of [slot.memberCardId, slot.supportCardId]) assert.deepEqual(c.draft.modifiers.growth[id], before.inventory.growth[id]);
  assert.deepEqual(data.profile, before);
  const report = await searchArenaTeams({ ...data, performanceScenario: data.performance }, { luckOptions: { candidateLimit: 3, neighbourLimit: 0 } });
  assert.equal(report.method, 'reference_opponent_regret');
  assert.equal(report.orderCount, null);
  assert.ok(report.candidates.every(c => c.songs.length === data.songs.length && c.songs.every(s => s.samples.length >= 12)));
  assert.notEqual(report.validation.status, 'pending');
  await assert.rejects(searchArenaTeams({ ...data, stage: { ...data.stage, missions: [2, 3, 2] } }), /混段/);
});

test('LUCK pool reuses skills across songs while respecting song power and changes to the same cards', async () => {
  const data = input(), { rules, songs } = data;
  const music = rules.tables.LiveMusic.find(row => row._id === 100001);
  music._musicType = 99;
  rules.tables.LiveMusic.push({ ...music, _id: 2, _musicType: 1, _bestMusicTagIDs: [] });
  songs.push({ ...songs[0], trackId: 'music-2', chart: { ...songs[0].chart, trackId: 'music-2' } });
  for (const row of rules.tables.LiveSkillEffect) row._effectValue = 1000 * row._level;
  const { candidates } = await createLuckCandidateSource(rules, data.profile, data.context, songs, { limit: 1 });
  const evaluate = createLuckEvaluator(data);
  const task = { candidate: candidates[0], start: 0, end: 6, phase: 0 };
  const first = await evaluate(task);
  assert.notEqual(first.rows[0].power, first.rows[1].power);
  const changed = structuredClone(task);
  const draft = changed.candidate.draft;
  for (const slot of draft.slots) draft.modifiers.growth[slot.memberCardId].skillLevel = 5;
  const second = await evaluate(changed);
  assert.notDeepEqual(second.rows[0].packed, first.rows[0].packed);
  assert.deepEqual(second, await createLuckEvaluator(data)(changed));
  assert.deepEqual(await evaluate(task), first);
});

test('the legacy LUCK objective remains available for algorithm comparisons', async () => {
  const data = input();
  const report = await searchArenaTeams({ ...data, performanceScenario: data.performance },
    { luckOptions: { comparisonMode: 'legacy', candidateLimit: 3, neighbourLimit: 0 } });
  assert.equal(report.method, 'expected_rank_envelope');
  assert.equal(report.referenceOpponents, undefined);
  assert.equal(report.search.phase, 'complete');
  assert.deepEqual(report.candidates, rankLuckCandidates(report.candidates, report.songs));
});

test('LUCK full-card reference works without a profile and preserves reference growth through expansion', async () => {
  const { rules, chart } = fixture({ copies: 0, missions: [2, 2, 2] });
  const report = await searchArenaTeams({ rules, profile: null, cardScope: 'reference',
    stage: { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 },
    songs: [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }] },
    { luckOptions: { candidateLimit: 2, neighbourLimit: 2 } });
  assert.equal(report.cardScope, 'reference');
  assert.ok(report.search.expansions > 0);
  for (const { draft } of report.candidates) {
    assert.equal(draft.modifiers.planningScenario.scope, 'reference');
    for (const slot of draft.slots) {
      const growth = draft.modifiers.growth[slot.memberCardId];
      assert.equal(growth.skillLevel, 5); assert.equal(growth.gekisouSkillLevel, 5);
      assert.equal(growth.rank, 5); assert.equal(growth.awake, 5);
      assert.equal(draft.modifiers.planningResult.actualGrowth[slot.memberCardId], null);
    }
  }
});

test('LUCK replaces unsupported reference supports at the affected ranks without masking player omissions', async () => {
  const { rules, chart } = fixture({ copies: 0 });
  const t = rules.tables;
  // Neither support works at all three ranks. A global blacklist would leave
  // only four supports, even though every scenario has a complete team.
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6, _supportSkillId01: 2 });
  t.SupportCard[0]._supportSkillId01 = 1;
  t.SupportSkillEffect.find(e => e._supportSkillID === 2 && e._level === 3)._effectLimitCount = 1;
  for (const effect of t.SupportSkillEffect.filter(e => e._supportSkillID === 1 && [1, 5].includes(e._level))) {
    effect._skillTriggerConditionGroup = 424;
    effect._skillEffectType = 3003;
  }
  const report = await searchArenaTeams({ rules, profile: null, cardScope: 'reference',
    stage: { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 },
    songs: [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }] },
    { luckOptions: { neighbourLimit: 0 } });
  const usesFirst = team => team.draft.slots.some(slot => slot.supportCardId === 'support-card-1');
  assert.equal(report.search.phase, 'complete');
  assert.ok(report.referenceOpponents.validationReady);
  assert.deepEqual(report.referenceOpponents.scenarios.map(s => s.teams.length), [4, 4, 4]);
  for (const scenario of report.referenceOpponents.scenarios) {
    for (const team of scenario.teams) assert.equal(usesFirst(team), scenario.level === 3);
  }
  assert.ok(report.omitted.some(row => row.reason.includes('_skillTriggerConditionGroup')));
  assert.ok(report.candidates.length && !report.candidates.some(usesFirst));
});

test('LUCK identifies an empty reference scenario and propagates invalid skill data', async () => {
  const data = input(), t = data.rules.tables;
  t.SupportCard[0]._supportSkillId01 = 1;
  const effect = t.SupportSkillEffect.find(e => e._supportSkillID === 1 && e._level === 3);
  effect._effectLimitCount = 1; // Unsupported only in the dynamic resolver.
  await assert.rejects(searchArenaTeams(data), /技能进阶.*没有可计算的完整参考对手/);
  t.SupportCard[0]._supportSkillId01 = 999999;
  await assert.rejects(searchArenaTeams(data), /Missing skill 999999/);
});

test('LUCK workers preserve serial samples, recommendation and independent validation', async () => {
  const { Worker } = await import('node:worker_threads');
  const data = input(), assigned = [];
  data.songs = Array.from({ length: 3 }, (_, i) => ({ ...data.songs[0], weight: i + 1 }));
  const serial = createArenaLuckSearch(data, { candidateLimit: 3, neighbourLimit: 2 });
  const parallel = createArenaLuckSearch(data, { candidateLimit: 3, neighbourLimit: 2,
    createEvaluator: input => createArenaLuckWorkers(input, { size: 2, createWorker: () => {
      const worker = new Worker(new URL('./fixtures/arena-luck-worker.mjs', import.meta.url));
      return { postMessage: data => {
        if (data.type === 'initialize') assigned.push(data.input.songs.map(Boolean));
        worker.postMessage(data);
      }, terminate: () => worker.terminate(),
        addEventListener: (type, fn) => worker.on(type, type === 'message' ? data => fn({ data }) : fn) };
    } }) });
  try {
    const a = await serial.run(), b = await parallel.run();
    assert.deepEqual(assigned, [[true, false, true], [false, true, false]]);
    assert.deepEqual(b.candidates, a.candidates);
    assert.deepEqual(b.validation, a.validation);
    assert.deepEqual(b.sampling, a.sampling);
  } finally { serial.close(); parallel.close(); }
});

test('LUCK commits a full reorder buffer when its oldest job finishes during a scheduler yield', { timeout: 2000 }, async () => {
  const data = input();
  data.songs = Array.from({ length: 4 }, () => data.songs[0]);
  let dispatched = 0, releaseFirst;
  const session = createArenaLuckSearch(data, { candidateLimit: 1, neighbourLimit: 0,
    yieldControl: async () => { if (dispatched === 4) releaseFirst(); },
    createEvaluator: () => ({ width: 2, close() {}, run({ candidate, start, end }) {
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([1000, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      const result = { id: candidate.id, rows: [{ power: 1, packed }] };
      return ++dispatched === 1 ? new Promise(resolve => { releaseFirst = () => resolve(result); }) : Promise.resolve(result);
    } }) });
  try {
    const result = await session.run();
    assert.equal(result.search.phase, 'complete');
    assert.equal(result.candidates[0].songs.length, 4);
    assert.ok(result.candidates[0].songs.every(song => song.samples.length >= 72));
  } finally { session.close(); }
});

test('LUCK preview ranks joint tuples before averaging and exposes empirical point quantiles', () => {
  const row = candidate('A', [0, 20]).songs[0];
  const opponents = Array.from({ length: 3 }, () => [{ luckPoints: 10, noteScore: 0, perfectCount: 0 }]);
  const value = arenaSongPreview(row, { opponents });
  assert.equal(value.score, 250);
  assert.deepEqual(value.sections[0], { just: 0, luckPoints: 10, p10: 0, p90: 20, minRank: 1, maxRank: 2 });
});

test('stopping and continuing reuse complete blocks without changing deterministic results', async () => {
  const data = input();
  let session, stopped = false;
  session = createArenaLuckSearch(data, { candidateLimit: 2, neighbourLimit: 0, onProgress: p => {
    if (p.phase === 'luck-screen' && !stopped) { stopped = true; session.stop(); }
  } });
  const partial = await session.run();
  assert.equal(partial.search.stopped, true);
  assert.ok(partial.candidates.length);
  const initial = structuredClone(partial.candidates[0].songs[0].samples);
  const continued = await session.run();
  assert.deepEqual(continued.candidates.find(c => c.id === partial.candidates[0].id).songs[0].samples.slice(0, initial.length), initial);
  const fresh = createArenaLuckSearch(data, { candidateLimit: 2, neighbourLimit: 0 });
  const expected = await fresh.run();
  const values = r => r.candidates.map(c => [c.id, c.worstLoss, c.sameRankScore, c.songs]);
  assert.deepEqual(values(continued), values(expected));
  session.close(); fresh.close();
});

test('manual stop publishes only complete-song blocks and keeps unfinished candidates visible', async () => {
  const data = input(); let clock = 0;
  const session = createArenaLuckSearch(data, { candidateLimit: 3, neighbourLimit: 0, now: () => clock,
    onProgress: p => { if (p.phase === 'luck-screen') { clock = 1e12; session.stop(); } } });
  try {
    const result = await session.run();
    assert.equal(result.search.stopped, true);
    assert.equal(result.validation.status, 'pending');
    assert.equal(result.pendingCandidates, 2);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].songs[0].samples.length, 6);
  } finally { session.close(); }
});

test('validation disagreement automatically adds disjoint samples in one run', async () => {
  let firstId;
  const snapshots = [];
  const session = createArenaLuckSearch(input(), { candidateLimit: 2, neighbourLimit: 0,
    onSnapshot: report => snapshots.push(report.validation.status),
    createEvaluator: () => ({ width: 1, close() {}, async run({ candidate, start, end, phase }) {
      if (phase < 2) firstId ??= candidate.id;
      const packed = new Float64Array((end - start) * 10);
      for (let i = start; i < end; i++) {
        const score = candidate.id !== firstId ? 140 : phase === 1 || i >= 72 ? 200 : 100;
        packed.set([score, 10, 0, 1, 10, 0, 1, 10, 0, 1], (i - start) * 10);
      }
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const result = await session.run();
    assert.ok(snapshots.includes('changed'));
    assert.equal(result.search.round, 2);
    assert.equal(result.search.phase, 'complete');
    assert.equal(result.validation.status, 'agrees');
    assert.equal(result.candidates[0].id, firstId);
    assert.equal(result.candidates[0].songs[0].samples.length, 144);
    assert.deepEqual(result.candidates[0].songs[0].samples.map(s => s.noteScore), [...Array(72).fill(100), ...Array(72).fill(200)]);
  } finally { session.close(); }
});

test('iterative expansion finds a two-swap improvement and resumes an interrupted frontier', async () => {
  const data = input();
  const source = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 1 });
  const slots = structuredClone(source.candidates[0].draft.slots);
  for (const [a, b] of [[0, 1], [3, 4]]) [slots[a].supportCardId, slots[b].supportCardId] = [slots[b].supportCardId, slots[a].supportCardId];
  const target = new Map(slots.map(s => [s.memberCardId, s.supportCardId]));
  const matches = candidate => candidate.draft.slots.filter(s => target.get(s.memberCardId) === s.supportCardId).length;
  // Use the real candidate generator with a deterministic replay objective so
  // reaching the best team requires two neighbourhoods, independent of luck.
  const createEvaluator = () => ({ close() {}, async run({ candidate, start, end }) {
    const packed = new Float64Array((end - start) * 10);
    for (let i = 0; i < packed.length; i += 10) packed.set([1000 * matches(candidate), 1, 10, 1, 1, 10, 1, 1, 10, 1], i);
    return { id: candidate.id, rows: [{ power: candidate.power, packed }] };
  } });
  const options = { candidateLimit: 1, neighbourLimit: 16, createEvaluator };
  let clock = 0, expired = false;
  const interrupted = createArenaLuckSearch(data, { ...options, now: () => clock, onSnapshot: r => {
    if (matches(r.candidates[0]) === 5 && r.validation.status === 'agrees') interrupted.stop();
  }, onProgress: p => {
    if (p.phase === 'luck-expand' && p.expansions === 1 && !expired) { clock = 1e12; expired = true; interrupted.stop(); }
  } });
  const fresh = createArenaLuckSearch(data, { ...options, onSnapshot: r => {
    if (matches(r.candidates[0]) === 5 && r.validation.status === 'agrees') fresh.stop();
  } });
  try {
    const partial = await interrupted.run();
    assert.equal(partial.search.stopped, true);
    assert.equal(partial.search.expansions, 1);
    assert.ok(matches(partial.candidates[0]) < 5);
    const resumed = await interrupted.run();
    const expected = await fresh.run();
    assert.equal(matches(resumed.candidates[0]), 5);
    assert.ok(resumed.search.expansions >= 2);
    assert.equal(resumed.validation.status, 'agrees');
    assert.deepEqual(resumed.candidates, expected.candidates);
    assert.deepEqual(resumed.sampling, expected.sampling);
    assert.equal(new Set(resumed.candidates.map(c => c.id)).size, resumed.candidates.length);
  } finally { interrupted.close(); fresh.close(); }
});

test('interrupted seed generation and partial neighbourhoods remain available after resume', async () => {
  const data = input(); let stopped = false, session;
  session = createArenaLuckSearch(data, { candidateLimit: 2, neighbourLimit: 0, onProgress: p => {
    if (p.phase === 'generate' && !stopped) { stopped = true; session.stop(); }
  } });
  try {
    const partial = await session.run();
    assert.equal(partial.search.stopped, true);
    assert.equal(partial.candidates.length, 0);
    const resumed = await session.run();
    assert.equal(resumed.search.phase, 'complete');
    assert.equal(resumed.validation.status, 'agrees');
  } finally { session.close(); }
  let yields = 0, stop = false, interruptNeighbours = false;
  const options = { limit: 2, shouldStop: () => stop, yieldControl: async () => {
    if (interruptNeighbours && ++yields === 2) stop = true;
  } };
  const source = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, options);
  interruptNeighbours = true;
  assert.equal(await source.neighbours(source.candidates, 16), null);
  stop = false; interruptNeighbours = false;
  const resumed = await source.neighbours(source.candidates, 16);
  const fresh = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 2 });
  assert.deepEqual(resumed, await fresh.neighbours(fresh.candidates, 16));
});

test('unsupported candidates leave both archives; other replay failures abort the search', async () => {
  const data = input(); let omittedId;
  const session = createArenaLuckSearch(data, { candidateLimit: 2, neighbourLimit: 0, createEvaluator: input => {
    const evaluate = createLuckEvaluator(input);
    return { close() {}, async run(task) {
      if (task.phase === 1) omittedId ??= task.candidate.id;
      if (task.candidate.id === omittedId) return { id: omittedId, omitted: { id: omittedId, reason: 'unsupported test mechanism' } };
      return evaluate(task);
    } };
  } });
  try {
    const result = await session.run();
    assert.equal(result.omitted.length, 1);
    assert.equal(result.candidates.length, 1);
    assert.ok(result.candidates.every(c => c.id !== omittedId));
    assert.ok(!result.validation.candidateIds.includes(omittedId));
  } finally { session.close(); }
  const broken = createArenaLuckSearch(data, { candidateLimit: 1, createEvaluator: () => ({ close() {}, run: async () => { throw Error('broken chart'); } }) });
  try { await assert.rejects(broken.run(), /broken chart/); } finally { broken.close(); }
});

test('ranking rewards reconstructed from LUCK samples retain per-sample integer rounding', () => {
  const { rules, chart, draft } = fixture();
  const performance = createPerformanceScenario(rules, chart, { profile: 'steady', samples: 1 });
  const result = createGekisouSongCalculator(rules, chart, { performance, scenario: { batches: 3 } }).calculateRankingSamples(draft);
  const samples = result.rankingSamples.map(s => arenaRankingSample(rules, s, [2, 2, 2], 5));
  for (const ranks of [[1, 1, 1], [5, 3, 1], [4, 2, 5]]) {
    const expected = createGekisouSongCalculator(rules, chart, { performance, scenario: { batches: 3, ranks } }).calculate(draft).expectedScore;
    assert.equal(samples.reduce((n, s) => n + s.noteScore + s.sections.reduce((v, x, j) => v + x.bonuses[ranks[j] - 1], 0), 0) / samples.length, expected);
  }
});

test('bounded ranking is the exact prefix of full ranking and retains all adversaries', () => {
  const teams = Array.from({ length: 45 }, (_, i) => candidate(`team-${i}`, [i % 7, i * 3 % 11, i * 5 % 17], 100 + i % 9));
  const rank = createLuckCandidateRanker([{ weight: 1 }]);
  for (let round = 0; round < 5; round++) {
    const rows = round % 2 ? [...teams].reverse() : teams;
    const full = rankLuckCandidates(rows, [{ weight: 1 }]);
    const exact = rank(rows, { limit: 4 });
    assert.deepEqual(exact, full.slice(0, 4));
    const extra = full.at(-1).id;
    const included = rank(rows, { limit: 4, includeIds: [extra], includeScoreLeaders: true });
    for (const row of included) assert.deepEqual(row, full.find(c => c.id === row.id));
    assert.ok(included.some(row => row.id === extra));
    teams[round].songs[0].samples.push(...candidate('append', [9, 13], 130).songs[0].samples);
  }
});

test('neighbour batches exhaust the same full frontier without losing lower-power proposals', async () => {
  const data = input();
  const small = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 2 });
  const large = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 2 });
  const expected = await large.neighbours(large.candidates, Infinity);
  const batches = await small.neighbours(small.candidates, 2);
  assert.ok(small.pending > 0);
  while (small.pending) batches.push(...await small.neighbours([], 2));
  assert.equal(new Set(batches.map(c => c.id)).size, batches.length);
  assert.deepEqual(batches.map(c => c.id).sort(), expected.map(c => c.id).sort());
  assert.deepEqual(await small.neighbours(small.candidates, 2), []);
});

test('LUCK batches coalesce only interim previews and resume the same jobs after a preview pause', async () => {
  const data = input();
  async function run(snapshotIntervalMs) {
    const previews = [], jobs = [], progress = [];
    let clock = 0, batches = 0;
    const session = createArenaLuckSearch(data, { candidateLimit: 1, neighbourLimit: 2, snapshotIntervalMs, now: () => clock,
      onProgress: p => {
        progress.push(p);
        if (p.phase === 'luck-neighbours' && p.completed === p.total && ++batches === 2) clock = 250;
      },
      onSnapshot: r => {
        previews.push({ phase: r.search.phase, pending: r.search.pendingNeighbours, evaluated: r.evaluated });
        if (r.search.pendingNeighbours && batches === 2) session.stop();
      },
      createEvaluator: () => ({ close() {}, async run({ candidate, phase, songIndex, start, end }) {
        jobs.push([candidate.id, phase, songIndex, start, end]);
        const packed = new Float64Array((end - start) * 10);
        for (let i = 0; i < packed.length; i += 10) packed.set([1000, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
        return { id: candidate.id, rows: [{ power: 1, packed }] };
      } }) });
    try {
      const partial = await session.run();
      assert.ok(partial.search.stopped && partial.search.pendingNeighbours > 0);
      assert.equal(batches, 2);
      assert.equal(partial.evaluated, previews.at(-1).evaluated);
      const result = await session.run();
      return { previews, jobs, progress, result };
    } finally { session.close(); }
  }
  const all = await run(), merged = await run(250);
  assert.equal(all.previews[0].phase, 'luck-screen');
  assert.equal(all.previews.at(-1).phase, 'luck-validate');
  assert.ok(all.previews.some(p => p.phase === 'luck-neighbours' && !p.pending));
  assert.deepEqual(merged.previews, all.previews.filter((p, i) => !p.pending || i === 2));
  assert.deepEqual(merged.jobs, all.jobs);
  assert.deepEqual(merged.progress, all.progress);
  assert.deepEqual(merged.result, all.result);
});

test('a noiseless complete search stops automatically and a repeat run performs no work', async () => {
  let evaluations = 0, clock = 0;
  const session = createArenaLuckSearch(input(), { candidateLimit: 3, neighbourLimit: 2, now: () => clock,
    createEvaluator: () => ({ width: 2, close() {}, async run({ candidate, start, end }) {
      evaluations++; clock += 1e9;
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([1000, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const result = await session.run(), calls = evaluations;
    assert.equal(result.search.phase, 'complete');
    assert.equal(result.search.completion.status, 'close');
    assert.equal(result.search.canContinue, false);
    assert.equal(result.pendingCandidates, 0);
    assert.equal(result.sampling.max, 72);
    assert.ok(result.evaluated > 3);
    assert.deepEqual(await session.run(), result);
    assert.equal(evaluations, calls);
  } finally { session.close(); }
});

test('validation opponents are deferred until after first results and resume without replaying jobs', async () => {
  const jobs = new Set(); let paused = false, validationPaused = false;
  const session = createArenaLuckSearch(input(), { candidateLimit: 2, neighbourLimit: 0,
    onSnapshot: report => { if (!paused && report.search.phase === 'luck-screen') { paused = true; session.stop(); } },
    onProgress: progress => { if (!validationPaused && progress.phase === 'luck-reference-validate') { validationPaused = true; session.stop(); } },
    createEvaluator: () => ({ close() {}, async run({ candidate, start, end, phase, songIndex }) {
      const key = [candidate.id, start, end, phase, songIndex].join(':');
      assert.ok(!jobs.has(key), `duplicate replay ${key}`); jobs.add(key);
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([1000, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const partial = await session.run();
    assert.ok(partial.candidates.length);
    assert.deepEqual(partial.referenceOpponents.samplesPerBank, [72, 0]);
    assert.equal(partial.referenceOpponents.validationReady, false);
    const validating = await session.run();
    assert.equal(validating.search.phase, 'luck-reference-validate');
    assert.equal(validating.search.stopped, true);
    const result = await session.run();
    assert.equal(result.search.phase, 'complete');
    assert.deepEqual(result.referenceOpponents.samplesPerBank, [72, 72]);
    assert.equal(result.validation.cross.cells.length, 8);
  } finally { session.close(); }
});

test('saved formations use current growth and remain protected even when outside the leading candidates', async () => {
  const data = input(), base = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 1 });
  const draft = structuredClone(base.candidates[0].draft);
  [draft.slots[0].supportCardId, draft.slots[1].supportCardId] = [draft.slots[1].supportCardId, draft.slots[0].supportCardId];
  draft.modifiers.growth = {}; // Saved growth must not overwrite actual inventory growth.
  const comparisonTeam = { id: 'saved-team', name: '我的编成', draft }, before = structuredClone(comparisonTeam);
  const source = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 1, comparisonTeam });
  assert.equal(source.candidates.length, 2);
  assert.deepEqual(source.seeds, base.seeds);
  const self = source.candidates.find(row => row.id === source.comparisonId);
  assert.deepEqual(self.draft.modifiers, base.candidates[0].draft.modifiers);
  assert.deepEqual(self.draft.slots, draft.slots);
  assert.deepEqual(comparisonTeam, before);
  const duplicate = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs,
    { limit: 1, comparisonTeam: { ...comparisonTeam, draft: base.candidates[0].draft } });
  assert.equal(duplicate.candidates.length, 1);
  assert.equal(duplicate.candidates[0].comparison.id, comparisonTeam.id);
  const unavailable = structuredClone(comparisonTeam), otherRules = structuredClone(data.rules);
  otherRules.tables.SupportCard.push({ ...otherRules.tables.SupportCard[0], _id: 6 });
  unavailable.draft.slots[0].supportCardId = 'support-card-6';
  await assert.rejects(createLuckCandidateSource(otherRules, data.profile, data.context, data.songs, { comparisonTeam: unavailable }), /自配队无法/);
  let selfValidated = 0;
  const session = createArenaLuckSearch({ ...data, comparisonTeam }, { candidateLimit: 1, neighbourLimit: 4,
    createEvaluator: () => ({ close() {}, async run({ candidate, start, end, phase }) {
      if (candidate.comparison && phase === 1) selfValidated = end;
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([candidate.comparison ? 1 : 10000, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const report = await session.run(), row = report.candidates.find(row => row.id === source.comparisonId);
    assert.equal(report.comparisonTeam.status, 'evaluated');
    assert.notEqual(report.candidates[0].id, row.id);
    assert.ok(report.evaluated > 24);
    assert.ok(report.candidates.indexOf(row) >= 24);
    assert.equal(row.songs[0].samples.length, 72);
    assert.equal(selfValidated, 72);
    assert.ok(report.validation.cross.cells.every(cell => cell.recommendationGap === 0));
  } finally { session.close(); }
});

test('a section specialist outside the score shortlist receives full discovery and independent replays', async () => {
  const data = input();
  const { seeds } = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs);
  const specialist = seeds.at(-1).id;
  let checked = 0;
  const session = createArenaLuckSearch(data, { createEvaluator: () => ({ close() {}, async run({ candidate, start, end, phase }) {
    const focused = candidate.id === specialist;
    if (focused && phase === 1) checked = end;
    const points = phase >= 2 ? 50 : focused ? 80 : 20;
    const packed = new Float64Array((end - start) * 10);
    for (let i = 0; i < packed.length; i += 10) packed.set([focused ? 1000 : 10000, points, 100, 1, points, 100, 1, points, 100, 1], i);
    return { id: candidate.id, rows: [{ power: 1, packed }] };
  } }) });
  try {
    const report = await session.run(), row = report.candidates.find(c => c.id === specialist);
    assert.ok(report.candidates.indexOf(row) >= 24);
    assert.equal(row.expectedFirsts, 3);
    assert.equal(row.songs[0].samples.length, 72);
    assert.equal(checked, 72);
  } finally { session.close(); }
});

test('opponent-only disagreement grows reference samples to the ceiling without repeating settled own replays', async () => {
  const data = input(), source = await createLuckCandidateSource(data.rules, data.profile, data.context, data.songs, { limit: 2 });
  const highScoreId = source.candidates[0].id;
  const session = createArenaLuckSearch(data, { candidateLimit: 2, neighbourLimit: 0,
    createEvaluator: () => ({ close() {}, async run({ candidate, start, end, phase }) {
      const own = phase < 2, highScore = candidate.id === highScoreId;
      const points = own ? highScore ? 50 : 150 : phase < 14 ? 0 : 100;
      const score = own && highScore ? 2000000 : 1800000;
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([score, points, 1000000, 1, points, 1000000, 1, points, 1000000, 1], i);
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const report = await session.run();
    assert.equal(report.search.completion.status, 'unresolved');
    assert.equal(report.sampling.max, 72);
    assert.deepEqual(report.referenceOpponents.samplesPerBank, [576, 576]);
    assert.deepEqual(report.validation.cross.needs, { candidate: false, opponent: true });
  } finally { session.close(); }
});

test('large song pools pause between songs, resume partial blocks, and never publish a partial pool', async () => {
  const data = input();
  data.songs = Array.from({ length: 50 }, (_, i) => ({ ...data.songs[0], weight: i + 1 }));
  const jobs = new Set(); let paused = false, validationPaused = false, session, released = 0;
  session = createArenaLuckSearch(data, { candidateLimit: 1, neighbourLimit: 0,
    onProgress: p => {
      if (p.phase === 'luck-screen' && !paused) { paused = true; session.stop(); }
      if (p.phase === 'luck-validate' && !validationPaused) { validationPaused = true; session.stop(); }
    },
    createEvaluator: () => ({ width: 2, close() { released++; }, async run({ candidate, start, end, phase, songIndex }) {
      assert.ok(end - start <= 6);
      const key = `${candidate.id}/${phase}/${songIndex}/${start}/${end}`;
      assert.ok(!jobs.has(key), `repeated song job ${key}`); jobs.add(key);
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([songIndex + 100, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      return { id: candidate.id, songIndex, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const partial = await session.run();
    assert.equal(released, 1);
    assert.equal([...jobs].filter(key => !key.startsWith('reference-')).length, 2);
    assert.equal(partial.candidates.length, 0);
    assert.equal(partial.search.canContinue, true);
    const validating = await session.run();
    assert.equal(validating.search.stopped, true);
    assert.equal(validating.validation.status, 'pending');
    const complete = await session.run();
    assert.equal(complete.search.canContinue, false);
    assert.equal(complete.search.completion.status, 'stable');
    assert.equal(complete.songs.length, 50);
    assert.equal(complete.candidates[0].songs.length, 50);
    assert.ok(complete.candidates[0].songs.every((s, i) => s.samples.length === 72 && s.samples.every(x => x.noteScore === i + 100)));
    const expected = data.songs.reduce((sum, song, i) => sum + song.weight * (i + 100), 0) / data.songs.reduce((sum, song) => sum + song.weight, 0);
    assert.ok(Math.abs(complete.candidates[0].noteScore - expected) < 1e-9);
  } finally { session.close(); }
});

test('an available worker starts the next song while an earlier song is still running', async () => {
  const data = input();
  data.songs = Array.from({ length: 50 }, () => ({ ...data.songs[0] }));
  let release, ready, active = 0, maximum = 0;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { ready = resolve; });
  const initial = [];
  const session = createArenaLuckSearch(data, { candidateLimit: 1, neighbourLimit: 0,
    createEvaluator: () => ({ width: 2, close() {}, async run({ candidate, start, end, phase, songIndex }) {
      maximum = Math.max(maximum, ++active);
      if (phase === 0 && start === 0) initial.push(songIndex);
      if (phase === 0 && start === 0 && songIndex === 0) { ready(); await held; }
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([songIndex + 100, 10, 100, 1, 10, 100, 1, 10, 100, 1], i);
      active--;
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  const running = session.run();
  try {
    await started;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(initial.includes(2), 'a completed song must not wait for the slow song in its batch');
    assert.ok(initial.length <= 4, 'out-of-order results stay bounded as the song pool grows');
    release();
    const result = await running;
    assert.equal(maximum, 2);
    assert.equal(result.search.phase, 'complete');
    assert.equal(result.candidates[0].songs.length, 50);
    assert.ok(result.candidates[0].songs.every((song, i) => song.samples.length === 72 && song.samples.every(s => s.noteScore === i + 100)));
  } finally { release(); await running; session.close(); }
});

test('unresolved independent rankings finish at the sample ceiling without inviting refinement', async () => {
  let firstId;
  const session = createArenaLuckSearch(input(), { candidateLimit: 2, neighbourLimit: 0,
    createEvaluator: () => ({ width: 1, close() {}, async run({ candidate, start, end, phase }) {
      if (phase < 2) firstId ??= candidate.id;
      const score = (candidate.id === firstId) === (phase === 0) ? 2000 : 1000;
      const packed = new Float64Array((end - start) * 10);
      for (let i = 0; i < packed.length; i += 10) packed.set([score, 1, 0, 1, 1, 0, 1, 1, 0, 1], i);
      return { id: candidate.id, rows: [{ power: 1, packed }] };
    } }) });
  try {
    const result = await session.run();
    assert.equal(result.search.completion.status, 'unresolved');
    assert.equal(result.search.canContinue, false);
    assert.equal(result.sampling.max, 576);
    assert.equal(result.validation.status, 'changed');
  } finally { session.close(); }
});
