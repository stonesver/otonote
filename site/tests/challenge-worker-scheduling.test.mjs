import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

async function harness(t,createSession){
 const workerUrl=new URL('../src/lib/challenge-optimizer-worker.mjs',import.meta.url);
 let listener,time=0;const messages=[],waits=[];
 const prior={self:globalThis.self,fetch:globalThis.fetch,__createChallengeSession:globalThis.__createChallengeSession};
 globalThis.self={addEventListener:(_,fn)=>{listener=fn;},postMessage:data=>messages.push(data)};
 globalThis.fetch=async()=>({ok:true,json:async()=>({})});
 globalThis.__createChallengeSession=createSession(()=>{time++;});
 t.mock.method(performance,'now',()=>time);
 t.mock.method(globalThis,'setTimeout',(fn,ms)=>{waits.push(ms);queueMicrotask(fn);return waits.length;});
 t.after(()=>{for(const [k,v] of Object.entries(prior)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}});
 const asModule=source=>'data:text/javascript,'+encodeURIComponent(source).replaceAll("'",'%27');
 const stub=asModule('export const createChallengeSearchSession=globalThis.__createChallengeSession;')+'#'+Math.random();
 let source=await readFile(process.env.CHALLENGE_WORKER_BASELINE??workerUrl,'utf8');
 source=source.replace(/from ['"](\.\/[^'"]+)['"]/g,(_,path)=>`from '${path==='./challenge-optimizer.mjs'?stub:new URL(path,workerUrl).href}'`);
 await import(asModule(source)+'#'+Math.random());
 return {send:data=>listener({data}),messages,waits};
}

test('challenge worker batches fast yield points and reports dynamic search work',async t=>{
 const {send,waits,messages}=await harness(t,advance=>input=>({async run(){
  for(let i=0;i<240;i++){
   advance();input.onProgress({phase:'event-exact',expanded:i,completed:3,frontier:20});await input.yieldControl();
  }
  return {status:'completed',results:[]};
 }}));
 await send({analysisDataUrl:'/chart.json'});
 assert.ok(waits.length>0,'the worker must still service pause messages');
 assert.ok(waits.length<=5,`expected timed slices, received ${waits.length} timer waits`);
 const progress=messages.find(m=>m.type==='progress');
 assert.equal(progress.phase,'event-exact');assert.equal(progress.frontier,20);assert.equal(progress.evaluated,3);
 assert.ok(Number.isFinite(progress.elapsedMs));assert.equal(progress.total,undefined);
 assert.equal(messages.at(-1).type,'result');
});

test('pause and resume retain one worker session across timed slices',async t=>{
 let runs=0,created=0,input;
 const h=await harness(t,advance=>options=>{
  created++;input=options;
  return {async run(){
   runs++;
   if(runs===1)await h.send({type:'pause'});
   for(let i=0;i<50;i++){advance();await options.yieldControl();}
   return {status:options.shouldPause()?'paused':'completed',results:[]};
  }};
 });
 await h.send({analysisDataUrl:'/chart.json'});assert.equal(h.messages.at(-1).result.status,'paused');
 await h.send({type:'resume'});assert.equal(created,1);assert.equal(runs,2);assert.equal(input.shouldPause(),false);
 assert.equal(h.messages.at(-1).result.status,'completed');
});

test('ordinary full scores publish before the first proof chunk, without repeating the same leader',async t=>{
 const {send,messages}=await harness(t,()=>({onProgress})=>({async run(){
  for(const [i,[id,value]] of [['a',101],['a',101],['b',102]].entries()){
   onProgress({phase:'practical-result',completed:i+1,bestCandidate:{id,value,orderCount:120,delta:3,comparison:{scoreDelta:3}}});
  }
  return {status:'completed',results:[{id:'b',value:102}]};
 }}));
 await send({analysisDataUrl:'/chart.json',scope:'reference',objective:'expected_song_score'});
 assert.deepEqual(messages.map(m=>m.type),['snapshot','snapshot','result']);
 assert.deepEqual(messages.map(m=>m.result.results[0].value),[101,102,102]);
 assert.deepEqual(messages.slice(0,2).map(m=>m.result.practical.finalists),[1,3]);
 for(const {result} of messages.slice(0,2)){
  assert.equal(result.status,'running');
  assert.equal(result.objective,'expected_song_score');
  assert.equal(result.results[0].delta,null);
  assert.equal(result.results[0].comparison,null);
  assert.equal(result.certifiedSearch,undefined);
 }
});

test('paired challenge searches share conditions, exclude bonus cards and resume only unfinished work',async t=>{
 const rules=JSON.parse(await readFile(new URL('../../packages/scoring/data/formal-scoring-rules.json',import.meta.url)));
 const draft={slots:[1,2,3,4,5].map(i=>({memberCardId:'member-card-'+i,supportCardId:'support-card-'+i}))};
 const inventory={memberCardIds:[],supportCardIds:[],growth:{}};
 for(const {memberCardId,supportCardId} of draft.slots){
  inventory.memberCardIds.push(memberCardId);inventory.supportCardIds.push(supportCardId);
  inventory.growth[memberCardId]={level:1,rank:1,awake:1,skillLevel:1,gekisouSkillLevel:1};
  inventory.growth[supportCardId]={level:1,rank:1};
 }
 const runs={current:0,maximum:0},sessions=[];
 const h=await harness(t,()=>input=>{
  sessions.push(input);
  const key=input.inventory.growth['member-card-1'].level===1?'current':'maximum';
  return {async run(){
   runs[key]++;
   const pause=key==='current'&&runs.current===1;
   if(pause)await h.send({type:'pause'});
   return {status:pause?'paused':'completed',results:[{value:key==='current'?100:200,draft}]};
  }};
 });
 await h.send({analysisDataUrl:'/chart.json',training:true,rules,draft,inventory,scope:'owned',
  constraints:{supportBandId:[2]},rewardCards:[{resourceType:2,resourceId:6}]});
 const paused=h.messages.at(-1).result;
 assert.equal(paused.status,'paused');
 assert.equal(paused.trainingCurrent.results[0].value,100);
 assert.equal(paused.results[0].value,200);
 assert.equal(paused.results[0].draft.modifiers.planningResult.changedCards.length,10);
 await h.send({type:'resume'});
 assert.equal(h.messages.at(-1).result.status,'completed');
 assert.deepEqual(runs,{current:2,maximum:1});
 assert.equal(sessions.length,2);
 for(const input of sessions){
  assert.deepEqual(input.constraints,{supportBandId:[2]});
  assert.deepEqual(input.rewardCards,[]);
  assert.deepEqual(input.inventory.memberCardIds,inventory.memberCardIds);
 }
});
