import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {deliveryStatus} from '../../backend/admin/static/delivery.mjs';
const source=readFileSync(new URL('../../backend/admin/static/admin.mjs',import.meta.url),'utf8');
function harness(load){
 const declarations=source.slice(source.indexOf('let config,'),source.indexOf('\nfunction el('));
 const refresh=source.slice(source.indexOf('async function refresh('),source.indexOf('\nfunction navigate('));
 return new Function('noticeLoad',`${declarations}
 const button={disabled:false}, events=[], siteId=()=> 'site', $=()=>button;
 const status=(text)=>events.push(text), refreshNodes=async()=>{events.push('tasks');};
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
 await app.switchView('tasks');
 assert.ok(app.events.includes('tasks'),'publication request must start before notices finishes');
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

test('public site and fallback are compared independently to the released manifest',()=>{
  const global = {releaseId:'global',manifestSha256:'first'};
  const jp = {releaseId:'jp',manifestSha256:'second'};
  const profile = {
    health:{status:'attention',delivery:{global:{...global,currentDelivered:false},jp},
      siteDelivery:{global:{...global,library:jp}}},
    delivery:{status:'ready',regions:{global:{...global,manifestSha256:'old'},jp}}
  };
  const status=region=>deliveryStatus(profile,region);
  assert.equal(status('global').siteStatus,'内容一致');
  assert.equal(status('global').originStatus,'版本不一致');
  assert.equal(status('jp').siteStatus,'未核对');
  assert.equal(status('jp').originStatus,'内容一致');
  profile.health.delivery.jp={...jp,releaseId:'next'};
  assert.equal(status('global').siteStatus,'关联版本不一致');
  profile.health.status='unavailable';
  assert.equal(status('global').siteStatus,'未核对');
  assert.equal(status('jp').originStatus,'未核对');
});
