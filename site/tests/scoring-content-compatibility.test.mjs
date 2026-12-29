import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspectPublishedSkillsCompatibility } from '../../packages/scoring/scoring-rules/scoring-compatibility.mjs';

const baseline = JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json', import.meta.url)));
const catalog = { memberCards: baseline.tables.MemberCard.map(row => ({ id: `member-card-${row._id}` })),
  supportCards: baseline.tables.SupportCard.map(row => ({ id: `support-card-${row._id}` })) };
const memberEffect = rules => rules.tables.GekisouSkillEffect.find(row => row._gekisouSkillID === rules.tables.MemberCard[0]._gekisouSkillID && row._level === 5);

test('all public levels report compatibility without coupling content publication to scoring', () => {
  const result = inspectPublishedSkillsCompatibility(baseline, catalog);
  assert.equal(result.checks, (catalog.memberCards.length + catalog.supportCards.length - 1) * 5);
  assert.equal(result.status, 'compatible');
  assert.deepEqual(result.issues, []);
});
test('a new level-five mechanism is reported with its public card and level', () => {
  const rules = structuredClone(baseline);
  memberEffect(rules)._skillEffectType = 98765;
  const result = inspectPublishedSkillsCompatibility(rules, catalog);
  assert.equal(result.status, 'partial');
  assert.ok(result.issues.some(i => i.memberCardId === 'member-card-1' && i.level === 5 &&
    i.code === 'unsupported_skill_mechanism' && /effect 98765/.test(i.message)));
  assert.equal(result.checks, inspectPublishedSkillsCompatibility(baseline, catalog).checks);
});
test('conditions, cumulative rules and missing level data are distinguished in diagnostics', () => {
  for (const change of ['condition', 'cumulative', 'missing']) {
    const rules = structuredClone(baseline), effect = memberEffect(rules);
    if (change === 'condition') {
      effect._skillConditionGroup = 98765;
      rules.tables.SkillConditionSet.push({ _id: 98765, _group: 98765, _conditionIds: [98765] });
      rules.tables.SkillCondition.push({ _id: 98765, _conditionType: 98765 });
    } else if (change === 'cumulative') {
      effect._skillCumulativeConditionID = 98765;
      rules.tables.SkillCumulativeCondition.push({ _id: 98765, _skillCumulativeConditionType: 98765 });
    } else rules.tables.GekisouSkillEffect = rules.tables.GekisouSkillEffect.filter(row => row !== effect);
    const result = inspectPublishedSkillsCompatibility(rules, catalog);
    assert.equal(result.status, 'partial');
    assert.ok(result.issues.some(i => i.code === (change === 'missing' ? 'invalid_skill_data' : 'unsupported_skill_mechanism')));
  }
});
test('support ranks and ordinary effects use the same diagnostic path', () => {
  const rules = structuredClone(baseline), support = rules.tables.SupportCard.find(row => row._gekisouSupportSkillId01);
  rules.tables.GekisouSupportSkillEffect.filter(row => row._gekisouSupportSkillID === support._gekisouSupportSkillId01 && row._level === 5)
    .forEach(row => { row._skillEffectType = 98765; });
  assert.ok(inspectPublishedSkillsCompatibility(rules, catalog).issues.some(i => i.level === 5 && /effect 98765/.test(i.message)));
  const ordinary = structuredClone(baseline);
  ordinary.tables.LiveSkillEffect.find(row => row._liveSkillID === ordinary.tables.MemberCard[0]._liveSkillID && row._level === 5)._skillEffectType = 98765;
  assert.ok(inspectPublishedSkillsCompatibility(ordinary, catalog).issues.some(i => /Unsupported live effect/.test(i.message)));
});
test('unreferenced future rows do not misreport coverage of public cards', () => {
  const rules = structuredClone(baseline);
  rules.tables.GekisouSkillEffect.push({ ...memberEffect(rules), _id: 98765, _gekisouSkillID: 98765, _skillEffectType: 98765 });
  assert.equal(inspectPublishedSkillsCompatibility(rules, catalog).status, 'compatible');
});
test('missing public cards report unavailable or invalid data, not empty successful coverage', () => {
  assert.equal(inspectPublishedSkillsCompatibility(baseline, {}).status, 'unavailable');
  assert.equal(inspectPublishedSkillsCompatibility(baseline, { memberCards: [], supportCards: [] }).status, 'unavailable');
  assert.equal(inspectPublishedSkillsCompatibility(baseline, { ...catalog, memberCards: [{ id: 'member-card-99999' }] }).status, 'partial');
});

