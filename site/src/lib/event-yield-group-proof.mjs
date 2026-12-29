import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {createMaximumPairing,createGridPairingFactory,partitionPairing} from './scoring-rules/maximum-pairing.mjs';
import {draftFromPairing} from './inventory-optimizer.mjs';
import {createFormalSkillResolver} from './scoring-rules/formal-skills.mjs';
import {createFormalSongCalculator,prepareFormalChart} from './scoring-rules/formal-song-score.mjs';
import {createMixedBandCheck,createOrdinaryScoreBound} from '../../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import {createBonusConstrainedScoreEnvelopeBound} from '../../../packages/scoring/scoring-rules/bonus-constrained-score-bound.mjs';
import {createCandidateEvaluator} from './formation-candidate-evaluator.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {prepareEventSearchInput} from './event-search-input.mjs';
import {createEventScoreCacheBinding,bindEventCandidateCache} from './event-search-cache.mjs';
import {compareEventPlans,compareEventRewards} from './event-yield-goals.mjs';
import {createEventTeamScoreUpper,eventTeamScoreUpper,refineEventYieldTeams} from './event-yield-refinement.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {eventBonusCeiling,createMinimumBonus,eventCandidateKey,createChallengeContinuationPlanner,createEventYieldRewardTransform,attainableBonusSums,bonusCardRestriction} from './event-yield-optimizer.mjs';

import {skillOrdersFor} from '../../../packages/scoring/scoring-rules/skill-order-sampling.mjs';

const supportOrders=skillOrdersFor('full');
const HEURISTIC_SCORES_PER_CHART=48;

/** Prove the best reward tuple globally or independently for every chart. Chart envelopes
 * are normalized by each grade threshold before merging. A merged envelope
 * is a relaxation, never a synthetic score. Unknown coverage returns unproven
 * so the batch runner can retain its full individual-chart fallback. */
