import {activeTrial,stageTrialTarget,trialTasks,planTrials,difficulties} from './trial-tasks.mjs';
import {availableTasks,completedLevels,readTrial,recordTasks,trialLevel,trialNames,updateTrial,validateLevels} from './trial-progress.mjs';
import {createWorkbenchDialog,showWorkbenchToast} from './workbench-dialog.mjs';
import {teamHref} from './team-center-navigation.mjs';
import {node,songArtwork} from './playlist-song-view.mjs';
import {createTeamWorkspaceStore} from './team-workspace-store.mjs';
import {createTeamCardView} from './team-card-view.mjs';
import {artifact} from '../runtime/content.mjs';
import {resolveArenaStage} from './arena-stage-config.mjs';
import {currentServerContext,GAME_SERVERS} from './game-servers.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {fixedTeamDraft} from './fixed-team-score.mjs';

const names={ordinary:'自由演出',trial:'试炼演出',gekisou:'激奏演出'};
const preferences={stable:'稳定达标',together:'尽量合做',easy:'低难度优先'};
const modes={smart:'智能安排',single:'单项配队',multiple:'多项合做'};
const title=t=>trialNames[t.group-1]??t.label;
const summary=tasks=>tasks.map(title).join('、');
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
  if(host.trialView)return;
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
  let results=new Map(),saving=false;
  const opts={how:'smart',ids:[],mode:'auto',strategy:'stable',allowed:['hard','expert'],scope:'owned',
    profile:'steady',sectionRank:3,trackId:'',bandId:0,allHeal:false,complete:false,team:''};
  function read(){
    profile=currentServerContext().serverId?store.read():null;
    event=readTrial(profile,eventId);
    levels=completedLevels(tasks,event);
    open=availableTasks(tasks,levels);
  }
  function check(){
    const current=readTrial(store.read(),eventId);
    if(JSON.stringify(current)!==JSON.stringify(event)){
      read();reset();throw Error('进度已变化，请按最新记录重新选择。');
    }
  }
  function save(rows,mode){
    check();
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
        undo={previous,ids:opts.ids.slice(),how:opts.how};
      }
    }finally{saving=false;}
    read();
  }
  function changed(){
    if(saving)return;
    undo=null;read();opts.how='smart';reset();
  }
  window.addEventListener('personal-growth:changed',changed,{signal:signal.signal});
  window.addEventListener('storage',e=>{if(e.key===store.key)changed();},{signal:signal.signal});
  host.trialView={close(){
    signal.abort();host.classList.remove('tt-show-report');worker?.terminate();root.remove();host.trialView=null;
  }};
  function warn(error){showWorkbenchToast(error.message);}
  function details(t){
    const band=data.bands.find(b=>Number(b.id)===t.band);
    return [t.label,t.trialOnly?'试炼曲':'',t.band?(band?.name??'指定乐队')+' 曲':'',
      t.difficulty?t.difficulty.toUpperCase()+'+':'',t.levelFloor?'Lv.'+t.levelFloor+'+':'',t.assistOff?'禁辅助':''].filter(Boolean).join(' · ');
  }
  function edit(){
    const d=pop(host,'编辑已完成等级');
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
          save(values.map(p=>({tryType:p.group,level:p.level})));
          opts.how='smart';d.close();reset(true);
        }catch(e){status.textContent=e.message;}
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
    const scores=event?.musicScores??[];
    if(scores.length){
      d.body.append(node('h3','试炼曲最高分'));
      for(const score of scores){
        const row=rules.tables.TryMusic.find(r=>r._eventId===eventId&&r._id===score.tryMusicId);
        if(row)d.body.append(line(node('span',tracks.get('music-'+row._liveMusicId)?.title??'试炼曲'),node('b',score.highScore.toLocaleString())));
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
    d.body.append(box('tt-bar',btn('账号同步',()=>{d.close();sync();}),main('完成',()=>d.close())));
    d.open();
  }
  function status(){
    const unknown=levels.some(p=>p.level==null);
    const time=profile?.trialReadAt?new Date(profile.trialReadAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):'';
    const header=line(btn('试炼进度 '+(unknown?'待确认':total(levels)+' / '+tasks.length),progress,'tt-title'),
      box('tt-buttons',undo&&btn('撤销',()=>{
        try{const restore=undo;save(null,'undo');Object.assign(opts,{how:restore.how,ids:restore.ids});reset();}catch(e){warn(e);}
      }),btn(event?.manual?'本地记录':event?time+' 已同步':'账号同步',sync),btn('编辑',edit)));
    if(unknown)return box('tt-panel',header,node('p','未读取的等级不会按零级处理。可同步账号，也可手动确认后开始。'),line(btn('查看已读取项',progress),btn('手动填写',edit,'ui-btn-outline')));
    const low=Math.min(...levels.map(p=>p.level));
    const reward=rules.tables.TryLevelReward?.filter(r=>r._eventId===eventId&&r._level>low).sort((a,b)=>a._level-b._level)[0];
    const bars=box('tt-meter',...levels.map(({group,level})=>{
      const bar=node('progress');bar.max=tasks.filter(t=>t.group===group).length;bar.value=level;
      bar.setAttribute('aria-label',trialNames[group-1]);bar.dataset.group=group;return bar;
    }));
    return box('tt-panel tt-progress',header,bars,line(node('small','全类 '+trialLevel(low)),reward?
      btn('距 '+trialLevel(reward._level)+' 奖励还差 '+levels.filter(p=>p.level<reward._level).length+' 类',()=>{
        change({how:'multiple',ids:open.filter(t=>t.level<=reward._level).map(t=>t.id),mode:'auto',trackId:''});
      }):btn('全部进度',progress)));
  }
  function record(rows){
    check();
    const d=pop(host,'记录本局结果'),marked=new Set();
    const submit=main('确认记录',()=>{
      try{
        const ids=selected.filter(t=>!marked.has(t.id)).map(t=>t.id);
        save(recordTasks(tasks,levels,[...marked]));
        Object.assign(opts,{ids,how:ids.length?'multiple':'smart',trackId:''});
        reset(true);
        d.body.replaceChildren(node('h3','已记录 '+marked.size+' 项'),node('p',ids.length?'待完成 · '+summary(selected):'已更新本期进度。'),
          box('tt-bar',btn('查看进度',()=>d.close()),main('重新安排下一局',()=>{d.close();if(plan?.groups.length&&!plan.blocked.length)run();})));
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
      b.append(text(title(t)+' · '+trialLevel(t.level),details(t)));d.body.append(b);
    }
    d.body.append(box('tt-bar',btn('取消',()=>d.close()),submit));d.open();
  }
  function change(patch){
    Object.assign(opts,patch);reset();
  }
  function reset(top=false){
    worker?.terminate();worker=null;results.clear();group=song=variant=0;page='top';
    const min=Math.min(...open.map(t=>t.level));
    selected=opts.how==='smart'?open.filter(t=>t.level===min):open.filter(t=>opts.ids.includes(t.id));
    opts.ids=selected.map(t=>t.id);
    plan=planTrials(data,selected,opts);
    try{sessionStorage.setItem(key,JSON.stringify(opts));}catch{ /* Keep the current plan in memory. */ }
    render();if(top)scrollTop();
  }
  function scrollTop(){window.scrollTo({top:0,behavior:'instant'});}
  function taskGrid(){
    const choices=tabs(modes,opts.how,how=>change({how,ids:how==='single'?[selected[0]?.id??open[0]?.id]:opts.ids,trackId:''}));
    const cells=box('tt-cards');
    for(const p of levels){
      const t=tasks.find(t=>t.group===p.group&&t.level===p.level+1);
      if(!t)continue;
      const on=opts.ids.includes(t.id);
      const b=btn(null,()=>{
        const multi=opts.how==='multiple';
        change({how:multi?'multiple':'single',ids:multi?(on?opts.ids.filter(id=>id!==t.id):[...opts.ids,t.id]):[t.id],trackId:''});
      },'tt-task',on);
      b.disabled=!open.includes(t);b.dataset.group=t.group;
      b.append(line(node('b',title(t)),node('strong',trialLevel(t.level))),node('small',b.disabled?'等待其他类别解锁':details(t)));
      cells.append(b);
    }
    const action=opts.how==='multiple'?btn(selected.length===open.length?'清空':'全选可做',()=>change({ids:selected.length===open.length?[]:open.map(t=>t.id),trackId:''})):btn('全部进度',progress);
    return box('tt-target',line(node('h2','本局目标'),choices),cells,line(node('small',opts.how==='smart'?'已选进度最低的 '+selected.length+' 项':'已选 '+selected.length+' 项'),action));
  }
  function settings(){
    const groupModes={auto:'自动选择',...names,stage:'激奏舞台'};
    const stageTargets=selected.filter(t=>[2,3].includes(t.section));
    const config=box('tt-panel',taskGrid(),box('tt-grid',
      select('演出方式',groupModes,opts.mode,v=>{
        if(v==='stage'){render();stagePicker(stageTargets);return;}
        change({mode:v,trackId:''});
      }),
      select('推荐偏好',preferences,opts.strategy,strategy=>change({strategy}))));
    if(selected.some(t=>t.kind===123)&&opts.scope!=='charts'){
      config.append(box('tt-grid',text('激奏分数 · 独立估算','比较个人分数，暂不判断任务达标。'),
        select('各段假定名次',{1:'第 1 名',2:'第 2 名',3:'第 3 名',4:'第 4 名',5:'第 5 名'},opts.sectionRank,v=>change({sectionRank:+v}))));
    }
    if(stageTargets.length)config.append(line(node('small','按场次筛选兼容目标'),btn('带入激奏舞台',()=>stagePicker(stageTargets))));
    if(plan.blocked.length)config.append(line(node('p',summary(plan.blocked)+' 暂无匹配谱面，请调整演出方式或难度。'),btn('重设选曲',()=>change({mode:'auto',trackId:'',allowed:difficulties}))));
    const ids=new Set(plan.groups.flatMap(p=>p.charts.map(c=>c.id)));
    const songs=box('tt-column',line(node('h3','歌曲'),tabs({auto:'自动选歌',one:'指定歌曲'},opts.trackId?'one':'auto',v=>v==='auto'?change({trackId:''}):pickSong())));
    const picker=btn(null,pickSong,'tt-picker');
    const pool=[...new Set(plan.groups.flatMap(g=>g.charts.map(c=>c.trackId)))];
    picker.append(box('tt-covers',...pool.slice(0,4).map(id=>songArtwork(tracks.get(id)))),text(opts.trackId?tracks.get(opts.trackId)?.title:'全部可用歌曲',ids.size+' 张可选谱面'),'编辑');
    songs.append(picker,box('tt-tabs',...difficulties.map(v=>btn(v.toUpperCase(),()=>{
      const allowed=opts.allowed.includes(v)?opts.allowed.filter(x=>x!==v):[...opts.allowed,v];
      if(allowed.length)change({allowed});else showWorkbenchToast('至少保留一种难度');
    },'',opts.allowed.includes(v)))));
    const fixed=opts.scope==='fixed';
    const team=box('tt-column',line(node('h3','队伍'),tabs({auto:'自动配队',fixed:'固定队伍'},fixed?'fixed':'auto',v=>change({scope:v==='auto'?'owned':'fixed'}))));
    if(fixed){
      const saved=teams.read().teams;
      team.append(select('固定队伍',{'':'当前活动队伍',...Object.fromEntries(saved.map(t=>[t.id,t.name]))},opts.team,team=>change({team})));
    }else{
      team.append(select('卡库范围',{owned:'我的卡库',reference:'全卡库 · 满养成参考',selected:'当前十张卡重配',charts:'只推荐谱面'},opts.scope,scope=>change({scope})));
      if(opts.scope==='owned'&&!profile?.inventory?.memberCardIds.length)team.append(line(node('small','尚未导入卡库，可选全卡库参考。'),btn('同步',sync)));
      if(selected.some(t=>t.kind===156))team.append(select('恢复偏好',{auto:'智能生存',heal:'全奶 · 5 张恢复留影'},opts.allHeal?'heal':'auto',v=>change({allHeal:v==='heal'})));
      if(selected.some(t=>t.section))team.append(select('成员范围',{0:'允许混编',...Object.fromEntries(data.bands.map(b=>[b.id,b.name]))},opts.bandId,v=>change({bandId:+v})));
    }
    const extra=node('details');extra.append(node('summary','发挥与计算范围'),
      box('tt-grid',select('参考发挥',{ideal:'理想发挥',steady:'稳定发挥',practice:'练习发挥'},opts.profile,profile=>change({profile})),
      select('计算范围',{short:'初筛前 6 张',full:'完整逐曲'},opts.complete?'full':'short',v=>change({complete:v==='full'}))),
      node('p','每队比较 5 组操作、技能顺序和随机种子，仅代表当前候选与参考发挥。'));
    config.append(box('tt-split',songs,team),extra);
    return config;
  }
  function pickSong(){
    const d=pop(host,'选择歌曲');
    const search=node('input');search.placeholder='搜索歌曲';search.type='search';
    const pool=planTrials(data,selected,{...opts,trackId:''});
    const list=box('tt-list');
    for(const id of new Set(pool.groups.flatMap(p=>p.charts.map(c=>c.trackId)))){
      const t=tracks.get(id),b=btn(null,()=>{d.close();change({trackId:id});},'tt-picker',opts.trackId===id);
      b.append(songArtwork(t),t.title);list.append(b);
    }
    search.oninput=()=>{for(const b of list.children)b.hidden=!b.textContent.toLowerCase().includes(search.value.toLowerCase());};
    d.body.append(search,btn('恢复自动选歌',()=>{d.close();change({trackId:''});}),list);d.open();
  }
  async function stagePicker(targets){
    const d=pop(host,'带入激奏舞台');
    d.body.append(node('p','保留原计划。舞台仅带入与场次一致的单段目标，按乐队在抽歌前固定队伍。'));
    d.open();
    if(activeTrial(rules.tables)!==eventId){d.body.append(node('p','本期试炼不在开放时间内。'));return;}
    if(!targets.length){d.body.append(node('p','请选择 JUST 或 LUCK。COMBO 和混段暂不支持舞台评估。'));return;}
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
        const task=targets.find(t=>stageTrialTarget(t,resolved));
        if(!task)continue;
        const carry=memberBands?.every(id=>id===Number(band.id));
        const a=node('a',null,'tt-picker');
        a.append(text(band.name+' · '+title(task)+' ≥ '+task.target,carry?'保留五组配对和队长，按舞台养成重算':'按舞台乐队重配 · 其余任务留在原计划'));
        a.onclick=()=>{
          sessionStorage.setItem(store.key+':trial-stage',JSON.stringify({
            release:rules.sourceReleaseId,task:task.id,band:band.id,eventId,
            reference:opts.scope==='reference'||team?.modifiers.planningScenario?.scope==='reference',
            slots:carry?team.slots:null
          }));
        };
        a.href=teamHref('stage',{params:{band:band.id,season:resolved.season.id,regulation:resolved.regulation.id,trialEvent:eventId,trialTask:task.id}});
        choices.push(a);
      }
      d.body.append(...(choices.length?choices:[node('p','当前没有可用的匹配场次。可留在激奏演出继续配队。')]));
    }catch(e){d.body.append(node('p',e.message));}
    d.body.append(btn('留在试炼',()=>d.close(),'ui-btn-outline'));
  }
  function run(){
    const active=plan.groups[group];
    if(!active||worker)return;
    try{
      check();
      const draft=opts.scope==='fixed'&&opts.team?teams.read().teams.find(t=>t.id===opts.team)?.draft:host.draft;
      if(!draft)throw Error('保存的队伍已移除，请重新选择。');
      if(opts.scope==='owned'&&!profile?.inventory?.memberCardIds.length)throw Error('请先同步卡库或选择全卡库参考。');
      worker=new Worker(new URL('./trial-worker.mjs',import.meta.url),{type:'module'});
      worker.onmessage=({data:msg})=>{
        if(msg.progress){root.querySelector('[role=status]').textContent=msg.progress;return;}
        worker.terminate();worker=null;
        if(msg.error){render();showWorkbenchToast(msg.error);return;}
        results.set(group,msg.report);render();scrollTop();
      };
      worker.onerror=()=>{worker.terminate();worker=null;render();showWorkbenchToast('试炼计算中断，请重新尝试。');};
      const input=opts.scope==='owned'?{...draft,modifiers:{...profile.account}}:draft;
      worker.postMessage({rules,group:active,settings:{...opts,bandId:active.tasks.some(t=>t.section)?opts.bandId:0,draft:input,inventory:profile?.inventory}});
      render();
    }catch(e){worker?.terminate();worker=null;warn(e);}
  }
  function pickGroup(i){
    group=i;song=variant=0;page='top';
    if(results.has(group))render();else run();
  }
  function strategies(){
    const d=pop(host,'比较分组');
    d.body.append(node('p','仅按模式和谱面兼容性分组，不计重试次数。'));
    for(const [strategy,label] of Object.entries(preferences)){
      const next=planTrials(data,selected,{...opts,strategy});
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
      result.append(line(node('h3','完成计划 · '+plan.groups.length+' 组'),btn('比较分组',strategies)),
        box('tt-tabs tt-groups',...plan.groups.map((g,i)=>{
          const b=btn(null,()=>pickGroup(i),'',group===i);
          b.append(text('第 '+(i+1)+' 组',summary(g.tasks)));return b;
        })));
    }
    result.append(tabs({top:'推荐方案',songs:'逐曲结果',analysis:'详细分析'},page,v=>{page=v;render();scrollTop();},'tt-pages'));
    const pool=report.pool;
    const note=report.issue||(report.pool.length?'本次仅筛选谱面。':'没有可回放的匹配谱面，请更换难度或歌曲。');
    const summaryValue=v=>v.reference?(v.reference.free?.toLocaleString()??'未通关'):v.joint+'/'+v.count;
    if(!item)result.append(node('p',note));
    if(!item&&p.tasks.some(t=>[2,3].includes(t.section)))result.append(btn('带入激奏舞台',()=>stagePicker(p.tasks.filter(t=>[2,3].includes(t.section)))));
    if(!item&&page==='analysis'){
      result.append(...p.tasks.map(t=>text(title(t),details(t))));return result;
    }
    if(!item||page==='songs'){
      result.append(node('p','共 '+pool.length+' 张可选，已回放 '+report.evaluations.length+' 张，读取失败 '+report.failed+' 张。'));
      const ordered=[...report.evaluations.map(e=>e.row),...pool.filter(c=>!report.evaluations.some(e=>e.row.id===c.id))];
      const list=box('tt-list');
      for(const [i,c] of ordered.entries()){
        const v=report.evaluations[i]?.results[0];
        const row=btn(null,()=>{
          if(v){song=i;variant=0;page='top';render();scrollTop();}
          else location.href=teamHref('single',{draft:fixedTeamDraft(host.draft,c),params:{scoreMode:p.mode==='gekisou'?'gekisou':'ordinary'}});
        },'tt-picker');
        row.append(songArtwork(tracks.get(c.trackId)),text(c.title,c.difficulty.toUpperCase()+' '+c.level+' · '+c.peaks.map(x=>'第'+x.index+'段 '+x.notes+' 判定').join(' / ')),v?summaryValue(v):'单曲估分');
        list.append(row);
      }
      result.append(list);return result;
    }
    const z=item.row,ref=best.reference;
    const info=box('tt-column',line(text(summary(p.tasks),names[p.mode]+' · '+preferences[opts.strategy]),
      ref?text('仅供参考','暂不判定达标'):text(best.joint+' / '+best.count,p.tasks.length>1?'同局达标样本':'达标样本')));
    const track=box('tt-track',songArtwork(tracks.get(z.trackId)),text(z.title,z.difficulty.toUpperCase()+' '+(z.displayLevel??z.level)),btn('换一首',()=>{page='songs';render();}));
    info.append(track);
    if(ref){
      const format=n=>n==null?'无通关样本':n.toLocaleString();
      info.append(node('b',trialLevel(p.tasks[0].level)+' · 任务门槛 '+format(p.tasks[0].target)),
        line(node('span','个人自由演出分'),node('b',format(ref.free))),
        line(node('span','个人激奏贡献'),node('b',format(ref.contribution))),
        node('small','各段假定第 '+ref.rank+' 名 · '+ref.cleared+'/'+best.count+' 局通关，显示通关样本均值。'));
      if(ref.cleared){
        const input=node('input'),label=node('label','其他玩家激奏贡献合计（可选）'),room=node('b','待填写');
        input.type='text';input.inputMode='numeric';input.placeholder='填写其他玩家合计分';
        input.maxLength=12;input.className='ui-input';
        input.oninput=()=>{
          room.textContent=!input.value?'待填写':/^\d+$/.test(input.value)?format(ref.contribution+Number(input.value)):'请填写非负整数';
        };
        label.append(input);info.append(label,line(node('span','房间估算总分'),room));
      }
      info.append(node('p','任务使用哪一种分数仍待核实。房间合计仅供比较，完成后请以游戏结算为准。'));
    }else p.tasks.forEach((t,i)=>{
      const m=best.metrics[i],value=t.kind===77?(m.best?'FC':'未全连'):m.best.toLocaleString();
      const gap=t.kind===157?m.best-t.target:t.target-m.best;
      const note=gap>0&&t.kind!==77?(t.kind===157?' · 超出 ':' · 差 ')+gap.toLocaleString():'';
      const row=line(text(title(t)+' · '+trialLevel(t.level),details(t)),text(value,m.met+'/'+best.count+' 达标'+note));
      row.dataset.group=t.group;info.append(row);
    });
    if(!ref)info.append(node('small','各项显示单项最佳值，同局达标按同一次回放统计。'));
    if(z.peaks.length)info.append(node('p',z.peaks.map(peak=>'第 '+peak.index+' 段 · '+peak.notes+' 个基础判定').join(' / ')));
    if(p.tasks.some(t=>[2,3].includes(t.section)))info.append(btn('带入激奏舞台',()=>stagePicker(p.tasks.filter(t=>[2,3].includes(t.section))),'ui-btn-outline'));
    if(page==='analysis'){
      if(ref){
        result.append(info,node('p','同一组操作分别回放自由演出和激奏演出，按通关样本数、个人自由演出均分、个人激奏贡献依次排序。房间分需另填其余玩家贡献。'));
        return result;
      }
      if(p.tasks.length>1){
        info.append(node('h3','同局回放明细'));
        best.rounds.forEach((r,i)=>info.append(text('样本 '+(i+1),!r.cleared?'未通关':r.missed.length?
          '未通过 · '+summary(p.tasks.filter(t=>r.missed.includes(t.id))):'全部达标')));
      }
      result.append(info,node('p','在 '+pool.length+' 张可选谱面中，对 '+report.evaluations.length+' 张进行了回放。未能评估 '+report.invalid+' 张，读取失败 '+report.failed+' 张。'+(report.issue||'')),
        node('p','比较当前候选的同局达标样本数，再比较通过项数和门槛余量。每项取同类型单段最高计数。使用无辅助参考操作，LUCK 有随机性，结果不代表个人成功率。'),
        node('p','按综合力和任务技能生成有限候选。COMBO 跌破技能门槛时撤销加成，重新达标后恢复。'+(best.joint?'':'当前已搜索方案未在同一局达标，可尝试拆组。')));
      return result;
    }
    const team=box('tt-column',line(node('h3',opts.scope==='fixed'?'固定队伍':'推荐队伍'),btn('保存队伍',()=>{
      const d=pop(host,'保存队伍'),input=node('input');input.value='试炼 · '+summary(p.tasks);input.maxLength=32;
      d.body.append(input,main('保存',()=>{
        try{teams.saveTeam({name:input.value,draft:best.team});d.close();showWorkbenchToast('已保存至卡库与队伍');}catch(e){d.body.append(node('p',e.message));}
      }));d.open();
    })));
    if(item.results.length>1)team.append(box('tt-tabs',...item.results.slice(0,3).map((v,i)=>btn((i?'备选 '+i:'推荐')+(ref?'':' '+summaryValue(v)),()=>{variant=i;render();},'',i===variant))));
    team.append(box('tt-team',...best.team.slots.map((slot,i)=>{
      const member=cards.get(slot.memberCardId),snap=cards.get(slot.supportCardId);
      const card=(c,kind)=>createTeamCardView(c,{kind,compact:true,data,growth:best.team.modifiers.growth?.[c.id]});
      return box('tt-slot',card(member,'member'),node('small',(i===2?'队长 · ':'')+(member.relationLabel||member.shortLabel)),card(snap,'support'));
    })));
    team.append(node('p',(opts.scope==='reference'?'全卡库满养成参考 · ':'')+(p.tasks.some(t=>t.kind===156)&&opts.allHeal&&opts.scope!=='fixed'?'五张恢复留影 · ':'')+'本曲比较 '+item.results.length+' 队'+(ref||best.joint?'':' · 未找到同局达标样本')));
    if(!ref&&!best.joint&&p.tasks.length>1){
      info.append(btn('查看未通过项',()=>{page='analysis';render();scrollTop();},'ui-btn-outline'));
      if(opts.strategy!=='stable'&&planTrials(data,selected,{...opts,strategy:'stable'}).groups.length>plan.groups.length)
        info.append(main('改用稳定分组',()=>{change({strategy:'stable'});run();}));
    }
    result.append(box('tt-split',info,team));return result;
  }
  function render(){
    const dock=box('tt-dock ui-dock');
    host.classList.toggle('tt-show-report',results.has(group));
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
      const msg=node('strong','正在准备谱面');msg.setAttribute('role','status');
      root.append(box('tt-panel',node('h3','第 '+(group+1)+' 组 · '+summary(plan.groups[group].tasks)),msg));
      dock.append(btn('停止计算',()=>{worker.terminate();worker=null;render();},'ui-btn-outline'));
    }else if(results.has(group)){
      root.append(resultView(results.get(group)));
      dock.append(btn('修改条件',()=>reset(true),'ui-btn-outline'),main('记录本局结果',()=>{try{record(plan.groups[group].tasks);}catch(e){warn(e);}}));
    }else{
      root.append(status());
      if(!open.length){
        if(levels.every(r=>r.level!=null))root.append(box('tt-panel',node('h2','本期任务已全部完成')));
        return;
      }
      root.append(settings());
      const runButton=main(opts.scope==='charts'?'推荐谱面':opts.scope==='fixed'?'评估固定队伍':selected.length===1?'推荐任务队伍':'推荐完成计划',run);
      runButton.disabled=!plan.groups.length||!!plan.blocked.length;
      dock.append(text(selected.length+' 项任务 · '+plan.groups.length+' 组',plan.groups.map(p=>names[p.mode]).join(' / ')),runButton);
    }
    root.append(dock);
  }
  try{
    read();
    let restored;
    try{restored=JSON.parse(sessionStorage.getItem(key));}catch{ /* Start with the default plan. */ }
    if(restored){
      Object.assign(opts,restored);
      if(opts.how!=='smart'&&opts.ids.length&&!open.some(t=>opts.ids.includes(t.id)))opts.how='smart';
    }
    reset();
    const returned=Number(new URLSearchParams(location.search).get('recordTrial'));
    const target=open.find(t=>t.id===returned&&[2,3].includes(t.section));
    if(returned){
      const url=new URL(location.href);url.searchParams.delete('recordTrial');history.replaceState(history.state,'',url);
      if(target&&activeTrial(rules.tables)===eventId)record([target]);
    }
  }catch(e){root.replaceChildren(box('tt-panel',node('p',e.message),btn('账号同步',sync)));}
}
