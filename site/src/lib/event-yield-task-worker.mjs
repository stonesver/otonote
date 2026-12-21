import {optimizeEventYield} from './event-yield-optimizer.mjs';
import {proveEventYieldGroups} from './event-yield-group-proof.mjs';
import {eventYieldGoals} from './event-yield-goals.mjs';
import {createCalculationScheduler} from './calculation-scheduler.mjs';
import {createEventSearchStore,eventSearchPartition,searchDigest} from './event-search-cache.mjs';

const pending=new Map();
self.addEventListener('message',async({data})=>{
 const {id,task}=data;
 if(data.type==='response'){
  pending.get(data.key)(data.value);
  pending.delete(data.key);
  return;
 }
 const loadChart=({analysisDataUrl:key})=>new Promise(resolve=>{
  pending.set(key,resolve);
  self.postMessage({id,type:'request',key});
 });
 try{
  const {rules,eventId,input,kind}=task,store=createEventSearchStore(),caches=new Map(),keys=new Map();
  const candidates=kind==='challenge'?[task.candidate]:task.candidates;
  const getScoreCache=async(c,mode,stage,chart)=>{
   if(!caches.has(c.id)){
    const base=await eventSearchPartition(rules,eventId,stage)+':'+mode+':'+await searchDigest({chart});
    const key=kind==='group'?base+':parallel:'+task.goal:base;
    caches.set(c.id,new Map([...(await store.get(base)??[]),...(key!==base?await store.get(key)??[]:[])]));keys.set(c.id,key);
   }
   return caches.get(c.id);
  };
  // Let the worker service pending events without a nested timer delay.
  const sleep=globalThis.scheduler?.yield?()=>globalThis.scheduler.yield():undefined;
  const candidateCache=new Map(),challengePlanCache=new Map(),yieldControl=createCalculationScheduler({sleep});
  let reportedAt=-Infinity,lastCandidate;
  const onProgress=p=>{
   const now=performance.now();if(now-reportedAt<120)return;reportedAt=now;
   // Each proof publishes immutable candidates. Counters change much
   // more often than the team, whose draft includes the entire inventory.
   const {bestCandidate,...progress}=p;
   if(bestCandidate&&bestCandidate!==lastCandidate)progress.bestCandidate=lastCandidate=bestCandidate;
   self.postMessage({id,type:'progress',progress});
  };
  let result;
  if(kind==='challenge'){
   const candidate=task.candidate,chart=await loadChart(candidate),scoreCache=await getScoreCache(candidate,'challenge',input,chart),records=[];
   for(const goal of eventYieldGoals(input.goal,'challenge')){
    const start=performance.now();
    const value=await optimizeEventYield({rules,eventId,...input,candidate,chart,goal,candidateCache,challengePlanCache,scoreCache,yieldControl,
     maxEvaluations:0,includeChallenge:false,onProgress});
    records.push({goal,result:value,wallMs:performance.now()-start});
   }
   result={candidateId:candidate.id,records};
  }else if(kind==='witness'){
   const records=[];
   for(const candidate of candidates){
    const chart=await loadChart(candidate),scoreCache=await getScoreCache(candidate,'ordinary',input,chart),modelCache={};
    for(const goal of eventYieldGoals(input.goal,'ordinary')){
     const start=performance.now();
     const value=await optimizeEventYield({rules,eventId,...input,candidate,chart,goal,challengeRows:task.challengeRows,
      candidateCache,challengePlanCache,scoreCache,modelCache,yieldControl,onProgress,witnessOnly:true,refineStability:false,maxEvaluations:0});
     records.push({candidateId:candidate.id,goal,result:value,wallMs:performance.now()-start});
    }
   }
   result={records};
  }else if(kind==='group'){
   result=await proveEventYieldGroups({rules,eventId,input,candidates,goal:task.goal,challengeRows:task.challengeRows,initialRows:task.initialRows,
    candidateCache,challengePlanCache,loadChart,getScoreCache,yieldControl,onProgress,individualProofs:task.individualProofs===true,allowForeignSeeds:task.allowForeignSeeds===true});
  }else throw Error('Unknown parallel calculation task');
  for(const [chartId,cache] of caches)await store.put(keys.get(chartId),[...cache]);
  self.postMessage({id,type:'result',result});
 }catch(error){self.postMessage({id,type:'error',message:error.message});}
});
