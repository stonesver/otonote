import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {optimizeChallenge,createChallengeSearchSession} from '../src/lib/challenge-optimizer.mjs';
import {createTeamDraft} from '../src/lib/team-draft.mjs';
import {createEventEfficiency} from '../../packages/scoring/scoring-rules/event-efficiency.mjs';
import {createFormationCalculator} from '../../packages/scoring/scoring-rules/formation-power.mjs';
import {createEventTeamScoreUpper} from '../src/lib/event-yield-refinement.mjs';
import {createFormalSongCalculator} from '../../packages/scoring/scoring-rules/formal-song-score.mjs';
import {createFormalSkillResolver} from '../../packages/scoring/scoring-rules/formal-skills.mjs';
import {createMixedBandCheck,createOrdinaryScoreBound} from '../../packages/scoring/scoring-rules/ordinary-score-bound.mjs';
import {maximumPairing,partitionPairing} from '../../packages/scoring/scoring-rules/maximum-pairing.mjs';
import {compilePairingModels,draftFromPairing,optimizeInventory} from '../src/lib/inventory-optimizer.mjs';
import {resolveSearchInput} from '../../packages/scoring/scoring-rules/formation-input.mjs';
import {createBonusConstrainedScoreEnvelopeBound} from '../../packages/scoring/scoring-rules/bonus-constrained-score-bound.mjs';
import {calculateFormalNoteCore} from '../../packages/scoring/scoring-rules/formal-note-core.mjs';

export function fixture(seed=1) {
  const rules=JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json',import.meta.url)));
  const chart={id:'music-chart-10003803',trackId:'music-100038',difficulty:'expert',sourceReleaseId:rules.sourceReleaseId,
    bpmEvents:[{tick:0,bpm:125}],skillTimings:[1,2,3,4,5],feverRanges:[],
    notes:Array.from({length:16},(_,i)=>({id:String(i),type:'tap',tick:i*449+1}))};
  rules.tables.Event=[{_id:1,_eventType:1}];
  rules.tables.ChallengeMusic=[{_eventId:1,_liveMusicId:100038,_musicType:2,_gekisouMission1:0,_gekisouMission2:0,_gekisouMission3:0}];
  rules.tables.EventEffect=[];
  const template=rules.tables.LiveSkillEffect.find(e=>e._liveSkillID===1&&e._level===1);
  for(let i=1;i<=6;i++){
    const id=900000+i;
    rules.tables.MemberCard.find(m=>m._id===i)._liveSkillID=id;
    rules.tables.LiveSkillEffect.push({...template,_id:id,_liveSkillID:id,_effectValue:(seed*1711+i*2333)%18000,
      _activationTimeSecond:.021+i*.717,_skillConditionGroup:0});
  }
  const draft=createTeamDraft({selectedSongId:chart.trackId,selectedDifficulty:chart.difficulty,
    slots:[1,2,3,4,5].map(i=>({memberCardId:`member-card-${i}`,supportCardId:`support-card-${i}`}))});
  const inventory={memberCardIds:[1,2,3,4,5,6].map(i=>`member-card-${i}`),supportCardIds:draft.slots.map(s=>s.supportCardId),growth:{}};
  for(const id of inventory.memberCardIds)inventory.growth[id]={level:1,rank:1,awake:1,skillLevel:1,gekisouSkillLevel:1};
  for(const id of inventory.supportCardIds)inventory.growth[id]={level:1,rank:1};
  if(seed===2){
    rules.tables.MemberCard.find(m=>m._id===6)._characterID=1;
    for(const [i,id] of inventory.memberCardIds.entries())Object.assign(inventory.growth[id],{level:3+i*2,rank:1+i%3,awake:1+i%2});
    for(const [i,id] of inventory.supportCardIds.entries())Object.assign(inventory.growth[id],{level:2+i,rank:1+i%3});
    rules.tables.EventEffect=[{_id:1,_eventId:1,_resourceTypeConstraint:2,_eventBonusType:2,_memberCardId:6,
      ...Object.fromEntries([1,2,3,4,5].map(rank=>[`_rank${rank}EffectValue`,rank*1000]))}];
  }
  draft.modifiers.growth=structuredClone(inventory.growth);
  return {rules,chart,draft,inventory,eventId:1,yieldControl:async()=>{}};
}
function* permutations(a){if(!a.length){yield [];return;}for(let i=0;i<a.length;i++)for(const tail of permutations(a.filter((_,j)=>j!==i)))yield [a[i],...tail];}