// Synthetic definitions exercise the current vocabulary without publishing a
// private Master snapshot. Both live modes use the same ordinary lifecycle.
import { eventYieldOracleFixture } from './helpers/event-yield-oracle-fixture.mjs';
import { createFormalSkillResolver } from '../../packages/scoring/scoring-rules/formal-skills.mjs';
import { createFormalSongCalculator } from '../../packages/scoring/scoring-rules/formal-song-score.mjs';
import { createPerformanceSongCalculator, createPerformanceTemplate } from '../../packages/scoring/scoring-rules/formal-performance-replay.mjs';
import { createFormationCalculator } from '../../packages/scoring/scoring-rules/formation-power.mjs';
import { createOrdinarySkillLifecycle } from '../../packages/scoring/scoring-rules/formal-performance-state.mjs';
import { createFrameClock, skillEndFrame } from '../../packages/scoring/scoring-rules/formal-frame-clock.mjs';
import { TIMING_PERFORMANCE_VERSION } from '../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { optimizeInventory } from '../src/lib/inventory-optimizer.mjs';

function ordinaryFixture() {
  const { rules:r, chart:c, draft:d } = eventYieldOracleFixture();
  c.notes = Array.from({length:40},(_,i)=>({id:`synthetic-${i}`,type:'tap',tick:900+i*100}));
  for (const row of r.tables.LiveSkillEffect) row._effectValue=0;
  for (const row of r.tables.SupportCard) row._supportSkillId01=row._supportSkillId02=0;
  r.tables.SupportCard.find(row=>row._id===1)._supportSkillId01=990;
  r.tables.SupportCardRank.forEach(row=>row._supportSkill01Level=1);
  r.tables.SkillCondition.push({_id:990,_conditionType:5000,_conditionValues:[],_isPositive:true,_conditionTargetIDs:[3]});
  r.tables.SkillConditionSet.push({_id:990,_group:990,_conditionIds:[990]});
  const effect={...r.tables.SupportSkillEffect[0],_id:990,_supportSkillID:990,_level:1,_skillTriggerConditionGroup:53,
    _skillTriggerType:1,_skillConditionGroup:990,_skillReleaseConditionGroup:0,_skillCumulativeConditionID:0,
    _maxEffectValue:0,_effectExecuteLimitCount:0,_effectExecuteLimitResetConditionGroup:0,_effectLimitCount:0,
    _skillTargetIDs:[],_activationTimeSecond:5};
  r.tables.SupportSkillEffect.push(effect);
  return {r,c,d,effect};
}

test('ordinary cumulative support ramps at matching judgements, caps, expires and resets for each run',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:2000,_maxEffectValue:12000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[4],_conditionTargetIDs:[41,46],_maxCumulativeCount:6});
  const ideal=createFormalSongCalculator(r,c,{scorePrecision:'screen'}).calculate(d,{includeTrace:true});
  assert.ok(ideal.skillScoreGain>0);
  const performance=createPerformanceTemplate(r,c); performance.skillOrder=ideal.bestOrder;
  const explicit=createPerformanceSongCalculator(r,c,{performance}).calculate(d,{includeTrace:true});
  assert.equal(explicit.expectedScore,ideal.maximumScore);
  const increments=explicit.skillTrace.filter(t=>t.action==='cumulative');
  assert.deepEqual(increments.map(t=>t.count),[1,2,3,4,5,6]);
  assert.equal(increments.at(-1).rate,Math.fround(1.2));
  assert.ok(explicit.skillPlayback.variants[0].commands.some(cmd=>cmd.ownerId===2&&cmd.general<0));
  assert.deepEqual(createPerformanceSongCalculator(r,c,{performance}).calculate(d).expectedScore,explicit.expectedScore);
  performance.judgements.forEach((n,i)=>{n.judgement=i%2?4:6;});
  const mixed=createPerformanceSongCalculator(r,c,{performance}).calculate(d,{includeTrace:true});
  assert.ok(mixed.skillTrace.filter(t=>t.action==='cumulative').length<increments.length);
  effect._skillCumulativeConditionID=99999;
  assert.throws(()=>createFormalSkillResolver(r)(d),/Cumulative/);
});

