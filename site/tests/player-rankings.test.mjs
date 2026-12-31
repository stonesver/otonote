import test from 'node:test';
import assert from 'node:assert/strict';
import {validateRankingResponse, rankingStatus, matchRankingEntry, findBestRankingMatch} from '../src/lib/player-rankings-ui.mjs';
import {eventRankingPath} from '../src/lib/event-ranking-links.mjs';
import {cutoffProgress, pointCutoffs, serverProgress, showPointSummary} from '../src/lib/player-ranking-points.mjs';
import {createRankingRow, validateHighScoreDeck, orderedDeckSlots, rankingCard, rankingCardLevel, rankingScoreAnomaly} from '../src/lib/player-ranking-decks.mjs';
import {installProgressDom} from './helpers/progress-dom.mjs';

test('score anomaly rule flags only the integer limit and clears on a corrected score',()=>{
  assert.equal(rankingScoreAnomaly(2147483647),'score-int32-max');
  for (const score of [0,17014421,2147483646,2147483648,'2147483647',null,undefined,NaN])
    assert.equal(rankingScoreAnomaly(score),null);
  const row={playerId:'same-player',score:2147483647};
  assert.equal(rankingScoreAnomaly(row.score),'score-int32-max');
  row.score=17014421;
  assert.equal(rankingScoreAnomaly(row.score),null);
});

const response = () => ({schemaVersion:1,serverId:'global-hmt',board:'music',eventId:'1',musicId:'100109',
  status:'available',boards:['music'],events:[{id:'1',name:'Event'}],songs:[{id:'100109',name:'Song'}],
  entries:[{playerId:'p',name:'<img onerror=alert(1)>',rank:1,score:123}],nextCursor:null,
  observedAt:'2026-09-30T00:00:00Z',expiresAt:'2026-09-30T00:15:00Z'});

test('automatic board selection accepts the collected song board but rejects foreign identities',()=>{
  const value=response();
  assert.equal(validateRankingResponse(value,'global-hmt','auto','',''),value);
  for(const args of [['global-en','auto','',''],['global-hmt','music','2',''],['global-hmt','music','1','100056']])
    assert.throws(()=>validateRankingResponse(value,...args));
});
test('malformed scores, duplicate players, timestamps and board kinds are rejected',()=>{
  for(const change of [v=>v.entries[0].score=NaN,v=>v.entries[0].rank=0,v=>v.entries.push(v.entries[0]),
    v=>v.entries=[null],v=>v.expiresAt='bad',v=>v.boards=['wrong'],v=>v.nextCursor={}]){
    const value=response();change(value);assert.throws(()=>validateRankingResponse(value,'global-hmt','auto','',''));
  }
});
test('an open page changes to stale when its observation expires',()=>{
  assert.equal(rankingStatus(response(),Date.parse('2026-09-30T00:14:59Z')),'available');
  assert.equal(rankingStatus(response(),Date.parse('2026-09-30T00:15:00Z')),'stale');
  assert.equal(rankingStatus({...response(),status:'unavailable'},Infinity),'unavailable');
});

test('event points show rank, player and points without a high-score team or power', t => {
  installProgressDom(t, {});
  const row = createRankingRow({rank:12, name:'Player', score:234567, playerId:'A', highScoreDeck:deck()},
    {en:true, points:true, scoreLabel:'Points'});
  const labels = node => [node.textContent, ...node.children.flatMap(labels)].filter(Boolean);
  assert.deepEqual(labels(row), ['12', 'P', 'Player', 'Points', '234,567']);
});

test('event reward cutoffs use only the ranks measured in this snapshot', () => {
  const event = {rewardRanks:[20, 100, 500]};
  const entries = [{rank:19, score:99}, {rank:20, score:85}, {rank:100, score:35}];
  const earlier = pointCutoffs({entries:entries.slice(0, 2)}, event);
  assert.deepEqual(earlier, [entries[1]]);
  assert.deepEqual(pointCutoffs({entries:entries.slice(2)}, event, earlier), entries.slice(1));
  const cutoffs = [entries[1], entries[2], {rank:500, score:12}];
  assert.deepEqual(pointCutoffs({cutoffs, entries}, event), cutoffs);
  assert.deepEqual(pointCutoffs({entries}, undefined), []);
});

