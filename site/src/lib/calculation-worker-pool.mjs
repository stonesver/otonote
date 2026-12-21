/** Bounded CPU workers. Any worker failure rejects the whole phase so its
 * caller can replay the original complete serial search. Never drop a job. */
export function createCalculationWorkerPool({size,createWorker,reuseWorkers=true,onRequest=null}){
 if(!Number.isInteger(size)||size<1)throw Error('Invalid calculation worker count');
 const slots=[],queue=[];let closed=false,nextId=0;
 const close=(error=new Error('Calculation workers closed'))=>{
  if(closed)return;closed=true;
  for(const slot of slots){slot.worker.terminate();slot.job?.reject(error);slot.job=null;}
  for(const job of queue.splice(0))job.reject(error);
 };
 function pump(){
  if(closed)return;
  try{
   while(queue.length){
    let slot=slots.find(s=>!s.job);
    if(!slot&&slots.length<size){
     const worker=createWorker();slot={worker,job:null};slots.push(slot);
     worker.addEventListener('message',({data})=>{
      const job=slot.job;if(!job||data.id!==job.id)return;
      if(data.type==='progress'){job.progress?.(data.progress);return;}
      if(data.type==='request'&&onRequest){
       const {id,key}=data;
       Promise.resolve().then(()=>onRequest(key)).then(value=>{
        if(slot.job===job)worker.postMessage({id,type:'response',key,value});
       }).catch(close);
       return;
      }
      if(data.type!=='result'){close(new Error(data.message??'Invalid calculation worker response'));return;}
      slot.job=null;
      if(!reuseWorkers){slot.worker.terminate();slots.splice(slots.indexOf(slot),1);}
      job.resolve(data.result);pump();
     });
     worker.addEventListener('error',()=>close(new Error('Calculation worker failed')));
     worker.addEventListener('messageerror',()=>close(new Error('Calculation worker response could not be read')));
    }
    if(!slot)return;
    slot.job=queue.shift();slot.worker.postMessage({id:slot.job.id,task:slot.job.task});
   }
  }catch(error){close(error);}
 }
 return {run:(task,progress)=>new Promise((resolve,reject)=>{
  if(closed){reject(new Error('Calculation workers closed'));return;}
  queue.push({id:++nextId,task,progress,resolve,reject});pump();
 }),close};
}

export function calculationParallelism({cores=globalThis.navigator?.hardwareConcurrency??1,memory=globalThis.navigator?.deviceMemory}={}){
 // Keep one logical core for interaction; cap replicated scoring data on
 // low-memory browsers. Without a memory hint, eight-core devices can run
 // four independent chart groups; smaller devices keep the two-worker cap.
 const memoryLimit=Number.isFinite(memory)?memory>=32?8:memory>=16?6:memory>=8?4:2:cores>=8?4:2;
 return Math.max(1,Math.min(Number.isFinite(cores)?Math.floor(cores)-1:1,memoryLimit));
}

export function eventYieldParallelism(input,device){
 return input.searchDepth==='full'?calculationParallelism(device):1;
}