test('AP cumulative scores depend on frame alignment and activation-note timing even with the same best order',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  c.notes=Array.from({length:10},(_,i)=>({id:`timing-${i}`,type:'tap',tick:900+i*100}));
  Object.assign(effect,{_skillEffectType:2001,_effectValue:2000,_maxEffectValue:8000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[2],_conditionTargetIDs:[41,46],_maxCumulativeCount:4});
  const ideal=createFormalSongCalculator(r,c).calculate(d);
  const run=({phase=0,activationOffset=0}={})=>{
    const performance=createPerformanceTemplate(r,c);
    performance.version=TIMING_PERFORMANCE_VERSION;
    performance.skillOrder=ideal.bestOrder;
    performance.frames=Array.from({length:700},(_,i)=>({timeMs:Math.floor(i*1000/60+phase),deltaSeconds:1/60}));
    const clock=createFrameClock({frames:performance.frames});
    performance.judgements=performance.judgements.map(({scoreIndex,timeMs})=>{
      const timingOffsetMs=scoreIndex===1?activationOffset:0;
      return {scoreIndex,timeMs,timingOffsetMs,missed:false,inputFrame:clock.indexAt(timeMs+timingOffsetMs)};
    });
    return createPerformanceSongCalculator(r,c,{performance}).calculate(d,{includeTrace:true});
  };
  const baseline=run();
  assert.equal(baseline.expectedScore,ideal.maximumScore);
  for(const scenario of [{phase:1},{activationOffset:-20}]){
    const result=run(scenario);
    assert.equal(result.power,baseline.power);
    assert.deepEqual(result.bestOrder,baseline.bestOrder);
    assert.equal(result.performance.allPerfect,true);
    assert.equal(result.performance.judgementCounts[5],c.notes.length);
    assert.equal(result.performance.convertedCount,0);
    assert.equal(result.performance.maxCombo,baseline.performance.maxCombo);
    assert.equal(result.baseScore,baseline.baseScore);
    assert.ok(result.expectedScore<baseline.expectedScore);
    assert.ok(result.bestOrderNotes.some((note,i)=>note.scoreUpFactor<baseline.bestOrderNotes[i].scoreUpFactor));
  }
  assert.ok(ideal.warnings.some(warning=>warning.includes('累计加分')&&warning.includes('同一技能顺序')));
  r.tables.SupportCard.find(row=>row._id===1)._supportSkillId01=0;
  const fixed=createFormalSongCalculator(r,c).calculate(d);
  assert.ok(!fixed.warnings.some(warning=>warning.includes('累计加分')));
  assert.equal(run({phase:1}).expectedScore,run().expectedScore);
  assert.equal(run({activationOffset:-20}).expectedScore,run().expectedScore);
});

test('GOOD releases only the extra handle, using the last matching note timestamp and native state phases',()=>{
  const skill={slotIndex:0,liveEffects:[{id:1,type:2004,condition:{kind:'always',active:true},targets:[5,6],rate:.1,
    durationRawMs:5000,release:[3]},{id:2,type:2000,condition:{kind:'always',active:true},rate:1,durationRawMs:5000}],supportEffects:[]};
  const clock=createFrameClock({frameRate:60});
  const lifecycle=createOrdinarySkillLifecycle({skills:[skill,...Array.from({length:4},()=>({liveEffects:[],supportEffects:[]}))],
    skillTimes:[1000,2000,3000,4000,5000],skillOrder:[0,1,2,3,4],clock,life:{at:()=>1000},skillEndFrame});
  lifecycle.advance(60,[{judgement:3,timeMs:999}]);
  lifecycle.advance(61,[{judgement:3,timeMs:1010}]);
  lifecycle.advance(62,[{judgement:4,timeMs:1020},{judgement:2,timeMs:1021},{judgement:1,timeMs:1022}]);
  assert.equal(lifecycle.skillTrace.filter(t=>t.action==='release').length,0);
  lifecycle.advance(63,[{judgement:3,timeMs:1040},{judgement:3,timeMs:1041}]);
  const released=lifecycle.skillTrace.find(t=>t.action==='release');
  assert.equal(released.timeMs,1041);
  assert.equal(lifecycle.commands.filter(c=>c.perfect<0).length,1);
  lifecycle.advance(skillEndFrame(clock,1000,5000).frame);
  assert.equal(lifecycle.commands.filter(c=>c.perfect<0).length,1);
  assert.equal(lifecycle.commands.filter(c=>c.general===-1).length,1);
});

test('startup BAD/MISS conversion consumes successful matches once and never reactivates with member skills',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:12006,_effectValue:3,_effectLimitCount:2,_activationTimeSecond:99999,
    _skillTriggerConditionGroup:990,_effectExecuteLimitCount:1,_skillTargetIDs:[44,45]});
  const p=createPerformanceTemplate(r,c);p.judgements.forEach((note,i)=>note.judgement=[4,1,5,2,1,2][i%6]);
  const result=createPerformanceSongCalculator(r,c,{performance:p}).calculate(d,{includeTrace:true});
  assert.deepEqual(result.bestOrderNotes.slice(0,6).map(n=>n.judgement),[4,3,5,3,1,2]);
  assert.equal(result.performance.convertedCount,2);
  assert.equal(result.skillTrace.filter(t=>t.effectId===990).length,1);
  assert.ok(result.stateTrace.at(-1).timeMs<20000,'99999 seconds must not extend simulation');
  effect._effectExecuteLimitResetConditionGroup=990;
  assert.throws(()=>createFormalSkillResolver(r,{dynamic:true})(d),/Reset/);
});

