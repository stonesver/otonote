import test from 'node:test';
import assert from 'node:assert/strict';
import {maximumPairing,createMaximumPairing,createGridPairingFactory} from '../src/lib/scoring-rules/maximum-pairing.mjs';
import {pairingProfileBound} from '../src/lib/scoring-rules/pairing-bound.mjs';

test('relaxed character bound covers exact matching with negative weights and required leader',()=>{
  for(let seed=1;seed<=50;seed++) {
    const edges=Array.from({length:8},(_,m)=>Array.from({length:4},(_,s)=>({key:`${m}|${s}`,member:m,support:s,character:m>>1,weight:(m*31+s*19+seed*m*s*11)%71-40}))).flat();
    for(let leader=0;leader<8;leader++) {
      const best=maximumPairing({edges,count:3,requiredMembers:[leader]});
      assert.ok(pairingProfileBound(edges,leader,3)>=best.weight);
    }
    assert.equal(pairingProfileBound(edges,100,3),-Infinity);
    assert.equal(pairingProfileBound(edges,0,5),-Infinity);
  }
});

test('reused weight vectors preserve exact matching, ties and mandatory constraints',()=>{
 const edges=Array.from({length:8},(_,m)=>Array.from({length:4},(_,s)=>({key:`${m}|${s}`,member:m,support:s,character:m>>1}))).flat();
 for(const constraints of [{},{required:['0|1'],forbidden:['4|2'],requiredMembers:[3],requiredSupports:[3]},
  {requiredMembers:[0,1]},{requiredSupports:[0,1,2,3]}]){
  const options={edges,count:3,...constraints},solve=createMaximumPairing(options),weights=new Float64Array(edges.length);
  for(let seed=0;seed<40;seed++){
   edges.forEach((e,i)=>{weights[i]=seed%3===0?0:(e.member*31+e.support*19+seed*e.member*e.support*11)%71-40;});
   const expected=maximumPairing({...options,weight:e=>weights[edges.indexOf(e)]});
   assert.deepEqual(solve(weights),expected,JSON.stringify({constraints,seed}));
   assert.deepEqual(solve(e=>weights[edges.indexOf(e)]),expected,'function after vector resets residual state');
  }
 }
 assert.throws(()=>createMaximumPairing({edges,count:3})(new Float64Array(1)),/wrong size/);
});

test('both matching graphs equal independent exhaustive subsets with forced and forbidden cards',()=>{
 const enumerate=(edges,options)=>{
  let best=-Infinity;
  const visit=(start,chosen,characters,supports,sum)=>{
   if(chosen.length===options.count){
    if((options.required??[]).every(key=>chosen.some(e=>e.key===key))
      &&(options.requiredMembers??[]).every(id=>chosen.some(e=>e.member===id))
      &&(options.requiredSupports??[]).every(id=>chosen.some(e=>e.support===id)))best=Math.max(best,sum);
    return;
   }
   for(let i=start;i<edges.length;i++){
    const e=edges[i];
    if(options.forbidden?.includes(e.key)||characters.has(e.character)||supports.has(e.support))continue;
    visit(i+1,[...chosen,e],new Set([...characters,e.character]),new Set([...supports,e.support]),sum+e.weight);
   }
  };
  visit(0,[],new Set(),new Set(),0);return best;
 };
 const cases=[{},{required:['0|1'],forbidden:['4|2'],requiredMembers:[3],requiredSupports:[3]},
  {requiredMembers:[0,1]},{requiredSupports:[0,1,2,3]},
  {required:['0|0','2|1'],forbidden:['0|0']},{required:['0|0','1|1']}];
 for(let seed=0;seed<20;seed++){
  const edges=Array.from({length:8},(_,m)=>Array.from({length:4},(_,s)=>({key:`${m}|${s}`,member:m,support:s,
   character:m>>1,weight:seed===0?0:(m*31+s*19+seed*m*s*11)%71-40}))).flat();
  // Matching also accepts interleaved members after filtering or reordering.
  if(seed%2)edges.sort((a,b)=>a.support-b.support||b.member-a.member);
  for(const constraints of cases){
   const options={edges,count:3,...constraints},expected=enumerate(edges,options);
   for(const compact of [false,true]){
    const result=maximumPairing({...options,compact});
    assert.equal(result?.weight??-Infinity,expected,JSON.stringify({seed,constraints,compact}));
    if(result){
     assert.equal(result.edges.length,3);
     assert.equal(new Set(result.edges.map(e=>e.character)).size,3);
     assert.equal(new Set(result.edges.map(e=>e.support)).size,3);
     for(const id of constraints.requiredMembers??[])assert.ok(result.edges.some(e=>e.member===id));
     for(const id of constraints.requiredSupports??[])assert.ok(result.edges.some(e=>e.support===id));
     for(const key of constraints.required??[])assert.ok(result.edges.some(e=>e.key===key));
     for(const key of constraints.forbidden??[])assert.ok(result.edges.every(e=>e.key!==key));
    }
   }
  }
 }
});

