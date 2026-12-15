import {compilePairingModels,draftFromPairing} from './inventory-optimizer.mjs';
import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {createMaximumPairing} from './scoring-rules/maximum-pairing.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {createFormalSkillResolver} from './scoring-rules/formal-skills.mjs';
import {createPerformanceSongCalculator} from './scoring-rules/formal-performance-replay.mjs';
import {compileGekisouEffects,createGekisouSongCalculator,gekisouOrderSeed} from './scoring-rules/gekisou-song-score.mjs';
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

// Additional JUST seed. Count a member's best eligible increase at its actual
// level, weighted by the fraction of the target section its window can cover.
// Full LIFE is only the seed assumption. Scoring still uses the player's replay.
function justSeed(rules,input,durationMs){
  const cache=new Map();
  const bands=new Map(rules.tables.Character.map(c=>[c._id,c._bandID]));
  return (slot,member)=>{
    const a=slot.memberCardId,b=slot.supportCardId+':'+bands.get(member._characterID);
    if(!cache.has(a)||!cache.has(b)){
      const effects=compileGekisouEffects(rules,{slots:[slot],modifiers:input.draft.modifiers},false,[3]);
      let count=0,utility=0;
      for(const e of effects){
        if(!e.active)continue;
        const r=e.definition,ms=r._activationTimeSecond*1000;
        const coverage=ms?Math.min(1,ms/durationMs):1;
        if(e.kind==='member'&&e.operator.countChannel==='just')count=Math.max(count,r._effectValue*coverage);
        if(e.kind==='support'&&(e.operator.windowExpansion||e.operator.convert))utility+=coverage;
      }
      cache.set(a,count);
      cache.set(b,utility);
    }
    return Math.round(100*(cache.get(a)+cache.get(b)));
  };
}

function focusFor(rules,input,tasks,excluded,just,row,score){
  const power=createFormationCalculator(rules);
  const resolve=createFormalSkillResolver(rules,{dynamic:true});
  const byId=rows=>new Map(rows.map(row=>[row._id,row._gekisouMissionType]));
  const members=byId(rules.tables.GekisouSkill),supports=byId(rules.tables.GekisouSupportSkill);
  const focus=tasks.map(t=>t.section).filter(Boolean);
  const song=score&&rules.tables.LiveMusic.find(m=>'music-'+m._id===row.trackId);
  const missions=song?[1,2,3].map(i=>song['_gekisouMission'+i]):[];
  const cache=new Map();
  const life=tasks.some(t=>t.kind===156);
  const maxRecovery=life?rules.tables.SupportSkillEffect.reduce((max,e)=>e._skillEffectType===3001?Math.max(e._effectValue,max):max,0):0;
  return edge=>{
    if(cache.has(edge.key))return cache.get(edge.key);
    const member=power.card(edge.member,'member'),support=power.card(edge.support,'support');
    const skills=[members.get(member._gekisouSkillID),supports.get(support._gekisouSupportSkillId01),supports.get(support._gekisouSupportSkillId02)];
    const slot={memberCardId:edge.member,supportCardId:edge.support};
    let effects,boost=0;
    try{
      effects=resolve({slots:[slot],modifiers:input.draft.modifiers})[0].supportEffects;
      if(just)boost=just(slot,member);
    }catch(error){
      if(!(error instanceof UnsupportedSkillMechanismError))throw error;
      cache.set(edge.key,null);
      excluded.set(edge.support,(excluded.get(edge.support)??0)+1);
      return null;
    }
    const recovery=effects.reduce((sum,e)=>sum+(e.type===3001&&e.active?e.value:0),0);
    // For this seed prioritize guard duration (in tenths of a second),
    // breaking ties by total recovery and then power.
    const duration=effects.find(e=>e.guardAtMost&&e.active)?.durationMs??0;
    const guard=Math.round(duration/100)*(1+5*maxRecovery)+recovery;
    const heal=recovery>0;
    const convert=tasks.filter(task=>effects.some(e=>helpsTrialJudgement(task,e))).length;
    const value=Number(life&&heal)+convert
      +skills.filter(m=>focus.includes(m)).length;
    const coverage=missions.reduce((sum,m)=>sum+skills.filter(s=>s===m).length,0);
    const stats={value,heal,boost,recovery,guard,coverage};
    cache.set(edge.key,stats);
    return stats;
  };
}

const hasScoreGoal=({mode,tasks})=>mode==='gekisou'&&tasks.some(t=>t.kind===123||t.kind===99);

