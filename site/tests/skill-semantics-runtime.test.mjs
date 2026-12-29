import assert from 'node:assert/strict';
import test from 'node:test';
import { createFormalSkillResolver } from '../../packages/scoring/scoring-rules/formal-skills.mjs';
import { createFormationCalculator } from '../../packages/scoring/scoring-rules/formation-power.mjs';
import { createGekisouTeamResolver } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { compileGekisouEffects } from '../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { inspectPublishedSkillsCompatibility } from '../../packages/scoring/scoring-rules/scoring-compatibility.mjs';
import { skillMechanismIssue } from '../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import { eventYieldOracleFixture } from './helpers/event-yield-oracle-fixture.mjs';
import { attachSkillSemantics } from './helpers/skill-semantics-fixture.mjs';

const pending = mechanismId => ({ status: 'blocked', mechanismId, reasonCodes: ['new_combination_review'] });
const pool = { memberCards: [1, 2].map(n => ({ id: `member-card-${n}` })),
  supportCards: [1, 2].map(n => ({ id: `support-card-${n}` })) };

test('ordinary skill decisions use real levels, including rank mapping, and respect muted sources', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  levels['LiveSkill:1:5'] = pending('live');
  levels['SupportSkill:1:4'] = pending('support');
  const rank = rules.tables.SupportCardRank.find(row => row._group === 1 && row._rank === 3);
  rank._supportSkill01Level = 4;
  const resolve = createFormalSkillResolver(rules);
  assert.equal(resolve(draft).length, 5);
  draft.modifiers.growth['member-card-1'].skillLevel = 5;
  assert.throws(() => resolve(draft), e => {
    const issue = skillMechanismIssue(e);
    return issue.sourceCardId === 'member-card-1' && issue.mechanismId === 'live' && issue.level === 5;
  });
  assert.equal(resolve(draft, 'member-card-1')[0].liveEffects.length, 0);
  draft.modifiers.growth['support-card-1'].rank = 3;
  assert.throws(() => resolve(draft), e => skillMechanismIssue(e).mechanismId === 'support' && e.detail.level === 4);
});

test('ordinary support triggers are recognized by their condition, independent of group, skill and effect IDs', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const t = rules.tables;
  const previous = createFormalSkillResolver(rules)(draft)[0].extensionMs;
  const source = t.SupportSkillEffect.filter(row => row._supportSkillID === 1 && row._level === 1);
  t.SupportCard[0]._supportSkillId01 = 991;
  t.SkillConditionSet.push({ _id: 992, _group: 992, _conditionIds: [993] });
  t.SkillCondition.push({ _id: 993, _conditionType: 4010, _isPositive: true, _conditionTargetIDs: [], _conditionValues: [] });
  t.SupportSkillEffect.push(...source.map((row, i) => ({ ...row, _id: 994 + i, _supportSkillID: 991,
    _skillTriggerConditionGroup: 992, _effectValue: row._effectValue + 277 })));
  const levels = attachSkillSemantics(rules);
  levels['SupportSkill:991:1'] = levels['SupportSkill:1:1'];
  assert.equal(previous, 500);
  assert.equal(createFormalSkillResolver(rules)(draft)[0].extensionMs, 777);
  t.SkillCondition.at(-1)._isPositive = false;
  assert.throws(() => createFormalSkillResolver(rules)(draft), { code: 'unsupported_skill_mechanism' });
});

test('both Gekisou families check the selected mission before applying a block', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  levels['GekisouSupportSkill:31:1'] = pending('support');
  assert.doesNotThrow(() => compileGekisouEffects(rules, draft, false, [3]));
  assert.throws(() => compileGekisouEffects(rules, draft, false, [2]), e => skillMechanismIssue(e).sourceCardId === 'support-card-1');
  levels['GekisouSkill:7:1'] = pending('member');
  assert.doesNotThrow(() => compileGekisouEffects(rules, draft, true, [3]));
  assert.throws(() => compileGekisouEffects(rules, draft, true, [2]), e => skillMechanismIssue(e).mechanismId === 'member');
});

test('a blocked leader affects only the leader choice, including relaxed search and diagnostics', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  levels['LeaderSkill:4:1'] = pending('unsupported-leader');
  const calc = createFormationCalculator(rules);
  assert.ok(calc.calculate(draft).total.total > 0);
  [draft.slots[0], draft.slots[2]] = [draft.slots[2], draft.slots[0]];
  assert.throws(() => calc.calculate(draft), e => skillMechanismIssue(e).sourceCardId === 'member-card-1');
  assert.throws(() => calc.calculateSlotUpperBound(draft, 1), e => skillMechanismIssue(e).mechanismId === 'unsupported-leader');
  const report = inspectPublishedSkillsCompatibility(rules, pool);
  assert.equal(report.status, 'partial');
  assert.equal(report.leaderChecks, 10);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].family, 'LeaderSkill');
});

