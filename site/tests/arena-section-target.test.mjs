import test from 'node:test';
import assert from 'node:assert/strict';
import {singleSectionResults} from '../src/lib/arena-section-target.mjs';

test('single-section thresholds compare each replay maximum, then weight chart ratios',()=>{
  const sample=(...values)=>({sections:values.map(luckPoints=>({luckPoints,just:7}))});
  const team={songs:[
    {samples:[sample(1333,1500,1),sample(500,500,500)]},
    {samples:[sample(1333,0,0)]}
  ]};
  const songs=[{weight:1},{weight:3}];
  const result=singleSectionResults(team,songs,2,1333);
  assert.deepEqual(result.rows.map(r=>r.met),[1,1]);
  assert.equal(result.rows[0].bestMean,1000);
  assert.equal(result.ratio,0.875);
  assert.equal(singleSectionResults(team,songs,3,8).ratio,0);
  assert.throws(()=>singleSectionResults(team,songs,2,0));
  assert.throws(()=>singleSectionResults(team,songs,1,1));
});
