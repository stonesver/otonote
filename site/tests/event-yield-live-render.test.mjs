import {eventScopeControls} from './helpers/calculation-scopes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {setupEventYieldOptimizer} from '../src/lib/event-yield-ui.mjs';
import {createChallengeContinuationPlanner} from '../src/lib/event-yield-continuation.mjs';
import {createEventEfficiency} from '../src/lib/scoring-rules/event-efficiency.mjs';

function harness(t){
 class Node {
  constructor(){this.style={};this.dataset={};this.children=[];this.listeners={};this.attrs={};this.value='';this.textContent='';}
  append(...children){for(const node of children){node.parentElement=this;this.children.push(node);}}
  replaceChildren(...children){for(const node of this.children)node.parentElement=null;this.children=[];this.append(...children);}
  removeChild(node){this.children.splice(this.children.indexOf(node),1);node.parentElement=null;}
  insertBefore(node,anchor){if(this.children.includes(node))this.removeChild(node);this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,node);node.parentElement=this;}
  closest(selector){assert.equal(selector,'[hidden]');for(let n=this;n;n=n.parentElement)if(n.hidden)return n;return null;}
  scrollIntoView(){}
  focus(){globalThis.document.activeElement=this;}
  querySelector(selector){
   const all=this.children.flatMap(n=>[n,...n.descendants()]);
   if(selector==='[data-yield-phase][aria-selected="true"]')return all.find(n=>n.dataset.yieldPhase&&n.attrs['aria-selected']==='true');
   if(selector==='[data-yield-stage-cost][aria-pressed="true"]')return all.find(n=>n.dataset.yieldStageCost&&n.attrs['aria-pressed']==='true');
   if(selector==='[data-yield-challenge-song][aria-pressed="true"]')return all.find(n=>n.dataset.yieldChallengeSong&&n.attrs['aria-pressed']==='true');
   return null;
  }
  descendants(){return this.children.flatMap(n=>[n,...n.descendants()]);}
  before(node){this.beforeNode=node;}
  setAttribute(k,v){this.attrs[k]=v;}
  removeAttribute(k){delete this.attrs[k];}
  addEventListener(k,fn){this.listeners[k]=fn;}
  querySelectorAll(selector){return this.children.flatMap(n=>[...(n.className?.split(' ').includes(selector.slice(1))?[n]:[]),...n.querySelectorAll(selector)]);}
 }
 const prior={document:globalThis.document,Worker:globalThis.Worker,location:globalThis.location},nodes=new Map(),workers=[];
 globalThis.location=new URL('https://example.org/global/zh-CN/tools/event-efficiency/?server=global-hmt');
 globalThis.document={documentElement:{lang:'zh-CN'},createElement:tag=>{const n=new Node();if(tag==='event-mistake-reference')n.setActive=active=>{n.active=active;};return n;}};
 globalThis.Worker=class extends Node {constructor(){super();workers.push(this);}postMessage(input){this.input=input;}terminate(){this.terminated=true;}};
 t.after(()=>{for(const [k,v] of Object.entries(prior)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}});
 const node=k=>{if(!nodes.has(k))nodes.set(k,new Node());return nodes.get(k);},q=k=>node(`[data-yield-${k}]`);
 for(const [k,v] of Object.entries({event:'3',mode:'ordinary',pool:'selected',boost:'3',cost:'200'}))node(k).value=v;
 for(const [k,v] of Object.entries({budget:'100',starting:'0',depth:'full',goal:'badges',basis:'expectedScore',stages:'direct',songs:'all',difficulty:'all',level:'40','challenge-difficulty':'all','challenge-level':'40'}))q(k).value=v;
 q('goal').querySelector=node;
 const tool={q:node,querySelector:node,draft:{slots:[],modifiers:{}},data:{rules:{tables:{ChallengeMusic:[],LiveMusic:[{_id:1,_liveScoreRankGroup:1},{_id:2,_liveScoreRankGroup:2}],LiveScoreRank:[{_group:1,_liveScoreRank:5,_requiredScore:900},{_group:2,_liveScoreRank:5,_requiredScore:800}]}},tracks:[{id:'music-1'}],charts:[{id:'chart-1',trackId:'music-1',difficulty:'hard',level:10,analysisDataUrl:'/chart'}]}};
 const optimizer=setupEventYieldOptimizer(tool,{createScopeControls:eventScopeControls,validateCardPool:()=>{}});optimizer.sync();optimizer.run();t.after(()=>optimizer.destroy());
 assert.equal(workers.length,1);
 const send=data=>workers.at(-1).listeners.message({data});
 const partial=(value,type='partial')=>({type,done:1,total:360,available:360,rows:['one','two'].map((id,i)=>({id,song:{id,trackId:'music-1',title:id,difficulty:'hard',seconds:100},total:{badges:value-i,eventPoints:100},reward:{mode:'ordinary',scoreRank:5,badges:1,eventPoints:1,challengePoints:1},draft:{slots:[]},bonuses:{rewardBP:0,eventPointBP:0},normalPlays:33,spentFire:99,remainingFire:1,earnedCP:1,expectedScore:1000,estimatedScore:1000,minimumScore:950,minimumRank:5,maximumRank:5,power:1})),failures:[],coverageComplete:true});
 return {q,optimizer,send,partial,workers,tool};
}