export async function proveEventYieldGroups({rules,eventId,input,candidates,challengeRows=[],initialRows=[],goal,
 candidateCache=new Map(),challengePlanCache,loadChart,getScoreCache,yieldControl=async()=>{},onProgress=()=>{},signal,individualProofs=false,allowForeignSeeds=false}){
 input={basis:'minimumScore',...input};
 await bindEventCandidateCache(candidateCache,rules);
 const stats={groups:0,groupsCompleted:0,leaders:0,visited:0,expanded:0,cardPartitions:0,chartPartitions:0,pairPartitions:0,prunedPartitions:0,
  fullScoreCalculations:0,boundScoreCalculations:0,scoreCacheHits:0,jointBoundMatchingCalls:0,powerMatchingCalls:0,
  heuristicScores:0,transferScores:0,representativeScores:0,candidateBoundPruned:0,normalizedEnvelopes:0,repeatedCandidatesSkipped:0,
  cardDomainCacheHits:0,bonusDomainCacheHits:0,minimumWitnessPruned:0};
 let rows=[],covered=[];
 const compare=(a,b)=>compareEventRewards(a,b,goal,!individualProofs);
 const perChart=new Map();
 // A shared node can be excluded against the weakest incumbent among its
 // charts: beating ANY chart's incumbent also beats this lower reward tuple.
 // Splitting unresolved nodes retains every chart and every legal formation.
 const firstFor=charts=>individualProofs?charts.reduce((worst,e)=>{const row=perChart.get(e.candidate.id);return !worst||compare(row,worst)>0?row:worst;},null):rows[0];
 const retain=row=>{
  if(individualProofs){
   const old=perChart.get(row.song.id);
   const comparison=old?compare(row,old):-1;
   if(comparison>0||comparison===0&&compareEventPlans(row,old,goal)>=0)return;
   perChart.set(row.song.id,row);
   rows=[...perChart.values()].sort(compare);
  }else rows=[row,...rows.filter(r=>r.id!==row.id||r.song.id!==row.song.id)].sort(compare).slice(0,12);
 };
 const finish=(proven,reason)=>({results:rows,proven,certificate:{bestProven:proven,perChartBestProven:proven&&individualProofs,proofTarget:individualProofs?'best_for_each_chart':'best_for_goal_over_selected_charts',
  certifiedCount:proven?(individualProofs?candidates.length:1):0,topNComplete:false,alternativesOptimality:individualProofs?'each_chart_reward_proven':'not_proven',scoreTieOptimality:'not_proven',
  scope:'all_selected_charts_given_challenge_rows',objective:individualProofs?'per_chart_reward_tuple':'reward_tuple_and_duration',
  proof:'normalized_chart_groups_and_complete_card_pair_partitions',coverageComplete:proven,
  coveredChartIds:[...covered],candidateChartIds:candidates.map(c=>c.id),...(reason?{reason}:{})},stats:{...stats}});
 if(!candidates.length||input.mode!=='ordinary'||input.refineScoreTies||input.draft.modifiers?.performanceScenario)
  return finish(false,'group_bound_unavailable');
 const metric=goal==='eventPoints'?'eventPoints':'badges',other=metric==='badges'?'eventPoints':'badges';
 const primary=metric==='badges'?'rewardBP':'eventPointBP',secondary=primary==='rewardBP'?'eventPointBP':'rewardBP';
 if(input.scope==='owned'&&!input.inventory)return finish(false,'missing_owned_inventory');
 const options=prepareEventSearchInput({rules,draft:input.draft,scope:input.scope,inventory:input.inventory,
  rewardCards:input.rewardCards??[],rewardGrowth:input.rewardGrowth??'level',rewardGrowthOverride:input.rewardGrowthOverride??false});
 let draft=structuredClone(options.draft);draft.modifiers??={};delete draft.modifiers.event;
 if(options.scope==='owned'){
  if(!options.inventory)return finish(false,'missing_owned_inventory');
  draft.modifiers.growth=structuredClone(options.inventory.growth??{});
 }
 // The inventory, growth and constraints are fixed for the entire job.
 // Only the song fields and five freshly selected pairs vary.
 const selection=resolveSearchInput(rules,draft,{scope:options.scope,inventory:options.inventory,constraints:input.constraints??{}});
 draft=selection.draft;
 const model=createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId});
 model.challengeCosts=rules.tables.ChallengeMusicBoostBonus.map(r=>r._consumedChallengePointCount);
 const cardBonuses=new Map(),cardBonus=(kind,id)=>{
  if(!cardBonuses.has(id))cardBonuses.set(id,model.cardBonus(kind,Number(id.split('-').at(-1)),draft.modifiers.growth?.[id]?.rank??1));
  return cardBonuses.get(id);
 };
 const bonusOf={rewardBP:e=>e.bonus.rewardBP,eventPointBP:e=>e.bonus.eventPointBP,both:e=>e.bonus.rewardBP+e.bonus.eventPointBP};
 const pairBonus=e=>{
  if(e.bonus)return e.bonus;
  const a=cardBonus('member',e.member),b=cardBonus('support',e.support);
  return {rewardBP:a.rewardBP+b.rewardBP,eventPointBP:a.eventPointBP+b.eventPointBP};
 };
 const planners=new Map(),plans=new Map();
 const continuationFor=(cp,objective)=>{
  const key=objective+':'+cp;if(plans.has(key))return plans.get(key);
  if(!planners.has(objective))planners.set(objective,createChallengeContinuationPlanner(model,challengeRows,objective));
  const plan=planners.get(objective)(cp);plans.set(key,plan);return plan;
 };
 const plays=Math.floor(input.budget/input.liveBoost);
 // The continuation objective and CP budget are fixed for this proof.
 // Repeated threshold probes still use the exact integer reward at each rank.
 const totals={rewardBP:Array.from({length:8},()=>new Map()),eventPointBP:Array.from({length:8},()=>new Map())};
 const totalAt=(rank,kind,bp)=>{
  const cache=totals[kind][rank];
  if(cache.has(bp))return cache.get(bp);
  const reward=model.rewards({mode:'ordinary',scoreRank:rank,rewardBP:kind==='rewardBP'?bp:0,eventPointBP:kind==='eventPointBP'?bp:0,liveBoost:input.liveBoost,challengeCost:input.challengeCost});
  const continuation=input.includeChallenge?continuationFor((input.startingCP??0)+plays*reward.challengePoints,metric):null;
  const currency=kind==='rewardBP'?'badges':'eventPoints';
  const value=plays*reward[currency]+(continuation?.[currency]??0);
  if(cache.size<4096)cache.set(bp,value);
  return value;
 };
 const formation=createFormationCalculator(rules);
 const songContext={formation,resolveSkills:createFormalSkillResolver(rules),resolveDynamicSkills:createFormalSkillResolver(rules,{dynamic:true})};
 // Filtering whole rows or columns preserves the grid. Locked or excluded
 // pairs need the general solver because individual edges can be missing.
 const gridPairing=createGridPairingFactory();
 // Only the four LRU numeric workspaces survive a leader change.
 // Do not retain solvers, their edges or any previous bonus bounds.
 const buffers=[];
 const pairingFor=(edges,state)=>state.required.length||state.forbidden.length
  ?createMaximumPairing({edges,required:state.required,requiredMembers:state.memberRequired,requiredSupports:state.supportRequired,compact:true})
  :gridPairing(edges,state.memberRequired,state.supportRequired);
 // Apply both floors before flattening the grid. Any cards forced by
 // a floor are mandatory for this matching and its skill envelope only.
 const solveGrid=(domain,state,allowed=[])=>{
  let {matrix,columns,edges}=domain;
  if(edges){
   if(allowed.length)edges=edges.filter(e=>allowed.every(a=>a.members.has(e.member)&&a.supports.has(e.support)));
  }else{
   for(const a of allowed){
    matrix=matrix.filter(row=>a.members.has(row[0].member));
    columns=columns.filter(i=>a.supports.has(domain.matrix[0][i].support));
   }
   edges=new Array(matrix.length*columns.length);
   let index=0;
   for(const row of matrix)for(const column of columns)edges[index++]=row[column];
  }
  if(allowed.length)state={...state,
   memberRequired:[...new Set([...state.memberRequired,...allowed.flatMap(a=>a.memberRequired)])],
   supportRequired:[...new Set([...state.supportRequired,...allowed.flatMap(a=>a.supportRequired)])],
  };
  stats.powerMatchingCalls++;
  const solve=pairingFor(edges,state);
  return {edges,solve,memberRequired:state.memberRequired,supportRequired:state.supportRequired,power:solve(),unrestricted:!allowed.length,matchingKeys:{rewardBP:{},eventPointBP:{},both:{}}};
 };
 const groups=new Map(),entries=[];
 const loadEntry=async entry=>{
  const {candidate}=entry,chart=await loadChart(candidate);
  if(chart.id!==candidate.id||chart.trackId!==candidate.trackId||chart.difficulty!==candidate.difficulty||chart.sourceReleaseId&&chart.sourceReleaseId!==rules.sourceReleaseId)
   return false;
  entry.chart=chart;
  return true;
 };
 const cardIndex=new Map(),profilesByBand=new Map();
 for(const id of [...selection.inventory.memberCardIds,...selection.inventory.supportCardIds])cardIndex.set(id,cardIndex.size);
 // Song-band support skills can change the duration of the same member skill.
 // Share precomputed pairs only across songs with the same band assignment.
 const prepareProfiles=async selectedSongId=>{
  const signatures=new Map(),profileIds=new Map(),pairSkills=new Map();
  const memberPairs=new Map(),supportProfiles=[];
  for(const id of cardIndex.keys())memberPairs.set(id,new Map());
  for(const memberCardId of selection.inventory.memberCardIds){
   if(signal?.aborted)return null;
   for(const supportCardId of selection.inventory.supportCardIds){
    const key=memberCardId+'|'+supportCardId;
    const skill=songContext.resolveSkills({selectedSongId,slots:[{memberCardId,supportCardId}],modifiers:draft.modifiers})[0];
    const signature=JSON.stringify(skill.liveEffects);
    let id=signatures.get(signature);
    if(id===undefined){
     id=signatures.size;signatures.set(signature,id);pairSkills.set(key,skill);
    }
    profileIds.set(key,id);
    memberPairs.get(memberCardId).set(id,key);
    memberPairs.get(supportCardId).set(id,key);
   }
   await yieldControl();
  }
  for(const support of selection.inventory.supportCardIds){
   for(const id of memberPairs.get(support).keys())supportProfiles.push([support,id]);
  }
  return {profileIds,pairSkills,profileIndex:{memberPairs,supportProfiles},isMixed:createMixedBandCheck(rules,pairSkills)};
 };
 for(const candidate of [...candidates].sort((a,b)=>(a.seconds??Infinity)-(b.seconds??Infinity)||a.id.localeCompare(b.id))){
  if(signal?.aborted)return finish(false,'cancelled');
  const next={...draft,selectedSongId:candidate.trackId,selectedDifficulty:candidate.difficulty};
  const resolved={...selection,draft:next};
  const key=eventCandidateKey(rules,next,options.inventory,options.scope,[],true,input.constraints??{});
  const music=rules.tables.LiveMusic.find(r=>`music-${r._id}`===candidate.trackId);
  let group=groups.get(key);
  if(!group){
   const bandKey=JSON.stringify(music._bandIDs);
   if(!profilesByBand.has(bandKey)){
    const profiles=await prepareProfiles(candidate.trackId);
    if(!profiles)return finish(false,'cancelled');
    profilesByBand.set(bandKey,profiles);
   }
   group={entries:[],resolved,profiles:profilesByBand.get(bandKey),merged:new Map(),transferred:new Set()};groups.set(key,group);
  }
  const grades=new Map(rules.tables.LiveScoreRank.filter(r=>r._group===music._liveScoreRankGroup).map(r=>[r._liveScoreRank,r._requiredScore]));
  const entry={candidate,chart:null,resolved,cacheDraft:next,song:null,bound:null,grades,envelopes:new Map(),group};
  if(!individualProofs&&!await loadEntry(entry))return finish(false,'chart_identity_mismatch');
  entry.transform=createEventYieldRewardTransform({model,cardBonus,candidate,basis:input.basis,mode:'ordinary',liveBoost:input.liveBoost,challengeCost:input.challengeCost,
   budget:input.budget,startingCP:input.startingCP??0,includeChallenge:input.includeChallenge,metric,continuationFor});
  group.entries.push(entry);entries.push(entry);onProgress({phase:'event-group-preparation',stage:'准备跨谱面评分上界',completed:entries.length,total:candidates.length});await yieldControl();
 }
 stats.groups=groups.size;
 // A per-chart proof can verify, transfer and finish an entire power
 // group before reconstructing the next one. Only a global proof needs
 // all chart incumbents before it can start pruning.
 const calculatorFor=(entry,scorePrecision)=>createFormalSongCalculator(rules,entry.chart,{
  scorePrecision,sparseFactors:true,songContext,timeline:entry.timeline??=prepareFormalChart(rules,entry.chart)});
 const songFor=entry=>entry.song??=calculatorFor(entry,'full');
 const fullFor=entry=>entry.evaluator??=createCandidateEvaluator({rules,chart:entry.chart,objective:'expected_song_score'},
  {calculator:formation,song:songFor(entry)});
 const boundFor=(entry,mixedBand=false)=>entry[mixedBand?'mixedBound':'bound']??=createOrdinaryScoreBound({
  song:songFor(entry),...entry.group.profiles,legacyFactor:Infinity,input:entry.resolved,metric:input.basis,bonusConstraintBound:true,mixedBand});
 const releaseEntry=entry=>{entry.evaluator=null;entry.screenEvaluator=null;entry.bound=null;entry.mixedBound=null;entry.song=null;entry.envelopes.clear();};
 const byId=new Map(entries.map(e=>[e.candidate.id,e]));
 const seedEntry=row=>byId.get(row.song?.id)??(allowForeignSeeds?entries[0]:null);
 const cacheFor=async entry=>{
  entry.scoreCache??=await getScoreCache(entry.candidate,'ordinary',input,entry.chart);
  entry.bindScoreCache??=await createEventScoreCacheBinding({rules,chart:entry.chart,draft:entry.cacheDraft});
  entry.bindScoreCache(entry.scoreCache);return entry.scoreCache;
 };
 const characterFor=new Map(rules.tables.MemberCard.map(r=>[`member-card-${r._id}`,r._characterID]));
 const legal=(entry,team)=>{
  const pool=entry.resolved.inventory,c=entry.resolved.constraints,slots=team.slots;
  if(slots?.length!==5||slots.some(s=>!pool.memberCardIds.includes(s.memberCardId)||!pool.supportCardIds.includes(s.supportCardId)))return false;
  const members=slots.map(s=>s.memberCardId),supports=slots.map(s=>s.supportCardId);
  return new Set(members.map(id=>characterFor.get(id))).size===5&&new Set(supports).size===5
   &&(!c.leaderId||slots[2].memberCardId===c.leaderId)&&c.requiredMemberIds.every(id=>members.includes(id))&&c.requiredSupportIds.every(id=>supports.includes(id))
   &&c.lockedPairs.every(p=>slots.some(s=>s.memberCardId===p.memberCardId&&s.supportCardId===p.supportCardId));
 };
 rows=initialRows.filter(r=>seedEntry(r)
  &&r.orderCount===120&&r.reward?.mode==='ordinary'&&legal(seedEntry(r),r.draft)
  &&Number.isSafeInteger(r.total?.badges)&&Number.isSafeInteger(r.total?.eventPoints)).sort(compare);
 // A shard may borrow formations from another chart. Rescore all of those
 // before choosing an incumbent: their old rewards cannot rank destination
 // seeds, and must not displace a better local seed before native scoring.
 if(individualProofs&&!allowForeignSeeds){const seen=new Set();rows=rows.filter(row=>{if(seen.has(row.song.id))return false;seen.add(row.song.id);return true;});}
 else if(!individualProofs)rows=rows.slice(0,12);
 if(!rows.length)return finish(false,'no_verified_initial_row');
 // Rebuild seeds with THIS run's growth, score basis, budget and CP planner.
 // Structural validity alone cannot make a stale result a safe incumbent.
 const seeds=rows;rows=[];
 const verifySeeds=async list=>{
  for(const seed of list){
   if(signal?.aborted)return;
   const entry=seedEntry(seed),edges=seed.draft.slots.map(s=>({member:s.memberCardId,support:s.supportCardId,key:s.memberCardId+'|'+s.supportCardId})).sort((a,b)=>a.key.localeCompare(b.key));
   const team=draftFromPairing(entry.resolved,seed.draft.slots[2].memberCardId,edges,true);
   const cache=await cacheFor(entry);
   const id=team.slots.map(s=>s.memberCardId+'|'+s.supportCardId).join(';');let raw=cache.get('full:'+id);
   if(raw)stats.scoreCacheHits++;else{raw=fullFor(entry).score(team);cache.set('full:'+id,raw);stats.fullScoreCalculations++;}
   retain({...entry.transform(raw,team),draft:team,id,origins:['verified-current-group-seed'],recommendationGoals:[goal]});
   if(!individualProofs)releaseEntry(entry);
  }
 };
 const scoreField=input.basis==='minimumScore'?'minimumScore':'expectedScore';
 const verifyMaximum=individualProofs&&input.basis==='maximumScore';
 const envelopeFor=(entry,rank,requiredMembers=[],witness,requiredSupports=[],mixedBand=false)=>{
  const bound=boundFor(entry,mixedBand);
  const envelope=verifyMaximum&&entry.scoreFloor>0&&!witness
   ?bound.normalizedMeanEnvelope(entry.scoreFloor)
   :bound.normalizedPowerEnvelope(Math.max(entry.scoreFloor??0,entry.grades.get(rank)),requiredMembers,witness,requiredSupports);
  if(!envelope)return null;
  const key=rank+':'+envelope.assignmentKey;
  if(!entry.envelopes.has(key)){
   if(entry.envelopes.size>=64)entry.envelopes.delete(entry.envelopes.keys().next().value);
   entry.envelopes.set(key,envelope);stats.normalizedEnvelopes++;
  }
  return entry.envelopes.get(key);
 };
 // Blended envelopes use the same required cards and skill categories as
 // their components. Cache each category once, including during tightening.
 const gainCount=Math.max(...[...profilesByBand.values()].map(p=>p.pairSkills.size))*(input.basis==='minimumScore'?6:1);
 const mergedFor=(group,charts,rank,state,witness)=>{
  const members=input.basis==='minimumScore'?[...state.memberRequired].sort():[];
  const mixedBand=group.profiles.isMixed(state.memberRequired);
  const envelopes=charts.map(e=>envelopeFor(e,rank,members,witness,state.supportRequired,mixedBand));
  if(envelopes.some(e=>!e))return null;
  const key=rank+':'+charts.map((e,i)=>e.candidate.id+':'+envelopes[i].assignmentKey).join(';');
  if(group.merged.has(key))return group.merged.get(key);
  // Only a conditional minimum distinguishes fixed and optional cards
  // with identical skills. Pair power itself is never merged.
  let gainIndex=edge=>edge.profile;
  if(input.basis==='minimumScore'){
   const kind=state.supportRequired.length>members.length?'support':'member';
   const fixed=new Uint8Array(cardIndex.size).fill(5);
   for(const [i,id] of (kind==='member'?members:state.supportRequired).entries())fixed[cardIndex.get(id)]=i;
   gainIndex=kind==='member'?edge=>edge.profile*6+fixed[edge.memberIndex]:edge=>edge.profile*6+fixed[edge.supportIndex];
  }
  const gainFor=edge=>{
   let max=envelopes[0].gainFor(edge);
   for(let i=1;i<envelopes.length;i++)max=Math.max(max,envelopes[i].gainFor(edge));
   return max;
  };
  const bound=createBonusConstrainedScoreEnvelopeBound({baseCoefficient:Math.max(...envelopes.map(e=>e.baseCoefficient)),
   gainFor,gainIndex,gainCount,integerScore:false,cutoff:1});
  if(group.merged.size>=64)group.merged.delete(group.merged.keys().next().value);
  group.merged.set(key,bound);return bound;
 };
 const screenFor=entry=>entry.screenEvaluator??=createCandidateEvaluator(
  {rules,chart:entry.chart,objective:'expected_song_score',scorePrecision:'screen'},
  {calculator:formation,song:calculatorFor(entry,'screen')});
 const score=async(entry,leader,matching,representative=false,transfer=false)=>{
  // Each chart needs its own useful incumbent. A single run-wide budget
  // starves later charts once early groups consume all optional scores,
  // leaving the complete proof to discover improvements by enumeration.
  if(!representative&&!transfer&&(entry.heuristicScores??0)>=HEURISTIC_SCORES_PER_CHART)return;
  // Bounds can suggest the same matching thousands of times. Its score and
  // reward are fixed within this chart/goal job; it has already updated the
  // incumbent, so even rebuilding its full growth draft is redundant.
  const signature=leader+':'+matching.edges.map(e=>e.key).join(';');
  entry.scored??=new Set();
  if(entry.scored.has(signature)){stats.repeatedCandidatesSkipped++;return;}
  const team=draftFromPairing(entry.resolved,leader,matching.edges,true);if(!legal(entry,team))return;
  const id=team.slots.map(s=>`${s.memberCardId}|${s.supportCardId}`).join(';');
  const cache=await cacheFor(entry);
  let raw=cache.get('full:'+id);
  if(!raw&&input.basis==='minimumScore'){
   const first=individualProofs?perChart.get(entry.candidate.id):rows[0];
   if(first){
    let screened=cache.get('screen:'+id);
    if(!screened){
     screened=screenFor(entry).score(team);cache.set('screen:'+id,screened);stats.screenScoreCalculations=(stats.screenScoreCalculations??0)+1;
    }
    const limit=model.scoreRank(Number(entry.candidate.trackId.split('-').at(-1)),screened.minimumScore);
    let rewardBP=0,eventPointBP=0;for(const edge of matching.edges){const bonus=pairBonus(edge);rewardBP+=bonus.rewardBP;eventPointBP+=bonus.eventPointBP;}
    let possible=false;
    for(let rank=2;rank<=limit;rank++){
     const total={badges:totalAt(rank,'rewardBP',rewardBP),eventPoints:totalAt(rank,'eventPointBP',eventPointBP)};
     const comparison=compare({reward:{scoreRank:rank},total,song:entry.candidate},first);
     if(comparison<0||comparison===0&&screened.minimumScore>=first.minimumScore){possible=true;break;}
    }
    if(!possible){
     if(entry.scored.size>=4096)entry.scored.clear();entry.scored.add(signature);
     if(!transfer&&!representative)entry.heuristicScores=(entry.heuristicScores??0)+1;
     stats.minimumWitnessPruned++;return;
    }
   }
  }
  if(raw)stats.scoreCacheHits++;
  else {
   raw=fullFor(entry).score(team);cache.set('full:'+id,raw);stats.fullScoreCalculations++;
   stats[transfer?'transferScores':representative?'representativeScores':'heuristicScores']++;
   if(!transfer&&!representative)entry.heuristicScores=(entry.heuristicScores??0)+1;
  }
  const row={...entry.transform(raw,team),draft:team,id,origins:['normalized-group-proof'],delta:null,comparison:null,recommendationGoals:[goal]};
  const old=individualProofs?perChart.get(entry.candidate.id):rows[0];retain(row);
  if(entry.scored.size>=4096)entry.scored.clear();
  entry.scored.add(signature);
  const best=individualProofs?perChart.get(entry.candidate.id):rows[0];
  if(!old||compare(best,old)<0){
   onProgress({phase:'event-group-proof',stage:individualProofs?'改进单曲收益方案':'改进跨谱面收益第一名',completed:stats.expanded,bestCandidate:best});
   // A better formation often improves nearby charts too. Transfer only its
   // cards, fully rescore on the destination, and cap this optional work.
   const group=entry.group;
   if(individualProofs&&!transfer&&group.transferred.size<8&&!group.transferred.has(id)){
    group.transferred.add(id);
    for(const other of group.entries){if(signal?.aborted)break;if(other!==entry)await score(other,leader,matching,false,true);}
   }
  }
  await yieldControl();
 };
 const scoreWitness=async(group,charts,leader,matching,required,rank)=>{
  if(charts.every(entry=>(entry.heuristicScores??0)>=HEURISTIC_SCORES_PER_CHART))return;
  const bonus=matching.edges.reduce((s,e)=>{const b=pairBonus(e);return {rewardBP:s.rewardBP+b.rewardBP,eventPointBP:s.eventPointBP+b.eventPointBP};},{rewardBP:0,eventPointBP:0});
  if(bonus[primary]<required[0]||bonus[secondary]<required[1])return;
  const power=matching.edges.reduce((s,e)=>s+e.weight,0);
  const promising=charts.map(entry=>{const env=envelopeFor(entry,rank);return {entry,potential:env?power*(env.baseCoefficient+matching.edges.reduce((s,e)=>s+env.gainFor(e),0)):Infinity};})
   .filter(r=>r.potential>=1&&(r.entry.heuristicScores??0)<HEURISTIC_SCORES_PER_CHART)
   .sort((a,b)=>(a.entry.candidate.seconds??Infinity)-(b.entry.candidate.seconds??Infinity)||b.potential-a.potential);
  for(const row of promising.slice(0,2))await score(row.entry,leader,matching);
 };
 // A formation proposed for one chart/goal can reach a different grade on
 // another power context. Transfer only the cards: score and rewards are
 // recomputed here. This is a bounded heuristic, never a coverage shortcut.
 const transferTeams=new Map();
 for(const target of [...new Set(['badges','eventPoints',goal])]){
  const seed=initialRows.filter(r=>seedEntry(r)&&legal(seedEntry(r),r.draft)&&r.orderCount===120)
   .sort((a,b)=>compareEventRewards(a,b,target))[0];
  if(!seed)continue;
  const leader=seed.draft.slots[2].memberCardId,edges=seed.draft.slots.map(s=>({member:s.memberCardId,support:s.supportCardId,key:s.memberCardId+'|'+s.supportCardId})).sort((a,b)=>a.key.localeCompare(b.key));
  transferTeams.set(leader+':'+edges.map(e=>e.key).join(';'),{leader,edges});
 }
 let transferred=0;
 const transfer=async charts=>{
  for(const entry of charts){
   for(const matching of transferTeams.values()){
    if(signal?.aborted)return;
    await score(entry,matching.leader,matching,false,true);
    onProgress({phase:'event-group-seeds',stage:'跨谱面复算合法候选',completed:++transferred,total:entries.length*transferTeams.size,bestCandidate:rows[0]});
   }
   if(!individualProofs)releaseEntry(entry);
  }
 };
 if(!individualProofs){
  await verifySeeds(seeds);
  await transfer(entries);
 }
 const refine=async(entry,row)=>{
  const scoreUpperFor=createEventTeamScoreUpper(boundFor(entry),formation,entry.resolved.draft);
  return refineEventYieldTeams({rules,chart:entry.chart,input:entry.resolved,results:[row],transformScore:entry.transform,goal,
    scoreCache:await cacheFor(entry),counters:stats,screenEvaluator:screenFor(entry),fullEvaluator:fullFor(entry),scoreUpperFor,cardBonus,signal,yieldControl,onProgress});
 };
 // A proof visits a single leader at a time. Store one row per member
 // and one scalar bonus per eligible leader/member, rather than copying
 // every support edge for every bonus and every music group.
 const {memberCardIds,supportCardIds}=selection.inventory;
 const slots=Array.from({length:5},()=>({memberCardId:null,supportCardId:null}));
 const memberSlot=(draft,member)=>{
  slots[0].memberCardId=member;
  return formation.calculateSlotUpperBound({...draft,slots},0);
 };
 const musicPower=slot=>slot.breakdown.musicType.total+slot.breakdown.musicTag.total;
 const weights=formation.eventPairWeights(draft),pairRows=new Map();
 for(const member of memberCardIds){
  if(signal?.aborted)return finish(false,'cancelled');
  const slot=memberSlot(entries[0].resolved.draft,member),music=musicPower(slot);
  const character=characterFor.get(member);
  const row=supportCardIds.map(support=>{
   const key=member+'|'+support;
   return {key,member,support,character,weight:0,base:weights.pair(member,slot,support)-music,
    memberIndex:cardIndex.get(member),supportIndex:cardIndex.get(support),
    bonus:pairBonus({member,support})};
  });
  pairRows.set(member,row);
  onProgress({phase:'pair_weights',stage:'准备配对能力',completed:pairRows.size,total:memberCardIds.length});
  await yieldControl();
 }
 const models=[];
 const leaders=selection.constraints.leaderId?[selection.constraints.leaderId]:memberCardIds;
 for(const leader of leaders){
  if(signal?.aborted)return finish(false,'cancelled');
  const rows=[],bonuses=[];
  for(const [member,row] of pairRows){
   if(member!==leader&&characterFor.get(member)===characterFor.get(leader))continue;
   rows.push(row);bonuses.push(weights.leaderBonus(member,leader));
  }
  models.push({leader,rows,bonuses,adjust:formation.leaderDependsOnFormation(leader)?formation.leaderAdjustment(draft,leader):null});
  onProgress({phase:'leader_weights',stage:'准备队长加成',completed:models.length,total:leaders.length});
  await yieldControl();
 }
 if(!models.length)return finish(false,'missing_pair_models');
 // Additive bonuses depend only on card restrictions and growth, not
 // the song or leader power. The fixed leader is in memberRequired.
 const bonusSums=new Map(),ceiling=eventBonusCeiling(selection.inventory,cardBonus);
 const minimumBonus=createMinimumBonus(totalAt,ceiling);
 for(const group of groups.values()){
  if(individualProofs){
   // Keep only the current group's note data in this worker.
   for(const entry of group.entries){
    if(signal?.aborted)return finish(false,'cancelled');
    if(!await loadEntry(entry))return finish(false,'chart_identity_mismatch');
   }
   // Preserve seed order within each group, including borrowed teams in
   // the first shard. No incumbent from another group enters its bounds.
   await verifySeeds(seeds.filter(seed=>seedEntry(seed).group===group));
   await transfer(group.entries);
   if(signal?.aborted)return finish(false,'cancelled');
   if(group.entries.some(entry=>!perChart.has(entry.candidate.id)))return finish(false,'missing_chart_seed');
  }
  const baseInput=group.resolved;
  for(const row of pairRows.values())for(const edge of row)edge.profile=group.profiles.profileIds.get(edge.key);
  const music=new Map(memberCardIds.map(member=>[member,musicPower(memberSlot(baseInput.draft,member))]));
  const incumbentLeaders=[...new Set(rows.filter(row=>group.entries.some(e=>e.candidate.id===row.song.id)).map(row=>row.draft.slots[2].memberCardId))];
  const leaderPriority=leader=>{const index=incumbentLeaders.indexOf(leader);return index<0?Infinity:index;};
  const orderedModels=[...models].sort((a,b)=>leaderPriority(a.leader)-leaderPriority(b.leader));
  const leaderTotal=orderedModels.length*(individualProofs?2:1);
  for(let leaderIndex=0;leaderIndex<leaderTotal;leaderIndex++){
   const modelRow=orderedModels[leaderIndex%orderedModels.length];
   const tiePass=leaderIndex>=orderedModels.length;
   if(leaderIndex===orderedModels.length){
    // Only after all rewards are settled, use a fully scored incumbent
    // as the floor for each chart. Earlier bounds used only grade cutoffs.
    group.merged.clear();
    for(const entry of group.entries){
     if(signal?.aborted)return finish(false,'cancelled');
     const [winner]=await refine(entry,perChart.get(entry.candidate.id));
     retain(winner);
     entry.scoreFloor=winner[scoreField];
     entry.envelopes.clear();
    }
   }
   const leader=modelRow.leader,c=baseInput.constraints;
   // Previous states and solvers are out of scope. No cached score or
   // envelope reads pair power from a past leader's matching.
   for(let i=0;i<modelRow.rows.length;i++){
    const row=modelRow.rows[i],extra=music.get(row[0].member)+modelRow.bonuses[i];
    for(const edge of row)edge.weight=edge.base+extra;
   }
   // Chart partitions share exactly the same card/edge domain. Cache only
   // chart-independent work, scoped to this immutable power model and leader.
   const supports=baseInput.inventory.supportCardIds;
   const memberDomains=new Map();
   const cardDomains=new Map(),matchingDomains=new Map();
   const initial={leader,maxRelevantRank:7,required:c.lockedPairs.map(p=>`${p.memberCardId}|${p.supportCardId}`),forbidden:[],
    memberRequired:[...new Set([leader,...c.requiredMemberIds,...c.lockedPairs.map(p=>p.memberCardId)])],
    supportRequired:[...new Set([...c.requiredSupportIds,...c.lockedPairs.map(p=>p.supportCardId)])],memberExcluded:[],supportExcluded:[],charts:group.entries};
   const states=[initial];
   while(states.length){
    if(signal?.aborted)return finish(false,'cancelled');
    stats.visited++;onProgress({phase:'event-group-proof',stage:individualProofs?'验证逐曲收益上界':'验证跨谱面收益上界',group:stats.groupsCompleted+1,groups:stats.groups,groupsCompleted:stats.groupsCompleted,leader:leaderIndex+1,leaderTotal,frontier:states.length,leaders:stats.leaders,visited:stats.visited,expanded:stats.expanded,completed:stats.visited,bestCandidate:rows[0]});await yieldControl();
    if(signal?.aborted)return finish(false,'cancelled');
    const state=states.pop();
    if(individualProofs&&state.charts.length>1){
     const buckets=new Map();
     for(const entry of state.charts){
      const row=perChart.get(entry.candidate.id),key=JSON.stringify([tiePass||goal==='grade'?row.reward.scoreRank:null,row.total.badges,row.total.eventPoints]);
      if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push(entry);
     }
     if(buckets.size>1){
      for(const charts of buckets.values())states.push({...state,charts});
      stats.chartPartitions+=buckets.size-1;stats.expanded++;continue;
     }
    }
    const domainKey=JSON.stringify([state.required,state.forbidden,state.memberRequired,state.supportRequired,state.memberExcluded,state.supportExcluded]);
    let domain=cardDomains.get(domainKey);
    if(domain)stats.cardDomainCacheHits++;
    else {
     const memberKey=JSON.stringify([state.memberRequired,state.memberExcluded]);
     let matrix=memberDomains.get(memberKey);
     if(!matrix){
      const requiredCharacters=new Map(state.memberRequired.map(id=>[characterFor.get(id),id]));
      matrix=modelRow.rows.filter(([{member,character}])=>{
       return !state.memberExcluded.includes(member)&&(!requiredCharacters.has(character)||requiredCharacters.get(character)===member)
        &&(state.memberRequired.length<5||state.memberRequired.includes(member));
      });
      // Leader counts are independent of the paired support. Bound
      // vacant slots only, using exact rates with all five members.
      if(modelRow.adjust){
       const adjustment=modelRow.adjust(state.memberRequired);
       matrix=matrix.map(row=>{
        const delta=adjustment(row[0].member);
        return delta?row.map(edge=>({...edge,weight:edge.weight+delta})):row;
       });
      }
      if(memberDomains.size>=32)memberDomains.delete(memberDomains.keys().next().value);
      memberDomains.set(memberKey,matrix);
     }
     const columns=[];
     for(const [i,id] of supports.entries())if(!state.supportExcluded.includes(id)
       &&(state.supportRequired.length<5||state.supportRequired.includes(id)))columns.push(i);
     // Until Lawler exclusions, one row and column cover all cards.
     // Defer materializing the full grid until the cheap bonus bound passes.
     let edges,cards,sums;
     if(state.forbidden.length||!columns.length||!matrix.length){
      const forbidden=new Set(state.forbidden);
      edges=[];
      for(const row of matrix)for(const i of columns)if(!forbidden.has(row[i].key))edges.push(row[i]);
      cards=edges;
     }else{
      cards=columns.map(i=>matrix[0][i]);
      for(let i=1;i<matrix.length;i++)cards.push(matrix[i][columns[0]]);
      sums={values:bonusSums,member:memberKey,support:JSON.stringify([state.supportRequired,state.supportExcluded])};
     }
     const attainable=Object.fromEntries([primary,secondary].map(kind=>[kind,attainableBonusSums(cards,state,kind,cardBonus,sums)]));
     domain={matrix,columns,edges,cards,attainable,constrained:new Map()};
     if(cardDomains.size>=16)cardDomains.delete(cardDomains.keys().next().value);
     cardDomains.set(domainKey,domain);
    }
    const {attainable}=domain;
    const maxBP=Object.fromEntries([primary,secondary].map(kind=>[kind,attainable[kind]?.at(-1)??ceiling[kind]]));
    const shortest=Math.min(...state.charts.map(e=>e.candidate.seconds??Infinity));
    // Independent bonus maxima and the shortest chart form a lexicographic
    // upper tuple, even if these quantities cannot be realized together.
    let cheapCanWin=false;
    for(let rank=2;rank<=state.maxRelevantRank;rank++){
     const total={badges:totalAt(rank,'rewardBP',maxBP.rewardBP),eventPoints:totalAt(rank,'eventPointBP',maxBP.eventPointBP)};
     const comparison=compare({reward:{scoreRank:rank},total,song:{seconds:shortest}},firstFor(state.charts));
     if(comparison<0||tiePass&&comparison===0){cheapCanWin=true;break;}
    }
    if(!cheapCanWin){stats.prunedPartitions++;continue;}
    const fullGrid=()=>domain.full??=solveGrid(domain,state);
    let unresolved=false,splitEdges;
    const proofOnly=tiePass||individualProofs&&state.charts.length===1
     &&state.charts[0].heuristicScores>=HEURISTIC_SCORES_PER_CHART;
    for(let rank=state.maxRelevantRank;rank>=2;rank--){
     const first=firstFor(state.charts);if(goal==='grade'&&rank<first.reward.scoreRank)continue;
     const domains=[];
     if(tiePass){
      // If the tiebreak and grade use different scores, a higher mean
      // may have a lower maximum. Check every rank tying both rewards.
      if(!verifyMaximum&&rank<first.reward.scoreRank||goal==='grade'&&rank!==first.reward.scoreRank)continue;
      const a=minimumBonus(rank,primary,first.total[metric],attainable[primary]);
      const b=minimumBonus(rank,secondary,first.total[other],attainable[secondary]);
      if(a!=null&&b!=null&&totalAt(rank,primary,a)===first.total[metric]&&totalAt(rank,secondary,b)===first.total[other])
       domains.push({required:[a,b],charts:state.charts});
     }else if(goal==='grade'&&rank>first.reward.scoreRank)domains.push({required:[0,0],charts:state.charts});
     else {
      const higher=minimumBonus(rank,primary,first.total[metric]+1,attainable[primary]);
      if(higher!=null)domains.push({required:[higher,0],charts:state.charts});
      const same=minimumBonus(rank,primary,first.total[metric],attainable[primary]),more=minimumBonus(rank,secondary,first.total[other]+1,attainable[secondary]);
      if(same!=null&&more!=null&&(!proofOnly||same!==higher))domains.push({required:[same,more],charts:state.charts});
      const tied=minimumBonus(rank,secondary,first.total[other],attainable[secondary]);
      const faster=individualProofs?[]:state.charts.filter(e=>(e.candidate.seconds??Infinity)<(first.song.seconds??Infinity));
      if(same!=null&&tied!=null&&faster.length)domains.push({required:[same,tied],charts:faster});
     }
     let retry=false;
     let gradeExcluded=false;
     for(const {required,charts} of domains){
      let excluded=false;
      splitEdges=null;
      // Either reward floor excludes every team using a disallowed
      // card. Apply both before solving, even for a one-currency probe.
      const bonusKey=required.join(':');
      let bonusDomain=domain.constrained.get(bonusKey);
      if(bonusDomain)stats.bonusDomainCacheHits++;
      else{
       const allowed=[];
       for(const [kind,floor] of [[primary,required[0]],[secondary,required[1]]]){
        if(floor<=(attainable[kind]?.[0]??0))continue;
        const filter=bonusCardRestriction(domain.cards,state,(name,id)=>cardBonus(name,id)[kind],floor);
        if(filter)allowed.push(filter);
       }
       bonusDomain=allowed.length?solveGrid(domain,state,allowed):fullGrid();
       if(domain.constrained.size>=8)domain.constrained.delete(domain.constrained.keys().next().value);
       domain.constrained.set(bonusKey,bonusDomain);
      }
      const {edges:available,power:constrainedPower}=bonusDomain;
      if(!constrainedPower)continue;
      const relaxation=mergedFor(group,charts,rank,bonusDomain,verifyMaximum?undefined:constrainedPower.edges);
      const directions=!required[0]&&!required[1]?[[1,1]]
       : !required[1]?[[1,0]]
       : !required[0]?[[0,1]]
       : attainable[primary]?.length===1?[[0,1]]
       : attainable[secondary]?.length===1?[[1,0]]
       : [[1,0],[0,1],[1,1]];
      for(const [a,b] of directions){
       const threshold=a*required[0]+b*required[1];if(!Number.isSafeInteger(threshold))continue;
       if(relaxation){
        const forced=constrainedPower.edges.filter(e=>state.required.includes(e.key));
        // The solver is shared. Its numeric cache includes bonus values
        // and must remain separate for each probe direction.
        const direction=a&&b?'both':a?primary:secondary;
        const bonusFor=bonusOf[direction];
        const matchingKey=bonusDomain.matchingKeys[direction];
        let matchingCache=matchingDomains.get(matchingKey);
        if(matchingCache)matchingDomains.delete(matchingKey);
        else {
         matchingCache={solve:bonusDomain.solve,buffer:buffers.pop()};
         if(matchingDomains.size>=4){
          const key=matchingDomains.keys().next().value;
          matchingCache.buffer=matchingDomains.get(key).data?.buffer;
          matchingDomains.delete(key);
         }
        }
        matchingCache.lastWitnessOnly=proofOnly;
        matchingDomains.set(matchingKey,matchingCache);
        const before=relaxation.stats.matchingCalls;
        const upper=relaxation(available,forced,leader,constrainedPower,0,bonusFor,threshold,state,1,matchingCache);
        stats.jointBoundMatchingCalls+=relaxation.stats.matchingCalls-before;
        if(!proofOnly){
         const witnesses=relaxation.witnesses.filter(w=>w.bonus>=threshold).sort((x,y)=>y.weight-x.weight);
         if(witnesses[0])await scoreWitness(group,charts,leader,witnesses[0],required,rank);
        }
        if(upper<1){
         excluded=true;gradeExcluded=proofOnly&&bonusDomain.unrestricted&&relaxation.unconstrainedUpper<1;
         break;
        }
        if(individualProofs)splitEdges=relaxation.witnesses.at(-1)?.edges;
        if(verifyMaximum&&charts.length===1&&splitEdges){
         // A team must reach both the grade and the incumbent's mean.
         // The first probe supplies positions, never a score.
         const next=mergedFor(group,charts,rank,bonusDomain,splitEdges);
         if(next){
          const before=next.stats.matchingCalls;
          const tightened=next(available,forced,leader,constrainedPower,0,bonusFor,threshold,state,1,matchingCache);
          stats.jointBoundMatchingCalls+=next.stats.matchingCalls-before;
          if(tightened<1){excluded=true;break;}
          splitEdges=next.witnesses.at(-1)?.edges;
         }
        }
        if(input.basis==='minimumScore'&&(state.memberRequired.length===5||state.supportRequired.length===5
          ||proofOnly&&(state.memberRequired.length===4||state.supportRequired.length===4))){
         let current=relaxation;
         const tried=new Set([constrainedPower.edges.map(e=>e.key).join(';')]);
         for(let attempt=0;attempt<5;attempt++){
          const witness=current.witnesses.at(-1);if(!witness)break;
          const key=witness.edges.map(e=>e.key).join(';');if(tried.has(key))break;tried.add(key);
          const next=mergedFor(group,charts,rank,bonusDomain,witness.edges);if(!next)break;
          if(individualProofs)splitEdges=witness.edges;
          if(next===current)break;
          const previous=current.envelope,target=next.envelope;
          const gainFor=e=>(previous.gainFor(e)+target.gainFor(e))*.5*(1+1e-12);
          current=createBonusConstrainedScoreEnvelopeBound({baseCoefficient:Math.max(previous.baseCoefficient,target.baseCoefficient),
           gainFor,gainIndex:previous.gainIndex,gainCount,integerScore:false,cutoff:1});
          const before=current.stats.matchingCalls;
          const tightened=current(available,forced,leader,constrainedPower,0,bonusFor,threshold,state,1,matchingCache);
          stats.jointBoundMatchingCalls+=current.stats.matchingCalls-before;
          if(tightened<1){
           excluded=true;gradeExcluded=proofOnly&&bonusDomain.unrestricted&&current.unconstrainedUpper<1;
           break;
          }
         }
         if(excluded)break;
        }
       }
       if(signal?.aborted)return finish(false,'cancelled');
      }
      if(gradeExcluded)break;
      if(!excluded){if(compare(firstFor(state.charts),first)<0){retry=true;break;}unresolved=true;break;}
     }
     if(unresolved){
      // Every higher grade was excluded for this entire chart/card
      // domain. Children only remove teams and incumbents can only
      // improve. Start a fresh ceiling for every leader and tie pass.
      if(individualProofs)state.maxRelevantRank=rank;
      break;
     }
     if(retry)rank++;
    }
    if(!unresolved){stats.prunedPartitions++;continue;}
    const bonusChoices=[];
    if(splitEdges){
     // Commit to members first so conditional leader power becomes
     // exact. Both sides of each split still cover the whole card pool.
     const kind=state.memberRequired.length<5?'member':'support';
     for(const edge of splitEdges){
      const id=edge[kind];
      if(!state[kind+'Required'].includes(id))bonusChoices.push({kind,id,bonus:cardBonus(kind,id)});
     }
    }else for(const kind of ['member','support'])if(state[kind+'Required'].length<5){
     for(const id of new Set(domain.cards.map(e=>e[kind])))if(!state[kind+'Required'].includes(id)){
      const bonus=cardBonus(kind,id);if(bonus[primary]||bonus[secondary])bonusChoices.push({kind,id,bonus});
     }
    }
    bonusChoices.sort((a,b)=>b.bonus[primary]-a.bonus[primary]||b.bonus[secondary]-a.bonus[secondary]||a.id.localeCompare(b.id));
    const bonusChoice=bonusChoices[0];
    const kind=bonusChoice?.kind??(state.memberRequired.length<5?'member':state.supportRequired.length<5?'support':null);
    // A merged envelope can combine incompatible advantages from different
    // charts. Split that relaxation before multiplying the card subsets.
    // Both halves retain every legal team and cover the parent chart domain.
    if(state.charts.length>1){
     const mid=Math.ceil(state.charts.length/2);states.push({...state,charts:state.charts.slice(mid)},{...state,charts:state.charts.slice(0,mid)});stats.chartPartitions++;
    }else if(kind){
     // Resolve cards of a maximum-power matching first: excluding one
     // tightens the grade bound, including it reduces the remaining domain.
     // This only orders the complete include/exclude partition; both sides
     // remain in the search, including low-power high-bonus cards.
     let id=bonusChoice?.id;
     if(!id){
      const {power,edges}=fullGrid();if(!power)continue;
      domain.strengths??={};let strengths=domain.strengths[kind];
      if(!strengths){
       strengths=new Map();for(const edge of edges)strengths.set(edge[kind],Math.max(strengths.get(edge[kind])??-Infinity,edge.weight));
       domain.strengths[kind]=strengths;
      }
      const choices=[...strengths.keys()].filter(id=>!state[kind+'Required'].includes(id)),matched=new Set(power.edges.map(e=>e[kind]));
      const order=(a,b)=>Number(matched.has(b))-Number(matched.has(a))||strengths.get(b)-strengths.get(a)||a.localeCompare(b);
      id=choices.reduce((best,id)=>best===null||order(id,best)<0?id:best,null);if(!id)return finish(false,'incomplete_card_partition');
     }
     states.push({...state,[kind+'Excluded']:[...state[kind+'Excluded'],id]},{...state,[kind+'Required']:[...state[kind+'Required'],id]});stats.cardPartitions++;
    }else if(individualProofs&&!state.required.length&&!state.forbidden.length){
     // On the final 5 x 5 grid every legal pairing is one permutation.
     // Bonus totals no longer depend on the permutation. Check their grade
     // floor once, then reject only with the actual pairing's score bound.
     const {power,edges}=fullGrid();if(!power)continue;
     const entry=state.charts[0],winner=firstFor([entry]),bound=boundFor(entry,group.profiles.isMixed(state.memberRequired));
     const bonus=power.edges.reduce((sum,e)=>{
      sum.rewardBP+=e.bonus.rewardBP;sum.eventPointBP+=e.bonus.eventPointBP;return sum;
     },{rewardBP:0,eventPointBP:0});
     let floor=Infinity;
     for(let rank=2;rank<=state.maxRelevantRank;rank++){
      const total={badges:totalAt(rank,'rewardBP',bonus.rewardBP),eventPoints:totalAt(rank,'eventPointBP',bonus.eventPointBP)};
      const comparison=compare({reward:{scoreRank:rank},total,song:entry.candidate},winner);
      if(comparison<0||tiePass&&comparison===0)
       floor=Math.min(floor,Math.max(entry.grades.get(rank),comparison===0?winner[scoreField]:0));
     }
     const selected=new Array(5);
     for(const order of supportOrders){
      let weight=0;
      for(let i=0;i<5;i++){const edge=edges[i*5+order[i]];selected[i]=edge;weight+=edge.weight;}
      if(bound.teamScoreUpper(weight,selected)<floor){stats.candidateBoundPruned++;continue;}
      if(signal?.aborted)return finish(false,'cancelled');
      await score(entry,leader,{edges:selected.slice().sort((a,b)=>a.key.localeCompare(b.key))},true);
     }
     stats.pairPartitions++;
    }else {
     const {power}=fullGrid();if(!power)continue;
     const entry=state.charts[0],team=draftFromPairing(entry.resolved,leader,power.edges,true),fixed={...state,required:power.edges.map(e=>e.key)};
     const bound=boundFor(entry,group.profiles.isMixed(state.memberRequired)),before=bound.stats.fullScoreCalculations;
     const upper=tiePass?eventTeamScoreUpper(bound,team,power.weight):bound(fixed,{...modelRow,edges:power.edges},power,()=>team);stats.boundScoreCalculations+=bound.stats.fullScoreCalculations-before;
     const maxRank=model.scoreRank(Number(entry.candidate.trackId.split('-').at(-1)),upper===Infinity?Number.MAX_VALUE:upper);
     const bonus=power.edges.reduce((s,e)=>{const b=pairBonus(e);return {rewardBP:s.rewardBP+b.rewardBP,eventPointBP:s.eventPointBP+b.eventPointBP};},{rewardBP:0,eventPointBP:0});
     let canWin=false;
     for(let rank=2;rank<=maxRank;rank++){
      const total={badges:totalAt(rank,'rewardBP',bonus.rewardBP),eventPoints:totalAt(rank,'eventPointBP',bonus.eventPointBP)};
      const winner=firstFor([entry]);
      const comparison=compare({reward:{scoreRank:rank},total,song:entry.candidate},winner);
      if(comparison<0||tiePass&&comparison===0&&upper>=winner[scoreField]){canWin=true;break;}
     }
     if(canWin)await score(entry,leader,power,true);else stats.candidateBoundPruned++;
     states.push(...partitionPairing(state,power));stats.pairPartitions++;
    }
    stats.expanded++;
    onProgress({phase:'event-group-proof',stage:individualProofs?'验证逐曲最优收益':'验证跨谱面收益第一名',group:stats.groupsCompleted+1,groups:stats.groups,groupsCompleted:stats.groupsCompleted,leader:leaderIndex+1,leaderTotal,frontier:states.length,leaders:stats.leaders,visited:stats.visited,expanded:stats.expanded,completed:stats.visited,bestCandidate:rows[0]});await yieldControl();
   }
   for(const cache of matchingDomains.values())buffers.push(cache.data?.buffer);
   stats.leaders++;await yieldControl();
  }
  covered.push(...group.entries.map(e=>e.candidate.id));stats.groupsCompleted++;group.merged.clear();
  for(const entry of group.entries){
   entry.timeline=null;
   entry.scored=null;
   if(individualProofs)entry.chart=null;
   releaseEntry(entry);
  }
 }
 // Per-chart incumbents have already been refined and retained. Only the
 // global search needs to revisit its winners once all groups are complete.
 if(!individualProofs){
  const refined=[];
  for(const row of rows){
   if(signal?.aborted)return finish(false,'cancelled');
   const entry=byId.get(row.song.id);
   refined.push((await refine(entry,row))[0]);
   releaseEntry(entry);
  }
  rows=refined;
 }
 rows.sort((a,b)=>compareEventPlans(a,b,goal));
 return finish(!signal?.aborted,signal?.aborted?'cancelled':undefined);
}
