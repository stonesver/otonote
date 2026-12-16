import {solvePairing} from './maximum-pairing-kernel.mjs';
/** Exact cardinality matching with character capacities and mandatory vertices.
 * The topology is reusable when only integer weights change. Each solve resets
 * all residual capacities; no approximate matching or warm-start state leaks. */
export function createMaximumPairing({edges,count=5,required=[],forbidden=[],requiredMembers=[],requiredSupports=[],compact=false}) {
  const byKey=required.length?new Map(edges.map(e=>[e.key,e])):null;
  const banned=new Set(forbidden),forced=required.map(key=>byKey.get(key));
  const impossible=()=>null;
  if(forced.some(e=>!e||banned.has(e.key))||forced.length>count)return impossible;
  for(const field of ['member','support','character'])if(new Set(forced.map(e=>e[field])).size!==forced.length)return impossible;
  const usedValues=Object.fromEntries(['member','support','character'].map(field=>[field,new Set(forced.map(e=>e[field]))]));
  const used=(field,value)=>usedValues[field].has(value);
  let candidates=edges,indices=Array.from({length:edges.length},(_,i)=>i);
  if(forced.length||banned.size){
    candidates=[];indices=[];
    edges.forEach((e,i)=>{if(!banned.has(e.key)&&!used('member',e.member)&&!used('support',e.support)&&!used('character',e.character)){candidates.push(e);indices.push(i);}});
  }
  const needM=new Set(requiredMembers.filter(id=>!used('member',id))),needS=new Set(requiredSupports.filter(id=>!used('support',id)));
  const remaining=count-forced.length;
  if(needM.size>remaining||needS.size>remaining)return impossible;
  const requiredCharacters=new Map();
  if(compact){
    for(const id of needM){
      const edge=candidates.find(e=>e.member===id);if(!edge)return impossible;
      if(requiredCharacters.has(edge.character)&&requiredCharacters.get(edge.character)!==id)return impossible;
      requiredCharacters.set(edge.character,id);
    }
    const kept=[],keptIndices=[];
    for(let i=0;i<candidates.length;i++){
      const e=candidates[i];if(requiredCharacters.has(e.character)&&requiredCharacters.get(e.character)!==e.member)continue;
      kept.push(e);keptIndices.push(indices[i]);
    }
    candidates=kept;indices=keptIndices;
  }
  const topology=pairingTopology(candidates,indices,count,compact,needM,needS,requiredCharacters);
  return bindPairing(topology,edges,candidates,forced,needM,needS);
}

function pairingTopology(candidates,indices,count,compact,needM,needS,requiredCharacters,memberArcs) {
  const graph=[[],[]],to=[],initial=[],rewardArcs=[],arcs=[],source=0,sink=1;
  const node=()=>{graph.push([]);return graph.length-1;};
  const add=(a,b)=>{const i=to.length;to.push(b,a);initial.push(1,0);graph[a].push(i);graph[b].push(i+1);return i;};
  const characterNodes=new Map(),memberNodes=new Map(),supportNodes=new Map(),pairArcs=new Map();
  // The default graph retains tie order. Bound-only compact graphs select
  // the best member per character/support; mandatory members filter variants.
  let lastMember,c,m,bySupport;
  for(const e of candidates){
    let newC=false,newM=false;
    if(e.member!==lastMember){
      lastMember=e.member;c=characterNodes.get(e.character);m=memberNodes.get(e.member);
      newC=c===undefined;newM=m===undefined;
      if(newC){c=node();characterNodes.set(e.character,c);}
      if(newM){m=compact?c:node();memberNodes.set(e.member,m);}
      if(compact){bySupport=pairArcs.get(e.character);if(!bySupport)pairArcs.set(e.character,bySupport=new Map());}
    }
    let s=supportNodes.get(e.support);const newS=s===undefined;
    if(newS){s=node();supportNodes.set(e.support,s);}
    if(newC){const arc=add(source,c);if(compact&&requiredCharacters.has(e.character))rewardArcs.push(arc);}
    if(newM&&!compact){const arc=add(c,m);memberArcs?.push(arc);if(needM.has(e.member))rewardArcs.push(arc);}
    if(newS){const arc=add(s,sink);if(needS.has(e.support))rewardArcs.push(arc);}
    if(compact){
      let arc=bySupport.get(e.support);if(arc===undefined){arc=add(m,s);bySupport.set(e.support,arc);}
      arcs.push(arc);
    }else arcs.push(add(m,s));
  }
  const initialCapacity=Uint8Array.from(initial);
  // Contiguous adjacency keeps the same relaxation order while avoiding
  // nested array iteration in every augmenting path of every weight probe.
  const destinations=Int32Array.from(to),offsets=new Int32Array(graph.length+1),adjacency=new Int32Array(to.length);
  let offset=0;
  for(let u=0;u<graph.length;u++){offsets[u]=offset;adjacency.set(graph[u],offset);offset+=graph[u].length;}
  offsets[graph.length]=offset;
  return {count,compact,offsets,adjacency,destinations,initial:initialCapacity,indices:Int32Array.from(indices),candidateArcs:Int32Array.from(arcs),rewardArcs:Int32Array.from(rewardArcs)};
}

