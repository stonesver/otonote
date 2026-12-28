import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepareLuckReferenceSection, prepareLuckReferenceScenarios, createLuckReferenceRanker, luckReferenceLeaders } from '../../packages/scoring/scoring-rules/arena-luck-reference.mjs';
import { rankGekisouSection } from '../../packages/scoring/scoring-rules/gekisou-ranking.mjs';
import { createLuckReferenceTeams } from '../src/lib/arena-luck-reference-teams.mjs';
import { createLuckCandidateSource, luckSkillTradeoffs, selectLuckSeeds } from '../src/lib/arena-luck-candidates.mjs';
import { createFormationCalculator } from '../../packages/scoring/scoring-rules/formation-power.mjs';
import { createInventoryManager } from '../src/lib/inventory-manager.mjs';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';

const section = (luckPoints, noteScore = 100, perfectCount = 10) => ({ missionType: 2, luckPoints, noteScore, perfectCount, bonuses: [300, 220, 160, 100, 100] });
const team = (id, points, noteScore = 1000) => ({ id, songs: [{ samples: points.map(points => ({ noteScore, sections: [section(points), section(points), section(points)] })) }] });

test('lower-power cards with stronger applicable RUSH scoring survive the ordinary power shortlist', () => {
  const rows = [
    { id: 'power', family: 'rush', power: 142, effects: [600, 90, 460] },
    { id: 'band-branch', family: 'rush', power: 140, effects: [600, 90, 500] },
    { id: 'weak', family: 'rush', power: 139, effects: [600, 90, 450] },
    { id: 'gauge', family: 'gauge', power: 120, effects: [700, 90, 460] }
  ];
  assert.ok(!selectLuckSeeds(rows, 1).some(row => row.id === 'band-branch'));
  assert.deepEqual(luckSkillTradeoffs(rows, row => row.effects).map(row => row.id), ['power', 'band-branch', 'gauge']);
});

test('reference lookup exactly matches room-by-room ranking including duplicate opponents and ties', () => {
  const rooms = [[], [section(10), section(10), section(20), section(30)],
    [section(10, 101), section(10, 100, 11), section(10), section(0)],
    [section(10), section(10), section(10), section(10)]];
  const lookup = prepareLuckReferenceSection(rooms, 5);
  for (const points of [0, 1, 9, 10, 11, 20, 21, 30, 100]) for (const score of [99, 100, 101]) for (const perfect of [9, 10, 11]) {
    const own = section(points, score, perfect), expected = Array(5).fill(0);
    for (const room of rooms) expected[rankGekisouSection(own, room, 2) - 1] += 1 / rooms.length;
    const result = lookup(own);
    assert.deepEqual([...result.probabilities], expected);
    assert.equal(result.deniedBonus, rooms.filter(room => room.length && room.every(other =>
      rankGekisouSection(other, [own], 2) === 2)).length * 80 / rooms.length);
  }
});

test('overtaking a section leader can favor a lower scoring team, but shared first denies no bonus', () => {
  const opponent = section(15);
  opponent.bonuses = [400, 310, 250, 140, 140];
  const lookup = prepareLuckReferenceSection([[opponent, opponent]], 5);
  const rank = createLuckReferenceRanker([{ weight: 1 }], [{ id: 'one', sections: [[lookup, lookup, lookup]] }]);
  const sr = team('LUCK SR', [20]), ssr = team('off-mission SSR', [10], 1300);
  const rows = rank([ssr, sr]);
  assert.deepEqual(rows.map(r => [r.id, r.referenceMeanScore, r.referenceScenarios[0].deniedBonus, r.worstLoss]),
    [[sr.id, 1900, 270, 0], [ssr.id, 1960, 0, 210]]);
  assert.equal(rank([team('large lead', [10], 1600), sr])[0].id, 'large lead');
  const tie = rank([team('tie', [15], 1300), sr])[0];
  assert.equal(tie.id, 'tie');
  assert.equal(tie.expectedFirsts, 3);
  assert.equal(tie.referenceScenarios[0].deniedBonus, 0);
});

test('the weighted section-first leader survives truncation and enters refinement even with a large score deficit', () => {
  const lookup = prepareLuckReferenceSection([[section(15)]], 5);
  const rank = createLuckReferenceRanker([{ weight: 1 }, { weight: 3 }], [{ id: 'one', sections: Array(2).fill([lookup, lookup, lookup]) }]);
  const make = (id, a, b, score) => ({ id, songs: [a, b].map(points => team(id, [points], score).songs[0]) });
  const teams = Array.from({ length: 25 }, (_, i) => make(String(i), 20, 10, 5000 + i));
  const rows = rank([...teams, make('contest', 10, 20, 1000)], { limit: 24, includeScoreLeaders: true });
  assert.equal(rows.at(-1).expectedFirsts, 2.25);
  assert.ok(luckReferenceLeaders(rows).some(r => r.id === 'contest'));
});