test('all three Global servers compare the combined points to a shared goal, while JP counts its own points', () => {
  const event = {pointGoals:[5e9, 10e9, 40e9]};
  const globalProgress = {points:9e9, observedAt:response().observedAt};
  for (const [serverId, serverPoints] of [['global-hmt',6e9],['global-kr',3e9],['global-en',0]]) {
    const local = {serverId, serverPoints};
    const incomplete = serverProgress(local, event);
    assert.equal(incomplete.contribution, serverPoints);
    assert.equal(incomplete.target, undefined);
    assert.equal(incomplete.points, undefined);
    const combined = serverProgress({...local, globalProgress}, event);
    assert.equal(combined.contribution, serverPoints);
    assert.equal(combined.points, 9e9);
    assert.equal(combined.next, 10e9);
    assert.equal(combined.target, 40e9);
  }
  assert.equal(serverProgress(response(), event), null);
  const jp = serverProgress({serverId:'jp', serverPoints:0, globalProgress}, event);
  assert.equal(jp.points, 0);
  assert.equal(jp.next, 5e9);
});

test('two confirmed refreshes drive the milestone ETA and uncapped final total', () => {
  const capture = Date.parse('2026-12-30T09:00:00Z');
  const stamp = minutes => new Date(capture + minutes * 60_000).toISOString();
  const event = {startAt:stamp(-300), endAt:stamp(400), pointGoals:[5e9, 10e9, 15e9]};
  const globalProgress = {points:8e9, observedAt:stamp(0), oldestAt:stamp(-2), expiresAt:stamp(13),
    history:[[-100,1e9],[-90,5e9,true],[-45,6.5e9,true],[-20,7e9],[0,8e9,true]]
      .map(([offset,points,refreshed]) => ({observedAt:stamp(offset),points,refreshed}))};
  const data = {serverId:'global-en', board:'event-points', status:'available', observedAt:stamp(-1), expiresAt:stamp(14),
    serverPoints:2e9, pointHistory:[{observedAt:stamp(-15),points:1e9},{observedAt:stamp(-1),points:2e9}], globalProgress};
  const summary = serverProgress(data, event, capture);
  assert.equal(summary.hourly, 2e9);
  assert.equal(summary.minutes, 45);
  assert.equal(summary.next, 10e9);
  assert.equal(summary.eta, Date.parse(stamp(210)));
  assert.equal(summary.projectedFinal, 21_333_333_333);
  assert.equal(serverProgress(data, {...event,endAt:stamp(150)}, capture).afterEnd, true);
  const cleared = serverProgress(data, {...event,pointGoals:[8e9]}, capture);
  assert.equal(cleared.eta, undefined);
  assert.equal(cleared.projectedFinal, summary.projectedFinal);
  for (const override of [{forecastsPaused:true}, {status:'stale'}, {isFinal:true}, {eventState:'ended'}, {globalProgress:undefined},
    {globalProgress:{...globalProgress, history:globalProgress.history.slice(-1)}},
    {globalProgress:{...globalProgress, history:globalProgress.history.slice(-2)}},
    {globalProgress:{...globalProgress, history:[{observedAt:stamp(-10),points:8e9,refreshed:true}, globalProgress.history.at(-1)]}}]) {
    const row = serverProgress({...data, ...override}, event, capture);
    assert.equal(row.eta, undefined);
    assert.equal(row.afterEnd, undefined);
    assert.equal(row.projectedFinal, undefined);
  }
  for (const expiresAt of [null, stamp(0)]) {
    const historical = serverProgress({...data, globalProgress:{...globalProgress,expiresAt}}, event, capture);
    assert.equal(historical.fresh, false);
    assert.equal(historical.eta, undefined);
    assert.equal(historical.afterEnd, undefined);
    assert.equal(historical.projectedFinal, undefined);
  }
  const archived = serverProgress({...data, isFinal:true, serverPoints:undefined, observedAt:stamp(420)}, event, capture);
  assert.equal(archived.priorAt, stamp(-1));
  assert.equal(archived.contribution, 2e9);
  assert.equal(archived.points, 8e9);
});