test('a leader operation rejected by the runtime is grouped even when its target is another member', () => {
  const { rules } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  const effect = rules.tables.LeaderSkillEffect.find(row => row._leaderSkillID === 4 && row._level === 1);
  effect._skillEffectType = 99888;
  effect._skillTargetIDs = [rules.tables.SkillTarget.find(row => row._skillTargetType === 3 && row._bandID === 2)._id];
  const report = inspectPublishedSkillsCompatibility(rules, pool);
  assert.equal(report.issues.length, 1);
  assert.equal(report.pendingMechanisms[0].mechanismId, levels['LeaderSkill:4:1'].mechanismId);
  assert.deepEqual(report.pendingMechanisms[0].reasonCodes, ['runtime_unsupported']);
});

test('the reviewed zero-condition default uses one in exact and upper-bound paths and never masks missing data', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const member = rules.tables.MemberCard.find(row => row._id === 3);
  member._leaderSkillID = 999;
  const effect = { _id: 999, _level: 1, _leaderSkillID: 999, _skillConditionGroup: 0,
    _skillEffectType: 1503, _skillCumulativeConditionID: 0, _skillTargetIDs: [], _effectValue: 4000 };
  rules.tables.LeaderSkillEffect.push(effect);
  const calc = createFormationCalculator(rules);
  assert.throws(() => calc.calculate(draft), /Unsupported leader cumulative condition/);
  const levels = attachSkillSemantics(rules);
  assert.throws(() => calc.calculateSlotUpperBound(draft, 0), /Unsupported leader cumulative condition/);
  levels['LeaderSkill:999:1'].identityWithoutCondition = true;
  assert.deepEqual(calc.calculate(draft).slots.map(slot => slot.ratesBP.leader), Array(5).fill([4000, 0, 0]));
  assert.deepEqual(calc.calculateSlotUpperBound(draft, 0).ratesBP.leader, [4000, 0, 0]);
  assert.equal(effect._skillEffectType, 1503);
  effect._skillCumulativeConditionID = 99999;
  assert.throws(() => calc.calculate(draft), /Missing leader cumulative condition/);
});

test('one pending group covers all public sources without implicating partners or hiding another skill', () => {
  const { rules } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  levels['GekisouSkill:7:5'] = pending('mission');
  levels['GekisouSkill:1:5'] = pending('not-published');
  const t = rules.tables;
  t.SupportCard[0]._supportSkillId02 = 2;
  levels['SupportSkill:2:5'] = pending('second-slot');
  const effect = t.SupportSkillEffect.find(row => row._supportSkillID === 1 && row._level === 5);
  effect._skillEffectType = 98765;
  const report = inspectPublishedSkillsCompatibility(rules, pool);
  assert.equal(report.status, 'partial');
  const groups = new Map(report.pendingMechanisms.map(g => [g.mechanismId, g]));
  assert.equal(groups.size, 3);
  assert.deepEqual(groups.get('mission').affected.map(ref => ref.sourceCardId), ['member-card-1', 'member-card-2']);
  assert.deepEqual(groups.get('second-slot').affected.map(ref => ref.sourceCardId), ['support-card-1']);
  assert.deepEqual(groups.get('SupportSkill:1:5').reasonCodes, ['runtime_unsupported']);
  assert.deepEqual(groups.get('SupportSkill:1:5').affected.map(ref => ref.sourceCardId), ['support-card-1', 'support-card-2']);
  assert.equal(report.issues.length, 5);
});

test('a missing or mismatched projection entry is a data failure, not a skippable candidate', () => {
  const { rules, draft } = eventYieldOracleFixture();
  const levels = attachSkillSemantics(rules);
  delete levels['LiveSkill:1:1'];
  assert.throws(() => createFormalSkillResolver(rules)(draft), /Missing or invalid skill semantics/);
  levels['LiveSkill:1:1'] = { ...pending('missing'), reasonCodes: ['missing_condition:555'] };
  assert.throws(() => createFormalSkillResolver(rules)(draft), /Invalid skill data/);
  rules.skillSemantics.sourceReleaseId = 'other';
  assert.throws(() => createFormationCalculator(rules).calculate(draft), /release mismatch/);
});

