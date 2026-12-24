import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {optimizeChallenge} from '../src/lib/challenge-optimizer.mjs';
import {challengeTraining} from '../src/lib/challenge-training.mjs';
import {findChallengeTrainingPlan} from '../src/lib/challenge-training-plan.mjs';
import {trainingRequirements,trainingCost} from '../src/lib/challenge-training-cost.mjs';
import {createEventEfficiency} from '../src/lib/scoring-rules/event-efficiency.mjs';
import {createFormalSongCalculator} from '../src/lib/scoring-rules/formal-song-score.mjs';
import {createFormationCalculator} from '../src/lib/scoring-rules/formation-power.mjs';
import {createTeamDraft} from '../src/lib/team-draft.mjs';

function fixture(){
  const rules=JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json',import.meta.url)));
  const chart={id:'music-chart-10003803',trackId:'music-100038',difficulty:'expert',
   bpmEvents:[{tick:0,bpm:125}],skillTimings:[1,2,3,4,5],feverRanges:[],
   notes:Array.from({length:40},(_,i)=>({id:`offline-${i}`,type:'tap',tick:i*157+1}))};
  chart.sourceReleaseId=rules.sourceReleaseId;
  const musicId=Number(chart.trackId.split('-').at(-1));
  rules.tables.Event=[{_id:1,_eventType:1}];
  rules.tables.ChallengeMusic=[{_eventId:1,_liveMusicId:musicId,_musicType:2,_gekisouMission1:0,_gekisouMission2:0,_gekisouMission3:0}];
  rules.tables.EventEffect=[2,3].map((type,i)=>({_id:i+1,_eventId:1,_resourceTypeConstraint:type,_eventBonusType:2,
    ...Object.fromEntries([1,2,3,4,5].map(rank=>[`_rank${rank}EffectValue`,10000]))}));
  const draft=createTeamDraft({selectedSongId:chart.trackId,selectedDifficulty:chart.difficulty,
    slots:[1,2,3,4,5].map(i=>({memberCardId:`member-card-${i}`,supportCardId:`support-card-${i}`}))});
  const inventory={memberCardIds:draft.slots.map(s=>s.memberCardId),supportCardIds:draft.slots.map(s=>s.supportCardId),growth:{}};
  for(const s of draft.slots){inventory.growth[s.memberCardId]={level:1,rank:1,awake:1,skillLevel:1,gekisouSkillLevel:1};inventory.growth[s.supportCardId]={level:1,rank:1};}
  return {rules,chart,draft,inventory,eventId:1,yieldControl:async()=>{}};
}
test('challenge search keeps actual growth and compares full event-aware scores against baseline',async()=>{
  const input=fixture(),original=structuredClone(input.draft);
  const result=await optimizeChallenge(input);
  assert.equal(result.status,'completed');assert.equal(result.mode,'challenge');assert.ok(result.results[0].value>=result.baseline);
  assert.deepEqual(input.draft,original);assert.equal(result.optimality,'proven_within_model');
  assert.equal(result.certifiedSearch.frontier,0);
  const model=createEventEfficiency({tables:input.rules.tables,sourceReleaseId:input.rules.sourceReleaseId,eventId:1});
  const calc=createFormalSongCalculator(input.rules,input.chart,{eventAdapters:[model.challengeAdapter(input.rules)]});
  for(const r of result.results){
    assert.equal(r.orderCount,120);assert.equal(r.value,calc.calculate(r.draft).maximumScore);
    assert.deepEqual(r.draft.modifiers.growth,input.inventory.growth);
    assert.equal(new Set(r.draft.slots.map(s=>s.supportCardId)).size,5);
  }
  const ordinaryDraft=structuredClone(result.results[0].draft);delete ordinaryDraft.modifiers.event;
  assert.ok(result.results[0].value>createFormalSongCalculator(input.rules,input.chart).calculate(ordinaryDraft).maximumScore);
  assert.throws(()=>calc.upperBound(100000,2),/independently audited/);
});
test('owned challenge search discards stale reference growth and evidence from the current team',async()=>{
  const input=fixture();
  input.inventory.growth['member-card-1'].awake=3;
  input.draft.modifiers.growth=structuredClone(input.inventory.growth);
  input.draft.modifiers.growth['member-card-1'].awake=5;
  input.draft.modifiers.planningScenario={scope:'reference'};
  input.draft.modifiers.planningResult={referenceCardIds:['member-card-1'],rewardGrowthCardIds:['member-card-1']};
  const before=structuredClone({draft:input.draft,inventory:input.inventory});
  const result=await optimizeChallenge({...input,scope:'owned',searchMethod:'practical'});
  assert.ok(result.results.length);
  for(const row of result.results){
    assert.equal(row.draft.modifiers.growth['member-card-1'].awake,3);
    assert.equal(row.draft.modifiers.planningScenario.scope,'owned');
    assert.equal(row.draft.modifiers.planningResult,undefined);
  }
  assert.deepEqual({draft:input.draft,inventory:input.inventory},before);
});
test('temporary maximum reward cards keep owned challenge cards at their actual awakening',async()=>{
  const input=fixture();
  input.inventory.growth['member-card-1'].awake=3;
  input.draft.modifiers.growth={'member-card-1':{awake:5}};
  const result=await optimizeChallenge({...input,scope:'owned',searchMethod:'practical',rewardGrowth:'maximum',
    rewardCards:[{resourceType:2,resourceId:1},{resourceType:2,resourceId:6}]});
  assert.ok(result.results.length);
  for(const row of result.results){
    assert.equal(row.draft.modifiers.growth['member-card-1'].awake,3);
    assert.equal(row.draft.modifiers.growth['member-card-6'].awake,5);
    assert.deepEqual(row.draft.modifiers.planningResult.referenceCardIds,['member-card-6']);
  }
  assert.equal(input.inventory.growth['member-card-1'].awake,3);
  assert.equal(input.inventory.memberCardIds.includes('member-card-6'),false);
});
test('reward bonuses cannot change the challenge high-score recommendation',async()=>{
  const input=fixture(),first=await optimizeChallenge(input);
  input.rules.tables.EventEffect.push(...[0,1].map((bonus,i)=>({_id:3+i,_eventId:1,_resourceTypeConstraint:2,_eventBonusType:bonus,
    ...Object.fromEntries([1,2,3,4,5].map(rank=>[`_rank${rank}EffectValue`,99900]))})));
  const second=await optimizeChallenge(input);
  assert.deepEqual(second.results.map(r=>[r.id,r.value]),first.results.map(r=>[r.id,r.value]));
});
test('challenge scoring and certified search use the event song colour instead of its ordinary colour',async()=>{
  const input=fixture(),song=input.rules.tables.LiveMusic.find(r=>r._id===100038);
  song._musicType=5;
  const model=createEventEfficiency({tables:input.rules.tables,sourceReleaseId:input.rules.sourceReleaseId,eventId:1});
  const formation=createFormationCalculator(input.rules,{eventAdapters:[model.challengeAdapter(input.rules)]});
  for(const objective of ['maximum_song_score','expected_song_score']){
    const recoloured=await optimizeChallenge({...input,objective,maxEvaluations:0});
    assert.equal(recoloured.certifiedSearch.bestProven,true);
    for(const row of recoloured.results){
      const power=formation.calculate(row.draft);
      assert.equal(row.power,power.total.total);
      for(const slot of power.slots){
        const member=formation.card(slot.memberCardId,'member');
        assert.equal(slot.ratesBP.musicType[0]>0,member._cardType===2,
          'song matching bonuses must follow ChallengeMusic._musicType=2');
      }
    }
    assert.equal(song._musicType,5,'event resolution must not mutate the ordinary song');
    // Canonicalising the ordinary colour to the event colour must change
    // neither candidate scores nor the certified optimum / search weights.
    song._musicType=2;
    const canonical=await optimizeChallenge({...input,objective,maxEvaluations:0});
    assert.equal(canonical.certifiedSearch.bestProven,true);
    assert.deepEqual(recoloured.results.map(r=>[r.id,r.value,r.power]),canonical.results.map(r=>[r.id,r.value,r.power]));
    song._musicType=5;
  }
});
test('challenge search rejects other songs, chart releases and missing actual growth',async()=>{
  const input=fixture();
  await assert.rejects(optimizeChallenge({...input,draft:{...input.draft,selectedSongId:'music-1'}}),/本期挑战歌曲/);
  await assert.rejects(optimizeChallenge({...input,chart:{...input.chart,sourceReleaseId:'global-wrong'}}),/release_mismatch/);
  await assert.rejects(optimizeChallenge({...input,inventory:{...input.inventory,growth:{}}}),/实际等级与养成/);
  const controller=new AbortController();controller.abort();
  assert.equal((await optimizeChallenge({...input,signal:controller.signal})).status,'cancelled');
});