test('a partial update or several identical captures do not masquerade as a three-server refresh', () => {
  const now = Date.parse('2026-12-30T09:00:00Z');
  const stamp = minutes => new Date(now + minutes * 60_000).toISOString();
  const event = {startAt:stamp(-400), endAt:stamp(180), pointGoals:[40e9]};
  const sample = (min,points,refreshed = false) => ({observedAt:stamp(min),points,refreshed});
  const progress = history => serverProgress({serverId:'global-hmt', status:'available', serverPoints:9e9,
    globalProgress:{points:history.at(-1).points, observedAt:stamp(0), expiresAt:stamp(14), history}}, event, now);
  const earlier = [sample(-150,12e9),sample(-120,17e9,true)];
  const recent = [sample(-30,20e9,true),sample(-20,20e9),sample(0,20.5e9)];
  const summary = progress([...earlier, ...recent]);
  assert.equal(summary.hourly, 2e9);
  assert.equal(summary.projectedFinal, 27e9);
  assert.equal(progress(recent).projectedFinal, undefined);
  assert.equal(progress([sample(-180,12e9,true),sample(-121,17e9,true),sample(0,17e9)]).projectedFinal, undefined);
  assert.equal(progress([sample(-45,17e9),sample(-30,17e9),sample(0,17e9)]).projectedFinal, undefined);
});

test('each local cutoff uses its own recent measurements even when three-server data is missing', () => {
  const now = Date.parse('2026-12-30T09:00:00Z');
  const stamp = minutes => new Date(now + minutes * 60_000).toISOString();
  const event = {startAt:stamp(-300), endAt:stamp(120)};
  const row = (offset, scores) => ({observedAt:stamp(offset),cutoffs:Object.entries(scores).map(([rank,score]) => ({rank:Number(rank),score}))});
  const cutoffHistory = [
    row(-70,{100:10,1000:8,2500:5}), row(-40,{100:100,1000:60,2500:25}), row(-20,{100:110,1000:90}),
    row(-4,{5000:10}), row(0,{100:120,1000:80,2500:25,5000:15,10000:5}),
  ];
  const data = {status:'available', serverId:'global-kr', observedAt:stamp(0), expiresAt:stamp(14),
    cutoffs:cutoffHistory.at(-1).cutoffs, cutoffHistory};
  const rows = cutoffProgress(data, event, now);
  assert.equal(rows[0].hourly, 30);
  assert.equal(rows[0].projectedFinal, 180);
  assert.equal(rows[1].hourly, undefined); // A score went down inside the window.
  assert.equal(rows[2].hourly, 0);
  assert.equal(rows[3].hourly, undefined); // The only two readings are four minutes apart.
  assert.ok(rows.slice(1).every(row => row.projectedFinal == null));
  for (const override of [{forecastsPaused:true}, {status:'stale'}, {expiresAt:stamp(0)}, {isFinal:true}, {eventState:'ended'},
    {cutoffHistory:undefined}, {cutoffHistory:cutoffHistory.slice(0,-1)}]) {
    assert.equal(cutoffProgress({...data,...override}, event, now)[0].projectedFinal, undefined);
  }
  assert.equal(cutoffProgress({...data,cutoffs:[]}, event, now).length, 0);
});

