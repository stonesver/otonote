import {activeTrial,stageTrialTarget,trialTasks} from './trial-tasks.mjs';
import {availableTasks,completedLevels,readTrial,trialLevel,trialNames} from './trial-progress.mjs';
import {teamHref} from './team-center-navigation.mjs';
import {node} from './playlist-song-view.mjs';

export function bindStageTrials(host,params){
  const tables=host.rules.tables;
  if(!tables.TryMission?.length)return;
  const requested=Number(params.get('trialEvent'));
  const linked=Number(params.get('trialTask'));
  const eventId=requested||activeTrial(tables);
  const tasks=trialTasks(tables,eventId);
  if(!tasks.length)return;
  const bar=node('div',null,'tc-trial-return');
  const back=node('a','返回试炼计划','ui-btn-outline');
  back.href=teamHref('event',{params:{eventId,eventTask:'trial'}});
  const use=node('button',null,'ui-btn-soft');use.type='button';
  const record=node('a','记录本局结果','ui-btn-primary');
  const feedback=node('small');
  host.querySelector('.tc-play-header').after(bar);
  let current;
  function apply(){
    if(!current)return;
    host.targets[current.section]=current.target;
    host.q('target').value=current.target;
    host.querySelector('[data-stage-target="count"]').click();
  }
  function refresh(){
    bar.replaceChildren();
    if(requested)bar.append(back);
    let profile;
    try{profile=host.store.read();}catch{bar.hidden=!requested;return;}
    const stage=host.resolvedStage;
    const active=availableTasks(tasks,completedLevels(tasks,readTrial(profile,eventId)));
    current=eventId===activeTrial(tables)&&active.find(t=>(!linked||linked===t.id)&&stageTrialTarget(t,stage));
    bar.hidden=!requested&&!current;
    if(!current){
      if(requested){feedback.textContent='当前场次或进度与带入目标不匹配。';bar.append(feedback);}
      return;
    }
    const name=trialNames[current.group-1]+' '+trialLevel(current.level)+' ≥ '+current.target;
    if(host.countMode&&host.q('target').valueAsNumber===current.target){
      feedback.textContent='本期试炼 · '+name;
      record.href=teamHref('event',{params:{eventId,eventTask:'trial',recordTrial:current.id}});
      bar.append(feedback,record);
    }else{
      use.textContent='使用试炼目标 · '+name;
      bar.append(use);
    }
  }
  use.onclick=apply;
  host.refreshTrialTarget=refresh;
  refresh();
  if(linked&&current){
    const key=host.store.key+':trial-stage';
    let entry;
    try{
      entry=JSON.parse(sessionStorage.getItem(key));
      sessionStorage.removeItem(key);
    }catch{ /* The URL still supplies the target without session storage. */ }
    if(entry){
      const fields=host.q('form').elements;
      if(entry.release===host.rules.sourceReleaseId&&entry.eventId===eventId&&entry.task===linked&&String(entry.band)===fields.bandId.value){
        if(entry.reference){fields.cardScope.value='reference';host.refreshProfile();}
        if(entry.slots){
          host.trialTeam={id:'trial',name:'试炼带入队伍',draft:{slots:entry.slots}};
          host.refreshComparisonTeams();
          fields.lockFormation.checked=true;fields.comparisonTeam.value='trial';
        }
        if(!host.songs.length)host.q('all-songs').click();
      }
    }
    apply();
  }
}
