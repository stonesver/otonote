import {withAPTimingBasis} from './ap-grade.mjs';
import {createEventTeamScoreUpper,refineEventYieldTeams} from './event-yield-refinement.mjs';
import {bindEventScoreCache,bindEventCandidateCache} from './event-search-cache.mjs';
import {optimizePractical,PRACTICAL_SEARCH_WARNINGS} from './practical-optimizer.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {searchEventFormations,restrictCardGrid,createLeaderRestriction} from './event-formation-search.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {maximumPairing,partitionPairing,createGridPairingFactory} from './scoring-rules/maximum-pairing.mjs';
import {blockedSkillIssues,compilePairingModels,draftFromPairing} from './inventory-optimizer.mjs';
import {createCandidateEvaluator} from './formation-candidate-evaluator.mjs';
import {skillMechanismIssue} from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import {createFormalSongCalculator} from './scoring-rules/formal-song-score.mjs';
import {createFormalSkillResolver} from './scoring-rules/formal-skills.mjs';
import {createMixedBandCheck,createOrdinaryScoreBound} from '../../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import {createBonusConstrainedScoreEnvelopeBound} from '../../../packages/scoring/scoring-rules/bonus-constrained-score-bound.mjs';
import {prepareEventSearchInput} from './event-search-input.mjs';

import {eventGradeEstimate} from './event-song-ranking.mjs';
import {createEventPipeline} from './scoring-rules/event-rules.mjs';
import {compareEventPlans,compareEventRewards} from './event-yield-goals.mjs';
export {compareEventPlans} from './event-yield-goals.mjs';
import {createChallengeContinuationPlanner} from './event-yield-continuation.mjs';
export {challengeContinuation,createChallengeContinuationPlanner} from './event-yield-continuation.mjs';

// This cache belongs to one calculation job. Music identity/difficulty affects
// scoring, but candidate preparation reads effective type, favorite tags and song bands.
// Keep all other inputs in the key so growth, inventory or event changes miss.
export function eventCandidateKey(rules,draft,inventory,scope,eventAdapters,includeMusic=true,constraints={}){
 const music=createEventPipeline(rules,draft.modifiers.event,eventAdapters).apply('song_context',
   rules.tables.LiveMusic.find(m=>`music-${m._id}`===draft.selectedSongId),{draft});
 if(!music)throw Error('缺少歌曲资料');
 return JSON.stringify({source:rules.sourceReleaseId,version:rules.ruleSetVersion,native:rules.nativeSha256,
   scope,inventory,constraints,slots:draft.slots,modifiers:draft.modifiers,...(includeMusic?{type:music._musicType,tags:music._bestMusicTagIDs,bands:music._bandIDs}:{})});
}

// Within a search use the same fixed growth as the bonus bounds. Standalone
// evaluations can pass different drafts and use the complete team validator.
function teamBonuses(model,team,cardBonus){
 if(!cardBonus){
  const {rewardBP,eventPointBP}=model.teamBonus(team.slots.map(s=>({
    memberId:Number(s.memberCardId.split('-').at(-1)),supportId:Number(s.supportCardId.split('-').at(-1)),
    memberRank:team.modifiers.growth?.[s.memberCardId]?.rank??1,supportRank:team.modifiers.growth?.[s.supportCardId]?.rank??1})));
  return {rewardBP,eventPointBP};
 }
 let rewardBP=0,eventPointBP=0;
 for(const {memberCardId,supportCardId} of team.slots){
   const member=cardBonus('member',memberCardId),support=cardBonus('support',supportCardId);
   rewardBP+=member.rewardBP+support.rewardBP;
   eventPointBP+=member.eventPointBP+support.eventPointBP;
 }
 return {rewardBP,eventPointBP};
}

export function createEventYieldRewardTransform({model,cardBonus,candidate,basis='minimumScore',mode,liveBoost,challengeCost,budget,startingCP,includeChallenge,metric,continuationFor}){
 const plans=new Map();
 return (score,team)=>{
   const bonuses=teamBonuses(model,team,cardBonus);
   const grades=eventGradeEstimate(model,Number(candidate.trackId.split('-').at(-1)),score,basis);
   const reward=model.rewards({mode,...bonuses,scoreRank:grades.scoreRank,liveBoost:mode==='challenge'?0:liveBoost,challengeCost});
   let continuation=null,plays=mode!=='challenge'?Math.floor(budget/liveBoost):1;
   if(mode==='ordinary'&&includeChallenge){
     const cp=startingCP+plays*reward.challengePoints;
     if(!plans.has(cp))plans.set(cp,continuationFor(cp,metric));
     continuation=plans.get(cp);
   }
   const total={badges:plays*reward.badges+(continuation?.badges??0),eventPoints:plays*reward.eventPoints+(continuation?.eventPoints??0)};
   return {...score,...grades,reward,bonuses,normalPlays:plays,
     spentFire:mode!=='challenge'?plays*liveBoost:0,remainingFire:mode!=='challenge'?budget-plays*liveBoost:0,
     earnedCP:mode==='ordinary'?plays*reward.challengePoints:0,startingCP,continuation,total,value:total[metric],song:candidate};
 };
}

// The unconstrained ceiling uses the complete member x support pool. Each
// currency is additive, so its exact maximum is the five best characters
// (one variant each) plus the five best distinct supports, in any pairing.
export function eventBonusCeiling(inventory,cardBonus){
 const members=inventory.memberCardIds.map(id=>cardBonus('member',id));
 const supports=inventory.supportCardIds.map(id=>cardBonus('support',id));
 const topFive=values=>values.sort((a,b)=>b-a).slice(0,5).reduce((sum,n)=>sum+n,0);
 const maximum=kind=>{
  const best=new Map();
  for(const card of members){
   const character=card.characterIds[0];
   best.set(character,Math.max(best.get(character)??0,card[kind]));
  }
  return topFive([...best.values()])+topFive(supports.map(card=>card[kind]));
 };
 return {rewardBP:maximum('rewardBP'),eventPointBP:maximum('eventPointBP')};
}

