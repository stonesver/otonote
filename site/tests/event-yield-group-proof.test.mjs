import test from 'node:test';
import assert from 'node:assert/strict';
import {eventYieldOracleFixture} from './helpers/event-yield-oracle-fixture.mjs';
import {proveEventYieldGroups} from '../src/lib/event-yield-group-proof.mjs';
import {optimizeEventYield} from '../src/lib/event-yield-optimizer.mjs';
import {createFormalSongCalculator} from '../src/lib/scoring-rules/formal-song-score.mjs';
import {createEventEfficiency} from '../src/lib/scoring-rules/event-efficiency.mjs';
import {resolveTeamCardGrowth} from '../src/lib/team-card-view.mjs';
import {materializeTeamAssumptions} from '../src/lib/workbench-team-input.mjs';
function* permutations(xs,n){if(!n){yield [];return;}for(let i=0;i<xs.length;i++)for(const rest of permutations(xs.filter((_,j)=>j!==i),n-1))yield [xs[i],...rest];}
const compare=(a,b,goal)=>(goal==='grade'?b.rank-a.rank:0)||b.total[goal==='eventPoints'?'eventPoints':'badges']-a.total[goal==='eventPoints'?'eventPoints':'badges']||b.total[goal==='eventPoints'?'badges':'eventPoints']-a.total[goal==='eventPoints'?'badges':'eventPoints']||a.seconds-b.seconds;
test('cross-chart first proof matches independent 7200-team native oracle including duration and nonmonotone ranks',async()=>{
 const f=eventYieldOracleFixture(),input={...f,mode:'ordinary',basis:'expectedScore',liveBoost:1,challengeCost:200,includeChallenge:false};
 const second=structuredClone(f.chart);second.id='music-chart-90000103';second.trackId='music-900001';second.skillTimings=[.5,1.5,2.5,3.5,4.5];second.notes=second.notes.filter((_,i)=>i%3!==0);
 f.rules.tables.LiveMusicScore.push({...f.rules.tables.LiveMusicScore.find(r=>r._id===10003803),_id:90000103});
 f.rules.tables.LiveMusic.push({...f.rules.tables.LiveMusic.find(r=>r._id===100038),_id:900001});
 const candidates=[{...f.candidate,seconds:110},{...f.candidate,id:second.id,trackId:second.trackId,seconds:90}],charts=new Map([[f.chart.id,f.chart],[second.id,second]]);
 const model=createEventEfficiency({tables:f.rules.tables,sourceReleaseId:f.rules.sourceReleaseId,eventId:1}),all=[];
 for(const c of candidates){
  const calculator=createFormalSongCalculator(f.rules,charts.get(c.id)),draft=structuredClone(f.draft);draft.selectedSongId=c.trackId;draft.selectedDifficulty=c.difficulty;
  for(const leader of f.inventory.memberCardIds){const members=f.inventory.memberCardIds.filter(id=>id!==leader);members.splice(2,0,leader);
   for(const supports of permutations(f.inventory.supportCardIds,5)){
    draft.slots=members.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]}));
    const score=calculator.calculate(draft),bonuses=model.teamBonus(draft.slots.map(s=>({memberId:Number(s.memberCardId.split('-').at(-1)),supportId:Number(s.supportCardId.split('-').at(-1)),memberRank:1,supportRank:1})));
    const rank=model.scoreRank(Number(c.trackId.split('-').at(-1)),score.expectedScore),reward=model.rewards({mode:'ordinary',scoreRank:rank,...bonuses,liveBoost:1,challengeCost:200});
    all.push({rank,total:{badges:11*reward.badges,eventPoints:11*reward.eventPoints},seconds:c.seconds,score,bonuses,trackId:c.trackId,
     leader,keys:draft.slots.map(s=>s.memberCardId+'|'+s.supportCardId),supports:[...supports]});
   }
  }
 }
 assert.equal(all.length,7200);
 const candidateCache=new Map();
 for(const basis of ['expectedScore','minimumScore','maximumScore'])for(const goal of ['badges','eventPoints','grade']){
  input.basis=basis;
  const comparePlans=(a,b)=>compare(a,b,goal)
   ||(basis==='minimumScore'?b.score.minimumScore-a.score.minimumScore:0)
   ||b.score.expectedScore-a.score.expectedScore||b.score.power-a.score.power;
  const checkTies=(row,best)=>{
   if(basis==='minimumScore')assert.equal(row.minimumScore,best.score.minimumScore);
   assert.equal(row.expectedScore,best.score.expectedScore);
   assert.equal(row.power,best.score.power);
  };
  const exact=all.map(row=>{const rank=model.scoreRank(Number(row.trackId.split('-').at(-1)),row.score[basis]);const reward=model.rewards({mode:'ordinary',scoreRank:rank,...row.bonuses,liveBoost:1,challengeCost:200});return {...row,rank,total:{badges:11*reward.badges,eventPoints:11*reward.eventPoints}};});
  const seed=await optimizeEventYield({...input,candidate:candidates[0],chart:f.chart,goal,witnessOnly:true});
  // A legal old result with inflated totals must be re-evaluated, never
  // trusted as an incumbent that could prune the true winner.
  seed.results.forEach(row=>row.total={badges:900000000,eventPoints:800000000});
  const caches=new Map();
  const result=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates,goal,initialRows:seed.results,loadChart:async c=>charts.get(c.id),getScoreCache:async c=>{if(!caches.has(c.id))caches.set(c.id,new Map());return caches.get(c.id);}});
  assert.equal(result.proven,true,JSON.stringify(result));
  const best=exact.toSorted(comparePlans)[0],actual=result.results[0];
  assert.equal(compare({rank:actual.reward.scoreRank,total:actual.total,seconds:actual.song.seconds},best,goal),0,`${basis} ${goal}`);
  assert.equal(result.certificate.coveredChartIds.length,2);
  // Per-chart mode must keep the optimum of the weaker chart too. The oracle
  // above enumerates native scores independently of all production bounds.
  const individual=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates,goal,individualProofs:true,candidateCache,initialRows:seed.results,
   loadChart:async c=>charts.get(c.id),getScoreCache:async c=>caches.get(c.id)??new Map()});
  assert.equal(individual.proven,true);
  assert.equal(individual.certificate.perChartBestProven,true);
  assert.equal(individual.results.length,candidates.length);
  for(const candidate of candidates){
   const expected=exact.filter(r=>r.trackId===candidate.trackId).toSorted(comparePlans)[0];
   const row=individual.results.find(r=>r.song.id===candidate.id);
   assert.ok(row,`missing ${candidate.id}`);
   assert.equal(compare({rank:row.reward.scoreRank,total:row.total,seconds:row.song.seconds},expected,goal),0,`${basis} ${goal} ${candidate.id}`);
   checkTies(row,expected);
   const native=createFormalSongCalculator(f.rules,charts.get(candidate.id)).calculate(row.draft);
   assert.equal(row.orderCount,120,'proof screening must never supply a displayed score');
   for(const field of ['minimumScore','expectedScore','maximumScore'])assert.equal(row[field],native[field]);
  }
  // A parallel shard may receive only a formation scored on another chart.
  // Even the deliberately inflated source totals above must be replaced by
  // native destination scores before they can bound this one-chart domain.
  const foreign=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[candidates[1]],goal,
   individualProofs:true,allowForeignSeeds:true,initialRows:seed.results,loadChart:async c=>charts.get(c.id),getScoreCache:async()=>new Map()});
  const foreignExpected=exact.filter(r=>r.trackId===candidates[1].trackId).toSorted(comparePlans)[0];
  assert.equal(foreign.proven,true);assert.deepEqual(foreign.certificate.coveredChartIds,[candidates[1].id]);
  assert.equal(foreign.results.length,1);
  checkTies(foreign.results[0],foreignExpected);
  assert.equal(compare({rank:foreign.results[0].reward.scoreRank,total:foreign.results[0].total,seconds:foreign.results[0].song.seconds},foreignExpected,goal),0);
  // Reuse preparation across a different constrained domain. Locked pairs,
  // leader and required supports must survive all chart/card cache reuse.
  const constraints={leaderId:'member-card-1',requiredSupportIds:['support-card-6'],
   lockedPairs:[{memberCardId:'member-card-2',supportCardId:'support-card-3'}]};
  const constrainedInput={...input,constraints};
  const constrainedSeed={...seed.results[0],draft:{...structuredClone(f.draft),slots:[
   ['member-card-3','support-card-1'],['member-card-2','support-card-3'],['member-card-1','support-card-2'],
   ['member-card-4','support-card-4'],['member-card-5','support-card-6']
  ].map(([memberCardId,supportCardId])=>({memberCardId,supportCardId}))}};
  const constrained=await proveEventYieldGroups({rules:f.rules,eventId:1,input:constrainedInput,candidates,goal,individualProofs:true,candidateCache,
   initialRows:[constrainedSeed],loadChart:async c=>charts.get(c.id),getScoreCache:async c=>caches.get(c.id)??new Map()});
  assert.equal(constrained.proven,true,`${basis} ${goal}: ${JSON.stringify(constrained.certificate)}`);
  for(const candidate of candidates){
   const expected=exact.filter(r=>r.trackId===candidate.trackId&&r.leader===constraints.leaderId&&r.supports.includes('support-card-6')&&r.keys.includes('member-card-2|support-card-3'))
    .toSorted(comparePlans)[0];
   const row=constrained.results.find(r=>r.song.id===candidate.id);
   assert.ok(row);
   assert.equal(compare({rank:row.reward.scoreRank,total:row.total,seconds:row.song.seconds},expected,goal),0,`locked ${basis} ${goal} ${candidate.id}`);
   checkTies(row,expected);
   assert.equal(row.draft.slots[2].memberCardId,constraints.leaderId);
   assert.ok(row.draft.slots.some(s=>s.memberCardId==='member-card-2'&&s.supportCardId==='support-card-3'));
   assert.ok(row.draft.slots.some(s=>s.supportCardId==='support-card-6'));
  }
 }
});
test('cross-chart proof explicitly refuses unsupported tie refinement',async()=>{
 const f=eventYieldOracleFixture();const result=await proveEventYieldGroups({rules:f.rules,eventId:1,input:{...f,mode:'ordinary',refineScoreTies:true},candidates:[f.candidate],goal:'badges'});
 assert.equal(result.proven,false);assert.equal(result.certificate.coverageComplete,false);
});

