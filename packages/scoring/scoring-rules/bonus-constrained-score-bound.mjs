import {createMaximumPairing} from './maximum-pairing.mjs';

/** Score upper bound inside a minimum-additive-bonus subspace. Nothing here
 * supplies a score or excludes a card. For lambda>0, mu>=0 and B>=T:
 *   S <= P*H <= (lambda*P+H)^2/(4*lambda)
 *   lambda*P+H <= base + maxMatching(lambda*p+gain+mu*bonus) - mu*T.
 * Matching retains character/support capacities, locked pairs and the leader.
 * Integer ceilings and an absolute outward allowance cover proxy arithmetic.
 */
export function createBonusConstrainedScoreBound({coefficients,spans,profileFor,metric}) {
  if(!coefficients?.length||coefficients.length>100000||!coefficients.every(v=>Number.isFinite(v)&&v>=0))return null;
  const prefix=[0];for(const value of coefficients)prefix.push(prefix.at(-1)+value);
  const total=prefix.at(-1),n=coefficients.length+1,u=2**-53;
  const epsilon=total*2*n*u/(1-n*u),baseCoefficient=total+epsilon;
  const positionGains=new Map();
  const gains=new Map([...spans].map(([signature,positions])=>{
    const values=positions.map(effects=>effects.reduce((sum,e)=>sum+Math.max(0,prefix[e.last]-prefix[e.first]+epsilon)*e.value,0));
    positionGains.set(signature,values);
    // A max over positions relaxes their uniqueness. For expected/minimum
    // score each member occurs in each position 24 times among 120 orders.
    return [signature,metric==='maximumScore'?Math.max(...values):values.reduce((a,b)=>a+b,0)/5];
  }));
  const bound=createBonusConstrainedScoreEnvelopeBound({baseCoefficient,gainFor:edge=>gains.get(profileFor(edge).signature)});
  bound.envelope.positionGainsFor=edge=>positionGains.get(profileFor(edge).signature);
  return bound;
}

// Keep the hot numeric accumulator outside the closures retained by probes.
function fillGains(available,gains,gainFor,gainIndex,profileGains){
  let largest=0;
  for(let i=0;i<available.length;i++){
    const edge=available[i];
    if(profileGains){
      const index=gainIndex(edge);
      if(Number.isNaN(profileGains[index]))gainFor(edge);
      gains[i]=profileGains[index];
    }else{
      const gain=gainFor(edge);
      if(!Number.isFinite(gain))return -1;
      gains[i]=gain;
    }
    if(!(gains[i]>=0))return -1;
    if(gains[i]>largest)largest=gains[i];
  }
  return Number.isFinite(largest)?largest:-1;
}

/** The same matching relaxation for an already conservative P-linear
 * envelope. A group may take per-edge and base maxima across normalized
 * charts. integerScore=false retains fractional score/threshold bounds. */
