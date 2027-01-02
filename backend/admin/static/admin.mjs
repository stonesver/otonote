import {deliveryStatus} from './delivery.mjs';
import {noticeManager} from './notices.mjs';
import {request} from './request.mjs';
import {renderPublicationReview, reviewStatusText, showPublished} from './publication-review.mjs';
const $ = id => document.getElementById(id);
const number = value => value == null ? '—' : new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 1}).format(value);
const time = value => value ? new Date(value * 1000).toLocaleTimeString('zh-CN', {timeZone:'Asia/Shanghai',hour12:false}) : '尚无数据';
const stamp = value => value ? new Date(value * 1000).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai',hour12:false}) : '尚无采样';
const words = {queued:'等待执行',running:'正在执行',succeeded:'已完成',failed:'失败',interrupted:'已中断',passed:'已完成',not_run:'尚未运行',unknown:'状态未知',unavailable:'不可用',success:'生成成功',cancelled:'已取消'};
let config, currentView = 'tasks', generation = 0;
const inFlight = new Map();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function empty(container, title, detail='') {
  const node = el('div', null, 'empty'); node.append(el('span', title));
  if (detail) node.append(el('small', detail)); container.replaceChildren(node);
}
function metrics(container, rows) {
  container.replaceChildren(...rows.map(([label,value,detail]) => {
    const card = el('div', null, 'metric'); card.append(el('span',label,'metric-label'),el('strong',value),el('small',detail)); return card;
  }));
}
function rows(container, items, title='尚无记录', detail='开始采集后会在这里显示。') {
  if (!items.length) return empty(container,title,detail);
  container.replaceChildren(...items.map(([label,value,hint]) => {
    const row = el('div',null,'data-row'), name=el('span',label);
    if(hint) name.append(el('small',hint)); row.append(name,el('strong',value)); return row;
  }));
}
async function api(path,options={}) {
  return request(path,options);
}
function status(message,error=false){$('health').textContent=message;$('health').parentElement.classList.toggle('error',error);}
function siteId(){return $('site').value;}
const notices = noticeManager({api,status:(...args)=>{if(currentView==='notices')status(...args);},siteId});
const alertLabels={worker_errors:'Worker 错误率升高',worker_budget:'Worker 请求接近运维预算',worker_metrics_stale:'Worker 指标不可用',trigger_failed:'服务器触发被拒绝',trigger_unconfirmed:'GitHub 是否受理尚未确认',trigger_stale:'服务器触发器回执缺失或过期',schedule_stale:'定时更新未及时到达',receipt_missing:'运行回执缺失',poll_stale:'计划检查超过宽限仍无运行结果',run_stuck:'运行超过六小时',run_failed:'生产阶段失败',delivery_unknown:'备用源站回执不可用',delivery_lag:'备用源站与 R2 版本不一致',remote_unavailable:'远端版本读取失败',ranking_stale:'榜单采集不新鲜',ranking_paused:'榜单采集已暂停',disk_budget:'剩余空间不足以覆盖发布预算'};
const regions = {global:'国际服', jp:'日服'};
const selectedRegions = new Map();
function actionsLink(text, path) {
  const link = el('a', text);
  link.href = 'https://github.com/stonesver/otonote/actions/' + path;
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}
function renderAlerts(health, fallback = false) {
  const box = el('div', null, 'alerts');
  if (!health || health.status === 'unavailable') {
    if (!fallback) box.append(el('p','健康采样缺失或已过期，请检查采样服务。'));
  } else {
    for (const row of health.alerts) {
      if (['delivery_lag','delivery_unknown'].includes(row.code) !== fallback) continue;
      const label = regions[row.region] || '全部区服';
      const line = el('p', label + ' · ' + alertLabels[row.code]);
      line.append(el('small', (row.state === 'firing' ? '告警' : '观察中') + ' · ' + stamp(row.firstSeen) + ' 起'));
      box.append(line);
    }
  }
  return box;
}
function receiptLabel(label, value) {
  const tone = value === '内容一致' ? 'good' : value.includes('不一致') ? 'warn' : 'muted';
  return el('span', label + ' · ' + value, 'receipt ' + tone);
}
function renderContentDelivery(profile,node) {
  const section = el('section',null,'content-delivery');
  const {health} = profile;
  const key = node.id + ':' + profile.id;
  const reviews = health?.publicationReviews;
  const choices = el('div', null, 'delivery-regions');
  choices.setAttribute('role','group');
  choices.setAttribute('aria-label','选择审核区服');
  const editor = el('div');
  const review = region => {
    selectedRegions.set(key,region);
    for (const button of choices.children) button.setAttribute('aria-pressed', String(button.dataset.region === region));
    const gen = generation;
    editor.replaceChildren(renderPublicationReview({node,profile,region,enabled:config.publicationReview,
      el,api,status:(...args)=>{if(gen===generation) status(...args);},
      refresh:()=>gen===generation && refresh(),confirm:confirmPublication}));
  };
  for (const [region,name] of Object.entries(regions)) {
    const {siteStatus,remote} = deliveryStatus(profile,region);
    const choice = el('button',null,'region-choice');
    choice.type = 'button'; choice.dataset.region = region;
    const heading = el('span',null,'region-heading');
    heading.append(el('strong',name),el('span',region.toUpperCase()));
    const queue = reviews?.status === 'ready' ? reviewStatusText(reviews.regions[region])
      : reviews?.status === 'disabled' ? '审核未启用' : '审核状态不可用';
    const receipts = el('span',null,'receipt-line');
    receipts.append(receiptLabel('正式站',siteStatus));
    if (remote?.status === 'produced') receipts.append(el('span','候选已生成','muted'));
    if (remote?.status === 'unchanged') receipts.append(el('span','本次无变化','muted'));
    const counts = el('span',null,'review-count');
    for (const label of queue.split(' · ')) counts.append(el('span',label));
    heading.append(receipts);
    choice.append(heading,counts);
    choice.addEventListener('click',()=>review(region));
    choices.append(choice);
  }
  review(selectedRegions.get(key) || 'global');
  const activity = el('div',null,'activity');
  const states = {success:'成功', failure:'失败', running:'运行中', skipped:'已跳过', cancelled:'已取消'};
  const origins = {schedule:'定时生产', external:'服务器触发', workflow_dispatch:'手动生产'};
  for (const [region,name] of Object.entries(regions)) {
    const run = health?.runs?.[region];
    if (!run) continue;
    const text = `${name} #${run.runId} · ${origins[run.origin] || '生产'} · ${states[run.status]}${run.failedStage ? ' · '+run.failedStage : ''}`;
    activity.append(config.preview ? el('span',text) : actionsLink(text,'runs/'+run.runId));
  }
  const link = el('a','核对版本'); link.href='#server';
  activity.append(link, actionsLink('查看正式站交付','workflows/static-site.yml'));
  const guide = el('details',null,'delivery-guide');
  guide.dataset.disclosure = key+':guide';
  guide.append(el('summary','手动更新与重试'));
  const links = el('div',null,'toolbar');
  links.append(actionsLink('生产游戏资源','workflows/content-r2.yml'),
    actionsLink('重试已保存的发布','workflows/retry-content-publication.yml'));
  guide.append(links,
    el('p','在 GitHub Actions 选择 Run workflow，分支选 main，按 global 或 jp 分别运行。promote 会尝试发布，shadow 只生成候选。'),
    el('p','已保存的发布晋级失败时，使用原发布编号先 verify 再 promote。R2 版本正确时，检查正式站交付任务。'));
  section.append(choices,renderAlerts(health),editor,activity,guide);
  return section;
}
function renderServer(profile,node) {
  const {health} = profile;
  const section = el('section',null,'content-delivery');
  const cards = el('div',null,'delivery-regions');
  const fallback = el('details',null,'delivery-guide');
  fallback.dataset.disclosure = `${node.id}:${profile.id}:fallback`;
  fallback.append(el('summary','回源前核对旧网页'),
    el('p',`备用源站按需同步，切换路由前请核对版本。最近采样 · ${stamp(profile.updatedAt)}`),
    renderAlerts(health,true));
  for (const [region,name] of Object.entries(regions)) {
    const {remote,site,origin,siteStatus,originStatus} = deliveryStatus(profile,region);
    const card = el('section',null,'delivery-region');
    const title = el('div', null, 'region-heading');
    title.append(el('h3',name),receiptLabel('正式站',siteStatus));
    const items = health?.publicationReviews?.regions?.[region]?.summary.items;
    if (items && Object.values(items).some(item=>item.visible || item.state==='published')) {
      const manage = el('a','管理已公开条目');
      manage.href='#tasks';
      manage.addEventListener('click',()=>{
        selectedRegions.set(node.id+':'+profile.id,region);
        showPublished(node.id,profile.id,region);
      });
      title.append(manage);
    }
    const list = el('dl',null,'versions'), details = el('details');
    details.dataset.disclosure = node.id+':'+profile.id+':'+region;
    details.append(el('summary','代码、HTML 组合与清单摘要'));
    const more = el('dl',null,'versions');
    for (const [label,item] of [['R2 当前',remote],['正式站',site]]) {
      list.append(el('dt',label),el('dd',item?.releaseId || '未取得回执'));
      if (!item?.releaseId) continue;
      if (item.renderPair) more.append(el('dt',label+'代码'),el('dd',item.renderPair.slice(0,24)),el('dt',label+' HTML'),el('dd',item.renderPair));
      more.append(el('dt',label+' SHA-256'),el('dd',item.manifestSha256));
      if (item.library) more.append(el('dt','关联区服'),el('dd',item.library.releaseId));
    }
    details.append(more);
    card.append(title,list,renderClientHealth(profile,region),details);
    cards.append(card);
    fallback.append(receiptLabel(name,originStatus));
    if (origin) {
      const info = el('dl',null,'versions');
      for (const [label,value] of [['内容',origin.contentReleaseId],['版本',origin.releaseId],['页面代码',origin.renderPair.slice(0,24)],['HTML 组合',origin.renderPair],['清单 SHA-256',origin.manifestSha256]]) {
        info.append(el('dt',label),el('dd',value));
      }
      fallback.append(info);
    }
  }
  section.append(cards);
  if (!health?.siteDelivery) section.append(el('p','尚无正式站回执。请检查正式站采样配置及采样服务。','caption'));
  section.append(el('p',`发布状态采样 · ${stamp(health?.observedAt)}`,'caption'),renderAlerts(health));
  const summary = el('div',null,'server-summary');
  const ranking = health?.ranking;
  const states = {complete:'采集完成', waiting:'等待采集', running:'采集中', failed:'采集失败', paused:'已暂停'};
  const storage = value => number(value / 1024**3)+' GiB';
  const worker = health?.worker;
  rows(summary,[
    ['玩家榜采集',states[ranking?.status] || '暂无有效采样',stamp(ranking?.observedAt)],
    ['服务器可用空间',health?.diskFreeBytes == null ? '未提供' : storage(health.diskFreeBytes),
      health?.diskRequiredBytes ? '发布预算 '+storage(health.diskRequiredBytes) : '未取得发布预算'],
    ['Worker 运行情况',worker?.status === 'ready' ? `${number(worker.recentRequests)} 次执行 · ${number(worker.recentErrors)} 次错误`
      : worker?.status === 'not_configured' ? '未启用采样' : '暂无有效采样',
      worker?.status === 'ready' ? `近 10 分钟 · CPU P99 ${number(worker.cpuTimeP99Us / 1000)} ms · UTC 今日 ${number(worker.utcDayRequests)} 次${worker.dailyRequestBudget ? ' / 预算 '+number(worker.dailyRequestBudget) : ''}` : '独立于网页交付回执']
  ]);
  section.append(summary,fallback);
  if (health?.history?.length) {
    const history = el('details',null,'delivery-guide');
    history.dataset.disclosure=node.id+':'+profile.id+':history';
    history.append(el('summary','最近告警与恢复'));
    for (const row of [...health.history].reverse().slice(0,20)) {
      history.append(el('p',`${stamp(row.at)} · ${regions[row.region] || '全部区服'} · ${alertLabels[row.code]} · ${row.transition === 'recovered' ? '已恢复' : '告警'}`));
    }
    section.append(history);
  }
  return section;
}