test('best-only challenge certificate does not certify reference alternatives',async()=>{
  const input=fixture();input.inventory.memberCardIds.pop();
  const result=await optimizeChallenge({...input,maxEvaluations:0});
  assert.equal(result.certifiedSearch.proofTarget,'best');
  assert.equal(result.certifiedSearch.bestProven,true);
  assert.equal(result.certifiedSearch.certifiedCount,1);
  assert.equal(result.certifiedSearch.topNComplete,false);
  assert.equal(result.certifiedSearch.optimalityGap,0);
});

test('chunked pause and continuation retain every unresolved branch and immutable job inputs',async()=>{
  const input=fixture(2),original=structuredClone(input.draft);let paused=false;
  const session=createChallengeSearchSession({...input,maxEvaluations:1,shouldPause:()=>paused});
  const full=await optimizeChallenge({...input,maxEvaluations:0});
  let result=await session.run();const initialExpanded=result.certifiedSearch.expanded;
  // A UI may edit its live draft; a retained session owns its original input.
  input.draft.modifiers.tgwCardRank=21;
  result.results[0].value=Number.MAX_SAFE_INTEGER;
  paused=true;
  const stopped=await session.run();
  assert.equal(stopped.certifiedSearch.expanded,initialExpanded);
  assert.ok(stopped.results[0].value<Number.MAX_SAFE_INTEGER,'returned snapshots cannot change the incumbent');
  result=stopped;
  paused=false;
  for(let i=0;i<2000&&!result.certifiedSearch.bestProven;i++)result=await session.run();
  assert.equal(result.certifiedSearch.bestProven,true);
  assert.equal(result.results[0].value,full.results[0].value);
  assert.deepEqual(result.results[0].draft.modifiers,full.results[0].draft.modifiers);
  assert.equal(original.modifiers.tgwCardRank,undefined);
});

test('power-linear coefficients cover native int32 powers and fractional score factors',()=>{
  const {rules,chart}=fixture(),song=createFormalSongCalculator(rules,chart),coefficients=song.powerLinearUpperBound();
  const setting=key=>Number(rules.tables.LiveSettings.find(r=>r._key===key)._value);
  const judgement=rules.tables.LiveJudgementParameter.find(r=>r._noteSimulateJudgement===5)._scorePercent;
  for(const power of [1,3,127,65535,1048577,16777215,16777217,0x7fffffff])for(const factor of [.00001,.49999,1,1.000001,2.17]){
    for(const [i,event] of song.timeline.events.entries()){
      if(coefficients[i]*power*factor>=0x7ffff000)continue; // Native scoring rejects overflowing note scores.
      const score=calculateFormalNoteCore({totalPower:power,scoreAdjustmentFactor:setting('note_score_adjustment_factor'),
        musicScoreLevelFactor:song.timeline.difficultyFactor,noteFactorPercent:event.weight,judgementFactorPercent:judgement,
        comboBonusFactor:event.comboFactor,scoreUpFactor:factor,luckScoreFactorPercent:100,
        convertedNoteCount:song.timeline.convertedNoteCount,eventBonusFactor:1,lifeOnusFactor:1,assistModeNoteScoreFactor:1,currentLife:1000}).score;
      assert.ok(coefficients[i]*power*factor>=score,`${power} ${factor} ${i}`);
    }
  }
});

