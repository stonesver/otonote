import {deferredTeamCards} from './fixed-team-inputs.mjs';
import {artifact,artifactGlob} from '../runtime/content.mjs';

export async function fixedTeamCards(locals,catalog,single=false) {
 const read=async()=>{
  const [{memberCards,supportCards,projections}]=await Promise.all([
   import('./inventory-catalog'), locals.teamInputs && preloadCardDetails()
  ]);
  return single ? {memberCards,supportCards,projections} : {memberCards,supportCards};
 };
 return locals.teamInputs?.deferCards ? deferredTeamCards(catalog,read) : read();
}

/** Start independent inputs together; runtime promises deduplicate template reads. */
export function preloadCardDetails(readGroup=artifactGlob) {
 return Promise.all(['skills','member-cards','support-cards'].map(name=>readGroup(`@projection-data/database-shards/${name}/*.json`)));
}

export async function preloadTeamWorkspaceData({readArtifact=artifact,readGroup=artifactGlob}={}) {
 await Promise.all([
  ...['projection/catalog.json','projection/release-index.json','projection/band-items.json','projection/global-systems.json','supplemental/formal-scoring-rules.json'].map(name=>readArtifact(name)),
  preloadCardDetails(readGroup)
 ]);
}
/** Avoid evaluating collection modules when a calculator already has the data. */
export async function loadTeamWorkspaceData(context,{
 loadPresentation=()=>import('./shared-team-presentation.mjs'),
 loadCollection=()=>Promise.all([import('./shared-team-data.mjs'),preloadTeamWorkspaceData()]).then(([module])=>module)
}={}) {
 const rules=context?.rules??context?.data?.formalRules??context?.data?.rules;
 if(context?.data?.memberCards&&rules){
  await context.data.loadCards?.();
  if(context.data.filterVisualOptions&&context.data.growthIcons)return {...context.data,formalRules:rules};
  const {sharedTeamPresentation}=await loadPresentation();
  return {...context.data,...sharedTeamPresentation(),formalRules:rules};
 }
 const {sharedTeamData}=await loadCollection();
 return sharedTeamData();
}