function renderClientHealth(profile,region){
  const box=el('div'),health=profile.health;
  const run=health?.runs?.[region];
  const actions={upgrade:'下一步升级客户端',retry_next_run:'等待下次运行重试',review:'需要 Agent 复核'};
  const expired=health?.alerts?.some(row=>row.region===region&&row.code==='poll_stale');
  let message;
  if(!health||health.status==='unavailable')message='采样不可用';
  else if(!run)message='缺少运行回执';
  else if(expired)message='运行回执已过期';
  else if(run.status==='running')message=run.diagnosisLabel?`本轮运行中 · 上次失败原因为${run.diagnosisLabel}`:'运行中，等待诊断';
  else if(!run.diagnosisLabel)message='回执未提供诊断';
  else if(run.action==='auto_adapted')message='本次已自动适配';
  else message=`${run.diagnosisLabel} · ${actions[run.action]||'下一步尚未确认'}`;
  box.append(el('p',`客户端适配 · ${message}`));
  const groups=Object.entries(health?.clientIssues?.[region]||{});
  if(health?.status!=='unavailable'&&groups.length){
    const details=el('details');
    details.dataset.disclosure=`${profile.id}:${region}:client`;
    details.append(el('summary','按问题分组 · 最多保留 20 条诊断采样'));
    for(const [key,group] of groups){
      details.append(el('p',`${group.label} · ${group.count} 次`),el('code',key,'delivery-version'));
    }
    box.append(details);
  }
  return box;
}