export async function optimizeEventYield({rules,eventId,draft,chart,candidate,scope='owned',inventory,constraints={},mode='ordinary',
 liveBoost=1,challengeCost=200,budget=100,startingCP=0,goal='badges',basis='minimumScore',challengeRows=[],includeChallenge=true,
 onProgress,yieldControl=async()=>{},signal,candidateCache,scoreCache,challengePlanCache,modelCache={},
 searchMethod='certified',maxEvaluations=24,refineScoreTies=false,refineStability=true,witnessOnly=false,rewardCards=[],rewardGrowth='level',rewardGrowthOverride=false}){
 draft=withAPTimingBasis(draft,'expectedScore');
 if(!['practical','certified'].includes(searchMethod))throw Error('Invalid event search method');
 if(!Number.isInteger(maxEvaluations)||maxEvaluations<0)throw Error('Invalid event search budget');
 if(typeof refineScoreTies!=='boolean')throw Error('Invalid score tie refinement option');
 if(typeof witnessOnly!=='boolean'||witnessOnly&&(searchMethod!=='certified'||refineScoreTies||draft.modifiers?.performanceScenario))throw Error('Invalid reward witness option');
 if(!['ordinary','challenge','trial'].includes(mode))throw Error('收益配队仅支持普通、试炼与挑战；激奏需要团队结算档位');
 if(!['owned','selected','reference'].includes(scope)||!['badges','eventPoints','grade'].includes(goal))throw Error('Invalid event search options');
 if(!Number.isInteger(budget)||budget<1||budget>10000||!Number.isInteger(startingCP)||startingCP<0||startingCP>1000000)throw Error('Invalid farming budget');
 // A new worker can have chart scores in storage before it has prepared
 // any pairings. The score binding below checks its own rules and chart.
 await bindEventCandidateCache(candidateCache,rules);
 ({draft,scope,inventory}=prepareEventSearchInput({rules,draft,scope,inventory,rewardCards,rewardGrowth,rewardGrowthOverride}));
 if(mode!=='challenge'&&(!Number.isInteger(liveBoost)||liveBoost<1||liveBoost>10||budget<liveBoost))throw Error('收益配队需消耗至少 1 火，预算不少于单次耗火');
 const model=createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId});
 if(model.event._eventType===2){includeChallenge=false;startingCP=0;}
 model.challengeCosts=(rules.tables.ChallengeMusicBoostBonus??[]).map(r=>r._consumedChallengePointCount);
 let next=structuredClone(draft);next.selectedSongId=candidate.trackId;next.selectedDifficulty=candidate.difficulty;next.modifiers??={};delete next.modifiers.event;
 if(mode!=='ordinary')next.modifiers.event={id:eventId,sourceReleaseId:rules.sourceReleaseId};
 if(scope==='owned'){
   if(!inventory)throw Error('请先导入已保存卡库与实际养成');
   // Owned searches use the current collection. A saved result's growth is a
   // snapshot, not an explicit override of actual card levels or ranks.
   next.modifiers.growth=structuredClone(inventory.growth??{});
 }
 // Resolve the filtered domain before scoring bonuses, including maximum reference growth.
 const resolved=resolveSearchInput(rules,next,{scope,inventory,constraints});
 next=resolved.draft;
 const metric=goal==='eventPoints'?'eventPoints':'badges',bonusCache=new Map();
 const cardBonus=(kind,id)=>{
   if(!bonusCache.has(id))bonusCache.set(id,model.cardBonus(kind,Number(id.split('-').at(-1)),next.modifiers.growth?.[id]?.rank??1));
   return bonusCache.get(id);
 };
 const feature=(kind,pair)=>['member','support'].reduce((n,k)=>{const b=cardBonus(k,pair[`${k}CardId`]);return n+(kind==='both'?b.rewardBP+b.eventPointBP:kind==='items'?b.rewardBP:b.eventPointBP);},0)/10000;
 const extraProfiles=['items','points','both'].map(kind=>({id:'bonus-'+kind,label:'奖励加成 '+kind,powerWeight:.01,featureWeight:1,feature:(_,pair)=>feature(kind,pair)}));
 extraProfiles.push(...['items','points'].map(kind=>({id:'mixed-'+kind,label:'能力与奖励 '+kind,feature:(_,pair)=>feature(kind,pair)})));
 const planners=new Map(),continuations=new Map();
 const continuationKey=challengePlanCache?JSON.stringify({costs:model.challengeCosts,rows:challengeRows,
   rewards:[rules.tables.Event,rules.tables.ChallengeLiveEventPoint,rules.tables.ChallengeLiveEventReward,rules.tables.ChallengeMusicBoostBonus]}):null;
 const continuationFor=(cp,objective)=>{
   const resultKey=objective+':'+cp;
   if(continuations.has(resultKey))return continuations.get(resultKey);
   if(!planners.has(objective)){
     const key=`${rules.sourceReleaseId}:${eventId}:${objective}`,cached=challengePlanCache?.get(key);
     const planner=cached?.input===continuationKey?cached.planner:createChallengeContinuationPlanner(model,challengeRows,objective);
     planners.set(objective,planner);challengePlanCache?.set(key,{input:continuationKey,planner});
   }
   const result=planners.get(objective)(cp);continuations.set(resultKey,result);return result;
 };
 const transformScore=createEventYieldRewardTransform({model,cardBonus,candidate,basis,mode,liveBoost,challengeCost,budget,startingCP,includeChallenge,metric,continuationFor});
 const eventAdapters=mode!=='ordinary'?[model.challengeAdapter(rules)]:[];
 // Also deduplicate witnesses and fallback scoring when the caller does not
 // need to retain a cache after this calculation.
 scoreCache??=new Map();
 await bindEventScoreCache(scoreCache,{rules,chart,draft:next});
 const rewardBounds=new Map();
 const upperCandidate=({scoreUpper,tieScoreUpper,rewardBP,eventPointBP})=>{
   const rank=model.scoreRank(Number(candidate.trackId.split('-').at(-1)),scoreUpper===Infinity?Number.MAX_VALUE:scoreUpper);
   const key=`${rank}:${rewardBP}:${eventPointBP}`;
   if(rewardBounds.has(key))return {...rewardBounds.get(key),expectedScore:tieScoreUpper};
   const total={badges:0,eventPoints:0};
   const plays=mode!=='challenge'?Math.floor(budget/liveBoost):1;
   // Separate currency maxima also cover non-monotone reward tables and the
   // secondary tie-break of a primary-optimal continuation at a smaller budget.
   for(let scoreRank=2;scoreRank<=rank;scoreRank++){
     const reward=model.rewards({mode,scoreRank,rewardBP,eventPointBP,liveBoost:mode==='challenge'?0:liveBoost,challengeCost});
     const cp=startingCP+plays*reward.challengePoints;
     for(const currency of ['badges','eventPoints'])total[currency]=Math.max(total[currency],plays*reward[currency]
       +(mode==='ordinary'&&includeChallenge?continuationFor(cp,currency)[currency]:0));
   }
   const bound={value:total[metric],total,reward:{scoreRank:rank},song:candidate};
   // A job can visit many partition-specific sums. Bound memory independently
   // of the search frontier; eviction changes work only, never the objective.
   if(rewardBounds.size>=8192)rewardBounds.delete(rewardBounds.keys().next().value);
   rewardBounds.set(key,bound);return {...bound,expectedScore:tieScoreUpper};
 };
 const pairBonus=edge=>{
     const a=cardBonus('member',edge.member),b=cardBonus('support',edge.support);
     return {rewardBP:a.rewardBP+b.rewardBP,eventPointBP:a.eventPointBP+b.eventPointBP};
 };
 // Reward proofs exclude score ties. The explicit diagnostic option also
 // proves expected score; normal farming refines stability after the proof.
 const compare=(a,b)=>compareEventRewards(a,b,goal)||(refineScoreTies?b.expectedScore-a.expectedScore:0);
 let scoreUpperFor;
 const finish=async report=>{
   if(refineStability&&!refineScoreTies&&!signal?.aborted&&report.scoringCoverage?.complete!==false){
     report.results=await refineEventYieldTeams({rules,chart,input:resolved,eventAdapters,results:report.results,transformScore,goal,
       scoreCache,counters:report.practical,scoreUpperFor,cardBonus,signal,yieldControl,onProgress});
   }
   return report;
 };
 let result,exact,bonusCeiling,witnessReport;
 // A ceiling witness bypasses normal pair screening. On a known gap let
 // practical search report the exclusions before any stability swaps.
 if(searchMethod==='certified'&&!refineScoreTies&&!next.modifiers.performanceScenario&&blockedSkillIssues(rules,resolved,[]).next().done){
   const input=resolved;
   const witnessKey=candidateCache?eventCandidateKey(rules,next,inventory,scope,eventAdapters,true,constraints)+':ceiling-witness-event='+eventId:null;
   let prepared=witnessKey?candidateCache.get(witnessKey):null;
   witnessReport={attempted:true,candidateCacheHit:Boolean(prepared),fullScoreCalculations:0,scoreCacheHits:0,success:false};
   // Recompute from this run's rules even when the proposed slots are cached.
   const ceiling=eventBonusCeiling(input.inventory,cardBonus);
   if(!prepared){
     let models;
     try { models=await compilePairingModels(rules,input,{eventYield:true,groupedRows:true,eventAdapters,signal,yieldControl,modelCache,pairCache:candidateCache,
       pairCacheKey:candidateCache?'power:'+eventCandidateKey(rules,next,inventory,scope,eventAdapters,false,constraints):null}); }
     catch (error) { witnessReport.unsupported=skillMechanismIssue(error); models=[]; }
     // A failed witness proves nothing. The practical fallback reports the
     // precise unsupported leaders and retains fully supported teams.
     const grid=input.constraints.lockedPairs.length?null:createGridPairingFactory({compact:false});
     let best;
     // Bonus is integer. Ten times the largest absolute edge power exceeds
     // every possible five-edge power difference; the matching therefore
     // keeps sum-bonus exact and uses actual power only among its ties.
     let maxPower=0;
     const weights=new Map();
     for(const model of models??[])for(const row of model.rows)if(!weights.has(row)){
       weights.set(row,null);
       for(const edge of row)maxPower=Math.max(maxPower,Math.abs(edge.weight));
     }
     const scale=10*maxPower+1;
     for(const row of weights.keys())weights.set(row,row.map(edge=>{
       const b=pairBonus(edge);
       return (b.rewardBP+b.eventPointBP)*scale+edge.weight;
     }));
     // Only the five selected edges survive a synchronous solve. Reuse
     // one flat grid while visiting leaders in their original order.
     const edges=[],buffer=new Float64Array(input.inventory.memberCardIds.length*input.inventory.supportCardIds.length);
     for(const model of models??[]){
       let largest=0,count=0;
       for(const row of model.rows){
         const amounts=weights.get(row);
         for(let i=0;i<row.length;i++){
           edges[count]=row[i];
           buffer[count++]=amounts[i];
           largest=Math.max(largest,Math.abs(amounts[i]));
         }
       }
       edges.length=count;
       const values=buffer.subarray(0,count);
       // maximumPairing's own mandatory-vertex reward must also stay exact.
       if(!Number.isSafeInteger((10*largest+1)*11))continue;
       const matching=grid?grid(edges,[...new Set([model.leader,...input.constraints.requiredMemberIds])],input.constraints.requiredSupportIds)(values,largest)
         :maximumPairing({edges,required:input.constraints.lockedPairs.map(p=>`${p.memberCardId}|${p.supportCardId}`),
         requiredMembers:[model.leader,...input.constraints.requiredMemberIds],requiredSupports:input.constraints.requiredSupportIds,weight:values});
       if(matching&&(!best||matching.weight>best.matching.weight))best={model,matching};
       onProgress?.({phase:'event-witness',stage:'尝试全局收益上界见证',completed:(models??[]).indexOf(model)+1,total:models.length});
       await yieldControl();if(signal?.aborted)break;
     }
     prepared={slots:best?draftFromPairing(input,best.model.leader,best.matching.edges,true).slots:null};
     if(witnessKey&&!signal?.aborted)candidateCache.set(witnessKey,prepared);
   }
   bonusCeiling=ceiling;
   if(prepared?.slots&&bonusCeiling&&!signal?.aborted){
     const team={...structuredClone(input.draft),slots:structuredClone(prepared.slots)},id=team.slots.map(s=>`${s.memberCardId}|${s.supportCardId}`).join(';');
     const key='full:'+id;let raw=scoreCache?.get(key);
     try{
       if(raw)witnessReport.scoreCacheHits++;
       else {witnessReport.fullScoreCalculations++;raw=createCandidateEvaluator({rules,chart,objective:'expected_song_score',eventAdapters,sparseFactors:true}).score(team);scoreCache?.set(key,raw);}
       const row={...transformScore(raw,team),draft:team,id,origins:['global-ceiling-witness'],delta:null,comparison:null};
       const ceiling=upperCandidate({scoreUpper:Number.MAX_VALUE,tieScoreUpper:Number.MAX_VALUE,...bonusCeiling});
       witnessReport.success=compare(ceiling,row)>=0;
       if(witnessOnly||witnessReport.success){
         result={results:[row],evaluated:1,baseline:null,baselineResult:null,warnings:input.assumptions,
           sourceReleaseId:rules.sourceReleaseId,ruleSetVersion:rules.ruleSetVersion,searchScope:scope,
           scoringCoverage:{complete:true,proof:'objective_ceiling_witness',unsupportedPairs:[],unsupportedCandidates:[]},
           practical:{plan:{finalOrders:120,finalists:1},directions:[{id:'global-ceiling-witness',label:'全局收益上界见证',status:'generated'}],stages:[],
             neighbourChecks:0,neighbourGenerated:0,screened:0,finalists:1,scoreCacheHits:witnessReport.scoreCacheHits,
             scoreCalculations:witnessReport.fullScoreCalculations,fullScoreCalculations:witnessReport.fullScoreCalculations,screenScoreCalculations:0,
             candidateCacheHit:witnessReport.candidateCacheHit,unsupportedPairs:[],unsupportedCandidates:[],ceilingWitness:witnessReport}};
         onProgress?.({phase:'practical-result',bestCandidate:row});
       }
     }catch(error){witnessReport.unsupported=skillMechanismIssue(error);}
   }
 }
 const globalCeiling=bonusCeiling?upperCandidate({scoreUpper:Number.MAX_VALUE,tieScoreUpper:Number.MAX_VALUE,...bonusCeiling}):null;
 const globalUpperCandidate=globalCeiling?{value:globalCeiling.value,total:globalCeiling.total,scoreRank:globalCeiling.reward.scoreRank}:null;
 if(witnessOnly&&!witnessReport?.success)return {...(result??{results:[],evaluated:0,warnings:[],practical:{scoreCalculations:witnessReport?.fullScoreCalculations??0,
   fullScoreCalculations:witnessReport?.fullScoreCalculations??0,screenScoreCalculations:0,scoreCacheHits:witnessReport?.scoreCacheHits??0}}),
   status:signal?.aborted?'cancelled':'witness_only',optimality:'incomplete',searchMethod:'certified',objective:'event_yield',mode,goal,basis,
   certifiedSearch:{searchStatus:signal?.aborted?'cancelled':'witness_only',bestProven:false,topNComplete:false,fullScoreCalculations:0,
     boundScoreCalculations:0,expanded:0,globalUpperCandidate,objective:'reward_tuple',scoreTieOptimality:'not_proven'}};
 result??=await optimizePractical({rules,draft:next,chart,scope,inventory,constraints,objective:'expected_song_score',performanceScenario:next.modifiers.performanceScenario,
   eventAdapters,extraProfiles,eventYield:true,transformScore,candidateCache,scoreCache,modelCache,pairCache:candidateCache,
   pairCacheKey:candidateCache?'power:'+eventCandidateKey(rules,next,inventory,scope,eventAdapters,false,constraints):null,
   candidateCacheKey:candidateCache?eventCandidateKey(rules,next,inventory,scope,eventAdapters,true,constraints)+':reward-event='+eventId:null,
   compareCandidates:(a,b)=>compareEventPlans(a,b,goal),finalistLimit:12,retainedOrigins:['bonus-items','bonus-points','bonus-both','mixed-items','mixed-points'],onProgress,yieldControl,signal});
 if(witnessReport&&!witnessReport.success){
   result.practical.ceilingWitness=witnessReport;
   result.practical.fullScoreCalculations+=witnessReport.fullScoreCalculations;
   result.practical.scoreCalculations+=witnessReport.fullScoreCalculations;
   result.practical.scoreCacheHits+=witnessReport.scoreCacheHits;
 }
 if(searchMethod==='practical'||signal?.aborted||result.scoringCoverage?.complete===false)return finish({...result,objective:'event_yield',mode,goal,basis});
 if(bonusCeiling&&result.results.length){
     const ceiling=upperCandidate({scoreUpper:Number.MAX_VALUE,tieScoreUpper:Number.MAX_VALUE,
       ...bonusCeiling});
     if(compare(ceiling,result.results[0])>=0)exact={results:result.results,evaluated:0,expanded:0,
       candidateBoundPruned:0,fullScoreCalculations:0,scoreCacheHits:0,boundScoreCalculations:0,
       optimality:'proven_within_model',searchStatus:'completed',upperBound:ceiling.value,optimalityGap:0,
       upperCandidate:{value:ceiling.value,total:ceiling.total,scoreRank:ceiling.reward.scoreRank},
       bestProven:true,proofTarget:'best',certifiedCount:1,topNComplete:false,frontier:0,proof:'global_grade_and_bonus_ceiling'};
 }
 let rootBoundCalculations=0;
 if(!exact&&maxEvaluations===0&&bonusCeiling&&!refineScoreTies&&!next.modifiers.performanceScenario&&result.results.length){
   const {report:proof,bound}=await certifyRewardRoots({rules,input:resolved,chart,eventAdapters,basis,model,mode,goal,metric,budget,liveBoost,challengeCost,startingCP,
     includeChallenge,continuationFor,pairBonus,cardBonus,bonusCeiling,result,transformScore,compare,scoreCache,modelCache,candidateCache,
     pairCacheKey:candidateCache?'power:'+eventCandidateKey(rules,next,inventory,scope,eventAdapters,false,constraints):null,upperCandidate,partitionSearch:maxEvaluations===0,yieldControl,onProgress,signal});
   if(bound&&refineStability){
     const formation=createFormationCalculator(rules,{eventAdapters});
     scoreUpperFor=createEventTeamScoreUpper(bound,formation,resolved.draft);
   }
   rootBoundCalculations=proof.boundScoreCalculations;
   result.practical.rewardRootCertificate=proof;
   if(proof.proven){const first=result.results[0];exact={results:result.results,evaluated:0,expanded:proof.expanded,candidateBoundPruned:proof.candidateBoundPruned,
     fullScoreCalculations:0,scoreCacheHits:0,boundScoreCalculations:0,optimality:'proven_within_model',searchStatus:'completed',
     upperBound:first.value,optimalityGap:0,upperCandidate:{value:first.value,total:first.total,scoreRank:first.reward.scoreRank},
     bestProven:true,proofTarget:'best',certifiedCount:1,topNComplete:false,frontier:0,proof:'grade_and_bonus_constrained_score_ceiling'};}
 }
 exact??=await searchEventFormations({rules,draft:next,chart,scope,inventory,constraints,eventAdapters,boundMetric:basis,
   seeds:result.results,bonusFor:{metric:metric==='badges'?'rewardBP':'eventPointBP',pair:pairBonus,card:cardBonus},
   upperCandidate,transformScore,compareCandidates:compare,rankCandidates:(a,b)=>refineScoreTies?compare(a,b):compareEventPlans(a,b,goal),bonusCeiling,
   maxEvaluations,proofCount:1,includeTieScoreBound:refineScoreTies,signal,yieldControl,onProgress,scoreCache,scoreCounters:result.practical,baselineResult:result.baselineResult,
   modelCache,pairCache:candidateCache,pairCacheKey:candidateCache?'power:'+eventCandidateKey(rules,next,inventory,scope,eventAdapters,false,constraints):null});
 exact.boundScoreCalculations=(exact.boundScoreCalculations??0)+rootBoundCalculations;
 const {results:exactResults,...certificate}=exact;
 exactResults.sort((a,b)=>refineScoreTies?compare(a,b):compareEventPlans(a,b,goal));
 return finish({...result,results:exactResults,evaluated:result.evaluated+exact.evaluated,optimality:exact.optimality,
   warnings:exact.searchStatus==='player_scenario_bound_unavailable'?result.warnings:
     [...result.warnings.filter(w=>!PRACTICAL_SEARCH_WARNINGS.includes(w)),
       refineScoreTies?'精确阶段同时优化收益和同收益期望分；收益差距为 0 也可能尚未证明期望分排序最优。':
         '收益搜索完成后继续检查两轮换卡、配对与队长调整；稳定刷取在同收益下优先最低分、平均分与综合力，分数排序未证明全局最优。',
       ...(includeChallenge&&mode==='ordinary'?['后续挑战以提供的候选方案为范围。']:[])],
   searchMethod:exact.searchStatus==='player_scenario_bound_unavailable'?'practical':'certified',
   certifiedSearch:{...certificate,globalUpperCandidate,scope:includeChallenge&&mode==='ordinary'?'team_for_chart_given_challenge_rows':'team_for_chart',
     objective:refineScoreTies?'reward_tuple_and_expected_score':'reward_tuple',
     alternativesOptimality:'not_proven',
     scoreTieOptimality:refineScoreTies?exact.optimality:'not_proven'},
   status:exact.searchStatus==='player_scenario_bound_unavailable'?result.status:exact.searchStatus,
   objective:'event_yield',mode,goal,basis});
}

