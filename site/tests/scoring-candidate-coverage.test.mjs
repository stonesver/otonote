import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';
import { optimizePractical } from '../src/lib/practical-optimizer.mjs';
import { optimizeTeamPlanning } from '../src/lib/team-planning-optimizer.ts';
import { compilePairingModels, optimizeInventory } from '../src/lib/inventory-optimizer.mjs';
import { attachSkillSemantics } from './helpers/skill-semantics-fixture.mjs';
import { eventYieldOracleFixture } from './helpers/event-yield-oracle-fixture.mjs';
import { optimizeEventYield } from '../src/lib/event-yield-optimizer.mjs';
import { searchArenaTeams } from '../src/lib/arena-team-search.mjs';
import { createLuckCandidateSource } from '../src/lib/arena-luck-candidates.mjs';
import { createTrialEvaluator } from '../src/lib/trial-search.mjs';
import { resolveSearchInput } from '../src/lib/scoring-rules/formation-input.mjs';

function setup(missions = [2, 2, 2]) {
  const context = fixture({ missions }), { rules, draft } = context;
  const reserve = { ...rules.tables.MemberCard[0], _id: 900006, _gekisouSkillID: 0 };
  rules.tables.MemberCard.push(reserve);
  rules.tables.GekisouSkillEffect.find(e => e._skillEffectType === 3004)._skillEffectType = 98765;
  const memberCardIds = rules.tables.MemberCard.map(m => `member-card-${m._id}`);
  const supportCardIds = draft.slots.map(s => s.supportCardId);
  const growth = Object.fromEntries([...memberCardIds, ...supportCardIds].map(id => [id,
    id.startsWith('member') ? { level: 1, rank: 1, awake: 1, skillLevel: 1, gekisouSkillLevel: 1 } : { level: 1, rank: 1 }]));
  draft.modifiers.growth = growth;
  return { ...context, inventory: { schemaVersion: 1, sourceReleaseId: rules.sourceReleaseId, memberCardIds, supportCardIds, growth },
    scope: 'owned', mode: 'gekisou', performanceScenario: { profile: 'ideal', samples: 1 },
    constraints: { leaderId: 'member-card-3', lockedPairs: draft.slots.slice(1) }, yieldControl: async () => {} };
}
test('unsupported pairs are removed before seeds; supported alternatives still complete', async () => {
  const args = setup(), before = structuredClone({ draft: args.draft, inventory: args.inventory });
  const report = await optimizePractical(args);
  assert.equal(report.status, 'completed');
  assert.equal(report.scoringCoverage.complete, false);
  assert.equal(report.scoringCoverage.unsupportedPairs.length, 5);
  assert.ok(report.scoringCoverage.unsupportedPairs.every(i => i.sourceCardId === 'member-card-1' && i.value === 98765));
  assert.ok(report.results.length);
  assert.ok(report.results.every(r => r.draft.slots.some(s => s.memberCardId === 'member-card-900006')));
  assert.equal(report.baseline, null);
  assert.ok(report.results.every(r => r.delta === null));
  assert.equal(report.optimality, 'incomplete');
  assert.deepEqual({ draft: args.draft, inventory: args.inventory }, before);
});
test('required unsupported cards produce empty partial coverage without relaxing constraints', async () => {
  const args = setup(); args.constraints.requiredMemberIds = ['member-card-1'];
  const report = await optimizeTeamPlanning({ ...args, planningScenario: { scope: 'owned' } });
  assert.equal(report.status, 'completed');
  assert.equal(report.scoringCoverage.complete, false);
  assert.deepEqual(report.results, []);
  assert.equal(report.baseline, null);
  assert.match(report.warnings.join(' '), /尚未实现/);
});
test('irrelevant skills do not reduce coverage, including when the card is required', async () => {
  const args = setup([3, 3, 3]); args.constraints.requiredMemberIds = ['member-card-1'];
  const report = await optimizeTeamPlanning({ ...args, planningScenario: { scope: 'owned' } });
  assert.equal(report.scoringCoverage.complete, true);
  assert.ok(report.results.length);
  assert.ok(report.results.every(r => r.draft.slots.some(s => s.memberCardId === 'member-card-1')));
});
test('malformed relevant data still fails, rather than being mistaken for a capability gap', async () => {
  const args = setup();
  const effect = args.rules.tables.GekisouSkillEffect.find(e => e._skillEffectType === 98765);
  effect._skillEffectType = 3004; effect._skillConditionGroup = 98765;
  await assert.rejects(optimizePractical(args), /Missing condition group 98765/);
});
test('formation power does not require execution support for unrelated skills', async () => {
  const args = setup(); args.constraints.requiredMemberIds = ['member-card-1'];
  const report = await optimizePractical({ ...args, objective: 'formation_power' });
  assert.equal(report.scoringCoverage.complete, true);
  assert.ok(report.results.length);
});

