import {prepareFormalChart} from './scoring-rules/formal-song-score.mjs';
import {mostNotes} from './trial-tasks.mjs';
import {createTrialEvaluator,compareTrial} from './trial-search.mjs';

// One worker per run. Keep only charts needed again by a later group.
const sharedCharts=new Map();
self.onmessage=async({data})=>{
  const {rules,group,settings,laterUrls}=data;
  const {tasks,mode,charts}=group;
  const sections=tasks.filter(t=>t.section);
  const pool=[],evaluations=[];
  const evaluate=settings.scope==='charts'?null:createTrialEvaluator(rules,{...settings,tasks,mode});
  const scoreTask=tasks.some(t=>[99,123].includes(t.kind));
  const fewerNotes=!scoreTask&&!sections.length&&tasks.some(t=>[156,157,77].includes(t.kind));
  let index=0,done=0,failed=0;
  let issue='',invalid=0;
  const compare=(a,b)=>(settings.strategy==='easy'?a.level-b.level||b.opportunity-a.opportunity:
    b.opportunity-a.opportunity||a.level-b.level)||a.id.localeCompare(b.id);
  async function load(row){
    let chart=sharedCharts.get(row.analysisDataUrl);
    if(!chart){
      const response=await fetch(row.analysisDataUrl,{signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw Error('谱面读取失败');
      chart=await response.json();
    }
    if(chart.id!==row.id||chart.trackId!==row.trackId||chart.difficulty!==row.difficulty)throw Error('谱面版本不符');
    return chart;
  }
  try{
    await Promise.all(Array.from({length:4},async()=>{
      while(index<charts.length){
        const row=charts[index++];
        try{
          const chart=await load(row);
          const timeline=prepareFormalChart(rules,chart);
          if(laterUrls?.has(row.analysisDataUrl))sharedCharts.set(row.analysisDataUrl,chart);
          else sharedCharts.delete(row.analysisDataUrl);
          if(tasks.some(t=>t.kind===158&&timeline.events.length<t.target))continue;
          const peaks=sections.map(t=>({...mostNotes(timeline,row.segments[t.id]),group:t.group}));
          const opportunity=peaks.length?Math.min(...peaks.map((peak,i)=>peak.notes/sections[i].target)):0;
          const entry={...row,peaks,judgements:timeline.events.length,
            opportunity:peaks.length?opportunity:scoreTask?row.level:fewerNotes?-timeline.events.length:0};
          const just=peaks.find(peak=>peak.group===6);
          if(just){
            const range=timeline.gekisouRanges[just.index-1];
            entry.justDurationMs=range.endMs-range.startMs;
          }
          pool.push(entry);
          if(evaluate){
            try{evaluations.push(await evaluate(entry,chart,timeline));}
            catch(e){issue=e.message;invalid++;}
          }
        }catch{failed++;}
        finally{self.postMessage({progress:(evaluate?'逐曲回放 ':'检查谱面 ')+(++done)+' / '+charts.length});}
      }
    }));
    pool.sort(compare);
    evaluations.sort((a,b)=>(settings.strategy==='easy'&&a.results[0].joint&&b.results[0].joint?
      a.row.level-b.row.level||compareTrial(a.results[0],b.results[0]):compareTrial(a.results[0],b.results[0]))||compare(a.row,b.row));
    self.postMessage({report:{evaluations,pool,failed,invalid,issue}});
  }catch(error){self.postMessage({error:error.message});}
};
