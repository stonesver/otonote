import test from 'node:test';
import assert from 'node:assert/strict';
import {eventYieldOracleFixture} from './helpers/event-yield-oracle-fixture.mjs';
import {optimizeEventYield,eventBonusCeiling} from '../src/lib/event-yield-optimizer.mjs';
import {proveEventYieldGroups} from '../src/lib/event-yield-group-proof.mjs';
import {createFormalSongCalculator} from '../../packages/scoring/scoring-rules/formal-song-score.mjs';
import {createFormalSkillResolver} from '../../packages/scoring/scoring-rules/formal-skills.mjs';
import {createBonusConstrainedScoreEnvelopeBound} from '../../packages/scoring/scoring-rules/bonus-constrained-score-bound.mjs';
import {createOrdinaryScoreBound} from '../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import {resolveSearchInput} from '../../packages/scoring/scoring-rules/formation-input.mjs';
import {createFormationCalculator} from '../../packages/scoring/scoring-rules/formation-power.mjs';

function fixture(){
 const f=eventYieldOracleFixture();
 f.chart.notes=Array.from({length:60},(_,i)=>({id:'n'+i,type:'tap',tick:i*480}));
 f.chart.skillTimings=[1,10,20,30,40];f.rules.tables.EventEffect=[];
 f.inventory.memberCardIds=['member-card-1','member-card-27','member-card-53','member-card-4','member-card-30'];
 f.draft.slots.forEach((slot,i)=>slot.memberCardId=f.inventory.memberCardIds[i]);
 for(const id of f.inventory.memberCardIds)f.inventory.growth[id]={level:1,rank:1,awake:1,skillLevel:1};
 f.draft.modifiers.growth=structuredClone(f.inventory.growth);
 for(const prefix of ['Live','ChallengeLive']){
  f.rules.tables[prefix+'EventPoint'].forEach(r=>r._value=r._scoreRank*100);
  f.rules.tables[prefix+'EventReward'].forEach(r=>r._resourceCount=r._scoreRank*100);
 }
 f.rules.tables.LiveScoreRank.forEach(r=>r._requiredScore=r._liveScoreRank===7?542713:(r._liveScoreRank-2)*10000);
 return {...f,mode:'ordinary',basis:'minimumScore',liveBoost:1,challengeCost:200,includeChallenge:false};
}
function* permutations(xs,n){if(!n){yield [];return;}for(let i=0;i<xs.length;i++)for(const rest of permutations(xs.filter((_,j)=>i!==j),n-1))yield [xs[i],...rest];}

test('minimum-score proof finishes without enumerating thousands of average-score false positives',async()=>{
 const f=fixture(),song=createFormalSongCalculator(f.rules,f.chart);let maxMinimum=0,count=0;
 // Independent native scoring oracle: all leaders and support pairings,
 // each scored over all 120 skill orders, with no production search/bounds.
 for(const leader of f.inventory.memberCardIds){
  const members=f.inventory.memberCardIds.filter(id=>id!==leader);members.splice(2,0,leader);
  for(const supports of permutations(f.inventory.supportCardIds,5)){
   const draft={...f.draft,slots:members.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]}))};
   maxMinimum=Math.max(maxMinimum,song.calculate(draft).minimumScore);count++;
  }
 }
 assert.equal(count,3600);assert.ok(maxMinimum<542713);
 const initial=await optimizeEventYield({...f,goal:'badges',witnessOnly:true}),controller=new AbortController();
 const result=await proveEventYieldGroups({rules:f.rules,eventId:1,input:f,candidates:[f.candidate],goal:'badges',initialRows:initial.results,
  loadChart:async()=>f.chart,getScoreCache:async()=>new Map(),signal:controller.signal,
  onProgress:p=>{if(p.visited>2000)controller.abort();}});
 assert.equal(result.proven,true,`proof still exceeds 2000 states: ${JSON.stringify(result.stats)}`);
 assert.equal(result.results[0].reward.scoreRank,6);
 assert.deepEqual(result.results[0].total,{badges:33000,eventPoints:33000});
 assert.ok(result.stats.visited<100,JSON.stringify(result.stats));
 // A per-chart certificate finishes the tied reward domain separately.
 // This inventory is missing cards, includes uneven growth and has a
 // target grade just above every attainable minimum.
 for(const goal of ['badges','eventPoints']){
  const proof=await proveEventYieldGroups({rules:f.rules,eventId:1,input:f,candidates:[f.candidate],goal,initialRows:initial.results,
   individualProofs:true,loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
  assert.equal(proof.certificate.perChartBestProven,true);
  assert.equal(proof.results[0].minimumScore,maxMinimum);
  assert.deepEqual(proof.results[0].total,result.results[0].total);
  assert.equal(song.calculate(proof.results[0].draft).minimumScore,maxMinimum);
 }
 // Single-chart and continuation challenges must use the same minimum-score
 // information as grouped ordinary searches. The oracle above applies here
 // too: this fixture has no event power effects or challenge song override.
 for(const mode of ['ordinary','challenge']){
  const controller=new AbortController();
  const single=await optimizeEventYield({...f,mode,goal:'badges',refineStability:false,signal:controller.signal,
   onProgress:p=>{if(p.phase==='event-reward-exact'&&p.completed>2000)controller.abort();}});
  assert.equal(single.optimality,'proven_within_model',`${mode}: ${JSON.stringify(single.practical.rewardRootCertificate)}`);
  assert.equal(single.results[0].reward.scoreRank,6);
  assert.deepEqual(single.results[0].total,mode==='ordinary'?{badges:33000,eventPoints:33000}:{badges:600,eventPoints:600});
  assert.ok(single.certifiedSearch.expanded<100,`${mode}: ${JSON.stringify(single.practical.rewardRootCertificate)}`);
 }
});