test('joint power/skill bounds dominate independent exhaustive teams in every tested partition',async()=>{
  for(const seed of [1,2]){
    const f=fixture(seed),model=createEventEfficiency({tables:f.rules.tables,sourceReleaseId:f.rules.sourceReleaseId,eventId:1});
    f.draft.modifiers.event={id:1,sourceReleaseId:f.rules.sourceReleaseId};
    const eventAdapters=[model.challengeAdapter(f.rules)],input=resolveSearchInput(f.rules,f.draft,{scope:'owned',inventory:f.inventory});
    const song=createFormalSongCalculator(f.rules,f.chart,{eventAdapters}),resolver=createFormalSkillResolver(f.rules),pairs=new Map();
    for(const m of input.inventory.memberCardIds)for(const s of input.inventory.supportCardIds)pairs.set(`${m}|${s}`,resolver({slots:[{memberCardId:m,supportCardId:s}],modifiers:input.draft.modifiers})[0]);
    const models=await compilePairingModels(f.rules,input,{eventAdapters}),maxima={maximumScore:0,expectedScore:0};
    for(const model of models){
      const root={leader:model.leader,required:[],forbidden:[]},solution=maximumPairing({edges:model.edges,requiredMembers:[model.leader]});
      const rows=[];
      for(const omitted of input.inventory.memberCardIds.filter(m=>m!==model.leader)){
        const members=input.inventory.memberCardIds.filter(m=>m!==omitted);
        if(new Set(members.map(m=>f.rules.tables.MemberCard.find(r=>`member-card-${r._id}`===m)._characterID)).size!==5)continue;
        for(const order of permutations(input.inventory.supportCardIds)){
          const edges=members.map((m,i)=>model.edges.find(e=>e.member===m&&e.support===order[i]));
          const d=draftFromPairing(input,model.leader,edges),scores=song.calculate(d),keys=edges.map(e=>e.key);
          rows.push({keys,scores});for(const metric of Object.keys(maxima))maxima[metric]=Math.max(maxima[metric],scores[metric]);
        }
      }
      for(const metric of Object.keys(maxima)){
        const bound=createOrdinaryScoreBound({song,pairSkills:pairs,legacyFactor:10,input,metric,jointPowerBound:true,bonusConstraintBound:true});
        for(const state of [root,...partitionPairing(root,solution)]){
          const solved=maximumPairing({edges:model.edges,required:state.required,forbidden:state.forbidden,requiredMembers:[model.leader]});
          if(!solved)continue;
          const exact=Math.max(...rows.filter(r=>state.required.every(k=>r.keys.includes(k))&&state.forbidden.every(k=>!r.keys.includes(k))).map(r=>r.scores[metric]));
          assert.ok(bound(state,model,solved,()=>draftFromPairing(input,model.leader,solved.edges))>=exact,`${seed} ${model.leader} ${metric}`);
          const conditionalExact=Math.max(0,...rows.filter(r=>state.required.every(k=>r.keys.includes(k))&&state.forbidden.every(k=>!r.keys.includes(k))&&r.keys.some(k=>k.startsWith('member-card-6|'))).map(r=>r.scores[metric]));
          const conditionalUpper=bound.withMinimumBonus(state,model,solved,()=>draftFromPairing(input,model.leader,solved.edges),e=>e.member==='member-card-6'?100:0,100);
          assert.ok(conditionalUpper>=conditionalExact,`conditional native score: ${seed} ${model.leader} ${metric}`);
          const normalized=bound.normalizedPowerEnvelope(exact+1);
          assert.ok(normalized);assert.equal(bound.normalizedPowerEnvelope(0),null);
          const ratioBound=createBonusConstrainedScoreEnvelopeBound({...normalized,integerScore:false});
          const available=model.edges.filter(e=>!state.forbidden.includes(e.key));
          const normalizedUpper=ratioBound(available,solved.edges.filter(e=>state.required.includes(e.key)),model.leader,solved,0,e=>e.member==='member-card-6'?100:0,100);
          assert.ok(normalizedUpper>=conditionalExact/(exact+1),`normalized native score: ${seed} ${model.leader} ${metric}`);
          for(const cutoff of [exact-1,exact,Infinity]){
            const upper=bound.withCutoff(state,model,solved,()=>draftFromPairing(input,model.leader,solved.edges),cutoff);
            assert.ok(upper>=exact,`cutoff ${cutoff}: ${seed} ${model.leader} ${metric}`);
          }
        }
      }
    }
    for(const [objective,metric] of [['maximum_song_score','maximumScore'],['expected_song_score','expectedScore']]){
      const r=await optimizeChallenge({...f,objective,maxEvaluations:0});
      assert.equal(r.results[0].value,maxima[metric]);assert.equal(r.certifiedSearch.bestProven,true);
    }
  }
});


