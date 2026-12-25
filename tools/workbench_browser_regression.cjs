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
  const follow=page.locator('.event-col-right .tc-follow-songs');
  const custom=follow.locator('[data-yield-custom-range]');
  assert.ok(await custom.isChecked()&&await custom.isVisible());
  assert.ok(await follow.locator('.tc-follow-track').first().isVisible());
  assert.ok(await follow.locator('.calculation-scope').isHidden());
  await follow.locator('.tc-follow-edit').click();
  assert.ok(await follow.getByLabel('后续挑战歌单').isVisible());
  await follow.locator('.tc-follow-edit').click();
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
  assert.ok(await challenge.isHidden()&&await follow.isHidden());
  await phase.getByRole('button',{name:'普通＋后续挑战'}).click();
  assert.ok(await challenge.isVisible()&&await follow.isVisible());

  await clickPinnedEventTab(page,'[data-event-task=challenge]');
  assert.ok(await follow.isHidden());
  assert.ok(await page.locator('.task-event-rush-songs').isVisible());
  const growth=page.locator('.tc-event-growth');
  if (!desktop) await growth.locator('summary').first().click();
  const extras=await growth.locator('.event-extras-row:visible').boundingBox();
  const bands=await growth.locator('[data-challenge-opt-card-bands]').boundingBox();
  assert.ok(bands.y-extras.y-extras.height>=8,'leave space between reward settings and band filters');
  if (!desktop) await growth.locator('summary').first().click();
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