test('result controls cannot select a lower reward just because its song is shorter',t=>{
 const {q,send,partial}=harness(t),data=partial(1000,'result');
 data.rows[0].song.seconds=150;data.rows[0].total={badges:1000,eventPoints:900};
 data.rows[1].song.seconds=80;data.rows[1].total={badges:700,eventPoints:600};
 send(data);
 const nodes=n=>[n,...n.children.flatMap(nodes)];
 const oldSort=nodes(q('results')).find(n=>n.textContent==='时长优先');oldSort?.listeners.click();
 const gradeLink=new URL(nodes(q('results')).find(n=>n.textContent==='本曲判档').href,globalThis.location);
 assert.equal(gradeLink.pathname,'/global/zh-CN/tools/team/');
 assert.equal(gradeLink.searchParams.get('onlyChart'),'1');
 assert.equal(gradeLink.searchParams.get('server'),'global-hmt');
 const draft=new URLSearchParams(new URLSearchParams(gradeLink.hash.slice(1)).get('team-draft'));
 assert.equal(draft.get('song'),'music-1');
 assert.equal(draft.get('difficulty'),'hard');
 const choice=q('results').querySelectorAll('.task-event-plan-choice')[0];
 assert.equal(choice.dataset.yieldPlanKey,'one|one','a shorter song cannot outrank higher rewards');
 assert.equal(oldSort,undefined,'replace the conflicting sorting switch with result filters');
 assert.equal(q('results').querySelectorAll('.event-result-filters').length,1);
});