test('the board identifies incomplete data and historical totals even on a fresh server', t => {
  installProgressDom(t, {});
  const host = {replaceChildren(){this.children=[];}, append(child){this.children.push(child);},
    get childElementCount(){return this.children.length;}};
  const labels = node => [node.textContent, ...node.children.flatMap(labels)].filter(Boolean);
  const data = {...response(), board:'event-points', cutoffs:[], serverPoints:123};
  const event = {pointGoals:[500]};
  showPointSummary(host, data, event, false);
  assert.deepEqual(labels(host), ['本服贡献', '123 PT', '三服数据未齐，暂不显示累计进度。']);
  showPointSummary(host, {...data, globalProgress:{points:456, observedAt:data.observedAt, expiresAt:null}}, event, false);
  assert.ok(labels(host).some(label => label.includes('三服历史合计')));
  assert.ok(labels(host).includes('下一档 500，还差 44 PT'));
  showPointSummary(host, {...data, serverPoints:undefined}, event, true);
  assert.equal(host.hidden, true);
});
test('an explicit final record stays final after the live snapshot TTL',()=>{
  assert.equal(rankingStatus({...response(),isFinal:true,status:'stale'},Infinity),'available');
  assert.equal(rankingStatus({...response(),isFinal:true,status:'empty',entries:[]},Infinity),'empty');
});
test('event links use LiveMusic IDs and only offer configured boards',()=>{
  const event={id:1,ranking:{configured:{eventPoints:false,music:true,totalMusic:true}},challengeSongs:[{id:1,musicId:100109}]};
  assert.equal(eventRankingPath(event,'music',100109),'/rankings/?event=1&board=music&music=100109');
  assert.equal(eventRankingPath(event,'total-music'),'/rankings/?event=1&board=total-music');
  assert.equal(eventRankingPath(event,'event-points'),null);
  assert.equal(eventRankingPath(event,'music',1),null);
  assert.equal(eventRankingPath(event,'unknown'),null);
});

const deck = () => ({totalPower:2756699,cards:[{slot:0,performanceOrder:2,
  member:{masterId:59,exp:721000,rank:5,awake:4,liveSkillLevel:null,performanceSkillLevel:null},
  support:{masterId:61,exp:0,rank:5}}]});
test('high score teams accept absent optional data but reject ambiguous or unsafe slots',()=>{
  validateHighScoreDeck(null);validateHighScoreDeck(deck());
  for(const mutate of [d=>d.cards.push(d.cards[0]),d=>d.cards[0].slot=5,d=>d.cards[0].performanceOrder=true,
    d=>d.totalPower=-1,d=>d.cards[0].member.masterId=0,d=>d.cards[0].member.liveSkillLevel=0]){
    const value=deck();mutate(value);assert.throws(()=>validateHighScoreDeck(value));
  }
  const value=response();value.entries[0].highScoreDeck={cards:'bad'};
  assert.throws(()=>validateRankingResponse(value,'global-hmt','auto','',''));
});
test('card kinds never collide and incomplete decks retain five explicit positions',()=>{
  const catalog={member:{59:{name:'Member'}},support:{59:{name:'Support'}}};
  assert.equal(rankingCard('member',59,catalog).name,'Member');
  assert.equal(rankingCard('support',59,catalog).name,'Support');
  assert.equal(rankingCard('support',999,catalog),undefined);
  const slots=orderedDeckSlots(deck());assert.equal(slots.length,5);
  assert.equal(slots[0].member.masterId,59);assert.equal(slots[0].performanceOrder,2);
  assert.equal(slots[1].member,null);assert.equal(slots[1].performanceOrder,null);
});

test('activity schedules and final archives stay separate from snapshot freshness',async()=>{
  const {rankingEvents,filterRankingEvents,rankingEventLabel}=await import('../src/lib/player-ranking-events.mjs');
  const definitions=[{id:3,name:'Now',startAt:'2026-10-18T12:00:00+08:00',endAt:'2026-10-25T12:00:00+08:00',bandIds:['1'],attributes:[2]},
    {id:4,name:'Next',startAt:'2026-10-26T12:00:00+08:00',endAt:'2026-11-01T12:00:00+08:00',bandIds:['2']}];
  const records=rankingEvents(definitions,[{id:'2',name:'Archive',isFinal:true}],Date.parse('2026-10-18T20:00:00+08:00'));
  assert.deepEqual(records.map(item=>item.state),['active','upcoming','ended']);
  assert.deepEqual(filterRankingEvents(records,'1').map(item=>item.id),['3']);
  assert.deepEqual(filterRankingEvents(records,'2').map(item=>item.id),['4']);
  assert.equal(filterRankingEvents(records,'missing').length,0);
  assert.equal(filterRankingEvents(records,'').length,3);
  assert.equal(rankingEventLabel(records[2]),'Archive · 已结束 · 最终记录');
  assert.deepEqual(records[0].attributes,[2]);
  assert.equal(rankingEvents(definitions,[],Date.parse('2026-10-25T12:00:01+08:00')).find(item=>item.id==='3').state,'ended');
});

