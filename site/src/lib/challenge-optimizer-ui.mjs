import {resultSong} from './workbench-team-view.mjs';
import {artifact} from '../runtime/content.mjs';
import {scoreThresholdProbability} from './scoring-rules/score-distribution.mjs';
import {eventScoreSongs} from './scoring-rules/event-efficiency.mjs';
import {hasApTimingInstructions} from './ap-timing-presentation.mjs';
import {readCardBandConstraints,cardBandFilterSummary} from './card-band-constraints.mjs';
import {scopeSummary,selectedChartScope} from './calculation-scope.mjs';
import {eventRewardGrowthNote} from './event-reward-options.mjs';
import {currentEventDraft,eventTeamSaveButton,createEventTeamRoster} from './event-team-view.mjs';
import {skillActivation} from './skill-activation-view.mjs';
import {assertToolTeamCompatible} from './shared-team-context.mjs';
import {createCalculationProgress} from './calculation-progress.mjs';
import {createCalculationLiveUpdates,reconcileCalculationView} from './calculation-live-updates.mjs';
const fmt=n=>Math.round(n).toLocaleString('zh-CN');
const el=(tag,text,className)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(className)node.className=className;return node;};

// Averages can fall just short of an integer target. Keep that distinction
// in the comparison even though the standard score heading rounds to points.
const trainingScore=value=>value.toLocaleString('zh-CN',{maximumFractionDigits:2});
export function trainingVerdict(current,maximum,target,proven){
  if(!target)return '';
  if(current>=target||maximum>=target){
    const already=current>=target,extra=(already?current:maximum)-target;
    return (already?'当前养成已达标':'满养成可达标')+(extra>0?`，超出 ${trainingScore(extra)} 分`:'，刚好达标');
  }
  return proven?`满养成仍差 ${trainingScore(target-maximum)} 分`:'暂未找到达标方案';
}

export function trainingThreshold(target,reserve){
  return reserve==='all'?target:target+Math.ceil(target*Number(reserve)/100);
}

function materialSummary({exp,items}){
  const list=el('div',null,'challenge-training-cost');
  const add=(name,n)=>{
    const row=el('span'),label=el('span',name);
    row.append(label,el('b',' × '+fmt(n)));list.append(row);
    return label;
  };
  list.append(el('b','预计消耗'));
  if(exp.member)add('成员经验',exp.member);
  if(exp.support)add('留影经验',exp.support);
  const labels=new Map(Object.entries(items).map(([id,n])=>[id,add(id,n)]));
  if(labels.size)artifact('projection/database-shards/items-index.json').then(({records})=>{
    for(const item of records)if(labels.has(item.id))labels.get(item.id).textContent=item.name;
  }).catch(()=>list.append(el('span','道具名称加载失败，已显示编号')));
  return list;
}

function trainingDetails(data,changed,cost){
  if(!changed.length)return el('small','这支队伍已满养成','challenge-training-complete');
  const details=el('details',null,'challenge-training-details'),summary=el('summary','养成明细');
  const tables=el('div'),counts=[];
  // Rank is awakening for members and breakthrough for supports.
  for(const [kind,label,columns] of [
    ['member','成员',{level:'等级',rank:'觉醒',awake:'突破',skillLevel:'技能'}],
    ['support','留影',{level:'等级',rank:'突破'}]
  ]){
    const rows=changed.filter(row=>row.kind===kind);
    if(!rows.length)continue;
    counts.push(`${label} × ${rows.length}`);
    const table=el('table'),head=table.createTHead().insertRow(),body=table.createTBody();
    table.setAttribute('aria-label',label+'养成');
    for(const title of [label,...Object.values(columns)])head.append(el('th',title));
    for(const {id,changes} of rows){
      const card=data[kind+'Cards'].find(item=>item.id===id),row=body.insertRow(),name=el('th');
      row.className='challenge-card-training';
      name.scope='row';name.title=card.displayName;
      if(card.imageUrl){
        const portrait=el('img');portrait.alt='';portrait.loading='lazy';portrait.src=card.imageUrl;
        name.append(portrait);
      }
      name.append(el('span',card.displayName.split('｜')[0]));
      row.append(name);
      for(const field of Object.keys(columns)){
        const change=changes.find(item=>item.field===field),cell=row.insertCell();
        if(change)cell.append(el('span',change.from),el('span','→'),el('b',change.to));
        else cell.textContent='—';
      }
    }
    tables.append(table);
  }
  summary.append(el('span',counts.join(' · ')));
  details.append(summary,tables);
  if(cost)details.append(materialSummary(cost));
  return details;
}