test('full-card seeds combine a matching SR member and multiple point supports before single swaps', async () => {
  const rules = JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json', import.meta.url)));
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  const songs = [{ trackId: 'music-100001', difficulty: 'expert', weight: 1 }];
  const { seeds } = await createLuckCandidateSource(rules, null, context, songs, { cardScope: 'reference' });
  const stacked = ({ draft }) => draft.slots.some(s => s.memberCardId === 'member-card-28') &&
    [37, 42, 44].every(id => draft.slots.some(s => s.supportCardId === 'support-card-' + id));
  assert.ok(seeds.some(stacked));
  assert.ok(seeds.some(c => c.draft.slots.some(s => s.memberCardId === 'member-card-53')));
  assert.ok(stacked(createLuckReferenceTeams(rules, seeds).at(-1).teams[0]));
});

test('joint point/score outcomes are settled before averaging, with exact reward rounding retained', () => {
  const lookup = prepareLuckReferenceSection([[section(15)]], 5);
  const scenarios = [{ id: 'one', label: 'one', sections: [[lookup, lookup, lookup]] }];
  const a = team('A', [10, 20]), b = team('B', [10, 20]);
  a.songs[0].samples[0].sections.forEach(s => s.bonuses = [30, 10, 5, 3, 3]);
  a.songs[0].samples[1].sections.forEach(s => s.bonuses = [300, 100, 50, 30, 30]);
  b.songs[0].samples[0].sections.forEach(s => s.bonuses = [300, 100, 50, 30, 30]);
  b.songs[0].samples[1].sections.forEach(s => s.bonuses = [30, 10, 5, 3, 3]);
  const rows = createLuckReferenceRanker([{ weight: 1 }], scenarios)([a, b]);
  assert.equal(rows[0].id, 'A');
  assert.equal(rows[0].referenceScenarios[0].score, 1465);
  assert.equal(rows[1].referenceScenarios[0].score, 1195);
  assert.deepEqual(rows[0].referenceScenarios[0].firstRates, [0.5, 0.5, 0.5]);
});

test('reference regret retains one whole-pool alternative and preserves scoring/scenario search leaders', () => {
  const make = (id, values) => ({ id, songs: values.map(noteScore => ({ samples: [{ noteScore, sections: [section(10), section(10), section(10)] }] })) });
  const scenarios = [{ id: 'test', label: 'test', sections: Array.from({ length: 2 }, () => [0, 1, 2].map(() => prepareLuckReferenceSection([[]], 5))) }];
  const teams = [make('A', [120, 60]), make('B', [100, 100]), make('C', [60, 120])];
  assert.equal(createLuckReferenceRanker([{ weight: 1 }, { weight: 1 }], scenarios)(teams)[0].id, 'B');
  assert.equal(createLuckReferenceRanker([{ weight: 3 }, { weight: 1 }], scenarios)(teams)[0].id, 'A');
  const low = prepareLuckReferenceSection([[section(5)]], 5), high = prepareLuckReferenceSection([[section(50)]], 5);
  const rank = createLuckReferenceRanker([{ weight: 1 }], [{ id: 'low', label: 'low', sections: [[low, low, low]] }, { id: 'high', label: 'high', sections: [[high, high, high]] }]);
  const rows = rank([team('score', [10], 1500), team('points', [100], 1000), team('balance', [60], 1300)], { limit: 1, includeScoreLeaders: true });
  assert.ok(luckReferenceLeaders(rows).some(row => row.id === 'score'));
  assert.ok(luckReferenceLeaders(rows).some(row => row.id === 'balance'));
});

test('reference bank uses actual legal growth, immutable seeds and independently sampled rooms', async () => {
  const { rules, chart } = fixture({ missions: [2, 2, 2], copies: 0 });
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  const songs = [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }];
  const source = await createLuckCandidateSource(rules, null, context, songs, { cardScope: 'reference', limit: 6 });
  const before = structuredClone(source.candidates), scenarios = createLuckReferenceTeams(rules, source.candidates);
  const power = createFormationCalculator(rules);
  for (const scenario of scenarios) for (const opponent of scenario.teams) {
    assert.ok(power.calculate(opponent.draft).total.total > 0);
    for (const slot of opponent.draft.slots) {
      assert.equal(opponent.draft.modifiers.growth[slot.memberCardId].gekisouSkillLevel, scenario.level);
      assert.equal(opponent.draft.modifiers.growth[slot.supportCardId].rank, scenario.level);
    }
  }
  assert.deepEqual(source.candidates, before);
  const bank = [{ id: 'test', label: 'test', teams: [team('x', [0, 100])] }];
  const prepared = prepareLuckReferenceScenarios(bank, { participants: 5, rooms: 4096, seed: 123 });
  const { probabilities: probability } = prepared[0].sections[0][0](section(50));
  // Four opponents sampled independently: all below with probability 1/16,
  // even though the room deliberately repeats one legal formation.
  assert.ok(Math.abs(probability[0] - 1 / 16) < 0.02);
});