function conditionalLeader() {
  const args = setup([3, 3, 3]);
  args.constraints = {};
  const card = args.rules.tables.MemberCard.find(c => c._id === 1);
  const effect = args.rules.tables.LeaderSkillEffect.find(e => e._leaderSkillID === card._leaderSkillID && e._level === 1);
  card._leaderSkillID = 900100;
  args.rules.tables.LeaderSkillEffect.push({ ...effect, _id: 900100, _leaderSkillID: 900100,
    _skillConditionGroup: 415, _skillCumulativeConditionID: 70 });
  return args;
}
test('unsupported leader power does not abort supported reference-pool recommendations', async () => {
  const args = conditionalLeader();
  const before = structuredClone({ draft: args.draft, inventory: args.inventory });
  const report = await optimizeTeamPlanning({ ...args, planningScenario: { scope: 'owned' } });
  assert.equal(report.status, 'completed');
  assert.equal(report.scoringCoverage.complete, false);
  assert.ok(report.scoringCoverage.unsupportedLeaders.some(i => i.sourceCardId === 'member-card-1' && i.effectId === 900100));
  assert.ok(report.results.length);
  assert.ok(report.results.every(r => r.draft.slots[2].memberCardId !== 'member-card-1'));
  assert.equal(report.optimality, 'incomplete');
  assert.deepEqual({ draft: args.draft, inventory: args.inventory }, before);
});
test('required unsupported leader is reported without substituting another leader', async () => {
  const args = conditionalLeader(); args.constraints.leaderId = 'member-card-1';
  const report = await optimizePractical(args);
  assert.equal(report.status, 'completed');
  assert.equal(report.scoringCoverage.complete, false);
  assert.deepEqual(report.results, []);
  assert.equal(report.scoringCoverage.unsupportedLeaders[0].sourceCardId, 'member-card-1');
});
test('missing leader data still fails instead of dropping a card', async () => {
  const args = conditionalLeader(); args.rules.tables.LeaderSkillEffect = args.rules.tables.LeaderSkillEffect.filter(e => e._id !== 900100);
  await assert.rejects(optimizePractical(args), /Missing leader effects/);
});

test('candidate-cache hits retain unsupported leader coverage', async () => {
  const args = conditionalLeader(), candidateCache = new Map();
  const first = await optimizePractical({ ...args, candidateCache, candidateCacheKey: 'same-rules-and-input' });
  const second = await optimizePractical({ ...args, candidateCache, candidateCacheKey: 'same-rules-and-input' });
  assert.equal(second.practical.candidateCacheHit, true);
  assert.deepEqual(second.scoringCoverage, first.scoringCoverage);
  assert.deepEqual(second.results.map(r => r.id), first.results.map(r => r.id));
});

test('restricted leader models cannot satisfy an unrestricted cache lookup', async () => {
  const args = conditionalLeader(), pairCache = new Map(), modelCache = {};
  const input = resolveSearchInput(args.rules, args.draft, args);
  const options = { pairCache, pairCacheKey: 'same-input', modelCache, yieldControl: args.yieldControl };
  const models = await compilePairingModels(args.rules, input, { ...options, leaderIds: ['member-card-3'] });
  assert.deepEqual(models.map(m => m.leader), ['member-card-3']);
  await assert.rejects(compilePairingModels(args.rules, input, options), /Unsupported conditional power effect/);
});

