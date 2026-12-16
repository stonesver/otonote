#!/usr/bin/env node
/** Run against a local preview with scoring content: node tools/workbench_browser_regression.cjs BASE_URL */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function playwright() {
  if (process.env.PLAYWRIGHT_PATH) return require(process.env.PLAYWRIGHT_PATH);
  const cache = path.join(process.env.HOME || '', '.npm', '_npx');
  for (const entry of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const candidate = path.join(cache, entry, 'node_modules', 'playwright');
    if (fs.existsSync(path.join(candidate, 'package.json'))) return require(candidate);
  }
  throw Error('Set PLAYWRIGHT_PATH to the installed playwright package');
}

async function checkAccount(page) {
  const dialog = page.locator('.task-account-dialog');
  await page.locator('.task-account-entry').click();
  const allCharacters=async()=>{
    await dialog.getByRole('tab',{name:'角色评级'}).click();
    await dialog.locator('[data-filter-val="all"]').click();
  };
  const search=dialog.getByRole('searchbox',{name:'搜索角色'});
  await allCharacters();
  const row = dialog.locator('.acc-char-item').first();
  const rank = row.getByRole('spinbutton');
  assert.equal(await dialog.getByRole('spinbutton', {name:/回忆/}).count(),0,'unverified memory input must not be exposed');
  assert.ok(!/回忆/.test(await dialog.innerText()),'no memory labels or instructions');
  await rank.fill('1'); await rank.press('Tab');
  await row.getByRole('button', {name:/^减少/}).click();
  assert.equal(await rank.inputValue(), '1', 'rank cannot fall below its lower bound');
  await row.getByRole('button', {name:/^增加/}).click();
  assert.equal(await rank.inputValue(), '2');
  await rank.fill('20'); await rank.press('Tab');
  await search.fill('no-such-character-000');
  assert.ok(!await row.isVisible(),'search hides unrelated characters');
  await search.fill('');
  assert.equal(await rank.inputValue(),'20','filtering retains edits');
  await rank.fill('-1');await rank.press('Tab');
  await search.fill('no-such-character-000');
  await dialog.getByRole('button',{name:'应用加成',exact:true}).click();
  assert.ok(await dialog.evaluate(n=>n.open),'invalid hidden inputs must block applying');
  assert.ok(await rank.isVisible(),'invalid character is brought back into view');
  await rank.fill('20');await rank.press('Tab');
  const name=await row.locator('label > span').first().innerText();
  await search.fill(name);
  assert.ok(await dialog.locator('.acc-char-item:visible').count()>=1);
  await dialog.getByRole('button', {name:'评级全满',exact:true}).click();
  assert.equal(await search.inputValue(),name,'batch actions preserve the character filter');
  assert.equal(await rank.inputValue(), await rank.getAttribute('max'));
  const widths = await dialog.locator('.acc-char-item input').evaluateAll(inputs => inputs
    .filter(input => input.getClientRects().length).map(input => {
      const style = getComputedStyle(input), box = input.getBoundingClientRect();
      const control = input.parentElement.getBoundingClientRect();
      return {content:input.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),
        contained:box.left>=control.left&&box.right<=control.right};
    }));
  assert.ok(widths.length && widths.every(row => row.content >= 48 && row.contained), 'numeric values must fit visibly inside their steppers');
  assert.ok(await dialog.locator('.acc-char-item .task-number-stepper button').evaluateAll(buttons=>buttons
    .filter(button=>button.getClientRects().length).every(button=>{
      const box=button.getBoundingClientRect(),control=button.parentElement.getBoundingClientRect();
      return box.left>=control.left&&box.right<=control.right;
    })), 'both stepper buttons must remain fully visible');
  assert.ok(await dialog.evaluate(n => n.scrollWidth <= n.clientWidth + 1), 'dialog must not overflow horizontally');
  await dialog.getByRole('button', {name:'应用加成',exact:true}).click();
  await page.locator('.task-account-entry').click();
  await allCharacters();
  assert.equal(await rank.inputValue(), await rank.getAttribute('max'), 'applied values survive reopening');
  await rank.fill('7'); await rank.press('Tab');
  await dialog.getByRole('button', {name:'取消',exact:true}).click();
  await page.locator('.task-account-entry').click();
  await allCharacters();
  assert.equal(await rank.inputValue(), await rank.getAttribute('max'), 'cancel does not change the calculation');
  await search.fill('no-such-character-000');
  assert.equal(await dialog.locator('.acc-char-item:visible').count(),0);
  assert.ok(await dialog.locator('.task-character-empty').isVisible());
  await search.fill('');
  await dialog.locator('[data-filter-val^="band:"]').first().click();
  const count=await dialog.locator('.acc-char-item:visible').count();
  assert.ok(count>0 && count<=5,'only the selected band is visible');
  await dialog.getByRole('button', {name:'取消',exact:true}).click();
}

