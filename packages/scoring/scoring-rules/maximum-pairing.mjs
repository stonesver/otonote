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

function pairingTopology(candidates,indices,count,compact,needM,needS,requiredCharacters) {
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
    if(newM&&!compact){const arc=add(c,m);if(needM.has(e.member))rewardArcs.push(arc);}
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

// The complete grid has known degrees. Write its adjacency directly in
// the original insertion order (including reverse arcs) to preserve ties.
function gridTopology(width,rows,characters,compact){
  const source=0,sink=1,firstMember=2+characters;
  const firstSupport=firstMember+(compact?0:rows),nodes=firstSupport+width;
  const pairs=rows*width,arcs=2*(firstSupport-2+width+pairs);
  const offsets=new Int32Array(nodes+1),adjacency=new Int32Array(arcs);
  const destinations=new Int32Array(arcs),initial=new Uint8Array(arcs);
  const candidateArcs=compact?null:new Int32Array(pairs),indices=compact?null:new Int32Array(pairs),memberArcs=[];
  offsets[1]=characters;offsets[2]=width;
  for(let i=0;i<characters;i++)offsets[3+i]=compact?width+1:1;
  if(!compact)for(let i=0;i<rows;i++){
    offsets[3]++;
    offsets[firstMember+i+1]=width+1;
  }
  for(let i=0;i<width;i++)offsets[firstSupport+i+1]=rows+1;
  for(let i=1;i<=nodes;i++)offsets[i]+=offsets[i-1];
  const cursor=offsets.slice();
  let next=0;
  const add=(from,to)=>{
    const arc=next;next+=2;
    destinations[arc]=to;destinations[arc+1]=from;initial[arc]=1;
    adjacency[cursor[from]++]=arc;adjacency[cursor[to]++]=arc+1;
    return arc;
  };
  for(let i=0;i<characters;i++)add(source,2+i);
  for(let j=0;j<width;j++)add(firstSupport+j,sink);
  for(let i=0;i<rows;i++){
    const character=compact?2+i:2,member=compact?character:firstMember+i;
    if(!compact)memberArcs.push(add(character,member));
    for(let j=0;j<width;j++){
      const index=i*width+j;
      const arc=add(member,firstSupport+j);
      if(!compact){indices[index]=index;candidateArcs[index]=arc;}
    }
  }
  return {count:5,compact,offsets,adjacency,destinations,initial,indices,candidateArcs,memberArcs,firstSupport};
}

// Only the character-to-member arcs depend on variant order. Patch their
// small prefixes when copying this shape to the synchronous flow kernel.
function memberLayout(graph,layout,characters){
  const header=2+characters;
  const offsets=graph.offsets.slice(0,header+1);
  offsets.fill(1,3);
  for(const id of layout)offsets[3+id]++;
  for(let i=3;i<=header;i++)offsets[i]+=offsets[i-1];
  const cursor=offsets.slice(),adjacency=graph.adjacency.slice(0,offsets[header]);
  for(let i=0;i<characters;i++)adjacency[cursor[2+i]++]=2*i+1;
  for(let i=0;i<layout.length;i++)adjacency[cursor[2+layout[i]]++]=graph.memberArcs[i];
  return {offsets,adjacency,layout};
}

// A complete row-major member x support grid always creates the same
// adjacency for a given character order and width. Only the mandatory
// source/sink arcs change. Cache integer topology, never cards or costs.
export function createGridPairingFactory({compact=true}={}){
  // The default power solve is synchronous and calls no user code.
  // A custom weight function may re-enter another solver from this factory.
  let scratch=new Float64Array(0),indices=new Int32Array(0),busy=false;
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
    if(!base){
      const height=compact?rows.length:layout.length;
      const shape=width+':'+height+':'+rows.length;
      let graph=graphs.get(shape);
      if(!graph){
        graph=gridTopology(width,height,rows.length,compact);
        if(graphs.size>=(compact?256:16))graphs.delete(graphs.keys().next().value);
        graphs.set(shape,graph);
      }
      if(compact){
        if(indices.length<edges.length){
          indices=new Int32Array(edges.length);
          for(let i=0;i<indices.length;i++)indices[i]=i;
        }
        base={...graph,indices:indices.subarray(0,edges.length),layout};
      }else base={...graph,header:memberLayout(graph,layout,rows.length)};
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
    const solve=bindPairing({...base,rewardArcs:Int32Array.from(rewards)},edges,edges,[],members,supports,scratch.subarray(0,edges.length));
    return (weight,max)=>{
      if(typeof weight!=='function')return solve(weight,max,busy);
      const nested=busy;busy=true;
      try{return solve(weight,max,nested);}finally{busy=nested;}
    };
  };
}

function bindPairing(topology,edges,candidates,forced,needM,needS,scratch){
  const {indices,count}=topology,remaining=count-forced.length;
  const weights=scratch??new Float64Array(edges.length);
  const forcedIndices=forced.map(e=>edges.indexOf(e));
  const members=Array.from(needM),supports=Array.from(needS);
  function covers(selected,field,required){
    for(const id of required){
      let i=0;
      while(i<selected.length&&selected[i][field]!==id)i++;
      if(i===selected.length)return false;
    }
    return true;
  }
  // Linear probes supply integer vectors in edge order. Their construction
  // already computes maximumWeight; other callers retain normal validation.
  return function solve(weight,maximumWeight,nested=false){
    let max=0,values=nested?new Float64Array(edges.length):weights;
    if(weight===undefined){
      for(let i=0;i<edges.length;i++){values[i]=edges[i].weight;max=Math.max(max,Math.abs(values[i]));}
    }else if(typeof weight==='function'){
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
    const selected=new Array(count);
    let total=0;
    for(let i=0;i<forced.length;i++){selected[i]=forced[i];total+=values[forcedIndices[i]];}
    for(let i=0;i<chosen.length;i++){
      const index=chosen[i];
      selected[forced.length+i]=candidates[index];
      total+=values[indices[index]];
    }
    if(!covers(selected,'member',members)||!covers(selected,'support',supports))return null;
    // The five-edge result is published in stable key order. Insertion
    // sorting avoids allocating a sort buffer for every dual probe.
    for(let i=1;i<count;i++){
      const edge=selected[i];
      let j=i;
      while(j&&selected[j-1].key.localeCompare(edge.key)>0){selected[j]=selected[j-1];j--;}
      selected[j]=edge;
    }
    return {edges:selected,weight:total};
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
