import {compilePairingModels,draftFromPairing} from './inventory-optimizer.mjs';
import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {maximumPairing} from './scoring-rules/maximum-pairing.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {createFormalSkillResolver} from './scoring-rules/formal-skills.mjs';
import {createPerformanceSongCalculator} from './scoring-rules/formal-performance-replay.mjs';
import {createGekisouSongCalculator,gekisouOrderSeed} from './scoring-rules/gekisou-song-score.mjs';
import {createPerformanceScenario} from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import {UnsupportedSkillMechanismError} from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {fixedTeamDraft} from './fixed-team-score.mjs';
import {summarizeTrials} from './trial-tasks.mjs';

// FC and max combo break below GOOD. A judgement cap counts the named
// grade and every lower grade, so only crossing its cutoff reduces misses.
export function helpsTrialJudgement(task,effect){
  const cutoff=task.kind===157?task.judgement:[77,158].includes(task.kind)?2:null;
  return cutoff!=null&&effect.active&&effect.type===12006&&effect.value>cutoff&&
    effect.targets.some(grade=>grade<=cutoff);
}

function focusFor(rules,input,tasks){
  const power=createFormationCalculator(rules);
  const resolve=createFormalSkillResolver(rules,{dynamic:true});
  const byId=rows=>new Map(rows.map(row=>[row._id,row._gekisouMissionType]));
  const members=byId(rules.tables.GekisouSkill),supports=byId(rules.tables.GekisouSupportSkill);
  const focus=tasks.map(t=>t.section).filter(Boolean);
  const cache=new Map();
  return edge=>{
    if(cache.has(edge.key))return cache.get(edge.key);
    const member=power.card(edge.member,'member'),support=power.card(edge.support,'support');
    const skills=[members.get(member._gekisouSkillID),supports.get(support._gekisouSupportSkillId01),supports.get(support._gekisouSupportSkillId02)];
    const slot={memberCardId:edge.member,supportCardId:edge.support};
    const effects=resolve({slots:[slot],modifiers:input.draft.modifiers})[0].supportEffects;
    const heal=effects.some(e=>e.type===3001&&e.active);
    const convert=tasks.filter(task=>effects.some(e=>helpsTrialJudgement(task,e))).length;
    const value=Number(tasks.some(t=>t.kind===156)&&heal)+convert
      +skills.filter(m=>focus.includes(m)).length;
    const stats={value,heal};
    cache.set(edge.key,stats);
    return stats;
  };
}

async function candidates(rules,request,row,eventAdapters){
  const {tasks,mode,draft,scope,inventory,bandId,allHeal}=request;
  const next=fixedTeamDraft(draft,row);
  if(scope==='owned'){
    next.modifiers.growth=inventory.growth;
    next.modifiers.planningScenario={schemaVersion:1,sourceReleaseId:rules.sourceReleaseId,scope:'owned',unknownGrowth:'exclude'};
    delete next.modifiers.planningResult;
  }
  if(mode==='trial')next.modifiers.event={id:tasks[0].eventId,sourceReleaseId:rules.sourceReleaseId};
  if(scope==='fixed'){
    if(next.slots.some(s=>!s.memberCardId||!s.supportCardId))throw Error('请选择完整的固定队伍。');
    return [next];
  }
  const input=resolveSearchInput(rules,next,{scope,inventory,constraints:bandId?{bandId}:{}});
  const models=await compilePairingModels(rules,input,{eventAdapters});
  const focus=focusFor(rules,input,tasks);
  const requireHeal=allHeal&&tasks.some(t=>t.kind===156);
  const seeds=[];
  const priority=1+5*models.reduce((bound,m)=>m.edges.reduce((max,e)=>Math.max(max,e.weight),bound),0);
  for(const model of models){
    const edges=requireHeal?model.edges.filter(edge=>focus(edge).heal):model.edges;
    for(const specialized of [true,false]){
      const match=maximumPairing({edges,requiredMembers:[model.leader],
        weight:edge=>edge.weight+(specialized?priority*focus(edge).value:0)});
      if(match)seeds.push({specialized,weight:match.weight,leader:model.leader,edges:match.edges});
    }
  }
  if(!seeds.length)throw Error(requireHeal?'无法组成五张生效的恢复留影，请取消全奶或调整卡库。':'未找到支持计算的配对，请调整卡库或乐队。');
  const teams=[];
  // Compare both mission-oriented and high-power pairings, with distinct captains.
  for(const specialized of [true,false]){
    const top=seeds.filter(v=>v.specialized===specialized).sort((a,b)=>b.weight-a.weight).slice(0,3);
    for(const {leader,edges} of top){
      const team=draftFromPairing(input,leader,edges);
      if(teams.some(t=>JSON.stringify(t.slots)===JSON.stringify(team.slots)))continue;
      const ids=edges.flatMap(e=>[e.member,e.support]);
      team.modifiers.growth=Object.fromEntries(ids.filter(id=>team.modifiers.growth?.[id]).map(id=>[id,team.modifiers.growth[id]]));
      if(team.modifiers.planningResult?.actualGrowth){
        const growth=team.modifiers.planningResult.actualGrowth;
        team.modifiers.planningResult={...team.modifiers.planningResult,actualGrowth:Object.fromEntries(ids.filter(id=>growth[id]).map(id=>[id,growth[id]]))};
      }
      teams.push(team);
    }
  }
  return teams;
}

