import {compilePairingModels,draftFromPairing,supportedSkillPool} from './inventory-optimizer.mjs';
import {resolveSearchInput} from './scoring-rules/formation-input.mjs';
import {createGridPairingFactory,createMaximumPairing} from './scoring-rules/maximum-pairing.mjs';
import {createFormationCalculator} from './scoring-rules/formation-power.mjs';
import {createFormalSkillResolver} from './scoring-rules/formal-skills.mjs';
import {createPerformanceSongCalculator} from './scoring-rules/formal-performance-replay.mjs';
import {prepareFormalChart} from './scoring-rules/formal-song-score.mjs';
import {compileGekisouEffects,createGekisouSongCalculator,createGekisouTeamResolver,gekisouOrderSeed} from './scoring-rules/gekisou-song-score.mjs';
import {createFrameClock,skillEndFrame} from '../../../packages/scoring/scoring-rules/formal-frame-clock.mjs';
import {createTimingJudgementResolver,createPerformanceScenario} from '../../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import {UnsupportedSkillMechanismError} from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import {createEventEfficiency} from './scoring-rules/event-efficiency.mjs';
import {createEventPipeline} from './scoring-rules/event-rules.mjs';
import {fixedTeamDraft} from './fixed-team-score.mjs';
import {summarizeTrials,taskValue} from './trial-tasks.mjs';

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
  const power=createFormationCalculator(rules);
  const cache=new Map();
  const bands=new Map(rules.tables.Character.map(c=>[c._id,c._bandID]));
  return (slot,member)=>{
    const a=slot.memberCardId,b=slot.supportCardId+':'+bands.get(member._characterID);
    if(!cache.has(a)||!cache.has(b)){
      const effects=compileGekisouEffects(rules,{slots:[slot],modifiers:input.draft.modifiers},false,[3],power);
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

function focusFor(rules,input,tasks,excluded,just,row,score,pairFeatures=new Map()){
  const power=createFormationCalculator(rules);
  const resolve=createFormalSkillResolver(rules,{dynamic:true});
  const byId=rows=>new Map(rows.map(row=>[row._id,row._gekisouMissionType]));
  const members=byId(rules.tables.GekisouSkill),supports=byId(rules.tables.GekisouSupportSkill);
  const judgement=tasks.find(t=>t.kind===157);
  const focus=tasks.map(t=>t.section).filter(Boolean);
  const song=score&&rules.tables.LiveMusic.find(m=>'music-'+m._id===row.trackId);
  const missions=song?[1,2,3].map(i=>song['_gekisouMission'+i]):[];
  const cache=new Map();
  const life=tasks.some(t=>t.kind===156);
  const maxRecovery=life?rules.tables.SupportSkillEffect.reduce((max,e)=>e._skillEffectType===3001?Math.max(e._effectValue,max):max,0):0;
  // Growth, bands and trial objectives are fixed for the whole request.
  // Reuse supported pairs across charts. Count rejected pairs separately
  // in each lineup search and apply chart-specific coverage and JUST time.
  function features(slot){
    const member=power.card(slot.memberCardId,'member'),support=power.card(slot.supportCardId,'support');
    const skills=[members.get(member._gekisouSkillID),supports.get(support._gekisouSupportSkillId01),supports.get(support._gekisouSupportSkillId02)];
    const effects=resolve({slots:[slot],modifiers:input.draft.modifiers})[0].supportEffects;
    const recovery=effects.reduce((sum,e)=>sum+(e.type===3001&&e.active?e.value:0),0);
    // For this seed prioritize guard duration (in tenths of a second),
    // breaking ties by total recovery and then power.
    const duration=effects.find(e=>e.guardAtMost&&e.active)?.durationMs??0;
    const guard=Math.round(duration/100)*(1+5*maxRecovery)+recovery;
    const heal=recovery>0;
    const convert=tasks.filter(task=>effects.some(e=>helpsTrialJudgement(task,e))).length;
    const value=Number(life&&heal)+convert
      +skills.filter(m=>focus.includes(m)).length;
    const correction=judgement?effects.reduce((n,e)=>n+(helpsTrialJudgement(judgement,e)?e.limitCount||1:0),0):0;
    return {member,skills,value,heal,recovery,guard,correction,section:skills[0],boost:0,coverage:0};
  }
  return edge=>{
    if(cache.has(edge.key))return cache.get(edge.key);
    if(!just&&!missions.length&&pairFeatures.has(edge.key))return pairFeatures.get(edge.key);
    const slot={memberCardId:edge.member,supportCardId:edge.support};
    let stats=null;
    try{
      if(!pairFeatures.has(edge.key))pairFeatures.set(edge.key,features(slot));
      const base=pairFeatures.get(edge.key);
      if(!just&&!missions.length)return base;
      const boost=just?just(slot,base.member):0;
      let coverage=0;
      for(const mission of missions)for(const skill of base.skills)if(skill===mission)coverage++;
      stats={...base,boost,coverage};
    }catch(error){
      if(!(error instanceof UnsupportedSkillMechanismError))throw error;
      excluded.set(edge.support,(excluded.get(edge.support)??0)+1);
    }
    cache.set(edge.key,stats);
    return stats;
  };
}

const hasScoreGoal=({mode,tasks})=>mode==='gekisou'&&tasks.some(t=>t.kind===123||t.kind===99);

function trialTeam(input,leader,edges){
  const team=draftFromPairing(input,leader,edges,true);
  team.modifiers={...team.modifiers};
  const ids=edges.flatMap(e=>[e.member,e.support]);
  team.modifiers.growth=Object.fromEntries(ids.filter(id=>team.modifiers.growth?.[id]).map(id=>[id,team.modifiers.growth[id]]));
  if(team.modifiers.planningResult?.actualGrowth){
    const growth=team.modifiers.planningResult.actualGrowth;
    team.modifiers.planningResult={...team.modifiers.planningResult,actualGrowth:Object.fromEntries(ids.filter(id=>growth[id]).map(id=>[id,growth[id]]))};
  }
  return team;
}

// Use the selected growth level for LUCK seeds. Only replay establishes
// how often the team enters RUSH and which bonuses actually trigger.
function luckMembers(rules,input){
  const roles=new Map();
  for(const card of rules.tables.MemberCard){
    const id='member-card-'+card._id;
    const level=input.draft.modifiers.growth?.[id]?.gekisouSkillLevel??1;
    let gauge=0,points=0;
    for(const e of rules.tables.GekisouSkillEffect){
      if(e._gekisouSkillID!==card._gekisouSkillID||e._level!==level)continue;
      if(e._skillEffectType===11001)gauge=Math.max(gauge,e._effectValue);
      if(e._skillEffectType===11002)points=Math.max(points,e._effectValue);
    }
    if(gauge||points)roles.set(id,{gauge,points});
  }
  return roles;
}

// Try a gauge multiplier and a RUSH point bonus together. Reserve three
// members covering the other requested sections, at most ten triples.
function* luckPairs(tasks,slots,{input,byLeader,focus,luck},match){
  const leader=slots[2].memberCardId;
  const edges=byLeader.get(leader);
  const members=slots.map(s=>edges.find(e=>e.member===s.memberCardId));
  const sections=members.map(e=>focus(e).section);
  // If the captain leaves, use an already evaluated captain's pairing model.
  for(let i=0;i<4;i++)for(let j=i+1;j<5;j++){
    const keep=members.filter((_,k)=>k!==i&&k!==j);
    if(tasks.some(t=>t.section&&t.section!==2&&sections.includes(t.section)&&
      !keep.some(e=>focus(e).section===t.section)))continue;
    const retained=keep.map(e=>e.member);
    const captain=retained.includes(leader)?leader:retained.find(id=>byLeader.has(id));
    if(!captain)continue;
    const pool=byLeader.get(captain);
    const available=pool.filter(e=>luck.has(e.member)&&!keep.some(k=>k.character===e.character));
    const bonus=available.filter(e=>luck.get(e.member).points).sort((a,b)=>
      luck.get(b.member).points-luck.get(a.member).points||b.weight-a.weight)[0];
    if(!bonus)continue;
    const gauges=available.filter(e=>e.character!==bonus.character&&luck.get(e.member).gauge);
    if(!gauges.length)continue;
    const strength=gauges.reduce((v,e)=>Math.max(v,luck.get(e.member).gauge),0);
    const required=[...retained,bonus.member];
    const options=pool.filter(e=>required.includes(e.member)||luck.get(e.member)?.gauge===strength);
    const pair=match(options,required);
    if(pair)yield trialTeam(input,captain,pair.edges);
  }
}

// First try support rematching and single swaps with the original captain.
function* refineTrials(initial,tasks,refinement){
  const best=initial[0];
  const {input,byLeader,focus,priority,luck}=refinement;
  const missed=tasks.filter((t,i)=>best.metrics[i].met<best.count);
  if(!missed.some(t=>t.section||t.kind===157))return;
  const ids=best.team.slots.map(s=>s.memberCardId);
  const leader=ids[2],edges=byLeader.get(leader);
  const current=edges.filter(e=>ids.includes(e.member));
  const sections=ids.map(id=>focus(current.find(e=>e.member===id)).section);
  // Prefer conversion capacity across the requested cutoff, then JUST
  // coverage, then power. Only full replays decide whether a swap helped.
  const unit=1+5*edges.reduce((max,e)=>Math.max(max,focus(e).boost),0);
  function match(pool,requiredMembers){
    const solve=createMaximumPairing({edges:pool,requiredMembers});
    return solve(e=>{
      const {correction,boost}=focus(e);
      return e.weight+priority*(correction*unit+boost);
    });
  }
  if(missed.some(t=>t.kind===157||t.kind===160)){
    yield trialTeam(input,leader,match(current,ids).edges);
  }
  for(const {section} of missed){
    if(!section)continue;
    const additions=edges.filter(e=>!ids.includes(e.member)&&focus(e).section===section);
    if(!additions.length)continue;
    for(const [i,id] of ids.entries()){
      if(id===leader)continue;
      const previous=sections[i];
      if(previous&&previous!==section&&tasks.some(t=>t.section===previous)&&
        sections.indexOf(previous)===sections.lastIndexOf(previous))continue;
      const pool=current.filter(e=>e.member!==id).concat(additions);
      const swap=match(pool,ids.filter(other=>other!==id));
      if(swap)yield trialTeam(input,leader,swap.edges);
    }
  }
  if(!luck?.size||!missed.some(t=>t.section))return;
  // If the best team already cleared LUCK, try a seed that needs it but
  // has demonstrated each other goal. Never combine results across runs.
  const index=tasks.findIndex(t=>t.section===2);
  const seed=initial.find(r=>r.metrics[index].met<r.count&&
    (r===best||r.metrics.every((m,i)=>i===index||m.met>0)));
  if(seed)yield* luckPairs(tasks,seed.team.slots,refinement,match);
}

// Use the sample with the fewest raw misses to seed support assignments.
// Its timing and skill order belong to this chart, never to the lineup cache.
function conversionSamples(rules,timeline,missions,performances,task){
  const judge=createTimingJudgementResolver(rules);
  return performances.map((p,index)=>{
    const clock=createFrameClock({frameRate:p.frameRate,frames:p.frames,phaseMs:p.framePhaseMs});
    const ranges=missions.map((type,i)=>{
      const r=timeline.gekisouRanges[i];
      return {type,start:clock.indexAt(r.startMs),end:clock.indexAt(r.endMs)};
    });
    const misses=[];
    let perfect=0;
    for(const note of p.judgements){
      const frame=note.inputFrame;
      const section=ranges.find(r=>frame>=r.start&&frame<r.end)?.type;
      const grade=note.judgement??judge({...timeline.events[note.scoreIndex],...note},{justEnabled:section===3});
      if(grade<=task.judgement)misses.push({frame,section,grade});
      if(section===3&&grade===5)perfect++;
    }
    const starts=p.skillOrder.map((_,slot)=>timeline.skillTimes[p.skillOrder.indexOf(slot)]);
    return {index,clock,misses,starts,perfect};
  }).sort((a,b)=>a.misses.length-b.misses.length);
}

// Activation follows input. Expiry is processed after the last eligible frame.
function windowHits(effect,ms,{clock,misses},skipCombo){
  const start=effect.startup?0:clock.indexAt(ms);
  const end=effect.startup?Infinity:skillEndFrame(clock,ms,effect.durationRawMs).frame;
  const hits=misses.filter(n=>n.frame>start&&n.frame<=end&&
    (!effect.startup||n.frame===1||clock.at(n.frame-1).timeMs<=effect.durationRawMs)&&
    (!skipCombo||n.section!==1)&&effect.targets.includes(n.grade));
  return Math.min(effect.limitCount||Infinity,hits.length);
}

function converterEffects(rules,input,missions,task){
  const resolve=createFormalSkillResolver(rules,{dynamic:true});
  const converters=new Map();
  return edge=>{
    // Effects depend on the pair, growth and chart, not the skill order.
    if(!converters.has(edge.key)){
      const draft={slots:[{memberCardId:edge.member,supportCardId:edge.support}],modifiers:input.draft.modifiers};
      const ordinary=resolve(draft)[0].supportEffects.filter(v=>helpsTrialJudgement(task,v));
      let combo,interval=0,expand=0;
      try{
        for(const e of missions.length?compileGekisouEffects(rules,draft,true,missions):[]){
          if(!e.active||e.kind!=='support')continue;
          const r=e.definition;
          if(e.missionType===1&&r._skillEffectType===12006&&r._effectValue>task.judgement){
            combo={limit:r._effectLimitCount||Infinity,targets:e.targets};
          }
          if(r._skillEffectType===13005)interval=e.programs._skillTriggerConditionGroup.intervals[0]?.value??0;
          if(e.operator.windowExpansion)expand+=Math.round(r._effectValue/100);
        }
      }catch(error){
        if(!(error instanceof UnsupportedSkillMechanismError))throw error;
        converters.set(edge.key,null);
        return null;
      }
      converters.set(edge.key,{ordinary,combo,interval,expand});
    }
    return converters.get(edge.key);
  };
}

function* conversionTeams(rules,timeline,mode,performances,task,results,{byLeader,input,priority},nearest){
  const song=mode==='gekisou'&&rules.tables.LiveMusic.find(m=>'music-'+m._id===timeline.trackId);
  const missions=mode==='gekisou'?[song._gekisouMission1,song._gekisouMission2,song._gekisouMission3]:[];
  const rounds=conversionSamples(rules,timeline,missions,performances,task);
  const failed=rounds.find(r=>results[0].rounds[r.index].missed.includes(task.id));
  const resolvePair=converterEffects(rules,input,missions,task);
  const seen=new Set();
  for(const result of results){
    const ids=result.team.slots.map(s=>s.memberCardId),leader=ids[2];
    const key=ids.slice().sort().join();
    if(seen.has(key))continue;
    seen.add(key);
    // The fewest raw misses and the closest post-skill miss can occur
    // in different rounds. Keep both orders for the leading lineup.
    const samples=new Set([failed]);
    if(seen.size===1){
      samples.add(rounds[0]);
      if(nearest!==undefined)samples.add(rounds.find(r=>r.index===nearest));
    }
    for(const sample of samples){
      yield* fitConverters({input,pool:byLeader.get(leader),ids,priority,resolvePair,sample});
    }
    if(seen.size===3)break;
  }
}

function* fitConverters({input,pool,ids,priority,resolvePair,sample}){
  const stats=new Map();
  for(const edge of pool){
    const slot=ids.indexOf(edge.member);
    if(slot<0)continue;
    const info=resolvePair(edge);
    if(!info)continue;
    const {ordinary,interval,expand}=info;
    const combo=info.combo?Math.min(info.combo.limit,sample.misses.filter(n=>n.section===1&&info.combo.targets.includes(n.grade)).length):0;
    const count=skip=>ordinary.reduce((n,v)=>n+windowHits(v,sample.starts[slot],sample,skip),0);
    stats.set(edge,{ordinary:ordinary.length,hits:count(false),outside:count(true),combo,interval,expand});
  }
  const edges=[...stats.keys()];
  const solve=createMaximumPairing({edges});
  const comboSupport=edges.filter(e=>stats.get(e).combo).sort((a,b)=>
    stats.get(b).combo-stats.get(a).combo||stats.get(b).ordinary-stats.get(a).ordinary||b.weight-a.weight)[0]?.support;
  const intervals=[...new Set([...stats.values()].map(v=>v.interval).filter(n=>n&&n<=sample.perfect))].sort((a,b)=>a-b);
  // Compare stacked COMBO conversion, a single converter with the earliest
  // JUST charge, and dual-purpose supports with a different charge cadence.
  const unit=1+5*Math.max(0,...edges.map(e=>stats.get(e).expand));
  for(const interval of [0,...intervals.slice(0,2)]){
    const match=solve(edge=>{
      const v=stats.get(edge);
      const useCombo=!interval||(interval===intervals[0]?edge.support===comboSupport:v.ordinary);
      const normal=(v.combo||(interval&&comboSupport))?v.outside:v.hits;
      const hits=normal+(useCombo?v.combo:0)+Number(interval>0&&interval===v.interval);
      return edge.weight+priority*(unit*hits+v.expand);
    });
    if(match)yield trialTeam(input,ids[2],match.edges);
  }
}

async function candidates(rules,request,row,eventAdapters,{pairCache,pairFeatures}={}){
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
  const pool=resolveSearchInput(rules,next,{scope,inventory,constraints:bandId?{bandId}:{}});
  const song=mode==='gekisou'&&rules.tables.LiveMusic.find(m=>'music-'+m._id===row.trackId);
  const input=supportedSkillPool(rules,pool,song?[song._gekisouMission1,song._gekisouMission2,song._gekisouMission3]:[]);
  // The trial adapter adjusts member and support values independently.
  const pairCacheKey=input.excludedSkills?[mode,input.inventory.memberCardIds,input.inventory.supportCardIds]:mode;
  const models=await compilePairingModels(rules,input,{eventAdapters,pairCache,pairCacheKey,leaderIds:input.leaderIds,eventYield:true,groupedRows:true});
  const excluded=new Map();
  const just=row.justDurationMs?justSeed(rules,input,row.justDurationMs):null;
  const score=hasScoreGoal(request);
  const focus=focusFor(rules,input,tasks,excluded,just,row,score,pairFeatures);
  const life=tasks.some(t=>t.kind===156);
  const requireHeal=allHeal&&life;
  const seeds=[];
  // A member row is shared by every captain giving it the same bonus.
  // Inspect each row once and flatten only the captain currently being solved.
  const rows=new Map();
  let maxWeight=0;
  for(const model of models)for(const row of model.rows){
    if(rows.has(row))continue;
    const features=[],edges=[];
    for(const edge of row){
      maxWeight=Math.max(maxWeight,edge.weight);
      const info=focus(edge);
      if(!info||(requireHeal&&!info.heal))continue;
      edges.push(edge);
      features.push(info);
    }
    rows.set(row,{features,edges});
  }
  const priority=1+5*maxWeight;
  const goals=['value','power'];
  if(score)goals.push('coverage');
  if(just)goals.push('boost');
  if(life)goals.push('recovery');
  if(life&&!requireHeal)goals.push('guard');
  const grid=createGridPairingFactory({compact:false});
  const costs=new Float64Array(input.inventory.memberCardIds.length*input.inventory.supportCardIds.length);
  // Each solve finishes synchronously and returns the selected edge
  // objects. Reuse the flat buffers across leaders without copying them.
  const features=[],edges=[];
  for(const model of models){
    let complete=true,count=0;
    for(const row of model.rows){
      const eligible=rows.get(row);
      if(eligible.edges.length!==row.length)complete=false;
      for(let i=0;i<eligible.edges.length;i++){
        edges[count]=eligible.edges[i];
        features[count++]=eligible.features[i];
      }
    }
    features.length=edges.length=count;
    // Keep the original tie order. Only complete, unfiltered grids share topology.
    const solve=complete?grid(edges,[model.leader],[]):
      createMaximumPairing({edges,requiredMembers:[model.leader]});
    const weights=costs.subarray(0,edges.length);
    for(const goal of goals){
      if(goal==='guard'&&!features.some(f=>f.guard>f.recovery))continue;
      if(goal!=='power')for(let i=0;i<edges.length;i++)weights[i]=edges[i].weight+priority*features[i][goal];
      const match=solve(goal==='power'?undefined:weights);
      if(match)seeds.push({goal,weight:match.weight,leader:model.leader,edges:match.edges});
    }
  }
  if(!seeds.length&&(excluded.size||input.excludedSkills))throw Error('部分配对的技能暂不支持，剩余卡牌无法按当前条件组队。请调整卡库或筛选条件。');
  if(!seeds.length)throw Error(requireHeal?'无法组成五张生效的恢复留影，请取消全奶或调整卡库。':'未找到支持计算的配对，请调整卡库或乐队。');
  const teams=[];
  // Keep distinct captains for the mission and power searches.
  for(const goal of goals){
    const top=seeds.filter(v=>v.goal===goal).sort((a,b)=>b.weight-a.weight).slice(0,['value','power'].includes(goal)?3:1);
    for(const {leader,edges} of top){
      const team=trialTeam(input,leader,edges);
      if(teams.some(t=>JSON.stringify(t.slots)===JSON.stringify(team.slots)))continue;
      teams.push(team);
    }
  }
  let refinement;
  const luck=tasks.some(t=>t.section===2)?luckMembers(rules,input):null;
  if(luck||tasks.some(t=>t.kind===157)||(tasks.length>1&&tasks.some(t=>t.section))){
    const leaders=new Set(teams.map(t=>t.slots[2].memberCardId));
    const byLeader=new Map(models.filter(m=>leaders.has(m.leader)).map(m=>[m.leader,m.rows.flatMap(row=>rows.get(row).edges)]));
    refinement={input,byLeader,focus,priority,luck};
  }
  return {teams,refinement,excludedSkills:input.excludedSkills,excluded:[...excluded].map(([supportId,pairs])=>({supportId,pairs}))};
}

function trialAdapters(rules,{mode,tasks}){
  if(mode!=='trial')return [];
  const model=createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId:tasks[0].eventId});
  return [model.challengeAdapter(rules)];
}

