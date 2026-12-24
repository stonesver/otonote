import {challengeTraining,projectTrainingRow} from './challenge-training.mjs';
import {prepareEventSearchInput} from './event-search-input.mjs';
import {searchEventFormations} from './event-formation-search.mjs';
import {createCandidateEvaluator} from './formation-candidate-evaluator.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {resolveGrowthScenario} from './scoring-rules/growth-scenarios.mjs';

const teamIds=slots=>slots.flatMap(s=>[s.memberCardId,s.supportCardId]);
const increased=(from,to)=>Object.keys(from).some(key=>from[key]<to[key]);
const count=row=>row.draft.modifiers.planningResult.trainedCardCount;

function* subsets(ids,size,start=0,prefix=[]){
 if(!size){yield prefix;return;}
 for(let i=start;i<=ids.length-size;i++)yield* subsets(ids,size-1,i+1,[...prefix,ids[i]]);
}

// Never assume a higher skill or a different support skill always scores more.
// At fixed rank and skill, ordinary scoring only sees level and member
// breakthrough through the three power components. Keep any non-dominated
// alternatives, and keep every tier for timing-dependent policies.
function* cardTargets(formation,id,actual,cap,timing){
 const member=actual.awake!=null,card=formation.card(id,member?'member':'support');
 const resolve=g=>formation.resolveGrowth(card,member?'Member':'Support',g);
 for(let rank=cap.rank;rank>=actual.rank;rank--){
  const strongest=resolve({...cap,rank,level:undefined});
  for(let awake=cap.awake??1;awake>=(actual.awake??1);awake--){
   const top=resolve({rank,awake}).level;
   for(let level=top;level>=actual.level;level--){
    if(!timing&&(awake!==strongest.awake||level!==strongest.level)
      &&resolve({rank,awake,level}).values.every((v,i)=>v<=strongest.values[i]))continue;
    for(let skillLevel=cap.skillLevel??1;skillLevel>=(actual.skillLevel??1);skillLevel--){
     const next={...actual,level,rank,...(member?{awake,skillLevel}:{})};
     if(increased(actual,next))yield next;
    }
   }
  }
 }
}

function* combinations(ids,variants,index=0,changes={},allMax=true){
 if(index===ids.length){
  if(!allMax)yield {...changes};
  return;
 }
 const id=ids[index];
 let first=true;
 for(const option of variants(id)){
  changes[id]=option;
  yield* combinations(ids,variants,index+1,changes,allMax&&first);
  first=false;
 }
}

