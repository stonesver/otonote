import test from 'node:test';
import assert from 'node:assert/strict';
import {activeTrial,stageTrialTarget,trialTasks,trialCharts,planTrials,splitTrialGroup,summarizeTrials} from '../src/lib/trial-tasks.mjs';
import {pendingTrialSelection,trialSongProgress,completedLevels,availableTasks,recordTasks,validateLevels} from '../src/lib/trial-progress.mjs';

const types=[99,156,157,77,123,160,161,162];
const tables={
 Event:[{_id:8,_eventType:2}],
 TryMission:types.flatMap((kind,i)=>Array.from({length:15},(_,level)=>({
  _eventId:8,_id:i*15+level+1,_tryType:i+1,_level:level+1,_isEx:level>=10,_missionType:kind,
  _notesJudgement:4,_achievementCount:[100,1000,2,1,200,350,250,100][i]
 }))),
 TryMusic:[{_eventId:8,_liveMusicId:2}],
 LiveMusic:[1,2].map(id=>({_id:id,_gekisouMission1:3,_gekisouMission2:1,_gekisouMission3:2,
   _startAt:id===2?'2099/01/01 12:00:00':''}))
};
const tasks=trialTasks(tables,8);
const data={rules:{tables},tracks:[{id:'music-1',title:'a'},{id:'music-2',title:'b'}],
 charts:[1,2].map(i=>({id:'chart-'+i,trackId:'music-'+i,difficulty:'expert',level:26,analysisDataUrl:'chart'}))};
const levels=values=>completedLevels(tasks,{progresses:values.map((level,i)=>({tryType:i+1,level}))});
test('unknown levels, normal and EX gates, one step per played category',()=>{
 assert.equal(tasks.length,120);
 assert.equal(availableTasks(tasks,levels([1])).length,0);
 assert.deepEqual(availableTasks(tasks,levels([0,1,1,1,1,1,1,1])).map(t=>t.group),[1]);
 assert.deepEqual(availableTasks(tasks,levels([10,10,9,10,10,10,10,10])).map(t=>t.group),[3]);
 assert.throws(()=>validateLevels(tasks,levels([10,10,9,10,11,10,10,10])),/EX/);
 const l=levels([15,12,12,12,15,14,13,13]),open=availableTasks(tasks,l);
 assert.deepEqual(recordTasks(tasks,l,open.slice(0,2).map(t=>t.id)).map(t=>t.level),[15,13,13,12,15,14,13,13]);
 assert.throws(()=>recordTasks(tasks,l,[open[0].id,open[0].id]));
});
test('Lv.1 defaults to one mixed Gekisou run for all eight categories, respecting trial-only restrictions',()=>{
 const open=availableTasks(tasks,levels(Array(8).fill(0)));
 const plan=planTrials(data,open);
 assert.deepEqual(plan.blocked,[]);
 assert.deepEqual(plan.groups.map(g=>[g.mode,g.tasks.length]),[['gekisou',8]]);
 assert.deepEqual(plan.groups[0].charts[0].segments[open[5].id],[1]);
 const restricted=planTrials(data,[{...open[0],trialOnly:true},...open.slice(1)]);
 assert.deepEqual(restricted.groups.map(g=>[g.mode,g.tasks.length]),[['trial',1],['gekisou',7]]);
 assert.deepEqual(planTrials(data,open,{mode:'ordinary'}).blocked,open.slice(4));
 const sample={score:210,freeScore:1,performance:{life:1000,judgementCounts:{4:2},fullCombo:true},
  sections:[{missionType:3,just:350},{missionType:1,maxCombo:250},{missionType:2,luckPoints:100}]};
 const result=summarizeTrials(open,[sample,{...sample,score:150},{...sample,score:99}]);
 assert.equal(result.joint,1);
 assert.deepEqual(result.rounds.map(r=>r.missed),[[],[open[4].id],[open[0].id,open[4].id]]);
});