test('a higher mean can win at a lower maximum-score grade when both rewards tie',async()=>{
 const f=fixture();
 f.chart.skillTimings=[1,29,47,53,59];
 f.inventory.supportCardIds=[60,39,49,32,17].map(id=>'support-card-'+id);
 for(const [i,id] of f.inventory.supportCardIds.entries()){
  f.inventory.growth[id]={level:1,rank:1};
  f.draft.slots[i].supportCardId=id;
 }
 f.draft.modifiers.growth=structuredClone(f.inventory.growth);
 const song=createFormalSongCalculator(f.rules,f.chart);
 let mean,high;
 for(const leader of f.inventory.memberCardIds){
  const members=f.inventory.memberCardIds.filter(id=>id!==leader);members.splice(2,0,leader);
  for(const supports of permutations(f.inventory.supportCardIds,5)){
   const slots=members.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]}));
   const row=song.calculate({...f.draft,slots});
   if(!mean||row.expectedScore>mean.expectedScore)mean=row;
   if(!high||row.maximumScore>high.maximumScore||row.maximumScore===high.maximumScore&&row.expectedScore>high.expectedScore)high=row;
  }
 }
 assert.ok(mean.maximumScore<high.maximumScore&&mean.expectedScore>high.expectedScore);
 const tables=f.rules.tables;
 tables.LiveScoreRank.at(-1)._requiredScore=high.maximumScore;
 tables.LiveEventPoint.at(-1)._value=tables.LiveEventPoint.at(-2)._value;
 tables.LiveEventReward.at(-1)._resourceCount=tables.LiveEventReward.at(-2)._resourceCount;
 for(const basis of ['maximumScore','expectedScore']){
  const input={...f,basis};
  const initial=await optimizeEventYield({...input,goal:'grade'});
  for(const goal of ['badges','grade']){
   const proof=await proveEventYieldGroups({rules:f.rules,eventId:1,input,candidates:[f.candidate],goal,
    initialRows:initial.results.slice(0,1),individualProofs:true,loadChart:async()=>f.chart,getScoreCache:async()=>new Map()});
   const gradeFirst=basis==='maximumScore'&&goal==='grade';
   assert.equal(proof.certificate.perChartBestProven,true);
   assert.equal(proof.results[0].reward.scoreRank,gradeFirst?7:6);
   assert.equal(proof.results[0].expectedScore,(gradeFirst?high:mean).expectedScore);
   assert.equal(proof.results[0].orderCount,120);
  }
 }
});

