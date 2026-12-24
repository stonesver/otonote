import {createChallengeSearchSession} from './challenge-optimizer.mjs';
import {challengeTraining} from './challenge-training.mjs';
import {findChallengeTrainingPlan} from './challenge-training-plan.mjs';
import {createCalculationScheduler} from './calculation-scheduler.mjs';
let jobs=[],running=false,paused=false,startedAt=0;
let yieldControl,resumePlan;

// A separate worker owns the target query. Keep its search position while the
// player reviews the first feasible team or switches between score views.
async function runPlan(input){
 let lastUpdate=-Infinity,deadline=startedAt+6000;
 const result=await findChallengeTrainingPlan({...input,
  onPlan:plan=>self.postMessage({type:'plan',plan}),
  onMinimum:()=>self.postMessage({type:'plan-minimum'}),
  onProgress:progress=>{
   if(performance.now()-lastUpdate<250)return;
   lastUpdate=performance.now();
   self.postMessage({type:'plan-progress',...progress});
  },
  async yieldControl(){
   await yieldControl();
   if(!paused&&performance.now()<deadline)return;
   await new Promise(resolve=>{
    resumePlan=resolve;
    self.postMessage({type:'plan-paused'});
   });
   deadline=Infinity;
  }
 });
 self.postMessage({type:'plan-result',result});
}

function publish(type){
 const [primary,current]=jobs;
 if(!primary.result||current&&!current.result)return;
 const result=current?{...primary.result,trainingCurrent:current.result}:primary.result;
 if(type==='result'&&jobs.some(job=>!job.done))result.status='paused';
 self.postMessage({type,result,elapsedMs:performance.now()-startedAt});
}

async function runJob(job){
 let lastPublished=0,lastBest=null;
 while(!job.done){
  const result=await job.session.run();
  job.done=!['budget_exhausted','paused'].includes(result.status);
  const best=result.results[0]?.value;
  if(paused||job.done||best!==lastBest||performance.now()-lastPublished>500){
   job.result=job.project(result);
   if(!paused&&(!job.done||jobs.some(other=>!other.done)))publish('snapshot');
   lastBest=best;lastPublished=performance.now();
  }
  if(paused||job.done)return;
  await yieldControl();
 }
}

async function run(){
 if(running||!jobs.length)return;
 running=true;
 try{
  await Promise.all(jobs.map(runJob));
  publish('result');
 }catch(error){self.postMessage({type:'error',message:error.message});}
 finally{running=false;}
}

function createJob(input,label='',project=result=>result){
 const job={project};
 let lastProgress=0,lastStage='',lastCandidateId;
 job.session=createChallengeSearchSession({...input,yieldControl,shouldPause:()=>paused,onProgress:p=>{
  // Publish fully rescored leaders before the first proof chunk.
  if(p.phase==='practical-result'&&p.bestCandidate){
   if(p.bestCandidate.id===lastCandidateId)return;
   lastCandidateId=p.bestCandidate.id;
   job.result=project({
    objective:input.objective,searchScope:input.scope,mode:'challenge',status:'running',practical:{finalists:p.completed},
    results:[{...p.bestCandidate,...(input.scope==='reference'?{delta:null,comparison:null}:{})}]
   });
   publish('snapshot');
   return;
  }
  const stage=p.phase==='event-exact'?'搜索并验证最佳配队':p.stage;
  if(!stage||stage===lastStage&&performance.now()-lastProgress<100)return;
  lastStage=stage;lastProgress=performance.now();
  self.postMessage({type:'progress',stage,phase:p.phase,label,completed:p.expanded??p.completed,total:p.total,
   expanded:p.expanded,evaluated:p.completed,frontier:p.frontier,elapsedMs:performance.now()-startedAt});
 }});
 return job;
}

self.addEventListener('message',async({data})=>{
 if(data.type==='resume-plan'){paused=false;resumePlan?.();resumePlan=null;return;}
 if(data.type==='pause'){paused=true;return;}
 if(data.type==='resume'){paused=false;await run();return;}
 if(running)return;
 paused=false;
 try{
  const {analysisDataUrl,training,...input}=data;
  const response=await fetch(analysisDataUrl,{signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error(`谱面加载失败（${response.status}）`);
  input.chart=await response.json();
  yieldControl=createCalculationScheduler();
  startedAt=performance.now();
  if(data.type==='training-plan'){await runPlan(input);return;}
  if(training&&input.scope==='owned'){
   const {current,maximum,project}=challengeTraining(input);
   jobs=[createJob({...input,inventory:maximum,rewardCards:[]},'满养成',project),
         createJob({...input,inventory:current,rewardCards:[]},'当前养成')];
  }else jobs=[createJob(input)];
  await run();
 }catch(error){self.postMessage({type:'error',message:error.message});}
});
