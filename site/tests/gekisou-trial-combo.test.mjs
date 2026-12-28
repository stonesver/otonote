import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fixture} from './fixtures/gekisou-skill-fixture.mjs';
import {replayGekisouFrames} from '../../packages/scoring/scoring-rules/gekisou-frame-replay.mjs';
import {compileGekisouEffects, createGekisouEffectState, advanceGekisouEffects} from '../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';

const native = name => JSON.parse(readFileSync(new URL('./fixtures/gekisou-'+name+'-native.json',import.meta.url)));
function compile(skillId, level, copies=1) {
  const {rules,draft}=fixture({missions:[1,1,1],copies:0});
  draft.modifiers.growth={};
  for(let slot=0;slot<copies;slot++){
    rules.tables.MemberCard[slot]._gekisouSkillID=skillId;
    draft.modifiers.growth[draft.slots[slot].memberCardId]={gekisouSkillLevel:level};
  }
  return {rules,effects:compileGekisouEffects(rules,draft,true,[1])};
}
function compareFrames(effects,frames){
  const states=effects.map(e=>createGekisouEffectState(e));
  const handles=new Map();
  for(const [frame,row] of frames.entries()){
    const commands=[];
    const ctx={frame,timeMs:row.now,section:{combo:row.combo,history:[{timeMs:row.last}],previousLots:[]},
      dirty(){},trace(){},factor(){},count(effect,timeMs,value){
        commands.push([value>0?'add':'remove',timeMs,value]);
      },random(){assert.fail('deterministic threshold must not consume a draw');}};
    advanceGekisouEffects(states,ctx,row.life);
    const expected=row.commands.map(c=>{
      if(c.action==='add')handles.set(c.handle,c.value);
      const value=handles.get(c.handle);
      if(c.action==='remove')handles.delete(c.handle);
      return [c.action,c.timeMs,c.action==='add'?value:-value];
    });
    assert.deepEqual(commands,expected);
    assert.equal(states.filter(e=>e.executing).length,handles.size);
    assert.equal(states.reduce((n,e)=>n+(e.executing?e.definition._effectValue:0),0),row.activeBonus);
  }
  assert.equal(states.reduce((n,e)=>n+e.uses,0),frames.flatMap(r=>r.commands).filter(c=>c.action==='add').length);
}

test('single COMBO threshold follows native commands through break, cleanup and reentry',()=>{
  const rows=native('combo-threshold').rows.map((row,i)=>({...row,life:1000,now:1010+i*10,last:1009+i*10}));
  compareFrames(compile(13,5).effects,rows);
});
test('both LIFE branches match all 300 native updates, including swapped effect order',()=>{
  for(const c of native('life-combo').cases){
    const {effects}=compile(c.skillId,c.level);
    compareFrames(c.effectOrder.map(id=>effects.find(e=>e.definition._id===id)),c.frames);
  }
});
function run({rules,effects},grades,times=grades.map((_,i)=>1000+i*5),inputFrames=times){
  const events=times.map((timeMs,i)=>({id:String(i),type:1,scoreIndex:i,timeMs,inputFrame:inputFrames[i],originalJudgement:grades[i]}));
  const frames=Array.from({length:4000},(_,timeMs)=>({timeMs,deltaSeconds:.001}));
  return replayGekisouFrames(rules,{events,skillTimes:[]},[{index:1,missionType:1,startMs:1000,endMs:2000}],effects,
    {ranks:[1],frameRate:60,frames,timingOffsetMs:0},1,{trace:true,performanceInput:{judgements:events}});
}
test('COMBO +5 matches native command order and recount for simultaneous and split-frame notes',()=>{
  const compiled=compile(13,5);
  for(const c of native('combo-threshold').historyCases){
    const prefix=Array.from({length:c.prefix},(_,i)=>1000+i*5);
    const times=[...prefix,...c.previous,...c.current];
    const frames=[...prefix,...c.previous.map(()=>1200),...c.current.map(()=>1201)];
    const {states:[s],comboUpdates}=run(compiled,times.map(()=>5),times,frames);
    const prior=comboUpdates.find(u=>u.frame===1200);
    const current=comboUpdates.find(u=>u.frame===1201);
    assert.equal(prior.history[prior.length-1].combo,c.priorCombo);
    assert.deepEqual(s.countCommands.filter(cmd=>cmd.value>0),[{...c.command,channel:'combo'}]);
    assert.deepEqual(current.history.slice(c.prefix,current.length).map(h=>h.combo),c.history);
    assert.equal(s.combo,c.combo);
    assert.equal(s.maxCombo,c.maxCombo);
  }
});
test('single thresholds backdate only the triggering note and rearm on every level',()=>{
  for(const id of [12,13])for(let level=1;level<=5;level++){
    const compiled=compile(id,level,2);
    const [e]=compiled.effects;
    const threshold=e.conditions._skillTriggerConditionGroup[0].conditions[0]._conditionValues[0];
    const bonus=2*e.definition._effectValue;
    const sequence=Array(threshold).fill(5);
    const [s]=run(compiled,[...sequence,5,1,...sequence,5]).states;
    const expected=sequence.map((_,i)=>i+1+(i+1===threshold?bonus:0));
    expected.push(threshold+1+2*bonus);
    assert.deepEqual(s.comboHistory.map(h=>h.combo),[...expected,0,...expected]);
    assert.deepEqual(s.effects.map(e=>e.windows.length),[2,2]);
    assert.ok(s.effects.every(e=>!e.executing));
  }
});
test('LIFE and COMBO AND checks do not backdate; a same-frame recovery keeps one handle',()=>{
  const [s]=run(compile(18,5),[5,5,1,5,5,1,5,5],[1000,1010,1020,1020,1030,1040,1050,1060]).states;
  assert.deepEqual(s.comboHistory.map(h=>h.combo),[1,5,0,4,8,0,1,5]);
  assert.deepEqual(s.effects.flatMap(e=>e.windows.map(w=>w.startMs)),[1001,1051]);
});
