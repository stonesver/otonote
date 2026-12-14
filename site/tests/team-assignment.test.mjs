import test from 'node:test';
import assert from 'node:assert/strict';
import {assignmentSnapshot,readAssignment} from '../src/lib/team-assignment.mjs';
import {createSharedTeamRules} from './fixtures/shared-team-rules.mjs';
import {createTeamDraft} from '../src/lib/team-draft.mjs';
import {createTeamWorkspaceStore} from '../src/lib/team-workspace-store.mjs';

test('coverage exports only selected formations, preserving chart identity without updating saved teams',()=>{
 const rules=createSharedTeamRules();
 const store=createTeamWorkspaceStore({rules,context:{region:'global',serverId:'global-hmt'},storage:{getItem:()=>null}});
 const charts=['expert','hard'].map(difficulty=>({trackId:'music-1',difficulty}));
 const draft=createTeamDraft({slots:[1,2,3,4,5].map(id=>({memberCardId:'member-card-'+id,supportCardId:'support-card-'+id})),
   modifiers:{growth:{'member-card-6':{level:5}}}});
 const result={sourceReleaseId:rules.sourceReleaseId,mode:'ordinary',
   matrix:{candidates:[{id:'a',draft,name:'A'},{id:'b',draft,name:'B'}]},
   portfolio:{selectedIds:['a'],rows:charts.map(c=>({...c,candidateId:'a',expectedScore:1024,weight:1}))}};
 const file=JSON.parse(JSON.stringify(assignmentSnapshot(result,store)));
 const restored=readAssignment(file,store,charts);
 assert.deepEqual(restored.rows,result.portfolio.rows);
 assert.equal(restored.teams.length,1);
 assert.deepEqual(restored.teams[0].draft.slots,draft.slots);
 assert.deepEqual(restored.teams[0].draft.modifiers.growth,{});
 assert.equal(draft.modifiers.growth['member-card-6'].level,5);
 assert.throws(()=>readAssignment({...file,serverId:'global-en'},store,charts),/区服/);
 assert.throws(()=>readAssignment({...file,sourceReleaseId:'old'},store,charts),/资料/);
 assert.throws(()=>readAssignment({...file,rows:[file.rows[1],file.rows[1]]},store,charts),/重复/);
 assert.throws(()=>readAssignment(file,store,[charts[0]]),/不可用/);
 assert.equal(store.read().teams.length,0);
});