/** Exclude every strictly better reward tuple at every grade in every leader
 * root. Minimum bonus requirements are necessary conditions, not a narrowed
 * library. Failure to certify always leaves the exhaustive search available. */
async function certifyRewardRoots({rules,input,chart,eventAdapters,basis,model,mode,goal,metric,budget,liveBoost,challengeCost,startingCP,
 includeChallenge,continuationFor,pairBonus,cardBonus,bonusCeiling,result,transformScore,compare,scoreCache,modelCache,candidateCache,pairCacheKey,upperCandidate,partitionSearch,yieldControl,onProgress,signal}){
 const report={proven:false,leaders:0,expanded:0,cardPartitions:0,prunedPartitions:0,candidateBoundPruned:0,matchingCalls:0,boundScoreCalculations:0,witnessFullScoreCalculations:0,partitionFullScoreCalculations:0,witnessScoreCacheHits:0};
 const {draft}=input;
 const models=await compilePairingModels(rules,input,{eventYield:true,eventAdapters,modelCache,pairCache:candidateCache,pairCacheKey,signal,yieldControl});
 if(!models||signal?.aborted)return {report};
 const pairSkills=new Map(),resolver=createFormalSkillResolver(rules);
 for(const memberCardId of input.inventory.memberCardIds)for(const supportCardId of input.inventory.supportCardIds)
   pairSkills.set(`${memberCardId}|${supportCardId}`,resolver({selectedSongId:input.draft.selectedSongId,slots:[{memberCardId,supportCardId}],modifiers:input.draft.modifiers})[0]);
 const song=createFormalSongCalculator(rules,chart,{eventAdapters,sparseFactors:true});
 const isMixed=createMixedBandCheck(rules,pairSkills);
 const makeBound=mixedBand=>createOrdinaryScoreBound({song,pairSkills,legacyFactor:Infinity,input,metric:basis,bonusConstraintBound:true,mixedBand});
 const bound=makeBound(false);
 let mixedBound;
 const conditionalBounds=new Map();let conditionalMatchingCalls=0;
 const conditionalFor=(nodeBound,state,power)=>{
   if(basis!=='minimumScore'&&basis!=='maximumScore')return null;
   const envelope=nodeBound.normalizedPowerEnvelope(1,state.memberRequired,power.edges,state.supportRequired);
   if(!envelope)return null;
   if(!conditionalBounds.has(envelope.assignmentKey)){
     if(conditionalBounds.size>=64)conditionalBounds.delete(conditionalBounds.keys().next().value);
     conditionalBounds.set(envelope.assignmentKey,createBonusConstrainedScoreEnvelopeBound(envelope));
   }
   return conditionalBounds.get(envelope.assignmentKey);
 };
 const evaluator=createCandidateEvaluator({rules,chart,objective:'expected_song_score',eventAdapters},{song});
 const music=rules.tables.LiveMusic.find(r=>`music-${r._id}`===draft.selectedSongId);
 const grades=rules.tables.LiveScoreRank.filter(r=>r._group===music._liveScoreRankGroup).sort((a,b)=>b._liveScoreRank-a._liveScoreRank);
 const primary=metric==='badges'?'rewardBP':'eventPointBP',secondary=primary==='rewardBP'?'eventPointBP':'rewardBP';
 const other=metric==='badges'?'eventPoints':'badges',plays=mode!=='challenge'?Math.floor(budget/liveBoost):1;
 const totalAt=(rank,kind,bp)=>{
   const reward=model.rewards({mode,scoreRank:rank,rewardBP:kind==='rewardBP'?bp:0,eventPointBP:kind==='eventPointBP'?bp:0,
     liveBoost:mode==='challenge'?0:liveBoost,challengeCost});
   const currency=kind==='rewardBP'?'badges':'eventPoints';
   const continuation=mode==='ordinary'&&includeChallenge?continuationFor(startingCP+plays*reward.challengePoints,metric):null;
   return plays*reward[currency]+(continuation?.[currency]??0);
 };
 const minimumBonus=createMinimumBonus(totalAt,bonusCeiling);
 // Count distinct optional teams, including cache hits. A fresh and a
 // repeated search then visit the same witnesses. Required partition
 // checks bypass this limit and always use the complete score.
 const optionalWitnesses=new Set();
 const updateWitness=async(leader,matching,requirements,requiredScore=false)=>{
   if(!requiredScore&&optionalWitnesses.size>=24)return;
   const actual=matching.edges.reduce((sum,e)=>{const b=pairBonus(e);return {rewardBP:sum.rewardBP+b.rewardBP,eventPointBP:sum.eventPointBP+b.eventPointBP};},{rewardBP:0,eventPointBP:0});
   if(actual[primary]<requirements[0]||actual[secondary]<requirements[1])return;
   const team=draftFromPairing(input,leader,matching.edges,true),id=team.slots.map(s=>`${s.memberCardId}|${s.supportCardId}`).join(';'),key='full:'+id;
   if(!requiredScore){
     if(optionalWitnesses.has(id))return;
     optionalWitnesses.add(id);
   }
   let raw=scoreCache.get(key);
   if(raw){report.witnessScoreCacheHits++;result.practical.scoreCacheHits++;}
   else {report[requiredScore?'partitionFullScoreCalculations':'witnessFullScoreCalculations']++;result.practical.fullScoreCalculations++;result.practical.scoreCalculations++;
     raw=evaluator.score(team);scoreCache.set(key,raw);}
   const row={...transformScore(raw,team),draft:team,id,origins:['grade-bonus-bound-witness'],delta:null,comparison:null};
   if(compareEventPlans(row,result.results[0],goal)<0){
     result.results=[row,...result.results.filter(r=>r.id!==id)].sort((a,b)=>compareEventPlans(a,b,goal)).slice(0,3);result.evaluated++;
     onProgress?.({phase:'practical-result',bestCandidate:row});
   }
   await yieldControl();
 };
 const done=()=>{
   report.matchingCalls=bound.bonusConstraintStats.matchingCalls+(mixedBound?.bonusConstraintStats.matchingCalls??0)+conditionalMatchingCalls;
   report.boundScoreCalculations=bound.stats.fullScoreCalculations+(mixedBound?.stats.fullScoreCalculations??0);
   return {report,bound};
 };
 const characterFor=new Map(rules.tables.MemberCard.map(r=>[`member-card-${r._id}`,r._characterID]));
 const grid=createGridPairingFactory({compact:false}),compactGrid=createGridPairingFactory();
 const bonusSumsCache=new Map(),matchingBuffers=[];
 const restrictLeader=createLeaderRestriction(rules,input,eventAdapters);
 const incumbentLeader=result.results[0].draft.slots[2].memberCardId;
 // A strong incumbent can close later roots without enumerating pairings.
 // Keep every leader; visit the already useful one before weaker roots.
 for(const modelRow of [...models].sort((a,b)=>Number(b.leader===incumbentLeader)-Number(a.leader===incumbentLeader))){
   if(signal?.aborted)return done();
   const leader=modelRow.leader,c=input.constraints,states=[{leader,required:c.lockedPairs.map(p=>`${p.memberCardId}|${p.supportCardId}`),forbidden:[],
     memberRequired:[...new Set([leader,...c.requiredMemberIds,...c.lockedPairs.map(p=>p.memberCardId)])],
     supportRequired:[...new Set([...c.requiredSupportIds,...c.lockedPairs.map(p=>p.supportCardId)])],memberExcluded:[],supportExcluded:[]}];
   while(states.length){
   if(signal?.aborted)return done();
   const state=states.pop();
   const requiredCharacters=new Map(state.memberRequired.map(id=>[characterFor.get(id),id]));
   if(requiredCharacters.size!==state.memberRequired.length)continue;
   const {edges:pool,width}=restrictCardGrid(modelRow.edges,input.inventory.supportCardIds,state,requiredCharacters);
   const nodeModel=restrictLeader(modelRow,pool,state);
   const power=!state.required.length&&!state.forbidden.length?grid(nodeModel.edges,state.memberRequired,state.supportRequired)()
     :maximumPairing({edges:nodeModel.edges,required:state.required,forbidden:state.forbidden,
     requiredMembers:state.memberRequired,requiredSupports:state.supportRequired});if(!power)continue;
   // The additive relaxation needs each card once. The first row and
   // column cover both sides, even when the solver must also enforce locks.
   const cards=pool.slice(0,width);
   for(let i=width;i<pool.length;i+=width)cards.push(pool[i]);
   const sums={values:bonusSumsCache,member:JSON.stringify([state.memberRequired,state.memberExcluded]),
     support:JSON.stringify([state.supportRequired,state.supportExcluded])};
   const attainable=Object.fromEntries([primary,secondary].map(kind=>[kind,attainableBonusSums(cards,state,kind,cardBonus,sums)]));
   // A conditional average bounds the minimum. For a maximum, price
   // each of the five distinct positions just as in grouped proofs.
   const nodeBound=isMixed(state.memberRequired)?mixedBound??=makeBound(true):bound;
   const conditional=conditionalFor(nodeBound,state,power);
   const bonusDomains=new Map(),fixed=new Set(state.required),banned=new Set(state.forbidden);
   let unresolved=false;
   for(let gradeIndex=0;gradeIndex<grades.length;gradeIndex++){
     const grade=grades[gradeIndex];
     const rank=grade._liveScoreRank,first=result.results[0];
     if(goal==='grade'&&rank<first.reward.scoreRank)continue;
     const requirements=[];
     if(goal==='grade'&&rank>first.reward.scoreRank)requirements.push([0,0]);
     else {
       const higher=minimumBonus(rank,primary,first.total[metric]+1,attainable[primary]);if(higher!=null)requirements.push([higher,0]);
       const same=minimumBonus(rank,primary,first.total[metric],attainable[primary]),moreSecondary=minimumBonus(rank,secondary,first.total[other]+1,attainable[secondary]);
       if(same!=null&&moreSecondary!=null)requirements.push([same,moreSecondary]);
     }
     let retryGrade=false;
     for(const required of requirements){
       let excluded=false;
       for(const [a,b] of [[1,0],[0,1],[1,1],[bonusCeiling[secondary]+1,1],[1,bonusCeiling[primary]+1],[8,1],[1,8],[64,1],[1,64]]){
         if(!a&&!required[1]||!b&&!required[0])continue;
         const min=a*required[0]+b*required[1];if(!Number.isSafeInteger(min))continue;
         const forCard=(kind,id)=>{const bonus=cardBonus(kind,id);return a*bonus[primary]+b*bonus[secondary];};
         const domainKey=`${a}:${b}:${min}`;
         let domain=bonusDomains.get(domainKey);
         if(!domain){
           const edges=constrainBonusCards(nodeModel.edges,state,forCard,min,cards);
           // Filtering preserves edge order. With no removals, both the
           // maximum and its tie order are the already solved power matching.
           const complete=!state.required.length&&!state.forbidden.length;
           const constrainedPower=edges.length===nodeModel.edges.length?power:complete?grid(edges,state.memberRequired,state.supportRequired)():maximumPairing({edges,required:state.required,forbidden:state.forbidden,
             requiredMembers:state.memberRequired,requiredSupports:state.supportRequired});
           domain={constrained:{...nodeModel,edges},constrainedPower,available:banned.size?edges.filter(e=>!banned.has(e.key)):edges,
             matchingCache:complete&&conditional?{solve:compactGrid(edges,state.memberRequired,state.supportRequired)}:{}};
           if(bonusDomains.size>=8)bonusDomains.delete(bonusDomains.keys().next().value);
           bonusDomains.set(domainKey,domain);
         }
         const {constrained,constrainedPower}=domain;
         if(!constrainedPower){excluded=true;break;}
         const bonusFor=edge=>{
           const bonus=pairBonus(edge);return a*bonus[primary]+b*bonus[secondary];
         };
         let upper,witnesses;
         if(conditional){
           if(!domain.matchingCache.data)domain.matchingCache.buffer=matchingBuffers.pop();
           const before=conditional.stats.matchingCalls;
           upper=conditional(domain.available,constrainedPower.edges.filter(e=>fixed.has(e.key)),leader,
             constrainedPower,0,bonusFor,min,state,grade._requiredScore,domain.matchingCache);
           conditionalMatchingCalls+=conditional.stats.matchingCalls-before;witnesses=conditional.witnesses;
         }else{
           upper=nodeBound.withMinimumBonus(state,constrained,constrainedPower,()=>draftFromPairing(input,leader,constrainedPower.edges,true),bonusFor,min,grade._requiredScore);
           witnesses=nodeBound.bonusConstraintWitnesses;
         }
         witnesses=witnesses.filter(w=>w.bonus>=min).sort((x,y)=>y.weight-x.weight);
         if(witnesses[0])await updateWitness(leader,witnesses[0],required);
         if(upper<grade._requiredScore){excluded=true;break;}
         if(signal?.aborted)return done();
       }
       if(!excluded){
         // A newly scored legal witness may have raised the incumbent. The
         // old winning subspace need no longer be a strict improvement; redo
         // this grade against the stronger tuple. Earlier exclusions persist.
         if(compare(result.results[0],first)<0){retryGrade=true;break;}
         unresolved=true;break;
       }
     }
     if(unresolved)break;
     if(retryGrade)gradeIndex--;
   }
   // Only the storage survives a partition. Even when two domains have the
   // same width, their powers, bonuses and matching constraints can differ.
   for(const {matchingCache} of bonusDomains.values()){
     if(matchingCache.data)matchingBuffers.push(matchingCache.data.buffer);
   }
   if(unresolved){
     if(!partitionSearch)return done();
     // Rewards depend on the chosen cards, not their pairing. Split complete
     // card sets first, covering both inclusion and exclusion. Only after all
     // ten cards are fixed do we partition individual pairings. Bounds may
     // relax intermediate mandatory cards; that widens their domain safely.
     const kind=state.memberRequired.length<5?'member':state.supportRequired.length<5?'support':null;
     if(kind){
       const choices=[...new Set(cards.map(e=>e[kind]))].filter(id=>!state[kind+'Required'].includes(id));
       choices.sort((a,b)=>{
         const x=cardBonus(kind,a),y=cardBonus(kind,b);
         return y[secondary]-x[secondary]||y[primary]-x[primary]||a.localeCompare(b);
       });
       const id=choices[0];
       if(id){states.push({...state,[kind+'Excluded']:[...state[kind+'Excluded'],id]},
         {...state,[kind+'Required']:[...state[kind+'Required'],id]});report.cardPartitions++;report.expanded++;}
       onProgress?.({phase:'event-reward-exact',stage:'验证成员与留影集合',completed:report.expanded,frontier:states.length,bestCandidate:result.results[0]});
       await yieldControl();continue;
     }
     const fixed={...state,required:power.edges.map(e=>e.key)};
     const scoreUpper=nodeBound(fixed,{...nodeModel,edges:power.edges},power,()=>draftFromPairing(input,leader,power.edges,true));
     const actual=power.edges.reduce((sum,e)=>{const b=pairBonus(e);return {rewardBP:sum.rewardBP+b.rewardBP,eventPointBP:sum.eventPointBP+b.eventPointBP};},{rewardBP:0,eventPointBP:0});
     const candidateUpper=upperCandidate({...actual,scoreUpper,tieScoreUpper:scoreUpper});
     // The representative is removed by Lawler partitioning, so either score
     // it completely or prove THIS team cannot improve before visiting every
     // disjoint child. A limit applies only to optional heuristic witnesses.
     if(compare(candidateUpper,result.results[0])<0)await updateWitness(leader,power,[0,0],true);
     else report.candidateBoundPruned++;
     states.push(...partitionPairing(state,power));report.expanded++;
   }else report.prunedPartitions++;
   onProgress?.({phase:'event-reward-exact',stage:'验证档位与奖励加成分区',completed:report.expanded,frontier:states.length,bestCandidate:result.results[0]});
   await yieldControl();
   }
   report.leaders++;
   onProgress?.({phase:'event-root-proof',stage:'验证档位与奖励加成联合上界',completed:report.leaders,total:models.length,bestCandidate:result.results[0]});
   await yieldControl();
 }
 report.proven=true;return done();
}

