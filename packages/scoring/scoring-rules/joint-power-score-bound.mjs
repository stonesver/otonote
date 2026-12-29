/** Safe joint power/skill relaxation for ideal ordinary scoring.
 * Each edge retains both its power and effective skill. Character/position
 * assignment and optional support prices bound the full legal problem without
 * enumerating complete teams. Native rounding is covered by the caller's
 * coefficient and replay-error bounds; this module never supplies a score.
 */
export function createJointPowerScoreBound({coefficients,spans,profileFor,metric}) {
  let jointLinear = null;
  if (coefficients?.length && coefficients.length<=100000 && coefficients.every(v => Number.isFinite(v) && v >= 0)) {
    const prefix = [0];for (const value of coefficients) prefix.push(prefix.at(-1) + value);
    const total = prefix.at(-1), n = coefficients.length + 1, epsilon = total * 2 * n * 2 ** -53 / (1 - n * 2 ** -53);
    jointLinear = {total:total + epsilon, gains:new Map([...spans].map(([signature, positions]) => [signature,
      positions.map(effects => effects.reduce((sum,e) => sum + Math.max(0,prefix[e.last]-prefix[e.first]+epsilon)*e.value,0))]))};
  }
  if (!jointLinear) return null;
  let largestGain=0;
  for(const gains of jointLinear.gains.values())for(const gain of gains)largestGain=Math.max(largestGain,gain);
  const edgeData=new WeakMap();
  const dataFor=e=>{
    let data=edgeData.get(e);
    if(!data){
      const profile=profileFor(e),gains=jointLinear.gains.get(profile.signature);
      edgeData.set(e,data={edge:e,profile,gains,mean:gains.reduce((a,b)=>a+b,0)/5});
    }
    return data;
  };
  // S <= P*H. For any positive lambda, 4*lambda*P*H <=
  // (lambda*P+H)^2. Maximize that LINEAR sum over character/skill-position
  // assignments, keeping each pair's power and skill together. This relaxes
  // support uniqueness but never combines one pair's power with another's
  // skill. Every lambda is independently safe; iterations only tighten it.
  return (available, forced, leader, solution, error, priceSupports, cutoff = -Infinity, required = [], members = [], onPairing) => {
    const maximumPower=solution.weight;
    if (!jointLinear || maximumPower <= 0) return Infinity;
    const compulsory = new Map(forced.map(e => [e.character,e]));
    const leaderCharacter = available.find(e => e.member === leader)?.character;
    const groups = new Map();
    let largestPower=0;
    for (const e of available) {
      largestPower=Math.max(largestPower,Math.abs(e.weight));
      const fixed = compulsory.get(e.character);
      if (members.length===5 && !members.includes(e.member)) continue;
      if (fixed && fixed.key !== e.key || e.character === leaderCharacter && e.member !== leader) continue;
      let group = groups.get(e.character);
      if (!group) groups.set(e.character,group={mandatory:Boolean(fixed)||e.character===leaderCharacter||members.includes(e.member),profiles:new Map(),edges:[]});
      const data = dataFor(e), previous = group.profiles.get(data.profile);
      if (priceSupports || required.length || members.length===5) group.edges.push(data);
      if (!previous || e.weight > previous.edge.weight) group.profiles.set(data.profile,data);
    }
    // With exactly five distinct characters every one must be picked.
    if(groups.size===5)for(const group of groups.values())group.mandatory=true;
    const base = jointLinear.total * (1 + error);
    const roundedUpper=(sum,lambda,prices)=>{
      let priceSum=0,largestPrice=0;
      for(const price of prices?.values()??[]){priceSum+=Math.abs(price);largestPrice=Math.max(largestPrice,Math.abs(price));}
      // Priced edges may be negative. Bound absolute operand magnitudes,
      // rather than inflating a small result after cancellation. At most
      // five edges are added by the DP; every price is added once outside it.
      const scale=base+5*(lambda*largestPower+largestGain+largestPrice)+priceSum;
      const outward=Math.max(0,sum)+scale*1e-10;
      return Math.ceil(outward*outward/(4*lambda)*(1+1e-10));
    };
    let lambda = base / maximumPower, upper = Infinity, bestLambda=lambda;
    // With mean gains the five positions are interchangeable. Only the
    // number filled matters; keep the same character order and strict ties.
    const positional = metric === 'maximumScore', size = positional ? 32 : 6;
    function consider(choices, data, index, lambda, price) {
      const {edge, gains, mean} = data, power=edge.weight, scaled=lambda*power;
      for (let i=0;i<choices.length;i++) {
        const gain=positional?gains[i]:mean, value=scaled+gain-price, old=choices[i];
        if(!old || value>old.value || value===old.value && index<old.index)
          choices[i]={value,power,gain,edge,index};
      }
    }
    function choicesFor(group,lambda,prices){
      if(!prices){
        const best=Array(positional?5:1).fill(null);
        for(const data of group.profiles.values())consider(best,data,0,lambda,0);
        return best;
      }
      // Lambda stays fixed during pricing. A zero-price winner dominates
      // every other previously uncharged edge until it gets a price itself.
      // Only charged alternatives need another comparison in between.
      if(!group.free || group.free.some(c=>c && prices.has(c.edge.support))){
        group.free=Array(positional?5:1).fill(null);
        group.charged=[];
        for(let i=0;i<group.edges.length;i++){
          const data=group.edges[i];
          if(prices.has(data.edge.support))group.charged.push(i);
          else consider(group.free,data,i,lambda,0);
        }
      }
      if(!group.charged.length)return group.free;
      const best=group.free.slice();
      for(const i of group.charged){
        const data=group.edges[i];
        consider(best,data,i,lambda,prices.get(data.edge.support));
      }
      return best;
    }
    const assign = (lambda, prices) => {
      let dp = Array(size).fill(null);dp[0] = {value:0,power:0,gain:0};
      for (const group of groups.values()) {
        const choices=choicesFor(group,lambda,prices);
        const next = group.mandatory ? Array(size).fill(null) : [...dp];
        for (let mask=0;mask<size-1;mask++) if (dp[mask]) for (let i=0;i<choices.length;i++) {
          if (positional && (mask & (1<<i))) continue;
          const target=positional ? mask|(1<<i) : mask+1, a=dp[mask], b=choices[i], value=a.value+b.value;
          if (!next[target] || value > next[target].value) next[target]={value,power:a.power+b.power,gain:a.gain+b.gain,previous:a,edge:b.edge};
        }
        dp=next;
      }
      return dp[size-1];
    };
    for (let iteration = 0; iteration < 4; iteration++) {
      const chosen=assign(lambda);if(!chosen)return Infinity;
      const sum=base+chosen.value;
      const value=roundedUpper(sum,lambda);
      if(value<upper){upper=value;bestLambda=lambda;}
      if(upper<=cutoff)return upper;
      const next=(base+chosen.gain)/chosen.power;
      if (!Number.isFinite(next)||next<=0||Math.abs(next-lambda)<=lambda*1e-6)break;
      lambda=next;
    }
    if (members.length === 5 && groups.size === 5 && forced.length < 5) {
      // Tune lambda again with distinct supports. Repeating an unusually
      // strong support in the relaxation can skew the power/gain ratio.
      const columns = supportColumns(groups, required);
      lambda = bestLambda;
      let best;
      for (let i = 0; i < 3; i++) {
        const result = fixedRosterBound(columns, lambda, required.length, positional);
        if (!result) break;
        const value = roundedUpper(base + result.value, lambda);
        if (value <= cutoff) return value;
        if (!best || value < upper) best = result;
        upper = Math.min(upper, value);
        const next = (base + result.value) / result.weight - lambda;
        if (!Number.isFinite(next) || next <= 0 || Math.abs(next-lambda) <= lambda*1e-6) break;
        lambda = next;
      }
      if (best) onPairing?.(best);
      return upper;
    }
    if ((priceSupports || required.length) && forced.length < 5) {
      lambda=bestLambda;
      // Feasible matching gives a lower bound for this LINEAR objective (not
      // for native score). Its optimal five-position assignment is tiny.
      let feasible=Array(32).fill(-Infinity);feasible[0]=0;
      for(const e of solution.edges){
        const {gains,mean}=dataFor(e),next=Array(32).fill(-Infinity);
        for(let mask=0;mask<32;mask++)if(Number.isFinite(feasible[mask]))for(let i=0;i<5;i++)if(!(mask&(1<<i)))
          next[mask|(1<<i)]=Math.max(next[mask|(1<<i)],feasible[mask]+(metric==='maximumScore'?gains[i]:mean));
        feasible=next;
      }
      const lower=base+lambda*maximumPower+feasible[31];
      function priced(mandatory) {
        const prices=new Map();
        for(const group of groups.values())group.free=null;
        // Each required support occurs exactly once, so its dual price can
        // have either sign. Compare it separately even before its first use.
        for(const s of mandatory)prices.set(s,0);
        let best=upper;
        for(let iteration=0;iteration<12;iteration++){
          const chosen=assign(lambda,prices);
          if(!chosen)break;
          let priceSum=0;
          for(const price of prices.values())priceSum+=price;
          const sum=base+chosen.value+priceSum;
          best=Math.min(best,roundedUpper(sum,lambda,prices));
          if(best<=cutoff)break;
          const usage=new Map();
          for(let p=chosen;p.edge;p=p.previous)usage.set(p.edge.support,(usage.get(p.edge.support)??0)+1);
          if(usage.size===5 && mandatory.every(s=>usage.has(s)))break;
          const supports=new Set([...prices.keys(),...usage.keys()]);
          let norm=0;
          for(const s of supports){
            const d=(usage.get(s)??0)-1;
            if(d>0||prices.get(s)>0||mandatory.includes(s))norm+=d*d;
          }
          const step=.7*Math.max(0,sum-lower)/Math.max(1,norm);
          if(step<1e-12)break;
          for(const s of supports){
            const price=(prices.get(s)??0)+step*((usage.get(s)??0)-1);
            prices.set(s,mandatory.includes(s)?price:Math.max(0,price));
          }
        }
        return best;
      }
      // Signed prices only exclude losing partitions. Keep the original
      // priority of surviving nodes in budgeted and resumable searches.
      if(required.length && cutoff!==-Infinity){
        const tighter=priced(required);
        if(tighter<=cutoff)return tighter;
      }
      if(priceSupports)return priced([]);
    }
    return upper;
  };
}

