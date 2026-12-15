import {mountFixedSettings,mountRankSummary} from './team-settings.mjs';
import {teamHref,repairTeamHref} from './team-center-navigation.mjs';
import {readGekisouControls} from './gekisou-opponent-inputs.mjs';
import {hasApTimingInstructions} from './ap-timing-presentation.mjs';
import {createCalculationScopeControl} from './calculation-scope-ui.mjs';
import {withAPScoreThresholds,scoreThresholds} from './ap-grade.mjs';
import {activationRows,playbackDuration} from './skill-activation-model.mjs';
import {createWorkbenchDialog} from './workbench-dialog.mjs';
import {createCalculationProgress} from './calculation-progress.mjs';
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
const fmt=n=>Number.isFinite(n)?Math.round(n).toLocaleString('zh-CN'):'—';
const grade=n=>['D','C','B','A','S','SS'][n-2]??'—';
/** Single chart estimates use the current roster. The center owns batch calculations. */
export function setupScoreWorkbenchView(host,{main,aside,conditionBody,current,context,accountButton,tags,adjust}){
 const en=document.documentElement.lang==='en';
 const q=s=>host.querySelector(s),single=q('.score-output'),tabs=el('div',null,'task-subtabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','估分任务');current.before(tabs);
 const singleTab=el('button',en?'Single chart':'单曲估分'),songsTab=el('button',en?'Compare songs':'队伍选曲');singleTab.type=songsTab.type='button';tabs.append(singleTab,songsTab);
 tabs.className='tc-range-tabs';
 const bonus=accountButton.closest('.task-condition-group');
 const team=el('section',null,'task-condition-group');team.append(el('h3','用于计算的队伍'),el('p','使用上方编成与此次养成。','task-input-note'));const edit=el('button','编辑当前配对');edit.type='button';edit.dataset.openTeamWorkspace='editor';team.append(edit,accountButton);conditionBody.prepend(team);bonus.remove();
 const range=el('section');range.hidden=true;
 const title=el('strong'),caption=el('small'),run=el('button','重新估分'),cancel=el('button','停止');run.type=cancel.type='button';run.classList.add('event-primary');cancel.hidden=true;
 const status=el('p');status.setAttribute('role','status');
 const summary=q('.scoring-research-summary');summary.classList.add('task-single-summary');q('[data-scoring-input-status]')?.closest('div')?.setAttribute('hidden','');summary.querySelector('.tool-status')?.remove();
 const score=q('[data-song-score]').closest('div');score.classList.add('task-single-score');score.querySelector('dt').textContent='平均估计分数';const limits=el('div',null,'task-score-limits');score.append(limits);
 const preview=el('div',null,'task-skill-preview');summary.after(preview);
 const detailPanel=createWorkbenchDialog(host,'计分明细');detailPanel.body.append(q('[data-song-score-details]'));const detailButton=el('button','计分明细');detailButton.type='button';detailButton.addEventListener('click',()=>detailPanel.open());
 const actions=el('div',null,'task-score-actions'),toSongs=el('button','这支队伍选曲');toSongs.type='button';toSongs.addEventListener('click',openBatch);actions.append(toSongs,q('[data-event-efficiency-link]'));const detailActions=el('div',null,'task-score-detail-actions');detailActions.append(q('[data-skill-activation]'),detailButton);single.append(actions,detailActions);
 // Redundant legacy shortcuts no longer occupy the roster heading.
 for(const links of current.querySelectorAll('.calculator-links'))if(links.querySelector('a[href="#song-result"]'))links.hidden=true;
 const rail=el('aside',null,'ds-condition-rail'),setup=el('section',null,'ui-sheet'),fields=el('section');
 aside.hidden=true;tags.hidden=true;main.before(rail);rail.append(setup);
 context.querySelector('header')?.remove();context.classList.remove('task-context-bar');
 const profile=q('[data-score-performance-profile]');profile.hidden=false;profile.closest('label').querySelector('.tool-options')?.setAttribute('hidden','');
 fields.append(q('[data-scoring-mode]').closest('label'),profile.closest('label'),range);
 const setupActions=el('div');adjust.textContent='高级设置';
 const repair=el('button',en?'Re-pair cards':'重新配对这十张');
 repair.type='button';
 repair.addEventListener('click',()=>location.assign(repairTeamHref(host.draft,q('[data-scoring-mode]').value)));
 setupActions.append(repair);
 const lineup=el('section');
 const showSettings=mountFixedSettings(host,{sheet:setup,goal:fields,music:context,team:lineup,tabs,footer:setupActions,account:accountButton});
 const updateRanks=mountRankSummary(host,fields,adjust);
 main.prepend(summary,current);single.prepend(preview);
 const resultTabs=el('nav',null,'tc-result-nav');
 const estimate=el('button',en?'Score':'单曲估分'),analysis=el('button',en?'Analysis':'详细分析');
 estimate.type=analysis.type='button';resultTabs.append(estimate,analysis);
 const switchView=details=>{
   main.toggleAttribute('data-analysis',details);
   estimate.setAttribute('aria-pressed',String(!details));
   analysis.setAttribute('aria-pressed',String(details));
 };
 estimate.addEventListener('click',()=>switchView(false));
 analysis.addEventListener('click',()=>switchView(true));
 switchView(false);main.prepend(resultTabs);
 host.classList.add('score-builder-view');
 const dock=el('footer',null,'event-action-dock score-action-dock'),dockCopy=el('div',null,'event-action-copy'),dockActions=el('div',null,'event-dock-actions'),calculation=el('section',null,'event-calculation');
 calculation.setAttribute('aria-label','计算状态');calculation.setAttribute('role','status');status.hidden=true;calculation.append(status);
 const feedback=createCalculationProgress(status,'score');
 dockCopy.append(title,caption);dockActions.append(adjust,run,cancel);dock.append(calculation,dockCopy,dockActions);host.append(dock);
 const conditionSummary=el('section',null,'event-condition-summary score-condition-summary'),conditionText=el('span'),modify=el('button','修改条件');modify.type='button';conditionSummary.append(conditionText,modify);main.closest('.task-workbench-shell').before(conditionSummary);
 let state={state:'setup',label:'更换条件后自动估分',collapsed:false};
 let expanded=false;
 function updateDock(){
  const running=state.state==='running';
  const needsSong=!host.draft.selectedSongId||!host.draft.selectedDifficulty;
  const incomplete=needsSong||repair.disabled;
  rail.hidden=state.collapsed&&!expanded&&!incomplete;conditionSummary.hidden=!state.collapsed||incomplete;
  showSettings(!rail.hidden);
  updateRanks();
  resultTabs.hidden=!rail.hidden;
  main.toggleAttribute('data-scored',rail.hidden);
  if(!rail.hidden)switchView(false);
  if(rail.hidden && current.parentElement!==main)summary.after(current);
  if(!rail.hidden && current.parentElement!==lineup)lineup.append(current);
  main.hidden=incomplete;
  host.toggleAttribute('data-needs-input',incomplete);
  modify.textContent=expanded?'收起条件':'修改条件';modify.setAttribute('aria-expanded',String(!rail.hidden));
  conditionText.textContent=`${host.data.tracks.find(t=>t.id===host.draft.selectedSongId)?.title??'单曲估分'} · ${host.draft.selectedDifficulty?.toUpperCase()??'未选谱面'}`;
  if(incomplete){
    title.textContent=en?(needsSong?'Select a chart':'Select five pairs'):(needsSong?'先选择歌曲和难度':'请选择五组成员和留影');
    caption.textContent=en?'Auto score when ready':'条件齐全后自动估分';
  }
  run.textContent=en?(incomplete?(needsSong?'Song':'Team'):'Recalculate'):(incomplete?(needsSong?'选择歌曲':'选择队伍'):'重新估分');
  calculation.hidden=state.state==='setup'||state.state==='complete'||incomplete;if(!calculation.hidden)feedback.update(state);else feedback.reset();
  run.hidden=false;run.disabled=running;cancel.hidden=!running;
  single.setAttribute('aria-busy',String(running));
 }
 function updateCalculation(update){
  if(update.state==='running'&&state.state!=='running')expanded=false;
  state={...update,collapsed:update.state==='running'||state.collapsed};updateDock();
 }
 modify.addEventListener('click',()=>{expanded=!expanded;updateDock();});
 const dockObserver=new ResizeObserver(()=>host.style.setProperty('--event-dock-height',`${dock.getBoundingClientRect().height}px`));dockObserver.observe(dock);
 singleTab.setAttribute('aria-pressed','true');songsTab.setAttribute('aria-pressed','false');
 songsTab.addEventListener('click',openBatch);
 function openBatch() {
   const link=el('a');
   const params={};
   if(q('[data-scoring-mode]').value==='gekisou'){
    try {
     params.scoreMode='gekisou';
     params.gekisouScenario=JSON.stringify(readGekisouControls(host));
    } catch(error) {updateCalculation({state:'error',label:error.message});return;}
   } else if(host.draft.modifiers.performanceScenario?.profile==='ap_timing'){
    params.apBasis='ap_timing';
   }
   link.href=teamHref('batch',{draft:host.draft,params});
   calculationScope.carry(link);
   location.assign(link.href);
 }
 function refresh(){
  repair.disabled=host.draft.slots.some(s=>!s.memberCardId||!s.supportCardId);
  calculationScope.refresh();host.dataset.scoreView='single';
  title.textContent='当前条件下的单曲估分';caption.textContent='更换队伍、谱面或发挥后，自动重新计算';
  const track=host.data.tracks.find(t=>t.id===host.draft.selectedSongId),resultTitle=q('[data-score-result-title]');resultTitle.textContent=track?`${track.title} · ${host.draft.selectedDifficulty?.toUpperCase()??''}`:'选择谱面，查看单曲结果';updateDock();
 }
 const calculationScope=createCalculationScopeControl({host,mount:range,data:host.data,toolKey:'score',getFilters:()=>({}),onChange:()=>refresh()});
 host.calculationScope=calculationScope;
 const carry=event=>{const link=event.target.closest?.('a[href]');if(link?.href.includes('/tools/event-efficiency/'))calculationScope.carry(link);};host.addEventListener('click',carry);
 run.addEventListener('click',()=>{
  if(!host.draft.selectedSongId||!host.draft.selectedDifficulty)context.querySelector('.task-song-entry').click();
  else if(repair.disabled)current.querySelector('[data-open-team-workspace=teams]').click();
  else host.refreshInput();
 });
 cancel.addEventListener('click',()=>host.stopScoreCalculation());
 function renderResult(result){
  limits.replaceChildren();preview.replaceChildren();if(!result){return;}
  let scoreLabel=result.performance?'本次回放估计分数':'平均估计分数';if(q('[data-scoring-mode]').value==='ordinary')try{const lines=scoreThresholds(withAPScoreThresholds(host.data.formalRules,host.data.tracks),Number(host.draft.selectedSongId?.split('-').at(-1)));scoreLabel+=` · ${grade(Math.max(...lines.filter(r=>result.expectedScore>=r.score).map(r=>r.rank)))} 档`;}catch{/* Keep the score visible when this release has no grade thresholds. */}score.querySelector('dt').textContent=scoreLabel;
  if(result.apTimingPlan){score.querySelector('dt').textContent=hasApTimingInstructions(result.apTimingPlan)?'微操预计分':'正拍预计分';limits.append(el('span',`已检查最低 ${fmt(result.minimumScore)} · 最高 ${fmt(result.maximumScore)}`));if(hasApTimingInstructions(result.apTimingPlan))limits.append(el('span','60 / 120 帧通用'));}
  else limits.append(el('span',`最低 ${fmt(result.minimumScore)}`),el('span',`最高 ${fmt(result.maximumScore)}`));
  const playback=result.skillPlayback,variant=playback?.variants?.[0];if(variant){const duration=playbackDuration(playback,variant),track=el('div',null,'task-skill-mini-track');for(const r of activationRows(playback,variant)){const bar=el('i');bar.style.left=`${r.startMs/duration*100}%`;bar.style.width=`${Math.max(1,(r.endMs-r.startMs)/duration*100)}%`;bar.title=`位置 ${r.slotIndex+1} · ${(r.startMs/1000).toFixed(1)}–${(r.endMs/1000).toFixed(1)} s`;track.append(bar);}preview.append(el('span','0:00'),track,el('span',`${Math.floor(duration/60000)}:${String(Math.floor(duration/1000)%60).padStart(2,'0')}`),el('small',result.apTimingPlan?'本方案的技能顺序与发动时间。':'一次实际技能顺序的发动窗口；平均分来自多种顺序。'));}
  refresh();
 }
 refresh();return {refresh,renderResult,updateSingle:updateCalculation,destroy(){feedback.destroy();host.removeEventListener('click',carry);calculationScope.destroy();delete host.calculationScope;dockObserver.disconnect();dock.remove();conditionSummary.remove();host.style.removeProperty('--event-dock-height');detailPanel.close();detailPanel.dialog.remove();}};
}