// The integer reward table is fixed for this job. Invert each incumbent
// target once, then round up within the current card partition only.
export function createMinimumBonus(totalAt,ceiling){
 const thresholds=new Map();
 return (rank,kind,target,attainable)=>{
   const key=rank+':'+kind+':'+target;
   let threshold=thresholds.get(key);
   if(threshold===undefined){
     let lo=0,hi=ceiling[kind];
     if(totalAt(rank,kind,hi)<target)threshold=null;
     else {
       while(lo<hi){const mid=lo+Math.floor((hi-lo)/2);if(totalAt(rank,kind,mid)>=target)hi=mid;else lo=mid+1;}
       threshold=lo;
     }
     if(thresholds.size>=512)thresholds.clear();
     thresholds.set(key,threshold);
   }
   if(threshold===null||!attainable)return threshold;
   let left=0,right=attainable.length;
   while(left<right){const mid=(left+right)>>>1;if(attainable[mid]<threshold)left=mid+1;else right=mid;}
   return attainable[left]??null;
 };
}

/** Exact possible additive bonuses with five distinct characters and five
 * distinct supports. Pair/forbidden-edge restrictions are relaxed, so this
 * set may contain extra sums but never loses a legal sum. A state-size cap
 * disables this tightening rather than narrowing the candidate library. */