// A job has one account, formation scope, live mode and set of goals.
// Pairing depends on song bonuses, mission coverage and the JUST window.
// Only reuse the lineup search. Replay every chart with its own notes.
export function createTrialEvaluator(rules,request){
  const pairCache=new Map(),lineups=new Map(),pairFeatures=new Map();
  const music=new Map(rules.tables.LiveMusic.map(m=>['music-'+m._id,m]));
  const coverage=hasScoreGoal(request)||request.mode==='gekisou'&&rules.skillSemantics;
  const resolveTeam=request.mode==='gekisou'?createGekisouTeamResolver(rules):null;
  let eventAdapters,pipeline;
  return (row,chart,timeline)=>{
    // TryMusic can assign different attributes to otherwise identical
    // songs. Key lineups by the same song context used to score power.
    eventAdapters??=trialAdapters(rules,request);
    pipeline??=createEventPipeline(rules,request.mode==='trial'
      ?{id:request.tasks[0].eventId,sourceReleaseId:rules.sourceReleaseId}:null,eventAdapters);
    const song=pipeline.apply('song_context',music.get(row.trackId));
    const key=JSON.stringify([song._musicType,song._bestMusicTagIDs,row.justDurationMs,
      coverage?[song._gekisouMission1,song._gekisouMission2,song._gekisouMission3].sort():null]);
    return evaluateTrialChart(rules,request,row,chart,{pairCache,pairFeatures,lineups,key,timeline,resolveTeam,eventAdapters});
  };
}