test('position envelopes bound native scores for every pairing and forced-member subset',()=>{
 const f=fixture(),song=createFormalSongCalculator(f.rules,f.chart),power=createFormationCalculator(f.rules),resolver=createFormalSkillResolver(f.rules);
 const input=resolveSearchInput(f.rules,f.draft,{scope:'owned',inventory:f.inventory}),pairSkills=new Map();
 for(const member of f.inventory.memberCardIds)for(const support of f.inventory.supportCardIds)
  pairSkills.set(member+'|'+support,resolver({slots:[{memberCardId:member,supportCardId:support}],modifiers:f.draft.modifiers})[0]);
 const bound=createOrdinaryScoreBound({song,pairSkills,legacyFactor:Infinity,input,metric:'minimumScore',bonusConstraintBound:true});
 const threshold=542713,subsets=[[],...f.inventory.memberCardIds.map(id=>[id]),f.inventory.memberCardIds.slice(0,3),f.inventory.memberCardIds];
 const envelopes=subsets.map(ids=>bound.normalizedPowerEnvelope(threshold,ids));
 const witness=f.draft.slots.map(s=>({key:s.memberCardId+'|'+s.supportCardId,member:s.memberCardId,support:s.supportCardId}));
 const alternative=witness.map((e,i)=>({...e,support:witness[(i+1)%5].support,key:e.member+'|'+witness[(i+1)%5].support}));
 const conditions=[
  {members:[f.inventory.memberCardIds[0]],supports:[]},
  {members:f.inventory.memberCardIds.slice(0,2),supports:[]},
  {members:[],supports:witness.slice(0,2).map(e=>e.support)},
  {members:f.inventory.memberCardIds.slice(0,4),supports:[]},
  {members:[],supports:witness.slice(0,4).map(e=>e.support)},
  {members:f.inventory.memberCardIds,supports:[]},
  {members:[],supports:witness.map(e=>e.support)},
  {members:[f.inventory.memberCardIds[0]],supports:witness.slice(0,3).map(e=>e.support)},
 ];
 const conditional=conditions.map(c=>({...c,envelopes:[witness,alternative].map(w=>bound.normalizedPowerEnvelope(threshold,c.members,w,c.supports))}));
 const maximum=createOrdinaryScoreBound({song,pairSkills,legacyFactor:Infinity,input,metric:'maximumScore',bonusConstraintBound:true});
 const priced=[undefined,witness,alternative].map(w=>maximum.normalizedPowerEnvelope(threshold,[],w));
 const average=maximum.normalizedMeanEnvelope(threshold);
 // The same skill may appear both with a fixed activation position and
 // on an optional card. Indexed gains must agree before any rounding.
 for(const env of [...envelopes,...conditional.flatMap(c=>c.envelopes),...priced,average]){
  const cached=createBonusConstrainedScoreEnvelopeBound(env).envelope;
  for(const member of f.inventory.memberCardIds)for(const support of f.inventory.supportCardIds){
   const edge={member,support,key:member+'|'+support};
   assert.equal(cached.gainFor(edge),env.gainFor(edge));
  }
 }
 let tightened=false,tighterMaximum=false;
 for(const supports of permutations(f.inventory.supportCardIds,5)){
  const draft={...f.draft,slots:f.inventory.memberCardIds.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]}))};
  const score=song.calculate(draft),actual=score.minimumScore/threshold,p=power.calculate(draft).total.total;
  const edges=draft.slots.map(s=>({key:s.memberCardId+'|'+s.supportCardId,member:s.memberCardId,support:s.supportCardId}));
  const upperFor=env=>p*(env.baseCoefficient+edges.reduce((sum,e)=>sum+env.gainFor(e),0));
  const fixed=maximum.teamScoreUpper(p,edges);
  assert.ok(fixed>=score.maximumScore);
  assert.ok(upperFor(average)>=score.expectedScore/threshold);
  for(const upper of priced.map(upperFor)){
   assert.ok(upper>=score.maximumScore/threshold);
   assert.ok(upper*threshold>=fixed-1e-7);
   tighterMaximum||=upper<upperFor(priced[0]);
  }
  const values=envelopes.map(upperFor);
  for(const upper of values)assert.ok(upper>=actual,`${upper} < ${actual}`);
  for(const condition of conditional){
   if(!condition.supports.every(id=>supports.includes(id)))continue;
   const bounds=condition.envelopes.map(upperFor);
   for(const upper of [...bounds,(bounds[0]+bounds[1])/2])assert.ok(upper>=actual,`conditional order mixture: ${upper} < ${actual}`);
  }
  tightened||=values.at(-1)<values[0];
 }
 assert.equal(tightened,true,'minimum-score proof must be tighter than the mean envelope');
 assert.ok(tighterMaximum,'position prices should rule out competing uses of the same slot');
});

test('each bonus ceiling counts one variant per character and five distinct supports',()=>{
 const cards={
  member:[[1,80,5],[1,90,2],[2,70,1],[3,60,1],[4,50,1],[5,40,1],[6,30,6]],
  support:[[1,0,10],[2,1,9],[3,2,8],[4,3,7],[5,4,6],[6,5,5]]
 };
 const pool={memberCardIds:cards.member.map((_,i)=>i),supportCardIds:cards.support.map((_,i)=>i)};
 const ceiling=eventBonusCeiling(pool,(kind,i)=>{
  const [character,rewardBP,eventPointBP]=cards[kind][i];
  return {characterIds:[character],rewardBP,eventPointBP};
 });
 assert.deepEqual(ceiling,{rewardBP:90+70+60+50+40+5+4+3+2+1,eventPointBP:6+5+1+1+1+10+9+8+7+6});
});