// In a rectangular proof domain the two sides change independently.
// Cache only the additive relaxation; matching still sees every legal edge.
export function attainableBonusSums(edges,state,kind,cardBonus,cache){
 const side=(name,groups)=>{
  const key=cache&&kind+':'+name+':'+cache[name];
  if(cache?.values.has(key))return cache.values.get(key);
  const result=bonusSums(groups());
  if(!result)return null;
  if(cache&&result.length<=256){
   if(cache.values.size>=128)cache.values.delete(cache.values.keys().next().value);
   cache.values.set(key,result);
  }
  return result;
 };
 const a=side('member',()=>{
  const members=new Map();
  for(const e of edges){
   if(!members.has(e.character))members.set(e.character,new Map());
   const variants=members.get(e.character);
   if(!variants.has(e.member))variants.set(e.member,cardBonus('member',e.member)[kind]);
  }
  return [...members.values()].map(rows=>({required:[...rows.keys()].some(id=>state.memberRequired.includes(id)),values:[...new Set(rows.values())]}));
 });
 const b=side('support',()=>{
  const supports=new Set(edges.map(e=>e.support));
  return [...supports].map(id=>({required:state.supportRequired.includes(id),values:[cardBonus('support',id)[kind]]}));
 });
 if(!a||!b)return null;
 // Frequently only one side carries this currency. A constant on
 // the other side needs no Cartesian product or second sort.
 if(a.length===1)return a[0]===0?b:b.map(value=>value+a[0]);
 if(b.length===1)return b[0]===0?a:a.map(value=>value+b[0]);
 const combined=new Set();
 for(const x of a)for(const y of b){combined.add(x+y);if(combined.size>20000)return null;}
 return [...combined].sort((x,y)=>x-y);
}

