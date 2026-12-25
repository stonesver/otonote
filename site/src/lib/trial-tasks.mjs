import {eventTimestamp} from './event-time.mjs';
export const difficulties=['easy','normal','hard','expert'];
const names={99:'演出得分',123:'多人得分',156:'结束 LIFE',157:'判定限制',77:'FULL COMBO',158:'最大 COMBO',160:'单段 JUST',161:'单段激奏 COMBO',162:'单段 LUCK'};
const sectionType={160:3,161:1,162:2};

export function activeTrial(tables,now=Date.now()){
  return tables.Event.find(event=>event._eventType===2&&
    eventTimestamp(event._startAt,'global')<=now&&now<=eventTimestamp(event._endAt,'global')&&
    tables.TryMission?.some(t=>t._eventId===event._id))?._id;
}

export const isGekisouGoal=task=>Boolean(task.section)||task.kind===123;

export function stageTrialTarget(task,stage){
  if(!task.supported||!isGekisouGoal(task)||task.band||task.trialOnly||task.levelFloor||task.difficulty||stage?.status!=='current')return false;
  const missions=stage.stage.missions;
  return [1,2,3].includes(missions[0])&&missions.every(m=>m===(task.section??missions[0]));
}

export function trialTasks(tables,eventId) {
  if(!tables.Event.some(e=>e._id===eventId&&e._eventType===2))return [];
  return (tables.TryMission??[]).filter(t=>t._eventId===eventId).map(t=>{
    const kind=t._missionType;
    const name=names[kind];
    const difficulty=t._useMusicDifficulty?difficulties[t._musicDifficulty]:null;
    const judgement={3:'GOOD',4:'GREAT'}[t._notesJudgement];
    const supported=Boolean(name && !t._value && !t._liveMusicType && Number.isInteger(t._achievementCount)
      && (!t._useMusicDifficulty || difficulty) && (kind!==157 || judgement));
    const condition=kind===77?name:kind===157?`${judgement??'未知判定'} 及以下 ≤ ${t._achievementCount}`:`${name} ≥ ${t._achievementCount}`;
    return {id:t._id,eventId,group:t._tryType,level:t._level,ex:t._isEx,kind,supported,
      label:supported?condition:'该任务条件尚未核实',target:t._achievementCount,
      section:sectionType[kind]??null,trialOnly:t._isTryMusicOnly,band:t._bandId,
      judgement:t._notesJudgement,difficulty,levelFloor:t._musicLevel,assistOff:t._isAssistDisallowed};
  }).sort((a,b)=>a.group-b.group||a.level-b.level);
}

export function trialCharts(data,task,chosen='all',mode=null,now=Date.now()) {
  if(!task?.supported||mode&&(task.trialOnly&&mode!=='trial'||(task.section||task.kind===123)&&mode!=='gekisou'))return [];
  const tables=data.rules.tables;
  const trial=new Set((tables.TryMusic??[]).filter(row=>row._eventId===task.eventId).map(row=>'music-'+row._liveMusicId));
  const tracks=new Map(data.tracks.map(track=>[track.id,track]));
  const music=new Map(tables.LiveMusic.map(row=>['music-'+row._id,row]));
  return data.charts.flatMap(chart=>{
    const track=tracks.get(chart.trackId),song=music.get(chart.trackId);
    if(!track || !song || !chart.analysisDataUrl || (chosen!=='all' && chart.difficulty!==chosen))return [];
    if(task.difficulty && difficulties.indexOf(chart.difficulty)<difficulties.indexOf(task.difficulty))return [];
    if(task.levelFloor && !(chart.level>=task.levelFloor))return [];
    if((mode==='trial'||task.trialOnly)&&!trial.has(chart.trackId))return [];
    if(mode!=='trial'&&!task.trialOnly&&eventTimestamp(song._startAt||track.startAt,'global')>now)return [];
    if(task.kind===158&&chart.fullComboCount!=null&&chart.fullComboCount<task.target)return [];
    if(task.band && !track.bandIds?.includes('band-'+task.band))return [];
    const sections=[1,2,3].filter(i=>song['_gekisouMission'+i]===task.section);
    if(task.section&&!sections.length)return [];
    return [{...chart,title:track.title,sections}];
  });
}

export function mostNotes(timeline,sections) {
  let best=null;
  for(const index of sections){
    const range=timeline.gekisouRanges[index-1];
    if(!range)throw Error('缺少对应的激奏区间');
    const notes=timeline.events.filter(e=>e.timeMs>=range.startMs&&e.timeMs<=range.endMs).length;
    if(!best||notes>best.notes)best={index,notes};
  }
  return best;
}

// One bit per current category. A plan never advances two levels of a category.
export function planTrials(data,tasks,{mode='auto',strategy='stable',allowed=difficulties,trackId='',cap=Infinity,partitions=[]}={}){
  const modes=mode==='auto'?['ordinary','trial','gekisou']:[mode];
  const partition=new Map(partitions.flatMap((ids,i)=>ids.map(id=>[id,i])));
  const options=[];
  let available=0;
  for(const live of modes){
    const pool=new Map();
    tasks.forEach((task,i)=>{
      for(const chart of trialCharts(data,task,'all',live)){
        if(!allowed.includes(chart.difficulty)||trackId&&trackId!==chart.trackId||chart.level>cap)continue;
        const entry=pool.get(chart.id)??{...chart,mask:0,segments:{}};
        entry.mask|=1<<i;
        entry.segments[task.id]=chart.sections;
        pool.set(chart.id,entry);
      }
    });
    for(let mask=1;mask<1<<tasks.length;mask++){
      const selected=tasks.filter((_,i)=>mask&(1<<i));
      if(partition.size&&selected.some(t=>partition.get(t.id)!==partition.get(selected[0].id)))continue;
      if(live==='trial'&&mode==='auto'&&!selected.some(t=>t.trialOnly))continue;
      if(live==='gekisou'&&mode==='auto'&&!selected.some(t=>t.section||t.kind===123))continue;
      const charts=[...pool.values()].filter(c=>(c.mask&mask)===mask)
        .sort((a,b)=>a.level-b.level||a.id.localeCompare(b.id));
      if(!charts.length)continue;
      // Prefer fewer runs. For equal-sized plans, 'together' concentrates
      // compatible tasks into larger groups. The total discount is below 1.
      const cost=strategy==='easy'?1+charts[0].level/10:
        strategy==='together'?1-(selected.length/(tasks.length+1))**2:1;
      available|=mask;
      options.push({mask,mode:live,tasks:selected,charts,cost});
    }
  }
  const groups=minimumGroups(options,available);
  return {groups:groups.sort((a,b)=>a.tasks[0].group-b.tasks[0].group),
    blocked:tasks.filter((_,i)=>!(available&(1<<i)))};
}

