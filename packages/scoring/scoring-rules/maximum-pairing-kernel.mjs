// Embedded kernel generated from maximum-pairing-kernel.ts; see tools/build_pairing_kernel.mjs.
// Each synchronous call resets its flow state. Changing topology also clears
// costs and copies every immutable array, including after memory growth.
const module=new WebAssembly.Module(Uint8Array.from(atob('AGFzbQEAAAABLwJgDX9/f39/f39/f39/f38Bf2AZf39/f398f39/f39/f39/f39/f39/f39/fwF/Ag8BA2VudgZtZW1vcnkCAAEDAwIAAQccAwdhdWdtZW50AAAFc29sdmUAAQZtZW1vcnkCAAqxCQLbBAILfwJ8IAshDgNAIAAgDkoEQCAOQQJ0Ig0gDGogAyACIA1qKAIAQQJ0aigCADYCACAOQQFqIQ4MAQsLA0AgASATSgRAQQAhDgNAIAAgDkoEQCAHIA5BA3RqRAAAAAAAAPB/OQMAIAkgDmpBADoAACAOQQFqIQ4MAQsLQQAhD0EBIQ1BASEQIApBADYCACAJQQE6AAAgB0QAAAAAAAAAADkDAANAIBBBAEoEQCAKIA9BAnRqKAIAIRcgD0EBaiIPIABGBEBBACEPCyAQQQFrIRAgCSAXakEAOgAAIAcgF0EDdGorAwAhGCALIBdMIhQEf0EABSACIBdBAnRqKAIACyEOIBQEf0EBBSACIBdBAWpBAnRqKAIACyEVA0AgDiAVSARAIAwgF0ECdGogAyAOQQJ0aiAUGygCACISIAZqLQAABEAgGCAFIBJBA3RqKwMAoCIZIAcgBCASQQJ0aigCACIRQQN0aiIWKwMAYwRAIBYgGTkDACAIIBFBAnRqIBI2AgAgCSARai0AAEUEQCAKIA1BAnRqIBE2AgAgEEEBaiEQIAkgEWpBAToAACANQQFqIg0gAEYEf0EABSANCyENCwsLIA5BAWohDgwBCwsMAQsLIAcrAwhEAAAAAAAA8H9hBEBBAA8LQQEhDgNAIA4EQCAOQQJ0Ig0gCGooAgAhDyALIA5MBEAgDCANaiAPQQFzNgIACyAGIA9qIg0gDS0AAEEBazoAACAPQQFzIg0gBmoiDiAOLQAAQQFqOgAAIAQgDUECdGooAgAhDgwBCwsgE0EBaiETDAELC0EBC9EEAQV/IAsgCiAC/AoAAANAIAQgHEoEQCAJIBMgHEECdGooAgAiCkEDdGogBZo5AwAgCSAKQQFzQQN0aiAFOQMAIBxBAWohHAwBCwsgFQRAIAAgF0oEQCASKAIAIQQDQCACIARKBEAgCSAEQQN0akQAAAAAAADwfzkDACAEQQJqIQQMAQsLBQNAIAMgHUoEQCAJIBIgHUECdGooAgBBA3RqRAAAAAAAAPB/OQMAIB1BAWohHQwBCwsLCwNAIAMgG0oEQCAbQQJ0IgIgEmooAgAhBCAQIAIgEWooAgBBA3RqKwMAIQUgFQR/IAkgBEEDdGorAwAgBZpkBUEBCwRAIAkgBEEDdGogBZo5AwAgCSAEQQFzQQN0aiAFOQMAIBYgBEECdGogGzYCAAsgG0EBaiEbDAELCyAAIAEgBiAHIAggCSALIAwgDSAOIA8gFyAYEABFBEBBfw8LIAAgF0oEQANAIAAgF0oEQCAYIBdBAnRqKAIAIgFBAXEEQCAWIAFBAXNBAnRqKAIAIQIgGSIBQQFqIRkDQCABQQBKBH8gFCABQQFrQQJ0aigCACACSgVBAAsEQCAUIAFBAnRqIBQgAUEBayIBQQJ0aigCADYCAAwBCwsgFCABQQJ0aiACNgIACyAXQQFqIRcMAQsLIBkPCwNAIAMgGkoEQCALIBIgGkECdGooAgBqLQAABH9BAAUgFQR/IBYgEiAaQQJ0aigCAEECdGooAgAgGkYFQQELCwRAIBQgGUECdGogGjYCACAZQQFqIRkLIBpBAWohGgwBCwsgGQs='),c=>c.charCodeAt(0)));

const memory=new WebAssembly.Memory({initial:1});
const {solve}=new WebAssembly.Instance(module,{env:{memory}}).exports;
let current,views,p;
export function solvePairing(topology,remaining,weights,reward){
 const nodes=topology.offsets.length-1,arcs=topology.destinations.length,candidates=topology.indices.length,rewards=topology.rewardArcs.length;
 if(current!==topology){
  let offset=1024;
  const reserve=(length,bytes)=>{offset=Math.ceil(offset/bytes)*bytes;const address=offset;offset+=length*bytes;return address;};
  p={offsets:reserve(nodes+1,4),adjacency:reserve(arcs,4),destinations:reserve(arcs,4),cost:reserve(arcs,8),initial:reserve(arcs,1),capacity:reserve(arcs,1),distance:reserve(nodes,8),previous:reserve(nodes,4),queued:reserve(nodes,1),queue:reserve(nodes,4),weights:reserve(weights.length,8),indices:reserve(candidates,4),candidateArcs:reserve(candidates,4),rewardArcs:reserve(rewards,4),selected:reserve(topology.count,4),best:reserve(arcs,4),outgoing:reserve(nodes,4)};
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
 const n=solve(nodes,remaining,arcs,candidates,rewards,reward,p.offsets,p.adjacency,p.destinations,p.cost,p.initial,p.capacity,p.distance,p.previous,p.queued,p.queue,p.weights,p.indices,p.candidateArcs,p.rewardArcs,p.selected,topology.compact?1:0,p.best,topology.firstSupport??nodes,p.outgoing);
 return n<0?null:views.selected.subarray(0,n);
}