// A complete row-major member x support grid always creates the same
// adjacency for a given character order and width. Only the mandatory
// source/sink arcs change. Cache integer topology, never cards or costs.
export function createGridPairingFactory({compact=true}={}){
  // The default power solve is synchronous and calls no user code.
  // A custom weight function may re-enter another solver from this factory.
  let scratch=new Float64Array(0);
  const layouts=new Map(),graphs=new Map();
  return (edges,members,supports)=>{
    let width=0;
    while(width<edges.length&&edges[width].member===edges[0].member)width++;
    if(width<5)return ()=>null;
    const rowIds=new Map(),layout=[],rewards=[],rows=[];
    for(let i=0;i<edges.length;i+=width){
      const edge=edges[i];
      if(!rowIds.has(edge.character)){rowIds.set(edge.character,rowIds.size);rows.push(i);}
      layout.push(rowIds.get(edge.character));
    }
    if(rowIds.size<5)return ()=>null;
    const key=width+':'+layout.join(',');
    let base=layouts.get(key);
    if(!base&&!compact){
      const memberArcs=[],empty=new Set(),indices=new Int32Array(edges.length);
      for(let i=0;i<indices.length;i++)indices[i]=i;
      const graph=pairingTopology(edges,indices,5,false,empty,empty,empty,memberArcs);
      base={...graph,memberArcs};
      if(layouts.size>=16)layouts.delete(layouts.keys().next().value);
      layouts.set(key,base);
    }
    if(!base){
      // Only the first member of each character creates arcs. Additional
      // variants map to that same row without rebuilding adjacency.
      const shape=width+':'+rows.length;
      let graph=graphs.get(shape);
      if(!graph){
        const empty=new Set(),first=[];
        for(const offset of rows)for(let i=0;i<width;i++)first.push(edges[offset+i]);
        graph=pairingTopology(first,[],5,true,empty,empty,empty);
        if(graphs.size>=32)graphs.delete(graphs.keys().next().value);
        graphs.set(shape,graph);
      }
      const indices=new Int32Array(edges.length),candidateArcs=new Int32Array(edges.length);
      for(let i=0;i<indices.length;i++)indices[i]=i;
      for(let i=0;i<layout.length;i++){
        const start=layout[i]*width;
        candidateArcs.set(graph.candidateArcs.subarray(start,start+width),i*width);
      }
      base={...graph,indices,candidateArcs};
      if(layouts.size>=64)layouts.delete(layouts.keys().next().value);
      layouts.set(key,base);
    }
    // Source adjacency follows first character appearance, sink adjacency
    // follows support order (reverse arcs). Compact proof grids exclude
    // other variants of mandatory characters. Seed grids keep member arcs.
    for(let i=0;i<edges.length;i+=width){
      const edge=edges[i];
      if(members.includes(edge.member))rewards.push(compact?base.adjacency[rowIds.get(edge.character)]:base.memberArcs[i/width]);
    }
    for(let i=0;i<width;i++)if(supports.includes(edges[i].support))rewards.push(base.adjacency[base.offsets[1]+i]^1);
    if(rewards.length!==members.length+supports.length)return ()=>null;
    if(edges.length>scratch.length)scratch=new Float64Array(edges.length);
    return bindPairing({...base,rewardArcs:Int32Array.from(rewards)},edges,edges,[],members,supports,scratch.subarray(0,edges.length));
  };
}

function bindPairing(topology,edges,candidates,forced,needM,needS,scratch){
  const {indices,count}=topology,remaining=count-forced.length;
  const weights=scratch??new Float64Array(edges.length);
  const forcedIndices=forced.map(e=>edges.indexOf(e));
  // Linear probes supply integer vectors in edge order. Their construction
  // already computes maximumWeight; other callers retain normal validation.
  return function solve(weight,maximumWeight){
    let max=0,values=weights;
    if(weight===undefined){
      for(let i=0;i<edges.length;i++){values[i]=edges[i].weight;max=Math.max(max,Math.abs(values[i]));}
    }else if(typeof weight==='function'){
      if(scratch)values=new Float64Array(edges.length);
      for(let i=0;i<edges.length;i++){values[i]=weight(edges[i]);max=Math.max(max,Math.abs(values[i]));}
    }else{
      if(weight?.length!==edges.length)throw new Error('Matching weight vector has the wrong size');
      values=weight;
      if(maximumWeight===undefined)for(let i=0;i<edges.length;i++)max=Math.max(max,Math.abs(values[i]));else max=maximumWeight;
    }
    const reward=2*count*max+1;
    if(!Number.isSafeInteger(reward*(2*count+1)))throw new Error('Matching weights exceed safe integer range');
    if(maximumWeight===undefined)for(const index of indices)if(!Number.isSafeInteger(values[index]))throw new Error('Pairing weight must be an integer');
    const chosen=solvePairing(topology,remaining,values,reward);if(chosen===null)return null;
    const selected=[...forced];let total=forcedIndices.reduce((sum,i)=>sum+values[i],0);
    for(const i of chosen){selected.push(candidates[i]);total+=values[indices[i]];}
    if([...needM].some(id=>!selected.some(e=>e.member===id))||[...needS].some(id=>!selected.some(e=>e.support===id)))return null;
    return {edges:selected.sort((a,b)=>a.key.localeCompare(b.key)),weight:total};
  };
}

export function maximumPairing(options){return createMaximumPairing(options)(options.weight);}

/** Lawler partition: disjoint subspaces cover every solution except this one. */
export function partitionPairing(state, solution) {
  const fixed = new Set(state.required);
  const free = solution.edges.map((e) => e.key).filter((key) => !fixed.has(key));
  return free.map((key, i) => ({ ...state, required: [...state.required, ...free.slice(0, i)],
    forbidden: [...state.forbidden, key] }));
}