test('startup conversion expires on empty frames with the native first-frame equality rule',()=>{
  for (const [durationRawMs, activeAfterFrame] of [[16,[true,false,false,false,false]], [50,[true,true,true,true,false]]]) {
    const skills=Array.from({length:5},()=>({liveEffects:[],supportEffects:[]}));
    skills[0].supportEffects.push({id:990,type:12006,startup:true,durationRawMs,
      condition:{kind:'always',active:true},targets:[1,2],value:3,limitCount:0});
    const clock=createFrameClock({frameRate:60});
    const lifecycle=createOrdinarySkillLifecycle({skills,skillTimes:[1000,2000,3000,4000,5000],
      skillOrder:[0,1,2,3,4],clock,life:{at:()=>1000},skillEndFrame});
    for (const [frame, active] of activeAfterFrame.entries()) {
      lifecycle.advance(frame);
      assert.equal(lifecycle.convert(1).judgement,active?3:1,`duration ${durationRawMs}, frame ${frame}`);
    }
    assert.equal(lifecycle.skillTrace.length,1);
  }
});

function conditionalLeaderFixture() {
  const {r,c,d}=ordinaryFixture();
  for(const row of r.tables.SupportCard)row._supportSkillId01=0;
  r.tables.MemberCard.forEach(row=>row._cardType=row._id===1?2:1);
  r.tables.SkillTarget.push({_id:990,_skillTargetType:3,_cardType:2,_characterID:0,_bandID:0,_tagID:0,_gekisouMissionType:0});
  r.tables.SkillCondition.push({_id:991,_conditionType:3000,_conditionValues:[],_conditionTargetIDs:[990],_isPositive:true});
  r.tables.SkillConditionSet.push({_id:991,_group:991,_conditionIds:[991]});
  r.tables.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3000,_conditionValues:[1],_conditionTargetIDs:[990],_maxCumulativeCount:2});
  r.tables.MemberCard.find(row=>row._id===3)._leaderSkillID=991;
  r.tables.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1501,_effectValue:2400,
    _skillConditionGroup:991,_skillCumulativeConditionID:991,_skillTargetIDs:[]});
  return {r,c,d};
}

test('leader cumulative counts members rather than distinct attributes and applies empty targets to the whole team',()=>{
  const {r,d}=conditionalLeaderFixture(), calc=createFormationCalculator(r);
  assert.deepEqual(calc.calculate(d).slots.map(s=>s.ratesBP.leader),Array(5).fill([0,2400,0]));
  r.tables.MemberCard.find(row=>row._id===2)._cardType=2;
  assert.deepEqual(calc.calculate(d).slots.map(s=>s.ratesBP.leader),Array(5).fill([0,4800,0]));
  r.tables.MemberCard.find(row=>row._id===4)._cardType=2;
  assert.equal(calc.calculate(d).slots[2].ratesBP.leader[1],4800);
  r.tables.MemberCard.forEach(row=>row._cardType=1);
  assert.equal(calc.calculate(d).breakdown.leader.total,0);
  assert.equal(calc.calculateSlotUpperBound(d,0).ratesBP.leader[1],4800);
});

test('dual leader bonuses keep band targets separate from the shared team count', () => {
  const {r, d} = conditionalLeaderFixture(), t = r.tables;
  t.Character.find(c => c._id === 1)._bandID = 2;
  const count = t.LeaderSkillEffect.pop();
  const band = {...count, _skillTargetIDs:[3], _skillConditionGroup:0, _skillCumulativeConditionID:0};
  t.LeaderSkillEffect.push(
    {...band, _id:992, _skillEffectType:1001, _effectValue:1100},
    {...band, _id:993, _skillEffectType:1002, _effectValue:1200},
    count, {...count, _id:994, _skillEffectType:1502, _effectValue:1300});
  const calc = createFormationCalculator(r);
  for (const n of [0, 1, 2, 3, 5]) {
    t.MemberCard.forEach(row => row._cardType = row._id <= n ? 2 : 1);
    const rates = (base, hits) => [0, base * 1100 + hits * 2400, base * 1200 + hits * 1300];
    calc.calculate(d).slots.forEach((slot, i) => {
      const base = i === 0 ? 0 : 1;
      assert.deepEqual(slot.ratesBP.leader, rates(base, Math.min(n, 2)));
      assert.deepEqual(calc.calculateSlotUpperBound(d, i).ratesBP.leader, rates(base, 2));
    });
  }
});