async function candidates(rules,request,row,eventAdapters,pairCache){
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
    return {teams:[next],excluded:[]};
  }
  const input=resolveSearchInput(rules,next,{scope,inventory,constraints:bandId?{bandId}:{}});
  const models=await compilePairingModels(rules,input,{eventAdapters,pairCache,pairCacheKey:mode});
  const excluded=new Map();
  const just=row.justDurationMs?justSeed(rules,input,row.justDurationMs):null;
  const score=hasScoreGoal(request);
  const focus=focusFor(rules,input,tasks,excluded,just,row,score);
  const life=tasks.some(t=>t.kind===156);
  const requireHeal=allHeal&&life;
  const seeds=[];
  const priority=1+5*models.reduce((bound,m)=>m.edges.reduce((max,e)=>Math.max(max,e.weight),bound),0);
  const goals=['value','power'];
  if(score)goals.push('coverage');
  if(just)goals.push('boost');
  if(life)goals.push('recovery');
  if(life&&!requireHeal)goals.push('guard');
  for(const model of models){
    // Neither the power seed nor the mission seed may use unresolved pairs.
    const edges=model.edges.filter(edge=>{
      const info=focus(edge);
      return info&&(!requireHeal||info.heal);
    });
    const solve=createMaximumPairing({edges,requiredMembers:[model.leader]});
    for(const goal of goals){
      if(goal==='guard'&&!edges.some(edge=>focus(edge).guard>focus(edge).recovery))continue;
      const match=solve(edge=>edge.weight+(goal==='power'?0:priority*focus(edge)[goal]));
      if(match)seeds.push({goal,weight:match.weight,leader:model.leader,edges:match.edges});
    }
  }
  if(!seeds.length&&excluded.size)throw Error('部分配对的技能暂不支持，剩余卡牌无法按当前条件组队。请调整卡库或筛选条件。');
  if(!seeds.length)throw Error(requireHeal?'无法组成五张生效的恢复留影，请取消全奶或调整卡库。':'未找到支持计算的配对，请调整卡库或乐队。');
  const teams=[];
  // Keep distinct captains for the mission and power searches.
  for(const goal of goals){
    const top=seeds.filter(v=>v.goal===goal).sort((a,b)=>b.weight-a.weight).slice(0,['value','power'].includes(goal)?3:1);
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
  return {teams,excluded:[...excluded].map(([supportId,pairs])=>({supportId,pairs}))};
}

// A job has one account, formation scope, live mode and set of goals.
// Pairing depends on song bonuses, mission coverage and the JUST window.
// Only reuse the lineup search. Replay every chart with its own notes.
export function createTrialEvaluator(rules,request){
  const pairCache=new Map(),lineups=new Map();
  const music=new Map(rules.tables.LiveMusic.map(m=>['music-'+m._id,m]));
  const coverage=hasScoreGoal(request);
  return (row,chart)=>{
    const song=music.get(row.trackId);
    const key=JSON.stringify([song._musicType,song._bestMusicTagIDs,row.justDurationMs,
      coverage?[song._gekisouMission1,song._gekisouMission2,song._gekisouMission3].sort():null]);
    return evaluateTrialChart(rules,request,row,chart,{pairCache,lineups,key});
  };
}

export async function evaluateTrialChart(rules,request,row,chart,cache){
  const {mode,tasks,profile='steady'}=request;
  const estimateScore=hasScoreGoal(request);
  const eventAdapters=mode==='trial'?[createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId:tasks[0].eventId}).challengeAdapter(rules)]:[];
  let search=cache?.lineups.get(cache.key);
  if(!search){
    search=candidates(rules,request,row,eventAdapters,cache?.pairCache);
    cache?.lineups.set(cache.key,search);
  }
  const {teams,excluded}=await search;
  const players=Array.from({length:5},(_,i)=>{
    const performance=createPerformanceScenario(rules,chart,{profile,...request.custom},i);
    performance.skillOrder=performance.skillOrder.map(j=>(j+i)%5);
    if(mode==='gekisou'){
      const rank=request.sectionRank??3;
      const calc=createGekisouSongCalculator(rules,chart,{performance,scenario:{ranks:[rank,rank,rank]}});
      if(estimateScore){
        const free=createPerformanceSongCalculator(rules,chart,{performance});
        return team=>{
          const sample=calc.replaySample(team,{seed:gekisouOrderSeed(i)});
          const ordinary=free.calculate(team);
          return {...sample,freeScore:ordinary.expectedScore};
        };
      }
      return team=>calc.replaySample(team,{seed:gekisouOrderSeed(i)});
    }
    const calc=createPerformanceSongCalculator(rules,chart,{performance,eventAdapters});
    return team=>calc.calculate(team);
  });
  const results=[];
  let omitted=0;
  for(const draft of teams){
    const team={...draft,selectedSongId:row.trackId,selectedDifficulty:row.difficulty};
    try{
      const samples=players.map(play=>play(team));
      const summary=summarizeTrials(tasks,samples);
      if(estimateScore){
        const cleared=samples.filter(s=>s.performance.life>0);
        const average=key=>cleared.length?Math.round(cleared.reduce((sum,s)=>sum+s[key],0)/cleared.length):null;
        summary.reference={cleared:cleared.length,free:average('freeScore'),
          contribution:average('score'),rank:request.sectionRank??3};
      }
      results.push({team,...summary});
    }catch(error){
      if(!(error instanceof UnsupportedSkillMechanismError))throw error;
      if(request.scope==='fixed')throw Error('固定队伍含暂未支持的技能，无法可靠评估。队伍未被替换。');
      omitted++;
    }
  }
  if(!results.length)throw Error('候选含未支持技能，无法可靠评估。');
  return {row,results:results.sort(compareTrial),omitted,excluded};
}
export function compareTrial(a,b){
  const hits=b.joint-a.joint||b.passed-a.passed;
  if(hits)return hits;
  if(a.reference){
    const score=b.reference.cleared-a.reference.cleared||b.reference.contribution-a.reference.contribution;
    if(score)return score;
  }
  return a.shortfall-b.shortfall||b.margin-a.margin;
}