export function createBonusConstrainedScoreEnvelopeBound({baseCoefficient,gainFor:uncachedGainFor,integerScore=true,cutoff=-Infinity,gainIndex,gainCount}) {
  if(!Number.isFinite(baseCoefficient)||baseCoefficient<0||typeof uncachedGainFor!=='function')return null;
  // A chart group can share one value per skill and required-card class.
  // Read cached doubles directly when filling a grid, avoiding a boxed
  // return for each edge of each probe. Other callers use edge identity.
  const profileGains=gainIndex?new Float64Array(gainCount).fill(NaN):null;
  const gainCache=gainIndex?null:new WeakMap();
  const gainFor=gainIndex?edge=>{
    const index=gainIndex(edge);
    if(Number.isNaN(profileGains[index])){
      const gain=uncachedGainFor(edge);
      profileGains[index]=Number.isFinite(gain)?gain:Infinity;
    }
    return profileGains[index];
  }:edge=>{
    if(!gainCache.has(edge))gainCache.set(edge,uncachedGainFor(edge));
    return gainCache.get(edge);
  };
  const stats={matchingCalls:0};
  // matchingCache belongs to one immutable edge/bonus/mandatory-vertex
  // domain. Chart gains, thresholds and probe weights may change freely.
  const bound=function(available,forced,leader,solution,error,bonusFor,minBonus,constraints={},scoreCutoff=cutoff,matchingCache){
    bound.unconstrainedUpper=Infinity;
    const witnesses=bound.witnesses=[];
    if(!Number.isSafeInteger(minBonus)||minBonus<0||!Number.isFinite(error)||error<0||solution.weight<=0)return Infinity;
    let data=matchingCache?.data;
    if(!data){
      const length=available.length;
      const buffer=matchingCache?.buffer?.length>=4*length?matchingCache.buffer:new Float64Array(4*length);
      const powers=buffer.subarray(0,length),bonusValues=buffer.subarray(length,2*length);
      let largestPower=0,largestBonus=0;
      for(let i=0;i<available.length;i++){
        powers[i]=available[i].weight;
        const bonus=bonusFor(available[i]);if(!Number.isSafeInteger(bonus)||bonus<0)return Infinity;
        bonusValues[i]=bonus;
        largestPower=Math.max(largestPower,Math.abs(powers[i]));largestBonus=Math.max(largestBonus,bonus);
      }
      data={buffer,powers,bonusValues,largestPower,largestBonus,gains:buffer.subarray(2*length,3*length),probeWeights:buffer.subarray(3*length,4*length)};
      if(matchingCache)matchingCache.data=data;
    }
    const {powers,bonusValues,largestPower,largestBonus,gains,probeWeights}=data;
    const largestGain=fillGains(available,gains,gainFor,gainIndex,profileGains);
    if(largestGain<0)return Infinity;
    const base=baseCoefficient*(1+error),defer=matchingCache?.lastWitnessOnly;
    if(defer&&!integerScore){
      // Relax every position to the largest gain in this domain. Power
      // already has an exact maximum, so no pairing can exceed the product.
      const coarse=solution.weight*(base+5*largestGain)*(1+1e-10);
      if(coarse<scoreCutoff){
        bound.unconstrainedUpper=coarse;
        return coarse;
      }
    }
    const remember=result=>{
      if(!result)return;
      const row={edges:result.edges,weight:result.edges.reduce((s,e)=>s+e.weight,0),bonus:result.edges.reduce((s,e)=>s+bonusFor(e),0)};
      // The solver returns the same immutable edges in key order. Compare
      // the five references directly instead of serializing every probe.
      if(!witnesses.some(old=>old.edges.every((e,i)=>e===row.edges[i]))){
        if(witnesses.length>=16)witnesses.shift();
        witnesses.push(row);
      }
      return row;
    };
    const solve=matchingCache?.solve??createMaximumPairing({edges:available,required:forced.map(e=>e.key),
      requiredMembers:[...new Set([leader,...(constraints.memberRequired??[])])],requiredSupports:constraints.supportRequired??[],compact:true});
    if(matchingCache)matchingCache.solve=solve;
    const match=(weight,maximumWeight)=>{
      stats.matchingCalls++;
      // A future unsupported magnitude must loosen the bound, never silently
      // overflow an exact matching weight. Existing scoring errors still use
      // the normal search/fallback path.
      try{return solve(weight,maximumWeight);}catch{return null;}
    };
    const maximumBonus=()=>{
      const result=matchingCache?.bonusMaximum!==undefined?matchingCache.bonusMaximum:match(bonusValues,largestBonus);
      if(matchingCache)matchingCache.bonusMaximum=result;
      return result;
    };
    // The first unconstrained score probe alone can exclude the grade.
    // When only the last witness is needed it can also settle feasibility.
    if(!defer){
      const maximum=maximumBonus();
      if(!maximum)return Infinity;
      remember(maximum);
      if(maximum.weight<minBonus)return 0;
    }
    let lambda=base/solution.weight,upper=Infinity,feasibleAtCutoff=false;
    if(!Number.isFinite(lambda)||lambda<=0)return Infinity;
    const probe=(lambda,mu)=>{
      const magnitude=lambda*largestPower+largestGain+mu*largestBonus;
      if(!Number.isFinite(magnitude)||!Number.isFinite(mu*minBonus))return null;
      // Keep every arc below 2^30: maximumPairing's mandatory-vertex rewards
      // and all five augmentations remain safely inside binary64 integers.
      const scale=2**30/Math.max(1,magnitude),allowance=magnitude*1e-10;
      if(!Number.isFinite(scale)||scale<=0)return null;
      let maximumWeight=0;
      for(let i=0;i<available.length;i++){
        probeWeights[i]=Math.ceil((lambda*powers[i]+gains[i]+mu*bonusValues[i]+allowance)*scale);
        maximumWeight=Math.max(maximumWeight,Math.abs(probeWeights[i]));
      }
      const result=match(probeWeights,maximumWeight);
      if(!result)return null;
      const row=remember(result);
      const sum=base+result.weight/scale-mu*minBonus;
      // Subtraction may cancel large terms; inflate their absolute scale,
      // rather than multiplying the small residual by a relative epsilon.
      const outward=Math.max(0,sum)+(base+5*(magnitude+allowance)+mu*minBonus)*1e-10;
      const rawUpper=outward*outward/(4*lambda)*(1+1e-10);
      const scoreUpper=integerScore?Math.ceil(rawUpper):rawUpper;
      if(Number.isFinite(scoreUpper)){
        upper=Math.min(upper,scoreUpper);
        if(mu===0)bound.unconstrainedUpper=Math.min(bound.unconstrainedUpper,scoreUpper);
      }
      const gain=result.edges.reduce((s,e)=>s+gainFor(e),0);
      // A bonus-feasible matching reaching the cutoff in this relaxed
      // envelope means no tighter dual bound can exclude that grade here.
      // Keep the conservative upper already computed and let the caller
      // refine its actual card/chart domain. This is not a score or a proof
      // that the formation reaches the grade in the native calculator.
      if(Number.isFinite(scoreCutoff)&&scoreCutoff>0&&row.bonus>=minBonus
        &&row.weight*(base+gain)>=scoreCutoff)feasibleAtCutoff=true;
      return {...row,gain};
    };
    for(let iteration=0;iteration<3;iteration++){
      const initial=probe(lambda,0);if(upper<scoreCutoff||feasibleAtCutoff)return upper;if(!initial)break;
      if(defer&&iteration===0){
        const maximum=maximumBonus();
        if(!maximum)return Infinity;
        if(maximum.weight<minBonus)return 0;
        // Restore the original tie order before any further probes.
        witnesses.length=0;remember(maximum);remember(initial);
      }
      let chosen=initial;
      if(initial.bonus<minBonus){
        let lo=0,hi=(base+lambda*solution.weight)/Math.max(1,minBonus),low=initial,high;
        for(let i=0;i<12;i++){
          high=probe(lambda,hi);if(upper<scoreCutoff||feasibleAtCutoff)return upper;if(!high)break;
          chosen=high;if(high.bonus>=minBonus)break;
          lo=hi;low=high;hi*=2;
        }
        if(high?.bonus>=minBonus)for(let i=0;i<12;i++){
          // For fixed lambda each matching defines an affine function of mu.
          // Probe the crossing of the two bracketing witnesses instead of
          // repeatedly bisecting a segment with the same winning matching.
          // The crossing only chooses a probe: upward-rounded matching still
          // supplies every bound, including when quantization repeats a line.
          const cross=(lambda*(low.weight-high.weight)+low.gain-high.gain)/(high.bonus-low.bonus);
          const interpolated=cross>lo&&cross<hi,mid=interpolated?cross:(lo+hi)/2,row=probe(lambda,mid);
          if(upper<scoreCutoff||feasibleAtCutoff)return upper;if(!row)break;
          chosen=row;
          if(interpolated&&[low,high].some(end=>row.bonus===end.bonus&&row.weight===end.weight&&row.gain===end.gain))break;
          if(row.bonus<minBonus){lo=mid;low=row;}else {hi=mid;high=row;}
        }
        if(low.bonus<minBonus&&high?.bonus>=minBonus){
          // A convex combination meeting the bonus threshold is feasible in
          // the fractional matching relaxation. If even that point reaches
          // the grade, no dual probe of this envelope can exclude the node.
          // It is not a legal team and is never exposed as a score/witness.
          const t=(minBonus-low.bonus)/(high.bonus-low.bonus);
          chosen={weight:low.weight*(1-t)+high.weight*t,gain:low.gain*(1-t)+high.gain*t};
          if(Number.isFinite(scoreCutoff)&&scoreCutoff>0&&chosen.weight*(base+chosen.gain)>=scoreCutoff)return upper;
        }
      }
      const next=(base+chosen.gain)/chosen.weight;
      if(!Number.isFinite(next)||next<=0||Math.abs(next-lambda)<=lambda*1e-6)break;
      lambda=next;
    }
    return upper;
  };
  bound.stats=stats;bound.witnesses=[];bound.envelope={baseCoefficient,gainFor,gainIndex};
  return bound;
}