test('safe joint cutoff avoids native per-note bounds and remains valid with all pairs locked',async()=>{
  const f=fixture(2),event=createEventEfficiency({tables:f.rules.tables,sourceReleaseId:f.rules.sourceReleaseId,eventId:1});
  f.draft.modifiers.event={id:1,sourceReleaseId:f.rules.sourceReleaseId};
  const eventAdapters=[event.challengeAdapter(f.rules)],input=resolveSearchInput(f.rules,f.draft,{scope:'owned',inventory:f.inventory});
  const original=createFormalSongCalculator(f.rules,f.chart,{eventAdapters});
  let nativeBounds=0;
  const song={...original,upperBound(...args){nativeBounds++;return original.upperBound(...args);}};
  const resolver=createFormalSkillResolver(f.rules),pairSkills=new Map();
  for(const m of input.inventory.memberCardIds)for(const s of input.inventory.supportCardIds)
    pairSkills.set(`${m}|${s}`,resolver({slots:[{memberCardId:m,supportCardId:s}],modifiers:input.draft.modifiers})[0]);
  const [model]=await compilePairingModels(f.rules,input,{eventAdapters});
  const solution=maximumPairing({edges:model.edges,requiredMembers:[model.leader]});
  const draft=()=>draftFromPairing(input,model.leader,solution.edges);
  for(const metric of ['maximumScore','expectedScore','minimumScore']){
    const bound=createOrdinaryScoreBound({song,pairSkills,legacyFactor:10,input,metric,jointPowerBound:true,bonusConstraintBound:true});
    const state={leader:model.leader,required:solution.edges.map(e=>e.key),forbidden:[]};
    const before=nativeBounds,early=bound.withCutoff(state,model,solution,draft,Infinity);
    assert.ok(Number.isFinite(early));
    assert.equal(nativeBounds,before,'joint proof does not need native per-note bounds');
    const full=bound(state,model,solution,draft);
    assert.ok(nativeBounds>before);
    assert.ok(early>=full);
    assert.ok(full>=song.calculate(draft())[metric]);
    assert.equal(bound.withCutoff(state,model,solution,draft,-Infinity),full);
  }
});