test('cached reference ranking agrees after appends, reordering and removals', () => {
  const scenarios = prepareLuckReferenceScenarios([{ id: 'test', label: 'test', teams: [team('x', [0, 10, 20])] }], { participants: 5, rooms: 64 });
  const songs = [{ weight: 1 }], teams = [team('A', [0, 20]), team('B', [10, 15])], rank = createLuckReferenceRanker(songs, scenarios);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(rank(teams), createLuckReferenceRanker(songs, scenarios)(teams));
    teams.reverse(); teams[0].songs[0].samples.push(...team('append', [i * 7]).songs[0].samples);
  }
  assert.deepEqual(rank(teams.slice(1)), createLuckReferenceRanker(songs, scenarios)(teams.slice(1)));
});

test('LUCK seed and replacement power uses current growth, song, links and actual leader target counts', async () => {
  const { rules } = fixture({ copies: 0 });
  const t = rules.tables;
  t.MemberCard.push({ ...t.MemberCard[0], _id: 6, _cardType: 1 });
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6, _cardType: 1 });
  // Count type-1 members, capped at five. Switching cards on the same
  // character changes the count even when the leader remains unchanged.
  for (const effect of t.LeaderSkillEffect) if (effect._leaderSkillID === 4) {
    effect._skillEffectType = 1503;
    effect._skillCumulativeConditionID = 12;
  }
  const inventoryManager = createInventoryManager(rules), inventory = inventoryManager.empty();
  for (const kind of ['member', 'support']) for (let i = 1; i <= 6; i++) {
    const id = `${kind}-card-${i}`;
    inventory[`${kind}CardIds`].push(id);
    inventory.growth[id] = inventoryManager.preset(id, kind, i === 6 ? 'maximum' : 'minimum');
  }
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  const power = createFormationCalculator(rules);
  for (const [cardScope, trackId] of [['owned', 'music-100001'], ['reference', 'music-100002']]) {
    const profile = { inventory, account: { tgwCardRank: 5, characterRanks: { 1: 15 } } };
    const source = await createLuckCandidateSource(rules, profile, context, [{ trackId, difficulty: 'expert' }], { cardScope, limit: 1 });
    const rows = await source.neighbours(source.seeds, Infinity);
    assert.deepEqual(new Set(rows.map(row => row.family)), new Set(['队长调整', '留影重配', '普通成员替换', '普通留影替换']));
    for (const row of [...source.seeds, ...rows]) assert.equal(row.power, power.calculate(row.draft).total.total);
  }
});

test('a larger leader ceiling cannot win an exact constrained power tie against an earlier leader', async () => {
  const { rules } = fixture({ copies: 0 });
  const t = rules.tables;
  // One matching member makes the cumulative and fixed bonuses equal.
  // The cumulative leader can reach five matches in the relaxed model.
  for (const member of t.MemberCard) member._leaderSkillID = member._id === 1 ? 3 : 4;
  for (const effect of t.LeaderSkillEffect) if ([3, 4].includes(effect._leaderSkillID)) {
    effect._skillTargetIDs = [3];
    effect._effectValue = 1200;
    effect._skillEffectType = effect._leaderSkillID === 3 ? 1003 : 1503;
    effect._skillCumulativeConditionID = effect._leaderSkillID === 3 ? 0 : 12;
  }
  t.SupportCard.push({ ...t.SupportCard[0], _id: 6, _gekisouSupportSkillId01: 31,
    _performancePowerMax: 1, _technicPowerMax: 1, _visualPowerMax: 1 });
  const context = { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 };
  const songs = [{ trackId: 'music-100001', difficulty: 'expert' }];
  const { seeds } = await createLuckCandidateSource(rules, null, context, songs, { cardScope: 'reference' });
  const selected = seeds.find(row => row.name === 'RUSH 得分').draft;
  assert.equal(selected.slots[2].memberCardId, 'member-card-1');
  const other = structuredClone(selected), power = createFormationCalculator(rules);
  [other.slots[0], other.slots[2]] = [other.slots[2], other.slots[0]];
  assert.equal(power.calculate(selected).total.total, power.calculate(other).total.total);
  assert.ok(power.calculateSlotUpperBound(other, 1).total.total > power.calculateSlotUpperBound(selected, 1).total.total);
});