// For compact tables bit i means bonus i*step is reachable. Keep
// at most 20,000 bits per team size, even for future irregular rates.
function bonusSums(rows){
 if(rows.length<5)return [];
 let step=0,largest=0,forced=0;
 for(const row of rows){
  if(row.required)forced++;
  for(const value of row.values){
   largest=Math.max(largest,value);
   let b=value;
   while(b){const mod=step%b;step=b;b=mod;}
  }
 }
 if(forced>5)return [];
 if(!largest)return [0];
 if(largest/step>=4000){
  const sums=sparseBonusSums(rows);
  return sums&&[...sums].sort((a,b)=>a-b);
 }
 const dp=[1n,0n,0n,0n,0n,0n];
 for(const {required,values} of rows){
  // Descend to use the group once. A required group also removes
  // prior combinations which would skip it, including full teams.
  if(required)dp[5]=0n;
  for(let n=4;n>=0;n--){
   const bits=dp[n];
   if(!bits)continue;
   if(required)dp[n]=0n;
   for(const value of values)dp[n+1]|=bits<<BigInt(value/step);
  }
 }
 const result=[],bits=dp[5].toString(2);
 for(let i=bits.length-1;i>=0;i--)if(bits[i]==='1')result.push((bits.length-1-i)*step);
 return result;
}