test('availability distinguishes a featured trial song from the ordinary catalogue',()=>{
 assert.deepEqual(trialCharts(data,tasks[0],'all','ordinary').map(c=>c.title),['a']);
 assert.deepEqual(trialCharts(data,tasks[0],'all','trial').map(c=>c.title),['b']);
 assert.equal(trialCharts(data,tasks[75],'all','ordinary').length,0);
});
test('stable and combined plans preserve each selected current task exactly once',()=>{
 const open=availableTasks(tasks,levels([15,12,12,12,15,14,13,13]));
 const normal=planTrials(data,open);
 assert.equal(normal.groups.length,1);
 assert.deepEqual(normal.groups[0].tasks,open);
 const combined=planTrials(data,open,{strategy:'together'});
 assert.equal(combined.groups.length,1);
 assert.equal(combined.groups[0].mode,'gekisou');
 assert.equal(combined.groups[0].charts.length,1);
 assert.equal(planTrials(data,open,{allowed:['easy']}).blocked.length,6);
});
test('joint completion uses the same clear, after-skill peak and judgement cutoff',()=>{
 const active=tasks.filter(t=>t.level===1&&[2,3,4,6,7,8].includes(t.group));
 const sample=(life,fullCombo,just,bad)=>({performance:{life,fullCombo,judgementCounts:{1:bad,2:0,3:0,4:2,5:50}},
   sections:[{missionType:3,just,rawJust:1},{missionType:3,just:160},{missionType:1,maxCombo:250,combo:1},{missionType:2,luckPoints:110}]});
 const result=summarizeTrials(active,[sample(1000,true,350,0),sample(1000,false,350,0),sample(1000,true,200,1),sample(0,true,350,0)]);
 assert.equal(result.joint,1);
 assert.deepEqual(result.rounds[0].sections,{[active[3].id]:350,[active[4].id]:250,[active[5].id]:110});
 assert.deepEqual(result.rounds[0].missed,[]);
 assert.deepEqual(result.rounds[1].missed,[active[2].id]);
 assert.equal(result.rounds[3].cleared,false);
 assert.deepEqual(result.metrics.map(r=>r.met),[3,2,2,2,3,3]);
 assert.throws(()=>summarizeTrials([tasks[60]],[sample(1000,true,350,0)]),/核实/);
});

test('stage targets require an active trial and a compatible current schedule',()=>{
 const event={...tables.Event[0],_startAt:'2026/12/09 12:00:00',_endAt:'2026/12/18 14:59:59'};
 const schedule={...tables,Event:[event,{...event,_id:9,_startAt:'2027/01/01 12:00:00'}]};
 assert.equal(activeTrial(schedule,Date.parse('2026-12-09T03:00:00Z')),8);
 assert.equal(activeTrial(schedule,Date.parse('2026-12-18T06:00:00Z')),undefined);
 const stage={status:'current',stage:{missions:[3,3,3]}};
 const just=tasks[75];
 const combo={status:'current',stage:{missions:[1,1,1]}};
 assert.equal(stageTrialTarget(tasks[90],combo),true);
 assert.equal(stageTrialTarget(tasks[60],combo),true);
 assert.equal(stageTrialTarget(just,combo),false);
 assert.equal(stageTrialTarget(tasks[60],{...combo,status:'past'}),false);
 assert.equal(stageTrialTarget(just,stage),true);
 assert.equal(stageTrialTarget({...just,band:2},stage),false);
 assert.equal(stageTrialTarget(just,{...stage,status:'past'}),false);
 assert.equal(stageTrialTarget(just,{...stage,stage:{missions:[3,1,2]}}),false);
});
test('estimated score shares a compatible multiplayer run with a section goal',()=>{
 const plan=planTrials(data,[tasks[60],tasks[75]],{strategy:'together'});
 assert.deepEqual(plan.groups.map(g=>g.tasks.map(t=>t.kind)),[[123,160]]);
 assert.deepEqual(plan.groups.map(g=>g.mode),['gekisou']);
 const future=planTrials(data,[tasks[0]],{trackId:'music-2'});
 assert.deepEqual(future.blocked,[tasks[0]]);
});

test('rank affects individual multiplayer estimates and never changes the free-live reference',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture();
 const request={tasks:[tasks[60]],mode:'gekisou',draft,scope:'fixed',profile:'ideal'};
 const first=await evaluateTrialChart(rules,{...request,sectionRank:1},chart,chart);
 const last=await evaluateTrialChart(rules,{...request,sectionRank:5},chart,chart);
 const a=first.results[0],b=last.results[0];
 assert.equal(a.reference.cleared,5);
 assert.equal(a.reference.free,b.reference.free);
 assert.ok(a.reference.free>0&&a.reference.contribution>b.reference.contribution);
 const threshold=Math.floor((a.reference.contribution+b.reference.contribution)/2);
 const mixed={...request,tasks:[{...tasks[60],target:threshold},{...tasks[105],target:0}]};
 const high=(await evaluateTrialChart(rules,{...mixed,sectionRank:1},chart,chart)).results[0];
 const low=(await evaluateTrialChart(rules,{...mixed,sectionRank:5},chart,chart)).results[0];
 assert.ok(high.joint>low.joint);
 assert.equal(high.joint,high.rounds.filter(r=>r.cleared&&r.score>=threshold).length);
 assert.equal(high.metrics[1].met,5);
});
test('saving a new inventory can retain same-account trial data without changing its timestamp',async()=>{
 const {keepLocalTrialByDefault,retainTrialRecords,trialSummary}=await import('../src/lib/trial-progress.mjs');
 const local={trialReadAt:'2026-12-11',trialEvents:[{eventId:8,manual:true,progresses:[{tryType:6,level:12}],musicScores:[]}]};
 const incoming={inventory:{new:true},trialReadAt:'2026-12-12',trialEvents:[]};
 assert.match(trialSummary(incoming,local,false),/默认保留.*清空/);
 for(const backup of [{},incoming,{trialEvents:[{eventId:8,progresses:[],musicScores:[]}]}]){
   assert.equal(keepLocalTrialByDefault(backup,local),true);
 }
 assert.equal(keepLocalTrialByDefault(incoming,null),false);
 assert.equal(keepLocalTrialByDefault(local,local),false);
 assert.equal(keepLocalTrialByDefault({trialEvents:[{progresses:[{tryType:1,level:0}],musicScores:[]}]},local),false);
 assert.deepEqual(retainTrialRecords(incoming,local),{...local,inventory:incoming.inventory});
 assert.deepEqual(incoming.trialEvents,[]);
 assert.throws(()=>retainTrialRecords(incoming,null),/重新导入/);
});

