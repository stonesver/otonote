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
  // The column cache is useful when a complete compact grid has more
  // rows than selected pairs. The first two nodes are source and sink.
  const cacheColumns=topology.compact&&topology.firstSupport-2>topology.count;
  p={offsets:reserve(nodes+1,4),adjacency:reserve(arcs,4),destinations:reserve(arcs,4),cost:reserve(arcs,8),initial:reserve(arcs,1),capacity:reserve(arcs,1),distance:reserve(nodes,8),previous:reserve(nodes,4),queued:reserve(nodes,1),queue:reserve(nodes,4),weights:reserve(weights.length,8),indices:reserve(candidates,4),candidateArcs:reserve(candidates,4),rewardArcs:reserve(rewards,4),selected:reserve(topology.count,4),best:reserve(arcs,4),outgoing:reserve(nodes,4),closest:cacheColumns?reserve(nodes,4):0};
  if(memory.buffer.byteLength<offset)memory.grow(Math.ceil((offset-memory.buffer.byteLength)/65536));
  views={offsets:new Int32Array(memory.buffer,p.offsets,nodes+1),adjacency:new Int32Array(memory.buffer,p.adjacency,arcs),destinations:new Int32Array(memory.buffer,p.destinations,arcs),cost:new Float64Array(memory.buffer,p.cost,arcs),initial:new Uint8Array(memory.buffer,p.initial,arcs),weights:new Float64Array(memory.buffer,p.weights,weights.length),indices:new Int32Array(memory.buffer,p.indices,candidates),candidateArcs:new Int32Array(memory.buffer,p.candidateArcs,candidates),rewardArcs:new Int32Array(memory.buffer,p.rewardArcs,rewards),selected:new Int32Array(memory.buffer,p.selected,topology.count)};
  for(const key of ['offsets','adjacency','destinations','initial','indices','rewardArcs'])views[key].set(topology[key]);
  const {layout,width,header,candidateArcs}=topology;
  if(layout){
   // Variants of a character share one row of arcs. Expand directly
   // into kernel memory, without retaining a large array per layout.
   for(let i=0;i<layout.length;i++){
    const first=candidateArcs[layout[i]*width];
    for(let j=0;j<width;j++)views.candidateArcs[i*width+j]=first+2*j;
   }
  }else views.candidateArcs.set(candidateArcs);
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
