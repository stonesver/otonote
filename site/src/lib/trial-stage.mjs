import {activeTrial,stageTrialTarget,trialTasks} from './trial-tasks.mjs';
import {availableTasks,completedLevels,readTrial,trialLevel,trialNames} from './trial-progress.mjs';
import {readTeamNavigation,teamHref,teamReturnHash} from './team-center-navigation.mjs';
import {node} from './playlist-song-view.mjs';

export function bindStageTrials(host,params){
  const tables=host.rules.tables;
  if(!tables.TryMission?.length)return;
  const requested=Number(params.get('trialEvent'));
  const linked=params.get('trialTask');
  const ids=linked?linked.split(',').map(Number):[];
  const eventId=requested||activeTrial(tables);
  const tasks=trialTasks(tables,eventId);
  if(!tasks.length)return;
  const bar=node('div',null,'tc-trial-return');
  const back=node('a','返回试炼计划','ui-btn-outline');
  const saved=readTeamNavigation('event:ordinary');
  const selection=saved?.eventSelection;
  function trialHref(recordTrial){
    const url=new URL(teamHref('event',{params:{eventId,eventTask:'trial',recordTrial}}),location.href);
    if(selection?.task==='trial'&&selection.eventId===String(eventId)&&selection.release===host.rules.sourceReleaseId){
      url.hash=teamReturnHash(saved);
    }
    return url.href;
  }
  back.href=trialHref();
  const use=node('button',null,'ui-btn-soft');use.type='button';
  const record=node('a','记录本局结果','ui-btn-primary');
  const feedback=node('small');
  host.querySelector('.tc-play-header').after(bar);
  const trialButton=host.querySelector('[data-stage-target="trial"]');
  const rank=node('select',null,'ui-select');
  rank.setAttribute('aria-label','各段假定名次');
  let assumed=Number(params.get('trialRank'))||3;
  // Changing a rank reuses the current samples, unlike changing the stage.
  rank.oninput=event=>event.stopPropagation();
  rank.onchange=()=>{
    assumed=Number(rank.value);
    host.trialGoals.score.rank=assumed;
    if(host.report)host.renderResults();
  };
  function apply(){
    const {score,section}=host.trialGoals;
    if(score&&linked){trialButton.click();return;}
    host.targets[section.section]=section.target;
    host.querySelector('[data-stage-target="count"]').click();
  }
  function refresh(){
    bar.replaceChildren();
    if(requested)bar.append(back);
    let profile;
    try{profile=host.store.read();}catch{ /* No readable progress. */ }
    const stage=host.resolvedStage;
    const active=availableTasks(tasks,completedLevels(tasks,readTrial(profile,eventId)));
    const sameBand=!linked||!params.has('band')||params.get('band')===host.q('form').elements.bandId.value;
    const matches=sameBand&&eventId===activeTrial(tables)?active.filter(t=>(!linked||ids.includes(t.id))&&stageTrialTarget(t,stage)):[];
    const valid=matches.length>0&&(!linked||matches.length===ids.length);
    const section=matches.find(t=>t.section);
    const score=valid&&matches.find(t=>t.kind===123);
    trialButton.hidden=!score;
    const previous=host.trialGoals?.section;
    host.trialGoals=null;
    const expiredCount=linked&&!valid&&previous&&Number(host.targets[previous.section])===previous.target;
    if(expiredCount)delete host.targets[previous.section];
    if((!score&&host.trialMode)||(expiredCount&&host.countMode)){
      host.querySelector('[data-stage-target="competition"]').click();
      return;
    }
    bar.hidden=!requested&&!valid;
    if(!valid){
      if(requested){feedback.textContent='当前场次或进度与带入目标不匹配。';bar.append(feedback);}
      return;
    }
    const players=Number(host.q('form').elements.participantCount.value);
    const place=Math.min(players,Math.max(1,Math.trunc(assumed)));
    host.trialGoals={section,score:score&&{...score,rank:place}};
    if(linked&&score&&section&&!host.targets[section.section]){
      host.targets[section.section]=section.target;
      host.q('target').value=section.target;
    }
    const name=t=>trialNames[t.group-1]+' '+trialLevel(t.level)+' ≥ '+t.target.toLocaleString();
    const goals=host.trialMode?matches:section&&host.countMode&&host.q('target').valueAsNumber===section.target?[section]:[];
    if(goals.length){
      feedback.textContent='本期试炼 · '+goals.map(name).join(' ＋ ');
      record.href=trialHref(goals.map(t=>t.id).join(','));
      bar.append(feedback);
      if(host.trialMode){
        rank.replaceChildren(...Array.from({length:players},(_,i)=>new Option('各段假定第 '+(i+1)+' 名',String(i+1))));
        rank.value=String(place);
        bar.append(rank);
      }
      bar.append(record);
    }else if(linked||section){
      use.textContent='使用试炼目标 · '+(linked?matches:[section]).map(name).join(' ＋ ');
      bar.append(use);
    }
  }
  use.onclick=apply;
  host.refreshTrialTarget=refresh;
  refresh();
  if(linked&&host.trialGoals){
    // Restore a temporary setup only after checking the live stage and outstanding tasks.
    const restored=host.restoreStageSetup(params);
    if(restored){
      assumed=restored.rank??assumed;
      host.refreshProfile();
      host.syncStage();
      host.renderSongs();
      const mode=restored.trialMode?'trial':restored.countMode?'count':'competition';
      host.querySelector('[data-stage-target="'+mode+'"]').click();
      return;
    }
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
          host.trialTeam={band:entry.band,id:'trial',name:'试炼带入队伍',draft:{slots:entry.slots}};
          host.refreshComparisonTeams();
          fields.lockFormation.checked=true;fields.comparisonTeam.value='trial';
        }
        host.stageOptions.sync();
        if(!host.songs.length)host.q('all-songs').click();
      }
    }
    apply();
  }
}