function bandSkillFixture() {
  const { rules, draft } = eventYieldOracleFixture();
  const t = rules.tables;
  const song = t.LiveMusic.find(m => 'music-' + m._id === draft.selectedSongId);
  song._bandIDs = [1];
  song._bestMusicTagIDs = [2];
  const other = t.LiveMusic.find(m => m !== song);
  other._bandIDs = [2];
  other._bestMusicTagIDs = [1];
  for (const [code, base] of [[3001, 90100], [4013, 90200]]) {
    for (const i of [0, 1]) {
      const id = base + i;
      t.SkillCondition.push({ _id: id, _conditionType: code, _conditionValues: [], _conditionTargetIDs: [3], _isPositive: Boolean(i) });
      t.SkillConditionSet.push({ _id: id, _group: id, _conditionIds: [id] });
    }
  }
  for (const [family, field, values, base] of [
    ['LiveSkill', '_liveSkillID', [5100, 8800], 90100],
    ['SupportSkill', '_supportSkillID', [700, 1400], 90200],
    ['GekisouSkill', '_gekisouSkillID', [2, 4], 90100],
    ['GekisouSupportSkill', '_gekisouSupportSkillID', [150, 250], 90200],
  ]) {
    const effects = t[family + 'Effect'], template = effects[0];
    const card = family.includes('Support') ? t.SupportCard[0] : t.MemberCard[0];
    card[family.includes('Support') ? field.replace('ID', 'Id01') : field] = 90000;
    if (family.startsWith('Gekisou')) t[family].push({ ...t[family].find(r => r._id === template[field]), _id: 90000 });
    for (const [i, value] of values.entries()) for (let level = 1; level <= 5; level++) {
      effects.push({ ...template, _id: 90000 + i * 5 + level, _level: level, [field]: 90000,
        _skillConditionGroup: base + i, _effectValue: value });
    }
  }
  attachSkillSemantics(rules);
  return { rules, draft, song, other };
}

test('formation and song bands select independent, mutually exclusive ordinary and JUST effects', () => {
  const { rules, draft, song, other } = bandSkillFixture();
  for (const dynamic of [false, true]) {
    const resolve = createFormalSkillResolver(rules, { dynamic });
    for (const pure of [true, false]) for (const music of [song, other]) {
      draft.slots[4].memberCardId = pure ? 'member-card-5' : 'member-card-6';
      draft.selectedSongId = 'music-' + music._id;
      const { liveEffects, extensionMs } = resolve(draft)[0];
      assert.deepEqual(liveEffects.map(e => e.active), [!pure, pure]);
      assert.ok(liveEffects.every(e => e.formationDependent));
      if (dynamic) assert.deepEqual(liveEffects.map(e => e.condition.active), [!pure, pure]);
      assert.equal(extensionMs, music === song ? 1400 : 700);
      const effects = compileGekisouEffects(rules, draft, dynamic, [3]).filter(e => !e.slotIndex);
      for (const e of effects) assert.equal(Boolean(e.programs._skillConditionGroup.match({})), e.active);
      assert.deepEqual(effects.filter(e => e.active).map(e => e.definition._effectValue), [pure ? 4 : 2, music === song ? 250 : 150]);
    }
  }
  const team = createGekisouTeamResolver(rules);
  for (const music of [song, other, song]) {
    const cached = team({ ...draft, selectedSongId: 'music-' + music._id }, [3, 3, 3], { dynamic: true, reuse: true });
    assert.equal(cached.perfect[0].extensionMs, music === song ? 1400 : 700);
  }
  assert.equal(inspectPublishedSkillsCompatibility(rules, pool).status, 'compatible');
});

test('an explicitly bandless song is distinct from missing or ambiguous song data', () => {
  const { rules, draft, song } = bandSkillFixture();
  const resolve = createFormalSkillResolver(rules);
  song._bandIDs = [];
  assert.equal(resolve(draft)[0].extensionMs, 700);
  for (const bands of [undefined, [1, 2], ['1']]) {
    song._bandIDs = bands;
    assert.throws(() => resolve(draft), { code: 'unsupported_skill_mechanism' });
    assert.throws(() => compileGekisouEffects(rules, draft, true, [3]), { code: 'unsupported_skill_mechanism' });
  }
  song._bandIDs = [1];
  assert.throws(() => resolve({ ...draft, selectedSongId: null }), { code: 'unsupported_skill_mechanism' });
  rules.tables.SkillCondition.find(c => c._id === 90100)._conditionValues = [25];
  assert.throws(() => resolve(draft), { code: 'unsupported_skill_mechanism' });
});