test('saved player performance flows through challenge scoring with event power kept separate',async()=>{
  const input=fixture();
  Object.assign(input.chart,{bpmEvents:[{tick:0,bpm:125}],skillTimings:[1,2,3,4,5],feverRanges:[],
    notes:[100,200,1100,1200].map((tick,i)=>({id:`note-${i}`,type:'tap',tick,position:0,size:1}))});
  input.draft.modifiers.performanceScenario={profile:'ideal',missRate:1,samples:1};
  const result=await optimizeChallenge(input);
  assert.ok(result.results.length);
  for(const row of result.results){
    assert.equal(row.expectedScore,0);assert.equal(row.maximumScore,0);
    assert.equal(row.performanceScenario.missRate,1);
    assert.ok(row.power>0);assert.equal(row.scenario.performanceScenario.missRate,1);
  }
});

function* arrangements(values,n=values.length){
  if(!n){yield [];return;}
  for(let i=0;i<values.length;i++)for(const rest of arrangements(values.filter((_,j)=>j!==i),n-1))yield [values[i],...rest];
}

test('certified challenge optimum matches exhaustive pairings with member and support event power',async()=>{
  const input=fixture();
  Object.assign(input.chart,{bpmEvents:[{tick:0,bpm:125}],skillTimings:[1,2,3,4,5],feverRanges:[],
    notes:Array.from({length:12},(_,i)=>({id:`note-${i}`,type:'tap',tick:i*383+1}))});
  input.inventory.supportCardIds.push('support-card-6');input.inventory.growth['support-card-6']={level:1,rank:1};
  input.rules.tables.EventEffect[0]._memberCardId=3;input.rules.tables.EventEffect[1]._supportCardId=6;
  const model=createEventEfficiency({tables:input.rules.tables,sourceReleaseId:input.rules.sourceReleaseId,eventId:1});
  const calculator=createFormalSongCalculator(input.rules,input.chart,{eventAdapters:[model.challengeAdapter(input.rules)]});
  const maxima={expectedScore:0,maximumScore:0};
  for(const leader of input.inventory.memberCardIds){
    const members=input.inventory.memberCardIds.filter(id=>id!==leader);members.splice(2,0,leader);
    for(const supports of arrangements(input.inventory.supportCardIds,5)){
      const draft={...input.draft,slots:members.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]})),
        modifiers:{growth:input.inventory.growth,event:{id:1,sourceReleaseId:input.rules.sourceReleaseId}}};
      const result=calculator.calculate(draft);
      for(const key of Object.keys(maxima))maxima[key]=Math.max(maxima[key],result[key]);
    }
  }
  for(const [objective,key] of [['expected_song_score','expectedScore'],['maximum_song_score','maximumScore']]){
    const result=await optimizeChallenge({...input,objective,maxEvaluations:0});
    assert.equal(result.optimality,'proven_within_model');assert.equal(result.results[0].value,maxima[key]);
  }
});