async function checkChallengeTraining(browser,base){
  const page=await browser.newPage({viewport:{width:1260,height:900}}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const host=page.locator('event-efficiency-tool.task-workbench:not([data-tool-pending])');
  const opt=key=>page.locator(`[data-challenge-opt-${key}]`);
  await page.goto(new URL('/global/zh-CN/tools/event-efficiency/?server=global-hmt&eventTask=challenge&eventId=6',base).href);
  const before=await host.evaluate(tool=>{
    const store=tool.personalGrowthStore,profile=store.empty();
    for(const kind of ['member','support'])for(let i=1;i<=5;i++){
      const id=`${kind}-card-${i}`;
      profile.inventory[kind+'CardIds'].push(id);
      profile.inventory.growth[id]={level:1,rank:1,...(kind==='member'?{awake:1,skillLevel:1,gekisouSkillLevel:1}:{})};
    }
    store.save(profile);
    return store.checkpoint();
  });
  await page.reload();
  await host.waitFor();
  await page.locator('.task-event-rush-levels button:visible').first().click();
  await opt('scope').selectOption('reference',{force:true});
  assert.ok(await opt('training').isHidden());
  await opt('scope').selectOption('owned',{force:true});
  await opt('objective').selectOption('maximum_song_score',{force:true});
  await opt('training').check();
  assert.ok(await opt('rewards').isHidden());
  await opt('target').fill('-1');
  await opt('run').click();
  assert.ok(await opt('target').evaluate(field=>!field.validity.valid));
  await opt('target').fill('7000000');
  await opt('run').click();
  await opt('forecast').waitFor();
  await page.locator('[data-challenge-optimizer][aria-busy=false]').waitFor();
  const score=async key=>Number((await opt(key).locator('strong').innerText()).replaceAll(',',''));
  const current=await score('current'),maximum=await score('maximum');
  assert.ok(maximum>current);
  assert.equal(await opt('gain').innerText(),'+'+(maximum-current).toLocaleString('zh-CN'));
  assert.equal(await opt('result-target').inputValue(),'7000000');
  await opt('result-target').fill(String(maximum));
  assert.match(await opt('verdict').innerText(),/满养成可达标/);
  const cards=page.locator('.challenge-opt-result:visible .challenge-card-training');
  const actions=page.locator('.challenge-opt-result:visible .event-result-actions');
  assert.ok(await actions.isHidden());
  assert.equal(await cards.count(),10);
  const details=page.locator('.challenge-opt-result:visible .challenge-training-details');
  assert.ok(await cards.first().isHidden());
  await details.locator('summary').click();
  assert.ok(await cards.first().isVisible());
  const members=details.getByRole('table',{name:'成员养成'}),supports=details.getByRole('table',{name:'留影养成'});
  assert.match(await members.locator('thead').innerText(),/等级.*觉醒.*突破.*技能/);
  assert.match(await members.locator('tbody tr').first().textContent(),/1→/);
  assert.match(await supports.locator('thead').innerText(),/等级.*突破/);
  assert.ok((await members.boundingBox()).x<(await supports.boundingBox()).x);
  await opt('current').click();
  assert.equal(await cards.count(),0);
  assert.ok(await actions.isVisible());
  await opt('result-target').fill(String(current));
  assert.match(await opt('verdict').innerText(),/当前养成已达标/);
  assert.ok(await opt('plan-run').isHidden());
  await opt('result-target').fill(String(current+1));
  await opt('plan-run').click();
  await opt('plan-count').filter({hasText:'最少培养 1 张'}).waitFor();
  assert.equal(await cards.count(),1);
  assert.ok(await cards.first().isVisible());
  assert.ok(await actions.isHidden());
  assert.match(await opt('verdict').innerText(),/方案.*(目标|达标)/);
  await opt('current').click();
  await opt('plan-view').click();
  assert.equal(await cards.count(),1);
  await opt('result-target').fill(String(current));
  await opt('reserve').selectOption('3');
  assert.equal(await opt('target').inputValue(),String(current));
  assert.match(await opt('plan-threshold').innerText(),/需达/);
  await opt('preference').selectOption('levels');
  await opt('plan-run').click();
  await opt('plan-coverage').filter({hasText:'只需升级'}).waitFor();
  assert.ok(Number((await page.locator('.challenge-opt-tabs [aria-pressed=true]').getAttribute('data-score')).replaceAll(',',''))>=current+Math.ceil(current*3/100));
  assert.match(await details.locator('.challenge-training-cost').innerText(),/经验/);
  await opt('reserve').selectOption('all');
  assert.ok(await opt('plan-panel').isHidden());
  await opt('result-target').fill(String(current+1));
  await opt('plan-run').click();
  await opt('plan-coverage').filter({hasText:'120 / 120 达标'}).waitFor();
  await opt('preference').selectOption('tickets');
  assert.ok(await opt('plan-panel').isHidden());
  await opt('reserve').selectOption('0');
  await opt('preference').selectOption('materials');
  await opt('result-target').fill(String(maximum));
  assert.ok(await opt('plan-panel').isHidden());
  assert.equal(await cards.count(),10);
  await opt('plan-run').click();
  await opt('plan-count').filter({hasText:'即可达标'}).waitFor();
  await opt('plan-run').click();
  await opt('plan-run').filter({hasText:'继续搜索方案'}).waitFor();
  assert.match(await opt('plan-status').innerText(),/尚未确认最少/);
  await opt('plan-run').click();
  await opt('result-target').fill(String(current));
  assert.ok(await opt('plan-panel').isHidden());
  assert.ok(await opt('plan-run').isHidden());
  await opt('maximum').click();
  await opt('result-target').fill('');
  assert.equal(await opt('verdict').textContent(),'');
  await page.setViewportSize({width:320,height:810});
  await details.locator('summary').click();
  assert.ok((await members.boundingBox()).y<(await supports.boundingBox()).y);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(await host.evaluate(tool=>tool.personalGrowthStore.checkpoint()),before);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS challenge training: score comparison, editable goal, projected cards and unchanged collection');
}

async function checkResultCards(roster){
  assert.equal(await roster.locator('.score-pair:visible').count(),5);
  for(const field of ['.tw-card-attribute','.tw-card-rarity','.tw-card-stat[data-field=level]','.tw-card-stat[data-field=rank]','.card-skill-trigger']){
    assert.equal(await roster.locator(`.score-pair ${field}:visible`).count(),10,field);
  }
  assert.equal(await roster.locator('.score-face--member .tw-card-stat[data-field=awake]:visible').count(),5);
}

async function checkFreeRecommendations(browser,base){
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const url=new URL('/global/zh-CN/tools/deck-builder/?server=global-hmt&song=music-100004&difficulty=expert&scoreMode=ordinary',base);
  for(const kind of ['member','support'])url.searchParams.set(kind+'s',[1,2,3,4,5].map(i=>kind+'-card-'+i).join(','));
  await page.goto(url.href);
  await page.locator('.team-builder-view:not([data-tool-pending])').waitFor();
  await page.locator('[data-planning-kind]').selectOption('reference',{force:true});
  await page.locator('[data-optimize-pairing]').click();
  await page.locator('.team-action-dock.tc-finished').waitFor({timeout:90000});
  const result=page.locator('.recommendation:not([hidden])');
  const team=result.locator('.recommendation-team');
  await checkResultCards(team);
  assert.match(await team.locator('.result-team-power').innerText(),/综合力\s*\d/);
  assert.equal(await team.locator('.activation-order li:visible').count(),5);
  const timing=result.locator('.ap-timing-summary');
  assert.ok((await timing.boundingBox()).x<(await team.boundingBox()).x);
  await team.locator('.score-face--member .card-skill-trigger').first().hover();
  const skills=page.getByRole('dialog',{name:'卡片技能详情'});
  assert.match(await skills.locator('.card-growth-note').innerText(),/参考养成.*\n等级 \d+ · 觉醒 \d+ · 突破/);
  await page.keyboard.press('Escape');
  await result.getByRole('button',{name:'详细分析'}).click();
  assert.ok(await team.isHidden()&&await timing.isHidden());
  await result.getByRole('button',{name:'推荐方案'}).click();
  await page.setViewportSize({width:390,height:860});
  await checkResultCards(team);
  await team.getByRole('button',{name:'切换列表详情'}).click();
  assert.equal(await team.locator('.tw-card-name:visible').count(),10);
  assert.equal(await team.locator('.tw-card-source:visible').count(),0);
  await team.getByRole('button',{name:'切回 5 列编队'}).click();
  await checkResultCards(team);
  await team.getByRole('button',{name:'查看技能发动'}).click();
  const dialog=page.getByRole('dialog',{name:'查看技能发动'});
  await dialog.getByRole('button',{name:'播放',exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS free play: card details, analysis, mobile roster layouts and skill replay');
}

async function checkDesktopEventResults(browser,base){
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const url=new URL('/global/zh-CN/tools/event-efficiency/?server=global-hmt&eventId=6',base);
  for(const kind of ['member','support'])url.searchParams.set(kind+'s',[1,2,3,4,5].map(i=>kind+'-card-'+i).join(','));
  await page.goto(url.href);
  await page.locator('event-efficiency-tool.task-workbench:not([data-tool-pending])').waitFor();
  await page.locator('[data-pool]').selectOption('selected',{force:true});
  const follow=page.locator('.tc-follow-songs');
  const tracks=follow.locator('.tc-follow-track');
  const ordinary=page.locator('[data-event-calculation-scope] .calculation-scope-summary');
  const mainCount=await ordinary.textContent();
  await tracks.first().click();
  const chosen=await follow.locator('.tc-follow-track[aria-pressed=true]').allTextContents();
  assert.ok(chosen.length>0&&chosen.length===await tracks.count()-1);
  assert.equal(await ordinary.textContent(),mainCount);
  const custom=follow.locator('[data-yield-custom-range]');
  await custom.uncheck();
  assert.ok(await tracks.first().isHidden());
  assert.ok((await follow.locator('header small').textContent()).startsWith((chosen.length+1)+' 首'));
  await custom.check();
  assert.equal(await tracks.first().getAttribute('aria-pressed'),'false');
  await page.locator('[data-yield-run]').click();
  await page.locator('.event-action-dock.tc-finished').waitFor({timeout:90000});
  const results=page.locator('[data-yield-results]');
  const team=results.locator('.task-event-result-team:visible');
  const skills=page.getByRole('dialog',{name:'卡片技能详情'});
  await checkResultCards(team);
  const pick=results.locator('.task-event-plan-choice').nth(12);
  const heading=results.locator('.event-result-song:visible h4');
  const breakdown=results.locator('.event-plan-details summary');
  await breakdown.click();
  await pick.click();
  assert.equal(await pick.getAttribute('aria-pressed'),'true');
  assert.equal(await pick.locator('.task-event-choice-title').textContent(),await heading.textContent());
  assert.ok(await results.locator('.event-yield-table').isVisible());
  assert.ok(await pick.evaluate(n=>n.parentElement.scrollTop>0));
  assert.ok((await team.boundingBox()).x>(await pick.boundingBox()).x);
  await breakdown.click();
  await checkResultCards(team);
  await team.locator('.score-face--member .card-skill-trigger').first().hover();
  assert.match(await skills.locator('.card-growth-note').innerText(),/等级 .*觉醒 .*突破/);
  await page.keyboard.press('Escape');
  await results.getByRole('tab',{name:'后续挑战'}).click();
  assert.ok(await team.isVisible()&&await pick.isVisible());
  await checkResultCards(team);
  const options=await results.locator('.event-challenge-song-name:visible').allTextContents();
  assert.deepEqual(options.slice(1).sort(),chosen.sort());
  await page.setViewportSize({width:390,height:860});
  await page.locator('[data-yield-results][data-page=overview]').waitFor();
  assert.ok(await team.isVisible()&&await pick.isHidden());
  assert.equal(await pick.getAttribute('aria-pressed'),'true');
  await checkResultCards(team);
  assert.ok(await team.locator('.event-team-stats').evaluate(n=>n.scrollWidth<=n.clientWidth));
  await team.locator('.score-face--support .card-skill-trigger').first().click();
  assert.match(await skills.locator('.card-growth-note').innerText(),/等级 .* · 突破/);
  await skills.getByRole('button',{name:'关闭技能详情'}).click();
  await team.getByRole('button',{name:'查看技能发动'}).click();
  const yieldReplay=page.getByRole('dialog',{name:'查看技能发动'});
  await yieldReplay.locator('.activation-console').waitFor();
  await page.keyboard.press('Escape');
  await yieldReplay.waitFor({state:'hidden'});
  await page.setViewportSize({width:1101,height:860});
  await pick.waitFor();
  assert.ok(await team.isVisible());
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.locator('[data-event-task=challenge]').click();
  await page.locator('.task-event-rush-levels button:visible').first().click();
  await page.locator('[data-challenge-opt-scope]').selectOption('selected',{force:true});
  await page.locator('[data-challenge-opt-objective]').selectOption('maximum_song_score',{force:true});
  await page.locator('[data-challenge-opt-run]').click();
  // Live search can publish a single leader before the alternatives arrive.
  await page.locator('[data-challenge-optimizer][aria-busy=false]').waitFor({timeout:90000});
  await page.locator('.event-action-dock.tc-finished').waitFor({timeout:90000});
  const choice=page.locator('.challenge-opt-tabs button').last();
  await choice.click();
  assert.equal(await choice.getAttribute('aria-pressed'),'true');
  const rush=page.locator('.task-challenge-result');
  const selected=rush.locator('.challenge-opt-result:not([hidden])');
  assert.ok((await selected.locator('.challenge-opt-heading').innerText()).includes(await choice.getAttribute('data-score')));
  assert.equal(await rush.getByRole('button',{name:'详细分析'}).count(),0);
  const order=selected.locator('.activation-order');
  const replay=selected.getByRole('button',{name:'查看技能发动'});
  const checkCombined=async()=>{
    await order.waitFor();
    await checkResultCards(selected);
    assert.equal(await order.locator('li:visible').count(),5);
    assert.ok(await replay.isVisible());
    assert.ok(await selected.getByRole('button',{name:'应用队伍'}).isVisible());
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  };
  await checkCombined();
  await selected.locator('.score-face--member .card-skill-trigger').first().hover();
  assert.match(await skills.locator('.card-growth-note').innerText(),/养成未记录.*\n等级 —/);
  await page.keyboard.press('Escape');
  await replay.click();
  const dialog=page.getByRole('dialog',{name:'查看技能发动'});
  await dialog.locator('.activation-console').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await choice.getAttribute('aria-pressed'),'true');
  await page.setViewportSize({width:390,height:844});
  await rush.locator('.challenge-opt-tabs button').first().click();
  await checkCombined();
  await page.getByRole('button',{name:'修改条件',exact:true}).click();
  await page.locator('[data-challenge-opt-scope]').selectOption('reference',{force:true});
  await page.locator('[data-challenge-opt-run]').click();
  await page.locator('.event-action-dock.tc-finished').waitFor({timeout:90000});
  await checkCombined();
  const support=selected.locator('.score-face--support').first();
  const level=await support.locator('[data-field=level] .tw-card-stat-value').innerText();
  assert.match(level,/^Lv\.\d+$/);
  await support.locator('.card-skill-trigger').click();
  const growth=await skills.locator('.card-growth-note').innerText();
  assert.match(growth,/参考养成.*\n等级 \d+ · 突破 \d+/);
  assert.ok(growth.includes('等级 '+level.slice(3)));
  await skills.getByRole('button',{name:'关闭技能详情'}).click();
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS event results: chart selection, breakdown, yield phases, card details and replay for yield and rush');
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
  await page.locator('.team-builder-view[data-team-view=results]').waitFor();
  await first.locator('.recommendation-details[open]').waitFor();
  await first.getByRole('button',{name:'推荐方案'}).click();
  await first.getByRole('button',{name:'切换列表详情'}).click();
  assert.equal(await first.locator('.tw-card-name:visible').count(),10);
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

// Run with --arena on a Global HMT preview with playable songs and card art.
async function checkArenaResults(browser,base) {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(new URL('/global/zh-CN/tools/arena/?server=global-hmt&band=1',base).href);
  const stage=page.locator('arena-team-workbench');
  const press=name=>stage.getByRole('button',{name,exact:true}).click();
  await press('手动试配');
  await press('原曲');
  await press('全卡库参考 · 满养成');
  const goal=stage.getByRole('switch',{name:'单段目标'});
  const count=stage.getByRole('spinbutton',{name:'单段目标数值'});
  await goal.check();
  await count.fill('200');
  await press('LUCK ×3');
  assert.equal(await count.inputValue(),'');
  await press('JUST ×3');
  assert.equal(await count.inputValue(),'200');
  await press('批量编辑');
  const songs=stage.getByRole('dialog',{name:'选择舞台歌曲'}).getByRole('checkbox');
  await songs.first().check();
  await songs.nth(1).check();
  await press('完成选歌');
  await press('推荐队伍');
  await stage.getByRole('combobox',{name:'按达标样本占比查看队伍'}).waitFor();
  await press('修改条件');
  await goal.uncheck();
  await stage.locator('.arena-settings-bar').click();
  const shortlist=stage.locator('.arena-candidate-shortcut');
  const widths=await shortlist.evaluateAll(nodes=>nodes.map(node=>node.offsetWidth));
  assert.ok(widths.length>=2 && widths[0]<=200 && widths.every(width=>width===widths[0]));
  const tabs=stage.getByRole('tab');
  const geometry=()=>tabs.evaluateAll(nodes=>nodes.map(n=>[n.offsetLeft,n.offsetWidth,n.offsetHeight]));
  const initial=await geometry();
  assert.equal(initial.length,3);
  assert.ok(await stage.locator('.tc-stage-skills[open] .arena-skill-sources img').first().isVisible());
  const members=stage.locator('.arena-card[data-kind=member]');
  assert.equal(await members.count(),5);
  const member=members.first();
  for(const badge of ['.tw-card-attribute','.tw-card-rarity','[data-field=level]','[data-field=rank]','[data-field=awake]'])
    assert.ok(await member.locator(badge).isVisible(),badge);
  assert.ok(await member.locator('.tw-card-meta > span').evaluateAll(badges=>
    badges.every(badge=>getComputedStyle(badge).backgroundColor==='rgba(0, 0, 0, 0)')));
  await page.setViewportSize({width:1230,height:900});
  assert.ok(await members.locator('.tw-card-growth').evaluateAll(rows=>
    rows.every(row=>row.offsetWidth>0 && row.scrollWidth<=row.clientWidth)));
  await page.setViewportSize({width:1440,height:900});
  await press('展开养成与配对');
  assert.deepEqual(await geometry(),initial);
  await member.locator('.tw-card-art > img').evaluate(img=>img.decode());
  assert.ok(await member.evaluate(card=>card.querySelector('.tw-card-art > img').getBoundingClientRect().bottom<=card.querySelector('.tw-card-name').getBoundingClientRect().top));
  await press('收起详情');
  for(const name of ['逐曲结果','详细分析']) {
    await stage.getByRole('tab',{name}).click();
    assert.deepEqual(await geometry(),initial);
  }
  const order=stage.locator('.arena-replay-order');
  await order.getByText(/样本 #0 /).waitFor();
  const initialOrder=await order.locator('li').allTextContents();
  assert.equal(initialOrder.length,5);
  assert.equal(await stage.locator('.arena-contribution-table tbody tr').count(),5);
  assert.equal(await stage.locator('.arena-contrib-total').count(),10);
  await press('下一个样本');
  await order.getByText(/样本 #1 /).waitFor();
  assert.notDeepEqual(await order.locator('li').allTextContents(),initialOrder);
  await press('上一个样本');
  assert.deepEqual(await order.locator('li').allTextContents(),initialOrder);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await stage.locator('.arena-replay-panel').evaluate(panel=>panel.scrollWidth<=panel.clientWidth));
  await stage.getByRole('tab',{name:'逐曲结果'}).click();
  assert.equal(await stage.locator('.arena-song-segment:visible').count(),6);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await stage.getByRole('tab',{name:'推荐方案'}).click();
  await member.getByRole('button').click();
  await page.getByRole('dialog',{name:'卡片技能详情'}).waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:320,height:700});
  await press('修改条件');
  await press('LUCK ×3');
  await press('推荐队伍');
  const dock=stage.locator('.arena-run');
  const checkDock=async()=>assert.ok(await dock.evaluate(bar=>{
    const status=bar.querySelector('[data-arena-status]').getBoundingClientRect();
    const actions=bar.querySelector('.arena-dock-actions').getBoundingClientRect();
    return status.height>0 && status.bottom<=actions.top
      && bar.scrollWidth<=bar.clientWidth;
  }),'mobile arena progress has its own row above the actions without overflow');
  await dock.getByRole('button',{name:'保存队伍'}).waitFor({timeout:90000});
  await checkDock();
  await press('停止');
  await dock.getByRole('button',{name:'继续计算'}).waitFor();
  await checkDock();
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS arena: section targets, candidate details, stable tabs, mobile card skills and calculation dock');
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
  const guide=root.locator('.tt-guide');
  const frame=root.locator('.tt-spotlight');
  const checkStep=async title=>{
    await guide.getByText(title,{exact:true}).waitFor();
    const bounds=await guide.boundingBox();
    const nav=await page.locator('.tc-play-header .tc-modes').boundingBox();
    const spot=await frame.boundingBox();
    const dock=await root.evaluate(el=>el.querySelector('.tt-dock:not(:has(.tt-guide))')?.getBoundingClientRect().top);
    assert.ok(spot.y>=nav.y+nav.height&&spot.y+spot.height<=(dock??page.viewportSize().height),title);
    assert.ok(bounds.y>=spot.y&&bounds.y+bounds.height<=spot.y+spot.height,title);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  };
  const growth=()=>page.evaluate(()=>localStorage.getItem('ournotes:personal-growth:global:global-hmt'));
  const before=await growth();
  await press(guide,'跳过');
  await page.reload();
  await press(root,'使用引导');
  await checkStep('确认进度');
  assert.equal(await growth(),before);
  assert.equal(await dialog.count(),0);
  await press(root,'手动填写');await press(dialog,'未开始');await press(dialog,'保存进度');
  const saved=await growth();
  await checkStep('本局目标');
  await press(root,'智能安排');await checkStep('选歌范围');
  await press(guide,'上一步');await press(root,'多项合做');await press(root,'清空');
  await checkStep('本局目标');
  await root.locator('.tt-task[data-group="1"]').tap();
  await root.locator('.tt-task[data-group="2"]').tap();
  await checkStep('选歌范围');
  assert.equal(await root.locator('.tt-task[aria-pressed=true]').count(),2);
  await root.locator('[data-difficulty=easy]').tap();
  await root.locator('[data-difficulty=easy]').tap();
  await checkStep('选择队伍');
  assert.match(await guide.innerText(),/还没有卡库/);
  await root.getByLabel('卡库范围').tap();
  await page.locator('.ui-select-menu').getByRole('option',{name:'只推荐谱面'}).tap();
  await checkStep('生成推荐');
  assert.match(await guide.innerText(),/推荐谱面/);
  await press(root,'推荐谱面');await checkStep('看懂推荐');
  assert.match(await guide.innerText(),/符合条件的谱面/);
  await press(root,'详细分析');await checkStep('打完再记录');
  await press(root,'记录本局结果');await press(dialog,'取消');
  await press(guide,'完成引导');
  assert.equal(await frame.count(),0);
  assert.equal(await growth(),saved);
  await press(root,'使用引导');await checkStep('看懂推荐');
  await page.locator('[data-event-task=team]').click();
  assert.equal(await guide.count(),0);
  assert.equal(await frame.count(),0);
  await page.locator('.tc-trial-entry').click();
  await press(root,'修改条件');
  assert.equal(await guide.count(),0);
  await press(root,'使用引导');await press(root,'试炼进度 0 / 120');await press(dialog,'完成');
  await checkStep('本局目标');await press(root,'单项配队');
  await root.locator('.tt-task[data-group="1"]').tap();
  await checkStep('选歌范围');
  await press(root,'指定歌曲');await dialog.locator('.tt-picker').first().click();
  await checkStep('选择队伍');
  await page.keyboard.press('Escape');
  assert.equal(await frame.count(),0);
  await press(root,'智能安排');
  await root.getByLabel('卡库范围').selectOption('owned');
  const mode=root.locator('.tt-controls select').first();
  await mode.tap();
  await page.locator('.ui-select-menu').waitFor();
  await mode.tap();
  assert.ok(await page.locator('.ui-select-menu').isHidden());
  const difficulties=root.locator('.tt-tabs [data-difficulty]');
  const colors=await difficulties.evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).getPropertyValue('--difficulty-color')));
  assert.equal(new Set(colors).size,4);
  const easy=root.locator('[data-difficulty=easy]');
  const selected=await easy.getAttribute('aria-pressed');
  await easy.tap();
  assert.notEqual(await easy.getAttribute('aria-pressed'),selected);
  await easy.tap();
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
  await press(root,'指定歌曲');
  const choices=dialog.locator('.tt-picker:visible');
  const songCount=await choices.count();
  assert.ok(songCount>0);
  assert.ok((await root.locator('.tt-setup .tt-picker').innerText()).includes('可选 '+songCount+' 首'));
  assert.match(await dialog.innerText(),/同一首歌需包含 JUST、COMBO、LUCK 段落/);
  const query=dialog.getByPlaceholder('搜索歌曲');
  await query.fill('no-such-trial-song');
  assert.equal(await choices.count(),0);
  assert.ok(await dialog.getByText('当前范围内没有匹配的歌曲。').isVisible());
  await query.clear();
  assert.equal(await choices.count(),songCount);
  await choices.first().click();
  await press(root,'推荐完成计划');await root.locator('.team-search-placeholder').waitFor();
  await press(root,'停止计算');await press(root,'推荐完成计划');
  await root.getByText('8 项同时达标').waitFor();
  assert.match(await root.innerText(),/模拟 5 局，5 局达标/);
  await press(root,'使用引导');await checkStep('看懂推荐');
  assert.match(await guide.innerText(),/同一局通关/);
  await press(guide,'关闭引导');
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
  await press(root,'使用引导');
  assert.match(await guide.innerText(),/2 组.*总览/);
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
  console.log('PASS mobile trial guide, progress, legacy backup, navigation, cancellation, batch reuse and undo');
}

