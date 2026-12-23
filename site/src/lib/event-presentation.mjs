import {eventScoreSongs} from './scoring-rules/event-efficiency.mjs';
import {eventTimestamp,eventCountdown,formatEventTime,eventTimeLabel} from './event-time.mjs';
import {currentServerContext} from './game-servers.mjs';
import {heading,mountRange} from './team-settings.mjs';
import {createTeamSearchPlaceholder} from './team-search-placeholder.mjs';
import {selectedOptionText} from './tool-quick-options.mjs';
import {enhanceNumericInputs} from './workbench-dialog.mjs';

export function eventPresentationState({running=false,hasResults=false,feedbackState,quick=false}={}) {
 if(quick)return 'quick';
 if(running)return 'running';
 if(feedbackState==='error')return 'error';
 if(feedbackState==='stopped')return 'stopped';
 if(hasResults)return 'results';
 return feedbackState==='complete'?'empty':'setup';
}

// Calculation progress changes several times a second. Keep the attribute image
// mounted so a browser need not revalidate it on every progress notification.
export function updateEventSummary(container,icon,labels) {
 const doc=container.ownerDocument;
 while(container.childElementCount>labels.length)container.lastElementChild.remove();
 for(const [i,label] of labels.entries()){
  let segment=container.children[i];
  if(!segment){
   segment=doc.createElement('span');
   segment.append(doc.createTextNode(''));
   container.append(segment);
  }
  if(i===0){
   const image=segment.firstElementChild;
   if(!icon)image?.remove();
   else if(image?.getAttribute('src')!==icon){
    const next=doc.createElement('img');next.loading='lazy';next.alt='';next.src=icon;
    if(image)image.replaceWith(next);else segment.prepend(next);
   }
  }
  if(segment.lastChild.data!==label)segment.lastChild.data=label;
 }
}

