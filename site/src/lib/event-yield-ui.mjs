import {eventScoreSongs} from './scoring-rules/event-efficiency.mjs';
import {createChallengeSongPlanners} from './event-yield-continuation.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {readCardBandConstraints,cardBandFilterSummary} from './card-band-constraints.mjs';
import {validateEventCardPool} from './event-reward-candidates.mjs';
import {eventYieldStageInput,eventYieldChallengeBandNote} from './event-yield-stage.mjs';
import {eventPlanHeading,eventYieldBreakdown,eventChallengeBreakdown} from './event-result-presentation.mjs';
import {syncEventMistakeReferences} from './event-mistake-reference-view.mjs';
import {eventRewardGrowthNote} from './event-reward-options.mjs';
import {assertToolTeamCompatible} from './shared-team-context.mjs';
import {setupEventScopeControls} from './tool-calculation-scopes.mjs';
import {scopeSummary,selectedChartScope} from './calculation-scope.mjs';
import {currentEventDraft,applyEventPlan,eventTeamDetails,eventTeamSaveButton,eventElement as el} from './event-team-view.mjs';
import {EVENT_YIELD_GOAL_LABELS,orderEventYieldRows,eventYieldGaps} from './event-yield-goals.mjs';
import {emptyEventResultFilters,activeEventResultFilters,eventPlanMeetsRisk,filterEventYieldRows,eventResultFilterControls,mountEventBandIcons} from './event-yield-result-filters.mjs';
import {createCalculationProgress} from './calculation-progress.mjs';
import {createCalculationLiveUpdates,reconcileCalculationView} from './calculation-live-updates.mjs';
import {selectedControlValues} from './filter-controls.mjs';
import {createWorkbenchTeamView} from './workbench-team-view.mjs';
import {teamHref} from './team-center-navigation.mjs';
let phasePanelId=0;
const fmt=n=>Number(n).toLocaleString('zh-CN',{maximumFractionDigits:1});
const gapText=n=>n===0?'相同':`${n>0?'少':'多'} ${fmt(Math.abs(n))}`;
const selectedDifficulties=field=>field.multiple?[...field.selectedOptions].map(o=>o.value).filter(value=>value!=='all'):field.value;

function teamColumn(tool,row,actions){
 const column=el('div',null,'event-team-column');
 column.append(eventTeamDetails(tool,row),actions);
 return column;
}

export function eventYieldCompletionText(data){
 const complete=data.coverageComplete??data.complete,proofs=Object.values(data.globalProofs??{});
 const proven=complete&&!data.failures.length&&proofs.length>0&&proofs.every(p=>p.bestProven);
 const individual=complete&&data.allProven===true;
 const covered=individual?`已逐曲证明 ${data.fullyOptimizedCharts} / ${data.available} 张谱面的最优收益`:data.prunedCharts?`已证明 ${data.fullyOptimizedCharts} 张谱面的单曲第一名，按全局上界覆盖 ${data.prunedCharts} 张谱面`:`已比较 ${data.done} / ${data.available} 张谱面`;
 const ties=proofs.every(p=>p.scoreTieOptimality==='proven');
 const evidence=proven?`${individual?'所选歌曲的逐曲收益均已证明，可选曲查看全部方案':'所选条件的收益第一名已证明；备选供参考'}${ties?'，同收益的期望分排序已证明':'；已继续比较同收益队伍的稳定性，分数排序未证明全局最优'}`:'当前结果尚未证明所选条件下的第一名';
 const continuation=proofs.some(p=>p.scope==='all_selected_charts_given_challenge_rows')?'；后续挑战以本次已计算方案为范围':'';
 return {complete,proven,individual,label:complete?'活动收益比较完成':'活动收益推荐完成',detail:covered,
   status:`${covered}。${evidence}${continuation}。共找到 ${data.rows.length} 个队伍＋歌曲方案${data.cacheHits?`，复用 ${data.cacheHits} 次估分`:''}。${data.failures.length?'有计算失败，结果不完整。':complete?'':'可重新开始完整比较，已保存的估分缓存可复用。'}`};
}

export function eventYieldStopText(hasResults){
 return {label:'已停止',detail:hasResults?'保留当前显示的方案，可重新开始完整比较':'可调整条件后重新计算',
   status:hasResults?'已停止。保留当前显示的方案。重新开始完整比较会从头搜索，可复用已保存的估分缓存；当前搜索进度不保留。':
     '已停止收益配队计算。重新计算会从头搜索，可复用已保存的估分缓存。'};
}

const progressStages={
 practical:'准备与比较配队','practical-result':'更新当前领先方案',pair_weights:'计算成员与留影的配对能力',leader_weights:'计算队长加成',
 search:'搜索更优配队','event-exact':'验证收益第一名','event-witness':'验证全局收益上界','event-reward-exact':'验证收益配队与加成','event-stability':'提高同收益队伍的稳定性',
 'event-root-proof':'验证各队长的收益上界','event-group-preparation':'准备跨谱面评分上界','event-group-proof':'验证跨谱面收益第一名','event-group-seeds':'跨谱面复算合法候选'
};
export function eventYieldProgressText(data){
 const raw=typeof data.stage==='string'?data.stage:'',stage=progressStages[raw]??(/[\u3400-\u9fff]/u.test(raw)?raw:'正在比较活动收益');
 const detail=typeof data.detail==='string'&&data.detail?data.detail:'谱面比较进度，单曲内部仍需比较编成';
 return {stage,detail:raw?detail.split(raw).join(stage):detail};
}