export async function findChallengeTrainingPlan({rules,eventId,draft,chart,inventory,constraints={},objective='maximum_song_score',
 target,teams=[],currentBest,yieldControl=async()=>{},onPlan=()=>{},onProgress=()=>{}}){
 const scope='owned',actual=inventory.growth;
 const {maximum:{growth:caps}}=challengeTraining({rules,draft,inventory});
 ({draft}=prepareEventSearchInput({rules,draft,scope,inventory}));
 draft.modifiers.event={id:eventId,sourceReleaseId:rules.sourceReleaseId};
 delete draft.modifiers.apTimingPlan;
 const {inventory:pool}=resolveSearchInput(rules,draft,{scope,inventory,constraints});
 const model=createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId});
 const eventAdapters=[model.challengeAdapter(rules)],performanceScenario=draft.modifiers.performanceScenario;
 const formation=createFormationCalculator(rules,{eventAdapters});
 const scorer=createCandidateEvaluator({rules,chart,objective,eventAdapters,performanceScenario},{calculator:formation});
 const ids=[...pool.memberCardIds,...pool.supportCardIds].filter(id=>increased(actual[id],caps[id]));
 const eligible=new Set([...pool.memberCardIds,...pool.supportCardIds]);
 const candidate=(slots,growth)=>({...draft,slots,modifiers:{...draft.modifiers,growth}});
 let best=null;
 // A fast witness for the player. Power only orders the trials. Every accepted
 // change has to pass a full song replay, including a fresh AP timing plan.
 async function refine(slots,initial){
  const selected=teamIds(slots);
  let growth=Object.fromEntries(selected.map(id=>[id,initial[id]]));
  let score=scorer.score(candidate(slots,growth));
  if(score.value<target)return;
  async function tryChange(id,next){
   await yieldControl();
   const trial={...growth,[id]:next},result=scorer.score(candidate(slots,trial));
   if(result.value<target)return false;
   growth=trial;score=result;return true;
  }
  const changes=selected.filter(id=>increased(actual[id],growth[id])).map(id=>({
   id,power:formation.calculate(candidate(slots,{...growth,[id]:actual[id]})).total.total
  })).sort((a,b)=>b.power-a.power);
  for(const {id} of changes)await tryChange(id,actual[id]);
  const remaining=selected.filter(id=>increased(actual[id],growth[id]));
  if(best&&remaining.length>=count(best))return;
  for(const id of remaining){
   const member=actual[id].awake!=null,card=formation.card(id,member?'member':'support');
   for(const field of member?['awake','rank','skillLevel']:['rank']){
    for(let n=actual[id][field];n<growth[id][field];n++){
     const next={...growth[id],[field]:n};
     const limit=formation.resolveGrowth(card,member?'Member':'Support',{...next,level:undefined}).level;
     next.level=Math.min(next.level,limit);
     if(await tryChange(id,next))break;
    }
   }
   let lo=actual[id].level;
   while(lo<growth[id].level){
    const level=Math.floor((lo+growth[id].level)/2);
    if(!await tryChange(id,{...growth[id],level}))lo=level+1;
   }
  }
  const scenario=resolveGrowthScenario(rules,{slots},{scope,inventory:{
   memberCardIds:slots.map(s=>s.memberCardId),supportCardIds:slots.map(s=>s.supportCardId),growth:actual
  },plan:{mode:'target',targets:growth}});
  const result=candidate(slots,growth);
  if(score.apTimingPlan)result.modifiers.apTimingPlan=score.apTimingPlan;
  best=projectTrainingRow(rules,scenario,{...score,draft:result});
  onPlan(best);
 }

 const seen=new Set();
 for(const slots of teams){
  const selected=teamIds(slots),signature=selected.join('|');
  if(seen.has(signature)||!selected.every(id=>eligible.has(id)))continue;
  seen.add(signature);
  await refine(slots,caps);
  if(best&&count(best)<=1)break;
 }
 // Check smaller card counts across the whole filtered inventory, including
 // leaders, cards and pairings absent from both initial recommendations.
 const alternatives=new Map();
 function variants(id){
  if(performanceScenario)return cardTargets(formation,id,actual[id],caps[id],true);
  if(!alternatives.has(id))alternatives.set(id,[...cardTargets(formation,id,actual[id],caps[id],false)]);
  return alternatives.get(id);
 }
 let checked=0;
 const firstSize=currentBest!=null&&currentBest<target?1:0;
 for(let size=firstSize;size<=(best?count(best)-1:Math.min(ids.length,10));size++){
  for(const maxOnly of [true,false]){
   if(!size&&!maxOnly)break;
   for(const subset of subsets(ids,size)){
    // All smaller cardinalities have already failed. Every upgraded card
    // must be on the team, so exclude partitions which omit any of them.
    const members=new Set([...(constraints.requiredMemberIds??[]),...subset.filter(id=>actual[id].awake!=null)]);
    const supports=new Set([...(constraints.requiredSupportIds??[]),...subset.filter(id=>actual[id].awake==null)]);
    for(const pair of constraints.lockedPairs??[]){members.add(pair.memberCardId);supports.add(pair.supportCardId);}
    if(constraints.leaderId)members.add(constraints.leaderId);
    if(members.size>5||supports.size>5||new Set([...members].map(id=>formation.card(id,'member')._characterID)).size!==members.size)continue;
    const required={...constraints,requiredMemberIds:[...members],requiredSupportIds:[...supports]};
    const options=maxOnly?[Object.fromEntries(subset.map(id=>[id,caps[id]]))]:combinations(subset,variants);
    for(const changes of options){
     onProgress({size,checked});
     await yieldControl();
     const growth={...actual,...changes};
     const result=await searchEventFormations({rules,chart,scope,inventory:pool,constraints:required,objective,eventAdapters,
      draft:candidate(draft.slots,growth),targetScore:target,topN:1,maxEvaluations:0,partitionCards:true,
      scoreBoundOptions:{jointPowerBound:true},yieldControl});
     checked++;
     if(result.results.length){
      await refine(result.results[0].draft.slots,growth);
      return {plan:best,proven:Boolean(best&&count(best)<=size)};
     }
     if(!result.targetExcluded)return {plan:best,proven:false};
    }
   }
  }
 }
 return {plan:best,proven:true};
}