test('split on observed joint clears without pooling distinct rounds, teams or failed runs',()=>{
 const active=tasks.filter(t=>t.level===1&&[2,3,6,7,8].includes(t.group));
 const [a,b,c,d,e]=active.map(t=>t.id);
 const round=(...passed)=>({cleared:true,missed:[a,b,c,d,e].filter(id=>!passed.includes(id))});
 const first={rounds:[round(a,b),round(a,b),round(c,d),{cleared:false,missed:[]}]};
 const second={rounds:[round(a,c),round(c,d),round(c,d),round(c,d)]};
 const parts=splitTrialGroup(active,[{results:[first,second]}]);
 assert.deepEqual(parts.map(p=>[p.tasks.map(t=>t.id),p.count]),[[[c,d],3],[[a,b],2],[[e],0]]);
 const plan=planTrials(data,active,{strategy:'together',partitions:parts.map(p=>p.tasks.map(t=>t.id))});
 assert.deepEqual(plan.groups.map(g=>g.tasks.map(t=>t.id)),[[a,b],[c,d],[e]]);
 assert.equal(plan.groups[0].mode,'ordinary');
 assert.deepEqual(splitTrialGroup(active,[{results:[{rounds:[round(a,b,c,d,e)]}]}]),[]);
});

test('sync removes only finished targets and never picks the following level in their place',()=>{
 const before=availableTasks(tasks,levels([15,12,12,12,15,14,13,13]));
 const after=availableTasks(tasks,levels([15,13,12,12,15,14,13,13]));
 const opts={how:'multiple',ids:before.map(t=>t.id)};
 assert.deepEqual(pendingTrialSelection(opts,after).ids,opts.ids.slice(1));
 assert.equal(pendingTrialSelection({how:'single',ids:[opts.ids[0]]},after).how,'smart');
 assert.equal(pendingTrialSelection({how:'multiple',ids:[]},after).how,'multiple');
});

test('a complete same-event song record is required before computing the next score gap',()=>{
 const rules={TryMusic:[1,2,3,4].map(_id=>({_id,_eventId:_id===4?9:8,_liveMusicId:100+_id})),
   TryMusicTotalScoreReward:[{_eventId:9,_totalScore:125},{_eventId:8,_totalScore:200},{_eventId:8,_totalScore:100}]};
 const musicScores=[{tryMusicId:1,highScore:100},{tryMusicId:2,highScore:0},{tryMusicId:4,highScore:300}];
 const incomplete=trialSongProgress(rules,8,{musicScores});
 assert.equal(incomplete.complete,false);
 assert.equal(incomplete.next,undefined);
 assert.equal(incomplete.songs[2].score,null);
 musicScores.push({tryMusicId:3,highScore:0});
 const complete=trialSongProgress(rules,8,{musicScores});
 assert.equal(complete.complete,true);
 assert.equal(complete.total,100);
 assert.equal(complete.next,200);
});

test('converters have to move a targeted judgement past the actual cutoff',async()=>{
 const {helpsTrialJudgement}=await import('../src/lib/trial-search.mjs');
 const rescue={type:12006,active:true,value:3,targets:[1,2]};
 const great={type:12006,active:true,value:5,targets:[4]};
 assert.equal(helpsTrialJudgement({kind:77},rescue),true);
 assert.equal(helpsTrialJudgement({kind:158},great),false);
 assert.equal(helpsTrialJudgement({kind:157,judgement:4},rescue),false);
 assert.equal(helpsTrialJudgement({kind:157,judgement:3},great),false);
 assert.equal(helpsTrialJudgement({kind:157,judgement:4},great),true);
 assert.equal(helpsTrialJudgement({kind:157,judgement:4},{...great,active:false}),false);
});
test('a converter can cover more failed samples by following the actual slot activation window',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[1,2,3],copies:0});
 rules.tables.SupportCard[0]._supportSkillId01=31;
 for(const mode of ['ordinary','gekisou']){
  const request={mode,scope:'reference',profile:'steady',draft,tasks:[{...tasks[30],target:1}]};
  const {results}=await evaluateTrialChart(rules,request,chart,chart);
  const best=results[0];
  assert.equal(best.joint,5);
  assert.ok(results.some(r=>r.joint<5));
  const fixed=await evaluateTrialChart(rules,{...request,scope:'fixed',draft:best.team},chart,chart);
  assert.deepEqual(fixed.results.map(r=>r.rounds),[best.rounds]);
 }
});

