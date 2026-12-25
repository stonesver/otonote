import { createOrdinarySkillLifecycle } from './formal-performance-state.mjs';
import { createFrameClock, skillEndFrame } from './formal-frame-clock.mjs';

function idealInputs(timeline, frameRate) {
  const clock = createFrameClock({ frameRate }), arrivals = new Map();
  for (const note of timeline.events) {
    const frame = clock.indexAt(note.timeMs);
    if (!arrivals.has(frame)) arrivals.set(frame, []);
    arrivals.get(frame).push({ timeMs: note.timeMs, judgement: 5 });
  }
  return { clock, arrivals };
}

/** Ideal AP inputs still drive cumulative skills. Keep activations,
 * expirations and all arrivals that can change a score command. */
export function ordinaryIdealSkillCommands(skills, timeline, order, frameRate, maximumLife, prepared = idealInputs(timeline, frameRate)) {
  const { clock, arrivals } = prepared, frames = new Set([0]);
  timeline.skillTimes.forEach((start, i) => {
    const first = clock.indexAt(start);
    frames.add(first);
    for (const effect of [...skills[order[i]].liveEffects, ...skills[order[i]].supportEffects.filter(e => e.type === 12006 && !e.startup)]) {
      if (!(effect.durationRawMs > 0)) continue;
      const last = skillEndFrame(clock, start, effect.durationRawMs).frame;
      frames.add(last);
      if (effect.cumulative || effect.release?.includes(5)) {
        for (const frame of arrivals.keys()) {
          if (frame > last) break;
          if (frame >= first) frames.add(frame);
        }
      }
    }
  });
  const lifecycle = createOrdinarySkillLifecycle({ skills, skillTimes: timeline.skillTimes, skillOrder: order,
    clock, life: { at: () => maximumLife, add: () => {} }, skillEndFrame, trace: false });
  for (const frame of [...frames].sort((a,b) => a-b)) lifecycle.advance(frame, arrivals.get(frame) ?? []);
  return lifecycle.commands;
}

/** At ideal AP/full life each slot's lifecycle is independent. Compile it for
 * one activation position once, then reuse it across teams and all 120 orders.
 * Native replay sorts simultaneous factors by timestamp and owner; preserve
 * each owner's internal command sequence when concatenating independent slots.
 * Keep the cache local to one immutable chart/clock/life context and bounded. */
export function createOrdinaryIdealSkillCommands(timeline, frameRate, maximumLife) {
  const cache=new Map(),empty=()=>({liveEffects:[],supportEffects:[]});
  let commandCount=0,inputs;
  const commandsFor=new WeakMap();
  return (skills,order)=>order.flatMap((slot,position)=>{
    const skill=skills[slot];
    let prepared=commandsFor.get(skill);
    if(!prepared){
      prepared={signature:JSON.stringify([skill.liveEffects,skill.supportEffects]),streams:[]};
      commandsFor.set(skill,prepared);
    }
    const index=slot*5+position;
    if(prepared.streams[index])return prepared.streams[index];
    const key=slot+':'+position+':'+prepared.signature;
    let commands=cache.get(key);
    if(!commands){
      const isolated=Array.from({length:5},empty);isolated[slot]=skill;
      commands=ordinaryIdealSkillCommands(isolated,timeline,order,frameRate,maximumLife,inputs??=idealInputs(timeline,frameRate));
      while(cache.size&&(cache.size>=512||commandCount+commands.length>32768)){
        const oldest=cache.keys().next().value;commandCount-=cache.get(oldest).length;cache.delete(oldest);
      }
      if(commands.length<=32768){cache.set(key,commands);commandCount+=commands.length;}
    }
    prepared.streams[index]=commands;
    return commands;
  });
}
