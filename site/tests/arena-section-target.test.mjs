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
  assert.throws(()=>singleSectionResults(team,songs,4,1));
});

test('COMBO and personal score require the same replay including section bonuses',()=>{
  const sample=(combo,noteScore)=>({noteScore,sections:[combo,1,1].map(combo=>({combo,just:99,bonuses:[10,0]}))});
  const team={songs:[{samples:[sample(8,69),sample(7,100)]}]};
  const result=(target,rank)=>singleSectionResults(team,[{weight:1}],1,target,rank?{target:100,rank}:null);
  assert.equal(result(8).ratio,.5);
  assert.equal(result(null,1).ratio,.5);
  assert.equal(result(8,1).ratio,0);
  team.songs[0].samples[0].noteScore++;
  assert.equal(result(8,1).ratio,.5);
  assert.equal(result(8,2).ratio,0);
  assert.equal(result(8,1).scoreMean,115);
});
