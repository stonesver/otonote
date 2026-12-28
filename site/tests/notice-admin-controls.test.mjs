import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {noticeState, matchNotice, confirmNotice} from '../../backend/admin/static/notices.mjs';
import {NOTICE_PAGES, noticeDatetime, noticeTimestamp, calendarDays,normalizeNoticePaths} from '../../backend/admin/static/notice-controls.mjs';

test('Beijing schedule round-trips independently of the browser timezone',()=>{
  const value='2026-10-20T00:15';
  const seconds=noticeTimestamp(value);
  assert.equal(new Date(seconds*1000).toISOString(),'2026-10-19T16:15:00.000Z');
  assert.equal(noticeDatetime(seconds),value);
  assert.equal(noticeTimestamp(''),null);
  assert.equal(noticeDatetime(null),'');
  for(const invalid of ['2026-02-30T12:00','2026-10-20T24:00','2026-10-20T10:60','invalid','2026-10-20'])assert.ok(Number.isNaN(noticeTimestamp(invalid)));
});

test('calendar starts on Monday, includes leap day and crosses year boundaries',()=>{
  const feb=calendarDays(2024,1);
  assert.equal(feb.length,42);
  assert.equal(feb[0].value,'2024-01-29');
  assert.equal(feb.filter(day=>day.current).length,29);
  assert.ok(feb.some(day=>day.value==='2024-02-29'&&day.current));
  const december=calendarDays(2026,11);
  assert.equal(december[0].value,'2026-11-30');
  assert.ok(december.some(day=>day.value==='2027-01-01'&&!day.current));
});

test('all-pages selection is exclusive and redundant scopes do not accumulate',()=>{
  assert.deepEqual(normalizeNoticePaths(['/recruitment/','/events/','/recruitment/']),['/recruitment/','/events/']);
  assert.deepEqual(normalizeNoticePaths(['/events/','/']),['/']);
});

test('page choices are unique logical routes with a real page or dynamic page template',()=>{
  const paths=NOTICE_PAGES.flatMap(([,items])=>items.map(([,path])=>path));
  assert.equal(new Set(paths).size,paths.length);
  for(const path of paths){
    assert.match(path,/^\/(?:[A-Za-z0-9_-]+\/)*$/);
    const file=new URL(`../src/pages${path}index.astro`,import.meta.url);
    const storyCategory=/^\/stories\/(main|extra|viewpoint|friendship)\/$/.test(path);
    assert.ok(existsSync(file)||storyCategory,`missing page: ${path}`);
  }
});


test('notice list classifies the public schedule and keeps unpublished changes in the draft filter',()=>{
  const row={revision:3,title:'更新',body:'新版资料',titleEn:'New data',region:'global',kind:'info',
    startsAt:3300,endsAt:3600,published:{revision:2,startsAt:1000,endsAt:2000}};
  assert.equal(noticeState(row,999),'scheduled');
  assert.equal(noticeState(row,1000),'active');
  assert.equal(noticeState(row,2000),'ended');
  assert.equal(matchNotice(row,'draft','DATA',1200),true);
  assert.equal(matchNotice(row,'active','国际服',1200),true);
  assert.equal(matchNotice(row,'scheduled','资料',1200),false);
  assert.equal(matchNotice(row,'all','日服',1200),false);
  row.published.revision=3;
  assert.equal(matchNotice(row,'draft','',1200),false);
  row.published=null;
  assert.equal(noticeState(row,1200),'draft');
  assert.equal(matchNotice(row,'draft','资料',1200),true);
});

test('publishing confirms draft scope, withdrawal confirms public revision, deletion warns of lost edits',t=>{
  const row={title:'维护提醒',paths:['/events/','/music/'],region:'jp',startsAt:noticeTimestamp('2026-10-20T00:15'),
    endsAt:null,revision:5,published:{revision:3,startsAt:null,endsAt:null}};
  const now=row.startsAt*1000;
  t.mock.method(Date,'now',()=>now);
  const publish=confirmNotice('publish',row,false)[1];
  assert.match(publish,/维护提醒.*\n.*日服.*活动.*音乐/);
  assert.match(publish,/2026-10-20 00:15 生效.*不自动结束/);
  assert.match(publish,/替换当前公开版本/);
  row.startsAt++;
  assert.match(confirmNotice('publish',row,false)[1],/立即撤下.*到生效时间才展示/);
  assert.match(confirmNotice('withdraw',row,true)[1],/公开版 v3.*草稿 v5「维护提醒」.*\n未保存/);
  assert.match(confirmNotice('delete',{...row,published:null},true)[1],/无法恢复.*\n未保存/);
});