/** Unified collapsible two-column paper setup card + frosted floating dock; controllers own values. */
export function setupEventPresentation(host,{main,aside,conditionBody,context,adjust,primary,manual,challengeConditions,rushSongs,reference,tags,empty,instant,continuation,updateRushSelection}) {
 const q=s=>host.querySelector(s), el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
 const svgIcon=(d,viewBox='0 0 16 16',circles=[])=>{const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox',viewBox);svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.6');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');const p=document.createElementNS('http://www.w3.org/2000/svg','path');p.setAttribute('d',d);svg.append(p);for(const [cx,cy,r] of circles){const c=document.createElementNS('http://www.w3.org/2000/svg','circle');c.setAttribute('cx',String(cx));c.setAttribute('cy',String(cy));c.setAttribute('r',String(r));svg.append(c);}return svg;};
 const button=(text,cls)=>{const n=el('button',text,cls);n.type='button';return n;};
 const set=(n,text)=>{if(n.textContent!==text)n.textContent=text;};
 const events=new AbortController(),on=(n,event,fn)=>n.addEventListener(event,fn,{signal:events.signal});
 host.classList.add('event-simple-view');
 aside.hidden=true;tags.hidden=true;
 const activity=conditionBody.firstElementChild;activity.querySelector('h3').hidden=true;q('[data-mode-hint]').hidden=true;

 const rail=el('aside',null,'event-setup-rail');rail.setAttribute('aria-label','计算条件');main.before(rail);
 const setup=el('section',null,'event-default-setup ui-sheet');setup.id='event-default-conditions';rail.append(setup);

 const banner=el('header',null,'tc-play-header ui-sheet'),bannerLead=el('div',null,'tc-play-banner'),bonusRibbon=el('div',null,'event-bonus-ribbon');
 const cover=el('img',null,'tc-event-art'),logo=el('img',null,'tc-event-logo'),eventName=el('h2'),eventType=el('span');
 logo.loading='lazy';
 for (const image of [cover,logo]) {
  image.alt='';image.hidden=true;
  on(image,'error',()=>{image.hidden=true;});
 }
 const field=s=>q(s).closest('label');
 const eventSelect=q('[data-event]');
 const eventField=field('[data-event]');
 // Enrich event selector with status tags & compact status filter pills
 const {region}=currentServerContext();
 const schedule=el('p',null,'tc-event-time');
 schedule.title=eventTimeLabel(region);
 const now=Date.now();
 const allEventOptions=[...eventSelect.options].map(opt=>{
  const ev=(host.data.rules?.tables?.Event??[]).find(e=>String(e._id)===opt.value);
  const start=ev?._startAt,end=ev?._endAt;
  const status=eventCountdown(eventTimestamp(start,region),eventTimestamp(end,region),now).state;
  const badge={active:'进行中',upcoming:'预告',ended:'已结束'}[status];
  if(badge)opt.label=`[${badge}] ${opt.textContent}`;
  const time=badge?`${badge} · ${formatEventTime(start,region)} – ${formatEventTime(end,region)}`:'';
  return {option:opt,status,time};
 });
 const eventFilterRow=el('div',null,'event-status-filter');
 const filterButtons=[['all','全部'],['active','进行中'],['upcoming','预告'],['ended','已结束']].map(([key,label])=>{
  const btn=button(label,'event-filter-pill');
  btn.setAttribute('aria-pressed',String(key==='all'));
  btn.disabled=key!=='all'&&!allEventOptions.some(item=>item.status===key);
  on(btn,'click',()=>{
   filterButtons.forEach(([k,b])=>b.setAttribute('aria-pressed',String(k===key)));
   const prevVal=eventSelect.value;
   const list=allEventOptions.filter(item=>key==='all'||item.status===key);
   eventSelect.replaceChildren(...list.map(item=>item.option));
   if(list.some(item=>item.option.value===prevVal))eventSelect.value=prevVal;
   else eventSelect.dispatchEvent(new Event('change',{bubbles:true}));
  });
  eventFilterRow.append(btn);
  return [key,btn];
 });
 eventField.className='tc-switch';
 eventField.replaceChildren(eventType,document.createTextNode(' ⇄ 切换活动'),eventSelect);
 const eventTools=el('div',null,'tc-event-tools'),eventTitle=el('div',null,'tc-event-title');
 eventTools.append(eventField);
 eventTitle.append(eventName);
 bannerLead.append(cover,logo,eventTools,eventTitle,schedule);
 const eventInfo=el('details',null,'tc-event-info'),infoLabel=el('summary','活动筛选与加成');
 eventInfo.append(infoLabel,eventFilterRow,bonusRibbon);

 const poolRow=el('div',null,'event-pool-readiness'),poolIcon=svgIcon('M2.5 4.5A1.5 1.5 0 0 1 4 3h8a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5v-7ZM5 6.5h6M5 9.5h4');
 const poolValue=el('strong'),poolWarn=el('span',null,'event-pool-warn');
 poolWarn.append(svgIcon('M8 2.5 14 13H2L8 2.5ZM8 6.5v3M8 11.2h.01'));
 const useCurrent=button('用当前队伍','ui-btn-soft');
 poolRow.append(poolIcon,poolValue,poolWarn,useCurrent);
 on(useCurrent,'click',()=>{const target=host.dataset.task==='challenge'?q('[data-challenge-opt-scope]'):q('[data-pool]');target.value='selected';target.dispatchEvent(new Event('input',{bubbles:true}));target.dispatchEvent(new Event('change',{bubbles:true}));});
 const accountButton=q('.task-account-entry');
 if(accountButton){
  accountButton.classList.add('event-banner-account-btn');
 }
 const collapseBtn=button(null,'event-collapse-btn ui-btn-ghost');collapseBtn.setAttribute('aria-controls',setup.id);
 collapseBtn.append(svgIcon('m4 10 4-4 4 4'),el('span','收起'));

 // Two-column setup body inside paper card
 const columns=el('div',null,'event-setup-columns'),colLeft=el('div',null,'event-col-left'),colRight=el('div',null,'event-col-right');
 const fields=el('div',null,'event-default-fields'),common=el('div',null,'event-common-fields'),team=el('div',null,'event-team-fields'),quick=el('div',null,'event-quick-fields'),rush=el('div',null,'event-rush-fields');
 common.append(field('[data-mode]'),field('[data-boost]'),field('[data-cost]'));
 team.append(field('[data-yield-goal]'),field('[data-yield-budget]'));
 quick.append(field('[data-manual-bonus]'),field('[data-manual-point-bonus]'),field('[data-rank]'));
 rush.append(field('[data-challenge-opt-objective]'));
 fields.append(common,team,quick,rush);

 // Extra team settings: collapsible card bands, reward options, account button
 const teamExtra=el('div',null,'event-team-extra');
 const cardBandFold=el('details',null,'event-subfold ui-subfold'),cardBandSummary=el('summary',null,'event-subfold-summary');
 cardBandSummary.append(el('span','成员与留影乐队限制'),el('small','不限'));
 cardBandFold.append(cardBandSummary,q('[data-yield-card-bands]'));
 const yieldExtras=el('div',null,'event-extras-row');
 const yieldRewards=q('.task-event-primary > .task-event-reward-options');
 const advHelp=q('.task-event-planning-group > .task-event-advanced');
 if(yieldRewards)yieldExtras.append(yieldRewards);
 if(advHelp)yieldExtras.append(advHelp);
 teamExtra.append(cardBandFold,yieldExtras);

 const rushRewardsEl=challengeConditions.querySelector('.task-event-reward-options'),rushAdvHelp=challengeConditions.querySelector('.task-event-advanced');
 const rushExtras=el('div',null,'event-rush-extra'),rushExtrasRow=el('div',null,'event-extras-row');
 if(rushRewardsEl)rushExtrasRow.append(rushRewardsEl);
 if(rushAdvHelp)rushExtrasRow.append(rushAdvHelp);
 rushExtras.append(rushExtrasRow);

 const quickError=el('p',null,'event-input-error');quickError.setAttribute('role','status');
 const planHeader=el('header',null,'tc-plan-heading'),goalTitle=heading('goal','刷取计划');
 planHeader.append(goalTitle);
 colLeft.append(planHeader,fields,quickError);

 // Keep score and roster settings in the plan. Both song pools share the song column.
 const filters=el('details',null,'task-condition-group event-song-filters-group'),filtersHeading=el('summary','等级、乐队与属性筛选');
 filters.append(filtersHeading,field('[data-yield-level]'),q('[data-yield-song-filters]'));
 context.querySelector('.task-event-song-footer').hidden=true;
 const sharedScope=q('[data-event-calculation-scope]');
 const continuationFold=el('details',null,'event-subfold ui-subfold tc-phase'),continuationSummary=el('summary',null,'event-subfold-summary');
 const phaseFields=el('div',null,'event-default-fields');
 phaseFields.append(field('[data-yield-stages]'),field('[data-yield-starting]'),field('[data-yield-basis]'));
 const phaseAction=el('span',null,'tc-phase-action');
 phaseAction.append(el('span','展开'),el('span','收起'),svgIcon('m4 6 4 4 4-4'));
 continuationSummary.append(el('span','判档与后续挑战'),el('small'),phaseAction);
 continuationFold.append(continuationSummary,phaseFields,continuation);
 colLeft.append(continuationFold);
 challengeConditions.classList.add('event-rush-options');
 context.querySelector('header h2').replaceWith(heading('song','歌曲'));
 rushSongs.querySelector('h2').replaceWith(heading('song','本期活动曲'));
 const challengeSongs=el('section',null,'tc-follow-songs');
 const challengeHeader=el('header'),challengeCount=el('small');
 challengeCount.setAttribute('role','status');
 const customRange=continuation.querySelector('[data-yield-custom-range]');
 challengeHeader.append(el('h3','后续挑战曲'),challengeCount,customRange.closest('label'));
 const choices=el('div',null,'tc-follow-tracks');
 choices.setAttribute('role','group');choices.setAttribute('aria-label','本期挑战曲多选');
 const rangeOptions=el('div',null,'tc-follow-playlist'),rangeLabel=button('歌单筛选','tc-follow-edit');
 rangeOptions.id='tc-follow-playlist';
 rangeLabel.setAttribute('aria-controls',rangeOptions.id);
 function expandPlaylist(open){
   rangeOptions.hidden=!open;
   rangeLabel.setAttribute('aria-expanded',String(open));
 }
 on(rangeLabel,'click',()=>expandPlaylist(rangeOptions.hidden));
 const scopeRoot=continuation.querySelector('.calculation-scope'),challengeScope=scopeRoot.playlistController;
 rangeOptions.append(scopeRoot);
 const challengeDifficulty=continuation.querySelector('[data-yield-challenge-difficulty]').closest('label');
 const challengeLevel=continuation.querySelector('[data-yield-challenge-level]').closest('label');
 challengeDifficulty.firstChild.textContent='可打难度';
 challengeLevel.firstChild.textContent='最高谱面等级';
 challengeSongs.append(challengeHeader,choices,challengeDifficulty,challengeLevel,rangeLabel,rangeOptions);
 colRight.append(context,...(sharedScope?[sharedScope]:[]),filters,challengeSongs,rushSongs);
 let songsEvent;
 function refreshChallengeSongs(){
   const eventId=Number(q('[data-event]').value);
   if(songsEvent!==eventId){
     songsEvent=eventId;
     expandPlaylist(false);
     choices.replaceChildren();
     for(const id of new Set(eventScoreSongs(host.data.rules.tables,eventId).map(r=>'music-'+r._liveMusicId))){
       const track=host.data.tracks.find(t=>t.id===id);
       if(!track)continue;
       const choice=button(null,'tc-follow-track');
       choice.dataset.track=id;
       if(track.jacketUrl){
         const cover=el('img');cover.src=track.jacketUrl;cover.alt='';choice.append(cover);
       }
       choice.append(el('span',track.title),svgIcon('M3 8l3 3 7-7'));
       choices.append(choice);
     }
   }
   const pool=challengeScope.snapshot;
   const custom=customRange.checked;
   choices.hidden=rangeLabel.hidden=!custom;
   const entries=custom&&pool&&pool.source.kind!=='all'?challengeScope.currentEntries():null;
   set(challengeCount,pool?.chartCount?pool.songCount+' 首 · '+pool.chartCount+' 张谱面':
     entries?.length===0?'请选择歌曲':'暂无匹配谱面');
   challengeCount.classList.toggle('is-empty',!pool?.chartCount);
   if(!custom){expandPlaylist(false);return;}
   for(const choice of choices.children){
     const selected=!!pool&&(!entries||entries.some(e=>e.trackId===choice.dataset.track));
     const filtered=selected&&!pool.candidates.some(c=>c.trackId===choice.dataset.track);
     choice.toggleAttribute('data-filtered',filtered);
     choice.title=choice.textContent+(filtered?' · 当前条件下无匹配谱面':'');
     choice.setAttribute('aria-pressed',String(selected));
     choice.disabled=!pool;
   }
   const named=pool?.source.kind==='playlist'||pool?.source.kind==='recommended';
   set(rangeLabel,named?pool.title:'歌单筛选');
   if(!pool)expandPlaylist(true);
 }
 on(choices,'click',event=>{
   const choice=event.target.closest('button');
   if(!choice)return;
   const trackId=choice.dataset.track,entries=challengeScope.currentEntries();
   challengeScope.applyEntries(choice.getAttribute('aria-pressed')==='true'
     ?entries.filter(e=>e.trackId!==trackId):[...entries,{trackId,difficulties:'all'}]);
 });
 const poolField=field('[data-pool]'),rushPoolField=field('[data-challenge-opt-scope]');
 const updateRange=sharedScope && mountRange(host,sharedScope,filters);
 if(sharedScope)context.querySelector('header').after(sharedScope.parentElement);
 const lineup=el('section',null,'tc-event-team'),lineupHeader=el('header',null,'tc-plan-heading');
 const growth=el('details',null,'tc-event-growth'),growthLabel=el('summary','编成与培养'),growthNote=el('span');
 growthLabel.append(growthNote);growth.append(growthLabel,teamExtra,rushExtras,challengeConditions);
 lineupHeader.append(heading('team','队伍'),poolRow);
 lineup.append(lineupHeader,poolField,rushPoolField,reference,growth);
 columns.append(colLeft,colRight,lineup);
 const footer=el('footer',null,'tc-event-footer');
 footer.append(eventInfo,collapseBtn);
 setup.append(columns,footer);
 const training=q('[data-challenge-opt-training-settings]');
 rushPoolField.after(training);
 const predicting=host.challengeOptimizer.predicting;
 adjust.remove();

 // Frosted bottom floating calculation dock
 const dock=el('footer',null,'event-action-dock ui-dock'),dockCopy=el('div',null,'event-action-copy'),dockTitle=el('strong'),dockNote=el('small'),actions=el('div',null,'event-dock-actions');
 dockCopy.append(dockTitle,dockNote);dock.append(dockCopy,actions);host.append(dock);
 const run=q('[data-yield-run]'),rushRun=q('[data-challenge-opt-run]');run.textContent='计算收益';rushRun.textContent='推荐冲榜队伍';actions.append(run,rushRun);

 // Collapsed 1-line multi-segment summary strip
 const summary=el('section',null,'event-condition-summary ui-summary-strip'),summarySegments=el('div',null,'ui-summary-segments'),modify=button(null,'ui-btn-soft');
 modify.append(svgIcon('M2.5 5h11M2.5 11h11','0 0 16 16',[[6,5,1.5],[10.5,11,1.5]]),el('span','修改条件'));
 modify.setAttribute('aria-controls',setup.id);
 summary.append(summarySegments,modify);rail.parentElement.before(summary);

 // Remove redundant ready card; status belongs concisely in the bottom dock
 empty.replaceChildren();
 empty.hidden=true;

 let collapsed=false,previous='setup',lastTask=host.dataset.task;
 const toggleSetup=()=>{collapsed=!collapsed;refresh();(collapsed?modify:q('[data-event]')).focus({preventScroll:true});};
 on(modify,'click',()=>{toggleSetup();if(!collapsed)setup.scrollIntoView({block:'start'});});
 on(collapseBtn,'click',toggleSetup);

 const calculation=el('section',null,'event-calculation'),message=el('p',null,'event-state-message');message.setAttribute('role','status');calculation.append(message);
 const feedbacks=['yield','challenge'].map(kind=>q(`[data-calculation-progress="${kind}"]`)).filter(Boolean);
 const cancel=q('[data-yield-cancel]'),rushCancel=q('[data-challenge-opt-cancel]');cancel.textContent='停止';
 const cancelWrap=el('span'),rushCancelWrap=el('span');cancelWrap.append(cancel);rushCancelWrap.append(rushCancel);
 const feedbackSlots=feedbacks.map(n=>{const slot=el('div');slot.dataset.progressTask=n.dataset.calculationProgress;slot.append(n);calculation.append(slot);return slot;});actions.append(cancelWrap,rushCancelWrap);dock.prepend(calculation);
 const continueActions=el('div',null,'event-continue-actions');continueActions.append(q('[data-yield-continue]'));actions.append(continueActions);
 const details=el('details',null,'event-search-details');details.append(el('summary','计算详情'),q('[data-yield-status]'),q('[data-challenge-opt-status]'));main.append(details);
 const resultTitle=el('nav',null,'tc-result-nav');
 resultTitle.setAttribute('aria-label','收益结果');
 q('[data-yield-results]').before(resultTitle);
 const overview=button('推荐方案'),bySong=button('逐曲结果'),analysis=button('详细分析');
 resultTitle.append(overview,bySong,analysis);
 const yieldResults=q('[data-yield-results]');
 function resultPage(next){
   yieldResults.dataset.page=next;
   set(save,next==='songs'?'查看队伍':saveLabel);
   updateSave();
   for(const [page,tab] of [['overview',overview],['songs',bySong],['analysis',analysis]])tab.setAttribute('aria-pressed',String(page===next));
   const alternatives=q('.event-alternatives');
   if(alternatives)alternatives.open=true;
   const breakdown=q('.task-event-plan-result .event-plan-details');
   if(breakdown)breakdown.open=next==='analysis';
 }
 on(overview,'click',()=>resultPage('overview'));
 on(bySong,'click',()=>resultPage('songs'));
 on(analysis,'click',()=>resultPage('analysis'));
 on(yieldResults,'click',event=>{
   if(!desktop.matches&&event.target.closest('.task-event-plan-choice')){
     resultPage('overview');
     resultTitle.scrollIntoView({block:'start'});
     overview.focus({preventScroll:true});
   }
 });
 const activeSave=()=>[...main.querySelectorAll('.team-save-result')].find(b=>!b.closest('[hidden]'));
 const updateSave=()=>{save.disabled=yieldResults.dataset.page!=='songs' && !activeSave();};
 const saveLabel=host.data.locale==='en'?'Save team':'保存队伍';
 const save=button(saveLabel,'ui-btn-primary');
 actions.append(save);
 on(yieldResults,'click',updateSave);
 on(save,'click',()=>{
   if(host.dataset.task==='team' && yieldResults.dataset.page==='songs'){
     resultPage('overview');resultTitle.scrollIntoView({block:'start'});return;
   }
   activeSave()?.click();
 });
 const rushTabs=el('nav',null,'tc-result-nav');
 const rushOverview=button('推荐方案'),rushAnalysis=button('详细分析');
 rushTabs.append(rushOverview,rushAnalysis);
 const rushResults=q('[data-challenge-opt-results]');
 rushResults.before(rushTabs);
 function setRushPage(details){
   rushResults.toggleAttribute('data-analysis',details);
   rushOverview.setAttribute('aria-pressed',String(!details));
   rushAnalysis.setAttribute('aria-pressed',String(details));
 }
 on(rushOverview,'click',()=>setRushPage(false));
 on(rushAnalysis,'click',()=>setRushPage(true));
 const pending=createTeamSearchPlaceholder();resultTitle.before(pending.element);

 const tabs=q('.task-subtabs'),quickAction=q('[data-event-task="quick"]');
 tabs.append(q('[data-event-task="challenge"]'));
 tabs.before(banner);
 tabs.className='tc-modes';
 banner.append(bannerLead,tabs);
 q('[data-event-task="team"]').textContent='活动收益';
 q('[data-event-task="challenge"]').textContent='活动曲冲分';
 const missionAction=button('试炼任务','tc-trial-entry');
 let trialActive=false;
 const rememberTask=()=>host.rememberEventTask();
 const leaveTrial=()=>{
   trialActive=false;
   host.trialView?.suspend();
   host.removeAttribute('data-trial-active');
   missionAction.setAttribute('aria-pressed','false');
   for(const b of tabs.querySelectorAll('[data-event-task]'))b.setAttribute('aria-pressed',String(b.dataset.eventTask===host.dataset.task));
 };
 on(tabs,'click',e=>{
   if(!e.target.closest('[data-event-task]'))return;
   leaveTrial();rememberTask();
 });
 on(quickAction,'click',rememberTask);
 on(eventSelect,'change',()=>{
   host.trialView?.close();leaveTrial();
   queueMicrotask(rememberTask);
 });
 on(missionAction,'click',async()=>{
   trialActive=true;
   missionAction.setAttribute('aria-busy','true');
   const {openTrialTasks}=await import('./trial-tasks-ui.mjs').finally(()=>missionAction.removeAttribute('aria-busy'));
   if(!trialActive||!host.isConnected||!host.isTrial())return;
   host.dataset.trialActive='true';
   for(const b of tabs.querySelectorAll('[data-event-task]'))b.setAttribute('aria-pressed','false');
   missionAction.setAttribute('aria-pressed','true');
   openTrialTasks(host);rememberTask();
 });
 tabs.prepend(missionAction);
 if(new URLSearchParams(location.search).get('eventTask')==='trial'&&host.isTrial())queueMicrotask(()=>missionAction.click());
 quickAction.textContent='收益速算';
 quickAction.className='ui-btn-outline';
 planHeader.append(quickAction);

 // Reuse the same inputs at both sizes; a breakpoint change must not reset the calculation.
 const desktop=matchMedia('(min-width:980px)');
 function layoutSettings(){
  const wide=desktop.matches;
  continuationFold.open=growth.open=cardBandFold.open=filters.open=wide;
  if(wide){
   eventTools.append(eventFilterRow);
   eventTitle.append(bonusRibbon);
   context.after(filters);
   planHeader.append(collapseBtn);
  }else{
   eventInfo.append(eventFilterRow,bonusRibbon);
   if(sharedScope)sharedScope.parentElement.append(filters);
   footer.append(collapseBtn);
  }
  collapseBtn.querySelector('span').textContent=wide?'收起设置':'收起';
  footer.hidden=wide;
  if(yieldResults.dataset.page){
    resultTitle.hidden=wide;
    resultPage(wide?'combined':'overview');
  }
 }
 layoutSettings();
 on(desktop,'change',layoutSettings);
 const resume=button('返回收益配队','ui-btn-soft');
 resume.addEventListener('click',()=>q('[data-event-task="team"]').click());
 quick.append(resume);
 enhanceNumericInputs(setup);enhanceNumericInputs(continuationFold);

 const multiCount=selector=>{const s=q(selector);return s?[...s.selectedOptions].filter(o=>o.value!=='').length:0;};
 let bonusSignature;
 function updateBonusRibbon(){
  const eid=Number(q('[data-event]').value);
  const visual=host.data.eventVisuals?.[eid];
  set(eventName,selectedOptionText(eventSelect));
  set(schedule,allEventOptions.find(item=>item.option.value===eventSelect.value)?.time??'');
  set(eventType,host.isTrial()?'试炼活动':'挑战活动');
  const signature=JSON.stringify([eid,visual,host.data.filterVisualOptions?.attribute]);
  // Progress refreshes must retain image nodes, including their error fallback.
  if(signature===bonusSignature)return;
  bonusSignature=signature;
  for (const [image,src] of [[cover,visual?.cover],[logo,visual?.logo]]) {
   image.hidden=!src;
   if(src)image.src=src;
  }
  const nodes=[];
  if(visual){
   for(const b of visual.bands??[]){
    const chip=el('span',null,'event-bonus-chip event-bonus-chip--band');chip.title=`${b.bonus?'加成':'登场'}乐队：${b.name}`;
    const src=b.circleImage||b.image;
    if(src){
     const img=el('img');img.src=src;img.alt=b.name;img.loading='lazy';
     img.addEventListener('error',()=>{if(!b.circleImage||!b.image||img.getAttribute('src')===b.image)chip.textContent=b.name;});
     if(b.circleImage&&b.image)img.addEventListener('error',()=>{if(img.src!==b.image){img.src=b.image;chip.classList.remove('event-bonus-chip--band');}},{once:true});
     chip.append(img);
    }else chip.textContent=b.name;
    nodes.push(chip);
   }
   for(const code of visual.attributes??[]){
    const attr=host.data.filterVisualOptions?.attribute?.find(a=>Number(a.value)===Number(code));
    if(attr){
     const chip=el('span',null,'event-bonus-chip event-bonus-chip--attr');chip.title=`加成属性：${attr.label}`;
     if(attr.icon){const img=el('img');img.src=attr.icon;img.alt=attr.label;img.loading='lazy';chip.append(img);}
     else chip.textContent=attr.label;
     nodes.push(chip);
    }
   }
   for(const c of (visual.characters??[]).slice(0,5)){
    if(!c.portrait)continue;
    const av=el('span',null,'event-bonus-avatar');av.title=`加成角色：${c.name}`;
    const img=el('img');img.src=c.portrait;img.alt=c.name;img.loading='lazy';
    av.append(img);nodes.push(av);
   }
  }
  bonusRibbon.replaceChildren(...nodes);
  bonusRibbon.hidden=!nodes.length;
 }

 function updateSummaryStrip(isRush,ordinary){
  const eid=Number(q('[data-event]').value);
  const visual=host.data.eventVisuals?.[eid];
  const attrVisual=visual?.attributes?.[0]!=null?host.data.filterVisualOptions?.attribute?.find(a=>Number(a.value)===Number(visual.attributes[0])):null;
  const segs=[selectedOptionText(eventSelect)];
  if(isRush){
   segs.push(selectedOptionText(q('[data-challenge-opt-scope]')),selectedOptionText(q('[data-challenge-opt-objective]')));
   if(predicting())segs.push('养成预测');
  }else{
   segs.push(
    `${selectedOptionText(q('[data-pool]'))} · ${ordinary?`${q('[data-yield-budget]').value} 火`:`${q('[data-cost]').value} 挑战 pt`}`,
    selectedOptionText(q('[data-yield-goal]')),
    q('[data-yield-songs]').value==='selected'?(q('[data-selected-song]')?.textContent||'指定谱面'):`自动选曲 · ${selectedOptionText(q('[data-yield-difficulty]'))}`
   );
  }
  if(host.calculationScope?.enabled&&host.calculationScope?.summary)segs.push(host.calculationScope.summary);
  updateEventSummary(summarySegments,attrVisual?.icon,segs);
 }

 function refresh(){
  const task=host.dataset.task,isQuick=task==='quick',isRush=task==='challenge',ordinary=q('[data-mode]').value!=='challenge',trial=host.isTrial();
  if(task!==lastTask){collapsed=false;lastTask=task;}
  const feedback=q(`[data-calculation-progress="${isRush?'challenge':'yield'}"]`);
  const running=q(isRush?'[data-challenge-optimizer]':'[data-yield-optimizer]').getAttribute('aria-busy')==='true';
  const results=q(isRush?'[data-challenge-opt-results]':'[data-yield-results]');
  const hasResults=!!results.querySelector(isRush?'.challenge-opt-result':'.task-event-plan-result');
  const state=eventPresentationState({running,hasResults,feedbackState:feedback?.hidden?undefined:feedback?.dataset.state,quick:isQuick});
  updateRushSelection?.({active:isRush,running});
  pending.update({running,hasResults,active:!isQuick,title:isRush?'正在寻找冲榜队伍':'正在寻找收益队伍'});
  if((state==='running'&&previous!=='running')||(state==='results'&&!['running','results'].includes(previous))){collapsed=true;}
  if(!hasResults && !running && !q('.event-results-empty') && previous==='results')collapsed=false;
  if(hasResults && !isRush && !isQuick){
    set(bySong,yieldResults.querySelectorAll('.task-event-plan-choice').length>1?'逐曲结果':'方案筛选');
    if(!yieldResults.dataset.page)resultPage(desktop.matches?'combined':'overview');
    else q('.event-alternatives').open=true;
  }
  previous=state;host.dataset.eventView=state;

  rail.hidden=!isQuick&&collapsed;
  setup.hidden=!isQuick&&collapsed;
  if(!hasResults || isRush){delete yieldResults.dataset.page;set(save,saveLabel);}
  const finished=state==='results'&&collapsed;
  save.hidden=!finished||isRush&&predicting()&&!activeSave();
  const parent=finished?actions:summary;
  if(modify.parentElement!==parent)parent.insertBefore(modify,finished?save:null);
  dockCopy.hidden=finished;
  dock.classList.toggle('tc-finished',finished);
  summary.hidden=isQuick||!collapsed||finished;
  collapseBtn.hidden=isQuick||collapsed;
  modify.setAttribute('aria-expanded',String(!collapsed));

  updateBonusRibbon();
  if(!summary.hidden)updateSummaryStrip(isRush,ordinary);

  team.hidden=isQuick||isRush;quick.hidden=!isQuick;rush.hidden=!isRush;
  q('[data-event-task="team"]').setAttribute('aria-pressed',String(!isRush&&!trialActive));
  quickAction.hidden=trial||isQuick||isRush;
  missionAction.hidden=!trial;
  field('[data-yield-budget]').hidden=!ordinary;
  field('[data-yield-stages]').hidden=trial||isQuick||isRush||!ordinary;
  field('[data-yield-basis]').hidden=isQuick||isRush;
  teamExtra.hidden=isQuick||isRush;
  rushExtras.hidden=!isRush;
  const singleCol=isQuick;
  set(goalTitle.lastChild,isQuick?'收益速算':isRush?'冲分目标':'刷取计划');
  lineup.hidden=isQuick;
  poolField.hidden=isQuick||isRush;
  rushPoolField.hidden=!isRush;
  training.hidden=!isRush||q('[data-challenge-opt-scope]').value!=='owned';
  colRight.hidden=singleCol;
  columns.dataset.singleCol=String(singleCol);
  filters.hidden=isQuick||isRush||!ordinary||q('[data-yield-songs]').value==='selected';
  field('[data-yield-level]').hidden=!ordinary||q('[data-yield-songs]').value==='selected';
  const songFilters=q('[data-yield-song-filters]');if(songFilters)songFilters.hidden=q('[data-mode]').value!=='ordinary'||q('[data-yield-songs]').value==='selected';
  const showCont=!trial&&!isQuick&&!isRush&&ordinary&&q('[data-yield-stages]').value==='cycle';
  field('[data-yield-starting]').hidden=trial||isQuick||isRush||!ordinary;
  challengeSongs.hidden=continuation.hidden=!showCont;continuationFold.hidden=isQuick||isRush;
  if(showCont)refreshChallengeSongs();
  continuationSummary.firstElementChild.textContent=trial||!ordinary?'判档方式':'判档与后续挑战';

  const bandCount=isRush?multiCount('[data-challenge-opt-member-band]')+multiCount('[data-challenge-opt-support-band]'):multiCount('[data-yield-member-band]')+multiCount('[data-yield-support-band]');
  set(cardBandSummary.querySelector('small'),bandCount?`已筛选 ${bandCount} 项`:'不限');
  set(continuationSummary.querySelector('small'),[selectedOptionText(q('[data-yield-basis]')),trial||!ordinary?'':selectedOptionText(q('[data-yield-stages]')),showCont&&Number(q('[data-yield-starting]').value)?q('[data-yield-starting]').value+' pt':''].filter(Boolean).join(' · '));
  const rewards=q(isRush?'[data-challenge-opt-rewards]':'[data-yield-rewards]');
  const trainingActive=isRush&&predicting();
  if(isRush)rewards.closest('.task-event-reward-options').hidden=trainingActive;
  set(growthNote,[bandCount?'已筛选 '+bandCount+' 项':'',trainingActive?'仅已持有卡':rewards?.checked?'已纳入奖励卡':''].filter(Boolean).join(' · ')||'限制、账号与奖励卡');

  if(isRush&&accountButton&&!rushExtrasRow.contains(accountButton))rushAdvHelp?rushAdvHelp.before(accountButton):rushExtrasRow.append(accountButton);
  else if(!isRush&&accountButton&&!yieldExtras.contains(accountButton))advHelp?advHelp.before(accountButton):yieldExtras.append(accountButton);

  // Move shared calculation scope note cleanly alongside song card or right column in team mode
  if(sharedScope){
    sharedScope.hidden=filters.hidden;
    updateRange(filters.hidden?'single':'event');
  }
  context.hidden=isQuick||isRush||!ordinary;rushSongs.hidden=isQuick||(!isRush&&ordinary);
  primary.hidden=true;manual.hidden=true;

  run.hidden=isQuick||isRush||finished;rushRun.hidden=!isRush||finished;
  continueActions.hidden=isQuick||isRush||running;
  cancelWrap.hidden=!running||isRush;rushCancelWrap.hidden=!running||!isRush;
  dock.hidden=isQuick;actions.hidden=isQuick;
  set(dockTitle,isRush?'活动曲冲榜':ordinary?`${q('[data-yield-budget]').value} 火 · ${selectedOptionText(q('[data-yield-goal]'))}`:'挑战收益');
  set(dockNote,running?'计算中，可随时停止':isRush?selectedOptionText(q('[data-challenge-opt-scope]')):`${selectedOptionText(q('[data-pool]'))} · ${trial?'按火计算':ordinary?selectedOptionText(q('[data-yield-stages]')):'当前挑战'}`);

  q('.task-event-toolbar').hidden=true;q('.task-challenge-toolbar').hidden=true;instant.hidden=true;tags.hidden=true;
  empty.hidden=true;
  const activePoolSelect=isRush?q('[data-challenge-opt-scope]'):q('[data-pool]');
  poolRow.hidden=isQuick||activePoolSelect?.value!=='owned';
  const inventory=host.teamWorkspaceContext?.inventory,members=inventory?.memberCardIds?.length??0,supports=inventory?.supportCardIds?.length??0;
  set(poolValue,`${members} 成员 · ${supports} 留影`);
  const hasTeam=host.draft.slots.filter(slot=>slot.memberCardId&&slot.supportCardId).length===5;
  useCurrent.hidden=!hasTeam;
  const needCards=members<5||supports<5;
  poolWarn.hidden=!needCards;
  poolWarn.title=needCards?(hasTeam?'可切换当前队伍':'卡库不足 5 成员/5 留影，请完善养成或切全卡库'):'';

  resultTitle.hidden=desktop.matches||isQuick||isRush||!hasResults;
  rushTabs.hidden=!isRush||!hasResults;
  if(rushTabs.hidden)setRushPage(false);
  q('.task-challenge-result').hidden=!isRush||!hasResults;
  if(finished)updateSave();
  for(const slot of feedbackSlots)slot.hidden=slot.dataset.progressTask!==(isRush?'challenge':'yield');
  calculation.hidden=isQuick||(state==='results'&&!finished)||((!feedback||feedback.hidden)&&!['error','stopped','empty'].includes(state));
  message.hidden=!!feedback&&!feedback.hidden;
  if(!running)set(message,state==='empty'?'没有符合条件的方案，请调整条件。':(state==='stopped'?feedback?.querySelector('strong')?.textContent:feedback?.querySelector('small')?.textContent)|| (state==='stopped'?'已停止':state==='error'?'计算失败，请重试。':''));
  details.hidden=true;
  quickError.hidden=!isQuick||!!host.current;if(!quickError.hidden)set(quickError,q('[data-bonus]').textContent);
  q('.task-quick-result').hidden=!isQuick||!host.current;
  q('[data-yield-status]').hidden=isRush;q('[data-challenge-opt-status]').hidden=!isRush;
 }

 const observer=new MutationObserver(refresh);
 for(const s of ['[data-yield-results]','[data-challenge-opt-results]'])observer.observe(q(s),{childList:true});
 for(const n of feedbacks)observer.observe(n,{attributes:true,attributeFilter:['data-state'],childList:true,subtree:true,characterData:true});
 for(const s of ['[data-yield-optimizer]','[data-challenge-optimizer]'])observer.observe(q(s),{attributes:true,attributeFilter:['aria-busy']});
 const dockSize=new ResizeObserver(([entry])=>host.style.setProperty('--event-dock-height',`${Math.ceil(entry.target.getBoundingClientRect().height)}px`));dockSize.observe(dock);
 refresh();return {refresh,destroy(){host.trialView?.close();events.abort();observer.disconnect();dockSize.disconnect();}};
}