test('conditional leader search keeps a genuine upper bound and agrees with exhaustive native-power evaluation',async()=>{
  const {r,d}=conditionalLeaderFixture(), calc=createFormationCalculator(r);
  const result=await optimizeInventory({rules:r,draft:d,scope:'owned',objective:'formation_power',topN:1,maxEvaluations:0,
    inventory:{memberCardIds:d.slots.map(s=>s.memberCardId),supportCardIds:d.slots.map(s=>s.supportCardId),growth:d.modifiers.growth},
    constraints:{leaderId:'member-card-3'},yieldControl:async()=>{}});
  assert.equal(result.topNComplete,true);
  const permutations = xs => xs.length ? xs.flatMap((x,i)=>permutations(xs.filter((_,j)=>i!==j)).map(tail=>[x,...tail])) : [[]];
  const expected = Math.max(...permutations(d.slots.map(s=>s.supportCardId)).map(supports=>calc.calculate({...d,slots:d.slots.map((s,i)=>({...s,supportCardId:supports[i]}))}).total.total));
  assert.equal(result.results[0].power,expected);
  assert.ok(result.evaluated>1,'an unattainable relaxed maximum is never treated as an exact team power');
});


test('conditional leader rates reproduce current 1.1.0 ARM64 count, cap and component samples',()=>{
  const native=JSON.parse(readFileSync(new URL('./fixtures/current-ordinary-native.json',import.meta.url)));
  const {r}=conditionalLeaderFixture();
  const cumulative=r.tables.SkillCumulativeCondition.find(row=>row._id===991);
  for(const row of native.leaders.filter(row=>row.maximum>0)){
    const formation=r.tables.MemberCard.slice(0,5).map((member,i)=>({member:{...member,_cardType:row.attributes[i]}}));
    cumulative._maxCumulativeCount=row.maximum;
    const rates=createFormationCalculator(r).effectRates(formation[0].member,[r.tables.LeaderSkillEffect.at(-1)],formation);
    assert.deepEqual(rates,[0,row.expected*2400,0]);
  }
  cumulative._maxCumulativeCount=2;
  for(const row of native.effects){
    const formation=r.tables.MemberCard.slice(0,5).map((member,i)=>({member:{...member,_cardType:i<row.count?2:1}}));
    const effect={...r.tables.LeaderSkillEffect.at(-1),_skillEffectType:row.kind};
    assert.deepEqual(createFormationCalculator(r).effectRates(formation[0].member,[effect],formation),row.expected);
  }
});

import { createGekisouSongCalculator } from '../../packages/scoring/scoring-rules/gekisou-song-score.mjs';
import { compilePairingModels, draftFromPairing } from '../src/lib/inventory-optimizer.mjs';
import { createOrdinaryScoreBound } from '../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import { maximumPairing } from '../../packages/scoring/scoring-rules/maximum-pairing.mjs';
import { searchEventFormations } from '../src/lib/event-formation-search.mjs';
import { ordinaryIdealSkillCommands } from '../../packages/scoring/scoring-rules/ordinary-ideal-skills.mjs';
import { compareScoreFactors } from '../../packages/scoring/scoring-rules/formal-score-replay.mjs';
import { skillOrdersFor } from '../../packages/scoring/scoring-rules/skill-order-sampling.mjs';
import { createEventEfficiency } from '../../packages/scoring/scoring-rules/event-efficiency.mjs';

test('proof envelopes may exceed native int32 notes without breaking a legal cumulative search',async()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:1750,_maxEffectValue:21000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[2],_conditionTargetIDs:[41,46],_maxCumulativeCount:12});
  c.notes=Array.from({length:936},(_,i)=>({id:`long-${i}`,type:'tap',tick:1+i*93}));
  const song=createFormalSongCalculator(r,c);
  assert.ok(Number.isFinite(song.calculate(d).maximumScore));
  assert.equal(song.upperBound(1000000,2**40),Infinity);
  assert.equal(song.upperBound(1000000,Infinity),Infinity);
  assert.throws(()=>song.upperBound(1000000,NaN),/finite/);
  assert.throws(()=>song.upperBound(-1,2**40),/totalPower/);
  const inventory={memberCardIds:r.tables.MemberCard.slice(0,6).map(row=>`member-card-${row._id}`),supportCardIds:d.slots.map(s=>s.supportCardId),growth:d.modifiers.growth??{}};
  inventory.growth['member-card-6']={...inventory.growth['member-card-1']};
  const result=await searchEventFormations({rules:r,chart:c,draft:d,inventory,scope:'owned',objective:'maximum_song_score',
    maxEvaluations:1,proofCount:1,scoreBoundOptions:{jointPowerBound:true},partitionCards:true});
  assert.ok(result.results.length);
});

