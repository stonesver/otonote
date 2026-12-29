import {activeTrial,stageTrialTarget,isGekisouGoal,trialTasks,planTrials,splitTrialGroup,difficulties} from './trial-tasks.mjs';
import {availableTasks,completedLevels,pendingTrialSelection,trialSongProgress,readTrial,recordTasks,trialLevel,trialNames,updateTrial,validateLevels} from './trial-progress.mjs';
import {createWorkbenchDialog,showWorkbenchToast} from './workbench-dialog.mjs';
import {createTeamSearchPlaceholder} from './team-search-placeholder.mjs';
import {teamHref} from './team-center-navigation.mjs';
import {node,songArtwork} from './playlist-song-view.mjs';
import {createTeamWorkspaceStore} from './team-workspace-store.mjs';
import {createTeamCardView} from './team-card-view.mjs';
import {artifact} from '../runtime/content.mjs';
import {resolveArenaStage} from './arena-stage-config.mjs';
import {currentServerContext,GAME_SERVERS} from './game-servers.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {PERFORMANCE_PROFILES} from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import {fixedTeamDraft} from './fixed-team-score.mjs';

const names={ordinary:'自由演出',trial:'试炼演出',gekisou:'激奏演出'};
const preferences={stable:'稳定达标',together:'尽量合做',easy:'低难度优先'};
const profiles={ideal:'理想发挥',steady:'稳定发挥',practice:'练习发挥'};
const modes={smart:'智能安排',single:'单项配队',multiple:'多项合做'};
const guideKey='otonote:trial-guide';
const title=t=>trialNames[t.group-1]??t.label;
const sectionNames=['','COMBO','LUCK','JUST'];
const songIds=plan=>[...new Set(plan.groups.flatMap(g=>g.charts.map(c=>c.trackId)))];
const summary=tasks=>tasks.map(title).join('、');
const hits=n=>n+' 局达标';
const simulated=v=>'模拟 '+v.count+' 局，'+hits(v.joint);
function trialOutcome(v){
  const goals=v.metrics.length;
  if(goals===1)return text(hits(v.joint),'共模拟 '+v.count+' 局');
  if(v.joint)return text(goals+' 项同时达标',simulated(v));
  const most=Math.max(...v.rounds.map(r=>goals-r.missed.length));
  return text('单局最多达标 '+most+' 项','模拟 '+v.count+' 局，均未全部达标');
}
const total=levels=>levels.reduce((n,r)=>n+r.level,0);
const box=(cls,...children)=>{const n=node('div',null,cls);n.append(...children.filter(Boolean));return n;};
const line=(...children)=>box('tt-line',...children);
const text=(name,desc)=>box('tt-text',node('b',name),node('small',desc));
const btn=(label,action,cls='tt-link',selected)=>{
  const b=node('button',label,cls);
  b.type='button';
  if(selected!==undefined)b.setAttribute('aria-pressed',String(selected));
  b.onclick=action;return b;
};
const main=(label,action)=>btn(label,action,'ui-btn-primary');
const tabs=(options,active,action,cls='tt-tabs')=>box(cls,...Object.entries(options).map(([k,label])=>btn(label,()=>action(k),'',active===k)));
function select(label,options,value,action){
  const n=node('select',null,'ui-select'),wrap=node('label',label);
  for(const [key,name] of Object.entries(options))n.add(new Option(name,key));
  n.value=String(value);
  n.onchange=()=>action(n.value);
  wrap.append(n);return wrap;
}
function pop(host,name){
  const d=createWorkbenchDialog(host,name,{className:'tt-dialog',onClose:()=>d.dialog.remove()});
  d.body.addEventListener('change',e=>e.stopPropagation());
  d.body.addEventListener('input',e=>e.stopPropagation());
  return d;
}
function sync(){
  document.dispatchEvent(new CustomEvent('account-hub:open',{detail:{services:['growth'],opener:document.activeElement}}));
}
export function openTrialTasks(host){
  if(host.trialView)return host.trialView.resume();
  const {data,personalGrowthStore:store}=host;
  const {rules}=data,eventId=Number(host.q('event').value);
  const tasks=trialTasks(rules.tables,eventId);
  const teams=createTeamWorkspaceStore({rules});
  const root=node('section',null,'tt-workspace');
  const signal=new AbortController();
  host.querySelector('.tc-play-header').after(root);
  root.addEventListener('change',e=>e.stopPropagation());
  root.addEventListener('input',e=>e.stopPropagation());
  const key=store.key+':trial-plan:'+eventId+':'+rules.sourceReleaseId;
  const tracks=new Map(data.tracks.map(t=>[t.id,t]));
  const cards=new Map([...data.memberCards,...data.supportCards].map(c=>[c.id,c]));
  let profile,event,levels,open,selected=[],plan,undo,worker,group=0,page='top',song=0,variant=0;
  const results=new Map();
  let guideStep=0,invite=true,guideTimer,clearSpotlight;
  let saving=false,batchHome=null;
  const opts={how:'smart',ids:[],partitions:[],mode:'auto',strategy:'stable',allowed:['hard','expert'],scope:'owned',
    profile:'steady',sectionRank:3,trackId:'',bandId:0,allHeal:false,team:''};
  function read(){
    profile=currentServerContext().serverId?store.read():null;
    event=readTrial(profile,eventId);
    levels=completedLevels(tasks,event);
    open=availableTasks(tasks,levels);
    if(guideStep===1&&open.length)guideStep=2;
  }
  function check(expected=event??null){
    const current=readTrial(store.read(),eventId);
    if(JSON.stringify(current??null)!==JSON.stringify(expected)){
      read();reset();throw Error('进度已变化，请按最新记录重新选择。');
    }
  }
  function save(rows,mode,expected){
    check(expected);
    const previous=event;
    saving=true;
    try{
      const base=store.read()??store.empty();
      if(mode==='undo'){
        base.trialEvents=base.trialEvents.filter(e=>e.eventId!==eventId);
        if(undo.previous)base.trialEvents.push(undo.previous);
        store.save(base);
        undo=null;
      }else{
        store.save(updateTrial(base,eventId,rows));
        undo={previous,options:{...opts}};
      }
    }finally{saving=false;}
    read();
  }
  function changed(){
    if(saving)return;
    undo=null;read();
    Object.assign(opts,pendingTrialSelection(opts,open));
    reset();
  }
  window.addEventListener('personal-growth:changed',changed,{signal:signal.signal});
  window.addEventListener('storage',e=>{if(e.key===store.key)changed();},{signal:signal.signal});
  function activeDraft(){
    return opts.scope==='fixed'&&opts.team?teams.read().teams.find(t=>t.id===opts.team)?.draft:host.draft;
  }
  function draftKey(draft){
    return draft&&JSON.stringify([draft.slots,draft.modifiers]);
  }
  let reportDraft;
  host.trialView={
    suspend(){
      stop();endStep();guideStep=0;
      host.classList.remove('tt-show-report');root.remove();
    },
    resume(){
      if(root.isConnected)return;
      host.querySelector('.tc-play-header').after(root);
      if(results.size&&reportDraft!==draftKey(activeDraft()))reset();
      else render();
    },
    close(){
      signal.abort();this.suspend();host.trialView=null;
    }
  };
  function warn(error){showWorkbenchToast(error.message);}
  function details(t){
    const band=data.bands.find(b=>Number(b.id)===t.band);
    return [t.label,t.trialOnly?'试炼曲':'',t.band?(band?.name??'指定乐队')+' 曲':'',
      t.difficulty?t.difficulty.toUpperCase()+'+':'',t.levelFloor?'Lv.'+t.levelFloor+'+':'',t.assistOff?'禁辅助':''].filter(Boolean).join(' · ');
  }
  function edit(){
    const d=pop(host,'编辑已完成等级');
    const baseline=event??null;
    const values=levels.map(r=>({...r}));
    function paint(){
      const presets=line(...[0,5,10,15].map(n=>btn(['未开始','全类 Lv.5','已开 EX','全部完成'][[0,5,10,15].indexOf(n)],()=>{
        values.forEach(p=>p.level=Math.min(n,Math.max(...tasks.filter(t=>t.group===p.group).map(t=>t.level))));paint();
      },'ui-btn-outline')));
      if(values.some(p=>p.level==null)&&values.some(p=>p.level!=null)){
        presets.classList.add('tt-presets');
        presets.prepend(btn('仅将未读取项设为未开始',()=>{
          for(const p of values)if(p.level==null)p.level=0;
          paint();
        },'ui-btn-outline'));
      }
      const fields=values.map(row=>{
        const options=Object.fromEntries(tasks.filter(t=>t.group===row.group).map(t=>[t.level,trialLevel(t.level)]));
        return select(trialNames[row.group-1],{'':'未读取',0:'未开始',...options},row.level??'',v=>row.level=v===''?null:+v);
      });
      const status=node('p','填写游戏里已经通过的等级。主页显示下一项目标。');
      const apply=main('保存进度',()=>{
        try{
          validateLevels(tasks,values);
          save(values.map(p=>({tryType:p.group,level:p.level})),'edit',baseline);
          opts.how='smart';opts.partitions=[];d.close();reset(true);
        }catch(e){
          status.textContent=e.message;
          if(JSON.stringify(event??null)!==JSON.stringify(baseline)){
            apply.disabled=true;
            status.append(btn('重新编辑',()=>{d.close();edit();}));
          }
        }
      });
      d.body.replaceChildren(presets,box('tt-grid',...fields),status,box('tt-bar',btn('取消',()=>d.close()),apply));
    }
    paint();d.open();
  }
  function progress(){
    const d=pop(host,'八类试炼进度');
    d.body.append(line(node('strong','已完成等级'),btn('编辑进度',()=>{d.close();edit();})));
    for(const p of levels){
      const t=tasks.find(t=>t.group===p.group&&t.level===p.level+1);
      d.body.append(line(text(trialNames[p.group-1],p.level==null?'未读取':t?trialLevel(t.level)+' · '+details(t):'全部完成'),node('b',trialLevel(p.level))));
    }
    const record=trialSongProgress(rules.tables,eventId,event);
    if(record.songs.length){
      const {songs,total,complete,next,highest}=record;
      d.body.append(line(node('h3','试炼曲最高分'),node('b',(complete?'合计 ':'已读取 ')+total.toLocaleString())));
      if(!complete)d.body.append(node('p','部分曲目未读取，暂不计算奖励差额。'));
      else if(highest)d.body.append(node('p',next?'距 '+next.toLocaleString()+' 分奖励还差 '+(next-total).toLocaleString()+' 分':'已达到最高分数门槛'));
      for(const {trackId,score} of songs){
        const track=tracks.get(trackId);
        const row=line(text(track?.title??'未收录曲目',score==null?'未读取':score.toLocaleString()+' 分'));
        const diffs=data.charts.filter(c=>c.trackId===trackId&&c.analysisDataUrl);
        if(diffs.length){
          diffs.sort((a,b)=>b.level-a.level);
          const difficulty=(diffs.find(c=>opts.allowed.includes(c.difficulty))??diffs[0]).difficulty;
          const a=node('a','去冲分','ui-btn-outline');
          a.dataset.astroPrefetch='false';
          a.href=teamHref('event',{params:{eventId,eventTask:'challenge',eventMode:'trial',song:trackId,difficulty}});
          a.onclick=e=>{
            if(e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
            e.preventDefault();
            d.close();
            const tab=host.querySelector('[data-event-task="challenge"]');
            tab.click();
            host.songPicker.applySelection({selectedSongId:trackId,selectedDifficulty:difficulty});
            tab.focus({preventScroll:true});
          };
          row.append(a);
        }else row.append(node('small','无可用谱面'));
        d.body.append(row);
      }
    }
    const rewards=rules.tables.TryLevelReward?.filter(r=>r._eventId===eventId)??[];
    if(rewards.length&&!levels.some(p=>p.level==null)){
      const choose=node('details');choose.append(node('summary','按等级奖励安排任务'));
      for(const reward of rewards){
        const left=levels.filter(p=>p.level<reward._level).length;
        if(left)choose.append(line(node('span',trialLevel(reward._level)+' · 还差 '+left+' 类'),
          btn('安排下一局',()=>{d.close();change({how:'multiple',ids:open.filter(t=>t.level<=reward._level).map(t=>t.id),trackId:'',mode:'auto'});})));
      }
      if(choose.children.length>1)d.body.append(choose);
    }
    d.body.append(box('tt-bar',btn('账号同步',()=>{d.close();sync();}),main('完成',()=>{
      d.close();
      if(guideStep===1&&open.length)moveGuide(2);
    })));
    d.open();
  }
  function syncLabel(){
    const time=profile?.trialReadAt?new Date(profile.trialReadAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):'';
    return event?.manual?'本地记录':event?time+' 已同步':'账号同步';
  }
  function status(){
    const unknown=levels.some(p=>p.level==null);
    const header=line(btn('试炼进度 '+(unknown?'待确认':total(levels)+' / '+tasks.length),progress,'tt-title'),
      box('tt-buttons',undo&&btn('撤销',()=>{
        try{const restore=undo;save(null,'undo');Object.assign(opts,restore.options);reset();}catch(e){warn(e);}
      }),btn(syncLabel(),sync),btn('编辑',edit)));
    if(unknown)return box('tt-panel',header,node('p','未读取的等级不会按零级处理。可同步账号，也可手动确认后开始。'),line(btn('查看已读取项',progress),btn('手动填写',edit,'ui-btn-outline')));
    const low=Math.min(...levels.map(p=>p.level));
    const reward=rules.tables.TryLevelReward?.filter(r=>r._eventId===eventId&&r._level>low).sort((a,b)=>a._level-b._level)[0];
    const labels=['分数','LIFE','判定','连击','激奏分','JUST','COMBO','LUCK'];
    const bars=box('tt-meter',...levels.map(({group,level})=>{
      const bar=node('progress');bar.max=tasks.filter(t=>t.group===group).length;bar.value=level;
      bar.setAttribute('aria-label',trialNames[group-1]);bar.dataset.group=group;
      const meter=box('tt-category',node('small',labels[group-1]),bar);
      meter.title=trialNames[group-1]+' · '+trialLevel(level);
      return meter;
    }));
    return box('tt-panel tt-progress',header,bars,line(node('small','全类 '+trialLevel(low)),reward?
      btn('距 '+trialLevel(reward._level)+' 奖励还差 '+levels.filter(p=>p.level<reward._level).length+' 类',()=>{
        change({how:'multiple',ids:open.filter(t=>t.level<=reward._level).map(t=>t.id),mode:'auto',trackId:''});
      }):btn('全部进度',progress)));
  }
  // Only the task partition changes during a split or a local progress update.
  function completedGroups(){
    return plan.groups.map((g,i)=>({...g,report:results.get(i)})).filter(g=>g.report);
  }
  function reuseReports(cached){
    if(!cached.length||reportDraft!==draftKey(activeDraft()))return;
    plan.groups.forEach((g,i)=>{
      const hit=cached.find(old=>old.mode===g.mode&&old.tasks.length===g.tasks.length&&old.tasks.every(t=>g.tasks.includes(t)));
      if(hit)results.set(i,hit.report);
    });
  }
  function record(rows){
    check();
    const d=pop(host,'记录本局结果'),marked=new Set(),baseline=event??null;
    const submit=main('确认记录',()=>{
      try{
        const cached=completedGroups();
        const ids=selected.filter(t=>!marked.has(t.id)).map(t=>t.id);
        save(recordTasks(tasks,levels,[...marked]),'record',baseline);
        guideStep=0;
        Object.assign(opts,ids.length?{ids,how:'multiple'}:{ids,how:'smart',mode:'auto',partitions:[],trackId:''});
        reset(true);
        const nextPlan=plan;
        const actions=box('tt-bar',btn('查看进度',()=>d.close()));
        if(plan.groups.length&&!plan.blocked.length){
          const label=ids.length?'继续剩余 '+selected.length+' 项':'重新安排下一局';
          actions.append(main(label,()=>{
            d.close();
            if(plan!==nextPlan)return;
            reuseReports(cached);
            pickGroup(results.keys().next().value??0);
          }));
        }
        d.body.replaceChildren(node('h3','已记录 '+marked.size+' 项'),node('p',ids.length?'待完成 · '+summary(selected):'已更新本期进度。'),actions);
      }catch(e){d.close();warn(e);}
    });
    submit.disabled=true;
    d.body.append(node('p','只勾选游戏中实际通过的任务，每类推进一级。'));
    for(const t of rows){
      const b=btn(null,()=>{
        if(marked.has(t.id))marked.delete(t.id);else marked.add(t.id);
        b.setAttribute('aria-pressed',String(marked.has(t.id)));
        submit.disabled=!marked.size;submit.textContent='确认记录 '+marked.size+' 项';
      },'tt-task',false);
      b.dataset.group=t.group;
      b.append(text(title(t)+' · '+trialLevel(t.level),details(t)));d.body.append(b);
    }
    d.body.append(box('tt-bar',btn('取消',()=>d.close()),submit));d.open();
  }
  function change(patch,advanceFrom,allowMore=false){
    if(['ids','how','strategy','mode'].some(k=>k in patch))opts.partitions=[];
    const advance=guideStep===advanceFrom;
    if(advance&&!allowMore)guideStep++;
    Object.assign(opts,patch);reset(false,advance&&allowMore);
    if(advance&&allowMore&&selected.length&&(guideStep===2||!plan.blocked.length)){
      // Leave time for another task or difficulty before moving the focus.
      guideTimer=setTimeout(()=>moveGuide(advanceFrom+1),1400);
    }
  }
  function reset(top=false,keepScroll=false){
    worker?.terminate();worker=null;batchHome=null;results.clear();group=song=variant=0;page='top';
    const min=Math.min(...open.map(t=>t.level));
    selected=opts.how==='smart'?open.filter(t=>t.level===min):open.filter(t=>opts.ids.includes(t.id));
    opts.ids=selected.map(t=>t.id);
    plan=planTrials(data,selected,opts);
    try{sessionStorage.setItem(key,JSON.stringify(opts));}catch{ /* Keep the current plan in memory. */ }
    render(!keepScroll);
    if(top&&!guideStep)scrollTop();
  }
  function scrollTop(){window.scrollTo({top:0,behavior:'instant'});}
  function taskGrid(){
    const choices=tabs(modes,opts.how,how=>change({how,ids:how==='single'?[selected[0]?.id??open[0]?.id]:opts.ids,trackId:''},how==='smart'?2:null));
    const cells=box('tt-cards');
    for(const p of levels){
      const t=tasks.find(t=>t.group===p.group&&t.level===p.level+1);
      if(!t)continue;
      const on=opts.ids.includes(t.id);
      const b=btn(null,()=>{
        const multi=opts.how==='multiple';
        change({how:multi?'multiple':'single',ids:multi?(on?opts.ids.filter(id=>id!==t.id):[...opts.ids,t.id]):[t.id],trackId:''},2,multi);
      },'tt-task',on);
      b.disabled=!open.includes(t);b.dataset.group=t.group;
      b.append(line(node('b',title(t)),node('strong',trialLevel(t.level))),node('small',b.disabled?'等待其他类别解锁':details(t)));
      cells.append(b);
    }
    const action=opts.how==='multiple'?btn(selected.length===open.length?'清空':'全选可做',()=>change({ids:selected.length===open.length?[]:open.map(t=>t.id),trackId:''},2,true)):btn('全部进度',progress);
    const hint=line(node('small',opts.how==='smart'?'已选进度最低的 '+selected.length+' 项':'已选 '+selected.length+' 项'),action);
    hint.classList.add('tt-selection');
    return box('tt-target',line(node('h2','本局目标'),choices),cells,hint);
  }
  function performanceSettings(){
    return opts.custom??PERFORMANCE_PROFILES.find(p=>p.id===opts.profile);
  }
  function performanceLine(replay=false){
    const {timingSpreadMs,missRate}=performanceSettings();
    const label=(opts.custom?'自定义':profiles[opts.profile])+' · ±'+timingSpreadMs+' ms · 漏击 '+Number((missRate*100).toFixed(1))+'%';
    const control=btn(null,()=>adjustPerformance(replay),'tt-performance');
    control.setAttribute('aria-label','调整发挥');
    control.setAttribute('aria-haspopup','dialog');
    control.append(node('small',label),node('span','调整发挥'));
    return control;
  }
  function adjustPerformance(replay){
    const d=pop(host,'调整参考发挥');
    const {timingSpreadMs,missRate}=performanceSettings();
    function slider(name,initial,max,step,unit){
      const field=node('label'),caption=node('span'),input=node('input');
      input.type='range';input.min='0';input.max=String(max);input.step=String(step);
      input.setAttribute('aria-label',name);
      input.oninput=()=>{caption.textContent=name+' '+input.value+unit;};
      input.value=String(initial);input.oninput();
      field.append(caption,input);
      return {field,input};
    }
    const spread=slider('时机波动 ±',timingSpreadMs,150,1,' ms');
    const miss=slider('额外漏击率',missRate*100,10,0.1,'%');
    const presets=box('tt-tabs',...Object.entries(profiles).map(([id,label])=>btn(label,()=>{
      const preset=PERFORMANCE_PROFILES.find(p=>p.id===id);
      spread.input.value=String(preset.timingSpreadMs);miss.input.value=String(preset.missRate*100);
      spread.input.oninput();miss.input.oninput();
    },'')));
    d.body.append(node('p','按自己的实际发挥设置。每个音符的时机在所选范围内均匀抽取，另按漏击率模拟失误。'),
      presets,spread.field,miss.field,
      node('p','设置适用于整份计划。修改后会清除旧回放，保留任务、分组和卡库。'),
      box('tt-bar',btn('取消',()=>d.close()),main(replay?'应用并重算本组':'应用',()=>{
        const timingSpreadMs=spread.input.valueAsNumber,missRate=miss.input.valueAsNumber/100;
        const preset=PERFORMANCE_PROFILES.find(p=>p.id in profiles&&p.timingSpreadMs===timingSpreadMs&&p.missRate===missRate);
        const previous=group;
        d.close();
        change({profile:preset?.id??'steady',custom:preset?null:{timingSpreadMs,missRate}});
        if(replay){group=previous;run();}
      })));
    d.open();
  }
  function settings(){
    const groupModes={auto:'自动选择',...names};
    const stageTargets=selected.filter(isGekisouGoal);
    const config=box('tt-panel tt-setup',taskGrid());
    const controls=box('tt-controls',
      select('演出方式',groupModes,opts.mode,mode=>change({mode,trackId:''})),
      select('推荐偏好',preferences,opts.strategy,strategy=>change({strategy})));
    if(opts.scope!=='charts'){
      if(plan.groups.some(g=>g.mode==='gekisou'&&g.tasks.some(t=>t.kind===123||t.kind===99))){
        controls.append(select('各段假定名次',{1:'第 1 名',2:'第 2 名',3:'第 3 名',4:'第 4 名',5:'第 5 名'},opts.sectionRank,v=>change({sectionRank:+v})));
      }
      controls.append(performanceLine());
    }
    if(stageTargets.length)controls.append(btn('带入激奏舞台',()=>stagePicker(stageTargets),'ui-btn-outline'));
    config.append(controls);
    if(opts.partitions.length)config.append(line(node('small','已按回放拆分任务'),btn('恢复自动分组',()=>change({partitions:[]}))));
    if(plan.blocked.length)config.append(line(node('p',summary(plan.blocked)+' 暂无匹配谱面，请调整演出方式或难度。'),btn('重设选曲',()=>change({mode:'auto',trackId:'',allowed:difficulties}))));
    const ids=new Set(plan.groups.flatMap(p=>p.charts.map(c=>c.id)));
    const songs=box('tt-column tt-songs',line(node('h3','歌曲'),tabs({auto:'自动选歌',one:'指定歌曲'},opts.trackId?'one':'auto',v=>v==='auto'?change({trackId:''},3):pickSong())));
    const picker=btn(null,pickSong,'tt-picker');
    const pool=songIds(plan);
    picker.append(box('tt-covers',...pool.slice(0,4).map(id=>songArtwork(tracks.get(id)))),text(opts.trackId?tracks.get(opts.trackId)?.title:'当前分组可选 '+pool.length+' 首',ids.size+' 张可选谱面'),'编辑');
    const difficultyButtons=box('tt-tabs tool-options');
    for(const v of difficulties){
      const toggle=btn(v.toUpperCase(),()=>{
        const allowed=opts.allowed.includes(v)?opts.allowed.filter(x=>x!==v):[...opts.allowed,v];
        if(allowed.length)change({allowed},3,true);else showWorkbenchToast('至少保留一种难度');
      },'',opts.allowed.includes(v));
      toggle.dataset.difficulty=v;
      difficultyButtons.append(toggle);
    }
    songs.append(picker,difficultyButtons);
    const fixed=opts.scope==='fixed';
    const team=box('tt-column tt-roster',line(node('h3','队伍'),tabs({auto:'自动配队',fixed:'固定队伍'},fixed?'fixed':'auto',v=>change({scope:v==='auto'?'owned':'fixed'}))));
    const fields=box('tt-roster-fields');
    team.append(fields);
    if(fixed){
      const saved=teams.read().teams;
      fields.append(select('固定队伍',{'':'当前活动队伍',...Object.fromEntries(saved.map(t=>[t.id,t.name]))},opts.team,team=>change({team},4)));
    }else{
      fields.append(select('卡库范围',{owned:'我的卡库',reference:'全卡库 · 满养成参考',selected:'当前十张卡重配',charts:'只推荐谱面'},opts.scope,scope=>change({scope},4)));
      if(opts.scope==='owned'&&!profile?.inventory?.memberCardIds.length)team.append(line(node('small','尚未导入卡库，可选全卡库参考。'),btn('同步',sync)));
      if(selected.some(t=>t.kind===156))fields.append(select('恢复偏好',{auto:'智能生存',heal:'全奶 · 5 张恢复留影'},opts.allHeal?'heal':'auto',v=>change({allHeal:v==='heal'})));
      if(selected.some(isGekisouGoal))fields.append(select('成员范围',{0:'允许混编',...Object.fromEntries(data.bands.map(b=>[b.id,b.name]))},opts.bandId,v=>change({bandId:+v})));
    }
    config.append(box('tt-split',songs,team));
    return config;
  }
  function pickSong(){
    const d=pop(host,'选择歌曲');
    const search=node('input');search.placeholder='搜索歌曲';search.type='search';
    const pool=opts.trackId?planTrials(data,selected,{...opts,trackId:''}):plan;
    const ids=songIds(pool);
    const allowed=difficulties.filter(v=>opts.allowed.includes(v)).join(' / ').toUpperCase();
    const scope=node('p',allowed+' · '+ids.length+' 首可选');
    if(pool.groups.length===1){
      const {mode,tasks}=pool.groups[0];
      const sections=tasks.filter(t=>t.section).map(t=>sectionNames[t.section]);
      const limits=[mode==='trial'?'仅限本期试炼曲':names[mode]];
      const level=Math.max(...tasks.map(t=>t.levelFloor));
      const difficulty=difficulties.findLast(v=>tasks.some(t=>t.difficulty===v));
      for(const band of data.bands)if(tasks.some(t=>t.band===Number(band.id)))limits.push(band.name);
      if(difficulty)limits.push(difficulty.toUpperCase()+' 及以上');
      if(level)limits.push('Lv.'+level+' 及以上');
      if(sections.length)limits.push('同一首歌需包含 '+sections.join('、')+' 段落');
      scope.append(node('br'),limits.join(' · '));
    }else if(pool.groups.length){
      scope.append(node('br'),'合并显示各组可选歌曲，指定后会重新分组。');
    }
    const list=box('tt-list');
    for(const id of ids){
      const t=tracks.get(id),b=btn(null,()=>{d.close();change({trackId:id},3);},'tt-picker',opts.trackId===id);
      b.append(songArtwork(t),t.title);list.append(b);
    }
    const empty=node('p',ids.length?'当前范围内没有匹配的歌曲。':selected.length?'请调整演出方式、任务或难度。':'请先选择任务。');
    empty.hidden=ids.length>0;
    search.oninput=()=>{
      const term=search.value.trim().toLowerCase();
      for(const b of list.children)b.hidden=!b.textContent.toLowerCase().includes(term);
      empty.hidden=!!list.querySelector('button:not([hidden])');
    };
    d.body.append(scope,search,btn('恢复自动选歌',()=>{d.close();change({trackId:''},3);}),empty,list);d.open();
  }
  async function stagePicker(targets){
    const d=pop(host,'带入激奏舞台');
    d.body.append(node('p','保留原计划。可同时带入激奏分数和匹配的单段目标。抽歌前按乐队固定队伍。'));
    d.open();
    if(activeTrial(rules.tables)!==eventId){d.body.append(node('p','本期试炼不在开放时间内。'));return;}
    if(!targets.length){d.body.append(node('p','请选择激奏分数、JUST、激奏 COMBO 或 LUCK 任务。'));return;}
    try{
      const dataStage=await artifact('projection/arena.json',{optional:true});
      const choices=[];
      const team=results.get(group)?.evaluations[song]?.results[variant]?.team??
        (opts.scope==='fixed'?(opts.team?teams.read().teams.find(t=>t.id===opts.team)?.draft:host.draft):null);
      const power=createFormationCalculator(rules);
      const memberBands=team?.slots.map(slot=>{
        const card=slot.memberCardId&&power.card(slot.memberCardId,'member');
        return rules.tables.Character.find(c=>c._id===card?._characterID)?._bandID;
      });
      for(const band of data.bands){
        let resolved;
        try{resolved=resolveArenaStage(dataStage,{...currentServerContext(),sourceReleaseId:rules.sourceReleaseId,bandId:band.id});}
        catch{continue;}
        const matched=targets.filter(t=>stageTrialTarget(t,resolved));
        if(!matched.length)continue;
        const taskIds=matched.map(t=>t.id).join(',');
        const hasScore=matched.some(t=>t.kind===123);
        const carry=memberBands?.every(id=>id===Number(band.id));
        const a=node('a',null,'tt-picker');
        const mission=sectionNames[resolved.stage.missions[0]];
        const goals=matched.map(t=>title(t)+' ≥ '+t.target.toLocaleString()).join(' · ');
        a.append(text(band.name+' · '+mission+' ×3',goals+' · '+(carry?'保留配对与队长':'按乐队重配')));
        a.onclick=()=>{
          sessionStorage.setItem(store.key+':trial-stage',JSON.stringify({
            release:rules.sourceReleaseId,task:taskIds,band:band.id,eventId,
            reference:opts.scope==='reference'||team?.modifiers.planningScenario?.scope==='reference',
            slots:carry?team.slots:null
          }));
        };
        a.href=teamHref('stage',{params:{band:band.id,season:resolved.season.id,regulation:resolved.regulation.id,trialEvent:eventId,trialTask:taskIds,trialRank:hasScore?opts.sectionRank:null}});
        choices.push({a,count:matched.length});
      }
      d.body.append(...(choices.length?choices.sort((a,b)=>b.count-a.count).map(c=>c.a):[node('p','当前没有可用的匹配场次。可留在激奏演出继续配队。')]));
    }catch(e){d.body.append(node('p',e.message));}
    d.body.append(btn('留在试炼',()=>d.close(),'ui-btn-outline'));
  }
  function stop(){
    finishBatch();
    if(results.size&&!results.has(group))group=results.keys().next().value;
  }
  function finishBatch(){
    worker?.terminate();worker=null;
    if(batchHome==null)return;
    group=batchHome;batchHome=null;song=variant=0;page='top';
  }
  function continueBatch(){
    const next=plan.groups.findIndex((_,i)=>!results.has(i));
    if(next<0){
      finishBatch();render();scrollTop();overview();return;
    }
    group=next;song=variant=0;page='top';run(true);
  }
  function runRemaining(){
    batchHome=group;
    continueBatch();
  }
  function run(continuing=false){
    const active=plan.groups[group];
    if(!active||worker&&!continuing)return;
    try{
      check();
      const draft=activeDraft();
      if(!draft)throw Error('保存的队伍已移除，请重新选择。');
      if(opts.scope==='owned'&&!profile?.inventory?.memberCardIds.length)throw Error('请先同步卡库或选择全卡库参考。');
      const draftId=draftKey(draft);
      if(reportDraft!==draftId)results.clear();
      reportDraft=draftId;
      const job=worker??=new Worker(new URL('./trial-worker.mjs',import.meta.url),{type:'module'});
      worker.onmessage=({data:msg})=>{
        if(worker!==job)return;
        if(msg.progress){root.querySelector('[role=status]').textContent=msg.progress;return;}
        if(msg.error){finishBatch();render();showWorkbenchToast(msg.error);return;}
        results.set(group,msg.report);song=variant=0;page='top';
        if(batchHome!=null){continueBatch();return;}
        finishBatch();render();scrollTop();
      };
      worker.onerror=()=>{if(worker!==job)return;finishBatch();render();showWorkbenchToast('试炼计算中断，请重新尝试。');};
      const input=opts.scope==='owned'?{...draft,modifiers:{...profile.account}}:draft;
      const laterUrls=batchHome==null?null:new Set(plan.groups.flatMap((g,i)=>
        i>group&&!results.has(i)?g.charts.map(c=>c.analysisDataUrl):[]));
      worker.postMessage({rules,group:active,laterUrls,settings:{...opts,bandId:active.tasks.some(isGekisouGoal)?opts.bandId:0,draft:input,inventory:profile?.inventory}});
      render();scrollTop();
    }catch(e){finishBatch();render();warn(e);}
  }
  function pickGroup(i){
    group=i;song=variant=0;page='top';
    if(results.has(group)){render();scrollTop();}else run();
  }
  function groupStatus(report,compact=false){
    if(!report)return '待计算';
    const best=report.evaluations[0]?.results[0];
    if(best)return compact?hits(best.joint):simulated(best);
    return report.issue?'未能评估':report.pool.length?'仅选歌':'无可用谱面';
  }
  function overview(){
    const d=pop(host,'完成计划');
    d.body.append(node('p','点选一组查看队伍和逐项结果。同局通关且完成该组全部任务才算达标。'));
    plan.groups.forEach((g,i)=>{
      const report=results.get(i),row=report?.evaluations[0]?.row;
      const b=btn(null,()=>{d.close();pickGroup(i);},'tt-picker',group===i);
      if(row)b.append(songArtwork(tracks.get(row.trackId)));
      b.append(text('第 '+(i+1)+' 组 · '+summary(g.tasks),names[g.mode]+' · '+groupStatus(report)+(row?' · '+row.title+' '+row.difficulty.toUpperCase():'')));
      d.body.append(b);
    });
    if(results.size<plan.groups.length)d.body.append(main('计算其余 '+(plan.groups.length-results.size)+' 组',()=>{d.close();runRemaining();}));
    d.open();
  }
  function split(report){
    const current=plan.groups[group],parts=splitTrialGroup(current.tasks,report.evaluations);
    const d=pop(host,'按回放拆组');
    d.body.append(node('p','优先保留同一队、同一首歌、同一局通过的任务。其余项目单独选歌和配队。'));
    for(const part of parts)d.body.append(text(summary(part.tasks),part.count?
      '模拟 '+part.total+' 局，最多有 '+part.count+' 局一起通过':'原候选没有通过样本，单独重算'));
    const partitions=plan.groups.flatMap(g=>(g===current?parts:[g]).map(part=>part.tasks.map(t=>t.id)));
    const next=planTrials(data,selected,{...opts,partitions});
    if(next.blocked.length)d.body.append(node('p','拆分后部分任务没有可选谱面，请先调整选曲。'));
    else d.body.append(main('拆为 '+next.groups.length+' 组并重算',()=>{
      d.close();
      const cached=completedGroups();
      change({partitions});
      reuseReports(cached);
      runRemaining();
    }));
    d.open();
  }
  function strategies(){
    const d=pop(host,'比较分组');
    d.body.append(node('p','仅按模式和谱面兼容性分组，不计重试次数。'));
    for(const [strategy,label] of Object.entries(preferences)){
      const next=planTrials(data,selected,{...opts,partitions:[],strategy});
      const b=btn(null,()=>{d.close();change({strategy});run();},'tt-picker',opts.strategy===strategy);
      b.append(text(label+' · '+next.groups.length+' 组',next.groups.map(g=>summary(g.tasks)).join(' / ')));
      d.body.append(b);
    }
    d.open();
  }
  function resultView(report){
    const p=plan.groups[group],item=report.evaluations[song],best=item?.results[variant];
    const result=box('tt-panel');
    if(plan.groups.length>1||opts.how==='multiple'){
      result.append(line(node('h3','完成计划 · '+plan.groups.length+' 组'),box('tt-buttons',plan.groups.length>1&&btn('总览',overview),btn('比较分组',strategies))));
      if(plan.groups.length>1)result.append(box('tt-tabs tt-groups',...plan.groups.map((g,i)=>{
          const b=btn(null,()=>pickGroup(i),'',group===i);
          const report=results.get(i);
          b.setAttribute('aria-label','第 '+(i+1)+' 组 · '+summary(g.tasks)+' · '+groupStatus(report));
          b.append(text('第 '+(i+1)+' 组',groupStatus(report,true)));return b;
        })));
      else if(!item||page==='songs')result.append(node('small',summary(p.tasks)));
    }
    if(plan.groups.length>results.size)result.append(btn('计算其余 '+(plan.groups.length-results.size)+' 组',runRemaining,'ui-btn-outline'));
    result.append(tabs({top:'推荐方案',songs:'逐曲结果',analysis:'详细分析'},page,v=>{
      page=v;
      if(guideStep===6)guideStep=7;
      render();scrollTop();
    },'tt-pages'));
    const pool=report.pool;
    if(page!=='songs'&&(item?.excluded.length||item?.omitted||item?.excludedSkills?.length)){
      const coverage=node('details');
      const pairs=item.excluded.reduce((n,row)=>n+row.pairs,0);
      const message=[item.excludedSkills?.length&&item.excludedSkills.length+' 项技能',pairs&&pairs+' 个配对',item.omitted&&item.omitted+' 支候选队伍'].filter(Boolean).join('、');
      coverage.append(node('summary','部分技能暂不支持 · 已跳过 '+message));
      for(const skill of item.excludedSkills??[])coverage.append(node('p',(cards.get(skill.sourceCardId)?.displayName??skill.sourceCardId)+(skill.family==='LeaderSkill'?' · 仅限制队长位置':' · 暂不参与配队')));
      for(const row of item.excluded)coverage.append(node('p',(cards.get(row.supportId)?.displayName??row.supportId)+' · '+row.pairs+' 个配对'));
      coverage.append(node('p','结果仅比较已支持的队伍，卡库和已保存队伍保持原样。'));
      result.append(coverage);
    }
    const note=report.issue||(report.pool.length?'本次仅筛选谱面。':'没有可回放的匹配谱面，请更换难度或歌曲。');
    if(!item)result.append(node('p',note));
    if(!item&&p.tasks.some(isGekisouGoal))result.append(btn('带入激奏舞台',()=>stagePicker(p.tasks.filter(isGekisouGoal))));
    if(!item&&page==='analysis'){
      result.append(...p.tasks.map(t=>text(title(t),details(t))));return result;
    }
    if(!item||page==='songs'){
      result.append(node('p','共 '+pool.length+' 张可选，已回放 '+report.evaluations.length+' 张，读取失败 '+report.failed+' 张。'));
      if(item)result.append(node('small','每支队伍模拟 '+best.count+' 局，通关并完成'+(p.tasks.length>1?'全部 '+p.tasks.length+' 项任务':'任务')+'才算达标。'));
      const ordered=[...report.evaluations.map(e=>e.row),...pool.filter(c=>!report.evaluations.some(e=>e.row.id===c.id))];
      const list=box('tt-list');
      for(const [i,c] of ordered.entries()){
        const v=report.evaluations[i]?.results[0];
        const row=btn(null,()=>{
          if(v){song=i;variant=0;page='top';render();scrollTop();}
          else location.href=teamHref('single',{draft:fixedTeamDraft(host.draft,c),params:{scoreMode:p.mode==='gekisou'?'gekisou':'ordinary'}});
        },'tt-picker');
        row.append(songArtwork(tracks.get(c.trackId)),text(c.title,c.difficulty.toUpperCase()+' '+c.level+' · '+(c.peaks.length?c.peaks.map(x=>trialNames[x.group-1]+' 第'+x.index+'段 '+x.notes+' 判定').join(' / '):c.judgements+' 个判定')),v?hits(v.joint):'单曲估分');
        list.append(row);
      }
      result.append(list);return result;
    }
    const z=item.row,ref=best.reference;
    const info=box('tt-column',line(text(p.tasks.length>3?p.tasks.length+' 项任务合做':summary(p.tasks),names[p.mode]+' · '+preferences[opts.strategy]),
      trialOutcome(best)));
    const track=box('tt-track',songArtwork(tracks.get(z.trackId)),text(z.title,z.difficulty.toUpperCase()+' '+(z.displayLevel??z.level)),btn('换一首',()=>{page='songs';render();}));
    info.append(box('tt-song-performance',track,performanceLine(true)));
    const metrics=box('tt-metrics');
    info.append(metrics);
    const format=n=>n==null?'无通关样本':n.toLocaleString();
    const jointScore=ref&&p.tasks.length>1;
    const bothScores=p.tasks.some(t=>t.kind===99)&&p.tasks.some(t=>t.kind===123);
    if(ref&&!jointScore)metrics.append(line(text('个人激奏均分 · 估算','各段假定第 '+ref.rank+' 名 · '+ref.cleared+' 局通关'),node('b',format(ref.contribution))));
    p.tasks.forEach((t,i)=>{
      const m=best.metrics[i],value=t.kind===77?(m.best?'FC':'未全连'):format(m.best);
      const gap=t.kind===157?m.best-t.target:t.target-m.best;
      const note=gap>0&&t.kind!==77?(t.kind===157?' · 超出 ':' · 差 ')+format(gap):'';
      const score=t.kind===123||t.kind===99&&ref;
      const row=line(text(title(t)+' · '+trialLevel(t.level)+(score?' · 最佳':''),score?'目标 ≥ '+format(t.target):details(t)),
        best.joint===best.count?box('tt-text',node('b',value)):text(value,hits(m.met)+note));
      row.dataset.group=t.group;metrics.append(row);
    });
    if(jointScore)info.append(node('small',(bothScores?'演出得分与激奏分数都按本局个人激奏分估算。':'')+'各段假定第 '+ref.rank+' 名，含名次奖励。'+ref.cleared+' 局通关，个人均分 '+format(ref.contribution)+'。实际完成以游戏结算为准。'));
    else if(ref)info.append(node('small','按个人激奏最终分估算，含名次奖励。实际完成以游戏结算为准。'));
    if(p.tasks.length>1)info.append(node('small','同一局通关并完成全部任务才算达标。各项最佳值可能来自不同局。'));
    const life=p.tasks.some(t=>t.kind===156);
    if(life)info.append(node('small','最低结束 LIFE '+Math.min(...best.rounds.map(r=>r.life))+' · 局内最低 '+Math.min(...best.rounds.map(r=>r.lowestLife))));
    if(!ref&&!z.peaks.length&&p.tasks.some(t=>[156,157,77].includes(t.kind)))
      info.append(node('small','整曲 '+z.judgements+' 个判定 · '+(p.tasks.some(t=>t.kind===99)?'兼顾得分门槛':'已逐曲比较实际回放')));
    if(z.peaks.length)info.append(node('p',z.peaks.map(peak=>trialNames[peak.group-1]+' 第 '+peak.index+' 段 · '+peak.notes+' 个基础判定').join(' / ')));
    if(p.tasks.some(isGekisouGoal))info.append(btn('带入激奏舞台',()=>stagePicker(p.tasks.filter(isGekisouGoal)),'ui-btn-outline'));
    if(page==='analysis'){
      if(ref){
        info.append(line(node('span','个人自由演出均分 · 对照'),node('b',format(ref.free))));
        if(ref.cleared){
          const input=node('input'),label=node('label','其他玩家激奏贡献合计（可选）'),room=node('b','待填写');
          input.type='text';input.inputMode='numeric';input.placeholder='填写其他玩家合计分';
          input.maxLength=12;input.className='ui-input';
          input.oninput=()=>{
            room.textContent=!input.value?'待填写':/^\d+$/.test(input.value)?format(ref.contribution+Number(input.value)):'请填写非负整数';
          };
          label.append(input);info.append(label,line(node('span','房间估算总分 · 对照'),room));
        }
        info.append(node('small','自由演出和房间分仅供对照，不参与任务排序。'));
      }
      if(p.tasks.length>1||life||ref||p.tasks.some(t=>t.section)){
        info.append(node('h3',p.tasks.length>1?'同局回放明细':ref?'个人激奏分明细':life?'LIFE 回放明细':'单段回放明细'));
        const goals=p.tasks.filter(t=>isGekisouGoal(t)||t.kind===99&&!bothScores);
        best.rounds.forEach((r,i)=>{
          const outcome=!r.cleared?'未通关':r.missed.length?'未通过 · '+summary(p.tasks.filter(t=>r.missed.includes(t.id))):
            p.tasks.length>1?'全部达标':'达标';
          const name='第 '+(i+1)+' 局';
          const counts=goals.map(t=>{
            const value=t.section?r.sections[t.id]:r.score;
            return (t.section?title(t):ref?'个人分':'演出得分')+' '+format(value)+(value<t.target?'（差 '+format(t.target-value)+'）':'');
          });
          if(life)counts.push('最低 LIFE '+format(r.lowestLife)+' · 结束 LIFE '+format(r.life));
          const stats=counts.join(' · ');
          info.append(stats?text(name+' · '+outcome,stats):text(name,outcome));
        });
      }
      result.append(info,node('p','在 '+pool.length+' 张可选谱面中，对 '+report.evaluations.length+' 张进行了回放。未能评估 '+report.invalid+' 张，读取失败 '+report.failed+' 张。'+(report.issue||'')),
        node('p','先比较达标局数和通过项数，再比较'+(ref?'通关次数和个人激奏均分。':'未达标差距和达标余量。')+'单段任务取同类型最高计数。模拟结果仅供比较，实际成功率因人而异。'),
        node('p','按综合力和任务技能生成有限候选。'+(p.tasks.some(t=>t.kind===161)?'COMBO 跌破技能门槛时撤销加成，重新达标后恢复。':'')+
          (best.joint?'':p.tasks.length>1?'未找到同局达标样本，可尝试拆组。':'当前发挥下未找到达标样本，可核对时机波动和漏击率。')));
      return result;
    }
    const team=box('tt-column',line(node('h3',opts.scope==='fixed'?'固定队伍':'推荐队伍'),btn('保存队伍',()=>{
      const d=pop(host,'保存队伍'),input=node('input');input.value='试炼 · '+summary(p.tasks);input.maxLength=32;
      d.body.append(input,main('保存',()=>{
        try{teams.saveTeam({name:input.value,draft:best.team});d.close();showWorkbenchToast('已保存至卡库与队伍');}catch(e){d.body.append(node('p',e.message));}
      }));d.open();
    })));
    if(item.results.length>1){
      const variants=item.results.slice(0,3);
      const compare=variants.some(v=>v.joint!==best.joint);
      team.append(box('tt-tabs',...variants.map((v,i)=>{
        const label=i?'备选 '+i:'推荐';
        const b=btn(null,()=>{variant=i;render();},'',i===variant);
        b.append(compare?text(label,hits(v.joint)):label);
        return b;
      })));
    }
    team.append(box('tt-team',...best.team.slots.map((slot,i)=>{
      const member=cards.get(slot.memberCardId),snap=cards.get(slot.supportCardId);
      const card=(c,kind)=>createTeamCardView(c,{kind,compact:true,data,growth:best.team.modifiers.growth?.[c.id]});
      return box('tt-slot',card(member,'member'),node('small',(i===2?'队长 · ':'')+(member.relationLabel||member.shortLabel)),card(snap,'support'));
    })));
    team.append(node('p',(opts.scope==='reference'?'全卡库满养成参考 · ':'')+(p.tasks.some(t=>t.kind===156)&&opts.allHeal&&opts.scope!=='fixed'?'五张恢复留影 · ':'')+'已回放 '+report.evaluations.length+' 张谱面 · 本曲比较 '+item.results.length+' 队'+(best.joint?'':' · 未找到同局达标样本')));
    if(!best.joint&&p.tasks.length>1){
      info.append(btn('查看未通过项',()=>{page='analysis';render();scrollTop();},'ui-btn-outline'));
      if(!report.evaluations[0].results[0].joint)info.append(main('按回放拆组',()=>split(report)));
      else info.append(main('查看同局达标方案',()=>{song=variant=0;render();scrollTop();}));
    }
    result.append(box('tt-split',info,team));return result;
  }
  function endStep(){
    clearTimeout(guideTimer);
    clearSpotlight?.();
    clearSpotlight=null;
  }
  function spotlight(bar,area){
    const frame=box('tt-spotlight');
    frame.setAttribute('aria-hidden','true');
    const nav=host.querySelector('.tc-modes'),dock=root.querySelector('.tt-dock');
    const events=new AbortController();
    const {signal}=events;
    function align(){
      const rect=area.getBoundingClientRect(),hint=bar.getBoundingClientRect();
      const top=Math.max(nav.getBoundingClientRect().bottom+3,Math.min(rect.top,hint.top)-4);
      const bottom=Math.min(dock&&dock!==area?dock.getBoundingClientRect().top-4:innerHeight,rect.bottom+4);
      const left=Math.min(rect.left,hint.left)-4,right=Math.max(rect.right,hint.right)+4;
      Object.assign(frame.style,{top:top+'px',left:left+'px',width:(right-left)+'px',height:Math.max(0,bottom-top)+'px'});
      frame.toggleAttribute('data-outside',bottom<=top);
    }
    const observer=new ResizeObserver(align);
    for(const el of [area,bar,nav,dock])if(el)observer.observe(el);
    window.addEventListener('scroll',align,{signal,passive:true});
    window.addEventListener('resize',align,{signal});
    window.addEventListener('pointerdown',()=>clearTimeout(guideTimer),{signal});
    window.addEventListener('keydown',e=>{
      clearTimeout(guideTimer);
      if(e.key==='Escape'&&!document.querySelector('dialog[open],:popover-open'))moveGuide(0);
    },{signal});
    root.append(frame);
    align();
    clearSpotlight=()=>{events.abort();observer.disconnect();frame.remove();};
  }
  function moveGuide(step){
    endStep();
    guideStep=step;
    root.querySelector('.tt-guide')?.remove();
    root.querySelector('.tt-guide-entry')?.remove();
    const current=showGuide(true);
    current.focus({preventScroll:true});
  }
  function showGuide(reveal){
    const report=results.get(group);
    const unknown=levels.some(p=>p.level==null);
    if(!report&&!open.length&&!unknown){guideStep=0;return;}
    if(!guideStep){
      if(invite){
        invite=false;
        let seen=false;
        try{
          seen=!!localStorage.getItem(guideKey);
          if(!seen)localStorage.setItem(guideKey,'seen');
        }catch{ /* Show at most once in this view without storage. */ }
        if(!seen){
          root.prepend(box('tt-guide',node('b','第一次做试炼？'),
            btn('开始引导',()=>moveGuide(1),'ui-btn-soft'),btn('跳过',()=>moveGuide(0))));
          return;
        }
      }
      const entry=btn('使用引导',()=>moveGuide(report?6:1),'tt-link tt-guide-entry');
      if(report)root.querySelector('.tt-pages').append(entry);
      else if(unknown)root.querySelector('.tt-buttons').prepend(entry);
      else root.querySelector('.tt-progress>.tt-line:last-child small').after(entry);
      return entry;
    }
    const missing=opts.scope==='owned'&&!profile?.inventory?.memberCardIds.length;
    if(report&&guideStep<6)guideStep=6;
    if(!report&&(guideStep>=6||guideStep>2&&!selected.length))guideStep=2;
    if(guideStep===5&&missing)guideStep=4;
    if((guideStep===4||guideStep===5)&&plan.blocked.length)guideStep=3;
    if(unknown)guideStep=1;
    const step=guideStep;
    const heading=['','确认进度','本局目标','选歌范围','选择队伍','生成推荐','看懂推荐','打完再记录'][step];
    let target=root,description,next;
    if(step===1){
      description=unknown?
        '点「'+syncLabel()+'」读取进度，或点「手动填写」保存游戏里已通过的等级。还没打过可选「未开始」。':
        '点「试炼进度」核对各类已通过的等级。点「编辑」修改，或点「'+syncLabel()+'」重新同步。';
      if(!unknown)next='选目标';
    }else if(step===2){
      target=root.querySelector('.tt-setup');
      description=!selected.length?'请勾选至少一项任务，或点「智能安排」自动选目标。':
        opts.how==='multiple'?'连续勾选想合做的任务，停一下就会进入选歌。':
        opts.how==='single'?'点选这局想完成的一类任务，选好后会自动进入选歌。':
        '点「智能安排」优先做进度最低的任务，也可选「单项配队」专攻一类，或「多项合做」一起打。';
      if(selected.length)next='选歌曲';
    }else if(step===3){
      target=root.querySelector('.tt-songs');
      description=plan.blocked.length?'有任务找不到匹配谱面。试试多选几种难度，或点「重设选曲」放宽范围。':
        '勾选能稳定通过的难度，或点「自动选歌」沿用当前难度。「指定歌曲」只能从本次可选曲目里挑。';
      if(!plan.blocked.length)next='选队伍';
    }else if(step===4){
      target=root.querySelector('.tt-roster');
      description=missing?'还没有卡库。把「卡库范围」改为「只推荐谱面」就能先选歌，或选「全卡库」看满养成参考。':
        opts.scope==='charts'?'只筛选谱面，不模拟队伍。':opts.scope==='fixed'?'选一支已有队伍，按原阵容评估。':
          opts.scope==='reference'?'满养成参考可能用到你没有的卡。':'按所选卡库配队，也可以改为「只推荐谱面」。';
      if(!missing)next='沿用';
    }else if(step===5){
      target=root.querySelector('.tt-dock');
      description='点下方「'+target.querySelector('.ui-btn-primary').textContent+'」'+
        (opts.scope==='charts'?'筛选符合条件的谱面，不模拟队伍。':'开始模拟。任务不兼容时会分组推荐。');
    }else if(step===6){
      const groups=plan.groups.length;
      description=(groups>1?'任务分成 '+groups+' 组，点「总览」切换，每组分开打。':'')+
        (report.evaluations.length?'同一局通关并完成本组所有目标才算达标。「详细分析」可逐局查看，达标局数不代表个人成功率。':
          opts.scope==='charts'?'这里只列出符合条件的谱面。想看同局达标情况，点「修改条件」换成配队模式。':'本组未能评估队伍，请查看原因并修改条件。');
      next='如何记录';
    }else{
      target=root.querySelector('.tt-dock');
      description='打完再点「记录本局结果」，只勾选实际通过的项目。每类升一级，仅保存在本机。';
    }
    const close=btn(step===7?'完成引导':'关闭',()=>moveGuide(0));
    if(step!==7)close.setAttribute('aria-label','关闭引导');
    const bar=box('tt-guide',node('span',step+' / 7','ui-tag ui-tag--accent'),node('b',heading),
      step!==1&&step!==6&&btn('上一步',()=>moveGuide(step-1)),
      next&&btn(next,()=>moveGuide(step+1),'ui-btn-soft'),close,node('p',description));
    bar.tabIndex=-1;
    bar.setAttribute('role','region');
    bar.setAttribute('aria-label','试炼引导 · '+heading);
    target.prepend(bar);
    const area=step===2?root.querySelector('.tt-target'):target===root?root.querySelector('.tt-panel'):target;
    if(reveal&&!target.matches('.tt-dock')){
      bar.scrollIntoView({block:matchMedia('(max-width:760px)').matches?'start':'nearest',behavior:'instant'});
    }
    spotlight(bar,area);
    return bar;
  }
  function render(reveal=false){
    endStep();
    const dock=box('tt-dock ui-dock');
    host.classList.toggle('tt-show-report',root.isConnected&&results.has(group));
    root.replaceChildren();
    if(!currentServerContext().serverId){
      const choose=box('tt-panel',node('h2','选择区服'),node('p','任务进度和卡库按区服分别保存。'));
      for(const server of GAME_SERVERS.filter(s=>s.region===currentServerContext().region)){
        const a=node('a',server.label,'tt-picker');
        a.href=teamHref('event',{params:{eventId,eventTask:'trial',server:server.id}});choose.append(a);
      }
      root.append(choose);return;
    }
    if(!tasks.length){root.append(box('tt-panel',node('p','当前资料未收录试炼任务。可继续使用活动收益与活动曲冲分。')));return;}
    if(worker){
      const active=plan.groups[group];
      const prefix=plan.groups.length>1?'第 '+(group+1)+' 组 · ':'';
      const pending=createTeamSearchPlaceholder({caption:prefix+names[active.mode]+' · '+summary(active.tasks)});
      pending.update({running:true,title:opts.scope==='charts'?'正在检查谱面':opts.scope==='fixed'?'正在评估固定队伍':'正在寻找试炼队伍'});
      root.append(pending.element);
      if(batchHome!=null)root.append(node('p','已算 '+results.size+' / '+plan.groups.length+' 组，停止后可保留已算结果。'));
      const msg=node('strong','正在准备 '+active.charts.length+' 张谱面');msg.setAttribute('role','status');
      dock.append(msg,btn('停止计算',()=>{stop();render();},'ui-btn-outline'));
    }else if(results.has(group)){
      root.append(resultView(results.get(group)));
      dock.append(btn('修改条件',()=>reset(true),'ui-btn-outline'),main('记录本局结果',()=>{try{record(plan.groups[group].tasks);}catch(e){warn(e);}}));
    }else{
      root.append(status());
      if(!open.length){
        if(levels.every(r=>r.level!=null))root.append(box('tt-panel',node('h2','本期任务已全部完成')));
        showGuide(reveal);
        return;
      }
      root.append(settings());
      const runButton=main(opts.scope==='charts'?'推荐谱面':opts.scope==='fixed'?'评估固定队伍':selected.length===1?'推荐任务队伍':'推荐完成计划',()=>plan.groups.length>1?runRemaining():run());
      runButton.disabled=!plan.groups.length||!!plan.blocked.length;
      dock.append(text(selected.length+' 项任务 · '+plan.groups.length+' 组',plan.groups.map(p=>names[p.mode]).join(' / ')),runButton);
    }
    root.append(dock);
    if(!worker)showGuide(reveal);
    const current=root.querySelector('.tt-groups [aria-pressed=true]');
    if(current){
      const rail=current.parentElement;
      rail.scrollLeft=current.getBoundingClientRect().left-rail.getBoundingClientRect().left-(rail.clientWidth-current.offsetWidth)/2;
    }
  }
  try{
    read();
    let restored;
    try{restored=JSON.parse(sessionStorage.getItem(key));}catch{ /* Start with the default plan. */ }
    if(restored){
      Object.assign(opts,restored);
      Object.assign(opts,pendingTrialSelection(opts,open));
    }
    reset();
    const returned=new URLSearchParams(location.search).get('recordTrial');
    const ids=returned?.split(',').map(Number);
    const targets=open.filter(t=>ids?.includes(t.id)&&isGekisouGoal(t));
    if(returned){
      const url=new URL(location.href);url.searchParams.delete('recordTrial');history.replaceState(history.state,'',url);
      if(targets.length&&activeTrial(rules.tables)===eventId)record(targets);
    }
  }catch(e){root.replaceChildren(box('tt-panel',node('p',e.message),btn('账号同步',sync)));}
}