// Quick estimates and follow-up challenges exist only in challenge events.
async function selectChallengeEvent(page) {
  const host=page.locator('event-efficiency-tool');
  if(!await host.evaluate(h=>h.isTrial()))return;
  assert.ok(await page.locator('[data-event-task=quick]').isHidden());
  assert.ok(await page.locator('.tc-trial-entry').isVisible());
  const challenge=await host.evaluate(h=>[...h.q('event').options].find(o=>
    h.data.rules.tables.Event.some(e=>e._id===Number(o.value)&&e._eventType===1))?.value);
  assert.ok(challenge,'challenge regression needs a published challenge event');
  await page.locator('select[data-event]').selectOption(challenge);
  assert.ok(await page.locator('.tc-trial-entry').isHidden());
}

async function checkEventSettings(page, width) {
  await selectChallengeEvent(page);
  const desktop=width>=980;
  const phase=page.locator('.tc-phase');
  const disclosure=phase.locator('summary').first();
  const challenge=page.locator('[data-yield-challenge-settings]');
  assert.equal(await challenge.isVisible(),desktop);
  assert.equal(await page.locator('[data-yield-level]').isVisible(),desktop);
  assert.equal(await page.locator('[data-yield-card-bands]').isVisible(),desktop);
  assert.equal(await page.locator('.event-status-filter').isVisible(),desktop);
  if (!desktop) await disclosure.click();
  await phase.locator('[data-yield-basis]').selectOption('expectedScore');
  await disclosure.click();
  assert.ok(await challenge.isHidden());
  assert.match(await disclosure.innerText(),/平均分/);
  await disclosure.click();
  assert.equal(await phase.locator('[data-yield-basis]').inputValue(),'expectedScore');
  await phase.getByRole('button',{name:'只比较当前阶段'}).click();
  assert.ok(await challenge.isHidden());
  await phase.getByRole('button',{name:'普通＋后续挑战'}).click();
  assert.ok(await challenge.isVisible());

  await clickPinnedEventTab(page,'[data-event-task=challenge]');
  assert.ok(await page.locator('.task-event-rush-songs').isVisible());
  await page.locator('[data-event-task=team]').click();
}

async function clickPinnedEventTab(page,selector) {
  const viewport=page.viewportSize();
  await page.setViewportSize({width:viewport.width,height:540});
  await page.evaluate(()=>window.scrollTo({top:300,behavior:'instant'}));
  const primary=await page.locator('.tc-primary-nav').boundingBox();
  const secondary=await page.locator('.tc-play-header .tc-modes').boundingBox();
  assert.ok(await page.evaluate(()=>scrollY>200));
  assert.equal(primary.y,await page.evaluate(()=>document.querySelector('.site-header').getBoundingClientRect().bottom));
  assert.ok(Math.abs(secondary.y-primary.y-primary.height)<1,'both navigation rows stay below the site header');
  // Locator.click scrolls the sticky row back to its original position before the click.
  const tab=await page.locator(selector).boundingBox();
  await page.mouse.click(tab.x+tab.width/2,tab.y+tab.height/2);
  assert.equal(await page.evaluate(()=>scrollY),0);
  await page.setViewportSize(viewport);
}