export function setupChallengeOptimizer(tool){
  const root=tool.q('challenge-optimizer'),q=s=>tool.querySelector(`[data-challenge-opt-${s}]`);
  const feedback=createCalculationProgress(q('status'),'challenge');
  let calculationScope=null;
  let worker=null,key='',results=null,paused=false,pausing=false,selectedTeam=null,resultTabs=null,articleCache=new Map(),tabCache=new Map();
  const updates=createCalculationLiveUpdates({hasResults:()=>Boolean(results?.results.length),onResult:result=>{results=result;render();},onProgress:showProgress});
  const stop=(publish=false)=>{worker?.terminate();worker=null;paused=false;pausing=false;updates.stop({flushResult:publish});q('cancel').hidden=true;q('run').disabled=false;q('run').textContent='推荐冲榜队伍';root.setAttribute('aria-busy','false');};
  const currentDraft=()=>{const draft=currentEventDraft(tool);draft.modifiers??={};
    if(q('objective').value==='ap_timing')draft.modifiers.performanceScenario={profile:'ap_timing'};
    else if(draft.modifiers.performanceScenario?.profile==='ap_timing'){delete draft.modifiers.performanceScenario;delete draft.modifiers.apTimingPlan;}
    return draft;};
  const predicting=()=>q('scope').value==='owned'&&q('training').checked;
  const provedBoth=()=>results.certifiedSearch?.bestProven&&results.trainingCurrent.certifiedSearch?.bestProven;
  let showCurrent=false,showPlan=false,searchInput=null,planWorker=null,plan=null,planState='',planProgress='',minimumKnown=false;
  function clearPlan(){
    planWorker?.terminate();planWorker=null;plan=null;planState='';planProgress='';showPlan=false;
    minimumKnown=false;q('plan-panel').hidden=true;
  }
  function resetResults(){
    clearPlan();searchInput=null;
    results=null;selectedTeam=null;resultTabs=null;articleCache.clear();tabCache.clear();q('results').replaceChildren();
    q('forecast').hidden=true;showCurrent=false;
  }
  function planControls(){
    const run=q('plan-run'),paused=planState==='paused',finished=planState==='finished'||planState==='proven';
    run.hidden=finished;
    run.disabled=planState==='pausing';
    run.textContent=paused?'继续搜索方案':planWorker?'暂停搜索方案':'计算达标方案';
    q('plan-panel').hidden=!planState;
    q('plan-view').hidden=!plan||showPlan;
    const n=plan?.draft.modifiers.planningResult.trainedCardCount;
    q('plan-count').textContent=plan?(n===0?'无需培养':(minimumKnown?'最少培养 ':'培养 ')+n+' 张即可达标'):'';
    const coverage=[],dist=plan?.scoreDistribution;
    if(n&&!plan.trainingCost.stages&&!plan.trainingCost.skills)coverage.push('只需升级');
    if(dist?.complete&&dist.kind==='skill_orders'){
      const hits=Math.round(scoreThresholdProbability(dist,Number(q('target').value))*dist.count);
      coverage.push(`技能顺序 ${hits} / ${dist.count} ${Number(q('reserve').value)>0?'达到原目标':'达标'}`);
    }
    q('plan-coverage').textContent=coverage.join(' · ');
    q('plan-status').textContent=({
      running:minimumKnown?'正在比较同张数的材料消耗…':planProgress||(plan?'正在查找更少张数的方案…':'正在逐张复算养成需求…'),
      pausing:'正在暂停…',paused:minimumKnown?'材料比较已暂停':plan?'已暂停，尚未确认最少张数':'已暂停，暂未找到达标方案',
      proven:plan?'':q('preference').value==='levels'?'只升等级无法满足要求，可改为优先省材料':'所选卡库在当前条件下无法达标',
      finished:plan?'尚未确认最少张数':'暂未找到达标方案',
      error:planProgress
    })[planState]??'';
  }
  function updateTarget(){
    const value=q('target').value.trim(),target=Number(value);
    const invalid=value!==''&&(!/^\d+$/.test(value)||!Number.isSafeInteger(target)||target<1);
    const error=invalid?'请输入正整数分数或留空':'';
    q('target').setCustomValidity(error);
    if(results?.trainingCurrent){
      const current=results.trainingCurrent.results[0]?.value,maximum=results.results[0]?.value;
      const verdict=q('verdict'),meter=q('meter');
      const timing=q('objective').value==='ap_timing';
      q('all-orders').hidden=timing;
      if(timing&&q('reserve').value==='all')q('reserve').value='0';
      const reserve=q('reserve').value,all=reserve==='all';
      const goal=invalid?0:target,threshold=trainingThreshold(goal,reserve);
      const needPlan=all?results.trainingCurrent.results[0]?.minimumScore<goal:current<threshold;
      q('plan-options').hidden=!goal||!Number.isFinite(maximum);
      q('plan-threshold').textContent=all?'按正拍最低分判断':threshold>goal?`需达 ${fmt(threshold)} 分`:'';
      const extra=plan?.value-target;
      if(goal&&showPlan&&needPlan)verdict.textContent=extra>0?`方案超出目标 ${trainingScore(extra)} 分`:'方案刚好达标';
      else if(goal&&all)verdict.textContent=needPlan?'当前队伍部分顺序未达标':'当前队伍全部顺序均达标';
      else if(goal&&threshold>goal)verdict.textContent=needPlan?`当前距预留线差 ${trainingScore(threshold-current)} 分`:'当前养成已满足预留分数';
      else if(goal&&needPlan&&q('preference').value==='levels')verdict.textContent=`当前距目标差 ${trainingScore(goal-current)} 分`;
      else verdict.textContent=error||trainingVerdict(current,maximum,target,provedBoth());
      verdict.dataset.met=String(!!goal&&(!needPlan||showPlan||(!all&&maximum>=target&&threshold===target&&q('preference').value!=='levels')));
      const scale=Math.max(current,maximum,goal);
      meter.style.setProperty('--current',100*current/scale+'%');
      meter.style.setProperty('--maximum',100*maximum/scale+'%');
      meter.style.setProperty('--goal',100*goal/scale+'%');
      meter.firstElementChild.hidden=!goal;
      if(goal&&needPlan&&Number.isFinite(maximum))planControls();
      else{
        if(planState)clearPlan();
        q('plan-run').hidden=true;
      }
    }
    return !invalid;
  }
  for(const field of [q('preference'),q('reserve')]){
    field.addEventListener('change',event=>{
      event.stopPropagation();
      clearPlan();
      if(results?.trainingCurrent)render();
    });
  }
  for(const field of [q('target'),q('result-target')]){
    field.addEventListener('input',()=>{
      const other=field===q('target')?q('result-target'):q('target');
      other.value=field.value;
      const restore=showPlan;
      clearPlan();
      if(restore)render();else updateTarget();
    });
    field.addEventListener('change',event=>event.stopPropagation());
  }
  for(const name of ['current','maximum'])q(name).addEventListener('click',()=>{
    showCurrent=name==='current';showPlan=false;selectedTeam=null;render();
  });
  function viewPlan(){
    showCurrent=false;showPlan=true;selectedTeam=null;render();
  }
  q('plan-view').addEventListener('click',viewPlan);
  q('plan-run').addEventListener('click',()=>{
    if(planWorker){
      const resume=planState==='paused';
      planState=resume?'running':'pausing';planControls();
      planWorker.postMessage({type:resume?'resume-plan':'pause'});return;
    }
    const current=results.trainingCurrent;
    const active=planWorker=new Worker(new URL('./challenge-optimizer-worker.mjs',import.meta.url),{type:'module'});
    planState='running';planProgress='';planControls();
    function finish(state,message=''){
      if(planWorker!==active)return;
      active.terminate();planWorker=null;planState=state;planProgress=message;planControls();
    }
    active.addEventListener('error',()=>finish('error','达标方案计算失败，请重试'));
    active.addEventListener('message',({data})=>{
      if(planWorker!==active)return;
      if(data.type==='error'){finish('error',data.message);return;}
      if(data.type==='plan'){
        const first=!plan;
        plan=data.plan;planProgress='';
        if(first||showPlan)viewPlan();else planControls();
        return;
      }
      if(data.type==='plan-minimum')minimumKnown=true;
      if(data.type==='plan-result'){minimumKnown=data.result.proven;finish(data.result.proven?'proven':'finished');return;}
      if(data.type==='plan-paused')planState='paused';
      if(data.type==='plan-progress')planProgress=data.size
        ?`正在验证培养 ${data.size} 张的组合 · 已检查 ${fmt(data.checked)} 种`:'正在检查能否仅靠换队达标…';
      planControls();
    });
    const reserve=q('reserve').value;
    active.postMessage({...searchInput,type:'training-plan',target:trainingThreshold(Number(q('target').value),reserve),
      objective:reserve==='all'?'minimum_song_score':searchInput.objective,
      preference:q('preference').value,materials:tool.data.trainingMaterials,
      currentBest:current.certifiedSearch?.bestProven?current.results[0].value:null,
      teams:[current.results[0],...results.results,...current.results.slice(1)].map(row=>row.draft.slots)});
  });
  function renderForecast(){
    const current=results.trainingCurrent;
    if(!current)return;
    q('forecast').hidden=false;
    for(const [name,score,label] of [['current',current,'当前养成'],['maximum',results,'满养成']]){
      const button=q(name);
      const average=score.objective==='expected_song_score';
      const metric=score.certifiedSearch?.bestProven?(average?'最佳均分':'最高分'):(average?'暂估均分':'暂估分');
      button.querySelector('span').textContent=label+metric;
      button.querySelector('strong').textContent=score.results.length?trainingScore(score.results[0].value):'—';
      button.setAttribute('aria-pressed',String(!showPlan&&showCurrent===(name==='current')));
    }
    const gain=results.results[0]?.value-current.results[0]?.value;
    q('gain-label').textContent=provedBoth()?'可提升':'暂估分差';
    q('gain').textContent=gain>=0?`+${trainingScore(gain)}`:'—';
    updateTarget();
  }
  const fingerprint=()=>JSON.stringify({calculationScope:tool.calculationScope?.snapshot?.fingerprint,mode:tool.q('mode').value,event:tool.q('event').value,draft:currentDraft(),scope:q('scope').value,constraints:readCardBandConstraints(q('member-band'),q('support-band')),objective:q('objective').value,training:predicting(),rewards:q('rewards')?.checked??false,rewardGrowth:q('reward-growth')?.value??'level'});
  function sync(){
    root.hidden=tool.q('mode').value!=='challenge'||Boolean(tool.classList?.contains('task-workbench')&&tool.dataset.task!=='challenge');
    q('training-options').hidden=!predicting();
    if(key!==fingerprint()){
      stop();feedback.reset();key=fingerprint();resetResults();
      q('status').textContent=tool.draft.selectedSongId?'选择搜索范围，开始比较挑战出分。':'先在上方选择本期挑战歌曲和难度。';
    }
    const track=tool.data.tracks.find(t=>t.id===tool.draft.selectedSongId);
    q('song').textContent=track?`${track.title} · ${(tool.draft.selectedDifficulty??'expert').toUpperCase()}`:'尚未选择挑战歌曲';
    q('run').disabled=!!worker&&!paused||root.hidden||!track;
  }
  function summary(result,ongoing){
    const certificate=result.certifiedSearch;
    const apTiming=certificate?.scope==='team_for_chart_ap_policies'||result.results?.some(row=>row.apTimingPlan);
    const counts=`候选阶段完整复算 ${result.practical?.finalists??0} 支队伍${certificate?`，上界搜索已展开 ${certificate.expanded??certificate.evaluated} 个分支、完整评估 ${certificate.evaluated} 次；${certificate.candidateBoundPruned??0} 个候选经上界排除，待检查 ${certificate.frontier??'未知'} 个分支`:''}。完整评分比较全部 120 种技能顺序。`;
    const alternatives=certificate?.topNComplete
      ? (certificate.certifiedCount>1 ? `已验证前 ${certificate.certifiedCount} 支队伍的分数排名。` : '')
      : '备选仅供参考，未证明排名。';
    const proof=certificate?.bestProven
      ? (apTiming?'已证明所选卡库及预设 AP 微操策略内的最佳配队。':'已证明所选范围、当前模型内的最佳出分。')+alternatives
      : '尚未证明所选范围、当前模型内的最优。';
    const label=ongoing?'正在搜索最佳配队':result.status==='budget_exhausted'?'已达本轮搜索预算，可继续搜索':result.status==='paused'?'搜索已暂停，可继续搜索':['cancelled','aborted'].includes(result.status)?'搜索已停止':'冲榜配队推荐完成';
    const bound=!certificate?.bestProven&&Number.isFinite(certificate?.upperBound)&&Number.isFinite(certificate?.optimalityGap)?`未排除的分数上界 ${fmt(certificate.upperBound)}，与当前最佳相差至多 ${fmt(certificate.optimalityGap)} 分。`:'';
    const comparison=result.trainingCurrent?'以下为满养成搜索详情。':'';
    return {label,detail:`${comparison}${counts}${proof}${bound}${apTiming?'保留 60／120 帧、77 类时钟与统一 ±5 ms 检查；不包含任意逐键独立偏移。':''}`};
  }
  function showProgress(data){
    if(pausing)return;
    const text=data.type==='snapshot'?summary(data.result,true):{
      label:data.phase==='event-exact'?`验证最佳配队 · 已检查 ${fmt(data.expanded??data.completed??0)} 个分支`:data.stage||'正在搜索最佳配队',
      detail:data.phase==='event-exact'
        ?`已检查 ${fmt(data.expanded??data.completed??0)} 个分支，完整评估 ${fmt(data.evaluated??0)} 次${Number.isFinite(data.frontier)?`，待检查 ${fmt(data.frontier)} 个分支`:''}。分支总数动态变化。`
        :`${data.stage} · ${data.completed??0} / ${data.total??'…'}`
    };
    if(data.label)text.label=`${data.label} · ${text.label}`;
    if(Number.isFinite(data.elapsedMs))text.detail+=` 已用时 ${Math.floor(data.elapsedMs/1000)} 秒。`;
    feedback.update({...text,completed:data.completed,total:data.total});q('status').textContent=`${text.label}。${text.detail}`;
  }
  function render(){
    renderForecast();
    const visible=showPlan?{...results,results:[plan]}:showCurrent?results.trainingCurrent:results;
    const projected=Boolean(results.trainingCurrent&&!showCurrent);
    const view=[],nextArticles=new Map(),nextTabs=new Map(),focused=document.activeElement?.dataset?.challengeTeamKey;
    const tabs=resultTabs??=el('div',null,'task-event-result-tabs challenge-opt-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','冲榜候选队伍');view.push(tabs);
    const maximum=visible.objective==='maximum_song_score',reference=visible.searchScope==='reference';
    const identity=row=>row.draft.slots.map(slot=>`${slot.memberCardId}|${slot.supportCardId}`).join(';');
    const selected=visible.results.find(row=>identity(row)===selectedTeam)??visible.results[0];
    const buttons=[];
    for(const [index,row] of visible.results.entries()){
      const id=identity(row),signature=JSON.stringify([showPlan,row]),cached=articleCache.get(id),reuse=cached?.signature===signature;
      const card=reuse?cached.card:el('article',null,'challenge-opt-result task-event-plan-enter');
      const heading=reuse?cached.heading:el('h4',null,'challenge-opt-heading');
      const label=showPlan?(q('reserve').value==='all'?'方案最低分':'达标方案'):index===0?(visible.certifiedSearch?.bestProven?'最佳配队':'当前最佳候选'):`备选 ${index}`;
      card.hidden=row!==selected;
      const title=`${label} · ${row.apTimingPlan?(hasApTimingInstructions(row.apTimingPlan)?'微操预计分':'正拍预计分'):maximum?'最高估计分':'平均估计分'}`;
      if(!reuse||cached.title!==title)heading.textContent=`${title}\n${fmt(row.value)}`;
      let tab=tabCache.get(id);if(!tab){tab=el('button');tab.type='button';tab.dataset.challengeTeamKey=id;tab.addEventListener('click',()=>{selectedTeam=id;render();});}
      if(tab.textContent!==label)tab.textContent=label;
      tab.dataset.score=results.trainingCurrent?trainingScore(row.value):fmt(row.value);
      if(results.trainingCurrent)tab.setAttribute('aria-label',`${label}，${tab.dataset.score} 分`);
      tab.setAttribute('aria-pressed',String(row===selected));buttons.push(tab);nextTabs.set(id,tab);
      if(!reuse){
        if(!results.trainingCurrent)card.append(heading);
        const chips=el('div',null,'challenge-opt-metrics');
        const chip=(k,v,tone)=>{const s=el('span',null,'event-summary-chip');if(tone)s.dataset.tone=tone;s.append(el('span',k),el('b',v));return s;};
        if(row.apTimingPlan){
          if(hasApTimingInstructions(row.apTimingPlan)&&Number.isFinite(row.apTimingPlan.score)&&Number.isFinite(row.apTimingPlan.onTimeMinimumScore)){
            const gain=row.apTimingPlan.score-row.apTimingPlan.onTimeMinimumScore;
            if(gain!==0)chips.append(chip('较正拍',`${gain>0?'+':'−'}${fmt(Math.abs(gain))}`,gain>0?'good':'warn'));
          }
          chips.append(chip('最低',fmt(row.minimumScore)),chip('最高',fmt(row.maximumScore)));
        }else{
          chips.append(chip('最高',fmt(row.maximumScore)),chip('平均',fmt(row.expectedScore)),chip('最低',fmt(row.minimumScore)));
        }
        if(!reference&&row.delta!=null){
          chips.append(chip('较当前',`${row.delta>=0?'+':'−'}${fmt(Math.abs(row.delta))}`,row.delta>=0?'good':'warn'));
        }
        if(!results.trainingCurrent||row.minimumScore!==row.maximumScore||row.apTimingPlan||row.delta!=null)card.append(chips);
        const song=resultSong(tool.data,tool.draft);
        if(song)card.append(song);
        const apply=el('button','应用队伍','ui-btn-soft');apply.type='button';apply.addEventListener('click',()=>{
          tool.teamWorkspaceContext.applyDraft(row.draft);tool.q('bonus-source').value='team';
          tool.q('team-status').textContent='已应用挑战出分候选（含队长、配对与养成）；奖励加成已按新队伍重算。稳定评分仍请按实打填写。';
          tool.render();q('status').textContent='队伍已应用到上方；可重新计算与新队伍比较。';
        });
        const actions=el('div',null,'event-result-actions');
        actions.hidden=projected;
        actions.append(apply,eventTeamSaveButton(row.draft,'挑战出分队伍'));
        card.append(createEventTeamRoster(tool,row.draft,row,actions),
          skillActivation(tool,row.draft,{mode:'challenge',eventId:Number(tool.q('event').value),summary:row}));
      }
      if(projected&&!reuse){
        const changed=row.draft.modifiers.planningResult.changedCards;
        if(changed.length||!showPlan){
          const details=trainingDetails(tool.data,changed,showPlan?row.trainingCost:null);
          if(showPlan)details.open=true;
          card.append(details);
        }
      }
      nextArticles.set(id,{signature,card,heading,title});view.push(card);
    }
    reconcileCalculationView(tabs,buttons);reconcileCalculationView(q('results'),view);
    if(focused)nextTabs.get(focused)?.focus?.({preventScroll:true});articleCache=nextArticles;tabCache=nextTabs;
  }
  q('run').addEventListener('click',()=>{
    if(worker&&paused){paused=false;pausing=false;feedback.update({label:'正在搜索最佳配队',detail:'继续验证剩余分支，保留已找到的队伍'});q('run').disabled=true;q('cancel').hidden=false;root.setAttribute('aria-busy','true');worker.postMessage({type:'resume'});return;}
    if(worker)return;
    if(predicting()&&!updateTarget()){q('target').reportValidity();return;}
    try{
      const draft=currentDraft();
      assertToolTeamCompatible(tool.teamWorkspaceContext,draft);
      calculationScope=tool.calculationScope?.require({allowedTrackIds:eventScoreSongs(tool.data.rules.tables,Number(tool.q('event').value)).map(r=>`music-${r._liveMusicId}`)});
      if(calculationScope)calculationScope=selectedChartScope(calculationScope,{...draft,selectedDifficulty:draft.selectedDifficulty??'expert'});
      const chart=tool.data.charts.find(c=>c.trackId===draft.selectedSongId&&c.difficulty===(draft.selectedDifficulty??'expert'));
      if(!chart?.analysisDataUrl)throw Error('该难度没有可计算谱面，请重新选歌');
      const scope=q('scope').value;
      const profile=scope==='owned'||q('rewards')?.checked?tool.personalGrowthStore.read():null;
      if(scope==='owned'&&!profile)throw Error('请先在卡库中导入并保存实际养成，或切换为当前十张卡');
      draft.selectedDifficulty=chart.difficulty;
      // Retain explicit scenario/account overrides while filling saved account values.
      draft.modifiers={...profile?.account,...draft.modifiers};
      resetResults();
      if(predicting())q('result-target').value=q('target').value;
      worker=new Worker(new URL('./challenge-optimizer-worker.mjs',import.meta.url),{type:'module'});
      feedback.update({label:'准备冲榜配队',detail:'正在读取谱面与实际养成'});
      const active=worker;q('cancel').hidden=false;q('run').disabled=true;root.setAttribute('aria-busy','true');q('status').textContent='正在载入谱面与实际养成…';
      worker.addEventListener('message',({data})=>{
        if(worker!==active)return;
        if(data.type==='progress'){updates.progress(data);return;}
        if(data.type==='snapshot'){updates.result(data.result);updates.progress(data);return;}
        if(data.type==='result'){
          updates.stop();pausing=false;
          if(['paused','budget_exhausted'].includes(data.result.status)){
            paused=true;q('cancel').hidden=true;q('run').disabled=false;q('run').textContent='继续搜索';root.setAttribute('aria-busy','false');
          }else stop();
          results=data.result;render();const text=summary(results,false);
          feedback.finish(text.label,text.detail,['paused','budget_exhausted','cancelled','aborted'].includes(results.status)?'stopped':'complete');q('status').textContent=`${text.label}。${text.detail}`;
        }else {stop(true);q('status').textContent=`计算失败：${data.message}`;feedback.finish('计算失败',data.message,'error');}
      });
      worker.addEventListener('error',()=>{if(worker!==active)return;stop(true);q('status').textContent='计算服务加载失败，请重试。';feedback.finish('计算服务加载失败','请重试','error');});
      searchInput={rules:tool.data.rules,eventId:Number(tool.q('event').value),draft,scope,constraints:readCardBandConstraints(q('member-band'),q('support-band')),inventory:profile?.inventory,objective:q('objective').value==='ap_timing'?'maximum_song_score':q('objective').value,analysisDataUrl:chart.analysisDataUrl,training:predicting(),rewardCards:!predicting()&&q('rewards')?.checked&&scope!=='reference'?tool.data.eventRewardCards?.[Number(tool.q('event').value)]??[]:[],rewardGrowth:q('reward-growth')?.value??'level'};
      worker.postMessage(searchInput);
    }catch(error){stop();feedback.finish('无法开始计算',error.message,'error');q('status').textContent=error.message;}
  });
  q('cancel').addEventListener('click',()=>{if(!worker||paused)return;
    if(q('objective').value==='ap_timing'){stop(true);feedback.finish('微操搜索已停止','保留已完成复算的候选；再次开始会重新比较。','stopped');q('status').textContent='微操搜索已停止，保留已完成复算的候选；再次开始会重新比较。';return;}
    pausing=true;updates.stop({flushResult:true});feedback.update({label:'正在暂停',detail:'保留当前队伍与搜索进度'});worker.postMessage({type:'pause'});q('cancel').hidden=true;q('status').textContent='正在暂停，保留当前搜索进度…';});
  root.addEventListener('change',event=>{event.stopPropagation();sync();});
  for(const field of [q('member-band'),q('support-band')])field?.addEventListener('change',()=>sync());
  return {sync,predicting,invalidate:()=>{key='';stop();sync();},destroy:()=>{stop();clearPlan();feedback.destroy();}};
}