async function panelUrl(page,section) {
  return page.evaluate(section=>{
    if (!document.documentElement.hasAttribute('data-prerendered')) return null;
    const {root,panels}=globalThis[Symbol.for('ournotes.prerender.v1')].team;
    const path=section ? document.querySelector('[data-section='+section+']').pathname : location.pathname;
    return new URL(root+panels[path].hash+'.json',location.href).href;
  },section);
}

async function checkTabWarmup(browser,base) {
  const page=await browser.newPage({viewport:{width:390,height:820},isMobile:true});
  await page.clock.setFixedTime(new Date('2026-12-15T18:00:00+08:00'));
  await page.addInitScript(()=>Object.defineProperty(navigator,'connection',{value:{effectiveType:'3g'}}));
  const url=new URL('/global/zh-CN/tools/event-efficiency/?server=global-hmt&eventId=8&eventTask=trial',base);
  const requested=[];
  page.on('request',r=>requested.push(r.url()));
  const stage='**/tools_arena_index-*.css';
  let release;
  const ready=new Promise(resolve=>{release=resolve;});
  await page.route('**/trial-tasks-ui-*.js',async route=>{await ready;await route.continue();});
  await page.goto(url.href,{waitUntil:'domcontentloaded'});
  await page.locator('.tc-trial-entry[aria-busy]').waitFor();
  const panel=await panelUrl(page,'free');
  const initial=await panelUrl(page);
  const free=panel ?? '**/tools_deck-builder_index-*.js';
  await page.waitForTimeout(650);
  assert.ok(!requested.some(path=>/tools_(arena|deck-builder)_index-|prerender\/resource\.js/.test(path)));
  assert.ok(!requested.includes(free));
  const warm=Promise.all([page.waitForResponse(free),page.waitForResponse(stage)]);
  release();
  await page.locator('.tt-title').waitFor();
  const trialUrl=page.url();
  await warm;
  assert.equal(page.url(),trialUrl);
  assert.equal(await page.locator('team-draft-workbench,arena-team-workbench').count(),0);
  assert.equal(await page.locator('link[rel=stylesheet][media="not all"]').count(),2);
  const entry=await page.evaluateHandle(()=>document.querySelector('[data-event-inputs]')[Symbol.for('ournotes.tool.json.v1')]);
  await page.locator('[data-section=free]').click();
  await page.locator('[data-section=free][aria-current]').waitFor();
  if (panel) {
    assert.equal(requested.filter(path=>path===panel).length,1);
    assert.ok(await page.locator('team-draft-workbench').evaluate((host,initial)=>
      host.data.memberCards===initial.memberCards && host.data.formalRules===initial.rules,entry));
    await page.locator('[data-section=stage]').click();
    await page.locator('arena-team-workbench').waitFor();
    assert.ok(await page.locator('arena-team-workbench').evaluate((host,initial)=>
      host.data.supportCards===initial.supportCards && host.rules===initial.rules && !!host.stageData,entry));
    assert.ok(!requested.some(path=>/prerender\/resource\.js|tools_.*_index-.*\.js$|\/_groups\/(member-cards|support-cards|skills)\.json|\/arena\.json/.test(path)));
    await page.locator('[data-section=event]').click();
    await page.locator('.tt-title').waitFor();
    assert.equal(await page.locator('[data-tool-gate],[data-tool-pending]').count(),0);
    assert.ok(!requested.includes(initial),'reuse the entry panel on return');
  } else {
    assert.equal(requested.filter(path=>/tools_deck-builder_index-.*\.js$/.test(path)).length,1);
    assert.equal(requested.filter(path=>path.endsWith('/_groups/member-cards.json')).length,1);
  }
  await entry.dispose();
  await page.close();
  console.log('PASS idle tabs: wait for trial, preload both destinations without mounting, reuse inputs');
}