test('converter search keeps the closest post-skill round even when another has fewer raw misses',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({copies:0});
 rules.tables.SupportCard[0]._supportSkillId01=31;
 const request={mode:'ordinary',scope:'reference',draft,tasks:[{...tasks[30],target:0}],
   custom:{timingSpreadMs:75,seed:8}};
 const {results}=await evaluateTrialChart(rules,request,chart,chart);
 assert.ok(results[0].joint>0);
 const fixed=await evaluateTrialChart(rules,{...request,scope:'fixed',draft:results[0].team},chart,chart);
 assert.deepEqual(fixed.results[0].rounds,results[0].rounds);
});

test('trial replay preserves full mixed-section results and the independent free-live average',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {createPerformanceScenario}=await import('../../packages/scoring/scoring-rules/performance-scenarios.mjs');
 const {createGekisouSongCalculator,gekisouOrderSeed}=await import('../src/lib/scoring-rules/gekisou-song-score.mjs');
 const {createPerformanceSongCalculator}=await import('../src/lib/scoring-rules/formal-performance-replay.mjs');
 const {rules,chart,draft}=fixture({missions:[3,1,2]});
 rules.tables.SupportCard[0]._supportSkillId01=31;
 const goals=tasks.filter(t=>t.level===1);
 const request={mode:'gekisou',scope:'fixed',draft,tasks:goals,profile:'steady'};
 const [result]=(await evaluateTrialChart(rules,request,chart,chart)).results;
 const samples=Array.from({length:5},(_,i)=>{
  const performance=createPerformanceScenario(rules,chart,{profile:'steady'},i);
  performance.skillOrder=performance.skillOrder.map(j=>(j+i)%5);
  const calc=createGekisouSongCalculator(rules,chart,{performance,scenario:{ranks:[3,3,3]}});
  const sample=calc.replaySample(draft,{seed:gekisouOrderSeed(i)});
  assert.ok(sample.sections.every(s=>Number.isFinite(s.ordinaryReferenceScore)));
  return {...sample,free:createPerformanceSongCalculator(rules,chart,{performance}).calculate(draft).expectedScore};
 });
 const cleared=samples.filter(s=>s.performance.life>0);
 const average=key=>Math.round(cleared.reduce((sum,s)=>sum+s[key],0)/cleared.length);
 assert.deepEqual(result.rounds,summarizeTrials(goals,samples).rounds);
 assert.deepEqual(result.reference,{cleared:cleared.length,free:average('free'),contribution:average('score'),rank:3});
});

test('COMBO converters compete with score supports when the judgement cap is the only gap',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[1,2,3],copies:0});
 const supports=rules.tables.SupportCard;
 for(const s of supports)s._gekisouSupportSkillId01=16;
 supports.push({...supports[0],_id:91,_gekisouSupportSkillId01:56});
 const request={tasks:[{...tasks[30],target:6},{...tasks[90],target:1}],
   mode:'gekisou',scope:'reference',draft,custom:{timingSpreadMs:0,timingBiasMs:65}};
 const {results}=await evaluateTrialChart(rules,request,chart,chart);
 assert.equal(results[0].joint,5);
 assert.ok(results[0].team.slots.some(s=>s.supportCardId==='support-card-91'));
 assert.ok(results.some(r=>r.rounds.every(s=>s.missed.length===1&&s.missed[0]===tasks[30].id)));
});

test('with zero joint clears a smaller same-round deficit beats a higher score',async()=>{
 const {compareTrial}=await import('../src/lib/trial-search.mjs');
 const report=(score,rounds)=>({...summarizeTrials([{...tasks[30],target:60},{...tasks[75],target:65}],
   rounds.map(([great,just])=>({performance:{life:1000,judgementCounts:{4:great}},sections:[{missionType:3,just}]}))),
   reference:{contribution:score,cleared:2}});
 const near=report(100,[[64,65],[90,65]]);
 const split=report(200,[[60,40],[70,65]]);
 assert.equal(near.passed,split.passed);
 assert.ok(compareTrial(near,split)<0);
 assert.ok(compareTrial(report(50,[[60,65],[100,10]]),near)<0);
});