test('event ceiling preparation falls back to partial supported teams on a leader capability gap', async () => {
  const args = eventYieldOracleFixture();
  const card = args.rules.tables.MemberCard.find(c => c._id === 1);
  const effect = args.rules.tables.LeaderSkillEffect.find(e => e._leaderSkillID === card._leaderSkillID && e._level === 1);
  card._leaderSkillID = 900100;
  args.rules.tables.LeaderSkillEffect.push({ ...effect, _id: 900100, _leaderSkillID: 900100,
    _skillConditionGroup: 415, _skillCumulativeConditionID: 70 });
  const report = await optimizeEventYield({ ...args, mode: 'ordinary', goal: 'badges', basis: 'expectedScore',
    liveBoost: 1, challengeCost: 200, includeChallenge: false, yieldControl: async () => {} });
  assert.equal(report.status, 'completed');
  assert.equal(report.scoringCoverage.complete, false);
  assert.ok(report.results.length);
  assert.ok(report.results.every(r => r.draft.slots[2].memberCardId !== 'member-card-1'));
  assert.notEqual(report.certifiedSearch?.bestProven, true);
});

function pendingSkills() {
  const args = eventYieldOracleFixture(), levels = attachSkillSemantics(args.rules);
  for (const key of ['LeaderSkill:1:1', 'SupportSkill:2:1']) {
    Object.assign(levels[key], { status: 'blocked', reasonCodes: ['new_combination_review'] });
  }
  return { ...args, objective: 'expected_song_score', topN: 1, yieldControl: async () => {} };
}

test('exact search restricts the affected roles before matching and withholds the full-pool bound', async () => {
  const args = pendingSkills();
  const result = await optimizeInventory(args);
  assert.equal(result.status, 'completed');
  assert.equal(result.results.length, 1);
  const { slots } = result.results[0].draft;
  assert.ok(slots.some(s => s.memberCardId === 'member-card-3'));
  assert.notEqual(slots[2].memberCardId, 'member-card-3');
  assert.ok(slots.every(s => s.supportCardId !== 'support-card-6'));
  assert.equal(result.optimality, 'incomplete');
  assert.equal(result.topNComplete, false);
  assert.equal(result.upperBound, null);
  assert.equal(result.optimalityGap, null);
  assert.equal(result.scoringCoverage.unsupportedLeaders[0].mechanismId, 'LeaderSkill:1:1');
  assert.equal(result.scoringCoverage.unsupportedPairs.length, 5);
  assert.ok(result.scoringCoverage.unsupportedPairs.every(r => r.sourceCardId === 'support-card-6'));
  for (const constraints of [{ leaderId: 'member-card-3' }, { requiredSupportIds: ['support-card-6'] }]) {
    const locked = await optimizeInventory({ ...args, constraints });
    assert.deepEqual(locked.results, []);
    assert.equal(locked.optimality, 'incomplete');
  }
});

test('Gekisou search uses only the selected song missions when excluding unreviewed skills', async () => {
  for (const mission of [2, 3]) {
    const args = setup([mission, mission, mission]);
    args.rules.tables.GekisouSkillEffect.find(row => row._skillEffectType === 98765)._skillEffectType = 3004;
    const levels = attachSkillSemantics(args.rules);
    levels['GekisouSkill:900004:1'].status = 'blocked';
    const result = await optimizeInventory({ ...args, objective: 'expected_song_score', topN: 1, maxEvaluations: 1 });
    assert.ok(result.results.length);
    assert.equal(result.scoringCoverage.complete, mission !== 2);
    if (mission === 2) assert.ok(result.results[0].draft.slots.some(s => s.memberCardId === 'member-card-900006'));
  }
});

test('event caches retain exclusions until a new semantic decision for the same release', async () => {
  const args = { ...pendingSkills(), searchMethod: 'practical', candidateCache: new Map(), scoreCache: new Map(),
    refineStability: false, includeChallenge: false };
  const first = await optimizeEventYield(args);
  const cached = await optimizeEventYield(args);
  assert.equal(first.scoringCoverage.complete, false);
  assert.equal(cached.practical.candidateCacheHit, true);
  assert.deepEqual(cached.scoringCoverage, first.scoringCoverage);
  assert.deepEqual(cached.scoringCoverage.unsupportedPairs[0].reasonCodes, ['new_combination_review']);
  const rules = structuredClone(args.rules);
  attachSkillSemantics(rules);
  const reviewed = await optimizeEventYield({ ...args, rules });
  assert.equal(reviewed.practical.candidateCacheHit, false);
  assert.equal(reviewed.scoringCoverage.complete, true);
  assert.equal(reviewed.practical.scoreCacheHits, 0);
});