test('public profile images reject foreign origins and credentials',async()=>{
  const {validatePlayerProfile}=await import('../src/lib/player-ranking-decks.mjs');
  const url='https://l14-prod-hk-patch-sirius.gamerfusiontech.com/profile/test.png';
  validatePlayerProfile(null);validatePlayerProfile({avatarMasterId:59,profileCardImages:[url]});
  for(const profile of [{avatarMasterId:true,profileCardImages:[]},{profileCardImages:['https://evil.example/test.png']},
    {profileCardImages:[url+'?token=private']},{profileCardImages:[url+'#fragment']},{profileCardImages:[url.replace('https:','http:')]},
    {profileCardImages:[(()=>{const image=new URL(url);image.username='EXAMPLE_USER';image.password='EXAMPLE_PASSWORD';return image.href;})()]}]) assert.throws(()=>validatePlayerProfile(profile));
  const value=response();value.entries[0].profile={profileCardImages:['https://evil.example/test.png']};
  assert.throws(()=>validateRankingResponse(value,'global-hmt','auto','',''));
});


test('band links and refresh preserve an empty band instead of selecting another band',async()=>{
  const {rankingEventForBand}=await import('../src/lib/player-ranking-events.mjs');
  const events=[{id:'3',bandIds:['2']},{id:'2',bandIds:['2']},{id:'1',bandIds:['1']}];
  assert.equal(rankingEventForBand(events,'1','3'),'1');
  assert.equal(rankingEventForBand(events,'2','2'),'2');
  assert.equal(rankingEventForBand(events,'missing','3'),'');
  assert.equal(rankingEventForBand(events,'','99'),'99');
});

test('the default page selects an ongoing unranked event and preserves archive selection', async () => {
  const {rankingEventForBand, isUnrankedEvent} = await import('../src/lib/player-ranking-events.mjs');
  const flags = {eventPoints:false, music:false, totalMusic:false};
  const trial = {id:'8', state:'active', rankingConfigured:flags};
  const archive = {id:'7', state:'ended', isFinal:true};
  const events = [trial, archive];
  assert.equal(rankingEventForBand(events, ''), '8');
  assert.equal(rankingEventForBand(events, '', '7'), '7');
  assert.equal(rankingEventForBand([archive], ''), '');
  assert.equal(isUnrankedEvent(trial, [archive]), true);
  assert.equal(isUnrankedEvent(trial, [archive, {id:'8'}]), false);
  for (const rankingConfigured of [undefined, {music:false}, {...flags, totalMusic:true}]) {
    const event = {...trial, rankingConfigured};
    assert.equal(isUnrankedEvent(event), false);
    assert.equal(rankingEventForBand([event, archive], ''), '');
  }
  assert.equal(rankingEventForBand([{...trial, state:'upcoming'}, archive], ''), '');
});

test('configured total score boards remain selectable before capture without inventing results',async()=>{
 const {availableRankingBoards}=await import('../src/lib/player-ranking-events.mjs');
 assert.deepEqual(availableRankingBoards({rankingConfigured:{music:true,totalMusic:true}},['music'],'music'),['music','total-music']);
 assert.deepEqual(availableRankingBoards({rankingConfigured:{totalMusic:false}},[]),[]);
 assert.deepEqual(availableRankingBoards({},[],'total-music'),['total-music']);
 const value=response();value.board='total-music';value.musicId='';value.boards=['total-music'];value.songs=[];
 assert.equal(validateRankingResponse(value,'global-hmt','total-music','1',''),value);
});