test('overflow on a completed goal cannot hide a larger shortfall on another goal',async()=>{
 const {compareTrial}=await import('../src/lib/trial-search.mjs');
 const active=[tasks[15],tasks[75]];
 const report=(life,just)=>summarizeTrials(active,[{performance:{life},sections:[{missionType:3,just}]}]);
 assert.ok(compareTrial(report(1000,349),report(3000,200))<0);
});

test('manual timing inputs change judgement outcomes for the same fixed team and chart',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture();
 const task={...tasks[30],target:0,judgement:4};
 const request={tasks:[task],mode:'ordinary',draft,scope:'fixed'};
 const exact=await evaluateTrialChart(rules,{...request,custom:{timingSpreadMs:0,missRate:0}},chart,chart);
 const loose=await evaluateTrialChart(rules,{...request,custom:{timingSpreadMs:150,missRate:0.1}},chart,chart);
 assert.equal(exact.results[0].joint,5);
 assert.ok(loose.results[0].joint<5);
});

test('unsupported ordinary skills exclude just their pairs, with an explicit fixed-team failure',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture();
 const t=rules.tables;
 const support={...t.SupportCard[0],_id:90,_supportSkillId01:90077};
 t.SupportCard.push(support);
 for(let level=1;level<=5;level++)t.SupportSkillEffect.push({
   ...t.SupportSkillEffect[0],_id:90000+level,_supportSkillID:90077,_level:level,
   _skillEffectType:3003,_skillTriggerType:1,_skillTriggerConditionGroup:424,_skillConditionGroup:0,
   _effectExecuteLimitCount:1,_skillReleaseConditionGroup:0,_skillCumulativeConditionID:0,_maxEffectValue:0
 });
 const request={mode:'ordinary',tasks:[tasks[15]],profile:'ideal',draft};
 const report=await evaluateTrialChart(rules,{...request,scope:'reference'},chart,chart);
 assert.deepEqual(report.excluded,[{supportId:'support-card-90',pairs:5}]);
 for(const result of report.results)assert.ok(result.team.slots.every(s=>s.supportCardId!=='support-card-90'));
 draft.slots[0].supportCardId='support-card-90';
 await assert.rejects(evaluateTrialChart(rules,{...request,scope:'fixed'},chart,chart),/固定队伍含暂未支持/);
 assert.equal(draft.slots[0].supportCardId,'support-card-90');
 t.SupportCard.at(-1)._supportSkillId01=912345;
 await assert.rejects(evaluateTrialChart(rules,{...request,scope:'reference'},chart,chart),/Missing skill/);
});
test('the published catalog start date applies when an older rule projection omits it',()=>{
 const copied=structuredClone(data);
 copied.tracks[1].startAt='2099/01/01 12:00:00';
 delete copied.rules.tables.LiveMusic[1]._startAt;
 assert.deepEqual(trialCharts(copied,tasks[0],'all','ordinary').map(c=>c.title),['a']);
 assert.deepEqual(trialCharts(copied,tasks[0],'all','trial').map(c=>c.title),['b']);
});

test('JUST search keeps a long count bonus candidate even when it loses the power tie',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[3,3,3],copies:0});
 const members=rules.tables.MemberCard;
 for(const member of members)member._gekisouSkillID=1;
 // Same character and power as the first card, but a full-section counter.
 members.push({...members[0],_id:91,_gekisouSkillID:17});
 const inventory={memberCardIds:members.map(m=>'member-card-'+m._id),
   supportCardIds:rules.tables.SupportCard.map(s=>'support-card-'+s._id),growth:{}};
 for(const id of [...inventory.memberCardIds,...inventory.supportCardIds])inventory.growth[id]={level:1,rank:1,awake:1};
 const request={tasks:[tasks[75]],mode:'gekisou',draft,scope:'owned',inventory,profile:'ideal'};
 const report=await evaluateTrialChart(rules,request,{...chart,justDurationMs:5000},chart);
 assert.ok(report.results[0].team.slots.some(s=>s.memberCardId==='member-card-91'));
 assert.ok(report.results[0].metrics[0].best>report.results.at(-1).metrics[0].best);
});