test('full catalog reference searches beyond selected cards without claiming actual growth or gains',async()=>{
 const input=fixture();
 input.rules.tables.MemberCard=input.rules.tables.MemberCard.slice(0,6);
 input.rules.tables.SupportCard=input.rules.tables.SupportCard.slice(0,6);
 input.draft.modifiers.tgwCardRank=20;
 const original=structuredClone(input.draft);
 const result=await optimizeChallenge({...input,scope:'reference',inventory:undefined});
 assert.equal(result.searchScope,'reference');assert.equal(result.status,'completed');assert.ok(result.results.length);
 assert.equal(result.baseline,null);assert.equal(result.baselineResult,null);
 for(const row of result.results){
  assert.equal(row.delta,null);assert.equal(row.comparison,null);
  assert.equal(row.draft.modifiers.planningScenario.scope,'reference');
  assert.equal(row.draft.modifiers.planningScenario.referenceGrowth,'maximum');
  assert.equal(row.draft.modifiers.tgwCardRank,20);
  assert.ok(row.draft.modifiers.growth['member-card-6']);
  assert.ok(row.draft.modifiers.growth['support-card-6']);
  assert.equal(row.draft.modifiers.growth['member-card-6'].skillLevel,5);
  assert.equal(row.orderCount,120);
 }
 assert.deepEqual(input.draft,original);
});

