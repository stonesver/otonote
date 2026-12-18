import test from 'node:test';
import assert from 'node:assert/strict';
import {mostNotes,trialTasks,trialCharts} from '../src/lib/trial-tasks.mjs';

const data={rules:{tables:{
  Event:[{_id:1,_eventType:1},{_id:2,_eventType:2}],
  TryMission:[{_eventId:2,_id:1,_missionType:160,_achievementCount:10,_musicLevel:18,
    _useMusicDifficulty:true,_musicDifficulty:2,_isTryMusicOnly:true,_bandId:3}],
  TryMusic:[{_eventId:2,_liveMusicId:1}],
  LiveMusic:[{_id:1,_gekisouMission1:2,_gekisouMission2:3,_gekisouMission3:3}]
}},tracks:[{id:'music-1',title:'test',bandIds:['band-3']}],
 charts:['easy','hard','expert'].map((difficulty,i)=>({trackId:'music-1',difficulty,level:17+i,analysisDataUrl:'chart'}))};
test('trial rules are bound to event, band, difficulty, song pool and matching sections',()=>{
 assert.deepEqual(trialTasks(data.rules.tables,1),[]);
 const [task]=trialTasks(data.rules.tables,2);
 assert.deepEqual(trialCharts(data,task).map(c=>c.difficulty),['hard','expert']);
 assert.deepEqual(trialCharts(data,task,'expert')[0].sections,[2,3]);
 assert.equal(trialCharts(data,{...task,band:4}).length,0);
 assert.equal(trialCharts(data,{...task,section:1}).length,0);
 assert.equal(trialCharts(data,{...task,levelFloor:20}).length,0);
 assert.equal(trialCharts(data,{...task,supported:false}).length,0);
});
test('largest matching single section counts both boundary events, never sums sections',()=>{
 const timeline={gekisouRanges:[{startMs:0,endMs:9},{startMs:10,endMs:20},{startMs:30,endMs:50}],
  events:[0,2,3,4,5,10,11,20,29,31,33].map(timeMs=>({timeMs}))};
 assert.deepEqual(mostNotes(timeline,[2,3]),{index:2,notes:3});
 assert.throws(()=>mostNotes(timeline,[4]),/缺少/);
});