function renderTask(task){
  const row=el('div',null,'task'),name=el('div',task.message);
  name.append(el('small',`${({check:'检查版本',fetch:'拉取资源',build:'构建候选',publish:'发布候选'})[task.action]||'资源任务'} · ${task.profile} · ${task.id.slice(0,8)}`));
  row.append(el('span',words[task.status]||task.status),name,el('time',time(task.updated)));return row;
}
async function refreshNodes(gen=generation){
  const server = currentView === 'server';
  const container = $(server ? 'server-nodes' : 'nodes');
  const allowed=config.sites.find(s=>s.id===siteId())?.nodes||[];
  const nodes=config.nodes.filter(n=>allowed.includes(n.id));
  if(!nodes.length){
    status('当前站点未绑定资源节点');
    return empty(container,'还没有绑定资源节点','请在站点配置中指定节点。');
  }
  const results = await Promise.all(nodes.map(async node => {
    try { return {node, result:await api(`/api/nodes/${encodeURIComponent(node.id)}`)}; }
    catch(error) { return {node, result:{status:'unavailable', message:error.message}}; }
  }));
  if(gen!==generation || $('publish-confirm').open || document.activeElement?.matches('.content-review input:not([type=checkbox]), .content-review select:focus-visible'))return;
  const offline=results.filter(x=>x.result.status!=='ok').length;
  status(offline ? `${offline} 个节点暂不可用` : server ? '核对正式站与 R2 当前版本，查看榜单采集和网站公告。' : '选择区服，核对发布范围和开放时间。', Boolean(offline));
  $('updated').textContent=`查询于 ${time(Date.now()/1000)} · 北京时间`;
  const openDisclosures=new Set([...container.querySelectorAll('details[open][data-disclosure]')].map(item=>item.dataset.disclosure));
  const viewport = window.scrollY;
  const listPositions = new Map(Array.from(container.querySelectorAll('[data-review-list]'), list =>
    [list.dataset.reviewList, {top:list.scrollTop, focused:list.contains(document.activeElement) ? document.activeElement.value : null}]));
  container.replaceChildren(...results.map(({node,result})=>{
    const panel=el('div',null,'panel'),header=el('div',null,'node-header');
    header.append(el('h3',node.name),el('span',result.status==='ok'?'节点已连接':'节点不可用',result.status==='ok'?'badge':'badge warning'));panel.append(header);
    if(!result.data){panel.append(el('p',result.message || '请检查节点服务与 SSH 隧道。','caption'));return panel;}
    if (!server && result.data.profiles.length === 1 && result.data.profiles[0].productionOwner === 'github-actions-r2') {
      panel.classList.add('publishing');
      header.hidden = nodes.length === 1;
    }
    for(const profile of result.data.profiles){
      if(profile.productionOwner==='github-actions-r2'){
        panel.append(server ? renderServer(profile,node) : renderContentDelivery(profile,node));continue;
      }
      if(server){panel.append(el('p',profile.name+' · '+(profile.currentRelease || '暂无本机内容版本'),'caption'));continue;}
      const row=el('div',null,'node-profile'),description=el('div');
      description.append(el('p',profile.name),el('small',`最近运行：${words[profile.status]||profile.status} · ${profile.publication==='enabled'?'已开放授权发布':'发布权限未开放'}`));
      if(profile.currentRelease)description.append(el('small',`当前内容：${profile.currentRelease}`));
      if(profile.candidate)description.append(el('small',`候选：${profile.candidate.id.slice(0,12)} · ${profile.candidate.contentReleaseId} · ${profile.candidate.stale?'线上版本已改变，请重新构建':'已校验，等待发布'}`));
      const actions=el('div',null,'toolbar'),busy=result.data.tasks.some(t=>t.profile===profile.id&&['queued','running'].includes(t.status));
      for(const [action,title] of Object.entries({check:'检查版本',fetch:'拉取资源',build:'构建候选',publish:'发布候选'})){
        const button=el('button',title),available=(profile.capabilities||['check']).includes(action);
        button.disabled=!node.writable||!available||busy||(action==='build'&&!profile.inputsReady)||(action==='publish'&&(!node.canPublish||!profile.candidate||profile.candidate.stale));
        button.title=busy?'已有任务排队或执行中':!available?'节点未开放此操作':action==='build'?'使用已拉取的输入构建，不改变线上内容':action==='publish'?'发布选中的已验证候选':'后台执行，关闭页面也会继续';
        button.addEventListener('click',async()=>{
          if(action==='publish'&&!await confirmPublish(profile))return;
          button.disabled=true;const payload={profile:profile.id,action,key:crypto.randomUUID()};
          if(action==='publish')payload.candidate=profile.candidate.id;
          try{await api(`/api/nodes/${node.id}/tasks`,{method:'POST',headers:{'Content-Type':'application/json','X-OurNotes-Request':'1'},body:JSON.stringify(payload)});status(`${title}任务已提交，关闭页面也会继续执行。`);}
          catch(error){status(`${error.message} 请先查看任务列表，避免重复提交。`,true);}
          await refreshNodes();
        });actions.append(button);
      }
      row.append(description,actions);panel.append(row);
      if(profile.steps?.length) rows(panel.appendChild(el('div')),profile.steps.map(s=>[s.name,words[s.status]||s.status]));
    }
    if(server)return panel;
    const migrated=new Set(result.data.profiles.filter(p=>p.productionOwner==='github-actions-r2').map(p=>p.id));
    const history=result.data.tasks.filter(task=>migrated.has(task.profile));
    for(const task of result.data.tasks.filter(task=>!migrated.has(task.profile)))panel.append(renderTask(task));
    if(history.length){
      const archive=el('details',null,'delivery-guide');archive.append(el('summary',`旧服务器任务记录（${history.length}）`),el('p','迁移前的本机记录，仅供查阅；与当前 Actions 运行无关。','caption'));
      archive.dataset.disclosure=`${node.id}:history`;
      for(const task of history)archive.append(renderTask(task));panel.append(archive);
    }
    if(!result.data.tasks.length&&result.data.profiles.some(p=>!migrated.has(p.id)))panel.append(el('p','尚未提交任务。','caption'));return panel;
  }));
  for(const disclosure of container.querySelectorAll('details[data-disclosure]'))if(openDisclosures.has(disclosure.dataset.disclosure))disclosure.open=true;
  for (const list of container.querySelectorAll('[data-review-list]')) {
    const previous = listPositions.get(list.dataset.reviewList);
    if (!previous || list.hidden) continue;
    if (previous.focused) {
      const target = [...list.querySelectorAll('button,input')].find(el => el.value === previous.focused);
      target?.focus({preventScroll:true});
    }
    list.scrollTop = previous.top;
  }
  if (listPositions.size && window.scrollY !== viewport) window.scrollTo({top:viewport, behavior:'instant'});
}
function confirmPublish(profile){
  return confirmPublication(`将发布候选 ${profile.candidate.id.slice(0,12)}（${profile.candidate.contentReleaseId}）。发布后网站使用该内容，上一版保留用于回退。`);
}
function confirmPublication(message,action='发布候选'){
  const dialog=$('publish-confirm');$('publish-description').textContent=message;
  $('publish-heading').textContent='确认'+action;
  $('publish-apply').textContent=action;
  return new Promise(resolve=>{dialog.addEventListener('close',()=>resolve(dialog.returnValue==='publish'),{once:true});dialog.returnValue='cancel';dialog.showModal();});
}
function settings(){rows($('settings'),[
  ['连接方式',config.connection],['运行模式',config.preview?'本地只读预览':'认证代理保护'],
  ...config.sites.map(s=>[s.name,s.id,`网站公告${s.noticesEnabled?'已接入':'未配置'} · ${s.nodes?.length||0} 个资源节点`]),
  ...config.nodes.map(n=>[n.name,n.canPublish&&config.publicationReview?'可审核发布':'未开放发布审核'])]);}
