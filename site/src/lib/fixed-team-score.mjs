import {createGekisouSongCalculator} from './scoring-rules/gekisou-song-score.mjs';
import {applyAPBasis} from './ap-grade.mjs';

// A fixed-team comparison uses one common AP scenario. Imported judgements,
// timing plans and event adapters belong to the original chart.
export function fixedTeamDraft(draft, row) {
  const modifiers={...draft.modifiers};
  delete modifiers.event;
  delete modifiers.apTimingPlan;
  delete modifiers.performanceScenario;
  return {...draft,modifiers,selectedSongId:row.trackId,selectedDifficulty:row.difficulty};
}

export function estimateGekisouChart({rules,draft,chart,candidate,scenario}) {
  const input=fixedTeamDraft(draft,candidate);
  const result=createGekisouSongCalculator(rules,chart,{scenario}).calculate(input);
  const {expectedScore,minimumScore,maximumScore,orderCount,power,scoreDistribution,sections,
    rankingBonus,sampleCount,randomSampling,standardError,warnings,inputHash}=result;
  return {...candidate,mode:'gekisou',expectedScore,minimumScore,maximumScore,orderCount,power,scoreDistribution,
    sections,rankingBonus,sampleCount,randomSampling,standardError,warnings,inputHash};
}

export function fixedTeamBasis(row,basis) {
  if (row.mode!=='gekisou') return applyAPBasis(row,basis);
  if (!['expectedScore','minimumScore','maximumScore'].includes(basis)) throw Error('激奏演出不支持 AP 微操。');
  return {...row,scoreBasis:basis,estimatedScore:row[basis]};
}