test('cross-chart owned results keep actual growth despite a prior full-reference team',async()=>{
 const f=eventYieldOracleFixture();f.inventory.supportCardIds=f.inventory.supportCardIds.slice(0,5);
 const input={...f,mode:'ordinary',basis:'expectedScore',liveBoost:1,challengeCost:200,includeChallenge:false,
  constraints:{leaderId:'member-card-3',lockedPairs:f.draft.slots.map(s=>({...s}))}};
 input.draft.modifiers.planningScenario={scope:'reference',unknownGrowth:'reference',referenceGrowth:'maximum'};
 const before=structuredClone(input),result=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[f.candidate],goal:'badges',
  initialRows:[{draft:f.draft,song:f.candidate,orderCount:120,reward:{mode:'ordinary'},total:{badges:0,eventPoints:0}}],
  loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
 assert.equal(result.proven,true,JSON.stringify(result));assert.ok(result.results.length);
 const data={rules:f.rules,...Object.fromEntries(['member','support'].map(kind=>[`${kind}Cards`,f.inventory[`${kind}CardIds`].map(id=>({id,kind}))]))};
 for(const row of result.results){
  const applied=materializeTeamAssumptions(row.draft,data,f.inventory);
  assert.deepEqual(applied.modifiers.growth,row.draft.modifiers.growth);
  for(const slot of row.draft.slots)for(const kind of ['member','support']){
   const id=slot[`${kind}CardId`];
   assert.deepEqual(resolveTeamCardGrowth({card:{id,kind},draft:row.draft,inventory:f.inventory,rules:f.rules}),{growth:f.inventory.growth[id],source:'actual'});
  }
 }
 assert.deepEqual(input,before);
});

