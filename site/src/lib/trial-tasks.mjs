const difficulties=['easy','normal','hard','expert'];
const names={99:'演出得分',123:'多人得分',156:'结束 LIFE',157:'判定限制',77:'FULL COMBO',158:'最大 COMBO',160:'单段 JUST',161:'单段激奏 COMBO',162:'单段 LUCK'};
const sectionType={160:3,161:1,162:2};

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
      difficulty,levelFloor:t._musicLevel,assistOff:t._isAssistDisallowed};
  }).sort((a,b)=>a.group-b.group||a.level-b.level);
}

export function trialCharts(data,task,chosen='all') {
  if(!task?.supported)return [];
  const tables=data.rules.tables;
  const trial=new Set((tables.TryMusic??[]).filter(row=>row._eventId===task.eventId).map(row=>'music-'+row._liveMusicId));
  const tracks=new Map(data.tracks.map(track=>[track.id,track]));
  const music=new Map(tables.LiveMusic.map(row=>['music-'+row._id,row]));
  return data.charts.flatMap(chart=>{
    const track=tracks.get(chart.trackId),song=music.get(chart.trackId);
    if(!track || !song || !chart.analysisDataUrl || (chosen!=='all' && chart.difficulty!==chosen))return [];
    if(task.difficulty && difficulties.indexOf(chart.difficulty)<difficulties.indexOf(task.difficulty))return [];
    if(task.levelFloor && !(chart.level>=task.levelFloor))return [];
    if(task.trialOnly && !trial.has(chart.trackId))return [];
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