test('cached ideal skill streams retain native owner ordering for every permutation and frame rate',async()=>{
  const {createOrdinaryIdealSkillCommands}=await import('../../packages/scoring/scoring-rules/ordinary-ideal-skills.mjs');
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:1750,_maxEffectValue:21000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[2],_conditionTargetIDs:[41,46],_maxCumulativeCount:12});
  const skills=createFormalSkillResolver(r,{dynamic:true})(d),timeline=createFormalSongCalculator(r,c).timeline;
  skills[1].liveEffects.push({...structuredClone(skills[0].liveEffects.at(-1)),rate:2.1,
    cumulative:{...skills[0].liveEffects.at(-1).cumulative,unit:3}});
  const normalized=commands=>commands.slice().sort(compareScoreFactors);
  for(const fps of [30,60,120]){
    const cached=createOrdinaryIdealSkillCommands(timeline,fps,1000);
    for(const order of skillOrdersFor('full')){
      assert.deepEqual(normalized(cached(skills,order)),normalized(ordinaryIdealSkillCommands(skills,timeline,order,fps,1000)));
    }
  }
});

test('Gekisou ideal and explicit inputs both execute the ordinary cumulative lifecycle',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:1750,_maxEffectValue:21000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[2],_conditionTargetIDs:[41,46],_maxCumulativeCount:12});
  c.feverRanges=[{start:1,end:2},{start:2.5,end:3},{start:3.5,end:4}];
  for(const member of r.tables.MemberCard)member._gekisouSkillID=0;
  for(const support of r.tables.SupportCard)support._gekisouSupportSkillId01=support._gekisouSupportSkillId02=0;
  const run=performance=>createGekisouSongCalculator(r,c,{performance,scorePrecision:'screen'}).calculate(d,{includeTrace:true});
  const ideal=run(), explicit=run(createPerformanceTemplate(r,c));
  for(const result of [ideal,explicit]){
    const trace=result.skillPlayback.variants[0].ordinarySkillTrace;
    assert.ok(trace.some(t=>t.action==='cumulative'));
    assert.ok(result.expectedScore>0);
  }
});

test('homogeneous ordinary scores never turn relaxed leader weights into an exact subspace bound',async()=>{
  const {r,c,d}=conditionalLeaderFixture();
  const members=d.slots.map(s=>s.memberCardId),supports=d.slots.map(s=>s.supportCardId);
  const input={draft:d,inventory:{memberCardIds:members,supportCardIds:supports},constraints:{leaderId:'member-card-3'}};
  const [model]=await compilePairingModels(r,input);
  assert.equal(model.powerIsUpperBound,true);
  const solution=maximumPairing({edges:model.edges,requiredMembers:[model.leader]});
  const pairSkills=new Map(), resolve=createFormalSkillResolver(r);
  for(const member of members)for(const support of supports){
    const slots=d.slots.map(s=>({...s}));slots[0]={memberCardId:member,supportCardId:support};
    pairSkills.set(`${member}|${support}`,resolve({...d,slots})[0]);
  }
  const song=createFormalSongCalculator(r,c), bound=createOrdinaryScoreBound({song,pairSkills,legacyFactor:20,input,metric:'expectedScore'});
  const candidate=()=>draftFromPairing(input,model.leader,solution.edges);
  const upper=bound({leader:model.leader,required:[],forbidden:[]},model,solution,candidate);
  assert.equal(bound.stats.fullScoreCalculations,0);
  assert.ok(upper>=song.calculate(candidate()).expectedScore);
});

test('normalized cumulative search envelopes cover repeated handle magnitudes as well as command counts',()=>{
  const {r,c,d}=ordinaryFixture(), song=createFormalSongCalculator(r,c);
  const skill={liveEffects:[{type:2001,active:true,rate:1.2,durationRawMs:5000,cumulative:{}}]};
  const envelope=dynamic=>createOrdinaryScoreBound({song,pairSkills:new Map([['member-card-1|support-card-1',{
    liveEffects:skill.liveEffects.map(e=>({...e,cumulative:dynamic?{}:null}))}]]),legacyFactor:20,
    input:{draft:d},metric:'expectedScore',bonusConstraintBound:true}).normalizedPowerEnvelope(1);
  const cumulative=envelope(true), fixed=envelope(false);
  assert.ok(cumulative&&fixed);
  assert.ok(cumulative.baseCoefficient>fixed.baseCoefficient,
    'a long replacement stream cannot inherit the fixed-handle rounding budget');
});

