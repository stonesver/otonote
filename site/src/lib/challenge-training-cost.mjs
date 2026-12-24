// Reuse the card archive's destination stages. materialSummary also contains
// arena skills, so take only the live skill from the individual references.
export function trainingRequirements(cards){
 return Object.fromEntries(cards.map(card=>{
  const live=card.skillRefs.find(ref=>ref.slot==='live');
  const rows=[...card.materialSummary.filter(row=>row.usageKind!=='skill_level'),...(live?.materialRequirements??[])];
  return [card.cardId,rows.map(({itemId,stage,amount,usageKind})=>({
   itemId,stage,amount,field:usageKind==='member_awake'?'awake':usageKind==='skill_level'?'skillLevel':'rank'
  }))];
 }));
}

export function trainingCost(rules,formation,changed,materials){
 const items={},exp={member:0,support:0};
 let stages=0,skills=0,upgradeItems=0,tickets=0;
 for(const {id,kind,changes} of changed){
  for(const {field,from,to} of changes){
   if(field==='level'){
    const group=formation.card(id,kind)[`_${kind}CardLevelGroup`];
    const levels=rules.tables[kind==='member'?'MemberCardLevel':'SupportCardLevel'];
    const threshold=level=>levels.find(r=>r._group===group&&r._level===level)._exp;
    exp[kind]+=threshold(to)-threshold(from);
    continue;
   }
   if(field==='skillLevel')skills+=to-from;else stages+=to-from;
   for(const row of materials[id]??[]){
    if(row.field!==field||row.stage<=from||row.stage>to)continue;
    items[row.itemId]=(items[row.itemId]??0)+row.amount;
    if(row.itemId==='item-3')continue; // Coins are shared across upgrade types.
    if(field==='skillLevel')tickets+=row.amount;else upgradeItems+=row.amount;
   }
  }
 }
 return {exp,items,stages,skills,upgradeItems,tickets};
}

// Keep resource priorities explicit. There is no universal exchange rate
// between card-specific items, skill tickets, coins and experience.
export function compareTrainingPlans(a,b,preference){
 function priorities(row){
  const {exp,items,stages,skills,upgradeItems,tickets}=row.trainingCost;
  const axes=preference==='tickets'?[tickets,skills,stages,upgradeItems]:[stages,skills,upgradeItems,tickets];
  return [row.draft.modifiers.planningResult.trainedCardCount,...axes,items['item-3']??0,
   exp.member+exp.support,-row.minimumScore,-row.value];
 }
 const right=priorities(b);
 for(const [i,value] of priorities(a).entries())if(value!==right[i])return value-right[i];
 return 0;
}