function sparseBonusSums(rows){
   const dp=Array.from({length:6},()=>new Set());dp[0].add(0);
   let required=0;
   for(const group of rows.filter(row=>row.required)){
     if(required===5)return new Set();
     for(const old of dp[required])for(const value of group.values){
       dp[required+1].add(old+value);if(dp[required+1].size>20000)return null;
     }
     dp[required++].clear();
   }
   if(required===5)return dp[5];
   // Optional groups with the same possible bonuses are interchangeable in
   // this cardinality relaxation. At most five can occur in a legal team.
   const optional=new Map();
   for(const group of rows)if(!group.required){
     const values=group.values.length===1?group.values:[...group.values].sort((a,b)=>a-b);
     const key=values.length===1?values[0]:values.join(',');
     const item=optional.get(key)??{values,count:0};item.count=Math.min(5-required,item.count+1);optional.set(key,item);
   }
   for(const {values,count} of optional.values())for(let i=0;i<count;i++){
     // Descending cardinality uses each group once without copying sets.
     for(let n=4;n>=required;n--)for(const old of dp[n])for(const value of values){
       dp[n+1].add(old+value);if(dp[n+1].size>20000)return null;
     }
   }
   return dp[5];
}

/** Remove an edge from a conditional B>=T bound only when a team containing
 * that member or support cannot reach T even with independently best other
 * cards. This is a relaxation of that winning subspace, not a card prefilter
 * on the actual search. Mandatory cards and character capacities are kept. */
