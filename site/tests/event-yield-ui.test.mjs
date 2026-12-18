import {eventScopeControls} from './helpers/calculation-scopes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {selectEventYieldRows,eventYieldGoals,orderEventYieldRows,eventYieldGaps} from '../src/lib/event-yield-goals.mjs';
import {emptyEventResultFilters,eventPlanDropProbability,eventResultFilterOptions,filterEventYieldRows} from '../src/lib/event-yield-result-filters.mjs';
import {eventYieldStageInput,eventYieldChallengeBandNote} from '../src/lib/event-yield-stage.mjs';
import {setupEventYieldOptimizer,eventYieldCompletionText,eventYieldStopText,eventYieldProgressText} from '../src/lib/event-yield-ui.mjs';
import {installProgressDom} from './helpers/progress-dom.mjs';
test('score and margin filters include every played stage and ignore unused costs',()=>{
 const rules={tables:{LiveMusic:[{_id:1,_liveScoreRankGroup:1}],LiveScoreRank:[{_group:1,_liveScoreRank:4,_requiredScore:100}]}};
 const stage=minimumScore=>({song:{title:'Song',trackId:'music-1'},minimumScore,reward:{scoreRank:4}});
 const row={...stage(200),continuation:{stages:[{plays:1,row:stage(107)},{plays:0,row:stage(80)}]}};
 const check=options=>filterEventYieldRows([row],{...emptyEventResultFilters(),...options},{rules}).length;
 assert.equal(check({minScore:107,minMargin:7,query:'SON'}),1);
 assert.equal(check({minScore:108}),0);
 assert.equal(check({minMargin:8}),0);
 assert.equal(check({query:'Other'}),0);
});
test('a detached challenge formation owns its cards and growth, sharing only account settings',()=>{
 const input={mode:'ordinary',includeChallenge:true,scope:'owned',challengeScope:'saved',challengeBasis:'maximumScore',
   draft:{slots:[{memberCardId:'member-card-1'}],modifiers:{characterRanks:{1:10},growth:{a:1}}},
   challengeDraft:{slots:[{memberCardId:'member-card-2'}],modifiers:{characterRanks:{1:5},growth:{b:2}}},
   rewardCards:[{id:'extra'}]};
 const before=structuredClone(input);
 const challenge=eventYieldStageInput(input,'challenge'),normal=eventYieldStageInput(input,'ordinary');
 assert.deepEqual(challenge.draft.slots,input.challengeDraft.slots);
 assert.deepEqual(challenge.draft.modifiers,{characterRanks:{1:10},growth:{b:2}});
 assert.equal(challenge.scope,'selected');
 assert.equal(challenge.basis,'maximumScore');
 assert.deepEqual(challenge.rewardCards,[]);
 assert.deepEqual(normal.draft,input.draft);
 challenge.draft.slots.reverse();challenge.draft.modifiers.growth.b=8;
 assert.deepEqual(input,before);
 assert.throws(()=>eventYieldStageInput({...input,challengeDraft:null},'challenge'),/挑战队伍/);
});
test('completed individual comparisons describe every song rather than provisional alternatives',()=>{
 const summary=eventYieldCompletionText({coverageComplete:true,allProven:true,failures:[],rows:Array(93).fill({}),
  fullyOptimizedCharts:97,available:97,done:97,prunedCharts:0,
  globalProofs:{badges:{bestProven:true},eventPoints:{bestProven:true}}});
 assert.equal(summary.individual,true);
 assert.match(summary.status,/逐曲证明 97 \/ 97/);
 assert.match(summary.status,/可选曲查看全部方案/);
 assert.doesNotMatch(summary.status,/备选供参考/);
});
test('global proof status distinguishes covered charts, alternatives and expected-score ties',()=>{
 const data={coverageComplete:true,complete:true,failures:[],rows:[],fullyOptimizedCharts:3,prunedCharts:88,
 globalProofs:{badges:{bestProven:true,scope:'all_selected_charts_given_challenge_rows'}}};
 const summary=eventYieldCompletionText(data);assert.equal(summary.proven,true);
 assert.match(summary.status,/已证明 3 张谱面的单曲第一名，按全局上界覆盖 88 张/);assert.match(summary.status,/第一名已证明/);
 assert.match(summary.status,/备选供参考/);assert.match(summary.status,/分数排序未证明全局最优/);assert.match(summary.status,/后续挑战以本次已计算方案/);
 const incomplete=eventYieldCompletionText({...data,coverageComplete:false});assert.equal(incomplete.proven,false);assert.match(incomplete.status,/尚未证明/);
 assert.match(incomplete.status,/可重新开始完整比较，已保存的估分缓存可复用/);assert.doesNotMatch(incomplete.status,/已算结果会复用/);
});
test('cancelling preserves displayed candidates while a full restart only reuses saved score caches',()=>{
 const stopped=eventYieldStopText(true);
 assert.match(stopped.detail,/保留当前显示的方案/);
 assert.match(stopped.status,/重新开始完整比较会从头搜索/);
 assert.match(stopped.status,/可复用已保存的估分缓存/);
 assert.match(stopped.status,/当前搜索进度不保留/);
 const empty=eventYieldStopText(false);
 assert.match(empty.status,/重新计算会从头搜索/);
 assert.match(empty.status,/已保存的估分缓存/);
 assert.doesNotMatch(empty.status,/保留当前显示的方案/);
});
test('worker stages show Chinese progress labels, including unknown-stage fallback',()=>{
 const stages={
  practical:'准备与比较配队','practical-result':'更新当前领先方案',pair_weights:'计算成员与留影的配对能力',leader_weights:'计算队长加成',
  search:'搜索更优配队','event-exact':'验证收益第一名','event-witness':'验证全局收益上界','event-reward-exact':'验证收益配队与加成',
  'event-root-proof':'验证各队长的收益上界','event-group-preparation':'准备跨谱面评分上界','event-group-proof':'验证跨谱面收益第一名','event-group-seeds':'跨谱面复算合法候选'
 };
 for(const [stage,label] of Object.entries(stages)){
  const text=eventYieldProgressText({stage,detail:stage+' 1 / 9'});
  assert.equal(text.stage,label);assert.equal(text.detail,label+' 1 / 9');
 }
 assert.deepEqual(eventYieldProgressText({stage:'验证成员与留影集合',detail:'验证成员与留影集合 2 / 9'}),
  {stage:'验证成员与留影集合',detail:'验证成员与留影集合 2 / 9'});
 assert.deepEqual(eventYieldProgressText({stage:'future_internal_stage',detail:'future_internal_stage 2 / 9'}),
  {stage:'正在比较活动收益',detail:'正在比较活动收益 2 / 9'});
 assert.equal(eventYieldProgressText({}).stage,'正在比较活动收益');
});
test('cycle stages choose independent collection and AP basis without inheriting a normal grade',()=>{
 const input={rewardGrowthOverride:true,mode:'ordinary',includeChallenge:true,scope:'selected',basis:'minimumScore',challengeScope:'owned',challengeBasis:'expectedScore',draft:{slots:[]}};
 assert.equal(eventYieldStageInput(input,'ordinary').scope,'selected');
 const challenge=eventYieldStageInput(input,'challenge');
 assert.equal(challenge.rewardGrowthOverride,true);assert.equal(challenge.scope,'owned');assert.equal(challenge.basis,'expectedScore');assert.equal(challenge.mode,'challenge');
 assert.equal(input.scope,'selected');
 assert.equal(eventYieldStageInput({...input,challengeScope:'same'},'challenge').scope,'selected');
 assert.equal(eventYieldStageInput({...input,mode:'challenge'},'challenge').scope,'selected');
});
test('challenge defaults to unrestricted bands while retaining other constraints and direct challenge filters',()=>{
 const constraints={bandId:[1],supportBandId:[2],requiredMemberIds:[1],excludedSupportIds:[6]},input={mode:'ordinary',includeChallenge:true,scope:'owned',constraints,draft:{slots:[]}};
 const original=structuredClone(input),challenge=eventYieldStageInput(input,'challenge');
 assert.deepEqual(challenge.constraints,{requiredMemberIds:[1],excludedSupportIds:[6]});
 assert.deepEqual(eventYieldStageInput({...input,challengeBandScope:'same'},'challenge').constraints,constraints);
 assert.deepEqual(eventYieldStageInput({...input,mode:'challenge'},'challenge').constraints,constraints);
 assert.deepEqual(input,original);
 assert.match(eventYieldChallengeBandNote(input),/不限乐队.*不受普通阶段/);
 assert.match(eventYieldChallengeBandNote({...input,challengeBandScope:'same'},'成员乐队：MyGO!!!!!'),/沿用普通阶段.*MyGO/);
 assert.equal(eventYieldChallengeBandNote({...input,includeChallenge:false}),'');
 assert.throws(()=>eventYieldStageInput({...input,challengeBandScope:'invalid'},'challenge'),/无效/);
});
test('joint event recommendation exposes both item and event-point objectives',()=>{
 const page=readFileSync(new URL('../src/pages/tools/event-efficiency/index.astro',import.meta.url),'utf8');
 const goals=page.match(/<select\b[^>]*data-yield-goal[^>]*>([\s\S]*?)<\/select>/)?.[1];
 assert.match(goals,/value="badges"/);
 assert.match(goals,/value="eventPoints"/);
 assert.match(goals,/^<option value="both"/);
});
test('farming uses ordinary score bases while challenge leaderboards retain AP timing',()=>{
 const page=readFileSync(new URL('../src/pages/tools/event-efficiency/index.astro',import.meta.url),'utf8');
 for(const control of ['yield-basis','yield-challenge-basis']){
  const choices=page.match(new RegExp(`<select\\b[^>]*data-${control}[^>]*>([\\s\\S]*?)<\\/select>`))?.[1];
  for(const basis of ['expectedScore','minimumScore','maximumScore'])assert.ok(choices?.includes(`value="${basis}"`));
  assert.doesNotMatch(choices,/ap_timing/);
 }
 assert.match(page.match(/<select\b[^>]*data-challenge-opt-objective[^>]*>([\s\S]*?)<\/select>/)?.[1],/value="ap_timing"/);
});
test('both objectives retain different teams for the same song instead of hiding its point leader',()=>{
 const base={song:{id:'song',seconds:100},reward:{scoreRank:5},expectedScore:1000};
 const items={...base,id:'items-team',total:{badges:11550,eventPoints:3100},recommendationGoals:['badges']};
 const points={...base,id:'r-team',total:{badges:5770,eventPoints:3470},recommendationGoals:['eventPoints']};
 const selected=selectEventYieldRows([items,points],'both');
 assert.deepEqual(selected.map(r=>r.id),['items-team','r-team']);
 assert.deepEqual(selected.map(r=>r.recommendationGoals),[['badges'],['eventPoints']]);
 assert.deepEqual(selectEventYieldRows(selected,'eventPoints').map(r=>r.id),['r-team']);
 assert.deepEqual(eventYieldGoals('both','challenge'),['badges','eventPoints']);
 assert.deepEqual(eventYieldGoals('grade','challenge'),['badges']);
});
test('identical reward plans share both labels without duplicate display or losing labels on repeated trimming',()=>{
 const row={id:'a',song:{id:'s',seconds:10},reward:{scoreRank:5},expectedScore:1000,total:{badges:200,eventPoints:150}};
 const result=selectEventYieldRows([{...row,recommendationGoals:['badges']},{...row,recommendationGoals:['eventPoints']}]);
 assert.equal(result.length,1);assert.deepEqual(result[0].recommendationGoals,['badges','eventPoints']);
 assert.deepEqual(selectEventYieldRows(result),result);
});