test('card-domain challenge search matches a native oracle with optional members and supports',async()=>{
 const f=fixture(2);f.chart.notes=f.chart.notes.slice(0,6);
 f.inventory.supportCardIds.push('support-card-6');
 f.inventory.growth['support-card-6']={level:7,rank:2};
 f.draft.modifiers.growth=structuredClone(f.inventory.growth);
 const event=createEventEfficiency({tables:f.rules.tables,sourceReleaseId:f.rules.sourceReleaseId,eventId:1});
 const base=structuredClone(f.draft);base.modifiers.event={id:1,sourceReleaseId:f.rules.sourceReleaseId};
 const song=createFormalSongCalculator(f.rules,f.chart,{eventAdapters:[event.challengeAdapter(f.rules)]});
 const character=new Map(f.rules.tables.MemberCard.map(r=>[`member-card-${r._id}`,r._characterID]));
 const maxima={maximumScore:0,expectedScore:0};let count=0;
 for(const omitted of f.inventory.memberCardIds){
  const members=f.inventory.memberCardIds.filter(id=>id!==omitted);
  if(new Set(members.map(id=>character.get(id))).size!==5)continue;
  for(const leader of members){
   const ordered=members.filter(id=>id!==leader);ordered.splice(2,0,leader);
   for(const supports of permutations(f.inventory.supportCardIds)){
    const draft={...base,slots:ordered.map((memberCardId,i)=>({memberCardId,supportCardId:supports[i]}))};
    const score=song.calculate(draft);count++;
    for(const metric of Object.keys(maxima))maxima[metric]=Math.max(maxima[metric],score[metric]);
   }
  }
 }
 assert.ok(count>=7200);
 for(const [objective,metric] of [['maximum_song_score','maximumScore'],['expected_song_score','expectedScore']]){
  const progress=[];
  const result=await optimizeChallenge({...f,objective,maxEvaluations:0,onProgress:p=>{
    if(p.phase==='practical-result'||p.phase==='event-exact')progress.push(p.bestCandidate);
  }});
  assert.equal(result.certifiedSearch.bestProven,true);assert.equal(result.results[0].value,maxima[metric]);
  assert.ok(progress.length);
  for(const [i,row] of progress.entries()){
    assert.equal(row.orderCount,120);
    assert.equal(row.value,row[metric]);
    if(i)assert.ok(row.value>=progress[i-1].value);
  }
  for(const [i,row] of result.results.entries()){
    if(i)assert.ok(row.value<=result.results[i-1].value);
    assert.deepEqual(row.draft.modifiers.growth,f.inventory.growth);
    const replay=song.calculate(row.draft);
    assert.equal(row.value,replay[metric]);
    assert.equal(row.expectedScore,replay.expectedScore);
    assert.equal(row.maximumScore,replay.maximumScore);
    assert.equal(row.minimumScore,replay.minimumScore);
    assert.deepEqual(row.bestOrder,replay.bestOrder);
  }
  const session=createChallengeSearchSession({...f,objective,maxEvaluations:1});
  let paused=await session.run();
  for(let i=0;i<2000&&!paused.certifiedSearch.bestProven;i++)paused=await session.run();
  assert.equal(paused.certifiedSearch.bestProven,true);assert.equal(paused.results[0].value,maxima[metric]);
 }
});

test('full catalog proof avoids spending its chunk budget on near-identical pairings',async()=>{
 const f=fixture();
 const original=JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json',import.meta.url)));
 for(const member of f.rules.tables.MemberCard)member._liveSkillID=original.tables.MemberCard.find(r=>r._id===member._id)._liveSkillID;
 const result=await optimizeChallenge({...f,scope:'reference',inventory:undefined,maxEvaluations:1000});
 assert.equal(result.certifiedSearch.bestProven,true,JSON.stringify(result.certifiedSearch));
});

test('conditional leader uses the attainable member count before enumerating supports',async()=>{
 const f=fixture(), {rules,chart,draft,inventory}=f, t=rules.tables;
 inventory.memberCardIds.pop();
 inventory.supportCardIds.push('support-card-6');
 inventory.growth['support-card-6']={level:7,rank:2};
 t.MemberCard.forEach(row=>row._cardType=row._id===1?2:1);
 t.SkillTarget.push({_id:990,_skillTargetType:3,_cardType:2});
 t.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3000,_conditionValues:[1],_conditionTargetIDs:[990],_maxCumulativeCount:2});
 t.MemberCard.find(row=>row._id===3)._leaderSkillID=991;
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1501,_effectValue:5000,
   _skillConditionGroup:0,_skillCumulativeConditionID:991,_skillTargetIDs:[]});
 const event=createEventEfficiency({tables:t,sourceReleaseId:rules.sourceReleaseId,eventId:1});
 const song=createFormalSongCalculator(rules,chart,{eventAdapters:[event.challengeAdapter(rules)]});
 const modifiers={growth:inventory.growth,event:{id:1,sourceReleaseId:rules.sourceReleaseId}};
 const formation=createFormationCalculator(rules,{eventAdapters:[event.challengeAdapter(rules)]});
 const pairPower=createEventTeamScoreUpper({teamScoreUpper:power=>power},formation,{...draft,modifiers});
 const maxima={maximumScore:0,expectedScore:0};
 for(const supports of permutations(inventory.supportCardIds)){
  const slots=draft.slots.map((slot,i)=>({...slot,supportCardId:supports[i]}));
  const score=song.calculate({...draft,slots,modifiers});
  assert.equal(pairPower({...draft,slots,modifiers}),score.power);
  for(const metric of Object.keys(maxima))maxima[metric]=Math.max(maxima[metric],score[metric]);
 }
 for(const [objective,metric] of [['maximum_song_score','maximumScore'],['expected_song_score','expectedScore']]){
  const result=await optimizeChallenge({...f,objective,constraints:{leaderId:'member-card-3'},maxEvaluations:100});
  assert.equal(result.certifiedSearch.bestProven,true,JSON.stringify(result.certifiedSearch));
  assert.equal(result.results[0].value,maxima[metric]);
 }
});