test('equal rewards keep the faster chart in the proven first-place domain',async()=>{
 const f=eventYieldOracleFixture();f.inventory.supportCardIds=f.inventory.supportCardIds.slice(0,5);
 f.rules.tables.LiveScoreRank.forEach(r=>r._requiredScore=1);
 const chart={...structuredClone(f.chart),id:'music-chart-10003802',difficulty:'hard'};
 const short={...f.candidate,id:chart.id,difficulty:'hard',seconds:90},long={...f.candidate,seconds:110};
 const constraints={leaderId:'member-card-1',lockedPairs:f.draft.slots.map(s=>({...s}))};
 const input={...f,mode:'ordinary',basis:'expectedScore',liveBoost:1,challengeCost:200,includeChallenge:false,constraints};
 const initial=await optimizeEventYield({...input,candidate:long,goal:'badges'});
 const options={rules:f.rules,eventId:1,input,candidates:[long,short],goal:'badges',initialRows:initial.results,loadChart:async c=>c.id===short.id?chart:f.chart,getScoreCache:async()=>new Map()};
 const result=await proveEventYieldGroups(options);
 assert.equal(result.proven,true);assert.equal(result.results[0].song.id,short.id);
 assert.deepEqual(result.results[0].total,initial.results[0].total);
 const controller=new AbortController();
 const cancelled=await proveEventYieldGroups({...options,signal:controller.signal,onProgress:p=>{if(p.phase==='event-group-proof')controller.abort();}});
 assert.equal(cancelled.proven,false);assert.equal(cancelled.certificate.reason,'cancelled');
 const cancelledIndividual=await proveEventYieldGroups({...options,individualProofs:true,signal:controller.signal});
 assert.equal(cancelledIndividual.certificate.perChartBestProven,false);
});

