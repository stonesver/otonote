import {withAPTimingBasis} from './ap-grade.mjs';
import {mergeTeamForTool} from './team-workspace-compatibility.mjs';
// Farming uses on-time estimates even when the imported team has a timing plan.
// A cycle shares the collection; each stage owns its scoring basis and scope.
export function eventYieldStageInput(input,mode){
 input={basis:'minimumScore',...input,draft:withAPTimingBasis(input.draft,'expectedScore')};
 if(mode!=='challenge'||input.mode!=='ordinary'||!input.includeChallenge)return {...input,mode};
 const bandScope=input.challengeBandScope??'all';
 if(!['all','same'].includes(bandScope))throw Error('无效的后续挑战乐队范围');
 const constraints={...input.constraints};
 if(bandScope!=='same'){delete constraints.bandId;delete constraints.supportBandId;}
 if(input.challengeScope==='saved'){
   if(!input.challengeDraft)throw Error('请选择后续挑战队伍');
   const draft=mergeTeamForTool(input.draft,input.challengeDraft);
   delete draft.modifiers.performanceScenario;
   delete draft.modifiers.event;
   return {...input,mode,draft,scope:'selected',constraints,basis:input.challengeBasis??'minimumScore',rewardCards:[]};
 }
 return {...input,mode,scope:input.challengeScope&&input.challengeScope!=='same'?input.challengeScope:input.scope,
   constraints,basis:input.challengeBasis??'minimumScore'};
}

export function eventYieldChallengeBandNote(input,summary=''){
 if(input.mode!=='ordinary'||!input.includeChallenge)return '';
 return input.challengeBandScope==='same'
   ? `后续挑战：沿用普通阶段的乐队筛选（${summary||'当前不限乐队'}）。`
   : '后续挑战：不限乐队，不受普通阶段的成员和留影乐队筛选限制。';
}