test('cumulative proof gains follow judgement arrivals instead of assuming the cap at activation',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:1750,_maxEffectValue:21000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[4],_conditionTargetIDs:[41,46],_maxCumulativeCount:12});
  const song=createFormalSongCalculator(r,c),resolved=createFormalSkillResolver(r)(d),key='member-card-1|support-card-1';
  const envelope=skill=>createOrdinaryScoreBound({song,pairSkills:new Map([[key,skill]]),legacyFactor:Infinity,
    input:{draft:d},metric:'expectedScore',bonusConstraintBound:true}).normalizedPowerEnvelope(1);
  const ramp=envelope(resolved[0]),instant=envelope({...resolved[0],liveEffects:resolved[0].liveEffects.map(e=>({...e,cumulative:null}))});
  assert.ok(ramp.gainFor({key})<instant.gainFor({key})*.8,'a slow ramp cannot receive the instantaneous-cap proof gain');
  const fast={...resolved[0],liveEffects:resolved[0].liveEffects.map(e=>({...e,cumulative:e.cumulative?{...e.cumulative,unit:1}:null}))};
  const other='member-card-2|support-card-1';
  const mixed=createOrdinaryScoreBound({song,pairSkills:new Map([[key,resolved[0]],[other,fast]]),legacyFactor:Infinity,
    input:{draft:d},metric:'expectedScore',bonusConstraintBound:true}).normalizedPowerEnvelope(1);
  assert.ok(mixed.gainFor({key})<mixed.gainFor({key:other}),'equal caps with different units must have distinct profile keys');
});

test('ramped proof envelopes cover native orders, pairings, frame rates and overlapping skill buckets',()=>{
  const {r,c,d,effect}=ordinaryFixture();
  Object.assign(effect,{_skillEffectType:2001,_effectValue:1750,_maxEffectValue:21000,_skillCumulativeConditionID:990});
  r.tables.SkillCumulativeCondition.push({_id:990,_skillCumulativeConditionType:1000,_conditionValues:[4],_conditionTargetIDs:[41,46],_maxCumulativeCount:12});
  const model=createEventEfficiency({tables:r.tables,sourceReleaseId:r.sourceReleaseId,eventId:1});
  d.modifiers.event={id:1,sourceReleaseId:r.sourceReleaseId};
  const eventAdapters=[model.challengeAdapter(r)],resolver=createFormalSkillResolver(r),pairSkills=new Map();
  for(const m of d.slots.map(s=>s.memberCardId))for(const s of d.slots.map(s=>s.supportCardId))
    pairSkills.set(m+'|'+s,resolver({...d,slots:[{memberCardId:m,supportCardId:s}]})[0]);
  const permutations=values=>values.length?values.flatMap((v,i)=>permutations(values.filter((_,j)=>i!==j)).map(tail=>[v,...tail])):[[]];
  for(const [frameRate,timings] of [[30],[60],[120],[60,[.001,.008,.015,.022,.029]]]){
    const chart=timings?{...c,skillTimings:timings}:c;
    const song=createFormalSongCalculator(r,chart,{frameRate,eventAdapters}),input={draft:d};
    for(const metric of ['expectedScore','maximumScore','minimumScore']){
      const bound=createOrdinaryScoreBound({song,pairSkills,legacyFactor:Infinity,input,metric,frameRate,bonusConstraintBound:true});
      const envelope=bound.normalizedPowerEnvelope(1);
      for(const supports of permutations(d.slots.map(s=>s.supportCardId))){
        const team={...d,slots:d.slots.map((s,i)=>({...s,supportCardId:supports[i]}))},score=song.calculate(team);
        const powers=createFormationCalculator(r,{eventAdapters}).calculate(team).slots;
        const edges=team.slots.map((s,i)=>({key:s.memberCardId+'|'+s.supportCardId,member:s.memberCardId,support:s.supportCardId,
          character:r.tables.MemberCard.find(m=>s.memberCardId===`member-card-${m._id}`)._characterID,weight:powers[i].total.total}));
        const state={leader:team.slots[2].memberCardId,required:edges.map(e=>e.key),forbidden:[]};
        const solution={edges,weight:score.power},node={edges,powerIsUpperBound:true};
        const upper=bound.withMinimumBonus(state,node,solution,()=>team,()=>0,0);
        assert.ok(upper>=score[metric],`${frameRate} ${metric}: ${upper} < ${score[metric]}`);
        const normalized=score.power*(envelope.baseCoefficient+edges.reduce((sum,e)=>sum+envelope.gainFor(e),0));
        assert.ok(normalized>=score[metric],`${frameRate} ${metric}: normalized ${normalized} < ${score[metric]}`);
      }
    }
  }
});

test('1020 compiles a GOOD ceiling into all effective grades up to GOOD',()=>{
  const {r,d}=ordinaryFixture();
  r.tables.SupportCard.find(row=>row._id===1)._supportSkillId01=0;
  const member=r.tables.MemberCard.find(row=>row._id===1);
  const effect=r.tables.LiveSkillEffect.find(e=>e._liveSkillID===member._liveSkillID&&e._level===1);
  Object.assign(effect,{_skillEffectType:2004,_skillReleaseConditionGroup:13,_skillTargetIDs:[41,46]});
  const skill=createFormalSkillResolver(r,{dynamic:true})(d)[0];
  assert.deepEqual(skill.liveEffects.find(e=>e.id===effect._id).release,[1,2,3]);
});

import { fixture as gekisouFixture } from './fixtures/gekisou-skill-fixture.mjs';

