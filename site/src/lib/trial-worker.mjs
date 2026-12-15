import {prepareFormalChart} from './scoring-rules/formal-song-score.mjs';
import {mostNotes} from './trial-tasks.mjs';
import {evaluateTrialChart,compareTrial} from './trial-search.mjs';

self.onmessage=async({data})=>{
  const {rules,group,settings}=data;
  const {tasks,mode,charts}=group;
  const sections=tasks.filter(t=>t.section);
  const pool=[],evaluations=[],retained=new Map();
  const scoreTask=tasks.some(t=>[99,123].includes(t.kind));
  const fewerNotes=!scoreTask&&!sections.length&&tasks.some(t=>[156,157,77].includes(t.kind));
  let index=0,done=0,failed=0;
  const limit=settings.complete?charts.length:6;
  // Retain only the lightweight chart ranking plus the shortlist.
  const compare=(a,b)=>settings.strategy==='easy'?a.level-b.level||b.opportunity-a.opportunity:
    b.opportunity-a.opportunity||a.level-b.level||a.id.localeCompare(b.id);
  async function load(row){
    const response=await fetch(row.analysisDataUrl,{signal:AbortSignal.timeout(30000)});
    if(!response.ok)throw Error('谱面读取失败');
    const chart=await response.json();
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
          if(!settings.complete&&settings.scope!=='charts'){
            retained.set(entry,chart);
            if(retained.size>limit)retained.delete([...retained.keys()].sort(compare).pop());
          }
        }catch{failed++;}
        finally{postMessage({progress:'检查谱面 '+(++done)+' / '+charts.length});}
      }
    }));
    pool.sort(compare);
    const candidates=pool.slice(0,limit);
    let issue='',invalid=0;
    if(settings.scope!=='charts'){
      for(const row of candidates){
        postMessage({progress:'回放候选队伍 '+(evaluations.length+invalid+1)+' / '+candidates.length});
        try{
          const report=await evaluateTrialChart(rules,{...settings,tasks,mode},row,retained.get(row)??await load(row));
          evaluations.push(report);
        }catch(e){issue=e.message;invalid++;}
      }
    }
    evaluations.sort((a,b)=>settings.strategy==='easy'&&a.results[0].joint&&b.results[0].joint?
      a.row.level-b.row.level||compareTrial(a.results[0],b.results[0]):compareTrial(a.results[0],b.results[0]));
    postMessage({report:{evaluations,pool,failed,invalid,issue,complete:settings.complete}});
  }catch(error){postMessage({error:error.message});}
};