test('rankingCardLevel computes level from exp curves, clamps to awake/rank caps, and falls back gracefully', () => {
  const catalog = {
    member: {
      101: { rarity: 3 },
      102: { rarity: 4 },
    },
    support: {
      201: { rarity: 3 },
    },
    growthCurves: {
      'member:3': {
        curve: [[1, 0], [20, 12000], [40, 85000], [50, 150000], [60, 260000]],
        limits: { 1: 40, 2: 45, 3: 50, 4: 55, 5: 60 },
      },
      'support:3': {
        curve: [[1, 0], [30, 35000], [40, 75000], [50, 140000], [60, 240000]],
        limits: [40, 45, 50, 55, 60],
      },
    },
  };
  assert.equal(rankingCardLevel({ masterId: 101, exp: 160000, awake: 5 }, 'member', catalog), 50);
  assert.equal(rankingCardLevel({ masterId: 101, exp: 300000, awake: 2 }, 'member', catalog), 45);
  assert.equal(rankingCardLevel({ masterId: 201, exp: 260000, rank: 3 }, 'support', catalog), 50);
  assert.equal(rankingCardLevel({ masterId: 201, exp: 260000, rank: 5 }, 'support', catalog), 60);
  assert.equal(rankingCardLevel({ masterId: 102, exp: 50000, awake: 5 }, 'member', catalog), null);
  assert.equal(rankingCardLevel({ masterId: 101, rank: 5 }, 'member', catalog), null);
  assert.equal(rankingCardLevel(null, 'member', catalog), null);
});

test('matchRankingEntry and findBestRankingMatch locate entries by rank, playerId, player name, and combined queries without false ID prefix matches', () => {
  const entries = [
    { rank: 1, playerId: '20482001', name: '星野千夏' },
    { rank: 12, playerId: '20482012', name: '白石千夏' },
    { rank: 20, playerId: '20482020', name: '千夏' },
  ];
  assert.deepEqual(matchRankingEntry(entries[1], '#12'), { kind: 'rank', score: 100 });
  assert.deepEqual(matchRankingEntry(entries[1], '第12名'), { kind: 'rank', score: 100 });
  assert.deepEqual(matchRankingEntry(entries[1], '12'), { kind: 'rank', score: 100 });
  // Searching "20" must match ONLY rank 20, never partial playerId "20482001"
  assert.equal(matchRankingEntry(entries[0], '20'), null);
  assert.deepEqual(matchRankingEntry(entries[2], '20'), { kind: 'rank', score: 100 });
  assert.deepEqual(findBestRankingMatch(entries, '20').map(item => item.entry.rank), [20]);

  assert.deepEqual(matchRankingEntry(entries[1], '20482012'), { kind: 'id', score: 96 });
  assert.deepEqual(matchRankingEntry(entries[1], 'id:20482012'), { kind: 'id', score: 100 });
  assert.deepEqual(matchRankingEntry(entries[2], '千夏'), { kind: 'name', score: 96 });
  assert.deepEqual(matchRankingEntry(entries[0], '千夏'), { kind: 'name-partial', score: 82 });
  // When an exact name match exists (score 96), findBestRankingMatch filters out partial matches
  assert.deepEqual(findBestRankingMatch(entries, '千夏').map(item => item.entry.rank), [20]);
  // Combined query: rank + id or rank + name
  assert.deepEqual(findBestRankingMatch(entries, '12 20482012').map(item => item.entry.rank), [12]);
  assert.deepEqual(findBestRankingMatch(entries, '#12 白石千夏').map(item => item.entry.rank), [12]);
  assert.deepEqual(findBestRankingMatch(entries, '12 20482001'), []);
  // Explicit mode filtering
  assert.deepEqual(findBestRankingMatch(entries, '20', 'rank').map(item => item.entry.rank), [20]);
  assert.deepEqual(findBestRankingMatch(entries, '20482001', 'id').map(item => item.entry.rank), [1]);
  assert.deepEqual(findBestRankingMatch(entries, '星野', 'name').map(item => item.entry.rank), [1]);
  assert.equal(matchRankingEntry(entries[0], '不存在'), null);
  assert.deepEqual(findBestRankingMatch(entries, ''), []);
});