test('other-bandmate count excludes the leader but all five slots can benefit',()=>{
 const {rules,draft}=fixture(),t=rules.tables;
 t.MemberCard.find(m=>m._id===3)._leaderSkillID=991;
 const count={_id:991,_skillCumulativeConditionType:3001,_conditionValues:[1],_conditionTargetIDs:[3],_maxCumulativeCount:4};
 t.SkillCumulativeCondition.push(count);
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1500,_effectValue:725,
   _skillConditionGroup:0,_skillCumulativeConditionID:991,_skillTargetIDs:[]},
   {_id:992,_leaderSkillID:991,_level:1,_skillEffectType:1000,_effectValue:700,
   _skillConditionGroup:0,_skillCumulativeConditionID:0,_skillTargetIDs:[9]});
 const power=createFormationCalculator(rules);
 for(let n=0;n<=4;n++){
  for(const [index,id] of [1,2,4,5].entries())t.Character.find(c=>c._id===id)._bandID=index<n?1:2;
  const exact=power.calculate(draft);
  for(const [i,slot] of exact.slots.entries()){
   const attribute=i===2?700:0;
   assert.deepEqual(slot.ratesBP.leader,Array(3).fill(725*n+attribute));
   assert.deepEqual(power.calculateSlotUpperBound(draft,i).ratesBP.leader,Array(3).fill(725*4+attribute));
  }
  assert.equal(createEventTeamScoreUpper({teamScoreUpper:p=>p},power,draft)(draft),exact.total.total);
  // Every partial roster must still cover this completion. In particular,
  // an optional off-band member leaves one fewer vacancy on its own row.
  const ids = draft.slots.map(slot => slot.memberCardId);
  const adjust = power.leaderAdjustment(draft, ids[2]);
  const order = [2, 4, 1, 3, 0].map(i => ids[i]);
  for (let size = 1; size <= 5; size++) {
    const correction = adjust(order.slice(0, size));
    for (const [i, id] of ids.entries()) {
      const upper = power.calculateSlotUpperBound(draft, i).total.total + correction(id);
      assert.ok(upper >= exact.slots[i].total.total);
      if (size === 5 || i === 0 && size === 4) assert.equal(upper, exact.slots[i].total.total);
    }
  }
  if (n === 0) assert.ok(adjust([ids[2]])(ids[0]) < 0);
 }
 count._conditionTargetIDs=[9];
 assert.throws(()=>power.calculate(draft),/Unsupported leader cumulative/);
 count._conditionTargetIDs=[3];count._maxCumulativeCount=5;
 assert.throws(()=>power.calculate(draft),/Unsupported leader cumulative/);
});

test('pure and mixed boosts cannot stack, but distinct band conditions can',()=>{
 const {rules,draft,chart}=fixture(),t=rules.tables;
 t.MemberCard[0]._liveSkillID=991;
 for(const [id,positive] of [[991,true],[992,false]]){
  t.SkillCondition.push({_id:id,_conditionType:3001,_conditionValues:[],_conditionTargetIDs:[3],_isPositive:positive});
  t.SkillConditionSet.push({_id:id,_group:id,_conditionIds:[id]});
  t.LiveSkillEffect.push({...t.LiveSkillEffect[0],_id:id,_liveSkillID:991,_skillConditionGroup:id,_effectValue:positive?12000:6000});
 }
 const song=createFormalSongCalculator(rules,chart);
 const edges=draft.slots.map(({memberCardId:member,supportCardId:support})=>({member,support,key:member+'|'+support}));
 const profiles=()=>{
  const resolve=createFormalSkillResolver(rules);
  return new Map(edges.map((e,i)=>[e.key,resolve({...draft,slots:[draft.slots[i]]})[0]]));
 };
 const upper=(pairSkills,mixedBand=false)=>createOrdinaryScoreBound({song,pairSkills,mixedBand,
  input:{draft},metric:'maximumScore',bonusConstraintBound:true}).teamScoreUpper(100000,edges);
 const pairs=profiles(),isMixed=createMixedBandCheck(rules,pairs);
 assert.equal(isMixed(['member-card-1']),false);
 assert.equal(isMixed(['member-card-6']),true);
 const both=upper(pairs),mixed=upper(pairs,true);
 assert.ok(mixed<both);
 // A pure band 1 team now qualifies for both boosts.
 t.SkillCondition.at(-1)._conditionTargetIDs=[4];
 assert.ok(upper(profiles())>both);
 t.SkillCondition.at(-1)._isPositive=true;
 const twoBands=createMixedBandCheck(rules,profiles());
 assert.equal(twoBands(['member-card-6']),false);
 assert.equal(twoBands(['member-card-1','member-card-6']),true);
});