test('fixed members use the actual cumulative leader count across every support pairing',async()=>{
 const f=eventYieldOracleFixture(),t=f.rules.tables;
 t.EventEffect=[];
 t.SkillTarget.push({_id:990,_skillTargetType:3,_characterID:t.MemberCard.find(m=>m._id===1)._characterID});
 t.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3000,_conditionValues:[1],_conditionTargetIDs:[990],_maxCumulativeCount:2});
 t.MemberCard.find(m=>m._id===3)._leaderSkillID=991;
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1501,_effectValue:2400,
  _skillCumulativeConditionID:991,_skillTargetIDs:[]});
 const song=createFormalSongCalculator(f.rules,f.chart);
 const scores=[];
 for(const supports of permutations(f.inventory.supportCardIds,5)){
  const draft={...f.draft,slots:f.draft.slots.map((s,i)=>({...s,supportCardId:supports[i]}))};
  scores.push({draft,score:song.calculate(draft).minimumScore});
 }
 scores.sort((a,b)=>a.score-b.score);
 assert.ok(scores[0].score<scores.at(-1).score);
 const input={...f,mode:'ordinary',basis:'minimumScore',liveBoost:1,includeChallenge:false,
  constraints:{leaderId:'member-card-3',requiredMemberIds:f.inventory.memberCardIds}};
 const seed={draft:scores[0].draft,song:f.candidate,orderCount:120,reward:{mode:'ordinary'},total:{badges:0,eventPoints:0}};
 for(const delta of [0,1]){
  t.LiveScoreRank.forEach(r=>r._requiredScore=r._liveScoreRank===7?scores.at(-1).score+delta:r._liveScoreRank-2);
  const proof=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[f.candidate],goal:'badges',individualProofs:true,
   initialRows:[seed],loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
  assert.equal(proof.certificate.perChartBestProven,true);
  assert.equal(proof.results[0].reward.scoreRank,7-delta);
  assert.equal(proof.results[0].minimumScore,song.calculate(proof.results[0].draft).minimumScore);
 }
});