test('result filters reset pagination, preserve focus and recover empty results without another search',t=>{
 const {q,send,partial,workers,tool}=harness(t),data=partial(1000,'result'),sample=data.rows[0];
 tool.data.tracks=[{id:'music-1',bandIds:['band-1'],bandLabels:['First']},{id:'music-2',bandIds:['band-2'],bandLabels:['Second']}];
 data.rows=Array.from({length:12},(_,i)=>({...sample,id:`team-${i}`,song:{...sample.song,id:`song-${i}`,trackId:`music-${i%2+1}`,title:`Song ${i}`,level:25+i%2},
  total:{badges:1000-i,eventPoints:100},gradeProbabilities:i?[{rank:4,probability:i%2?.1:0},{rank:5,probability:i%2?.9:1}]:[]}));
 send(data);
 const badgeNodes=()=>q('results').querySelectorAll('.event-result-band').flatMap(n=>n.children.filter(c=>c.src));
 assert.deepEqual(badgeNodes(),[]);
 const nodes=n=>[n,...n.children.flatMap(nodes)],control=id=>q('results').querySelectorAll('.event-result-filter-control').find(n=>n.dataset.yieldResultFilter===id);
 control('toggle').listeners.click();
 const icons=badgeNodes();
 assert.deepEqual(icons.map(icon=>icon.src),[1,2].map(id=>
  `/content/static/1221c48d0b3d88f5a17f092e/public/images/filter-bands/band-${id}.png`));
 const level=control('levels-26');level.focus();level.checked=true;let stopped=false;level.listeners.change({stopPropagation(){stopped=true;}});
 assert.equal(stopped,true);
 assert.ok(badgeNodes().every((icon,index)=>icon===icons[index]));
 assert.equal(q('results').querySelectorAll('.task-event-plan-choice').length,6);
 assert.equal(q('results').querySelectorAll('.task-event-plan-choice')[0].dataset.yieldPlanKey,'team-1|song-1');
 assert.equal(globalThis.document.activeElement.dataset.yieldResultFilter,'levels-26');
 assert.equal(control('toggle').attrs['aria-expanded'],'true');
 assert.equal(q('results').querySelectorAll('.event-result-filter-panel')[0].hidden,false);
 const band=control('bands-band-1');band.checked=true;band.listeners.change({stopPropagation(){}});
 assert.equal(q('results').querySelectorAll('.task-event-plan-choice').length,0);
 assert.equal(q('results').querySelectorAll('.task-event-plan-result').length,0);
 assert.equal(q('results').querySelectorAll('.event-results-empty').length,1);
 const baseline=q('results').querySelectorAll('.event-baseline-head')[0];assert.ok(baseline.children.some(n=>n.textContent==='Song 0'));
 control('clear').listeners.click();assert.equal(q('results').querySelectorAll('.task-event-plan-choice').length,12);
 const risk=control('risk-0');risk.focus();risk.checked=true;risk.listeners.change({stopPropagation(){}});
 assert.equal(q('results').querySelectorAll('.task-event-plan-choice').length,5,'zero risk excludes both risky and unknown distributions');
 assert.equal(globalThis.document.activeElement.dataset.yieldResultFilter,'risk-0');
 control('toggle').listeners.click();assert.equal(q('results').querySelectorAll('.event-result-filter-panel')[0].hidden,true);
 control('toggle').listeners.click();assert.equal(control('risk-0').checked,true,'collapsing preserves the selected filter');
 assert.equal(workers.length,1,'filtering never starts another search');
});

test('partial results reuse the mounted badge after the filter opens',async t=>{
 const {q,send,partial,tool}=harness(t);
 tool.data.tracks[0].bandIds=['band-1'];
 const badge=()=>q('results').querySelectorAll('.event-result-band')[0].children.find(node=>node.src);
 send(partial(1000));assert.equal(badge(),undefined);
 q('results').querySelectorAll('.event-result-filters')[0].listeners.click();
 const first=badge();assert.ok(first.src.endsWith('/band-1.png'));
 send(partial(1100));await new Promise(resolve=>setTimeout(resolve,780));
 assert.equal(badge(),first);
 send(partial(1200,'result'));assert.equal(badge(),first);
});

test('cycle results explain whether challenge bands are unrestricted or inherited',t=>{
 const {q,optimizer,send,partial,tool}=harness(t);
 tool.data.rules.tables.ChallengeMusic=[{_eventId:3,_liveMusicId:1}];
 const member=q('member-band');member.multiple=true;member.options=[{value:'1',textContent:'MyGO!!!!!'}];member.selectedOptions=member.options;
 q('stages').value='cycle';optimizer.sync();optimizer.run();send(partial(1000,'result'));
 assert.ok(q('results').descendants().some(node=>/后续挑战：不限乐队/.test(node.textContent)));
 assert.match(q('card-band-hint').textContent,/不受普通阶段/);
 q('challenge-band-scope').checked=true;q('challenge-band-scope').listeners.change();assert.equal(q('results').children.length,0);
 optimizer.run();send(partial(1000,'result'));
 assert.ok(q('results').descendants().some(node=>/后续挑战：沿用普通阶段.*MyGO/.test(node.textContent)));
 assert.match(q('challenge-band-note').textContent,/沿用普通阶段.*MyGO/);
});