// Each row is one fixed member. A mandatory support must be consumed
// before we can start skipping columns. Locks and bans are already applied.
function supportColumns(groups, required) {
  const columns = new Map(required.map(s => [s, []]));
  let member = 0;
  for (const group of groups.values()) {
    for (const data of group.edges) {
      const {support} = data.edge;
      if (!columns.has(support)) columns.set(support, []);
      columns.get(support)[member] = data;
    }
    member++;
  }
  return [...columns.values()];
}

// Low five bits are members, high five bits are skill positions. Only
// masks with equal cardinalities are reachable. Process larger sets first
// so one support can never be selected twice in the same column.
const masksBySize = Array.from({length: 6}, () => []);
for (let mask = 0; mask < 32; mask++) {
  let count = 0;
  for (let bits = mask; bits; bits &= bits - 1) count++;
  masksBySize[count].push(mask);
}
const rosterMasks = masksBySize.map(masks =>
  masks.flatMap(rows => masks.map(positions => rows | (positions << 5))));

function fixedRosterBound(columns, lambda, requiredCount, positional) {
  const scores = new Float64Array(1024).fill(-Infinity);
  const paths = new Int32Array(1024 * 5), weights = new Float64Array(25);
  scores[0] = 0;
  for (const [column, entries] of columns.entries()) {
    for (let row = 0; row < 5; row++) {
      const data = entries[row];
      if (!data) continue;
      const power = lambda * data.edge.weight;
      for (let p = 0; p < 5; p++)
        weights[5*row+p] = power + (positional ? data.gains[p] : data.mean);
    }
    for (let k = Math.min(4, column); k >= Math.min(column, requiredCount); k--) {
      for (const mask of rosterMasks[k]) {
        if (scores[mask] === -Infinity) continue;
        for (let row = 0; row < 5; row++) {
          if (mask & (1<<row) || !entries[row]) continue;
          for (let p = 0; p < 5; p++) {
            if (mask & (32<<p)) continue;
            const target = mask | (1<<row) | (32<<p);
            const sum = scores[mask] + weights[5*row+p];
            if (sum <= scores[target]) continue;
            scores[target] = sum;
            for (let m = 0; m < 5; m++) paths[target*5+m] = paths[mask*5+m];
            paths[target*5+row] = column;
          }
        }
      }
    }
  }
  if (scores[1023] === -Infinity) return null;
  // Match maximumPairing's stable slot order. Only the native evaluator
  // can turn this legal witness into an incumbent score.
  const edges = Array.from({length: 5}, (_, row) => columns[paths[1023*5+row]][row].edge);
  edges.sort((a,b) => a.key.localeCompare(b.key));
  return {value:scores[1023], edges, weight:edges.reduce((sum,e) => sum+e.weight, 0)};
}
