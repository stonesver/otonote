import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareTool, stageClientTools,whenDocumentParsed,readToolJson} from '../src/runtime/tool-startup.mjs';

test('tool preparation starts after parsing while deferred analytics can still be pending',()=>{
 const document=new EventTarget();document.readyState='loading';let starts=0;
 whenDocumentParsed(document,()=>starts++);
 document.dispatchEvent(new Event('readystatechange'));assert.equal(starts,0);
 document.readyState='interactive';document.dispatchEvent(new Event('readystatechange'));
 assert.equal(starts,1,'do not wait for DOMContentLoaded and third-party deferred scripts');
 document.dispatchEvent(new Event('DOMContentLoaded'));
 document.readyState='complete';document.dispatchEvent(new Event('readystatechange'));
 assert.equal(starts,1,'prepare a workbench only once');
});

test('already parsed documents prepare immediately',()=>{
 const document=new EventTarget();document.readyState='interactive';let starts=0;
 whenDocumentParsed(document,()=>starts++);assert.equal(starts,1);
});

test('cold-rendered tools are hidden before attachment and revealed together after initialization', () => {
  const styles = [], gates = [];
  const regions = [0, 1].map(() => ({ attributes:new Set(), inert:false, hidden:false,
    setAttribute(name){this.attributes.add(name);}, removeAttribute(name){this.attributes.delete(name);},
    before(node){gates.push(node);}
  }));
  const document = {
    head:{append:node=>styles.push(node)},
    querySelectorAll:selector=>{assert.ok(selector.includes('team-center'));return regions;},
    createElement:()=>({setAttribute(){},remove(){this.removed=true;}})
  };
  const reveal = stageClientTools(document, 'zh-CN');
  assert.equal(gates.length, 2);
  assert.match(styles[0].textContent, /display: none !important/);
  assert.ok(regions.every(r=>r.hidden && r.inert && r.attributes.has('data-tool-pending')));
  assert.ok(gates.every(g=>/正在准备工具/.test(g.textContent) && !g.removed));
  reveal();
  assert.ok(regions.every(r=>!r.hidden && !r.inert && !r.attributes.size));
  assert.ok(gates.every(g=>g.removed));
});

function fixture() {
  const nodes = ['cards', 'songs'].map(name => ({dataset:{deferredJson:name, sha256:name}, textContent:''}));
  const modules = ['picker', 'workbench'].map(deferredModule => ({dataset:{deferredModule}}));
  const region = {inert:true, hidden:true, attributes:new Set(['aria-busy','data-tool-pending']),
    removeAttribute(name){this.attributes.delete(name);}, querySelectorAll:()=>nodes};
  const status = {textContent:''}, retry = {hidden:true};
  const gate = {removed:false, remove(){this.removed=true;}, querySelector:()=>({setAttribute(){}})};
  const lookup = {'[data-tool-pending]':region,'[data-tool-status]':status,'[data-tool-gate]':gate,'[data-tool-retry]':retry};
  let ready = 0;
  return {nodes, region, gate, status, retry,
    options:{document:{querySelector:key=>lookup[key],querySelectorAll:()=>modules},locale:'zh-CN',onReady:()=>ready++,onError:()=>{}},
    ready:()=>ready};
}

test('entering a tool starts all data reads and enables it only after ordered module initialization', async () => {
  const f = fixture(), pending = new Map(), imported = [];
  const task = prepareTool({...f.options,
    readJson:(url, hash)=>{assert.equal(url,hash); return new Promise(resolve=>pending.set(url,resolve));},
    importModule:async url=>{
      assert.deepEqual(f.nodes.map(n=>JSON.parse(n.textContent)),[{cards:1},{songs:1}]);
      assert.equal(f.region.inert,true);
      assert.equal(f.region.hidden,true, 'the old controls stay out of the first paint');
      imported.push(url);
    }
  });
  assert.deepEqual([...pending.keys()],['cards','songs']);
  pending.get('cards')({cards:1});
  await Promise.resolve();
  assert.deepEqual(imported,[]);
  pending.get('songs')({songs:1});
  await task;
  assert.deepEqual(imported,['picker','workbench']);
  assert.equal(f.region.inert,false);
  assert.equal(f.region.hidden,false);
  assert.equal(f.region.attributes.size,0);
  assert.equal(f.gate.removed,true);
  assert.equal(f.ready(),1);
});