test('both bonus floors preserve the best mixed team under a cumulative band leader',async()=>{
 const f=eventYieldOracleFixture(),t=f.rules.tables;
 for(const [kind,n] of [['member',6],['member',7],['support',7]]){
  const id=kind+'-card-'+n;
  f.inventory[kind+'CardIds'].push(id);
  f.inventory.growth[id]={...f.inventory.growth[kind+'-card-5']};
 }
 f.draft.modifiers.growth=f.inventory.growth;
 // The off-band member earns event points but lowers everyone's leader bonus.
 // The independent badge bonus belongs to support 6.
 t.EventEffect[0]._memberCardId=6;
 t.MemberCard.find(m=>m._id===3)._leaderSkillID=991;
 t.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3001,_conditionValues:[1],_conditionTargetIDs:[3],_maxCumulativeCount:4});
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1500,_effectValue:2000,
  _skillCumulativeConditionID:991,_skillTargetIDs:[]});
 const constraints={leaderId:'member-card-3',lockedPairs:f.draft.slots.slice(0,3)};
 const song=createFormalSongCalculator(f.rules,f.chart);
 // Enumerate all 3 × 6 completions carrying both bonuses, pairing support 6
 // with either open member. Only the best can reach the last grade.
 let threshold=0;
 for(const other of [4,5,7])for(const [a,b] of permutations([4,5,6,7],2)){
  if(a!==6&&b!==6)continue;
  const slots=[...constraints.lockedPairs,
   {memberCardId:'member-card-6',supportCardId:'support-card-'+a},
   {memberCardId:'member-card-'+other,supportCardId:'support-card-'+b}];
  threshold=Math.max(threshold,song.calculate({...f.draft,slots}).minimumScore);
 }
 for(const r of t.LiveScoreRank)r._requiredScore=r._liveScoreRank===7?threshold:r._liveScoreRank-2;
 const input={...f,mode:'ordinary',basis:'minimumScore',liveBoost:1,includeChallenge:false,constraints};
 const seed={draft:f.draft,song:f.candidate,orderCount:120,reward:{mode:'ordinary'},total:{badges:0,eventPoints:0}};
 for(const goal of ['badges','eventPoints']){
  const proof=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[f.candidate],goal,individualProofs:true,
   initialRows:[seed],loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
  assert.ok(proof.certificate.perChartBestProven);
  const row=proof.results[0];
  assert.equal(row.reward.scoreRank,7);
  assert.equal(row.minimumScore,threshold);
  assert.equal(row.orderCount,120);
  assert.ok(row.draft.slots.some(s=>s.memberCardId==='member-card-6'));
  assert.ok(row.draft.slots.some(s=>s.supportCardId==='support-card-6'));
 }
});

