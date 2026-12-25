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
  const {rules,eventId,input,kind}=task,store=createEventSearchStore(),caches=new Map();
  const candidates=kind==='challenge'?[task.candidate]:task.candidates;
  // One task uses one event stage. Only its chart digest changes.
  const partition=await eventSearchPartition(rules,eventId,input);
  const getScoreCache=async(c,mode,_stage,chart)=>{
   if(!caches.has(c.id)){
    const base=partition+':'+mode+':'+await searchDigest({chart});
    const key=kind==='group'?base+':parallel:'+task.goal:base;
    const [saved,extra]=await store.getMany(base===key?[base]:[base,key]);
    const cache=new Map(saved??[]);
    if(extra)for(const [id,score] of extra)cache.set(id,score);
    caches.set(c.id,{key,cache,size:cache.size,context:cache.get('$context')});
   }
   return caches.get(c.id).cache;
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
  // Scores are appended within a context. A new context can replace
  // the same number of entries, so compare its marker as well.
  for(const {key,cache,size,context} of caches.values()){
   if(cache.size!==size||cache.get('$context')!==context)await store.put(key,[...cache]);
  }
  self.postMessage({id,type:'result',result});
 }catch(error){self.postMessage({id,type:'error',message:error.message});}
});