test('owned reward override scores exactly like the same explicitly trained inventory',async()=>{
 const input=fixture(),before=structuredClone(input.inventory);
 const {createInventoryManager}=await import('../src/lib/inventory-manager.mjs');
 const manager=createInventoryManager(input.rules),rewardCards=[{resourceType:2,resourceId:1},{resourceType:3,resourceId:1}];
 const expectedInventory=structuredClone(input.inventory);
 for(const kind of ['member','support'])expectedInventory.growth[`${kind}-card-1`]=manager.preset(`${kind}-card-1`,kind,'maximum');
 const actual=await optimizeChallenge({...input,rewardCards,rewardGrowth:'maximum',rewardGrowthOverride:true});
 const expected=await optimizeChallenge({...input,inventory:expectedInventory});
 assert.deepEqual(actual.results.map(r=>[r.id,r.value,r.draft.modifiers.growth]),expected.results.map(r=>[r.id,r.value,r.draft.modifiers.growth]));
 assert.deepEqual(input.inventory,before);
});

test('trial song search scores the current team with the trial attribute and event power',async()=>{
  const input=fixture();
  const [song]=input.rules.tables.ChallengeMusic;
  input.rules.tables.Event[0]._eventType=2;
  input.rules.tables.ChallengeMusic=[];
  input.rules.tables.TryMusic=[{_eventId:1,_liveMusicId:song._liveMusicId,_liveMusicType:3}];
  const result=await optimizeChallenge({...input,scope:'selected'});
  assert.ok(result.results[0].value>0);
  assert.equal(result.results[0].draft.modifiers.event.id,1);
});

test('target planning replays the unrounded average and reduces a single card to the needed level',async()=>{
 const input={...fixture(),objective:'expected_song_score'};
 input.draft.modifiers.tgwCardRank=2;
 const before=structuredClone({draft:input.draft,inventory:input.inventory});
 const current=(await optimizeChallenge({...input,maxEvaluations:0})).results[0];
 const target=Math.floor(current.value)+1;
 const {plan,proven}=await findChallengeTrainingPlan({...input,target,teams:[current.draft.slots],currentBest:current.value});
 assert.equal(proven,true);
 assert.equal(plan.orderCount,120);
 assert.ok(plan.value>=target);
 const {changedCards}=plan.draft.modifiers.planningResult;
 assert.equal(changedCards.length,1);
 assert.deepEqual(changedCards[0].changes,[{field:'level',from:1,to:2}]);
 const model=createEventEfficiency({tables:input.rules.tables,sourceReleaseId:input.rules.sourceReleaseId,eventId:1});
 const song=createFormalSongCalculator(input.rules,input.chart,{eventAdapters:[model.challengeAdapter(input.rules)]});
 assert.equal(song.calculate(plan.draft).expectedScore,plan.value);
 assert.equal(plan.draft.modifiers.tgwCardRank,2);
 assert.deepEqual({draft:input.draft,inventory:input.inventory},before);
});

test('minimum count excludes smaller subsets, accepts equality and checks zero changes without a certificate',async()=>{
 const input=fixture();
 const {maximum}=challengeTraining(input);
 const full=(await optimizeChallenge({...input,inventory:maximum,maxEvaluations:0})).results[0];
 input.inventory.growth=structuredClone(maximum.growth);
 for(const id of ['member-card-1','member-card-2'])input.inventory.growth[id].level-=3;
 const sizes=new Set();
 const {plan,proven}=await findChallengeTrainingPlan({...input,target:full.value,teams:[full.draft.slots],onProgress:p=>sizes.add(p.size)});
 assert.deepEqual([...sizes],[0,1]);
 assert.equal(proven,true);
 assert.equal(plan.value,full.value);
 assert.equal(plan.draft.modifiers.planningResult.trainedCardCount,2);
 const current=(await optimizeChallenge({...input,maxEvaluations:0})).results[0];
 const zero=await findChallengeTrainingPlan({...input,target:current.value});
 assert.equal(zero.proven,true);
 assert.deepEqual(zero.plan.draft.modifiers.planningResult.changedCards,[]);
});