async function checkPerformanceTabs(page, screen) {
  const host=page.locator('team-center-nav');
  const initial=await host.elementHandle();
  const roster=()=>page.locator('team-draft-workbench, scoring-research-workbench, team-center').evaluate(h=>
    [h.draft.selectedSongId,h.draft.selectedDifficulty,h.draft.slots.map(slot=>slot.memberCardId)]);
  const before=await roster();
  for (const mode of ['gekisou','ordinary']) {
    await host.locator('[data-performance='+mode+']').click();
    assert.ok(await initial.evaluate(nav=>nav.isConnected),'mode changes keep the current document');
    assert.equal(new URL(page.url()).searchParams.get('scoreMode')??'ordinary',mode);
    assert.equal(await host.locator('[data-performance][aria-current]').getAttribute('data-performance'),mode);
    assert.deepEqual(await roster(),before);
    if (screen==='batch') {
      assert.equal(await page.locator('team-center').evaluate(h=>h.mode),mode);
      const ap=page.locator('[data-tc-basis] [value=ap_timing]');
      assert.deepEqual(await ap.evaluate(option=>[option.disabled,option.hidden]),[mode==='gekisou',mode==='gekisou']);
      await page.locator('[data-tc-basis]').tap();
      assert.equal(await page.locator('.ui-select-menu [role=option]').count(),mode==='gekisou'?3:4);
      await page.keyboard.press('Escape');
    } else if (screen==='single') {
      assert.equal(await page.locator('[data-scoring-mode]').inputValue(),mode);
    } else {
      assert.equal(await page.locator('[data-preset-mode]').inputValue(),mode);
      assert.equal(await page.locator('[data-pairing-mode]').inputValue(),mode);
      if (mode==='gekisou') await page.locator('[data-playlist-task]').getByRole('button',{name:'卡池初筛'}).click();
      else assert.equal(await page.locator('[data-playlist-task] select').inputValue(),'single');
    }
  }
}