test('new candidates publish automatically, reuse unchanged teams and preserve the selected plan',async t=>{
 const {q,send,partial}=harness(t);
 send({type:'progress',stage:'event-group-proof',title:'全曲谱',done:1,total:360,detail:'已验证 100 个分支'});
 const heading=q('status').beforeNode.children[0].children[0],initialHeading=heading.textContent;
 send(partial(1000));const visible=q('results').children.slice();
 assert.ok(q('results').querySelectorAll('.event-mistake-reference').every(n=>!n.active),'unselected live candidates do not compete with the search');
 send(partial(1100));send(partial(1200));
 assert.deepEqual(q('results').children,visible,'coalesce a burst instead of rebuilding for every message');
 assert.equal(heading.textContent,initialHeading);
 await new Promise(resolve=>setTimeout(resolve,780));
 assert.notEqual(q('results').children[0],visible[0],'latest improvement appears automatically');
 const tabs=q('results').querySelectorAll('.task-event-result-tabs').find(n=>n.attrs['aria-label']==='收益方案');tabs.children[1].listeners.click();
 const articles=q('results').querySelectorAll('.task-event-plan-result');
 assert.deepEqual(q('results').querySelectorAll('.event-mistake-reference').map(n=>n.active),[true],'explicit selection starts only its reference during search');
 const updated=partial(1200);updated.rows[0].search={bestProven:true};send(updated);
 await new Promise(resolve=>setTimeout(resolve,780));
 assert.deepEqual(q('results').querySelectorAll('.task-event-plan-result'),articles,'proof-only changes preserve cards and playback DOM');
 assert.ok(articles[0].querySelectorAll('.event-song-copy')[0].children.some(n=>n.textContent.includes('two')));
 send(partial(1300,'result'));
 assert.ok(q('results').querySelectorAll('.event-song-copy')[0].children.some(n=>n.textContent.includes('two')),'completion preserves the selected song');
 assert.equal(q('status').beforeNode.dataset.state,'complete');
 assert.deepEqual(q('results').querySelectorAll('.event-mistake-reference').map(n=>n.active),[true]);
});

test('stopping publishes the latest candidates; old workers cannot replace them',t=>{
 const {q,send,partial,optimizer}=harness(t);
 send(partial(1000));const old=q('results').children[0];send(partial(1500));q('cancel').listeners.click();
 assert.notEqual(q('results').children[0],old);
 const stopped=q('results').children.slice();send(partial(2000));assert.deepEqual(q('results').children,stopped);
 optimizer.run();assert.equal(q('results').children.length,0);
 optimizer.destroy();
});

test('rapid progress is coalesced and queued updates cannot overwrite completion',async t=>{
 const {q,send,partial}=harness(t),root=q('status').beforeNode;
 send({type:'progress',stage:'search',detail:'分支 1',done:1,total:360});
 for(let i=2;i<100;i++)send({type:'progress',stage:'search',detail:`分支 ${i}`,done:1,total:360});
 assert.match(root.children[2].textContent,/分支 1$/);
 await new Promise(resolve=>setTimeout(resolve,275));
 assert.match(root.children[2].textContent,/分支 99$/);
 send({type:'progress',stage:'search',detail:'不可覆盖完成状态',done:1,total:360});
 send(partial(2000,'result'));
 await new Promise(resolve=>setTimeout(resolve,275));
 assert.equal(root.dataset.state,'complete');assert.doesNotMatch(root.children[2].textContent,/不可覆盖/);
});

test('default selection follows a new leader and invalidation discards queued results',async t=>{
 const {q,send,partial,optimizer}=harness(t);
 send(partial(1000));const better=partial(1200);better.rows[0].id='new';better.rows[0].song={...better.rows[0].song,id:'new',title:'新领先方案'};
 send(better);await new Promise(resolve=>setTimeout(resolve,780));
 const articles=q('results').querySelectorAll('.task-event-plan-result');assert.equal(articles[0].hidden,false);
 assert.ok(articles[0].querySelectorAll('.event-song-copy')[0].children.some(n=>n.textContent.includes('新领先方案')));
 send(partial(1400));optimizer.invalidate();await new Promise(resolve=>setTimeout(resolve,780));
 assert.equal(q('results').children.length,0);assert.equal(q('status').beforeNode.hidden,true);
});

