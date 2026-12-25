// Embedded kernel generated from maximum-pairing-kernel.ts; see tools/build_pairing_kernel.mjs.
// Each synchronous call resets its flow state. Changing topology also clears
// costs and copies every immutable array, including after memory growth.
const module=new WebAssembly.Module(Uint8Array.from(atob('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'),c=>c.charCodeAt(0)));

const memory=new WebAssembly.Memory({initial:1});
const {solve}=new WebAssembly.Instance(module,{env:{memory}}).exports;
let current,views,p;
export function solvePairing(topology,remaining,weights,reward){
 const nodes=topology.offsets.length-1,arcs=topology.destinations.length,candidates=topology.indices.length,rewards=topology.rewardArcs.length;
 if(current!==topology){
  let offset=1024;
  const reserve=(length,bytes)=>{offset=Math.ceil(offset/bytes)*bytes;const address=offset;offset+=length*bytes;return address;};
  // Complete compact grids use row-major weights. Copy just one
  // character index per member variant instead of two full edge arrays.
  const {layout,header}=topology;
  const indexCount=layout?0:candidates,arcCount=layout?.length??candidates;
  p={offsets:reserve(nodes+1,4),adjacency:reserve(arcs,4),destinations:reserve(arcs,4),
   cost:reserve(arcs,8),initial:reserve(arcs,1),capacity:reserve(arcs,1),distance:reserve(nodes,8),previous:reserve(nodes,4),queued:reserve(nodes,1),queue:reserve(nodes,4),
   weights:reserve(weights.length,8),indices:reserve(indexCount,4),candidateArcs:reserve(arcCount,4),rewardArcs:reserve(rewards,4),
   selected:reserve(topology.count,4),best:reserve(arcs,4),outgoing:reserve(nodes,4),closest:layout?reserve(nodes,4):0};
  if(memory.buffer.byteLength<offset)memory.grow(Math.ceil((offset-memory.buffer.byteLength)/65536));
  views={offsets:new Int32Array(memory.buffer,p.offsets,nodes+1),adjacency:new Int32Array(memory.buffer,p.adjacency,arcs),destinations:new Int32Array(memory.buffer,p.destinations,arcs),
   cost:new Float64Array(memory.buffer,p.cost,arcs),initial:new Uint8Array(memory.buffer,p.initial,arcs),weights:new Float64Array(memory.buffer,p.weights,weights.length),
   indices:new Int32Array(memory.buffer,p.indices,indexCount),candidateArcs:new Int32Array(memory.buffer,p.candidateArcs,arcCount),
   rewardArcs:new Int32Array(memory.buffer,p.rewardArcs,rewards),selected:new Int32Array(memory.buffer,p.selected,topology.count)};
  for(const key of ['offsets','adjacency','destinations','initial','rewardArcs'])views[key].set(topology[key]);
  if(layout)views.candidateArcs.set(layout);
  else{
   views.indices.set(topology.indices);
   views.candidateArcs.set(topology.candidateArcs);
  }
  if(header){
   views.offsets.set(header.offsets);views.adjacency.set(header.adjacency);
   for(let i=0;i<header.layout.length;i++)views.destinations[topology.memberArcs[i]+1]=2+header.layout[i];
  }
  views.cost.fill(0);current=topology;
 }
 views.weights.set(weights);
 const n=solve(nodes,remaining,arcs,candidates,rewards,reward,p.offsets,p.adjacency,p.destinations,p.cost,p.initial,p.capacity,p.distance,p.previous,p.queued,p.queue,p.weights,p.indices,p.candidateArcs,p.rewardArcs,p.selected,topology.compact?1:0,p.best,topology.firstSupport??nodes,p.outgoing,p.closest);
 return n<0?null:views.selected.subarray(0,n);
}