test('interleaved solver sizes preserve ties and mandatory rewards after memory growth',()=>{
 const small=Array.from({length:6},(_,m)=>Array.from({length:4},(_,s)=>({key:`${m}|${s}`,member:m,support:s,character:m>>1,weight:0}))).flat();
 const solve=createMaximumPairing({edges:small,count:3}),expected=solve();
 assert.deepEqual(expected.edges.map(e=>e.key),['0|0','2|1','4|2']);
 const large=Array.from({length:40},(_,m)=>Array.from({length:48},(_,s)=>({key:`${m}|${s}`,member:m,support:s,character:m,weight:m===s?10000:0}))).flat();
 const other=createMaximumPairing({edges:large,requiredMembers:[30],requiredSupports:[39]}),compact=createMaximumPairing({edges:small,count:3,compact:true,requiredMembers:[5]});
 for(let i=0;i<4;i++){
  const row=other();assert.equal(row.weight,50000);
  assert.ok(row.edges.some(e=>e.member===30));assert.ok(row.edges.some(e=>e.support===39));
  assert.deepEqual(solve(),expected);
  assert.ok(compact().edges.some(e=>e.member===5));
  assert.deepEqual(solve(new Float64Array(small.length)),expected);
 }
});

test('complete grids reuse compact topology without carrying over mandatory cards, ties or costs',()=>{
 const factory=createGridPairingFactory();
 for(const width of [6,5,7,6])for(let seed=0;seed<12;seed++){
  const layout=seed%3?[0,1,2,0,3,4,5,2]:[0,1,0,2,3,4,5,0];
  const members=layout.map((character,i)=>({character:seed*10+character,member:'m'+seed+'-'+i}));
  const supports=Array.from({length:width},(_,i)=>'s'+seed+'-'+i);
  const edges=members.flatMap(({character,member},i)=>supports.map((support,j)=>({
   key:member+'|'+support,member,support,character,weight:(i*17+j*11+seed*i*j)%23-12
  })));
  // As in the filtered proof grid, only optional characters have variants.
  const requiredMembers=(seed%2?[1,5,6]:[4]).map(i=>members[i].member);
  const requiredSupports=seed%3?[supports[2],supports.at(-1)]:[];
  const expected=createMaximumPairing({edges,compact:true,requiredMembers,requiredSupports});
  const solve=factory(edges,requiredMembers,requiredSupports);
  for(const weights of [undefined,new Float64Array(edges.length),Float64Array.from(edges,e=>-e.weight)]){
   assert.deepEqual(solve(weights),expected(weights));
  }
 }
});

test('event seed grids retain full member arcs, required variants and exact tie order',()=>{
 const grid=createGridPairingFactory({compact:false});
 for(const layout of [[0,1,2,0,3,4,5,2],[0,1,0,2,3,4,5,0]]){
  for(const width of [5,8,5])for(const requiredMembers of [[0],[3],[0,3],[2,4]]){
   const edges=layout.flatMap((character,member)=>Array.from({length:width},(_,support)=>({
    member,support,character,key:member+'|'+support,weight:(member*7+support*3)%13-6
   })));
   const requiredSupports=[width-1];
   const solve=grid(edges,requiredMembers,requiredSupports);
   const reference=createMaximumPairing({edges,requiredMembers,requiredSupports});
   for(const weight of [undefined,()=>0,e=>-e.weight,Float64Array.from(edges,e=>e.weight)]){
    assert.deepEqual(solve(weight),reference(weight));
   }
   // A nested power probe must not overwrite the caller's partial weights.
   assert.deepEqual(solve(e=>{if(e===edges.at(-1))solve();return -e.weight;}),reference(e=>-e.weight));
  }
 }
});

test('grid kernels preserve augmenting paths across interleaved shapes and tied support reassignments',()=>{
 let seed=43;
 const random=n=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n;
 for(const compact of [false,true]){
  const grid=createGridPairingFactory({compact}),jobs=[];
  for(let i=0;i<80;i++){
   const width=5+random(10),height=5+random(8),characters=5+i%(height-4);
   const members=Array.from({length:height},(_,i)=>i);
   const edges=members.flatMap(member=>Array.from({length:width},(_,support)=>({
    key:member+'|'+support,member,support,character:member<characters?member:2+member%(characters-2),
    weight:random(7)-3+(support===0?30:0)
   })));
   const requiredMembers=[0,1],requiredSupports=[width-1];
   jobs.push({solve:grid(edges,requiredMembers,requiredSupports),
    reference:createMaximumPairing({edges,requiredMembers,requiredSupports,compact}),edges});
  }
  for(const {solve,reference,edges} of [...jobs,...jobs.reverse()]){
   for(const weight of [undefined,new Float64Array(edges.length),e=>-e.weight]){
    assert.deepEqual(solve(weight),reference(weight));
   }
  }
 }
});

test('compact grids exhaust mandatory rows before optional variants without breaking ties',()=>{
 const grid=createGridPairingFactory();
 for(const width of [5,31]){
  // Two variants share the first character, with mandatory rows in
  // between. Optional characters compete once the last required row is used.
  const edges=[0,1,2,0,3,4,5].flatMap((character,member)=>Array.from({length:width},(_,support)=>({
   key:member+'|'+support,member,support,character,
   weight:character===0?2**29:(support===0?-1:-(2**29))
  })));
  for(const requiredMembers of [[],[2],[1,2,4,5],[1,2,4,5,6]]){
   const requiredSupports=[width-1];
   const solve=grid(edges,requiredMembers,requiredSupports);
   const reference=createMaximumPairing({edges,compact:true,requiredMembers,requiredSupports});
   for(const weight of [undefined,e=>-e.weight,new Float64Array(edges.length)])
    assert.deepEqual(solve(weight),reference(weight));
  }
 }
});