async function checkTeamCenter(browser,base) {
  const options={viewport:{width:360,height:760},isMobile:true,hasTouch:true};
  let page=await browser.newPage(options);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const url=new URL('/global/zh-CN/tools/team/?server=global-en',base);
  for (const kind of ['member','support']) url.searchParams.set(kind+'s',[1,2,3,4,5].map(id=>kind+'-card-'+id).join(','));
  for(const route of ['ap-grade','song-calculator']){
    const legacy=new URL(url);
    legacy.pathname=legacy.pathname.replace('/team/','/'+route+'/');
    legacy.hash='test-anchor';
    if(route==='ap-grade'){
      legacy.searchParams.set('eventMode','challenge');
      legacy.searchParams.set('eventId','6');
    }else legacy.searchParams.set('view','songs');
    await page.goto(legacy.href);
    await page.locator('team-center[data-panel="settings"]').waitFor();
    const current=new URL(page.url());
    assert.equal(current.pathname,url.pathname);
    assert.equal(current.searchParams.get('server'),'global-en');
    assert.equal(current.hash,legacy.hash);
    assert.deepEqual(await page.locator('team-center').evaluate(host=>host.draft.slots.map(slot=>slot.memberCardId)),url.searchParams.get('members').split(','));
    if(route==='ap-grade'){
      assert.equal(await page.locator('[data-tc-event]').inputValue(),'6');
      assert.ok(await page.locator('[data-section="event"][href]').count());
    }
  }
  await page.goto(url.href);
  const field=name=>page.locator('[data-tc-'+name+']');
  await page.locator('team-center[data-panel="settings"]').waitFor();
  await checkPerformanceTabs(page,'batch');
  await page.locator('[data-tc-difficulty][value=hard]').check();
  await field('run').click();
  await field('query').waitFor();
  assert.match(await field('status').textContent(),/计算完成.*失败 0 张/);
  await field('query').fill('影色舞');
  await field('sort').tap();
  await page.locator('.ui-select-menu [role=option]').last().tap();
  assert.equal(await field('sort').inputValue(),'score');
  const expert=page.locator('[data-chart="music-100004:expert"]');
  const hard=page.locator('[data-chart="music-100004:hard"]');
  assert.equal(await hard.count(),1);
  const score=await expert.locator('strong').last().textContent();
  for (const width of [360,375,390,430,1280]) {
    await page.setViewportSize({width,height:760});
    await expert.click();
    const popup=page.locator('.tc-popup[open]');
    assert.ok((await popup.textContent()).includes(score));
    assert.ok(await popup.evaluate(n=>n.scrollWidth<=n.clientWidth));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await popup.getByRole('button',{name:'返回列表'}).click();
  }
  await page.setViewportSize({width:360,height:760});
  await expert.click();
  await page.locator('.tc-popup').getByRole('button',{name:'单曲估分'}).click();
  assert.ok((await field('detail').textContent()).includes(score));
  await page.goBack();
  await expert.click();
  await page.locator('.tc-popup').getByRole('link',{name:'带入活动收益'}).click();
  await page.locator('event-efficiency-tool.task-workbench').waitFor();
  assert.deepEqual(await page.locator('event-efficiency-tool').evaluate(host=>[
    host.draft.selectedSongId,host.draft.selectedDifficulty,host.q('pool').value,host.q('yield-songs').value,
    host.draft.slots.map(s=>s.memberCardId)
  ]),['music-100004','expert','selected','selected',[1,2,3,4,5].map(id=>'member-card-'+id)]);
  await selectChallengeEvent(page);
  await page.locator('[data-event-task=quick]').click();
  await page.getByRole('button',{name:'返回收益配队'}).click();
  assert.equal(await page.locator('[data-yield-songs]').inputValue(),'selected');
  await page.locator('[data-yield-run]').click();
  const yieldDock=page.locator('.event-action-dock.tc-finished');
  await yieldDock.locator('[data-calculation-progress=yield][data-state=complete]').waitFor();
  const [modifyBox,saveBox]=await Promise.all(['修改条件','保存队伍'].map(name=>yieldDock.getByRole('button',{name}).boundingBox()));
  assert.ok(modifyBox && saveBox && modifyBox.y===saveBox.y && modifyBox.height===saveBox.height &&
    Math.abs(modifyBox.width-saveBox.width)<1 && modifyBox.x+modifyBox.width<=saveBox.x,'completed yield actions are aligned and equally sized');
  const yieldNav=page.locator('.tc-result-nav:visible');
  assert.equal(await yieldNav.count(),1);
  await yieldNav.getByRole('button',{name:'详细分析'}).click();
  assert.ok(await page.locator('.event-yield-table').first().isVisible());
  await yieldNav.getByRole('button',{name:'方案筛选'}).click();
  await page.locator('.event-alternatives').waitFor();
  if (!await page.locator('.event-alternatives').evaluate(n=>n.open)) await page.locator('.event-alternatives > summary').click();
  await page.getByRole('button',{name:'pt 优先',exact:true}).click();
  await page.getByRole('button',{name:'筛选方案',exact:true}).click();
  const margin=page.locator('[data-yield-result-filter=minMargin]');
  await margin.fill('99999999');
  await margin.press('Tab');
  await page.locator('.event-results-empty').waitFor();
  await page.locator('.event-results-empty button').click();
  await page.getByRole('tab',{name:'后续挑战',exact:true}).click();
  const ordinaryInput=()=>page.locator('event-efficiency-tool').evaluate(h=>[
    h.draft.slots,h.draft.selectedSongId,h.draft.selectedDifficulty,h.q('mode').value,h.q('pool').value
  ]);
  const original=await ordinaryInput();
  await page.getByRole('button',{name:'用这十张重配挑战'}).first().click();
  assert.deepEqual(await ordinaryInput(),original);
  assert.equal(await page.locator('[data-yield-challenge-scope]').inputValue(),'saved');
  await page.locator('[data-yield-run]').click();
  await page.getByRole('tab',{name:'后续挑战',exact:true}).click();
  assert.deepEqual(await ordinaryInput(),original);
  await page.goBack();
  await field('query').waitFor();
  assert.equal(await field('query').inputValue(),'影色舞');
  assert.equal(await field('sort').inputValue(),'score');
  assert.equal(await expert.locator('strong').last().textContent(),score);
  await page.close();
  page=await browser.newPage(options);
  page.on('pageerror',error=>errors.push(error.message));
  url.searchParams.set('song','music-100004');
  url.searchParams.set('difficulty','expert');
  await page.goto(url.href);
  await page.locator('team-center[data-panel="settings"]:not([data-tool-pending])').waitFor();
  await field('repair').click();
  await page.locator('.team-builder-view').waitFor();
  assert.equal(await page.locator('[data-planning-kind]').inputValue(),'selected');
  assert.equal(await page.locator('[data-search-scope]').inputValue(),'selected');
  await page.locator('team-draft-workbench:not([data-tool-pending])').waitFor();
  await page.locator('.tc-training-entry').click();
  await page.locator('[data-planning-missing] summary').click();
  await page.getByRole('button',{name:/按满养成参考/}).first().click();
  await page.locator('.tc-growth-dialog > button').click();
  await page.locator('[data-performance-profile]').selectOption('ideal');
  await page.locator('[data-optimize-pairing]').click();
  const first=page.locator('.recommendation:visible').first();
  await first.waitFor();
  assert.ok(await first.locator('.score-pair').evaluateAll(pairs=>pairs.length===5 && new Set(pairs.map(p=>p.offsetTop)).size===1));
  await first.getByRole('button',{name:'详细分析'}).click();
  assert.ok(!await first.locator('.score-lineup').isVisible());
  await first.locator('.recommendation-details[open]').waitFor();
  await first.getByRole('button',{name:'推荐方案'}).click();
  await first.getByRole('button',{name:'展开养成与配对'}).click();
  assert.equal(await first.locator('.score-lineup').getAttribute('data-expanded'),'');
  const output=new URL(await first.getByRole('link',{name:'用此队选曲'}).getAttribute('href'),base);
  const saved=new URLSearchParams(new URLSearchParams(output.hash.slice(1)).get('team-draft'));
  for(const key of ['members','supports'])assert.deepEqual(saved.get(key).split(',').sort(),url.searchParams.get(key).split(','));
  await first.getByRole('link',{name:'分数明细'}).click();
  await page.locator('scoring-research-workbench.task-workbench').waitFor();
  await page.locator('[data-event-efficiency-link]').click();
  await page.locator('event-efficiency-tool.task-workbench').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('server'),'global-en');
  assert.deepEqual(await page.locator('event-efficiency-tool').evaluate(h=>[
    h.draft.selectedSongId,h.draft.selectedDifficulty,h.q('pool').value,h.q('yield-songs').value
  ]),['music-100004','expert','selected','selected']);
  url.searchParams.set('scoreMode','gekisou');
  url.searchParams.set('gekisouScenario',JSON.stringify({ranks:[1,2,3],seed:1234,batches:1}));
  await page.close();
  page=await browser.newPage(options);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(url.href);
  await field('run').click();
  await field('query').waitFor({timeout:90000});
  await field('query').fill('影色舞');
  assert.equal(await field('rank').isVisible(),false);
  const selected=page.locator('[data-chart="music-100004:expert"]');
  const gekisou=await selected.locator('strong').last().textContent();
  await selected.click();
  await page.locator('.tc-popup').getByRole('link',{name:'分数明细'}).click();
  await page.waitForFunction(()=>/\d/.test(document.querySelector('[data-song-score]')?.textContent??''));
  assert.equal(Math.round(Number((await page.locator('[data-song-score]').textContent()).replaceAll(',',''))),Number(gekisou.replaceAll(',','')));
  assert.deepEqual(await page.locator('[data-gekisou-rank]').evaluateAll(fields=>fields.map(f=>f.value)),['1','2','3']);
  await page.locator('.score-condition-summary button').click();
  const ranks=page.locator('.tc-rank-summary');
  assert.match(await ranks.textContent(),/1 \/ 2 \/ 3/);
  await ranks.click();
  const firstRank=page.locator('[data-gekisou-rank]').first().locator('..');
  assert.ok(await firstRank.evaluate(n=>n.contains(document.activeElement)));
  await firstRank.getByRole('button',{name:'4',exact:true}).click();
  await page.locator('.task-conditions-dialog > header button').click();
  assert.match(await ranks.textContent(),/4 \/ 2 \/ 3/);
  await page.evaluate(()=>document.activeViewTransition?.finished);
  await page.locator('[data-section=stage]').click();
  await page.locator('[data-stage-source=manual]').click();
  await page.locator('[data-arena-all-songs]').click();
  await page.locator('[data-arena-levels] [data-level=expert]').click();
  assert.ok(await page.locator('arena-team-workbench').evaluate(h=>h.songs.length>1&&h.songs.every(song=>song.difficulty==='expert')));
  await page.locator('[data-arena-list] summary').click();
  await page.locator('[data-song-list] li').first().waitFor();
  await page.locator('[name=bandId]').selectOption('2');
  assert.equal(await page.locator('[data-arena-band-name]').textContent(),'Ave Mujica');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS team center: chart identity, event handoff, history and responsive drawers');
}