export async function evaluateTrialChart(rules,request,row,chart,cache){
  const {mode,tasks,profile='steady'}=request;
  const estimateScore=hasScoreGoal(request);
  const eventAdapters=cache?.eventAdapters??trialAdapters(rules,request);
  let search=cache?.lineups.get(cache.key);
  if(!search)search=candidates(rules,request,row,eventAdapters,cache);
  if(cache){
    // Refinement holds thousands of edges per captain. Adjacent charts
    // reuse lineups, but a long trial must not retain a matrix per song.
    const {lineups,key}=cache;
    lineups.delete(key);
    lineups.set(key,search);
    // Gekisou score searches also retain chart-specific mission coverage
    // per pair. Keep fewer of these larger candidate sets alive.
    if(lineups.size>(estimateScore?2:4))lineups.delete(lineups.keys().next().value);
  }
  const {teams,excluded,excludedSkills,refinement}=await search;
  const timeline=cache?.timeline??prepareFormalChart(rules,{...chart,sourceReleaseId:chart.sourceReleaseId??rules.sourceReleaseId});
  const resolveTeam=mode==='gekisou'?cache?.resolveTeam??createGekisouTeamResolver(rules):null;
  const stateOnly=!tasks.some(t=>t.kind===123||t.kind===99);
  let freeBase;
  const performances=[];
  const players=Array.from({length:5},(_,i)=>{
    const performance=createPerformanceScenario(rules,chart,{profile,...request.custom},i,timeline);
    performance.skillOrder=performance.skillOrder.map(j=>(j+i)%5);
    performances.push(performance);
    if(mode==='gekisou'){
      const rank=request.sectionRank??3;
      const calc=createGekisouSongCalculator(rules,chart,{performance,timeline,resolveTeam,scenario:{ranks:[rank,rank,rank]}});
      if(estimateScore){
        // Only the whole-song free score is displayed. Share the formation
        // across rounds and skip both unused reference breakdowns.
        const free=freeBase?freeBase.withPerformance(performance):createPerformanceSongCalculator(rules,chart,{performance,_context:{timeline}});
        freeBase??=free;
        return (team,prepared)=>{
          const sample=calc.calculateTrial(team,gekisouOrderSeed(i),stateOnly);
          return {...sample,freeScore:free.calculateScore(team,prepared)};
        };
      }
      return team=>calc.calculateTrial(team,gekisouOrderSeed(i),stateOnly);
    }
    const calc=freeBase?freeBase.withPerformance(performance):createPerformanceSongCalculator(rules,chart,{performance,eventAdapters,_context:{timeline}});
    freeBase??=calc;
    return (team,prepared)=>calc.calculateSummary(team,prepared,{stateOnly});
  });
  const results=[],nearest=new Map();
  const task=tasks.find(t=>t.kind===157);
  let omitted=0;
  function playDraft(draft){
    const team={...draft,selectedSongId:row.trackId,selectedDifficulty:row.difficulty};
    try{
      const prepared=freeBase?.prepare(team);
      const samples=players.map(play=>play(team,prepared));
      const summary=summarizeTrials(tasks,samples);
      if(estimateScore){
        const cleared=samples.filter(s=>s.performance.life>0);
        const average=key=>cleared.length?Math.round(cleared.reduce((sum,s)=>sum+s[key],0)/cleared.length):null;
        summary.reference={cleared:cleared.length,free:average('freeScore'),
          contribution:average('score'),rank:request.sectionRank??3};
      }
      if(task&&refinement&&!summary.joint){
        let minimum=Infinity;
        summary.rounds.forEach((r,i)=>{
          if(!r.cleared||r.missed.length!==1||r.missed[0]!==task.id)return;
          const count=taskValue(task,samples[i]);
          if(count<minimum){minimum=count;nearest.set(team,i);}
        });
      }
      results.push({team,...summary});
    }catch(error){
      if(!(error instanceof UnsupportedSkillMechanismError))throw error;
      if(request.scope==='fixed')throw Error('固定队伍含暂未支持的技能，无法可靠评估。队伍未被替换。');
      omitted++;
    }
  }
  teams.forEach(playDraft);
  if(!results.length)throw Error('候选含未支持技能，无法可靠评估。');
  function tryTeams(drafts){
    for(const draft of drafts){
      if(results.some(r=>JSON.stringify(r.team.slots)===JSON.stringify(draft.slots)))continue;
      playDraft(draft);
      if(results.at(-1).joint===players.length)break;
    }
  }
  if(refinement){
    const initial=results.slice().sort(compareSeeds);
    if(initial[0].joint<players.length)tryTeams(refineTrials(initial,tasks,refinement));
    if(task){
      const ranked=results.slice().sort(compareSeeds);
      if(ranked[0].rounds.some(r=>r.missed.includes(task.id))){
        tryTeams(conversionTeams(rules,timeline,mode,performances,task,ranked,refinement,nearest.get(ranked[0].team)));
      }
    }
  }
  return {row,results:results.sort(compareTrial),omitted,excluded,excludedSkills};
}
// Keep the original search seeds stable. A near miss is a final ranking
// tie-breaker, not a reason to remove a score or section seed.
function compareSeeds(a,b){
  return compareTrial(a,b,false);
}
export function compareTrial(a,b,final=true){
  const hits=b.joint-a.joint||b.passed-a.passed;
  if(hits)return hits;
  if(final&&!a.joint&&a.closestShortfall!==b.closestShortfall)return a.closestShortfall-b.closestShortfall;
  if(a.reference){
    const score=b.reference.cleared-a.reference.cleared||b.reference.contribution-a.reference.contribution;
    if(score)return score;
  }
  return a.shortfall-b.shortfall||b.margin-a.margin;
}