const loginSources = {web:'网页同步',event:'活动榜',finalize:'最终归档',arena:'激奏榜',population:'人数探测',live:'即时查询'};
const loginActions = {init:'初始化',pause:'人工暂停',resume:'解除全局暂停',
  'pause-web':'暂停网页登录','resume-web':'解除网页暂停',
  'pause-ranking-login':'暂停采集新登录','resume-ranking-login':'解除采集登录暂停'};
const loginReasons = {initial:'初始化',manual:'人工操作',interrupted:'认证中断',rate_limited:'上游限流',verification_required:'需要安全验证'};
let changingLogin = false, loginRevision = 0;
function renderLoginControl(result, site, gen) {
  const box=$('login-control');
  if(result.status!=='ok'){
    empty(box,result.status==='unconfigured'?'尚未配置共享登录控制':'控制状态不可用','登录统计与操作暂不可用，HTTP 诊断独立显示。');
    for(const id of ['login-metrics','login-sources','login-regions','login-errors','login-actions']) $(id).replaceChildren();
    return;
  }
  const d=result.data;
  const heading=el('div',null,'panel-heading');
  heading.append(el('h2',!d.reuseAllowed?'登录与会话复用已暂停':d.paused?'SDK 新登录已熔断':'登录控制'));
  const gates=[['网页登录',d.webPaused],['采集新登录',d.rankingPaused]]
    .map(([name,held])=>name+(held?'已单独暂停':d.paused?'已熔断':'允许')).join(' · ');
  const actions=d.paused?(d.reuseAllowed?['pause','resume']:['resume']):['pause'];
  if(!result.canWrite)heading.append(el('span','只读'));
  else for(const action of actions){
    const button=el('button',action==='resume'?'解除全局暂停':'全部暂停');
    button.disabled=changingLogin;
    button.onclick=async()=>{
      if(changingLogin||gen!==generation||site!==siteId())return;
      const prompt=action==='resume'?'确认已获准解除全局暂停？单独暂停的通道仍关闭，其余通道可新登录。此操作不启动服务或测试登录。':'确认暂停所有网页账号同步和榜单登录及复用？已保存榜单仍可查看。';
      if(!window.confirm(prompt))return;
      changingLogin=true;loginRevision++;button.disabled=true;
      try{
        const next=await api('/api/login-control/'+encodeURIComponent(site),{method:'POST',
          headers:{'Content-Type':'application/json','X-OurNotes-Request':'1'},body:JSON.stringify({action,generation:d.generation})});
        if(gen===generation){changingLogin=false;renderLoginControl(next,site,gen);status('共享登录状态已更新');}
      }catch(error){
        if(gen===generation){empty(box,'操作结果待核对','请刷新状态后再操作。');status(error.message,true);}
      }finally{changingLogin=false;if(gen!==generation&&currentView==='growth')void refreshLogin(generation);}
    };
    heading.append(button);
  }
  const source=d.source==='operator'?'管理员':loginSources[d.source]||'未知来源';
  box.replaceChildren(heading,el('p',gates+(d.reuseAllowed?' · 允许复用匹配的榜单会话':' · 禁止复用榜单会话')),
    el('p',`${loginReasons[d.reason]||d.reason} · ${source} · ${stamp(d.changedAt)}`),
    el('p',`最近 SDK 成功：${stamp(d.lastSuccessAt)} · 统计起点：${stamp(d.metricsSince)} · 更新于 ${stamp(d.generatedAt)}`,'caption'));
  rows($('login-actions'),d.actions.slice().reverse().map(a=>[loginActions[a.action],stamp(a.at),'版本 '+a.generation]),'暂无控制操作');
  if(!d.metricsSince){
    empty($('login-metrics'),'尚无分时统计','升级前的累计计数不计入滚动窗口。');
    for(const id of ['login-sources','login-regions','login-errors']) $(id).replaceChildren();
    return;
  }
  const windows=[[d.hour,'近 1 小时'],[d.day,'近 24 小时']];
  metrics($('login-metrics'),windows.flatMap(([w,label])=>{
    const total=Object.values(w.attempts).reduce((sum,n)=>sum+n,0);
    const reused=Object.values(w.regions).reduce((sum,r)=>sum+r.reused,0);
    return [[label+' · SDK 登录',number(total),total?`成功 ${number(w.successes)} · ${number(100*w.successes/total)}%`:'无登录尝试'],
      [label+' · 会话复用',number(reused),'不计入 SDK 登录次数']];
  }));
  rows($('login-sources'),Object.entries(loginSources).map(([key,title])=>[title,`${number(d.hour.attempts[key])} / ${number(d.day.attempts[key])}`]));
  rows($('login-errors'),Object.entries(d.day.errors).map(([code,count])=>[code,`${number(d.hour.errors[code]||0)} / ${number(count)}`]),'窗口内无 SDK 错误');
  rows($('login-regions'),Object.entries({'global-hmt':'港澳台','global-en':'EN','global-kr':'韩服'}).flatMap(([key,title])=>
    windows.map(([w,label])=>{const r=w.regions[key];return [title+' · '+label,[r.created,r.reused,r.invalidated].map(number).join(' / ')];})));
}
async function refreshLogin(gen){
  if(changingLogin)return;
  const site=siteId(),revision=++loginRevision;
  const result=await api('/api/login-control/'+encodeURIComponent(site)).catch(()=>({status:'unavailable'}));
  if(gen===generation&&revision===loginRevision)renderLoginControl(result,site,gen);
}
async function refreshGrowth(gen=generation){
  const result=await api(`/api/growth/${encodeURIComponent(siteId())}`);
  if(gen!==generation)return;
  const d=result.data;
  if(result.status!=='ok'||!d){
    metrics($('growth-metrics'),[['POST 请求','—','诊断快照不可用'],['成功','—','HTTP 2xx'],['422','—','登录或请求失败'],['408 / 429','—','超时 / 限流']]);
    for(const id of ['growth-statuses','growth-errors','growth-failures'])empty($(id),'诊断快照暂不可用','检查宿主机导出定时器与统计服务。');
    status('HTTP 诊断快照暂不可用',true);return;
  }
  const counts=d.statusCounts||{}, successes=Object.entries(counts).reduce((sum,[code,count])=>sum+(Number(code)<300?count:0),0);
  metrics($('growth-metrics'),[['POST 请求',number(d.requests),'近 24 小时'],['成功',number(successes),'HTTP 2xx'],['422',number(counts['422']||0),'通常为业务拒绝'],['408 / 429',`${number(counts['408']||0)} / ${number(counts['429']||0)}`,'请求超时 / 网关限流']]);
  rows($('growth-statuses'),Object.entries(counts).sort((a,b)=>Number(a[0])-Number(b[0])).map(([code,count])=>[`HTTP ${code}`,number(count)]),'窗口内没有 POST');
  rows($('growth-errors'),Object.entries(d.errorCounts||{}).sort((a,b)=>b[1]-a[1]).map(([code,count])=>[code,number(count)]),'未发现已分类网关错误','HTTP 错误可能尚未到达网关。');
  const failures=(d.recentFailures||[]).map(row=>{
    const item=el('div',null,'diagnostic-row');
    const when=el('time',new Date(row.time).toLocaleString('zh-CN',{hour12:false}));
    const detail=el('div');detail.append(el('strong',`HTTP ${row.status} · ${row.error||'无网关错误码'}`),
      el('small',`${row.route} · ${row.stage} · ${row.reason||'原因未判明'}`));
    if(row.message)detail.append(el('small',`SDK 提示：${row.message}${row.messageState==='redacted'?'（敏感片段已遮蔽）':''}`));
    else if(row.messageState==='omitted')detail.append(el('small','SDK 提示包含无法安全保留的内容，已省略。'));
    item.append(when,detail,el('code',row.requestId));return item;
  });
  if(failures.length)$('growth-failures').replaceChildren(...failures);else empty($('growth-failures'),'窗口内没有失败 POST');
  status('登录诊断已更新');
  $('updated').textContent=`快照 ${new Date(d.generatedAt).toLocaleString('zh-CN',{hour12:false})} · 首条 ${d.firstRequest?new Date(d.firstRequest).toLocaleString('zh-CN',{hour12:false}):'无'} · 末条 ${d.lastRequest?new Date(d.lastRequest).toLocaleString('zh-CN',{hour12:false}):'无'}`;
}
async function refresh(){
  const view=currentView;
  if(!config||(!siteId()&&view!=='settings'))return;
  if(inFlight.has(view)){$('refresh').disabled=true;return;}
  const gen=generation;inFlight.set(view,gen);$('refresh').disabled=true;
  try{
    if(view==='growth')await Promise.all([refreshGrowth(gen),refreshLogin(gen)]);
    else if(view==='tasks')await refreshNodes(gen);
    else if(view==='server')await Promise.all([refreshNodes(gen), refreshServerNotices(gen)]);
    else if(view==='notices')await notices.load();
    else{settings();status('配置仅在后端维护 · 页面不显示密钥');}
  }catch(error){if(gen===generation)status(error.message,true);}
  finally{
    inFlight.delete(view);
    if(currentView===view){$('refresh').disabled=false;if(gen!==generation)queueMicrotask(()=>refresh());}
  }
}