function minimumGroups(options,available){
  const plans=new Map([[0,{cost:0,groups:[]}]]);
  for(let mask=1;mask<=available;mask++){
    for(const item of options){
      if((item.mask&mask)!==item.mask)continue;
      const rest=plans.get(mask^item.mask);
      if(rest&&(!plans.has(mask)||plans.get(mask).cost>item.cost+rest.cost))
        plans.set(mask,{cost:item.cost+rest.cost,groups:[item,...rest.groups]});
    }
  }
  return plans.get(available)?.groups??[];
}

// A subset counts only when one team on one chart cleared it in a single run.
// Never combine different teams' successes into a higher sample count.
export function splitTrialGroup(tasks,evaluations){
  const all=(1<<tasks.length)-1;
  const subsets=new Map();
  for(const chart of evaluations)for(const result of chart.results){
    if(!result.rounds)continue;
    const hits=new Map();
    for(const round of result.rounds){
      if(!round.cleared)continue;
      const passed=tasks.reduce((mask,t,i)=>round.missed.includes(t.id)?mask:mask|(1<<i),0);
      if(passed===all)return [];
      for(let mask=passed;mask;mask=(mask-1)&passed)hits.set(mask,(hits.get(mask)??0)+1);
    }
    for(const [mask,count] of hits){
      if(count>(subsets.get(mask)?.count??0))subsets.set(mask,{mask,count,total:result.rounds.length});
    }
  }
  // Reopen the individual chart pools for goals that never passed together.
  tasks.forEach((_,i)=>{
    const mask=1<<i;
    if(!subsets.has(mask))subsets.set(mask,{mask,count:0,total:0});
  });
  const choices=[...subsets.values()].map(item=>({...item,
    tasks:tasks.filter((_,i)=>item.mask&(1<<i)),
    cost:tasks.length+1-(item.total?item.count/item.total:0)}));
  return minimumGroups(choices,all).sort((a,b)=>b.count-a.count||a.tasks[0].group-b.tasks[0].group);
}

export function taskValue(task,sample){
  const p=sample.performance;
  switch(task.kind){
    case 99:return sample.expectedScore??sample.score??null;
    case 123:return sample.score??null;
    case 156:return p.life;
    case 157:return Object.entries(p.judgementCounts).reduce((sum,[key,value])=>sum+(+key<=task.judgement?value:0),0);
    case 77:return Number(p.fullCombo);
    case 158:return p.maxCombo;
    case 160:case 161:case 162:{
      const sections=sample.sections.filter(s=>s.missionType===task.section);
      const field={160:'just',161:'maxCombo',162:'luckPoints'}[task.kind];
      return sections.length?Math.max(...sections.map(s=>s[field])):null;
    }
    default:return null;
  }
}

export function summarizeTrials(tasks,samples){
  const values=tasks.map(()=>[]);
  let joint=0,passed=0,shortfall=0,margin=0,closestShortfall=Infinity;
  for(const sample of samples){
    let all=true,roundShortfall=0;
    tasks.forEach((task,i)=>{
      const value=taskValue(task,sample);
      if(!Number.isFinite(value))throw Error('当前演出不能核实该任务条件。');
      const met=sample.performance.life>0&&(task.kind===157?value<=task.target:value>=task.target);
      const difference=(task.kind===157?task.target-value:value-task.target)/Math.max(1,task.target);
      // Do not let excess LIFE or points erase a missed condition.
      roundShortfall+=sample.performance.life>0?Math.max(0,-difference):1;
      margin+=met?Math.min(1,difference):0;
      values[i].push({value,met});
      passed+=Number(met);
      all&&=met;
    });
    joint+=Number(all);
    shortfall+=roundShortfall;
    closestShortfall=Math.min(closestShortfall,roundShortfall);
  }
  const metrics=values.map((rows,i)=>({id:tasks[i].id,met:rows.filter(r=>r.met).length,
    best:(tasks[i].kind===157?Math.min:Math.max)(...rows.map(r=>r.value))}));
  const life=tasks.some(t=>t.kind===156),score=tasks.some(t=>t.kind===123||t.kind===99);
  const rounds=samples.map((s,i)=>({cleared:s.performance.life>0,
    ...(score?{score:s.expectedScore??s.score}:{}),
    sections:Object.fromEntries(tasks.flatMap((t,j)=>t.section?[[t.id,values[j][i].value]]:[])),
    ...(life?{life:s.performance.life,lowestLife:s.performance.lowestLife}:{}),
    missed:tasks.filter((_,j)=>!values[j][i].met).map(t=>t.id)}));
  return {count:samples.length,joint,passed,shortfall,closestShortfall,margin,metrics,rounds};
}
