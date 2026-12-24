import {resolveGrowthScenario,prepareGrowthCandidate} from './scoring-rules/growth-scenarios.mjs';

export function projectTrainingRow(rules,scenario,row){
 const {targetDraft}=prepareGrowthCandidate(rules,scenario,row.draft);
 return {...row,draft:targetDraft,delta:null,comparison:null};
}

// Both searches use the saved collection, never a previous team's growth or
// temporary reward cards. The arena skill has no effect on challenge songs.
export function challengeTraining({rules,draft,inventory}){
 const selected={slots:draft.slots};
 const options={scope:'owned',inventory};
 const {plan:{targets}}=resolveGrowthScenario(rules,selected,{...options,plan:{mode:'maximum'}});
 for(const id of inventory.memberCardIds){
  targets[id].gekisouSkillLevel=inventory.growth[id].gekisouSkillLevel;
 }
 const scenario=resolveGrowthScenario(rules,selected,{...options,plan:{mode:'target',targets}});
 return {
  current:{...scenario.inventory,growth:inventory.growth},
  maximum:{...scenario.inventory,growth:targets},
  project(result){
   return {...result,results:result.results.map(row=>projectTrainingRow(rules,scenario,row))};
  }
 };
}