// Global HMT #8 has a current MyGO!!!!! COMBO stage at this instant.
async function checkNavigation(browser,base,width) {
  const page=await browser.newPage({viewport:{width,height:850},isMobile:width<600,hasTouch:width<600});
  // Keep the cold-click path deterministic and check both automatic warmup opt-outs.
  await page.addInitScript(connection=>Object.defineProperty(navigator,'connection',{value:connection}),
    width<600?{saveData:true}:{effectiveType:'2g'});
  await page.clock.setFixedTime(new Date('2026-12-15T18:00:00+08:00'));
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const eventUrl=new URL('/global/zh-CN/tools/event-efficiency/?server=global-hmt&eventId=8',base);
  const host=page.locator('event-efficiency-tool');
  const stage=page.locator('arena-team-workbench');
  const primary=page.locator('.tc-primary-nav');
  const documents=[];
  page.on('request',request=>{if(request.resourceType()==='document')documents.push(request.url());});
  const section=async name=>{
    const shell=await page.locator('.site-header').elementHandle();
    const before=documents.length;
    await page.locator('[data-section='+name+']').click();
    await page.locator('[data-section='+name+'][aria-current]').waitFor();
    assert.equal(documents.length,before,'primary tabs must not request a document');
    assert.ok(await shell.evaluate(header=>header.isConnected),'keep the site header mounted');
    await shell.dispose();
    const url=new URL(page.url());
    assert.equal(await page.locator('[data-game-server=global-en]').evaluate(link=>link.pathname),url.pathname);
    if (name!=='stage' && !url.pathname.endsWith('/tools/team/')) {
      const other=new URL(await page.locator('[data-page-edition=jp]').getAttribute('href'),base);
      assert.equal(other.pathname,url.pathname.replace('/global/','/jp/'));
      assert.equal(other.searchParams.get('eventId'),url.searchParams.get('eventId'));
    }
    assert.deepEqual(await primary.boundingBox(),navBounds,'play tabs stay aligned on '+name);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  };
  const press=name=>page.getByRole('button',{name,exact:true}).click();
  const trial=async()=>{
    await page.locator('.tc-trial-entry').click();
    await page.locator('.tt-title').waitFor();
  };
  const task=name=>page.locator('[data-event-task='+name+']').click();
  const chart=()=>host.evaluate(h=>[h.q('mode').value,h.draft.selectedSongId,h.draft.selectedDifficulty,h.q('yield-songs').value]);
  const pick=(selectedSongId,selectedDifficulty)=>host.evaluate((h,selection)=>{
    h.q('yield-songs').value='selected';
    h.songPicker.applySelection(selection);
  },{selectedSongId,selectedDifficulty});
  const ordinary=['ordinary',null,null,'all'];
  const regular=new URL('../arena/?server=global-hmt&band=1',eventUrl);
  await page.goto(regular.href);
  await page.locator('[data-stage-source=manual]').click();
  await page.locator('[data-arena-all-songs]').click();
  await page.locator('[data-arena-levels] [data-level=hard]').click();
  await page.goto(eventUrl.href);
  await host.locator('[data-event-task=team][aria-pressed=true]').waitFor();
  const navBounds=await primary.boundingBox();
  assert.deepEqual(await chart(),ordinary);
  await page.waitForTimeout(650);
  assert.equal(await page.locator('link[rel=modulepreload][href*="tools_deck-builder_index-"]').count(),0);
  // Keep the first free-play template pending while switching again.
  let resume;
  const paused=new Promise(resolve=>{resume=resolve;});
  const template=await panelUrl(page,'free') ?? '**/tools_deck-builder_index-*.js';
  await page.route(template,async route=>{await paused;await route.continue();},{times:1});
  const freeStyle='**/tools_deck-builder_index-*.css';
  await page.route(freeStyle,async route=>{await paused;await route.continue();},{times:1});
  const freeTab=primary.locator('[data-section=free]');
  const requested=page.waitForRequest(template);
  const style=page.waitForRequest(freeStyle);
  await freeTab.click();
  await Promise.all([requested,style]);
  const hint=page.locator('link[rel=preload][as=style][fetchpriority=high][href*="tools_deck-builder_index-"]');
  assert.equal(await hint.count(),1);
  assert.equal(await page.locator('link[rel=stylesheet][href*="tools_deck-builder_index-"]').getAttribute('media'),'not all');
  assert.equal(await freeTab.getAttribute('aria-busy'),'true');
  assert.deepEqual(await primary.boundingBox(),navBounds);
  assert.equal(await page.locator('[data-navigation-wait]').count(),0);
  await primary.locator('[data-section=event]').click();
  assert.equal(await primary.locator('[aria-busy]').count(),0);
  await freeTab.click();
  await section('stage');
  const arrived=page.waitForResponse(template);
  resume();
  await arrived;
  await hint.waitFor({state:'detached'});
  await section('event');
  assert.equal(await primary.locator('[aria-busy]').count(),0);
  assert.deepEqual(await chart(),ordinary);
  await trial();
  const preset=async name=>{
    await page.locator('.tt-workspace').getByRole('button',{name:'编辑',exact:true}).click();
    await press(name);await press('保存进度');
  };
  await preset('未开始');
  await page.locator('.tt-title').click();
  await page.getByRole('link',{name:'去冲分'}).last().click();
  const rush=await chart();
  assert.deepEqual(rush.slice(1,3),['music-100105','expert']);
  await trial();
  await section('free');
  const auto=await page.locator('team-draft-workbench:not([data-tool-pending])').elementHandle();
  await page.locator('[data-method=compare]').click();
  await page.locator('[data-method=auto]').click();
  await checkPerformanceTabs(page,'auto');
  assert.ok(await auto.evaluate(h=>h.isConnected));
  assert.equal(await page.locator('link[rel=prefetch][href*="/tools/deck-builder/"]').count(),0);
  await section('event');
  await page.locator('.tt-title').waitFor();
  await task('team');
  assert.deepEqual(await chart(),ordinary);
  await pick('music-100004','hard');
  await task('challenge');
  assert.deepEqual(await chart(),rush);
  await trial();
  await section('free');await section('event');
  await page.locator('.tt-title').waitFor();
  await task('team');
  assert.deepEqual(await chart(),['ordinary','music-100004','hard','selected']);
  await task('challenge');assert.deepEqual(await chart(),rush);
  await trial();
  await press('带入激奏舞台');
  await page.locator('dialog[open] a.tt-picker').filter({hasText:'MyGO'}).click();
  const record=page.getByRole('link',{name:'记录本局结果'});
  await record.waitFor();
  const recordUrl=new URL(await record.getAttribute('href'),base);
  assert.equal(await stage.evaluate(h=>h.songs.length),28);
  await page.locator('[data-arena-levels] [data-level=expert]').click();
  await page.getByLabel('各段假定名次').selectOption('2');
  const checkStage=async()=>{
    await record.waitFor();
    assert.equal(new URL(await record.getAttribute('href'),base).search,recordUrl.search);
    assert.deepEqual(await stage.evaluate(h=>[h.songs.length,h.songs.every(s=>s.difficulty==='expert'),
      h.trialMode,h.trialGoals.score.rank,h.trialGoals.section.section]),[28,true,true,2,1]);
  };
  await page.reload();await checkStage();
  await section('free');await section('stage');
  await checkStage();
  await page.reload();await checkStage();
  await page.goBack();await page.locator('[data-section=free][aria-current]').waitFor();
  await page.goForward();await checkStage();
  await page.getByRole('link',{name:'返回试炼计划'}).click();
  await page.locator('.tt-title').waitFor();
  await task('team');assert.deepEqual(await chart(),['ordinary','music-100004','hard','selected']);
  await task('challenge');assert.deepEqual(await chart(),rush);
  await trial();
  await preset('全类 Lv.5');
  await section('stage');
  await stage.getByText(/进度与带入目标不匹配/).waitFor();
  assert.equal(await record.count(),0);
  assert.equal(await stage.evaluate(h=>h.songs.length),0);
  await section('event');await page.locator('.tt-title').waitFor();
  await preset('未开始');
  await press('带入激奏舞台');
  await page.locator('dialog[open] a.tt-picker').filter({hasText:'MyGO'}).click();
  await record.waitFor();
  const linkedStage=page.url();
  await page.locator('[name=bandId]').selectOption('2');
  assert.equal(await record.count(),0);
  assert.equal(await stage.evaluate(h=>h.trialGoals),null);
  regular.searchParams.set('restoreStage','1');
  await page.goto(regular.href);
  await stage.locator('[data-stage-source=manual][aria-pressed=true]').waitFor();
  assert.deepEqual(await stage.evaluate(h=>[h.songs.length,h.songs.every(s=>s.difficulty==='hard')]),[28,true]);
  await page.clock.setFixedTime(new Date('2027-01-15T18:00:00+08:00'));
  await page.goto(linkedStage);
  await stage.getByText(/进度与带入目标不匹配/).waitFor();
  assert.equal(await record.count(),0);
  await page.clock.setFixedTime(new Date('2026-12-15T18:00:00+08:00'));

  // The most recent free-play screen owns its song, team and settings.
  for(const [path,screen] of [['song-calculator','single'],['team','batch'],['deck-builder','auto']]) {
    const url=new URL('../'+path+'/?server=global-hmt&song=music-100004&difficulty=expert&scoreMode=gekisou',eventUrl);
    for(const kind of ['member','support'])url.searchParams.set(kind+'s',[1,2,3,4,5].map(id=>kind+'-card-'+id).join(','));
    await page.goto(url.href);
    const free=page.locator('team-draft-workbench,scoring-research-workbench,team-center');
    await free.waitFor();
    const roster=()=>free.evaluate(h=>[h.draft.selectedSongId,h.draft.selectedDifficulty,h.draft.slots]);
    const initial=await roster();
    assert.equal(initial[0],'music-100004');
    if (screen==='batch') {
      await page.locator('[data-tc-difficulty][value=hard]').check();
      await page.locator('[data-tc-level]').fill('38');
      await page.locator('[data-tc-basis]').selectOption('minimumScore');
      await page.locator('[data-tc-run]').click();
      await page.locator('team-center[aria-busy=true]').waitFor();
    } else {
      await free.locator('[data-gekisou-rank]').first().selectOption('4',{force:true});
      if (screen==='auto') {
        await page.locator('[data-pairing-objective]').selectOption('maximum_song_score',{force:true});
        await page.locator('[data-method=compare]').click();
      }
    }
    await section('stage');
    // Chrome can report termination after painting the next workbench.
    await Promise.all(page.workers().map(worker=>worker.waitForEvent('close',{timeout:3000})));
    assert.equal(page.workers().length,0,'the old calculation must stop');
    await section('free');
    assert.equal(await page.locator('team-center-nav').getAttribute('data-screen'),screen);
    assert.deepEqual(await roster(),initial);
    if(screen==='batch'){
      assert.equal(await page.locator('[data-tc-basis]').inputValue(),'minimumScore');
      assert.equal(await page.locator('[data-tc-level]').inputValue(),'38');
      assert.ok(await page.locator('[data-tc-difficulty][value=hard]').isChecked());
    } else assert.equal(await free.locator('[data-gekisou-rank]').first().inputValue(),'4');
    if(screen==='auto'){
      await page.locator('[data-method=compare][aria-current]').waitFor();
      assert.equal(await page.locator('[data-pairing-objective]').inputValue(),'maximum_song_score');
    }
    const stamp=await page.evaluate(()=>performance.timeOrigin);
    await page.goBack();await page.locator('[data-section=stage][aria-current]').waitFor();
    await page.goForward();await page.locator('[data-section=free][aria-current]').waitFor();
    assert.equal(await page.evaluate(()=>performance.timeOrigin),stamp);
    assert.deepEqual(await roster(),initial);
  }

  await page.goto(eventUrl.href);
  await host.locator('[data-event-task=team][aria-pressed=true]').waitFor();
  assert.deepEqual(await chart(),ordinary,'a direct link ignores previous tab snapshots');
  await selectChallengeEvent(page);
  await pick('music-100004','hard');
  await task('quick');await pick('music-100005','normal');
  await task('challenge');
  const song=await host.evaluate(h=>'music-'+h.data.rules.tables.ChallengeMusic.find(r=>r._eventId===Number(h.q('event').value))._liveMusicId);
  await pick(song,'expert');
  await section('free');await section('event');
  await host.locator('[data-event-task=challenge][aria-pressed=true]').waitFor();
  assert.deepEqual(await chart(),['challenge',song,'expert','selected']);
  await task('team');assert.deepEqual(await chart(),['ordinary','music-100004','hard','selected']);
  await task('quick');assert.deepEqual(await chart(),['ordinary','music-100005','normal','selected']);
  const beforeRace=documents.length;
  const entries=await page.evaluate(()=>{
    const length=history.length;
    document.querySelector('[data-section=free]').click();
    document.querySelector('[data-section=stage]').click();
    return length;
  });
  await page.locator('[data-section=stage][aria-current]').waitFor();
  assert.equal(await page.evaluate(()=>history.length),entries+1,'only the latest click pushes history');
  assert.equal(documents.length,beforeRace);
  await section('event');
  const other=new URL(eventUrl);
  other.searchParams.set('server','global-en');
  await page.goto(other.href);
  await host.locator('[data-event-task=team][aria-pressed=true]').waitFor();
  assert.deepEqual(await chart(),ordinary);
  const otherStage=new URL(await page.locator('[data-section=stage]').getAttribute('href'),base);
  assert.equal(otherStage.searchParams.get('server'),'global-en');
  assert.ok(!otherStage.searchParams.has('band')&&!otherStage.searchParams.has('trialTask'));
  const [tab]=await Promise.all([
    page.context().waitForEvent('page'),
    page.locator('[data-section=free]').click({modifiers:['ControlOrMeta']})
  ]);
  await tab.locator('[data-section=free][aria-current]').waitFor();
  await tab.close();
  assert.deepEqual(await chart(),ordinary);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS navigation '+width+'px: isolated tasks, stage goals, reload, history and progress');
}