test('joint LIFE and judgement search replaces excess healing without overriding all-heal or fixed teams',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[3,1,2],copies:0});
 const supports=rules.tables.SupportCard;
 for(const s of supports)s._supportSkillId01=51;
 supports.push({...supports[0],_id:91,_supportSkillId01:31});
 const request={tasks:[{...tasks[15],target:1},{...tasks[30],target:8}],mode:'gekisou',scope:'reference',
   draft,custom:{timingSpreadMs:0,timingBiasMs:65}};
 const auto=await evaluateTrialChart(rules,request,chart,chart);
 const converts=r=>r.team.slots.some(s=>s.supportCardId==='support-card-91');
 assert.equal(auto.results[0].joint,5);
 assert.ok(converts(auto.results[0]));
 assert.ok(auto.results.some(r=>!converts(r)&&r.joint===0));
 const heal=await evaluateTrialChart(rules,{...request,allHeal:true},chart,chart);
 assert.ok(heal.results.every(r=>!converts(r)&&r.joint===0));
 const fixed=await evaluateTrialChart(rules,{...request,scope:'fixed'},chart,chart);
 assert.deepEqual(fixed.results.map(r=>r.team.slots),[draft.slots]);
});

test('mixed sections can clear together with a member swap when both specialist teams miss',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[3,1,2],copies:0});
 const members=rules.tables.MemberCard;
 // Each character can bring a COMBO or a JUST skill, with identical power.
 for(const m of members.slice()){
  m._gekisouSkillID=6;
  members.push({...m,_id:m._id+90,_gekisouSkillID:17});
 }
 const request={tasks:[{...tasks[75],target:30},{...tasks[90],target:3}],mode:'gekisou',
   scope:'reference',draft,profile:'ideal'};
 const {results}=await evaluateTrialChart(rules,request,{...chart,justDurationMs:5000},chart);
 assert.equal(results[0].joint,5);
 assert.ok(results[0].rounds.every(r=>r.sections[76]>=30&&r.sections[91]>=3));
 for(const id of [76,91])assert.ok(results.some(r=>r.rounds.every(s=>s.missed.includes(id))));
});

test('LUCK search combines gauge and RUSH bonuses while preserving a mixed COMBO target',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 for(const mixed of [true,false]){
  const {rules,chart,draft}=fixture({missions:[2,1,3],copies:0});
  const members=rules.tables.MemberCard;
  for(const m of members)m._gekisouSkillID=mixed?4:7;
  // Two same-character alternatives. Neither change alone clears the mixed goal.
  const [a,b]=members.slice(mixed?1:0);
  members.push({...a,_id:91,_gekisouSkillID:9},{...b,_id:92,_gekisouSkillID:14});
  for(let i=0;i<60;i++)chart.notes.push({...chart.notes[0],id:'luck-'+i,tick:1200+i*40});
  chart.notes.sort((x,y)=>x.tick-y.tick);
  const goals=[{...tasks[105],target:mixed?300:450}];
  if(mixed)goals.push({...tasks[90],target:2});
  const request={tasks:goals,mode:'gekisou',scope:'reference',draft,profile:'ideal'};
  const {results}=await evaluateTrialChart(rules,request,chart,chart);
  const has=(r,id)=>r.team.slots.some(s=>s.memberCardId==='member-card-'+id);
  assert.equal(results[0].joint,5);
  assert.ok(has(results[0],91)&&has(results[0],92));
  if(mixed)for(const [id,other] of [[91,92],[92,91]]){
   const alone=results.filter(r=>has(r,id)&&!has(r,other));
   assert.ok(alone.length&&alone.every(r=>r.joint===0));
  }
 }
});

async function guardFixture(){
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const context=fixture({copies:0}),t=context.rules.tables;
 t.SkillConditionSet.push({_id:90001,_group:90001,_conditionIds:[15]});
 t.SupportCard[0]._supportSkillId01=90002;
 for(const [group,seconds] of [[186,5],[187,2.5]])for(let level=1;level<=5;level++)t.SupportSkillEffect.push({
   ...t.SupportSkillEffect[0],_id:group*1000+level,_supportSkillID:90002,_level:level,
   _skillEffectType:3003,_skillTriggerType:1,_skillTriggerConditionGroup:90001,_skillConditionGroup:group,
   _activationTimeSecond:seconds,_effectValue:0,_skillTargetIDs:[],_effectLimitCount:0,
   _effectExecuteLimitCount:1,_skillReleaseConditionGroup:0,_skillCumulativeConditionID:0,_maxEffectValue:0
 });
 return context;
}

test('LIFE guard starts after BAD or MISS, follows the paired band and expires once in both modes',async()=>{
 const {createPerformanceTemplate,createPerformanceSongCalculator}=await import('../src/lib/scoring-rules/formal-performance-replay.mjs');
 const {createGekisouSongCalculator}=await import('../src/lib/scoring-rules/gekisou-song-score.mjs');
 const {rules,chart,draft}=await guardFixture();
 for(const trigger of [1,2]){
  const performance=createPerformanceTemplate(rules,chart);
  // At 900, 999, 3899, 6899 and 8099 ms. Only the long branch covers 3899.
  for(const i of [0,1,3,6,7])performance.judgements[i].judgement=i?1:trigger;
  const owner=rules.tables.Character.find(c=>c._id===rules.tables.MemberCard[0]._characterID);
  for(const band of [1,2]){
   owner._bandID=band;
   const ordinary=createPerformanceSongCalculator(rules,chart,{performance}).calculate(draft);
   const gekisou=createGekisouSongCalculator(rules,chart,{performance}).replaySample(draft,{seed:1});
   for(const {performance:p} of [ordinary,gekisou]){
    assert.equal(p.life,1000-(trigger===1?100:50)-(band===1?200:300));
    assert.equal(p.recoveryAmount,0);
    assert.equal(p.fullCombo,false);
    assert.equal(p.judgementCounts[1]+p.judgementCounts[2],5);
   }
  }
 }
});