test('a reward ceiling witness cannot bypass a blocked skill on a replacement card', async () => {
  const args = { ...eventYieldOracleFixture(), includeChallenge: false };
  for (const row of args.rules.tables.LiveScoreRank) row._requiredScore = row._liveScoreRank;
  args.rules.tables.SupportCard[0]._supportSkillId01 = 3;
  const levels = attachSkillSemantics(args.rules);
  const witness = await optimizeEventYield({ ...args, witnessOnly: true });
  assert.equal(witness.practical.ceilingWitness.success, true);
  assert.ok(witness.results[0].draft.slots.every(s => s.supportCardId !== 'support-card-1'));
  levels['SupportSkill:3:1'].status = 'blocked';
  const report = await optimizeEventYield(args);
  assert.equal(report.scoringCoverage.complete, false);
  assert.equal(report.scoringCoverage.unsupportedPairs[0].sourceCardId, 'support-card-1');
  assert.notEqual(report.certifiedSearch?.bestProven, true);
  assert.ok(report.results.length);
});

test('arena seeds, LUCK replacements and trial lineups respect actual missions and leader roles', async () => {
  const missions = [3, 3, 3];
  const { rules, chart, draft } = fixture({ copies: 0, missions });
  rules.tables.MemberCard.push({ ...rules.tables.MemberCard[0], _id: 6, _gekisouSkillID: 11 });
  const music = rules.tables.LiveMusic.find(m => m._id === 100001);
  Object.assign(rules.tables.LiveMusic.find(m => m._id === 100002), music,
    { _id: 100002, _gekisouMission1: 2, _gekisouMission2: 2, _gekisouMission3: 2 });
  const luckChart = { ...chart, id: 'music-chart-10000203', trackId: 'music-100002' };
  const levels = attachSkillSemantics(rules);
  levels['LeaderSkill:1:5'].status = levels['GekisouSkill:11:5'].status = 'blocked';
  const stage = { bandId: 1, musicType: 99, missions, participantCount: 2 };
  const songs = [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }];
  const arena = await searchArenaTeams({ rules, stage, songs, cardScope: 'reference', skillPreferences: { preference: 'count' } });
  assert.equal(arena.excludedSkills.length, 2);
  assert.ok(arena.candidates.length);
  for (const { draft } of arena.candidates) {
    assert.notEqual(draft.slots[2].memberCardId, 'member-card-3');
    assert.ok(draft.slots.every(s => s.memberCardId !== 'member-card-6'));
  }
  const comparisonTeam = { id: 'saved', name: '固定队', draft };
  await assert.rejects(searchArenaTeams({ rules, stage, songs, cardScope: 'reference', comparisonTeam, fixedTeam: true }), /技能暂不能完整计算/);
  const luck = await createLuckCandidateSource(rules, null, stage, [luckChart], { cardScope: 'reference', comparisonTeam });
  assert.deepEqual(luck.candidates.find(c => c.id === luck.comparisonId).draft.slots, draft.slots);
  assert.deepEqual(luck.excludedSkills.map(s => s.family), ['LeaderSkill']);
  const neighbours = await luck.neighbours(luck.seeds);
  assert.ok(neighbours.length);
  assert.ok([...luck.seeds, ...neighbours].every(c => c.draft.slots[2].memberCardId !== 'member-card-3'));
  const trial = createTrialEvaluator(rules, { mode: 'gekisou', tasks: [{ kind: 156, target: 1000 }],
    scope: 'reference', profile: 'ideal', draft });
  for (const song of [chart, luckChart, chart]) {
    const report = await trial(song, song);
    assert.equal(report.excludedSkills.length, song === chart ? 2 : 1);
    assert.ok(report.results.every(r => r.team.slots[2].memberCardId !== 'member-card-3'));
  }
});