test('a complete 93-song comparison keeps every song reachable without pagination',t=>{
 const {q,send,partial}=harness(t),data=partial(1000,'result'),sample=data.rows[0];
 data.rows=Array.from({length:93},(_,i)=>({...sample,id:`team-${i}`,song:{...sample.song,id:`song-${i}`,title:`Song ${i}`},total:{badges:1000-i,eventPoints:100}}));
 send(data);
 const nodes=n=>[n,...n.children.flatMap(nodes)];
 assert.equal(q('results').querySelectorAll('.task-event-plan-choice').length,93);
 const comparison=q('results').querySelectorAll('.event-alternatives')[0],firstTeam=q('results').querySelectorAll('.task-event-plan-result')[0];
 assert.ok(q('results').children.indexOf(comparison)<q('results').children.indexOf(firstTeam),'switching plans is available before the full roster');
 assert.equal(comparison.open,true,'multiple candidates are visible without opening a disclosure');
 assert.ok(nodes(q('results')).some(n=>n.textContent==='Song 92'));
 assert.equal(q('results').querySelectorAll('.task-event-plan-result').length,1,'only the selected song mounts a full roster and replay');
 q('results').querySelectorAll('.task-event-plan-choice')[92].listeners.click();
 const [last]=q('results').querySelectorAll('.task-event-plan-result');
 assert.ok(nodes(last).some(n=>n.textContent==='Song 92'));
 assert.equal(q('results').querySelectorAll('.task-event-plan-result').length,1);
});


test('combined objectives stay inside comparison controls and phase tabs preserve separate teams and costs',t=>{
 const {q,send,partial}=harness(t);q('goal').value='both';
 const data=partial(1000,'result'),normal=data.rows[0];
 normal.continuation={plays:4,badges:400,eventPoints:200,remainingCP:0,stages:[{cost:1600,plays:3,reward:{badges:100,eventPoints:50},row:{...normal,reward:{...normal.reward,mode:'challenge'},song:{...normal.song,trackId:'music-2',title:'Challenge song'}}},{cost:200,plays:1,reward:{badges:10,eventPoints:5},row:{...normal,reward:{...normal.reward,mode:'challenge'},song:{...normal.song,title:'Remainder song'}}}]};
 send(data);
 const comparison=q('results').querySelectorAll('.event-alternatives')[0];
 assert.equal(comparison.querySelectorAll('.task-event-goal-tabs').length,1);
 assert.equal(q('results').children.some(n=>n.className?.includes('task-event-goal-tabs')),false);
 let article=q('results').querySelectorAll('.task-event-plan-result')[0];
 const activeReferences=()=>q('results').querySelectorAll('.event-mistake-reference').map(n=>n.active);
 assert.deepEqual(activeReferences(),[true,false,false],'completion starts only the visible ordinary plan');
 const tabs=article.querySelectorAll('.event-phase-tabs')[0],panels=article.children.filter(n=>n.attrs.role==='tabpanel');
 assert.deepEqual(panels.map(n=>n.hidden),[false,true]);
 const riskText=panel=>panel.querySelectorAll('.event-grade-risk').flatMap(node=>node.descendants().map(n=>n.textContent)).join(' ');
 assert.match(riskText(panels[0]),/A 档门槛 900 分/);assert.match(riskText(panels[1]),/A 档门槛 800 分/);
 tabs.children[1].listeners.click();assert.deepEqual(panels.map(n=>n.hidden),[true,false]);
 assert.equal(tabs.children[1].attrs['aria-selected'],'true');
 assert.deepEqual(activeReferences(),[false,true,false]);
 const costs=panels[1].querySelectorAll('.task-event-stage-cost-tabs')[0];costs.children[1].listeners.click();
 assert.equal(costs.children[1].attrs['aria-pressed'],'true');
 assert.deepEqual(activeReferences(),[false,false,true]);
 const plans=()=>q('results').querySelectorAll('.task-event-plan-choice');
 plans()[1].listeners.click();plans()[0].listeners.click();
 article=q('results').querySelectorAll('.task-event-plan-result')[0];
 assert.equal(article.querySelector('[data-yield-phase][aria-selected="true"]').dataset.yieldPhase,'challenge');
 assert.equal(article.querySelector('[data-yield-stage-cost][aria-pressed="true"]').dataset.yieldStageCost,'200');
 const changed={...data,rows:data.rows.map((row,i)=>i?row:{...row,total:{...row.total,badges:1100}})};send(changed);
 article=q('results').querySelectorAll('.task-event-plan-result')[0];
 assert.equal(article.querySelector('[data-yield-phase][aria-selected="true"]').dataset.yieldPhase,'challenge');
 assert.equal(article.querySelector('[data-yield-stage-cost][aria-pressed="true"]').dataset.yieldStageCost,'200');
 const updatedTabs=article.querySelectorAll('.event-phase-tabs')[0];
 updatedTabs.children[1].listeners.keydown({key:'ArrowLeft',preventDefault(){}});
 assert.equal(updatedTabs.children[0].attrs['aria-selected'],'true');
 assert.equal(globalThis.document.activeElement,updatedTabs.children[0]);
});