test('target search can replace a card, find a stronger intermediate rank and respect the selected pool',async()=>{
 const input=fixture(),id='support-card-6';
 input.inventory.supportCardIds.push(id);
 input.inventory.growth[id]={level:1,rank:1};
 const {maximum}=challengeTraining(input);
 const bonus=input.rules.tables.EventEffect[1];
 bonus._supportCardId=6;
 bonus._rank3EffectValue=90000;
 input.inventory.growth={...maximum.growth,[id]:{level:1,rank:1}};
 const formation=createFormationCalculator(input.rules);
 const level=formation.resolveGrowth(formation.card(id,'support'),'Support',{rank:3}).level;
 const partial={...maximum,growth:{...maximum.growth,[id]:{level,rank:3}}};
 const target=(await optimizeChallenge({...input,inventory:partial,maxEvaluations:0})).results[0].value;
 const full=(await optimizeChallenge({...input,inventory:maximum,maxEvaluations:0})).results[0];
 assert.ok(full.value<target);
 const result=await findChallengeTrainingPlan({...input,target,teams:[input.draft.slots]});
 assert.equal(result.proven,true);
 assert.equal(result.plan.value,target);
 assert.equal(result.plan.draft.modifiers.planningResult.trainedCardCount,1);
 assert.equal(result.plan.draft.modifiers.growth[id].rank,3);
 assert.ok(result.plan.draft.slots.some(s=>s.supportCardId===id));
 const excluded=await findChallengeTrainingPlan({...input,target,teams:[result.plan.draft.slots],constraints:{excludedSupportIds:[id]}});
 assert.deepEqual(excluded,{plan:null,proven:true});
});

test('equal two-card plans prefer experience to an awakening even when both reach the line',async()=>{
 const input=fixture(),{maximum}=challengeTraining(input);
 const actual=input.inventory.growth=structuredClone(maximum.growth);
 for(const id of ['member-card-1','member-card-2','member-card-3'])actual[id].level-=3;
 actual['member-card-4'].rank=4;
 const current=(await optimizeChallenge({...input,maxEvaluations:0})).results[0];
 const target=current.value+45000;
 const alternative=structuredClone(input.inventory);
 for(const id of ['member-card-1','member-card-4'])alternative.growth[id]=maximum.growth[id];
 assert.ok((await optimizeChallenge({...input,inventory:alternative,maxEvaluations:0})).results[0].value>=target);
 const {plan,proven}=await findChallengeTrainingPlan({...input,target,currentBest:current.value,teams:[current.draft.slots]});
 assert.equal(proven,true);
 assert.equal(plan.draft.modifiers.planningResult.trainedCardCount,2);
 assert.ok(plan.draft.modifiers.planningResult.changedCards.every(c=>c.changes.every(change=>change.field==='level')));
 assert.ok(plan.trainingCost.exp.member>0);
 assert.ok(plan.value>=target);
});

test('ticket and level preferences change the chosen upgrades without spending arena materials',async()=>{
 const input=fixture(),id='member-card-2';
 input.inventory.growth=challengeTraining(input).maximum.growth;
 input.inventory.growth[id].rank=4;input.inventory.growth[id].skillLevel=4;
 const before=structuredClone(input.inventory);
 const current=(await optimizeChallenge({...input,maxEvaluations:0})).results[0];
 const live=[{itemId:'ticket',amount:35,stage:4,usageKind:'skill_level'},
  {itemId:'ticket',amount:40,stage:5,usageKind:'skill_level'},{itemId:'item-3',amount:40000,stage:5,usageKind:'skill_level'}];
 const arena=[{itemId:'arena',amount:10,stage:5,usageKind:'skill_level'}];
 const materials=trainingRequirements([{cardId:id,skillRefs:[{slot:'live',materialRequirements:live},{slot:'gekisou',materialRequirements:arena}],
  materialSummary:[{itemId:'stars',stage:5,usageKind:'member_rank',amount:240},...arena,...live]}]);
 const run=preference=>findChallengeTrainingPlan({...input,target:current.value+1,teams:[current.draft.slots],currentBest:current.value,preference,materials});
 const normal=await run('materials'),save=await run('tickets');
 assert.deepEqual(normal.plan.trainingCost.items,{ticket:40,'item-3':40000});
 assert.deepEqual(save.plan.trainingCost.items,{stars:240});
 assert.deepEqual(await run('levels'),{plan:null,proven:true});
 assert.deepEqual(input.inventory,before);
});