async function main() {
  const base = new URL(process.argv[2] || 'http://127.0.0.1:4399');
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(base.hostname), 'use a local preview');
  const browser = await playwright().chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL});
  try {
    if(process.argv.includes('--navigation')){
      await checkTabWarmup(browser,base);
      for(const width of [360,1440])await checkNavigation(browser,base,width);
      return;
    }
    if(process.argv.includes('--arena'))return await checkArenaResults(browser,base);
    if(process.argv.includes('--trial'))return await checkTrial(browser,base);
    if(process.argv.includes('--free'))return await checkFreeRecommendations(browser,base);
    if(process.argv.includes('--event'))return await checkDesktopEventResults(browser,base);
    await checkTeamCenter(browser,base);
    await checkFreeRecommendations(browser,base);
    await checkDesktopEventResults(browser,base);
    await checkChallengeTraining(browser,base);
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
        const menu=page.locator('.ui-select-menu');
        await field.click();
        await menu.waitFor();
        await field.click();
        assert.ok(await menu.isHidden(),'a second click closes the picker');
        await field.click();
        await menu.locator('[role=option][aria-selected=true]').click();
        assert.ok(await menu.isHidden());
        assert.ok(!await field.evaluate(n=>n.matches(':focus-visible')));
        await field.click();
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