export function constrainBonusCards(edges,state,valueFor,min,cards=edges){
 const allowed=bonusCardRestriction(cards,state,valueFor,min);
 return allowed?edges.filter(edge=>allowed.members.has(edge.member)&&allowed.supports.has(edge.support)):edges;
}

// For a conditional bound, also identify cards that appear in every
// team reaching the floor. Other grades still consider the original pool.
export function bonusCardRestriction(cards,state,valueFor,min){
 const memberRows=new Map(),supportRows=new Map(),memberGroups=new Map();
 for(const edge of cards){
   if(!memberRows.has(edge.member)){
     const row={id:edge.member,group:edge.character,value:valueFor('member',edge.member)};memberRows.set(edge.member,row);
     memberGroups.set(row.group,Math.max(memberGroups.get(row.group)??-Infinity,row.value));
   }
   if(!supportRows.has(edge.support))supportRows.set(edge.support,{id:edge.support,group:edge.support,value:valueFor('support',edge.support)});
 }
 const supportGroups=new Map();
 for(const row of supportRows.values())supportGroups.set(row.id,row.value);
 const prepare=(rows,groups,required)=>{
   const chosen=new Map();let total=0;
   const impossible={maximum:-Infinity,withCard:()=>-Infinity,requiredFrom:()=>[]};
   for(const id of required){
     const row=rows.get(id);if(!row)return impossible;
     if(chosen.has(row.group)){if(chosen.get(row.group)!==id)return impossible;continue;}
     chosen.set(row.group,id);total+=row.value;
   }
   if(chosen.size>5)return impossible;
   const remaining=5-chosen.size,top=[];
   // Keep one extra group as a replacement if a team omits a chosen one.
   if(remaining)for(const [group,value] of groups){
     if(chosen.has(group)||top.length>remaining&&value<=top[remaining])continue;
     let i=Math.min(top.length,remaining);
     while(i>0&&value>top[i-1]){top[i]=top[i-1];i--;}
     top[i]=value;
   }
   if(top.length<remaining)return impossible;
   const substitute=top.length>remaining?top.pop():-Infinity;
   const sum=top.reduce((a,b)=>a+b,0),maximum=total+sum;
   // If replacing a group by the next-best group loses more than our
   // margin, that group is mandatory. Only a single surviving variant
   // forces a specific card. The same argument covers unique supports.
   const requiredFrom=(allowed,slack)=>{
     const singles=new Map();
     for(const id of allowed){
      const {group}=rows.get(id);
      if(chosen.has(group)||groups.get(group)-substitute<=slack)continue;
      singles.set(group,singles.has(group)?null:id);
     }
     return [...singles.values()].filter(id=>id!=null);
   };
   return {maximum,requiredFrom,withCard:id=>{
     const row=rows.get(id);if(!row)return -Infinity;
     if(chosen.has(row.group))return chosen.get(row.group)===id?maximum:-Infinity;
     if(!remaining)return -Infinity;
     return total+row.value+sum-Math.max(groups.get(row.group),top[remaining-1]);
   }};
 };
 const members=prepare(memberRows,memberGroups,state.memberRequired),supports=prepare(supportRows,supportGroups,state.supportRequired);
 const allowedMembers=new Set([...memberRows.keys()].filter(id=>members.withCard(id)+supports.maximum>=min));
 const allowedSupports=new Set([...supportRows.keys()].filter(id=>supports.withCard(id)+members.maximum>=min));
 const slack=members.maximum+supports.maximum-min;
 const memberRequired=members.requiredFrom(allowedMembers,slack),supportRequired=supports.requiredFrom(allowedSupports,slack);
 if(!memberRequired.length&&!supportRequired.length&&allowedMembers.size===memberRows.size&&allowedSupports.size===supportRows.size)return null;
 return {members:allowedMembers,supports:allowedSupports,memberRequired,supportRequired};
}