test('material totals use the current level, separate support experience and add only new stages',()=>{
 const {rules}=fixture(),formation=createFormationCalculator(rules);
 const changes=[{field:'level',from:2,to:4},{field:'rank',from:1,to:3}];
 const cost=trainingCost(rules,formation,[{id:'member-card-1',kind:'member',changes:[{field:'awake',from:2,to:3}]},
  {id:'support-card-1',kind:'support',changes}],{
  'member-card-1':[{field:'awake',stage:2,itemId:'item-3',amount:10000},{field:'awake',stage:3,itemId:'item-3',amount:20000}],
  'support-card-1':[2,3,4].map(stage=>({field:'rank',stage,itemId:'support',amount:1}))});
 assert.deepEqual(cost.exp,{member:0,support:350});
 assert.deepEqual(cost.items,{'item-3':20000,support:2});
});

test('all-order target uses the lowest of the 120 scores and never exceeds the current level cap',async()=>{
 const input=fixture();
 const current=(await optimizeChallenge({...input,maxEvaluations:0})).results[0];
 const target=current.maximumScore+1;
 const {plan,proven}=await findChallengeTrainingPlan({...input,objective:'minimum_song_score',preference:'levels',target,
  currentBest:current.value,teams:[current.draft.slots]});
 assert.equal(proven,true);
 assert.equal(plan.value,plan.minimumScore);
 assert.ok(plan.scoreDistribution.outcomes.every(row=>row.score>=target));
 assert.equal(plan.scoreDistribution.count,120);
 assert.ok(plan.draft.modifiers.planningResult.changedCards.every(c=>c.changes.every(x=>x.field==='level')));
 const full=(await optimizeChallenge({...input,inventory:challengeTraining(input).maximum,maxEvaluations:0})).results[0];
 const impossible=await findChallengeTrainingPlan({...input,preference:'levels',target:full.value});
 assert.deepEqual(impossible,{plan:null,proven:true});
});

test('challenge training reoptimizes only owned cards at their caps and retains real growth for comparison',async()=>{
 const input=fixture();
 input.draft.modifiers.tgwCardRank=2;
 input.draft.modifiers.growth={'member-card-1':{awake:5}};
 input.draft.modifiers.planningScenario={scope:'reference'};
 input.draft.modifiers.planningResult={rewardGrowthCardIds:['member-card-6']};
 input.inventory.growth['member-card-1'].gekisouSkillLevel=2;
 input.inventory.memberCardIds.push('member-card-6');
 input.inventory.growth['member-card-6']={...input.inventory.growth['member-card-1']};
 const before=structuredClone({draft:input.draft,inventory:input.inventory});
 const {current,maximum,project}=challengeTraining(input);
 const options={...input,scope:'owned',objective:'expected_song_score',searchMethod:'practical'};
 const actual=await optimizeChallenge({...options,inventory:current});
 const predicted=project(await optimizeChallenge({...options,inventory:maximum}));
 assert.ok(predicted.results[0].value>actual.results[0].value);
 assert.deepEqual(current.growth,before.inventory.growth);
 assert.equal(maximum.growth['member-card-1'].gekisouSkillLevel,2);
 const model=createEventEfficiency({tables:input.rules.tables,sourceReleaseId:input.rules.sourceReleaseId,eventId:1});
 const calc=createFormalSongCalculator(input.rules,input.chart,{eventAdapters:[model.challengeAdapter(input.rules)]});
 for(const row of predicted.results){
  assert.equal(row.value,calc.calculate(row.draft).expectedScore);
  assert.equal(row.draft.modifiers.tgwCardRank,2);
  assert.equal(row.delta,null);
  const {planningResult,planningScenario}=row.draft.modifiers;
  assert.equal(planningScenario.scope,'owned');
  assert.equal(planningResult.changedCards.length,10);
  for(const {id,kind,changes} of planningResult.changedCards){
   assert.ok(before.inventory[kind+'CardIds'].includes(id));
   assert.deepEqual(planningResult.actualGrowth[id],before.inventory.growth[id]);
   assert.ok(changes.every(c=>c.field!=='gekisouSkillLevel'&&c.from===1&&c.to===maximum.growth[id][c.field]));
  }
 }
 assert.deepEqual({draft:input.draft,inventory:input.inventory},before);
});