// Run with --trial against the Global HMT event 8 snapshot (mixed Lv.1 and trial-only EX LIFE).
async function checkTrial(browser,base) {
  const context=await browser.newContext({viewport:{width:360,height:812},isMobile:true,hasTouch:true});
  const url=new URL('/global/zh-CN/tools/event-efficiency/?server=global-hmt&eventTask=trial&eventId=8',base);
  const errors=[];
  const visit=async()=>{
    const page=await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(url.href);
    await page.locator('.tt-title').waitFor();
    return page;
  };
  const page=await visit(),root=page.locator('.tt-workspace');
  const press=(scope,name)=>scope.getByRole('button',{name,exact:true}).click();
  const dialog=page.locator('dialog[open]');
  const preset=async(name)=>{
    await press(root,'编辑');await press(dialog,name);await press(dialog,'保存进度');
  };
  await preset('未开始');
  const other=await visit();
  await press(other.locator('.tt-workspace'),'编辑');
  await preset('全类 Lv.5');
  await other.locator('.tt-title').filter({hasText:'40 / 120'}).waitFor({state:'attached'});
  await press(other.locator('dialog[open]'),'保存进度');
  await other.locator('dialog[open]').getByText(/进度已变化/).waitFor();
  await other.close();
  await page.reload();
  await root.getByText('试炼进度 40 / 120').waitFor();
  const backup=await page.evaluate(()=>{
    const value=JSON.parse(localStorage.getItem('ournotes:personal-growth:global:global-hmt'));
    delete value.trialEvents;delete value.trialReadAt;
    return JSON.stringify(value);
  });
  await press(root,'本地记录');
  await page.locator('[data-hub-json-file]').setInputFiles({name:'legacy.json',mimeType:'application/json',buffer:Buffer.from(backup)});
  await page.locator('[data-hub-trial-choice]').waitFor();
  assert.equal(await page.locator('[data-hub-trial-choice]').inputValue(),'retain');
  await page.locator('[data-hub-growth-save]').click();
  await dialog.getByText('养成与队伍',{exact:true}).first().click();
  await page.locator('#tw-tab-inventory').click();
  const imports=page.locator('.tw-inventory-import');
  await imports.locator('summary').click();
  await imports.locator('textarea').fill(backup);
  await press(imports,'预览导入');
  assert.ok(await imports.getByRole('checkbox',{name:/保留本地试炼/}).isChecked());
  await press(imports,'确认替换卡库与养成');
  await page.locator('[data-team-workspace-close]').click();
  await root.getByText('试炼进度 40 / 120').waitFor();

  await preset('未开始');
  assert.equal(await root.getByRole('progressbar').count(),8);
  const original=await root.elementHandle();
  await root.locator('.tt-title').click();
  const rush=dialog.getByRole('link',{name:'去冲分'}).last();
  const target=new URL(await rush.getAttribute('href'),base).searchParams;
  await rush.click();
  await page.locator('.event-rush-selection:visible').waitFor();
  const checkRushChart=async()=>{
    const params=new URL(page.url()).searchParams;
    assert.equal(params.get('eventTask'),'challenge');
    const expected=[target.get('song'),target.get('difficulty')];
    assert.deepEqual([params.get('song'),params.get('difficulty')],expected);
    assert.deepEqual(await page.locator('event-efficiency-tool').evaluate(h=>[
      h.draft.selectedSongId,h.draft.selectedDifficulty
    ]),expected);
  };
  await checkRushChart();
  await page.locator('.tc-trial-entry').click();
  await root.locator('.tt-title').waitFor();
  assert.ok(await original.evaluate(el=>el.isConnected),'progress shortcut stays on the same page');
  await press(root,'撤销');
  await root.getByText('试炼进度 40 / 120').waitFor();
  await page.locator('[data-event-task=challenge]').click();
  await page.reload();
  await page.locator('.event-rush-selection:visible').waitFor();
  await checkRushChart();
  await page.locator('.tc-trial-entry').click();
  await root.locator('.tt-title').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('song'),null);
  await preset('未开始');
  assert.equal(await root.getByLabel('演出方式').locator('option[value=stage]').count(),0);
  await root.getByLabel('卡库范围').selectOption('reference');
  await press(root,'指定歌曲');await dialog.locator('.tt-picker').first().click();
  await press(root,'推荐完成计划');await root.locator('.team-search-placeholder').waitFor();
  await press(root,'停止计算');await press(root,'推荐完成计划');
  await root.getByText('8 项同时达标').waitFor();
  assert.match(await root.innerText(),/模拟 5 局，5 局达标/);
  await press(root,'详细分析');
  for(const task of ['team','challenge']){
    await page.locator('[data-event-task="'+task+'"]').click();
    assert.equal(new URL(page.url()).searchParams.get('eventTask'),task);
    await clickPinnedEventTab(page,'.tc-trial-entry');
    await root.locator('.tt-pages [aria-pressed=true]').filter({hasText:'详细分析'}).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('eventTask'),'trial');
  }
  await page.locator('[data-event-task=team]').click();await page.reload();
  await page.locator('[data-event-task=team][aria-pressed=true]').waitFor();
  assert.equal(await root.count(),0);
  await page.locator('.tc-trial-entry').click();
  await preset('已开 EX');
  await press(root,'多项合做');await press(root,'清空');
  for(const group of [2,6])await root.locator('.tt-task[data-group="'+group+'"]').click();
  await root.getByLabel('卡库范围').selectOption('charts');
  let workers=0;page.on('worker',()=>workers++);
  await press(root,'推荐谱面');
  await dialog.locator('.tt-picker').first().click();
  assert.equal(workers,2);
  await press(root,'记录本局结果');await dialog.locator('.tt-task').click();
  await press(dialog,'确认记录 1 项');await press(dialog,'继续剩余 1 项');
  await root.locator('.tt-list').waitFor();
  assert.match(await root.innerText(),/JUST/);
  assert.equal(workers,2,'continue uses the existing group report');
  await press(root,'修改条件');await press(root,'撤销');
  assert.equal(await root.locator('.tt-title').innerText(),'试炼进度 80 / 120');
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  await context.close();
  console.log('PASS mobile trial progress, legacy backup, navigation, cancellation, batch reuse and undo');
}