test('LIFE smart search compares guarded and recovery teams, all-heal requires five real healers',async()=>{
 const {evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=await guardFixture();
 const t=rules.tables;
 for(const row of t.SupportCard.slice(1))row._supportSkillId01=51;
 const request={scope:'reference',tasks:[tasks[15]],mode:'ordinary',draft};
 const fixed=await evaluateTrialChart(rules,{...request,scope:'fixed'},chart,chart);
 assert.deepEqual(fixed.results[0].team.slots,draft.slots);
 await assert.rejects(evaluateTrialChart(rules,{...request,allHeal:true},chart,chart),/五张生效/);
 t.SupportCard.push({...t.SupportCard[1],_id:901});
 const hasGuard=r=>r.team.slots.some(s=>s.supportCardId==='support-card-1');
 const report=await evaluateTrialChart(rules,request,chart,chart);
 assert.deepEqual(report.excluded,[]);
 assert.ok(report.results.some(hasGuard));
 assert.ok(report.results.some(r=>!hasGuard(r)));
 const healed=await evaluateTrialChart(rules,{...request,allHeal:true},chart,chart);
 for(const team of healed.results){
  assert.ok(!hasGuard(team));
  assert.ok(team.rounds.every(r=>r.life>=r.lowestLife));
 }
});

test('a converted MISS leaves the guard for the next damaging judgement',async()=>{
 const {createPerformanceTemplate,createPerformanceSongCalculator}=await import('../src/lib/scoring-rules/formal-performance-replay.mjs');
 const {partitionActivationEffects}=await import('../src/lib/skill-activation-model.mjs');
 const {rules,chart,draft}=await guardFixture();
 const t=rules.tables;
 t.SupportCard[1]._supportSkillId01=90003;
 t.SupportSkillEffect.push({...t.SupportSkillEffect[0],_id:90003,_supportSkillID:90003,_level:1,
   _skillEffectType:12006,_effectValue:3,_effectLimitCount:1,_activationTimeSecond:99999,
   _skillConditionGroup:186,_skillTriggerConditionGroup:186,_effectExecuteLimitCount:1,_skillTargetIDs:[44,45]});
 const performance=createPerformanceTemplate(rules,chart);
 performance.judgements[0].judgement=1;
 const play=()=>createPerformanceSongCalculator(rules,chart,{performance}).calculate(draft,{includeTrace:true});
 const visible=r=>partitionActivationEffects(r.skills[0],r.skillPlayback.variants[0].skillTrace).active.filter(e=>e.effect.guardAtMost);
 const rescued=play();
 assert.equal(rescued.performance.convertedCount,1);
 assert.equal(rescued.performance.life,1000);
 assert.equal(visible(rescued).length,0);
 performance.judgements[6].judgement=2;
 performance.judgements[7].judgement=1;
 const protectedRun=play();
 assert.equal(protectedRun.performance.life,950);
 assert.deepEqual(visible(protectedRun).map(e=>e.traced.timeMs),[performance.judgements[6].timeMs]);
});

test('personal score breaks ties without using free-play score or offsetting failed joint runs',async()=>{
 const {compareTrial}=await import('../src/lib/trial-search.mjs');
 const report=(joint,contribution,free)=>({joint,passed:2,reference:{cleared:5,contribution,free},shortfall:0,margin:0});
 assert.ok(compareTrial(report(1,150,0),report(1,149,9000))<0);
 assert.equal(compareTrial(report(1,150,0),report(1,150,9000)),0);
 assert.ok(compareTrial(report(2,100,0),report(1,150,9000))<0);
});

test('trial lineup cache respects song type overrides and matches independent searches',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {createTrialEvaluator,evaluateTrialChart}=await import('../src/lib/trial-search.mjs');
 const {rules,chart,draft}=fixture({missions:[1,2,3],copies:0});
 const t=rules.tables,second={...chart,id:'music-chart-10000203',trackId:'music-100002'};
 t.Event.push({_id:8,_eventType:2});
 t.TryMusic=[{_eventId:8,_liveMusicId:100001,_liveMusicType:1},{_eventId:8,_liveMusicId:100002,_liveMusicType:2}];
 t.LiveMusic[1]={...t.LiveMusic[0],_id:100002};
 t.MemberCard[0]._cardType=1;
 t.MemberCard.push({...t.MemberCard[0],_id:91,_cardType:2});
 const request={tasks:[{...tasks[0],target:900000}],mode:'trial',scope:'reference',draft,profile:'ideal'};
 const evaluate=createTrialEvaluator(rules,request);
 await evaluate(chart,chart);
 const actual=await evaluate(second,second);
 assert.equal(actual.results[0].joint,5);
 assert.deepEqual(actual,await evaluateTrialChart(rules,request,second,second));
});