async function refreshServerNotices(gen) {
  const enabled = config.sites.find(site => site.id === siteId()).noticesEnabled;
  $('server-notices').hidden = !enabled;
  if (!enabled) return;
  const list = $('server-notice-list');
  try {
    const result = await api('/api/notices/' + encodeURIComponent(siteId()));
    if (gen === generation) notices.showOnServer(list, result);
  } catch (error) {
    if (gen === generation) empty(list, '无法读取网站公告', error.message);
  }
}

function navigate(){
  const links = [...document.querySelectorAll('[data-view]')];
  const active = links.find(link => link.hash === location.hash) || links[0];
  if (location.hash && location.hash !== active.hash) history.replaceState(null,'',active.hash);
  currentView = active.dataset.view;
  generation++;
  for(const view of document.querySelectorAll('.view'))view.hidden=view.id!==`view-${currentView}`;
  for(const link of links) {
    if(link === active)link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  status('正在读取数据…');$('updated').textContent='';
  $('title').textContent=active.textContent;
  $('refresh').disabled=inFlight.has(currentView);
  if (!siteId() && currentView !== 'settings') status('尚未配置站点');
  else refresh();
}
$('refresh').addEventListener('click',()=>refresh());
$('site').addEventListener('change',()=>{
  for (const id of ['nodes', 'server-nodes', 'server-notice-list']) $(id).replaceChildren();
  renderLoginControl({status:'unavailable'});
  navigate();
});
addEventListener('hashchange',navigate);
try{
  config=await api('/api/config');
  $('preview').hidden=!config.preview;
  $('site').replaceChildren(...config.sites.map(s=>new Option(s.name||s.id,s.id)));
  navigate();
}
catch(error){status(error.message,true);}
setInterval(()=>{
  if(document.hidden || !['tasks','server','growth'].includes(currentView)) return;
  if($('publish-confirm').open || document.activeElement?.matches('.content-review input:not([type=checkbox]), .content-review select:focus-visible')) return;
  refresh();
},30000);