test('result ordering keeps both rewards ahead of duration, including the low-reward shortest song',()=>{
 const row=(id,seconds,badges,eventPoints)=>({id,song:{id,seconds},reward:{scoreRank:7},expectedScore:1000,total:{badges,eventPoints}});
 const rows=[row('recommended',150,1000,900),row('shortest',80,700,600),
  row('equal-shorter',120,1000,900),row('less-secondary',90,1000,800)];
 const before=structuredClone(rows);
 assert.deepEqual(orderEventYieldRows(rows,'badges').map(r=>r.id),['equal-shorter','recommended','less-secondary','shortest']);
 assert.deepEqual(orderEventYieldRows(rows,'eventPoints').map(r=>r.id),['equal-shorter','recommended','less-secondary','shortest']);
 assert.deepEqual(rows,before);
});

test('result ordering compares both currencies to one goal-specific leading plan',()=>{
 const make=(id,seconds,badges,eventPoints)=>({id,song:{id,seconds},reward:{scoreRank:5},expectedScore:1000,total:{badges,eventPoints}});
 const rows=[make('long',150,1000,800),make('short',80,800,1000),make('unknown',null,600,600),make('mid',100,900,900)];
 const before=structuredClone(rows),retained=selectEventYieldRows(rows,'both',rows.length*2);
 const sorted=orderEventYieldRows(retained,'badges');
 assert.deepEqual(sorted.map(r=>r.id),['long','mid','short','unknown']);
 assert.deepEqual(orderEventYieldRows(retained,'eventPoints').map(r=>r.id),['short','mid','long','unknown']);
 const {reference,gap}=eventYieldGaps(retained,'badges');
 assert.equal(reference.id,'long');
 assert.deepEqual(gap(rows[0]),{badges:0,eventPoints:0});
 assert.deepEqual(gap(rows[1]),{badges:200,eventPoints:-200});
 assert.deepEqual(gap(rows[3]),{badges:100,eventPoints:-100});
 const points=eventYieldGaps(retained,'eventPoints');
 assert.equal(points.reference.id,'short');
 assert.deepEqual(points.gap(rows[0]),{badges:-200,eventPoints:200});
 assert.deepEqual(rows,before);
});