export async function evaluateTrialChart(rules,request,row,chart){
  const {mode,tasks,profile='steady'}=request;
  const scoreReference=tasks.length===1&&tasks[0].kind===123;
  const eventAdapters=mode==='trial'?[createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId:tasks[0].eventId}).challengeAdapter(rules)]:[];
  const teams=await candidates(rules,request,row,eventAdapters);
  const players=Array.from({length:5},(_,i)=>{
    const performance=createPerformanceScenario(rules,chart,{profile,...request.custom},i);
    performance.skillOrder=performance.skillOrder.map(j=>(j+i)%5);
    if(mode==='gekisou'){
      const rank=request.sectionRank??3;
      const calc=createGekisouSongCalculator(rules,chart,{performance,scenario:{ranks:[rank,rank,rank]}});
      if(scoreReference){
        const free=createPerformanceSongCalculator(rules,chart,{performance});
        return team=>{
          const sample=calc.replaySample(team,{seed:gekisouOrderSeed(i)});
          const ordinary=free.calculate(team);
          return {contribution:sample.score,freeScore:ordinary.expectedScore,cleared:sample.performance.life>0};
        };
      }
      return team=>calc.replaySample(team,{seed:gekisouOrderSeed(i)});
    }
    const calc=createPerformanceSongCalculator(rules,chart,{performance,eventAdapters});
    return team=>calc.calculate(team);
  });
  const results=[];
  let omitted=0;
  for(const team of teams){
    try{
      const samples=players.map(play=>play(team));
      if(scoreReference){
        const cleared=samples.filter(s=>s.cleared);
        const average=key=>cleared.length?Math.round(cleared.reduce((sum,s)=>sum+s[key],0)/cleared.length):null;
        results.push({team,count:samples.length,reference:{cleared:cleared.length,free:average('freeScore'),
          contribution:average('contribution'),rank:request.sectionRank??3}});
        continue;
      }
      const summary=summarizeTrials(tasks,samples);
      results.push({team,...summary});
    }catch(error){
      if(!(error instanceof UnsupportedSkillMechanismError))throw error;
      omitted++;
    }
  }
  if(!results.length)throw Error('候选含未支持技能，无法可靠评估。');
  return {row,results:results.sort(compareTrial),omitted};
}
export function compareTrial(a,b){
  if(a.reference)return b.reference.cleared-a.reference.cleared||b.reference.free-a.reference.free||
    b.reference.contribution-a.reference.contribution;
  return b.joint-a.joint||b.passed-a.passed||a.shortfall-b.shortfall||b.margin-a.margin;
}
