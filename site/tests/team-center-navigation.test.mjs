import test from 'node:test';
import assert from 'node:assert/strict';
import {createTeamDraft, parseTeamDraftSearch} from '../src/lib/team-draft.mjs';
import {teamHref, teamSection, chartDestination} from '../src/lib/team-center-navigation.mjs';

const current = new URL('https://example.org/global/zh-TW/tools/team/?server=global-hmt&song=music-3&difficulty=hard');
const draft = createTeamDraft({selectedSongId:'music-3', selectedDifficulty:'hard',
  slots:[1,2,3,4,5].map(id=>({memberCardId:'member-card-'+id,supportCardId:'support-card-'+id})),
  modifiers:{event:{id:99},performanceScenario:{profile:'ap_timing'}}});
const row = {trackId:'music-5', difficulty:'expert', mode:'ordinary', eventId:99, scoreBasis:'ap_timing'};
test('switches stay in region without importing source song, team or stage',()=>{
  assert.equal(teamHref('stage',{params:{season:2,regulation:5,band:3}},current),
    '/global/zh-TW/tools/arena/?server=global-hmt&season=2&regulation=5&band=3');
  assert.equal(teamSection('batch',new URLSearchParams('eventMode=challenge')),'event');
  assert.equal(teamSection('batch',new URLSearchParams()),'free');
});
test('chart actions use the clicked difficulty and pass private formation in the fragment',()=>{
  for(const difficulty of ['hard','expert']){
    const url=new URL(chartDestination('single',draft,{...row,difficulty},current),current);
    const next=parseTeamDraftSearch(url.search,{},url.hash).draft;
    assert.deepEqual(next.slots,draft.slots);
    assert.equal(next.selectedSongId,'music-5');
    assert.equal(next.selectedDifficulty,difficulty);
    assert.equal(url.search,'?server=global-hmt');
  }
});
test('event and gekisou recompute without carrying micro timing or an unrelated event',()=>{
  for(const [screen,options] of [['single',{gekisou:true}],['event',{}]]){
    const url=new URL(chartDestination(screen,draft,row,current,options),current);
    const next=parseTeamDraftSearch(url.search,{},url.hash).draft;
    assert.equal(next.modifiers.performanceScenario,undefined);
    assert.equal(next.modifiers.event,undefined);
    assert.equal(url.searchParams.has('eventId'),false);
    assert.equal(url.searchParams.has('scoreRank'),false);
    if(screen==='single') assert.equal(url.searchParams.get('scoreMode'),'gekisou');
    else assert.equal(url.searchParams.get('apBasis'),'expectedScore');
  }
  const url=new URL(chartDestination('event',draft,{...row,mode:'challenge'},current),current);
  assert.equal(url.searchParams.get('eventId'),'99');
  assert.equal(url.searchParams.get('fromChart'),'1');
  assert.equal(draft.modifiers.event.id,99);
});