test('ordinary and challenge searches resolve mixed bands on the final roster and bound either skill branch',async()=>{
 const f=fixture(),{rules,draft,inventory,chart}=f,t=rules.tables;
 t.LiveMusic.find(m=>m._id===100038)._bandIDs=[1];
 t.MemberCard.find(m=>m._id===3)._leaderSkillID=991;
 t.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3001,_conditionValues:[1],_conditionTargetIDs:[3],_maxCumulativeCount:4});
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1500,_effectValue:650,
   _skillConditionGroup:0,_skillCumulativeConditionID:991,_skillTargetIDs:[]});
 // A stronger mixed branch catches optimistic single-pair assumptions.
 for(const [id,type,positive] of [[991,3001,true],[992,3001,false],[993,4013,true]]){
  t.SkillCondition.push({_id:id,_conditionType:type,_conditionValues:[],_conditionTargetIDs:[3],_isPositive:positive});
  t.SkillConditionSet.push({_id:id,_group:id,_conditionIds:[id]});
 }
 t.MemberCard.find(m=>m._id===3)._liveSkillID=991;
 for(const id of [991,992])t.LiveSkillEffect.push({...t.LiveSkillEffect[0],_id:id,_liveSkillID:991,
  _skillConditionGroup:id,_effectValue:id===991?1000:30000});
 t.SupportCard.find(s=>s._id===3)._supportSkillId01=993;
 t.SupportSkillEffect.push({...t.SupportSkillEffect[0],_id:993,_supportSkillID:993,_skillConditionGroup:993,_effectValue:1800});
 const constraints={leaderId:'member-card-3',lockedPairs:draft.slots.slice(0,4)};
 const options={...f,scope:'owned',constraints,objective:'maximum_song_score',topN:1,maxEvaluations:0};
 const event=createEventEfficiency({tables:t,sourceReleaseId:rules.sourceReleaseId,eventId:1});
 for(const challenge of [false,true]){
  const song=createFormalSongCalculator(rules,chart,{eventAdapters:challenge?[event.challengeAdapter(rules)]:[]});
  const scores=inventory.memberCardIds.slice(4).map(id=>{
   const d=structuredClone(draft);d.slots[4].memberCardId=id;
   if(challenge)d.modifiers.event={id:1,sourceReleaseId:rules.sourceReleaseId};
   return song.calculate(d).maximumScore;
  });
  assert.ok(scores[1]>scores[0]);
  const result=await (challenge?optimizeChallenge(options):optimizeInventory(options));
  assert.ok(challenge?result.certifiedSearch.bestProven:result.topNComplete);
  assert.equal(result.results[0].value,Math.max(...scores));
 }
});