test('result ordering preserves the candidate set and keeps the highest reward first',()=>{
 let retained=[];
 for(let i=0;i<45;i++){
  const row={id:`team-${i}`,song:{id:`song-${i}`,seconds:200-i},reward:{scoreRank:5},expectedScore:1000,total:{badges:1000-i,eventPoints:900-i}};
  retained.push(row);
  retained=selectEventYieldRows(retained,'both',30);
 }
 const candidates=selectEventYieldRows(retained,'both');
 assert.equal(candidates.length,5);
 const short=orderEventYieldRows(candidates);
 assert.equal(short[0].song.id,'song-0');
 assert.deepEqual(new Set(short.map(row=>row.id)),new Set(candidates.map(row=>row.id)));
 assert.ok(!short.some(row=>row.song.id==='song-44'));
 assert.deepEqual(eventYieldGaps(candidates).gap(short[0]),{badges:0,eventPoints:0});
 assert.equal(selectEventYieldRows(retained,'badges').length,10);
});

test('result filters intersect difficulties, levels and song bands, retaining collaboration songs and the input rows',()=>{
 const tracks=[{id:'a',bandIds:['1'],bandLabels:['First']},{id:'b',bandIds:['1','2'],bandLabels:['First','Second']},{id:'c',bandIds:['2'],bandLabels:['Second']}];
 const rows=[{song:{trackId:'a',difficulty:'hard',level:25}},{song:{trackId:'b',difficulty:'expert',level:26}},{song:{trackId:'c',difficulty:'normal',level:27}}],before=structuredClone(rows);
 assert.deepEqual(eventResultFilterOptions(rows,tracks),{difficulties:['normal','hard','expert'],levels:[25,26,27],bands:[{value:'1',label:'First'},{value:'2',label:'Second'}]});
 assert.deepEqual(filterEventYieldRows(rows,emptyEventResultFilters(),{tracks}),rows);
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),difficulties:['expert']},{tracks}),[rows[1]]);
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),levels:[25,26],bands:['2']},{tracks}),[rows[1]]);
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),bands:['1','2']},{tracks}),rows);
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),levels:[25],bands:['2']},{tracks}),[]);
 assert.deepEqual(rows,before);
});

