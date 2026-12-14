import {estimateAPChart} from './ap-grade.mjs';
import {estimateGekisouChart} from './fixed-team-score.mjs';
import {createCalculationScheduler} from './calculation-scheduler.mjs';
self.addEventListener('message',async({data})=>{
 const {rules,draft,candidates,mode,eventId,basis}=data,rows=[],failures=[];
 const yieldControl=createCalculationScheduler();let next=0,done=0;
 try{
  await Promise.all(Array.from({length:Math.min(4,candidates.length)},async()=>{
   while(next<candidates.length){
    const c=candidates[next++];
    let row, failure;
    try{
     const response=await fetch(c.analysisDataUrl,{signal:AbortSignal.timeout(30000)});
     if(!response.ok)throw Error(`谱面加载失败（${response.status}）`);
     const chart=await response.json();await yieldControl();
     row=mode==='gekisou'
       ?estimateGekisouChart({rules,draft,chart,candidate:c,scenario:data.scenario})
       :estimateAPChart({rules,draft,chart,candidate:c,mode,eventId,basis});
     if(!data.stream)rows.push(row);
     await yieldControl();
    }catch(error){
     failure={title:c.title,difficulty:c.difficulty,message:error.message};
     if(!data.stream)failures.push(failure);
    }
    self.postMessage({type:'progress',done:++done,total:candidates.length,...(data.stream?{row,failure}:{})});
   }
  }));
  self.postMessage({type:'result',rows,failures});
 }catch(error){self.postMessage({type:'error',message:error.message});}
});
