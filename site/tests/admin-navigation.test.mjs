import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../../backend/admin/static/admin.mjs',import.meta.url),'utf8');
function harness(load){
 const declarations=source.slice(source.indexOf('let config,'),source.indexOf('\nfunction el('));
 const refresh=source.slice(source.indexOf('async function refresh('),source.indexOf('\nfunction navigate('));
 return new Function('noticeLoad',`${declarations}
 const button={disabled:false}, events=[], siteId=()=> 'site', $=()=>button;
 const status=(text)=>events.push(text), refreshLoads=async()=>{events.push('load');};
 const api=async()=>({}), renderSummary=()=>events.push('overview');
 const notices={load:noticeLoad};
 const settings=()=>events.push('settings');
 ${refresh}
 config={};currentView='notices';
 return {events,button,refresh, switchView(view){currentView=view;generation++;return refresh();}};
 `)(load);
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('switching away from pending notices starts other modules without waiting or stale status',async()=>{
 let finish;const gate=new Promise(resolve=>finish=resolve);
 const app=harness(()=>gate), notices=app.refresh();
 await flush();
 await app.switchView('load');
 assert.ok(app.events.includes('load'),'load request must start before notices finishes');
 assert.equal(app.button.disabled,false);
 const before=[...app.events];finish();await notices;await flush();
 assert.deepEqual(app.events,before,'old notices completion must not overwrite the current status');
});
test('same module refreshes are coalesced and old failures do not overwrite another module',async()=>{
 let fail,calls=0;const gate=new Promise((_resolve,reject)=>fail=reject);
 const app=harness(()=>{calls++;return gate;});
 const notices=app.refresh();await app.refresh();assert.equal(calls,1);
 await app.switchView('settings');const before=[...app.events];
 fail(new Error('old notices failure'));await notices;await flush();
 assert.deepEqual(app.events,before);assert.equal(app.button.disabled,false);
});

function deliveryCards(health){
 const el=(tag,text,className)=>({tag,text,className,dataset:{},children:[],append(...items){this.children.push(...items);}});
 const render=new Function('el',`
  const config={}, renderPublicationReview=()=>el('section'), api=null, status=null, refreshNodes=null, confirmPublication=null;
  ${source.slice(source.indexOf('function renderUpdateHealth('),source.indexOf('\nfunction renderTask('))}
  return renderContentDelivery;
 `)(el);
 const panel=render({id:'content',health},{});
 const content=node=>[node.text,...node.children.map(content)].filter(Boolean).join(' ');
 return panel.children.find(child=>child.className==='delivery-regions').children.map(content);
}

test('delivery cards separate client actions and sampled issues by region',()=>{
 const [global,jp]=deliveryCards({status:'attention',runs:{
  global:{runId:31,status:'failure',diagnosisLabel:'安装包来源不可用',action:'retry_next_run'},
  jp:{runId:32,status:'failure',diagnosisLabel:'激奏舞台数据待复核',action:'review'}},
  clientIssues:{global:{'global:client:package_source_unavailable':{label:'安装包来源不可用',count:2}}}});
 assert.match(global,/Global 国际服.*安装包来源不可用 · 等待下次运行重试.*诊断采样.*2 次.*global:client:package_source_unavailable/);
 assert.doesNotMatch(global,/Agent|已自动适配/);
 assert.match(jp,/JP 日服.*激奏舞台数据待复核 · 需要 Agent 复核/);
 assert.doesNotMatch(jp,/重试|global:client|已自动适配/);
});

test('delivery success or an expired sample cannot substitute for an explicit adaptation',()=>{
 const health={status:'healthy',runs:{global:{runId:42,status:'success'},jp:{runId:43,status:'failure',
  diagnosisLabel:'客户端需要更新',action:'upgrade'}},delivery:{global:{status:'delivered'}}};
 const [global,jp]=deliveryCards(health);
 assert.match(global,/已交付.*回执未提供诊断/);
 assert.match(jp,/下一步升级客户端/);
 assert.doesNotMatch(global+jp,/已自动适配/);
 Object.assign(health.runs.global,{diagnosisLabel:'客户端需要更新',action:'auto_adapted'});
 assert.match(deliveryCards(health)[0],/本次已自动适配/);
 health.alerts=[{code:'poll_stale',region:'global'}];
 assert.match(deliveryCards(health)[0],/运行回执已过期/);
 assert.doesNotMatch(deliveryCards(health)[0],/已自动适配/);
 assert.doesNotMatch(deliveryCards({...health,status:'unavailable'}).join(' '),/自动适配|升级客户端/);
 health.runs.jp.status='running';
 assert.match(deliveryCards(health)[1],/本轮运行中 · 上次失败原因为客户端需要更新/);
 assert.doesNotMatch(deliveryCards(health)[1],/下一步升级客户端/);
});