test('one trial batch shares only successful overlapping charts and evaluates each group separately',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {rules,chart,draft}=fixture({missions:[3,1,2],copies:0});
 const previous={self:globalThis.self,fetch:globalThis.fetch};
 const messages=[],calls=[];
 const url='/content/releases/'+'a'.repeat(24)+'/zh-CN/music-charts/'+chart.id+'.json';
 const group={mode:'ordinary',tasks:[tasks[0]],charts:[{...chart,analysisDataUrl:url,segments:{}}]};
 const settings={scope:'reference',draft,profile:'ideal'};
 try{
  globalThis.self={postMessage:message=>messages.push(message)};
  globalThis.fetch=async key=>{
   calls.push(key);
   return calls.length===1?{ok:false}:{ok:true,json:async()=>chart};
  };
  await import('../src/lib/trial-worker.mjs?batch');
  const run=async (task,laterUrls)=>{
   await self.onmessage({data:{rules,group:{...group,tasks:[task]},settings,laterUrls}});
   return messages.at(-1).report;
  };
  const later=new Set([url]);
  assert.equal((await run(tasks[0],later)).failed,1);
  const scored=await run(tasks[0],later);
  const life=await run(tasks[15],new Set());
  assert.deepEqual(calls,[url,url]);
  assert.equal(scored.evaluations.length,1);
  assert.equal(life.evaluations.length,1);
  assert.notDeepEqual(life.evaluations[0].results[0].metrics,scored.evaluations[0].results[0].metrics);
  await run(tasks[0]);
  assert.deepEqual(calls,[url,url,url]);
 }finally{globalThis.self=previous.self;globalThis.fetch=previous.fetch;}
});

test('worker replays every compatible chart once, including charts beyond the former six',async()=>{
 const {fixture}=await import('./fixtures/gekisou-skill-fixture.mjs');
 const {rules,chart,draft}=fixture({missions:[3,1,2],copies:0});
 const music=rules.tables.LiveMusic.find(m=>m._id===100001);
 const charts=Array.from({length:8},(_,i)=>{
  const id=900100+i;
  rules.tables.LiveMusic.push({...music,_id:id});
  rules.tables.LiveMusicScore.push({...rules.tables.LiveMusicScore.find(c=>c._id===10000103),_id:id*100+3});
  return {...chart,id:'music-chart-'+id+'03',trackId:'music-'+id,level:20+i,segments:{},analysisDataUrl:'chart/'+i};
 });
 const previous={self:globalThis.self,fetch:globalThis.fetch};
 const calls=[],messages=[];
 try{
  globalThis.self={postMessage:message=>messages.push(message)};
  globalThis.fetch=async url=>{
   const row=charts.find(c=>c.analysisDataUrl===url);
   calls.push(row.id);
   return {ok:true,json:async()=>row};
  };
  await import('../src/lib/trial-worker.mjs');
  const group={tasks:[tasks[0]],mode:'ordinary',charts};
  await self.onmessage({data:{rules,group,settings:{draft,scope:'reference',profile:'ideal'}}});
  const {report,error}=messages.at(-1);
  assert.equal(error,undefined);
  assert.equal(report.invalid,0,report.issue);
  assert.deepEqual(calls.sort(),charts.map(c=>c.id).sort());
  assert.equal(report.evaluations.length,8);
  for(const {row,results} of report.evaluations){
   assert.equal(results[0].team.selectedSongId,row.trackId);
   assert.equal(results[0].rounds.length,5);
  }
  // A hit for the last chart must not move it ahead of equally easy charts.
  const tied=charts.map(c=>({...c,level:20}));
  const settings={scope:'charts',strategy:'easy'};
  const last=tied.at(-1);
  await self.onmessage({data:{rules,settings,group:{...group,charts:[last]},laterUrls:new Set([last.analysisDataUrl])}});
  await self.onmessage({data:{rules,settings,group:{...group,charts:tied}}});
  assert.deepEqual(messages.at(-1).report.pool.map(c=>c.id),tied.map(c=>c.id));
  assert.equal(calls.length,2*charts.length);
 }finally{
  globalThis.self=previous.self;globalThis.fetch=previous.fetch;
 }
});