test('AP risk filters include the used challenge stages and exclude unknown distributions',()=>{
 const row=drop=>({song:{},reward:{scoreRank:7},gradeProbabilities:[{rank:6,probability:drop},{rank:7,probability:1-drop}]});
 const safe=row(0),edge=row(.1),risky=row(.25),unknown={...row(0),gradeProbabilities:[]};
 const cycle={...safe,continuation:{stages:[{plays:2,row:edge},{plays:0,row:risky}]}};
 assert.equal(eventPlanDropProbability(cycle),.1);
 assert.equal(eventPlanDropProbability({...cycle,continuation:{stages:[{plays:1,row:unknown}]}}),null);
 const rows=[safe,edge,risky,unknown,cycle];
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),maxDropProbability:0}),[safe]);
 assert.deepEqual(filterEventYieldRows(rows,{...emptyEventResultFilters(),maxDropProbability:.1}),[safe,edge,cycle]);
 assert.deepEqual(filterEventYieldRows(rows,emptyEventResultFilters()),rows);
});

test('highest reward filtering uses the unfiltered goal leader and both currencies',()=>{
 const make=(id,level,badges,eventPoints)=>({id,song:{id,level,seconds:100},reward:{scoreRank:7},expectedScore:1000,total:{badges,eventPoints}});
 const rows=[make('items',27,1000,800),make('same',26,1000,800),make('less-secondary',25,1000,700),make('points',25,900,900)];
 const filters={...emptyEventResultFilters(),highestRewardOnly:true};
 assert.deepEqual(filterEventYieldRows(rows,filters,{goal:'badges'}),rows.slice(0,2));
 assert.deepEqual(filterEventYieldRows(rows,filters,{goal:'eventPoints'}),[rows[3]]);
 assert.deepEqual(filterEventYieldRows(rows,{...filters,levels:[25]},{goal:'badges'}),[]);
 assert.deepEqual(eventYieldGaps(rows,'badges').gap(rows[3]),{badges:100,eventPoints:-100});
});