async function main() {
  const base = new URL(process.argv[2] || 'http://127.0.0.1:4399');
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(base.hostname), 'use a local preview');
  const browser = await playwright().chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL});
  try {
    if(process.argv.includes('--trial'))return await checkTrial(browser,base);
    await checkTeamCenter(browser,base);
    for (const width of [1512,820,390,320]) {
      const page = await browser.newPage({viewport:{width,height:982}}), errors=[];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(new URL('/global/zh-CN/tools/deck-builder/?server=global-en',base).href);
      await page.locator('.team-builder-view:not([data-tool-pending])').waitFor();
      await checkPerformanceTabs(page,'auto');
      assert.equal(await page.locator('[data-search-card-bands]').isVisible(),width>=980);
      const settings=page.locator('.tc-free-sheet');
      const sections=await settings.locator('.tc-section-title').allTextContents();
      assert.deepEqual(sections,['演出目标','歌曲','队伍']);
      assert.equal(await page.locator('.task-current-team').isVisible(),false,'omit empty card slots before selection');
      const summary=await settings.boundingBox();
      assert.ok(summary.y+summary.height<(await page.locator('.team-action-dock').boundingBox()).y,'essential controls fit before the action bar');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      // Seed one selected member to cover the current-team filter.
      await page.evaluate(() => {
        const host=document.querySelector('team-draft-workbench');
        host.draft.slots[0].memberCardId=host.data.memberCards[0].id;host.commit();
      });
      for (const selector of ['.team-primary-goals','.tc-training-entry','.task-account-entry'])
        assert.ok(await page.locator('.ds-condition-rail '+selector).isVisible(), selector+' remains in the condition rail');
      await page.locator('[data-pairing-objective]').selectOption('minimum_song_score');
      assert.equal(await page.locator('[data-pairing-objective]').inputValue(),'minimum_song_score');
      assert.equal(await page.locator('.team-primary-goals select:visible').count(),2);
      await checkAccount(page);
      await page.locator('[data-performance-profile]').selectOption('steady');
      await page.getByRole('button',{name:'其他设置',exact:true}).click();
      const dialog=page.locator('.task-conditions-dialog');
      assert.ok(await dialog.locator('details').evaluateAll(nodes => nodes.every(n=>n.open&&n.querySelector(':scope > summary').hidden)), 'advanced settings have no second disclosure');
      await dialog.locator('[data-performance-bias]').fill('12');
      await dialog.locator('[data-performance-bias]').press('Tab');
      await dialog.locator(':scope > header button').click();
      await page.getByRole('button',{name:'其他设置',exact:true}).click();
      assert.equal(await dialog.locator('[data-performance-bias]').inputValue(),'12');
      await dialog.locator(':scope > header button').click();
      await page.locator('[data-planning-kind]').selectOption('training');
      await page.locator('.tc-growth-dialog[open]').waitFor();
      assert.equal(await dialog.evaluate(n=>n.open),false,'left-panel growth settings do not open an empty advanced dialog');
      assert.ok(await page.locator('[data-planning-training-scope]').locator('..').isVisible());
      await page.locator('.tc-growth-dialog > button').click();
      await page.locator('[data-method=compare]').click();
      const song=page.locator('[data-preset-song]');
      await song.click();
      const filter=page.locator('.ui-select-menu input');
      await filter.fill('no-such-song-000');
      assert.ok(await page.locator('.ui-select-empty').isVisible());
      await filter.fill('影色舞');
      await filter.press('Enter');
      assert.equal(await song.inputValue(),'music-100004');
      await page.locator('[data-method=auto]').click();
      await page.locator('.tc-coverage').click();
      assert.ok(await page.locator('[data-preset-use-list]').isChecked());
      await page.locator('[data-method=auto]').click();
      assert.ok(await page.locator('.tc-training-entry').isVisible());
      assert.deepEqual(errors,[]);
      console.log(`PASS workbench ${width}px: visible numbers, bounds, apply/cancel, persistent controls, expanded advanced settings`);
      await page.close();
    }
    for(const route of ['song-calculator','event-efficiency']) for(const width of [1512,390]) {
      const page=await browser.newPage({viewport:{width,height:982}}), errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.goto(new URL(`/global/zh-CN/tools/${route}/?server=global-en`,base).href);
      await page.locator('.task-workbench:not([data-tool-pending])').waitFor();
      if (route==='song-calculator') await checkPerformanceTabs(page,'single');
      else {
        await checkEventSettings(page,width);
        const field=page.locator('select[data-event]');
        await field.click();
        const menu=page.locator('.ui-select-menu');
        const box=await menu.boundingBox();
        assert.ok(box.x>=0 && box.x+box.width<=width);
        await page.keyboard.press('Escape');
        assert.ok(await field.evaluate(n=>n===document.activeElement));
        await field.press('Space');
        await page.keyboard.press('Home');
        await page.keyboard.press('Enter');
        assert.equal(await field.inputValue(),await field.locator('option').first().getAttribute('value'));
        assert.ok(await menu.isHidden());
      }
      if(!await page.locator('.task-account-entry').isVisible()) {
        const advanced=page.getByRole('button',{name:'高级设置',exact:true});
        if(route==='event-efficiency')await page.locator('.tc-event-growth > summary').click();
        else if(await advanced.isVisible())await advanced.click();
        else await page.getByRole('button',{name:'修改条件',exact:true}).click();
      }
      await checkAccount(page);
      assert.deepEqual(errors,[]);
      console.log(`PASS ${route} ${width}px: shared account controls`);
      await page.close();
    }
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