test('challenge song switching preserves the selected cost and isolates re-pairing from the ordinary team',t=>{
 const {q,send,partial,tool,workers}=harness(t);q('goal').value='both';
 Object.assign(tool.data.rules,{sourceReleaseId:'jp-test'});
 Object.assign(tool.data.rules.tables,{
  Event:[{_id:3,_eventType:1,_challengeLiveEventPointGroup:1,_challengeLiveEventRewardGroup:1,_eventItemId:1}],EventEffect:[],Character:[],
  ChallengeMusicBoostBonus:[{_consumedChallengePointCount:200,_eventPointRate:1,_liveMusicRewardRate:1},{_consumedChallengePointCount:400,_eventPointRate:2,_liveMusicRewardRate:3}],
  ChallengeLiveEventPoint:[{_group:1,_scoreRank:5,_value:100}],
  ChallengeLiveEventReward:[{_eventGroup:1,_scoreRank:5,_resourceType:1,_resourceId:1,_probability:10000,_resourceCount:100}]
 });
 const data=partial(1000,'result'),normal=data.rows[0],model=createEventEfficiency({...tool.data.rules,eventId:3});model.challengeCosts=[200,400];
 const team=(id,title,rewardBP,eventPointBP)=>({...normal,id,draft:{slots:[],modifiers:{},selectedSongId:id},song:{...normal.song,id,trackId:'music-2',title},reward:{...normal.reward,mode:'challenge',challengeCost:200},bonuses:{rewardBP,eventPointBP}});
 data.challengeRows=[team('items','道具曲',10000,0),team('points','pt 曲',0,10000)];
 normal.startingCP=49;normal.earnedCP=600;normal.continuation=createChallengeContinuationPlanner(model,data.challengeRows)(649);
 normal.total={badges:normal.reward.badges*normal.normalPlays+normal.continuation.badges,eventPoints:normal.reward.eventPoints*normal.normalPlays+normal.continuation.eventPoints};
 normal.recommendationGoals=['badges'];
 const pointNormal={...normal,id:'normal-pt',recommendationGoals:['eventPoints'],continuation:createChallengeContinuationPlanner(model,data.challengeRows,'eventPoints')(649)};
 pointNormal.total={badges:pointNormal.reward.badges*pointNormal.normalPlays+pointNormal.continuation.badges,eventPoints:pointNormal.reward.eventPoints*pointNormal.normalPlays+pointNormal.continuation.eventPoints};
 data.rows=[normal,pointNormal];
 const original=structuredClone(data);send(data);
 const article=()=>q('results').querySelectorAll('.task-event-plan-result')[0];
 const songTabs=()=>article().querySelectorAll('.task-event-challenge-song-tabs')[0];
 const nodes=n=>[n,...n.children.flatMap(nodes)],text=n=>nodes(n).map(n=>n.textContent).join(' ');
 const challenge=()=>article().children.find(n=>n.className?.includes('event-recommendations'));
 const pick=id=>songTabs().children.find(n=>n.dataset.yieldChallengeSong===id).listeners.click();
 article().querySelectorAll('.event-phase-tabs')[0].children[1].listeners.click();
 assert.deepEqual(songTabs().children.map(n=>text(n).trim()),['默认推荐','道具曲 HARD','pt 曲 HARD']);
 pick('points');
 assert.match(text(challenge()),/649 挑战 pt · 2 次 · 余 49 pt/);
 assert.match(text(challenge()),/比默认推荐少 400/);assert.match(text(challenge()),/比默认推荐多 300/);
 assert.match(text(challenge()),/400 pt × 1 次/);assert.match(text(challenge()),/200 pt × 1 次/);
 assert.ok(article().querySelectorAll('.event-mistake-reference').filter(n=>n.active).every(n=>n.closest('[hidden]')===null));
 // A live update changes the ordinary row but retains the chosen song and tier.
 const costs=()=>challenge().querySelectorAll('.task-event-stage-cost-tabs').find(n=>n.attrs['aria-label']==='后续挑战消耗方案');
 costs().children.find(n=>n.dataset.yieldStageCost==='200').listeners.click();
 send({...data,rows:data.rows.map((r,i)=>i?r:{...r,total:{...r.total,badges:r.total.badges+1}})});
 assert.equal(article().querySelector('[data-yield-challenge-song][aria-pressed="true"]').dataset.yieldChallengeSong,'points');
 assert.equal(article().querySelector('[data-yield-stage-cost][aria-pressed="true"]').dataset.yieldStageCost,'200');
 pick('default');assert.match(text(challenge()),/比默认推荐相同/);
 q('results').querySelectorAll('.task-event-goal-tabs')[0].children[1].listeners.click();
 pick('points');assert.match(text(challenge()),/比默认推荐相同/);assert.doesNotMatch(text(challenge()),/比默认推荐(?:少|多)/,'pt comparison uses its own default continuation');
 // Use the selected cost for the single-chart handoff, and keep the ordinary team unchanged.
 pick('points');costs().children.find(n=>n.dataset.yieldStageCost==='200').listeners.click();
 const visibleStage=()=>costs().parentElement.children.find(n=>n.children.some(c=>c.className==='event-result-actions')&&!n.hidden);
 for (const cost of ['400','200']) {
  costs().children.find(n=>n.dataset.yieldStageCost===cost).listeners.click();
  const link=new URL(nodes(visibleStage()).find(n=>n.textContent==='本曲判档').href,globalThis.location);
  assert.equal(link.searchParams.get('eventMode'),'challenge');
  assert.equal(link.searchParams.get('cost'),cost);
  const chart=new URLSearchParams(new URLSearchParams(link.hash.slice(1)).get('team-draft'));
  assert.equal(chart.get('song'),'music-2');
  assert.equal(chart.get('difficulty'),'hard');
 }
 const ordinary=structuredClone(tool.draft),song=tool.q('song').value;
 const settings={open:false};
 q('challenge-settings').closest=selector=>{assert.equal(selector,'details');return settings;};
 q('challenge-scope').dispatchEvent=event=>q('challenge-scope').listeners[event.type]();
 const previous=globalThis.requestAnimationFrame;
 globalThis.requestAnimationFrame=fn=>fn();
 t.after(()=>{if(previous===undefined) delete globalThis.requestAnimationFrame;else globalThis.requestAnimationFrame=previous;});
 nodes(visibleStage()).find(n=>n.textContent==='用这十张重配挑战').listeners.click();
 assert.deepEqual(tool.draft,ordinary);
 assert.equal(tool.q('song').value,song);
 assert.equal(tool.q('mode').value,'ordinary');
 assert.equal(tool.q('cost').value,'200');
 assert.equal(q('challenge-scope').value,'saved');
 assert.equal(q('team-preview').children.length,1);
 assert.ok(settings.open);
 assert.equal(workers.length,1);assert.deepEqual(data,original,'viewing alternatives does not mutate recommendations or their proofs');
});