export function setupEventYieldOptimizer(tool,{createScopeControls=setupEventScopeControls,validateCardPool=validateEventCardPool}={}){
 const root=tool.q('yield-optimizer'),q=s=>tool.querySelector(`[data-yield-${s}]`);
 const feedback=createCalculationProgress(q('status'),'yield');
 q('continue').textContent='重新开始完整比较';
 let worker=null,key='',result=null,displayGoal='badges',selectedPlan=null;
 let displayFilters=emptyEventResultFilters(),filtersOpen=false;
 const bandIcons=new Map(),planChoices=new Map();
 let mainScope,challengeScope,runScopes=null;
 let challengeDraft=null,challengeEvent=null;
 function challengeTeams(){
   const field=q('team'),store=tool.teamWorkspaceContext?.store;
   if(!field||!store)return;
   const previous=field.value;
   try{
     const teams=store.read().teams;
     field.replaceChildren(new Option('选择已保存队伍',''));
     if(challengeDraft)field.add(new Option('本次挑战队伍','current'));
     for(const team of teams)field.add(new Option(team.name,team.id));
     field.value=previous && teams.some(t=>t.id===previous)?previous:challengeDraft?'current':'';
   }catch(error){tool.q('team-status').textContent=error.message;}
 }
 function chooseChallenge(draft){
   challengeEvent=tool.q('event').value;
   challengeDraft=draft?structuredClone(draft):null;
   const preview=q('team-preview');
   preview.replaceChildren();
   if(challengeDraft)preview.append(createWorkbenchTeamView(tool,challengeDraft));
   challengeTeams();
 }
 function stageLink(row,cost=row.reward.challengeCost??tool.q('cost').value){
   const link=el('a','本曲判档','ui-btn-outline');
   const draft={...row.draft,selectedSongId:row.song.trackId,selectedDifficulty:row.song.difficulty};
   link.href=teamHref('batch',{draft,params:{onlyChart:1,eventMode:row.reward.mode,eventId:tool.q('event').value,
     apBasis:row.scoreBasis,boost:tool.q('boost').value,cost}});
   return link;
 }
 let mountedPlan=null,viewCache=new Map(),challengePlannerKey='',challengePlanners=[];
 const referenceCache=new Map(),syncReferences=()=>syncEventMistakeReferences(q('results'),!worker||Boolean(selectedPlan));
 const updates=createCalculationLiveUpdates({hasResults:()=>Boolean(result?.rows.length),
   onResult:data=>{result={...data,calculationScopes:runScopes};render();},onProgress:data=>{
     const progress=eventYieldProgressText(data);feedback.update({label:data.label??progress.stage,completed:data.done,total:data.total,detail:`${data.title??'所有候选歌曲'} · ${progress.detail}`});
     q('status').textContent=`${progress.stage}：${data.title??'所有候选歌曲'}（${data.done} / ${data.total}）`;
   }});
 const stop=(publish=false)=>{worker?.terminate();worker=null;updates.stop({flushResult:publish});if(publish&&result)render();q('cancel').hidden=true;tool.q('suggest').disabled=false;q('run').disabled=false;root.setAttribute('aria-busy','false');};
 function context(){const rewards=q('rewards')?.checked&&tool.q('pool').value!=='reference';return {eventId:Number(tool.q('event').value),mode:tool.q('mode').value,scope:tool.q('pool').value,constraints:readCardBandConstraints(q('member-band'),q('support-band')),draft:currentEventDraft(tool),
   liveBoost:Number(tool.q('boost').value),challengeCost:Number(tool.q('cost').value),budget:Number(q('budget').value),startingCP:tool.isTrial?.()?0:Number(q('starting').value),
   rewardCards:rewards?tool.data.eventRewardCards?.[Number(tool.q('event').value)]??[]:[],rewardGrowth:q('reward-growth')?.value??'level',searchDepth:'full',goal:q('goal').value,basis:q('basis').value,includeChallenge:!tool.isTrial?.()&&q('stages').value==='cycle',songs:q('songs').value,band:selectedControlValues(q('band')),attribute:selectedControlValues(q('attribute')),difficulty:selectedDifficulties(q('difficulty')),maxLevel:Number(q('level').value),challengeScope:q('challenge-scope').value,challengeDraft:q('challenge-scope').value==='saved'?challengeDraft:null,challengeBandScope:q('challenge-band-scope')?.checked?'same':'all',challengeBasis:q('challenge-basis').value,challengeDifficulty:selectedDifficulties(q('challenge-difficulty')),challengeMaxLevel:Number(q('challenge-level').value)};}
 function filters(c,challenge=false){
   const allowed=eventScoreSongs(tool.data.rules.tables,c.eventId).map(r=>`music-${r._liveMusicId}`);
   if(challenge)return {allowedTrackIds:allowed,difficulty:c.challengeDifficulty,maxLevel:c.challengeMaxLevel};
   const selected=c.songs==='selected',normal=c.mode==='ordinary'&&!selected;
   return {allowedTrackIds:c.mode!=='ordinary'?allowed:null,difficulty:selected?'all':c.difficulty,maxLevel:selected?40:c.maxLevel,band:normal?c.band:'',attribute:normal?c.attribute:''};
 }
 function sync(){
   if(challengeEvent!==null && challengeEvent!==tool.q('event').value)chooseChallenge(null);
   if(q('independent'))q('independent').hidden=q('challenge-scope').value!=='saved';
   if(tool.q('mode').value==='challenge'&&q('goal').value==='grade')q('goal').value='badges';
   const c=context();mainScope?.refresh();challengeScope?.refresh();const next=JSON.stringify([c,mainScope?.snapshot?.fingerprint,challengeScope?.snapshot?.fingerprint]);
   if(next!==key){stop();feedback.reset();key=next;result=null;mountedPlan=null;planChoices.clear();viewCache.clear();referenceCache.clear();challengePlannerKey='';challengePlanners=[];selectedPlan=null;q('continue').hidden=true;q('results').replaceChildren();q('status').textContent='条件改变后需重新计算；原有卡组不会自动被替换。';}
   scopeControls?.refresh?.();
   const unsupported=c.mode==='gekisou',needsSong=c.mode==='challenge'&&c.songs==='selected'&&!c.draft.selectedSongId;q('run').disabled=!!worker||unsupported||needsSong;tool.q('suggest').disabled=!!worker||unsupported||needsSong;q('run').title=needsSong?'先点选本期活动曲与难度':'';
   q('challenge-settings').hidden=c.mode!=='ordinary'||!c.includeChallenge;
   const challengeBandNote=eventYieldChallengeBandNote(c,cardBandFilterSummary(q('member-band'),q('support-band')));
   q('challenge-band-note').textContent=challengeBandNote;
   q('card-band-hint').textContent='成员与留影分别筛选；留影包含所选乐队任一角色即可入选。'+(challengeBandNote||'此处筛选限制当前阶段的配队。');
   q('normal-settings').hidden=c.mode==='challenge';q('stages').disabled=c.mode==='challenge';
   q('song-filters').hidden=c.mode!=='ordinary'||c.songs==='selected';
   q('goal').querySelector('[value="grade"]').disabled=c.mode==='challenge';
   q('goal-help').textContent=tool.isTrial?.()?EVENT_YIELD_GOAL_LABELS[c.goal]??'分别推荐徽章和活动 pt 收益最高的队伍。':c.goal==='both'?'比较档位、加成与后续挑战的实际收益，分别给出道具优先和活动 pt 优先方案；不限定稀有度，两种点数不直接相加。':c.goal==='eventPoints'?'先比较活动 pt 总收益，相同再比较道具。若包含后续挑战，挑战队伍与次数也按活动 pt 优化。':c.goal==='grade'?'先比较普通演出的估计档位，相同再比较道具总收益；不一定能获得最多活动 pt。':'先比较道具总收益，相同再比较活动 pt。道具最多的方案不一定活动 pt 最多。';
   q('hint').textContent=tool.isTrial?.()?'按整份耗火预算比较活动 pt 和徽章。':c.mode==='challenge'?'比较本期挑战歌曲的直接收益；消耗沿用上方设置，挑战 pt 不参与收益排序。':'按整份耗火预算比较，自动估算队伍在歌曲中的档位。完整循环允许普通和挑战使用不同队伍；已有挑战 pt 单列，不冒充本次刷取所得。';
 }
 function render(){
   scopeControls?.refresh?.();
   const container=q('results'),combined=container.dataset.page==='combined';
   const listTop=combined&&container.querySelector('.event-alternatives > .task-event-result-tabs')?.scrollTop;
   const view=[],focusedPlan=document.activeElement?.dataset?.yieldPlanKey,focusedFilter=document.activeElement?.dataset?.yieldResultFilter;
   const scopeNotes=[];
   if(q('rewards')?.checked&&tool.q('pool').value!=='reference')scopeNotes.push(`本期兑换 / pt 奖励卡已纳入候选，并不保证入选队伍。${eventRewardGrowthNote(q('reward-growth').value)}按获取后队伍比较，未扣兑换成本。`);
   if(tool.q('pool').value==='reference')scopeNotes.push('当前阶段使用全卡库满养成参考；账号加成沿用页面设置，不代表实际持有。');
   const cardBands=cardBandFilterSummary(q('member-band'),q('support-band'));if(cardBands)scopeNotes.push(cardBands);
   const challengeBandNote=eventYieldChallengeBandNote(context(),cardBands);if(challengeBandNote)scopeNotes.push(challengeBandNote);
   if(result.calculationScopes){scopeNotes.push(scopeSummary(result.calculationScopes.main));if(result.calculationScopes.challenge)scopeNotes.push('后续挑战 · '+scopeSummary(result.calculationScopes.challenge));}
   const completion=eventYieldCompletionText(result),filtering=activeEventResultFilters(displayFilters);
   const boundary=el('span',worker?'计算中 · 方案仍在更新':result.failures.length?'部分谱面失败，结果不完整':completion.individual?`逐曲收益已验证 · ${filtering?'筛选展示':'全部歌曲方案'}`:completion.proven?'所选条件下收益第一 · 备选供参考':'当前推荐 · 尚未证明收益第一','event-result-boundary');
   const target=q('goal').value==='both'?displayGoal:q('goal').value,eligible=result.rows.filter(row=>!row.recommendationGoals||row.recommendationGoals.includes(target));
   const challengeSignature=JSON.stringify([target,result.challengeRows]);
   if(challengeSignature!==challengePlannerKey){
     challengePlanners=[];
     if(result.challengeRows?.length){
       const model=createEventEfficiency({tables:tool.data.rules.tables,sourceReleaseId:tool.data.rules.sourceReleaseId,eventId:Number(tool.q('event').value)});
       model.challengeCosts=tool.data.rules.tables.ChallengeMusicBoostBonus.map(r=>r._consumedChallengePointCount);
       challengePlanners=createChallengeSongPlanners(model,result.challengeRows,target==='eventPoints'?'eventPoints':'badges');
     }
     challengePlannerKey=challengeSignature;
   }
   const ordered=orderEventYieldRows(filterEventYieldRows(eligible,displayFilters,{tracks:tool.data.tracks,goal:target,rules:tool.data.rules}),target),{reference,gap}=eventYieldGaps(eligible,target);
   const changeFilters=filters=>{displayFilters=filters;selectedPlan=null;mountedPlan=null;render();};
   const alternatives=el('details',null,'event-alternatives'),comparisonHeading=el('summary');comparisonHeading.append(el('span',`比较方案 · ${ordered.length} 套`),boundary);alternatives.append(comparisonHeading);alternatives.open=q('results').querySelector('.event-alternatives')?.open??(ordered.length>1||Boolean(filtering));
   view.push(alternatives);
   const toolbar=el('div',null,'task-event-plan-sort');
   if(q('goal').value==='both'){const goals=el('div',null,'task-event-result-tabs task-event-goal-tabs');goals.setAttribute('role','group');goals.setAttribute('aria-label','收益优先候选');for(const [goal,name] of [['badges','道具优先'],['eventPoints','pt 优先']]){const button=el('button',name);button.type='button';button.setAttribute('aria-pressed',String(target===goal));button.addEventListener('click',()=>{displayGoal=goal;selectedPlan=null;render();});goals.append(button);}toolbar.append(goals);}
   toolbar.append(el('strong',eligible.length>1?'逐曲结果':'方案筛选','event-list-title'));
   const controls=eventResultFilterControls({rows:eligible,tracks:tool.data.tracks,filters:displayFilters,open:filtersOpen,onOpen:open=>{filtersOpen=open;if(open)mountEventBandIcons(q('results'),bandIcons);},onChange:changeFilters});
   const count=el('small');toolbar.append(controls.trigger,count);
   if(scopeNotes.length){
     const scopeTip=el('details',null,'ui-tip-disclosure ui-tip-disclosure--icon-only event-scope-tip');
     const tipSum=el('summary');tipSum.setAttribute('aria-label','计算范围与条件说明');tipSum.title='计算范围与条件说明';
     if(typeof document.createElementNS==='function'){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','14');svg.setAttribute('height','14');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','2');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');const c=document.createElementNS('http://www.w3.org/2000/svg','circle');c.setAttribute('cx','12');c.setAttribute('cy','12');c.setAttribute('r','9');const p1=document.createElementNS('http://www.w3.org/2000/svg','path');p1.setAttribute('d','M12 16v-4');const p2=document.createElementNS('http://www.w3.org/2000/svg','path');p2.setAttribute('d','M12 8h.01');svg.append(c,p1,p2);tipSum.append(svg);}else tipSum.textContent='i';
     const tipBody=el('div',null,'ui-tip-body');for(const text of scopeNotes)tipBody.append(el('p',text));
     scopeTip.append(tipSum,tipBody);toolbar.append(scopeTip);
   }
   alternatives.append(toolbar,controls.panel);
   const baselineTip=el('details',null,'ui-tip-disclosure ui-tip-disclosure--icon-only event-baseline-tip');
   const baselineSum=el('summary');baselineSum.setAttribute('aria-label','比较基准');baselineSum.title='比较基准';
   if(typeof document.createElementNS==='function'){
     const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','14');svg.setAttribute('height','14');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','2');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');
     const c1=document.createElementNS('http://www.w3.org/2000/svg','circle');c1.setAttribute('cx','12');c1.setAttribute('cy','12');c1.setAttribute('r','8');
     const c2=document.createElementNS('http://www.w3.org/2000/svg','circle');c2.setAttribute('cx','12');c2.setAttribute('cy','12');c2.setAttribute('r','3');
     svg.append(c1,c2);baselineSum.append(svg);
   }else baselineSum.textContent='基准';
   const baselineBody=el('div',null,'ui-tip-body event-baseline-body');
   const baselineHead=el('div',null,'event-baseline-head');
   const baselineDiff=el('span',reference?.song.difficulty.toUpperCase()??'—','task-event-chart-label');
   if(reference?.song.difficulty)baselineDiff.dataset.difficulty=reference.song.difficulty;
   baselineHead.append(el('small','比较基准'),el('strong',reference?.song.title??'—'),baselineDiff);
   const baselineMetrics=el('div',null,'event-baseline-metrics');
   for(const [field,label] of [['badges','道具'],['eventPoints','pt']]){
     const metric=el('span',null,'task-event-baseline-metric');
     metric.append(el('small',label),el('b',fmt(reference?.total[field]??0)));
     baselineMetrics.append(metric);
   }
   baselineBody.append(baselineHead,baselineMetrics,el('p',`${EVENT_YIELD_GOAL_LABELS[target]}，同收益优先短曲；差值相对本次收益第一，筛选不改基准。`));
   baselineTip.append(baselineSum,baselineBody);
   toolbar.append(baselineTip);
   const tabs=el('div',null,'task-event-result-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','收益方案');alternatives.append(tabs);
   count.hidden=!filtering;count.textContent=filtering?`${ordered.length} / ${eligible.length}`:'';
   if(!ordered.length){const empty=el('div',null,'event-results-empty'),clear=el('button','清除筛选','ui-btn-soft');clear.type='button';clear.addEventListener('click',()=>changeFilters(emptyEventResultFilters()));empty.append(el('p','没有符合筛选条件的方案。'),clear);alternatives.append(empty);}
   const shortDiff={easy:'EZ',normal:'NM',hard:'HD',expert:'EX'};
   const selected=ordered.find(row=>row.id===selectedPlan?.id&&row.song.id===selectedPlan?.song)
     ??ordered.find(row=>row.song.id===selectedPlan?.song)??ordered[0];
   for(const row of ordered){
     const differenceLabel=gap(row),plan={id:row.id,song:row.song.id};
     const tab=el('button',null,'task-event-plan-choice'),title=el('span',row.song.title,'task-event-choice-title');
     const meta=el('span',null,'task-event-choice-meta'),difficulty=shortDiff[row.song.difficulty]??row.song.difficulty.toUpperCase();
     const diffTag=el('small',difficulty,'task-event-chart-label');
     if(row.song.difficulty)diffTag.dataset.difficulty=row.song.difficulty;
     meta.append(diffTag,el('small',row.song.seconds==null?'—':`${fmt(row.song.seconds)}s`));
     tab.append(title,meta);tab.dataset.yieldPlanKey=plan.id+'|'+plan.song;
     tab.title=row.song.title+' · '+row.song.difficulty.toUpperCase();tab.type='button';
     tab.setAttribute('aria-pressed',String(row===selected));
     tab.addEventListener('click',()=>{
       selectedPlan=plan;render();
       if(container.dataset.page!=='combined')mountedPlan?.article.scrollIntoView({block:'start',behavior:'instant'});
     });
     tabs.append(tab);
     const gapRow=el('span',null,'task-event-choice-gap');for(const [key,label] of [['badges','道具'],['eventPoints','pt']]){const value=differenceLabel[key],cell=el('span');cell.dataset.gap=value===0?'equal':value>0?'less':'more';cell.append(el('small',label),el('b',value===0?'持平':`${value>0?'−':'+'}${fmt(Math.abs(value))}`));gapRow.append(cell);}tab.append(gapRow);
   }
   if(!selected)mountedPlan=null;
   else {
     const row=selected,planKey=row.id+'|'+row.song.id;
     const cached=mountedPlan?.key===planKey?mountedPlan:null;
     const signature=JSON.stringify({...row,search:undefined});
     const reuse=cached?.signature===signature&&cached.challengeSignature===challengeSignature;
     const article=reuse?cached.article:el('article',null,'challenge-opt-result task-event-plan-result');
     article.hidden=false;
     if(!reuse)article.className+=' task-event-plan-enter';
     mountedPlan={key:planKey,article,signature,challengeSignature};
     if(reuse){for(const [index,node] of article.querySelectorAll('.task-event-yield-gap').entries()){const value=gap(row)[['badges','eventPoints'][index]];const text=`比收益第一${gapText(value)}`;if(node.textContent!==text)node.textContent=text;node.hidden=value===0;}}
     if(!reuse){
     const differences=gap(row),metrics=el('div',null,'task-event-total-grid');for(const [key,label] of [['badges','道具总收益'],['eventPoints','活动 pt 总收益']]){const cell=el('div');cell.append(el('small',`${row.continuation?'默认推荐 · ':''}${label}`),el('strong',fmt(row.total[key])),el('small',`比收益第一${gapText(differences[key])}`,'task-event-yield-gap'));cell.children[2].hidden=differences[key]===0;metrics.append(cell);}article.append(metrics);
     const ordinary=row.reward.mode!=='challenge',trialSong=row.reward.mode==='trial',cost=ordinary?row.spentFire:row.reward.challengeCost;
     const eventName=tool.q('event')?.selectedOptions?.[0]?.textContent?.trim()||'';
     const perUnit=cost>0?`${ordinary?'每火道具':'道具 / 挑战 pt'} ${fmt(row.total.badges/cost)}`:'';
     const factsParts=[eventName,ordinary?`${row.spentFire} 火 · ${row.normalPlays} 次${trialSong?'试炼':'普通'}${row.continuation?' · '+row.continuation.plays+' 次挑战':''}`:`每次 ${row.reward.challengeCost} 挑战 pt`,perUnit].filter(Boolean);
     const factsBar=el('div',null,'event-plan-facts-bar');
     const detail=eventYieldBreakdown(row);
     detail.open=container.dataset.page==='analysis'||(combined&&!!container.querySelector('.event-plan-details')?.open);
     factsBar.append(el('p',factsParts.join(' · '),'event-plan-facts'),detail);
     metrics.append(factsBar);
     const ordinaryPanel=el('section',null,'event-stage-panel');
     ordinaryPanel.append(eventPlanHeading(tool.data,row,{label:trialSong?'试炼演出':ordinary?'普通演出':'挑战演出',referenceCache}));
     const apply=el('button',row.reward.mode==='challenge'?'使用挑战方案':trialSong?'使用试炼方案':'使用普通方案','ui-btn-soft');apply.type='button';apply.addEventListener('click',()=>applyEventPlan(tool,row,row.reward.mode));const actions=el('div',null,'event-result-actions');actions.append(apply,eventTeamSaveButton(row.draft,`${row.song.title} · 收益队伍`));if(!trialSong)actions.append(stageLink(row));ordinaryPanel.append(teamColumn(tool,row,actions));
     if(row.continuation){
       const section=el('section',null,'event-recommendations event-stage-panel');
       const switcherBar=el('div',null,'event-challenge-song-switcher');
       const songTabs=el('div',null,'task-event-challenge-song-tabs'),stageArea=el('div');
       songTabs.setAttribute('role','group');songTabs.setAttribute('aria-label','后续挑战歌曲');
       const defaultSongs=[...new Set((row.continuation.stages??[]).map(s=>`${s.row.song.title} · ${s.row.song.difficulty.toUpperCase()}`))];
       const options=[
         {id:'default',title:'默认推荐',difficulty:null,subtitle:defaultSongs.join(' / '),label:'默认推荐',plan:()=>row.continuation},
         ...challengePlanners.flatMap(({song,plan})=>{
           const filteringRisk=displayFilters.minScore!=null||displayFilters.minMargin!=null||displayFilters.maxDropProbability!=null;
           const continuation=filteringRisk?plan(row.startingCP+row.earnedCP):null;
           if(!eventPlanMeetsRisk({...row,continuation},displayFilters,tool.data.rules))return [];
           const label=`${song.title} · ${song.difficulty.toUpperCase()}`;
           return [{id:song.id,title:song.title,difficulty:song.difficulty,subtitle:label,label,plan:()=>continuation??plan(row.startingCP+row.earnedCP)}];
         })
       ];
       if(options.length>1){
         switcherBar.append(el('span','切换挑战曲','event-challenge-switcher-label'),songTabs);
         section.append(switcherBar);
       }
       section.append(stageArea);
       const choices=planChoices.get(planKey)??{};
       const rememberChoice=(field,value)=>{
         choices[field]=value;planChoices.set(planKey,choices);
         selectedPlan={id:row.id,song:row.song.id};syncReferences();
       };
       const showSong=(option,cost)=>{
         const continuation=option.plan();stageArea.replaceChildren();
         for(const button of songTabs.children)button.setAttribute('aria-pressed',String(button.dataset.yieldChallengeSong===option.id));
         if(challengePlanners.length){
           const totals=el('div',null,'task-event-total-grid event-challenge-totals');
           for(const [field,label] of [['badges','道具总收益'],['eventPoints','活动 pt 总收益']]){
             const delta=row.continuation[field]-continuation[field];
             const cell=el('div'),deltaNode=el('small',`比默认推荐${gapText(delta)}`,'task-event-yield-gap');
             deltaNode.hidden=delta===0;
             cell.append(el('small',label+'（含普通）'),el('strong',fmt(row.total[field]-row.continuation[field]+continuation[field])),deltaNode);totals.append(cell);
           }
           totals.append(el('p',`${fmt(row.startingCP+row.earnedCP)} 挑战 pt · ${continuation.plays} 次 · 余 ${fmt(continuation.remainingCP)} pt`,'event-plan-facts'));
           stageArea.append(totals);
         }
         if(!continuation.stages.length)stageArea.append(el('p','挑战 pt 尚不足一次挑战；保留余额，本次不计入挑战收益。'));
         const stageTabs=el('div',null,'task-event-stage-cost-tabs');stageTabs.setAttribute('role','group');stageTabs.setAttribute('aria-label','后续挑战消耗方案');stageArea.append(stageTabs);
         const activeCost=continuation.stages.some(stage=>String(stage.cost)===cost)?cost:String(continuation.stages[0]?.cost),stagePanels=[];
         for(const stage of continuation.stages){
           const panel=el('section');panel.hidden=String(stage.cost)!==activeCost;stagePanels.push(panel);
           const stageTab=el('button',`${stage.cost} pt × ${stage.plays} 次`);stageTab.type='button';stageTab.dataset.yieldStageCost=String(stage.cost);stageTab.setAttribute('aria-pressed',String(String(stage.cost)===activeCost));stageTab.addEventListener('click',()=>{for(const n of stagePanels)n.hidden=n!==panel;for(const b of stageTabs.children)b.setAttribute('aria-pressed',String(b===stageTab));rememberChoice('cost',String(stage.cost));});stageTabs.append(stageTab);
           const r=stage.row;
           panel.append(eventPlanHeading(tool.data,r,{label:'挑战演出',plays:stage.plays,referenceCache}),eventChallengeBreakdown(stage));
           const use=el('button','用这十张重配挑战','ui-btn-soft');use.type='button';
           use.addEventListener('click',()=>{
             q('challenge-scope').value='saved';
             q('team').value='';
             chooseChallenge(r.draft);
             q('challenge-scope').dispatchEvent(new Event('change',{bubbles:true}));
             q('challenge-settings').closest('details').open=true;
             requestAnimationFrame(()=>q('independent').scrollIntoView({block:'center',behavior:'instant'}));
           });
           const stageActions=el('div',null,'event-result-actions');
           stageActions.append(use,eventTeamSaveButton(r.draft,`${r.song.title} · 后续挑战`),stageLink(r,stage.cost));
           panel.append(teamColumn(tool,r,stageActions));stageArea.append(panel);
         }
       };
       for(const option of options){
         const button=el('button',null,'event-challenge-song-pill');button.type='button';button.dataset.yieldChallengeSong=option.id;button.title=option.label;
         button.append(el('span',option.title,'event-challenge-song-name'));
         if(option.difficulty){const d=el('span',option.difficulty.toUpperCase(),'task-event-chart-label');d.dataset.difficulty=option.difficulty;button.append(d);}
         button.addEventListener('click',()=>{showSong(option);delete choices.cost;rememberChoice('song',option.id);});
         songTabs.append(button);
       }
       showSong(options.find(option=>option.id===choices.song)??options[0],choices.cost);
       const phases=el('div',null,'event-phase-tabs');phases.setAttribute('role','tablist');phases.setAttribute('aria-label','演出阶段');
       const phaseEntries=[['ordinary','普通演出',ordinaryPanel],['challenge','后续挑战',section]],phaseButtons=[];
       const activePhase=choices.phase??'ordinary';
       const selectPhase=(value,refresh=true)=>{for(const [index,[phase,,panel]] of phaseEntries.entries()){const active=phase===value;panel.hidden=!active;phaseButtons[index].setAttribute('aria-selected',String(active));phaseButtons[index].tabIndex=active?0:-1;}if(refresh)rememberChoice('phase',value);};
       for(const [index,[phase,label,panel]] of phaseEntries.entries()){
         const tab=el('button',label),id=`event-phase-${++phasePanelId}`;tab.type='button';tab.dataset.yieldPhase=phase;tab.id=id;tab.setAttribute('role','tab');tab.setAttribute('aria-controls',`${id}-panel`);panel.id=`${id}-panel`;panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',id);
         tab.addEventListener('click',()=>selectPhase(phase));tab.addEventListener('keydown',event=>{const next=event.key==='Home'?0:event.key==='End'?1:['ArrowLeft','ArrowRight'].includes(event.key)?1-index:null;if(next==null)return;event.preventDefault();selectPhase(phaseEntries[next][0]);phaseButtons[next].focus();});phaseButtons.push(tab);phases.append(tab);
       }
       selectPhase(activePhase,false);article.append(phases,ordinaryPanel,section);
     }else article.append(ordinaryPanel);
     }
     view.push(article);
   }
   if(result.failures.length){const d=el('details',null,'event-details');d.append(el('summary',`${result.failures.length} 张谱面失败，已排除，结果不完整`));for(const f of result.failures)d.append(el('p',`${f.title}：${f.message}`));view.push(d);}
   // Keep unchanged controls (including keyboard focus) and team subtrees mounted.
   const nextView=new Map();
   for(const [index,node] of view.entries()){
     if(node.className?.includes('task-event-plan-result'))continue;
     const signature=node.outerHTML;
     const cached=viewCache.get(index);if(cached?.signature===signature&&node.outerHTML!==undefined)view[index]=cached.node;
     nextView.set(index,{signature,node:view[index]});
   }
   reconcileCalculationView(container,view);
   if(listTop&&tabs.isConnected)tabs.scrollTop=listTop;
   if(filtersOpen)mountEventBandIcons(container,bandIcons);
   if(focusedPlan)for(const button of container.querySelectorAll('.task-event-plan-choice'))if(button.dataset.yieldPlanKey===focusedPlan&&document.activeElement!==button)button.focus({preventScroll:true});
   if(focusedFilter)for(const control of container.querySelectorAll('.event-result-filter-control'))if(control.dataset.yieldResultFilter===focusedFilter&&document.activeElement!==control)control.focus({preventScroll:true});
   viewCache=nextView;syncReferences();

 }
 function run(){
   if(worker)return;
   try{
     const c=context();assertToolTeamCompatible(tool.teamWorkspaceContext,c.draft);if(c.mode==='gekisou')throw Error('激奏请手填团队结算档位');
     if(c.mode!=='challenge'&&(!Number.isInteger(c.liveBoost)||c.liveBoost<1||!Number.isInteger(c.budget)||c.budget<c.liveBoost||c.budget>10000))throw Error('收益配队需消耗至少 1 火，预算不少于单次耗火且不超过 10000 火。');
     if(!Number.isInteger(c.startingCP)||c.startingCP<0||c.startingCP>1000000)throw Error('已有挑战 pt 需为 0 至 1000000 的整数。');
     const needsInventory=c.scope==='owned'||c.mode==='ordinary'&&c.includeChallenge&&c.challengeScope==='owned';
     const profile=needsInventory||c.rewardCards.length?tool.personalGrowthStore.read():null;
     if(needsInventory&&!profile)throw Error('请先导入实际卡库与养成，或选择“当前十张卡”。');
     c.draft.modifiers={...profile?.account,...c.draft.modifiers};c.inventory=profile?.inventory;
     try{validateCardPool({rules:tool.data.rules,...c});}catch(error){throw Error('当前阶段卡片范围：'+error.message);}
     if(c.mode==='ordinary'&&c.includeChallenge)try{validateCardPool({rules:tool.data.rules,...eventYieldStageInput(c,'challenge')});}catch(error){throw Error('后续挑战卡片范围：'+error.message);}
     let main;try{main=mainScope.require(filters(c));}catch(error){throw Error('没有符合条件的可计算歌曲，请检查曲目、乐队、歌曲属性或难度范围。'+error.message);}let candidates=main.candidates;
     if(c.songs==='selected'){main=selectedChartScope(main,{...c.draft,selectedDifficulty:c.draft.selectedDifficulty??'expert'});candidates=main.candidates;}
     if(!candidates.length)throw Error('当前谱面不符合活动条件或资料暂缺，请重新选曲。');
     let challenge=null;if(c.mode==='ordinary'&&c.includeChallenge){try{challenge=challengeScope.require(filters(c,true));}catch(error){throw Error('后续挑战没有符合条件的谱面，请检查本期曲池与难度。'+error.message);}}
     const challengeCandidates=challenge?.candidates??[];
     runScopes={main:{...main,candidates,songCount:new Set(candidates.map(r=>r.trackId)).size,chartCount:candidates.length},challenge};
     c.calculationScopes=runScopes;
     if(c.mode==='challenge'&&c.goal==='grade')c.goal='badges';
     result=null;mountedPlan=null;planChoices.clear();viewCache.clear();referenceCache.clear();challengePlannerKey='';challengePlanners=[];selectedPlan=null;q('continue').hidden=true;q('results').replaceChildren();worker=new Worker(new URL('./event-yield-worker.mjs',import.meta.url),{type:'module'});
     feedback.update({label:'准备活动收益比较',detail:'正在读取卡库、实际养成与谱面'});
     const active=worker;q('cancel').hidden=false;q('run').disabled=true;tool.q('suggest').disabled=true;root.setAttribute('aria-busy','true');q('status').textContent='正在准备卡库、实际养成与谱面…';
     worker.addEventListener('message',({data})=>{
       if(worker!==active)return;
       if(data.type==='progress'){updates.progress(data);return;}
       if(data.type==='partial'){updates.result(data);return;}
       stop(data.type!=='result');if(data.type==='result'){
         result={...data,calculationScopes:runScopes};render();const summary=eventYieldCompletionText(data);feedback.finish(summary.label,summary.detail);q('continue').hidden=summary.complete;
         q('status').textContent=scopeSummary(runScopes.main)+'。'+summary.status;
       }else {feedback.finish('计算失败',data.message,'error');q('continue').hidden=!result;q('status').textContent=`计算失败：${data.message}${result?'；保留当前显示的方案，可重新开始完整比较。':''}`;}
     });
     worker.addEventListener('error',()=>{if(worker!==active)return;stop(true);feedback.finish('计算服务加载失败','请重试','error');q('status').textContent='计算服务加载失败，请重试。';});
     const planned=candidates.length;
     q('status').textContent=`${scopeSummary(runScopes.main)}。本轮主阶段计划检查 ${planned} 张谱面${challenge?'；后续挑战 '+challenge.chartCount+' 张谱面':''}。`;
     worker.postMessage({rules:tool.data.rules,eventId:c.eventId,candidates,challengeCandidates,input:c});
   }catch(error){stop();feedback.finish('无法开始计算',error.message,'error');q('status').textContent=error.message;tool.q('team-status').textContent=error.message;}
 }
 const scopeControls=createScopeControls(tool,{getFilters:challenge=>filters(context(),challenge),onChange:()=>{sync();tool.challengeOptimizer?.sync();},getResultCharts:()=>result?.rows.map(r=>r.song).filter(Boolean)??[]});
 mainScope=scopeControls.main;challengeScope=scopeControls.challenge;
 if(q('team')){
   q('team').addEventListener('focus',challengeTeams);
   q('team').addEventListener('change',()=>{
     const value=q('team').value;
     if(value==='current')return;
     try {
       const team=tool.teamWorkspaceContext.store.read().teams.find(t=>t.id===value);
       chooseChallenge(team?.draft);
     }catch(error){chooseChallenge(null);tool.q('team-status').textContent=error.message;}
     sync();
   });
   q('challenge-scope').addEventListener('change',()=>{challengeTeams();sync();});
   q('custom-range').addEventListener('change',()=>sync());
 }
 q('run').addEventListener('click',()=>run());q('continue').addEventListener('click',()=>run());q('cancel').addEventListener('click',()=>{stop(true);const summary=eventYieldStopText(Boolean(result));feedback.finish(summary.label,summary.detail,'stopped');q('continue').hidden=!result;q('status').textContent=scopeSummary(runScopes.main)+'。'+summary.status;});
 root.addEventListener('change',event=>{event.stopPropagation();sync();});
 for(const field of [q('member-band'),q('support-band'),q('challenge-band-scope')])field?.addEventListener('change',()=>sync());
 return {sync,run,invalidate:()=>{key='';stop();sync();},destroy:()=>{stop();syncEventMistakeReferences(q('results'),false);feedback.destroy();scopeControls.destroy();}};
}