for (const stage of ['data','module']) test(`${stage} failure leaves controls locked and exposes a real reload`, async () => {
  const f=fixture();
  await prepareTool({...f.options,
    readJson:async()=>{if(stage==='data')throw Error('offline');return {};},
    importModule:async()=>{throw Error('module failed');}
  });
  assert.equal(f.region.inert,true);
  assert.equal(f.region.hidden,true);
  assert.equal(f.gate.removed,false);
  assert.equal(f.retry.hidden,false);
  assert.match(f.status.textContent,/准备失败/);
  assert.equal(f.ready(),0);
});

test('unavailable tools do not load dormant modules or data', async () => {
  await prepareTool({document:{querySelector:()=>null},readJson:()=>assert.fail(),importModule:()=>assert.fail()});
});


test('split rules load alongside page data and reach the workbench without a JSON round trip', async () => {
  const f = fixture(), calls = [], rules = { tables: { MemberCard: [{ _id: 1 }] } }, data = { labels: {} };
  f.nodes[0].matches = () => true;
  Object.assign(f.nodes[0].dataset, { deferredRules: 'rules', rulesSha256: 'rules-hash', rulesField: 'formalRules' });
  await prepareTool({ ...f.options,
    readJson: async (url, hash) => { calls.push([url, hash]); return url === 'rules' ? rules : url === 'cards' ? data : {}; },
    importModule: async () => {
      assert.equal(readToolJson(f.nodes[0]), data);
      assert.equal(readToolJson(f.nodes[0]).formalRules, rules);
      assert.equal(f.nodes[0].textContent, '');
    }
  });
  assert.deepEqual(calls, [['cards','cards'],['rules','rules-hash'],['songs','songs']]);
  assert.deepEqual(readToolJson({ textContent: '{"inline":true}' }), { inline: true });
});

test('failed rules integrity keeps a split-data tool locked', async () => {
  const f = fixture();
  Object.assign(f.nodes[0].dataset, { deferredRules: 'rules', rulesSha256: 'bad', rulesField: 'rules' });
  await prepareTool({ ...f.options, readJson: async url => { if (url === 'rules') throw Error('integrity'); return {}; },
    importModule: () => assert.fail('no partially initialized tool') });
  assert.equal(f.region.inert, true); assert.equal(f.ready(), 0); assert.equal(f.retry.hidden, false);
});

test('fixed-team restoration loads full cards before connection, empty drafts wait for the workspace', async t => {
 const {loadTeamWorkspaceData}=await import('../src/lib/shared-team-loader.mjs');
 const storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 t.after(()=>{if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete globalThis.localStorage;});
 for (const [suffix,stored,immediate] of [['',false,false],['#team-draft=members%3D%2C%2C%2C%2C',false,false],
   ['?members=member-card-1',false,true],['#team-draft=supports%3Dsupport-card-1',false,true],['',true,true]]) {
  const f=fixture(), node=f.nodes[0], reads=[];
  const data={memberCards:[{id:'member-card-1'}],supportCards:[],rules:{},filterVisualOptions:{},growthIcons:{}};
  const full={memberCards:[{id:'member-card-1',skills:['leader']}],supportCards:[]};
  f.options.document.URL='https://example.org/global/zh-CN/tools/team/'+suffix;
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>stored?'saved':null}});
  node.matches=()=>true;
  Object.assign(node.dataset,{deferredCards:'details',cardsSha256:'digest'});
  await prepareTool({...f.options,readJson:async(url,hash)=>{
   if(url==='details'){reads.push(hash);return full;}
   return url==='cards'?data:{};
  },importModule:async()=>{}});
  assert.equal(f.ready(),1);
  assert.deepEqual(reads,immediate?['digest']:[]);
  const input=readToolJson(node);
  const workspace=await loadTeamWorkspaceData({data:input});
  assert.equal(workspace.memberCards,full.memberCards);
  assert.equal(input.memberCards,full.memberCards);
  await loadTeamWorkspaceData({data:input});
  assert.deepEqual(reads,['digest']);
 }
});

test('cached team templates bind fresh workbench inputs and preserve the checked rule object',async()=>{
 const {teamToolJson,bindTeamInputs}=await import('../src/runtime/tool-startup.mjs');
 const teamInputs={},rules={tables:{}},value={rules,title:'</script>'};
 assert.equal(teamToolJson({teamInputs},value),'');
 const mount=()=>{
  const node={textContent:''};
  bindTeamInputs({querySelector:()=>node},teamInputs);
  return readToolJson(node);
 };
 const first=mount();first.title='edited';
 const second=mount();
 assert.equal(second.title,value.title);
 assert.equal(second.rules,rules);
 const html=teamToolJson({},value);
 assert.ok(!html.includes('</script>'));
 assert.deepEqual(JSON.parse(html),value);
});
