import test from 'node:test';
import assert from 'node:assert/strict';
import {setupChallengeOptimizer,trainingVerdict,trainingThreshold} from '../src/lib/challenge-optimizer-ui.mjs';
import {installProgressDom} from './helpers/progress-dom.mjs';

test('training reserve rounds up to whole points and preserves the original goal for all orders',()=>{
 assert.equal(trainingThreshold(7000000,'0'),7000000);
 assert.equal(trainingThreshold(7000000,'1'),7070000);
 assert.equal(trainingThreshold(352926,'3'),363514);
 assert.equal(trainingThreshold(101,'5'),107);
 assert.equal(trainingThreshold(12345,'all'),12345);
});

test('challenge controls remain functional after moving outside the result panel',t=>{
 const nodes=new Map(),node=key=>{if(!nodes.has(key))nodes.set(key,{value:'',listeners:{},hidden:false,textContent:'',children:[],addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},append(...children){this.children.push(...children);},prepend(...children){this.children.unshift(...children);},removeChild(n){this.children.splice(this.children.indexOf(n),1);},insertBefore(n,anchor){if(this.children.includes(n))this.removeChild(n);this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,n);},replaceChildren(...children){this.children=children;}});return nodes.get(key);};
 const tool={personalGrowthStore:{read:()=>null},q:node,querySelector:node,classList:{contains:()=>true},dataset:{task:'challenge'},draft:{slots:[{memberCardId:'member-card-1',supportCardId:'support-card-1'}],selectedSongId:'music-1',selectedDifficulty:'expert',modifiers:{growth:{'member-card-1':{level:30}},tgwCardRank:20}},data:{tracks:[{id:'music-1',title:'挑战曲'}],charts:[{trackId:'music-1',difficulty:'expert',analysisDataUrl:'/chart.json'}]}};
 node('mode').value='challenge';node('event').value='7';node('[data-challenge-opt-scope]').value='selected';node('[data-challenge-opt-objective]').value='maximum_song_score';
 node('challenge-optimizer').querySelector=()=>{throw Error('Controls have moved into the conditions sidebar');};
 const workers=[];class WorkerStub{constructor(){workers.push(this);this.listeners={};}addEventListener(type,fn){this.listeners[type]=fn;}postMessage(payload){this.payload=payload;}terminate(){this.terminated=true;}}
 const original=Object.getOwnPropertyDescriptor(globalThis,'Worker');Object.defineProperty(globalThis,'Worker',{value:WorkerStub,configurable:true});t.after(()=>{if(original)Object.defineProperty(globalThis,'Worker',original);else delete globalThis.Worker;});
 installProgressDom(t,node('[data-challenge-opt-status]'));
 const ui=setupChallengeOptimizer(tool);ui.sync();assert.equal(node('[data-challenge-opt-run]').disabled,false);node('[data-challenge-opt-run]').listeners.click();
 const progress=node('[data-challenge-opt-status]').progressNode;
 workers[0].listeners.message({data:{type:'progress',stage:'完整复算',completed:2,total:12}});assert.equal(progress.children[1].value,2/12);
 const payload=workers[0].payload;assert.equal(payload.eventId,7);assert.equal(payload.scope,'selected');assert.equal(payload.analysisDataUrl,'/chart.json');assert.deepEqual(payload.draft,tool.draft);assert.notEqual(payload.draft,tool.draft);
 node('[data-challenge-opt-objective]').value='expected_song_score';ui.sync();assert.equal(workers[0].terminated,true);assert.deepEqual(node('[data-challenge-opt-results]').children,[]);
 assert.equal(progress.hidden,true);workers[0].listeners.message({data:{type:'progress',stage:'旧任务',completed:8,total:12}});assert.equal(progress.hidden,true,'late worker messages cannot restore stale progress');
 node('[data-challenge-opt-scope]').value='reference';ui.sync();node('[data-challenge-opt-run]').listeners.click();assert.equal(workers[1].payload.objective,'expected_song_score');assert.equal(workers[1].payload.scope,'reference');assert.equal(workers[1].payload.inventory,undefined);
 workers[1].listeners.message({data:{type:'result',result:{objective:'expected_song_score',searchScope:'reference',results:[],status:'budget_exhausted',optimality:'incomplete',practical:{finalists:6},certifiedSearch:{evaluated:24,bestProven:false,topNComplete:false,upperBound:9715192,optimalityGap:853879}}}});
 assert.match(node('[data-challenge-opt-status]').textContent,/24/);
 assert.match(node('[data-challenge-opt-status]').textContent,/预算/);
 assert.match(node('[data-challenge-opt-status]').textContent,/尚未证明/);
 assert.match(node('[data-challenge-opt-status]').textContent,/853,879/);
 assert.equal(progress.dataset.state,'stopped');
 assert.equal(workers[1].terminated,undefined,'a paused search retains its worker frontier');
 assert.match(node('[data-challenge-opt-run]').textContent,/继续/);
 node('[data-challenge-opt-run]').listeners.click();
 assert.equal(workers.length,2);assert.equal(workers[1].payload.type,'resume');
 workers[1].listeners.message({data:{type:'snapshot',result:{objective:'expected_song_score',results:[],status:'budget_exhausted',practical:{finalists:6},certifiedSearch:{evaluated:2,expanded:8,bestProven:false}}}});
 assert.equal(workers[1].terminated,undefined);assert.equal(node('[data-challenge-opt-run]').disabled,true);
 node('[data-challenge-opt-cancel]').listeners.click();assert.equal(workers[1].payload.type,'pause');
 workers[1].listeners.message({data:{type:'result',result:{objective:'expected_song_score',results:[],status:'paused',practical:{finalists:6},certifiedSearch:{evaluated:2,bestProven:false}}}});
 assert.match(node('[data-challenge-opt-status]').textContent,/已暂停/);
 node('[data-challenge-opt-run]').listeners.click();assert.equal(workers[1].payload.type,'resume');
 workers[1].listeners.message({data:{type:'result',result:{objective:'expected_song_score',results:[],status:'completed',practical:{finalists:6},certifiedSearch:{evaluated:2,bestProven:true,topNComplete:false}}}});
 assert.match(node('[data-challenge-opt-status]').textContent,/已证明所选范围、当前模型内的最佳出分/);
 assert.doesNotMatch(node('[data-challenge-opt-status]').textContent,/已证明.*前三名/);
 assert.equal(progress.dataset.state,'complete');
 node('[data-challenge-opt-run]').listeners.click();
 workers[2].listeners.message({data:{type:'result',result:{objective:'expected_song_score',results:[],status:'completed',practical:{finalists:6}}}});
 assert.match(node('[data-challenge-opt-status]').textContent,/尚未证明/);
 assert.doesNotMatch(node('[data-challenge-opt-status]').textContent,/上界搜索阶段/);
 assert.equal(progress.dataset.state,'complete','normal completion is independent of optimality proof');
 node('[data-challenge-opt-rewards]').checked=true;ui.sync();assert.deepEqual(node('[data-challenge-opt-results]').children,[]);node('[data-challenge-opt-run]').listeners.click();assert.equal(workers.at(-1).payload.rewardGrowthOverride??false,false);
 node('[data-challenge-opt-reward-growth]').value='maximum';ui.sync();node('[data-challenge-opt-run]').listeners.click();assert.equal(workers.at(-1).payload.rewardGrowth,'maximum');assert.equal(workers.at(-1).payload.rewardGrowthOverride??false,false);
 node('[data-challenge-opt-objective]').value='ap_timing';ui.sync();node('[data-challenge-opt-run]').listeners.click();
 assert.equal(workers.at(-1).payload.draft.modifiers.performanceScenario.profile,'ap_timing');
 workers.at(-1).listeners.message({data:{type:'result',result:{objective:'maximum_song_score',results:[],status:'completed',practical:{finalists:6},
  certifiedSearch:{evaluated:5,expanded:42,frontier:0,bestProven:true,topNComplete:true,certifiedCount:3,scope:'team_for_chart_ap_policies',optimalityGap:0}}}});
 assert.match(node('[data-challenge-opt-status]').textContent,/预设 AP 微操策略内的最佳配队/);
 assert.match(node('[data-challenge-opt-status]').textContent,/已验证前 3 支队伍的分数排名/);
 assert.match(node('[data-challenge-opt-status]').textContent,/不包含任意逐键独立偏移/);
 assert.equal(progress.dataset.state,'complete');
 node('[data-challenge-opt-run]').listeners.click();
 node('[data-challenge-opt-cancel]').listeners.click();assert.equal(workers.at(-1).terminated,true);
 assert.match(node('[data-challenge-opt-status]').textContent,/重新比较/);assert.equal(node('[data-challenge-opt-run]').disabled,false);
 const bandField=node('[data-challenge-opt-support-band]');bandField.multiple=true;bandField.selectedOptions=[{value:'2'},{value:'3'}];
 const beforeBands=workers.at(-1);bandField.listeners.change();assert.equal(beforeBands.terminated,true);
 assert.deepEqual(node('[data-challenge-opt-results]').children,[]);node('[data-challenge-opt-run]').listeners.click();
 assert.deepEqual(workers.at(-1).payload.constraints,{supportBandId:[2,3]});
 ui.destroy();
 tool.dataset.task='team';ui.sync();assert.equal(node('challenge-optimizer').hidden,true);assert.equal(node('[data-challenge-opt-run]').disabled,true);
 tool.dataset.task='challenge';ui.sync();assert.equal(node('challenge-optimizer').hidden,false);assert.equal(node('[data-challenge-opt-run]').disabled,false);
});

test('training goals use the selected score without rounding up or declaring incomplete searches unreachable',()=>{
 assert.equal(trainingVerdict(100,150,0,true),'');
 assert.equal(trainingVerdict(100,150,99,false),'当前养成已达标，超出 1 分');
 assert.equal(trainingVerdict(100,150,150,false),'满养成可达标，刚好达标');
 assert.equal(trainingVerdict(100,150,120,true),'满养成可达标，超出 30 分');
 assert.equal(trainingVerdict(100,150,151,false),'暂未找到达标方案');
 assert.equal(trainingVerdict(100,150.75,151,true),'满养成仍差 0.25 分');
});