test('single and grouped reward proofs retain the winning pure or mixed roster',async()=>{
 for(const strongerPure of [true,false]){
  const f=eventYieldOracleFixture(),t=f.rules.tables;
  t.EventEffect=[];
  f.inventory.memberCardIds.push('member-card-6');
  f.inventory.growth['member-card-6']={...f.inventory.growth['member-card-5']};
  f.inventory.supportCardIds.pop();
  f.draft.modifiers.growth=f.inventory.growth;
  // Include notes after the last activation even in the worst skill order.
  for(const note of f.chart.notes)note.tick*=3;
  t.MemberCard[2]._liveSkillID=991;
  for(const [id,pure] of [[991,true],[992,false]]){
   t.SkillCondition.push({_id:id,_conditionType:3001,_conditionValues:[],_conditionTargetIDs:[3],_isPositive:pure});
   t.SkillConditionSet.push({_id:id,_group:id,_conditionIds:[id]});
   t.LiveSkillEffect.push({...t.LiveSkillEffect[0],_id:id,_liveSkillID:991,_skillConditionGroup:id,_effectValue:pure===strongerPure?30000:1000});
  }
  // Four locked pairs leave two legal rosters. Start from the weaker one
  // and put the last grade exactly at the better roster's native minimum.
  const mixed=structuredClone(f.draft);mixed.slots[4].memberCardId='member-card-6';
  const song=createFormalSongCalculator(f.rules,f.chart);
  const [winner,loser]=strongerPure?[f.draft,mixed]:[mixed,f.draft];
  const threshold=song.calculate(winner).minimumScore;
  assert.ok(threshold>song.calculate(loser).minimumScore);
  for(const r of t.LiveScoreRank)r._requiredScore=r._liveScoreRank===7?threshold:r._liveScoreRank-2;
  const input={...f,mode:'ordinary',basis:'minimumScore',liveBoost:1,includeChallenge:false,goal:'eventPoints',
   constraints:{leaderId:'member-card-3',lockedPairs:f.draft.slots.slice(0,4)}};
  const seed={draft:loser,song:f.candidate,orderCount:120,reward:{mode:'ordinary'},total:{badges:0,eventPoints:0}};
  const grouped=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[f.candidate],goal:input.goal,
   individualProofs:true,initialRows:[seed],loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
  const single=await optimizeEventYield(input);
  assert.ok(grouped.certificate.perChartBestProven&&single.certifiedSearch.bestProven);
  for(const result of [grouped,single]){
   assert.equal(result.results[0].reward.scoreRank,7);
   assert.equal(result.results[0].minimumScore,threshold);
   assert.equal(result.results[0].orderCount,120);
  }
 }
});

test('identical type and tags do not merge different song-band skill profiles',async()=>{
 const f=eventYieldOracleFixture(),t=f.rules.tables;
 const music=t.LiveMusic.find(row=>row._id===100038);
 music._bandIDs=[2];
 t.LiveMusic.push({...music,_id:900001,_bandIDs:[1]});
 t.LiveMusicScore.push({...t.LiveMusicScore.find(r=>r._id===10003803),_id:90000103});
 const second={...f.chart,id:'music-chart-90000103',trackId:'music-900001'};
 const candidates=[f.candidate,{...f.candidate,id:second.id,trackId:second.trackId}];
 t.SkillCondition.push({_id:993,_conditionType:4013,_conditionValues:[],_conditionTargetIDs:[3],_isPositive:true});
 t.SkillConditionSet.push({_id:993,_group:993,_conditionIds:[993]});
 for(const e of t.LiveSkillEffect)e._activationTimeSecond=0.5;
 t.SupportCard[0]._supportSkillId01=993;
 t.SupportSkillEffect.push({...t.SupportSkillEffect[0],_id:993,_supportSkillID:993,_skillConditionGroup:993,_effectValue:6000});
 const constraints={leaderId:'member-card-3',lockedPairs:f.draft.slots};
 const input={...f,mode:'ordinary',basis:'expectedScore',liveBoost:1,includeChallenge:false,constraints};
 const initialRows=candidates.map(song=>({draft:{...f.draft,selectedSongId:song.trackId},song,orderCount:120,reward:{mode:'ordinary'},total:{badges:0,eventPoints:0}}));
 const proof=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates,goal:'badges',individualProofs:true,
   initialRows,loadChart:async c=>c.id===second.id?second:f.chart,getScoreCache:async()=>new Map()});
 assert.equal(proof.proven,true);
 assert.equal(proof.stats.groups,2);
 for(const chart of [f.chart,second]){
  const row=proof.results.find(r=>r.song.id===chart.id);
  assert.equal(row.expectedScore,createFormalSongCalculator(f.rules,chart).calculate(row.draft).expectedScore);
 }
 assert.notEqual(proof.results[0].expectedScore,proof.results[1].expectedScore);
});
