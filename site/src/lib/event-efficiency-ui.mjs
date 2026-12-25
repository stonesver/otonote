import {readToolJson} from '../runtime/tool-startup.mjs';
import {setupTaskWorkbench} from './task-workbench.mjs';
import {createEventTaskSelection,createEventPhaseSelection,defaultEventId} from './event-task-selection.mjs';
import {materializeTeamAssumptions} from './workbench-team-input.mjs';
import {setupQuickOptions} from './tool-quick-options.mjs';
import {currentEventDraft} from './event-team-view.mjs';
import {scopedStorageKey} from './game-servers.mjs';
import {readTeamNavigation,teamEntryId,teamHref} from './team-center-navigation.mjs';
import {setupEventYieldOptimizer} from './event-yield-ui.mjs';
import {setupChallengeOptimizer} from './challenge-optimizer-ui.mjs';
import {registerToolTeamContext, notifyToolTeamChanged, assertToolTeamCompatible} from './shared-team-context.mjs';
import {setupCalculatorSongPicker} from './calculator-song-picker.mjs';
import {createEventEfficiency, eventScoreSongs, planChallengeSpending} from './scoring-rules/event-efficiency.mjs';
import {createTeamDraft,parseTeamDraftSearch,serializeTeamDraftSearch} from './team-draft.mjs';
import {createPersonalGrowthStore, applyPersonalGrowth} from './personal-growth-store.mjs';
import {toolRoute} from './tool-route.mjs';
const fmt=n=>Number(n).toLocaleString('zh-CN',{maximumFractionDigits:2});
const ranks=['D','C','B','A','S','SS'];
const id=value=>Number(value?.split('-').at(-1));
const percent=node=>{if(node.value.trim()==='')throw Error('请填写游戏显示的加成；没有加成时填 0。');const n=Number(node.value);if(!Number.isFinite(n)||n<0||n>100000)throw Error('加成应为 0–100000%');return Math.round(n*100);};
class EventEfficiencyTool extends HTMLElement {
 connectedCallback(){
  if(this.ready)return;this.ready=true;
  const inputs=readToolJson(this.querySelector('[data-event-inputs]'));
  const eventCard=card=>({...card,...inputs.cardVisuals[card.id]});
  this.data={...inputs,memberCards:inputs.memberCards.map(eventCard),supportCards:inputs.supportCards.map(eventCard)};
  this.q=s=>this.querySelector(`[data-${s}]`);
  this.draft=createTeamDraft(parseTeamDraftSearch(location.search,{memberCardIds:new Set(this.data.memberCards.map(c=>c.id)),supportCardIds:new Set(this.data.supportCards.map(c=>c.id)),musicTrackIds:new Set(this.data.tracks.map(t=>t.id))},location.hash).draft);
  this.personalGrowthStore=createPersonalGrowthStore({rules:this.data.rules,vipRanks:this.data.vipRanks});
  try{applyPersonalGrowth(this.draft,this.personalGrowthStore.read());}catch(error){this.q('team-status').textContent=`个人养成未载入：${error.message}`;}
  if(this.draft.selectedSongId)this.q('song').value=this.draft.selectedSongId;
  const linked=new URLSearchParams(location.search);
  if(linked.get('fromChart')==='1'){
   this.q('pool').value='selected';
   this.q('yield-songs').value='selected';
  }
  const eventId=defaultEventId(this.data.rules.tables.Event.filter(row=>[...this.q('event').options].some(option=>option.value===String(row._id))),linked.get('eventId'));
  if(eventId!=null)this.q('event').value=eventId;
  for(const [param,field] of [['eventMode','mode'],['eventId','event'],['scoreRank','rank'],['boost','boost'],['cost','cost']]){
   if(param==='scoreRank'&&(linked.get('apBasis')==='ap_timing'||this.draft.modifiers.performanceScenario?.profile==='ap_timing'))continue;
   const value=linked.get(param),node=this.q(field);if(value!=null&&[...node.options].some(o=>o.value===value))node.value=value;
  }
  if(['expectedScore','minimumScore','maximumScore'].includes(linked.get('apBasis')))this.q('yield-basis').value=linked.get('apBasis');

  this.challengeOptimizer=setupChallengeOptimizer(this);
  this.yieldOptimizer=setupEventYieldOptimizer(this);
  this.songPicker=setupCalculatorSongPicker(this,{getSelection:()=>this.draft,allowedTrackIds:()=>this.q('mode').value!=='ordinary'?new Set(eventScoreSongs(this.data.rules.tables,Number(this.q('event').value)).map(r=>`music-${r._liveMusicId}`)):null,onSelect:selection=>{
   Object.assign(this.draft,selection);
   this.q('song').value=selection.selectedSongId;
   this.render();
   if(this.dataset.task==='challenge')this.rememberEventTask();
  }});
  this.addEventListener('change',event=>{if(event.target.closest('[data-card-dialog]')||event.target.closest('[data-song-picker]'))return;if(event.target.matches('[data-mode]')&&this.dataset.task==='team'){const {mode,songScope,...selection}=this.yieldPhases.switchTo(this.q('mode').value,songState());Object.assign(this.draft,selection);this.q('song').value=selection.selectedSongId??'';this.q('yield-songs').value=songScope;}if(event.target.matches('[data-mode],[data-event]'))this.songPicker?.reset();if(event.target.matches('[data-event]'))setTask(this.dataset.task);else this.render();});this.q('suggest').addEventListener('click',()=>this.suggest());
  this.q('copy-bonus').addEventListener('click',()=>{if(this.rewardBP!=null){this.q('challenge-bonus').value=this.rewardBP/100;this.q('challenge-point-bonus').value=this.eventPointBP/100;this.render();}});
  this.q('save').addEventListener('click',()=>{if(this.current){this.saved={...this.current};this.render();}});
  const bonusPanel=this.querySelector('.event-quick-bonus');
  const key=scopedStorageKey('team-center');
  const entryId=teamEntryId();
  const restoreId=new URLSearchParams(location.hash.slice(1)).get('event-state');
  let restored=history.state.eventSelection;
  const saved=readTeamNavigation('event:ordinary')?.eventSelection;
  if(saved&&(saved.entryId===entryId||saved.entryId===restoreId))restored=saved;
  if(restored?.key!==key||restored.eventId!==eventId||restored.release!==this.data.rules.sourceReleaseId)restored=null;
  const initialTask=['team','challenge','quick'].includes(linked.get('eventTask'))?linked.get('eventTask'):'team';
  const songState=()=>({selectedSongId:this.draft.selectedSongId,selectedDifficulty:this.draft.selectedDifficulty,mode:this.q('mode').value,songScope:this.q('yield-songs').value});
  const initial=restored?.tasks[initialTask];
  if(initial){
   this.q('mode').value=initial.mode;
   this.q('yield-songs').value=initial.songScope;
   this.q('pool').value=restored.pool;
   this.draft.selectedSongId=initial.selectedSongId;
   this.draft.selectedDifficulty=initial.selectedDifficulty;
  }
  const selections=createEventTaskSelection(initialTask,songState(),restored?.tasks);
  this.yieldPhases=createEventPhaseSelection(selections.snapshot(songState()).team,restored?.phases);
  this.eventSelection=()=>{
   // Progress is an overlay. Its return destination is yield, even after a rush shortcut.
   const task=this.hasAttribute('data-trial-active')?'trial':this.dataset.task;
   return {key,entryId,task,eventId:this.q('event').value,release:this.data.rules.sourceReleaseId,
    pool:this.q('pool').value,tasks:selections.snapshot(songState()),phases:this.yieldPhases.snapshot()};
  };
  const setTask=requested=>{
   const trial=this.isTrial(),task=trial&&requested==='quick'?'team':requested;
   const {mode,songScope,...selection}=selections.switchTo(task,songState());
   Object.assign(this.draft,selection);
   this.q('song').value=selection.selectedSongId??'';
   const field=this.q('mode');
   field.querySelector('[value=trial]').hidden=!trial;
   field.querySelector('[value=challenge]').hidden=trial;
   field.value=mode;
   if(task!=='challenge'&&field.selectedOptions[0]?.hidden)field.value=trial?'trial':'ordinary';
   this.q('yield-songs').value=songScope;
   this.dataset.task=task;
   for(const b of this.querySelectorAll('[data-event-task]')){
    b.hidden=trial&&b.dataset.eventTask==='quick';
    b.setAttribute('aria-pressed',String(b.dataset.eventTask===task));
   }
   this.q('bonus-source').value=task==='quick'?'manual':'team';
   bonusPanel.open=task==='quick';this.render();this.taskWorkbench?.refresh();
  };
  for(const b of this.querySelectorAll('[data-event-task]'))b.addEventListener('click',()=>setTask(b.dataset.eventTask));
  this.shortcuts=setupQuickOptions(this);
  this.addEventListener('input',event=>{if(event.target.matches('[data-manual-bonus],[data-manual-point-bonus],[data-budget],[data-start-cp]'))this.render();});
  setTask(initialTask);
  this.teamWorkspaceCleanup=registerToolTeamContext(this,{
   data:this.data,rules:this.data.rules,label:'活动队伍',getDraft:()=>currentEventDraft(this),
   getRestrictions:()=>this.q('mode').value!=='ordinary'?{
    allowedTrackIds:eventScoreSongs(this.data.rules.tables,Number(this.q('event').value)).map(row=>`music-${row._liveMusicId}`)
   }:{},
   invalidate:()=>{this.challengeOptimizer?.invalidate();this.yieldOptimizer?.invalidate();},
   applyDraft:draft=>{if(this.dataset.task==='quick'){const state=selections.switchTo('team',songState());this.q('mode').value=state.mode;this.q('yield-songs').value=state.songScope;}this.draft=createTeamDraft(draft);this.q('song').value=this.draft.selectedSongId??'';this.q('bonus-source').value='team';this.dataset.task=this.dataset.task==='challenge'?'challenge':'team';for(const button of this.querySelectorAll('[data-event-task]'))button.setAttribute('aria-pressed',String(button.dataset.eventTask===this.dataset.task));this.render();this.taskWorkbench?.refresh();}
  });
  setupTaskWorkbench(this,'event');
  if(linked.get('fromChart')==='1')this.q('team-status').textContent='已带入当前队伍与谱面，收益按所选活动的正拍规则重新计算。';
  else if(linked.get('apBasis')==='ap_timing'||this.draft.modifiers.performanceScenario?.profile==='ap_timing')this.q('team-status').textContent='已带入队伍和养成；收益按正拍估分。';
  else if(linked.has('apBasis'))this.q('team-status').textContent='已带入 AP 预测的队伍、歌曲和估计档位，可按实打调整。';
 }
 disconnectedCallback(){this.taskWorkbench?.destroy();this.teamWorkspaceCleanup?.();this.shortcuts?.destroy();this.challengeOptimizer?.destroy();this.yieldOptimizer?.destroy();}
 rememberEventTask(){
  const url=new URL(location.href),params=url.searchParams;
  const selection=this.eventSelection();
  const task=selection.task;
  const chart=selection.tasks[task==='trial'?'team':task];
  params.set('eventMode',chart.mode);
  for(const [key,value] of [['song',chart.selectedSongId],['difficulty',chart.selectedDifficulty]]){
   if(value&&task!=='trial')params.set(key,value);else params.delete(key);
  }
  // The fragment shares cards. A previous chart must not resurface when the query is empty.
  const hash=new URLSearchParams(url.hash.slice(1));
  if(hash.has('team-draft')){
   const draft=new URLSearchParams(hash.get('team-draft'));
   draft.delete('song');draft.delete('difficulty');
   hash.set('team-draft','?'+draft);
   url.hash=hash.toString();
  }
  params.set('eventId',this.q('event').value);
  params.set('eventTask',task);
  history.replaceState({...history.state,eventSelection:selection},'',url);
 }
 isTrial(){return this.data.rules.tables.Event.find(row=>row._id===Number(this.q('event').value))?._eventType===2;}
 model(){return createEventEfficiency({tables:this.data.rules.tables,sourceReleaseId:this.data.rules.sourceReleaseId,eventId:Number(this.q('event').value)});}
 suggest(){this.yieldOptimizer?.run();}
 render(){
  this.draft=materializeTeamAssumptions(this.draft,this.data,this.teamWorkspaceContext?.inventory);
  this.current=null;this.rewardBP=null;this.eventPointBP=null;this.canEstimateTeam=false;
  const mode=this.q('mode').value,manual=this.q('bonus-source').value==='manual';
  if(this.dataset.task==='team'&&mode==='challenge')this.q('yield-songs').value='selected';
  this.q('manual-wrap').hidden=!manual;this.q('boost').disabled=mode==='challenge';this.q('cost').disabled=mode!=='challenge';
  this.shortcuts?.sync();
  this.q('unit').textContent=mode==='challenge'?'徽章 / 挑战 pt':'徽章 / 火';
  this.q('rewards').replaceChildren();this.q('cycle').textContent='';this.q('comparison').textContent='';
  this.q('boost-wrap').hidden=mode==='challenge';this.q('cost-wrap').hidden=mode!=='challenge';
  this.q('budget-details').hidden=this.isTrial()||mode==='challenge';
  this.q('pool-hint').textContent=this.q('pool').value==='reference'?'全卡库按卡片满养成比较；账号、乐器和 TGW 使用页面设置，不代表实际持有。':this.q('pool').value==='owned'?'使用已保存卡库的实际等级、突破、觉醒与技能，比较队伍和歌曲。':'保留当前十张卡，比较队长、留影配对和歌曲；缺失养成沿用计算器默认值。';
  this.q('mode-hint').textContent=this.isTrial()?'按每场耗火计算活动 pt 与徽章。':mode==='challenge'?'挑战演出消耗挑战 pt，不耗火。下方仅展示本活动的挑战歌曲。':'普通演出获得徽章、活动 pt 和挑战 pt；后者还能用于挑战演出。';
  this.q('rank-hint').textContent=mode==='challenge'?'填写活动内挑战的稳定评分；普通歌曲估分不包含挑战专属加成。':'填写稳定评分。可用下方分数计算辅助判断，最终以游戏内结算为准。';
  this.songPicker?.refresh();
  const allowed=mode!=='ordinary'?eventScoreSongs(this.data.rules.tables,Number(this.q('event').value)).map(r=>`music-${r._liveMusicId}`):null;
  if(allowed&&!allowed.includes(this.q('song').value)){this.q('song').value='';this.draft.selectedSongId=null;this.draft.selectedDifficulty=null;this.songPicker?.sync();}
  this.q('selected-song').textContent=this.q('song').value?`${this.q('song').selectedOptions[0].textContent} · ${(this.draft.selectedDifficulty??'expert').toUpperCase()}`:'选择一首歌曲';
  this.q('save').disabled=true;this.q('copy-bonus').disabled=true;
  for(const key of ['value','bonus','point-bonus','badges','points','cp'])this.q('summary-'+key).textContent='—';
  this.q('summary-unit').textContent=mode==='challenge'?'徽章 / 挑战 pt':'徽章 / 火';
  this.q('summary-title').textContent='先准备活动队伍';this.q('summary-context').textContent='选择五组卡牌，或直接填写加成。';this.q('next-step').textContent='推荐候选后，确认卡片突破与稳定评分。';
  this.q('result-caption').textContent='完成队伍或填写加成后，即可查看收益。';
  try{
   if(this.isTrial()&&this.dataset.task==='challenge'){this.q('bonus').textContent='试炼曲按本期歌曲属性和队伍能力加成估分。';return;}
   const model=this.model();
   if(!manual)assertToolTeamCompatible(this.teamWorkspaceContext);
   const slots=this.draft.slots.map(slot=>({memberId:id(slot.memberCardId),supportId:id(slot.supportCardId),memberRank:this.draft.modifiers.growth?.[slot.memberCardId]?.rank??1,supportRank:this.draft.modifiers.growth?.[slot.supportCardId]?.rank??1}));
   if(!manual){const missing=slots.reduce((n,s)=>n+Number(!s.memberId)+Number(!s.supportId),0);if(missing)throw Error(`还差 ${missing} 张卡片。可点击「推荐队伍＋歌曲收益」，或打开“卡库与队伍”选择。`);const members=slots.map(s=>this.data.rules.tables.MemberCard.find(c=>c._id===s.memberId)?._characterID);if(new Set(members).size!==5)throw Error('一支队伍只能使用五位不同角色，请更换重复角色的成员卡。');if(new Set(slots.map(s=>s.supportId)).size!==5)throw Error('同一张留影不能放入多个位置，请更换重复留影。');}
   let teamBonuses;try{teamBonuses=model.teamBonus(slots);this.canEstimateTeam=true;}catch(error){if(!manual)throw error;}
   const bonuses=manual?{rewardBP:percent(this.q('manual-bonus')),eventPointBP:percent(this.q('manual-point-bonus'))}:teamBonuses;
   const bp=bonuses.rewardBP,pointBP=bonuses.eventPointBP;this.rewardBP=bp;this.eventPointBP=pointBP;
   this.q('bonus').textContent=`道具加成 +${fmt(bp/100)}% · 活动 pt 加成 +${fmt(pointBP/100)}%。两者分别计算。${this.isTrial()?'':'挑战 pt 不受这两项加成影响。'}`;
   this.draft.selectedSongId=this.q('song').value;this.draft.selectedDifficulty??='expert';
   this.q('score-link').href=toolRoute('/tools/song-calculator/',location.pathname)+serializeTeamDraftSearch(this.draft);
   this.q('score-link').hidden=!this.canEstimateTeam||mode!=='ordinary'||!this.draft.selectedSongId;
   if(mode==='gekisou')this.q('score-link').href+='&scoreMode=gekisou';
   const opts={mode,rewardBP:bp,eventPointBP:pointBP,liveBoost:mode==='challenge'?0:Number(this.q('boost').value),challengeCost:Number(this.q('cost').value)};
   for(let scoreRank=2;scoreRank<=7;scoreRank++){
    const r=model.rewards({...opts,scoreRank}),tr=document.createElement('tr');tr.setAttribute('aria-current',String(scoreRank===Number(this.q('rank').value)));
    for(const value of [ranks[scoreRank-2],r.challengePoints,r.eventPoints,r.badges,mode==='challenge'?r.badgesPerChallengePoint:r.badgesPerBoost]){const td=document.createElement('td');td.textContent=value==null?'—':typeof value==='number'?fmt(value):value;tr.append(td);}this.q('rewards').append(tr);
    if(scoreRank===Number(this.q('rank').value))this.current={...r,title:this.q('song').value?this.q('song').selectedOptions[0].textContent:'未指定歌曲'};
   }
   const current=this.current;this.q('save').disabled=false;this.q('copy-bonus').disabled=false;
   this.q('summary-title').textContent=`${ranks[current.scoreRank-2]} 评分 · ${mode==='challenge'?current.challengeCost+' pt':current.liveBoost+' 火'}`;
   this.q('summary-context').textContent=this.q('song').value?`${current.title} · ${(this.draft.selectedDifficulty??'expert').toUpperCase()}`:'按游戏评分与填写的加成计算，无需选择歌曲';
   this.q('summary-value').textContent=(mode==='challenge'?current.badgesPerChallengePoint:current.badgesPerBoost)==null?'—':fmt(mode==='challenge'?current.badgesPerChallengePoint:current.badgesPerBoost);
   for(const [key,value] of [['bonus','+'+fmt(bp/100)+'%'],['point-bonus','+'+fmt(pointBP/100)+'%'],['badges',fmt(current.badges)],['points',fmt(current.eventPoints)],['cp',fmt(current.challengePoints)]])this.q('summary-'+key).textContent=value;
   this.q('next-step').textContent=this.dataset.task==='quick'?'调整加成、评分或耗火，结果会立即更新。也可记住方案再比较。':!this.q('song').value?'下一步：选择歌曲与难度，确认能否稳定达到这个评分。':mode==='challenge'?'确认活动内评分后，可记住方案，换一支队伍比较。':'可记住当前方案，再换卡或改变稳定评分，查看同耗火收益差异。';
   this.q('result-caption').textContent=`高亮行是当前 ${ranks[current.scoreRank-2]} 评分，每次${mode==='challenge'?'消耗 '+current.challengeCost+' 挑战 pt':'消耗 '+current.liveBoost+' 火'}，道具加成 +${fmt(bp/100)}%、活动 pt 加成 +${fmt(pointBP/100)}%。`;
   if(this.saved){const s=this.saved,r=this.current;this.q('comparison').textContent=s.eventId!==r.eventId||s.mode!==r.mode||s.liveBoost!==r.liveBoost||s.challengeCost!==r.challengeCost?'已保存方案与当前活动、模式或消耗不同，请使用相同条件比较。':`已保存：${s.title} · ${ranks[s.scoreRank-2]} · 道具 +${fmt(s.rewardBP/100)}% / 活动 pt +${fmt(s.eventPointBP/100)}% · ${fmt(s.badges)} 徽章。当前每次${r.badges>=s.badges?'多':'少'} ${fmt(Math.abs(r.badges-s.badges))} 徽章，活动 pt ${r.eventPoints>=s.eventPoints?'多':'少'} ${fmt(Math.abs(r.eventPoints-s.eventPoints))}。`;}
   if(this.isTrial())return;
   if(mode==='challenge'){this.q('cycle').textContent='切换普通或激奏演出，计算刷取与后续挑战的完整预算。';return;}
   try{const budget=Number(this.q('budget').value),start=Number(this.q('start-cp').value),boost=opts.liveBoost;
   if(!Number.isInteger(budget)||budget<1||budget>10000||!Number.isInteger(start)||start<0||start>1000000)throw Error('请使用范围内的整数预算。');
   if(!boost){this.q('cycle').textContent='0 火没有每火比值；设置至少 1 火可计算预算。';return;}
   const normalPlays=Math.floor(budget/boost),challengeBonus=percent(this.q('challenge-bonus')),challengePointBonus=percent(this.q('challenge-point-bonus'));
   const challengeOptions=this.data.rules.tables.ChallengeMusicBoostBonus.map(r=>model.rewards({mode:'challenge',scoreRank:Number(this.q('challenge-rank').value),rewardBP:challengeBonus,eventPointBP:challengePointBonus,challengeCost:r._consumedChallengePointCount}));
   const plan=planChallengeSpending(challengeOptions,start+normalPlays*this.current.challengePoints);
   const badges=normalPlays*this.current.badges+plan.badges,points=normalPlays*this.current.eventPoints+plan.eventPoints;
   this.q('cycle').textContent=`普通阶段 ${normalPlays} 次，消耗 ${normalPlays*boost} 火，预算余 ${budget-normalPlays*boost} 火；挑战 ${plan.plays} 次（${plan.consumption.map(r=>r.cost+' pt × '+r.plays).join('，')||'挑战 pt 不足'}）。共 ${fmt(badges)} 徽章、${fmt(points)} 活动 pt；剩余 ${plan.remainingCP} 挑战 pt。${start?'总收益含已有挑战 pt，不能全归为本次耗火收益。':normalPlays?`折合 ${fmt(badges/(normalPlays*boost))} 徽章 / 火。`:''}`;
  }catch(e){this.q('cycle').textContent=e.message;}
  }catch(e){this.q('bonus').textContent=e.message;this.q('score-link').hidden=true;}
  finally{if(this.dataset.task==='team')this.yieldPhases?.capture({selectedSongId:this.draft.selectedSongId,selectedDifficulty:this.draft.selectedDifficulty,mode,songScope:this.q('yield-songs').value});notifyToolTeamChanged(this.teamWorkspaceContext);this.q('ap-link').href=teamHref('batch',{draft:currentEventDraft(this),params:{eventMode:mode==='challenge'?'challenge':'ordinary',eventId:Number(this.q('event').value),boost:Number(this.q('boost').value),cost:Number(this.q('cost').value)}});this.challengeOptimizer?.sync();this.yieldOptimizer?.sync();this.shortcuts?.sync();}
 }
}
if(!customElements.get('event-efficiency-tool'))customElements.define('event-efficiency-tool',EventEfficiencyTool);