test('a conditional leader conflicting with a required character cannot invalidate other leaders',async()=>{
 const f=fixture(2),t=f.rules.tables;
 f.inventory.growth['member-card-6'].rank=1;
 t.MemberCard.find(row=>row._id===6)._leaderSkillID=991;
 t.SkillCumulativeCondition.push({_id:991,_skillCumulativeConditionType:3000,_conditionValues:[1],_conditionTargetIDs:[3],_maxCumulativeCount:2});
 t.LeaderSkillEffect.push({_id:991,_leaderSkillID:991,_level:1,_skillEffectType:1501,_effectValue:2400,
   _skillConditionGroup:0,_skillCumulativeConditionID:991,_skillTargetIDs:[]});
 const constraints={requiredMemberIds:f.inventory.memberCardIds.slice(0,4)};
 const result=await optimizeChallenge({...f,constraints,maxEvaluations:0});
 assert.equal(result.certifiedSearch.bestProven,true);
 assert.ok(result.results.every(row=>row.draft.slots.every(s=>s.memberCardId!=='member-card-6')));
});

test('required supports with uneven growth keep a valid score bound even across locked or excluded pairs',async()=>{
  const f=fixture(2),{rules,chart,draft,inventory}=f;
  inventory.memberCardIds.pop();
  inventory.supportCardIds.push('support-card-6');
  inventory.growth['support-card-6']={level:7,rank:2};
  draft.modifiers.growth=inventory.growth;
  draft.modifiers.event={id:1,sourceReleaseId:rules.sourceReleaseId};
  const event=createEventEfficiency({tables:rules.tables,sourceReleaseId:rules.sourceReleaseId,eventId:1});
  const eventAdapters=[event.challengeAdapter(rules)],leader=draft.slots[2].memberCardId;
  const input=resolveSearchInput(rules,draft,{scope:'owned',inventory});
  const [model]=await compilePairingModels(rules,input,{eventAdapters,leaderIds:[leader]});
  const song=createFormalSongCalculator(rules,chart,{eventAdapters}),resolve=createFormalSkillResolver(rules);
  const pairSkills=new Map(model.edges.map(({key,member,support})=>[key,
    resolve({slots:[{memberCardId:member,supportCardId:support}],modifiers:draft.modifiers})[0]]));
  const all=[];
  for(const order of permutations(inventory.supportCardIds)){
    const slots=draft.slots.map((slot,i)=>({...slot,supportCardId:order[i]}));
    all.push({score:song.calculate({...draft,slots}),supports:order.slice(0,5),
      keys:slots.map(s=>s.memberCardId+'|'+s.supportCardId)});
  }
  for(const metric of ['expectedScore','maximumScore']){
    const bound=createOrdinaryScoreBound({song,pairSkills,input,metric,legacyFactor:10,jointPowerBound:true});
    for(const count of [1,3,5])for(const locked of [true,false]){
      const supportRequired=inventory.supportCardIds.slice(0,count);
      const required=locked?[all[0].keys[0]]:[],forbidden=locked?[all[0].keys[1]]:[];
      const state={leader,required,forbidden,supportRequired};
      const solution=maximumPairing({edges:model.edges,required,forbidden,requiredMembers:[leader],requiredSupports:supportRequired});
      const legal=all.filter(r=>supportRequired.every(s=>r.supports.includes(s))&&
        required.every(k=>r.keys.includes(k))&&!forbidden.some(k=>r.keys.includes(k)));
      const best=Math.max(...legal.map(r=>r.score[metric]));
      assert.ok(best>0);
      const value=cutoff=>bound.withCutoff(state,model,solution,()=>draftFromPairing(input,leader,solution.edges),cutoff);
      assert.ok(value(best)>=best);
      assert.equal(value(best-1),value(-Infinity),'a surviving partition retains its original priority');
      // Now fix the five members and compare the two-mask DP against
      // every legal support injection. The witness must itself be feasible.
      let pairing;
      const fixed = {...state, memberRequired:inventory.memberCardIds};
      const upper = bound.withCutoff(fixed,model,solution,()=>draftFromPairing(input,leader,solution.edges),
        best-1, result => { pairing = result; });
      assert.ok(upper >= best);
      const keys = pairing.edges.map(e => e.key);
      assert.deepEqual(keys, [...keys].sort((a,b) => a.localeCompare(b)));
      assert.ok(legal.some(row => row.keys.every(key => keys.includes(key))));
      assert.equal(pairing.weight, pairing.edges.reduce((sum,e) => sum + e.weight, 0));
    }
  }
});