test('ordinary song filters reach the worker, invalidate results and leave challenge and selected charts intact',t=>{
 const nodes=new Map();
 const node=key=>{
  if(!nodes.has(key))nodes.set(key,{value:'',hidden:false,disabled:false,checked:false,textContent:'',children:[],listeners:{},
   setAttribute(){},replaceChildren(...children){this.children=children;},addEventListener(type,fn){this.listeners[type]=fn;},querySelector:node,querySelectorAll(){return [];}});
  return nodes.get(key);
 };
 const q=key=>node(`[data-yield-${key}]`);
 const tool={q:node,querySelector:node,personalGrowthStore:{read:()=>null},pairs:[],draft:{slots:[],selectedSongId:'music-2',selectedDifficulty:'hard'},data:{
  eventRewardCards:{1:[{resourceType:2,resourceId:1}]},rules:{tables:{LiveMusic:[{_id:1,_musicType:1},{_id:2,_musicType:2}],ChallengeMusic:[{_eventId:1,_liveMusicId:2}]}},
  tracks:[{id:'music-1',bandIds:['band-1'],musicType:1},{id:'music-2',bandIds:['band-2'],musicType:2}],
  charts:[{id:'1-e',trackId:'music-1',difficulty:'expert',level:25,analysisDataUrl:'/1'},
   {id:'2-e',trackId:'music-2',difficulty:'expert',level:25,analysisDataUrl:'/2'},
   {id:'2-h',trackId:'music-2',difficulty:'hard',level:15,analysisDataUrl:'/2-h'}]}};
 for(const [key,value] of Object.entries({event:'1',mode:'ordinary',pool:'selected',boost:'1',cost:'200'}))node(key).value=value;
 for(const [key,value] of Object.entries({budget:'100',starting:'0',depth:'quick',goal:'both',basis:'expectedScore',stages:'cycle',songs:'all',band:'band-1',attribute:'1',difficulty:'expert',level:'40','challenge-scope':'selected','challenge-basis':'expectedScore','challenge-difficulty':'expert','challenge-level':'40'}))q(key).value=value;
 const workers=[];
 class WorkerStub {
  constructor(){workers.push(this);this.listeners={};}
  addEventListener(type,fn){this.listeners[type]=fn;}
  postMessage(data){this.data=data;}
  terminate(){this.stopped=true;}
 }
 const original=Object.getOwnPropertyDescriptor(globalThis,'Worker');
 Object.defineProperty(globalThis,'Worker',{value:WorkerStub,configurable:true,writable:true});
 t.after(()=>{if(original)Object.defineProperty(globalThis,'Worker',original);else delete globalThis.Worker;});
 // The workbench moves conditions/results into sibling columns under the tool.
 node('yield-optimizer').querySelector=()=>{throw new Error('Do not assume filters remain in the legacy panel');};
 installProgressDom(t,q('status'));
 let scopes,invalidPool=false;const optimizer=setupEventYieldOptimizer(tool,{createScopeControls:(...args)=>(scopes=eventScopeControls(...args)),validateCardPool:()=>{if(invalidPool)throw Error('筛选后需要至少五位不同角色及五张留影');}});
 optimizer.sync();optimizer.run();
 assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['1-e']);
 const progress=q('status').progressNode;workers[0].listeners.message({data:{type:'progress',stage:'普通',title:'歌曲',done:1,total:9,detail:'完整复算 2 / 12'}});assert.equal(progress.children[1].value,1/9);
 assert.deepEqual(workers.at(-1).data.challengeCandidates.map(c=>c.id),['2-e']);
 q('results').children=['old recommendation'];q('continue').hidden=false;
 q('band').value='band-2';node('yield-optimizer').listeners.change({stopPropagation(){}});
 assert.equal(progress.hidden,true);workers[0].listeners.message({data:{type:'progress',stage:'旧任务',done:8,total:9}});assert.equal(progress.hidden,true);
 assert.equal(workers[0].stopped,true);assert.deepEqual(q('results').children,[]);assert.equal(q('continue').hidden,true);
 optimizer.run();
 assert.equal(workers.length,1);assert.match(q('status').textContent,/乐队、歌曲属性或难度/);
 q('attribute').value='2';optimizer.sync();optimizer.run('full');
 assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-e']);assert.equal(workers.at(-1).data.input.searchDepth,'full');
 q('band').value='band-1';q('attribute').value='1';q('songs').value='selected';optimizer.sync();optimizer.run();
 assert.equal(q('song-filters').hidden,true);assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-h']);
 node('mode').value='challenge';q('songs').value='all';optimizer.sync();optimizer.run();
 assert.equal(q('song-filters').hidden,true);assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-e']);
 q('rewards').checked=true;optimizer.sync();assert.equal(workers.at(-1).stopped,true);optimizer.run();assert.equal(workers.at(-1).data.input.rewardGrowthOverride??false,false);
 q('reward-growth').value='maximum';optimizer.sync();assert.equal(workers.at(-1).stopped,true);optimizer.run();assert.equal(workers.at(-1).data.input.rewardGrowth,'maximum');assert.equal(workers.at(-1).data.input.rewardGrowthOverride??false,false);
 // Both phase filters select subsets before the worker can load any charts.
 const multi=(field,values,options=['expert','hard','normal','easy'])=>{
  field.multiple=true;field.options=options.map(value=>({value,selected:values.includes(value)}));
  Object.defineProperty(field,'selectedOptions',{configurable:true,get(){return this.options.filter(o=>o.selected);}});
 };
 multi(q('member-band'),['1'],['1','2']);multi(q('support-band'),['2'],['1','2']);
 const previousBandsWorker=workers.at(-1);q('support-band').listeners.change();
 assert.equal(previousBandsWorker.stopped,true);assert.deepEqual(q('results').children,[]);
 optimizer.run();assert.deepEqual(workers.at(-1).data.input.constraints,{bandId:[1],supportBandId:[2]});
 multi(q('member-band'),['1','2'],['1','2']);q('member-band').listeners.change();optimizer.run();
 assert.deepEqual(workers.at(-1).data.input.constraints,{bandId:[1,2],supportBandId:[2]});
 assert.equal(workers.at(-1).data.input.challengeBandScope,'all');
 q('challenge-band-scope').checked=true;q('challenge-band-scope').listeners.change();optimizer.run();assert.equal(workers.at(-1).data.input.challengeBandScope,'same');
 q('challenge-band-scope').checked=false;q('challenge-band-scope').listeners.change();assert.equal(workers.at(-1).stopped,true);
 multi(q('member-band'),[],['1','2']);multi(q('support-band'),[],['1','2']);
 tool.data.charts.push({id:'1-h',trackId:'music-1',difficulty:'hard',level:15,analysisDataUrl:'/1-h'},
  {id:'2-n',trackId:'music-2',difficulty:'normal',level:10,analysisDataUrl:'/2-n'},
  {id:'2-easy',trackId:'music-2',difficulty:'easy',level:8,analysisDataUrl:'/2-easy'});
 node('mode').value='ordinary';q('songs').value='all';q('band').value='';q('attribute').value='';
 multi(q('difficulty'),['expert','hard']);multi(q('challenge-difficulty'),['hard']);
 multi(q('band'),['band-1','band-2'],['band-1','band-2']);multi(q('attribute'),['1','2'],['1','2']);optimizer.sync();optimizer.run();
 assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['1-e','2-e','2-h','1-h']);
 assert.deepEqual(workers.at(-1).data.challengeCandidates.map(c=>c.id),['2-h']);
 assert.deepEqual(workers.at(-1).data.input.difficulty,['expert','hard']);
 assert.deepEqual(workers.at(-1).data.input.band,['band-1','band-2']);assert.deepEqual(workers.at(-1).data.input.attribute,['1','2']);
 q('results').children=['old subset result'];q('difficulty').options[0].selected=false;
 node('yield-optimizer').listeners.change({stopPropagation(){}});assert.deepEqual(q('results').children,[]);
 optimizer.run();assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-h','1-h']);
 assert.deepEqual(workers.at(-1).data.challengeCandidates.map(c=>c.id),['2-h']);
 multi(q('challenge-difficulty'),[]);optimizer.sync();const beforeEmpty=workers.length;optimizer.run();
 assert.equal(workers.length,beforeEmpty);assert.match(q('status').textContent,/后续挑战没有/);
 q('stages').value='direct';optimizer.sync();optimizer.run();assert.equal(workers.length,beforeEmpty+1);
 multi(q('difficulty'),[]);optimizer.sync();const beforePrimaryEmpty=workers.length;optimizer.run();assert.equal(workers.length,beforePrimaryEmpty);
 // An explicit chart keeps its chosen difficulty independently of auto filters.
 q('songs').value='selected';optimizer.sync();optimizer.run();assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-h']);
 const cancelled=workers.at(-1);q('cancel').listeners.click();
 assert.equal(cancelled.stopped,true);assert.equal(q('run').disabled,false);
 assert.match(q('status').textContent,/重新计算会从头搜索/);assert.equal(q('continue').textContent,'重新开始完整比较');
 const cancelledStatus=q('status').textContent;
 cancelled.listeners.message({data:{type:'progress',stage:'旧任务',done:9,total:9}});cancelled.listeners.error();
 assert.equal(q('status').textContent,cancelledStatus);
 const beforeRestart=workers.length;optimizer.run('full');assert.equal(workers.length,beforeRestart+1);
 assert.equal(workers.at(-1).data.input.searchDepth,'full');
 const restartStatus=q('status').textContent;
 cancelled.listeners.message({data:{type:'progress',stage:'旧任务',done:9,total:9}});assert.equal(q('status').textContent,restartStatus);
 workers.at(-1).listeners.message({data:{type:'progress',stage:'practical-result',title:'歌曲',done:1,total:9,detail:'practical-result 1 / 9'}});
 assert.match(q('status').textContent,/更新当前领先方案/);assert.doesNotMatch(q('status').textContent,/practical-result/);
 // The main playlist is filtered before planning; the official challenge pool is independent.
 q('songs').value='all';q('stages').value='cycle';multi(q('difficulty'),['hard']);multi(q('challenge-difficulty'),['hard']);
 scopes.main.setSelection({kind:'temporary',entries:[{trackId:'music-1',difficulties:['hard']}]});
 scopes.challenge.setSelection({kind:'temporary',entries:[{trackId:'music-2',difficulties:['hard']}]});
 optimizer.sync();optimizer.run();
 assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['1-h']);
 assert.deepEqual(workers.at(-1).data.challengeCandidates.map(c=>c.id),['2-h']);
 const snapshot=workers.at(-1).data.input.calculationScopes;
 assert.equal(snapshot.main.chartCount,1);assert.equal(snapshot.challenge.chartCount,1);
 const last=workers.at(-1),before=workers.length;
 scopes.challenge.setSelection({kind:'temporary',entries:[{trackId:'music-1',difficulties:['hard']}]});
 optimizer.sync();assert.ok(!last.stopped);optimizer.run();assert.equal(workers.length,before);assert.deepEqual(workers.at(-1).data.challengeCandidates.map(c=>c.id),['2-h']);
 q('stages').value='direct';q('songs').value='selected';scopes.main.setSelection({kind:'temporary',entries:[]});optimizer.sync();optimizer.run();assert.deepEqual(workers.at(-1).data.candidates.map(c=>c.id),['2-h']);assert.equal(workers.at(-1).data.input.calculationScopes.main.source.kind,'fixed');
 scopes.main.setSelection({kind:'all'});optimizer.sync();optimizer.run();assert.equal(workers.at(-1).data.input.calculationScopes.main.chartCount,1);
 invalidPool=true;optimizer.invalidate();const beforeInvalidPool=workers.length;optimizer.run();
 assert.equal(workers.length,beforeInvalidPool);assert.match(q('status').textContent,/当前阶段卡片范围.*至少五位不同角色及五张留影/);
 optimizer.destroy();
});
