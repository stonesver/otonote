export const trialNames=['分数','LIFE','判定','整曲连击','激奏分数','JUST','激奏 COMBO','LUCK'];
export const trialLevel=n=>n==null?'未读取':!n?'未开始':n>10?'EX '+(n-10):'Lv.'+n;

function records(rows,id,convert){
  const seen=new Set();
  if(!Array.isArray(rows))throw Error('试炼记录格式错误');
  return rows.map(row=>{
    const value=row?.[id];
    if(!Number.isSafeInteger(value)||value<=0||seen.has(value))throw Error('试炼记录编号无效或重复');
    seen.add(value);
    return {[id]:value,...convert(row)};
  });
}
function integer(n){
  if(!Number.isSafeInteger(n)||n<0)throw Error('试炼数值无效');
  return n;
}
export function trialFields(value){
  if(value.trialEvents==null)return {};
  const trialEvents=records(value.trialEvents,'eventId',e=>({
    progresses:records(e.progresses,'tryType',r=>({level:integer(r.level)})),
    musicScores:records(e.musicScores,'tryMusicId',r=>({highScore:integer(r.highScore)})),
    ...(e.manual===true?{manual:true}:{})
  }));
  const at=Date.parse(value.trialReadAt??value.exportedAt);
  return {trialEvents,...(Number.isFinite(at)?{trialReadAt:new Date(at).toISOString()}:{})};
}
export function keepLocalTrialByDefault(next,previous){
  return !!previous?.trialEvents?.length&&!next.trialEvents?.some(e=>e.progresses.length||e.musicScores.length);
}

export function trialSummary(next,previous,en){
  const events=next.trialEvents??[];
  if(!events.length&&!previous?.trialEvents?.length)return '';
  const missing=keepLocalTrialByDefault(next,previous);
  const summary=events.map(e=>en?'Trial #'+e.eventId+' · '+e.progresses.length+' categories, '+e.musicScores.length+' scores':
    '试炼 #'+e.eventId+' · '+e.progresses.map(r=>(trialNames[r.tryType-1]??r.tryType)+' '+trialLevel(r.level)).join('、')+' · '+e.musicScores.length+' 首纪录');
  for(const event of events){
    const old=readTrial(previous,event.eventId);
    if(!old?.manual)continue;
    const changes=event.progresses.flatMap(p=>{
      const before=old.progresses.find(r=>r.tryType===p.tryType)?.level;
      if(before==null||before===p.level)return [];
      return [(en?'#'+p.tryType:trialNames[p.tryType-1])+' '+trialLevel(before)+' → '+trialLevel(p.level)];
    });
    if(changes.length)summary.push((en?'Local changes · ':'本地与同步差异 · ')+changes.join('、'));
  }
  if(previous?.trialEvents?.length)summary.push(!missing?
    (en?'Incoming progress replaces local trial records by default.':'默认用本次进度替换当前区服的试炼记录。'):
    (en?'No trial records found. Local progress is kept by default. Replacing will clear it.':'本次没有试炼记录，默认保留本地进度。选择替换会清空本地进度。'));
  return summary.join(' / ');
}

export function retainTrialRecords(incoming,local){
  if(!local?.trialEvents?.length)throw Error('本地试炼记录已变化，请重新导入。');
  const next={...incoming,trialEvents:local.trialEvents};
  if(local.trialReadAt)next.trialReadAt=local.trialReadAt;
  else delete next.trialReadAt;
  return next;
}

export function readTrial(profile,eventId){
  return profile?.trialEvents?.find(e=>e.eventId===eventId);
}
export function completedLevels(tasks,event){
  return [...new Set(tasks.map(t=>t.group))].map(group=>{
    const level=event?.progresses.find(p=>p.tryType===group)?.level;
    return {group,level:level===0||tasks.some(t=>t.group===group&&t.level===level)?level:null};
  });
}
export function availableTasks(tasks,levels){
  if(!levels.length||levels.some(p=>p.level==null))return [];
  const lowest=Math.min(...levels.map(p=>p.level));
  return tasks.filter(t=>t.level===levels.find(p=>p.group===t.group)?.level+1&&
    (t.level===1||lowest>=1)&&(!t.ex||lowest>=10));
}
// Synchronization can advance any number of levels. Keep outstanding choices
// by mission ID so a completed task never silently selects its successor.
export function pendingTrialSelection(opts,open){
  if(opts.how==='smart')return {how:'smart',ids:[]};
  const ids=open.filter(t=>opts.ids.includes(t.id)).map(t=>t.id);
  return opts.ids.length&&!ids.length?{how:'smart',ids:[],partitions:[],trackId:'',mode:'auto'}:{how:opts.how,ids};
}

export function trialSongProgress(tables,eventId,record){
  const songs=(tables.TryMusic??[]).filter(m=>m._eventId===eventId).map(song=>({
    trackId:'music-'+song._liveMusicId,
    score:record?.musicScores.find(s=>s.tryMusicId===song._id)?.highScore??null
  }));
  const total=songs.reduce((n,s)=>n+(s.score??0),0);
  const complete=!!songs.length&&songs.every(s=>s.score!=null);
  const goals=(tables.TryMusicTotalScoreReward??[]).filter(t=>t._eventId===eventId)
    .map(t=>t._totalScore).sort((a,b)=>a-b);
  const next=complete?goals.find(goal=>goal>total):undefined;
  return {songs,total,complete,next,highest:goals.at(-1)};
}

export function updateTrial(profile,eventId,progresses){
  const previous=readTrial(profile,eventId);
  return {...profile,trialEvents:[...(profile.trialEvents??[]).filter(e=>e.eventId!==eventId),
    {eventId,progresses,manual:true,musicScores:previous?.musicScores??[]}]};
}
export function validateLevels(tasks,levels){
  if(levels.some(p=>p.level==null))throw Error('请确认各类已完成等级。');
  const min=Math.min(...levels.map(p=>p.level));
  if(!min&&levels.some(p=>p.level>1))throw Error('全部完成 Lv.1 后才能继续。');
  if(min<10&&levels.some(p=>tasks.some(t=>t.group===p.group&&t.ex&&t.level===p.level)))throw Error('全部完成 Lv.10 后才开放 EX。');
}
export function recordTasks(tasks,levels,ids){
  const open=availableTasks(tasks,levels).filter(t=>ids.includes(t.id));
  if(!ids.length||open.length!==ids.length)throw Error('目标已变化，请重新确认进度。');
  return levels.map(({group,level})=>({tryType:group,level:level+Number(open.some(t=>t.group===group))}));
}