function lifeGuardFixture() {
  const context = gekisouFixture({ copies: 0 });
  const t = context.rules.tables;
  t.SupportCard[0]._supportSkillId01 = 990;
  t.SkillConditionSet.push({ _id: 990, _group: 990, _conditionIds: [15] });
  const guard = { ...t.SupportSkillEffect[0], _id: 990, _supportSkillID: 990, _level: 1,
    _skillTriggerConditionGroup: 990, _skillConditionGroup: 186, _skillEffectType: 3003,
    _effectExecuteLimitCount: 1, _effectValue: 0, _activationTimeSecond: 5 };
  t.SupportSkillEffect.push(guard, { ...guard, _id: 991, _skillConditionGroup: 187, _activationTimeSecond: 2.5 });
  return { ...context, guard };
}

test('ordinary LIFE guard triggers after BAD or MISS once, with the paired band duration in both live modes', () => {
  for (const first of [1, 2]) for (const matching of [true, false]) {
    const { rules, chart, draft } = lifeGuardFixture();
    if (!matching) rules.tables.Character.find(c => c._id === 1)._bandID = 2;
    const input = createPerformanceTemplate(rules, chart);
    input.skillOrder = [4, 3, 2, 1, 0];
    input.judgements.forEach((n, i) => n.judgement = [3, first, 1, 2, 1, 1, 1, 1][i] ?? 5);
    const life = first === 1 ? 900 : 950;
    const expected = matching ? [1000, life, life, life, life, life, life - 100, life - 200]
      : [1000, life, life, life - 50, life - 150, life - 250, life - 350, life - 450];
    const ordinary = createPerformanceSongCalculator(rules, chart, { performance: input }).calculate(draft, { includeTrace: true });
    const arena = createGekisouSongCalculator(rules, chart, { performance: input }).replaySample(draft, { seed: 1, includeTrace: true }).skillPlayback.variants[0];
    for (const result of [ordinary, arena]) {
      assert.deepEqual((result.bestOrderNotes ?? result.notes).slice(0, 8).map(n => n.lifeAtInput), expected);
      assert.equal(result.performance.fullCombo, false);
      assert.deepEqual(result.skillTrace.filter(e => e.type === 3003 && e.active).map(e => [e.effectId, e.timeMs]),
        [[matching ? 990 : 991, input.judgements[1].timeMs]]);
    }
  }
});

test('a converted miss does not spend the guard, and simultaneous hits precede activation', () => {
  const { rules, chart, draft } = lifeGuardFixture();
  const t = rules.tables;
  t.SupportCard[1]._supportSkillId01 = 992;
  t.SupportSkillEffect.push({ ...t.SupportSkillEffect[0], _id: 992, _supportSkillID: 992,
    _skillEffectType: 12006, _effectValue: 3, _effectLimitCount: 1, _activationTimeSecond: 99999,
    _skillConditionGroup: 186, _skillTriggerConditionGroup: 186, _effectExecuteLimitCount: 1, _skillTargetIDs: [45] });
  const input = createPerformanceTemplate(rules, chart);
  input.judgements[1].inputFrame = input.judgements[2].inputFrame;
  input.judgements.forEach((n, i) => n.judgement = [1, 2, 1, 1, 2][i] ?? 5);
  const result = createPerformanceSongCalculator(rules, chart, { performance: input }).calculate(draft, { includeTrace: true });
  assert.equal(result.bestOrderNotes[0].judgement, 3);
  assert.deepEqual(result.bestOrderNotes.slice(0, 5).map(n => n.lifeAtInput), [1000, 950, 850, 850, 850]);
  assert.equal(result.skillTrace.find(e => e.type === 3003).timeMs, input.judgements[2].timeMs);
});

test('ordinary LIFE guard accepts AP and rejects unaudited triggers, budgets and effect shapes', () => {
  const { rules, chart, draft, guard } = lifeGuardFixture();
  const input = createPerformanceTemplate(rules, chart);
  const explicit = createPerformanceSongCalculator(rules, chart, { performance: input }).calculate(draft, { includeTrace: true });
  assert.equal(explicit.performance.life, 1000);
  assert.ok(!explicit.skillTrace.some(e => e.type === 3003 && e.active));
  assert.equal(createFormalSongCalculator(rules, chart).calculate(draft).expectedScore, explicit.expectedScore);
  for (const change of [{ _skillTriggerConditionGroup: 53 }, { _effectExecuteLimitCount: 2 },
    { _effectLimitCount: 1 }, { _skillTargetIDs: [44] }, { _activationTimeSecond: 0 }]) {
    const original = { ...guard };
    Object.assign(guard, change);
    assert.throws(() => createFormalSkillResolver(rules)(draft), { code: 'unsupported_skill_mechanism' });
    Object.assign(guard, original);
  }
});
