import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture} from './fixtures/gekisou-skill-fixture.mjs';
import {createGekisouSongCalculator} from '../src/lib/scoring-rules/gekisou-song-score.mjs';
import {estimateGekisouChart,fixedTeamBasis,fixedTeamDraft} from '../src/lib/fixed-team-score.mjs';

test('fixed formation uses the selected chart and drops song-bound inputs without changing growth or the leader',()=>{
  const {rules,chart,draft}=fixture();
  draft.selectedDifficulty='hard';
  draft.modifiers={growth:{'member-card-1':{level:1}},event:{id:4},apTimingPlan:{},performanceScenario:{profile:'explicit'}};
  const candidate={trackId:chart.trackId,difficulty:chart.difficulty};
  const scenario={ranks:[1,2,3],batches:1,seed:1234,frameRate:60};
  const input=fixedTeamDraft(draft,candidate);
  assert.equal(input.selectedDifficulty,'expert');
  assert.deepEqual(input.modifiers,{growth:draft.modifiers.growth});
  assert.equal(draft.modifiers.event.id,4);
  assert.deepEqual(input.slots,draft.slots);
  const direct=createGekisouSongCalculator(rules,chart,{scenario}).calculate(input);
  const row=estimateGekisouChart({rules,draft,chart,candidate,scenario});
  assert.deepEqual(row.sections,direct.sections);
  for (const key of ['expectedScore','minimumScore','maximumScore']) {
    const score=fixedTeamBasis(row,key);
    assert.equal(score.estimatedScore,direct[key]);
    assert.equal(score.scoreRank,undefined);
  }
  assert.throws(()=>fixedTeamBasis(row,'ap_timing'),/微操/);
});
