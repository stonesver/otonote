import test from 'node:test';
import assert from 'node:assert/strict';
import {openingStatus, openingTime, renderPublicationReview, reviewStatusText, showPublished} from '../../backend/admin/static/publication-review.mjs';

test('opening status follows the source timezone and the exact opening boundary', () => {
  const item = {opening:{startAt:'2030/01/01 09:00:00', timeZone:'Asia/Tokyo'}};
  const at = Date.parse('2030-01-01T00:00:00Z');
  assert.equal(openingTime(item.opening), at);
  assert.equal(openingStatus(item, at - 1), '未来未开放');
  assert.equal(openingStatus(item, at), '已到开放时间');
  assert.equal(openingStatus({}, at), '缺少开放时间');
  assert.equal(openingStatus({opening:{startAt:'2031/01/01 00:00:00'}}, at), '未来未开放');
  assert.equal(openingStatus({opening:{startAt:'2030/01/01 00:00:00'}}, at), '缺少开放时间');
});

class Control extends EventTarget {
  constructor(tag, text, style) {
    super();
    this.tag = tag; this.textContent = text || ''; this.styleClass = style;
    this.dataset = {}; this.children = []; this.value = ''; this.attrs = {};
  }
  append(...children) { this.children.push(...children); }
  add(option) { this.append(option); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attrs[key] = value; }
  get options() { return this.children; }
  get selectedOptions() { return this.children.filter(child => child.value === this.value); }
  get childElementCount() { return this.children.length; }
  querySelectorAll(tag) { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
}

function installControls(t) {
  const el = (tag, text, style) => new Control(tag, text, style);
  const oldDocument = globalThis.document, oldOption = globalThis.Option;
  globalThis.document = {createElement: el};
  globalThis.Option = class extends Control {
    constructor(label, value) { super('option', label); this.value = value; }
  };
  t.after(() => { globalThis.document = oldDocument; globalThis.Option = oldOption; });
  return el;
}

test('bulk selection skips future items and early group publication requires both confirmations', async t => {
  const el = installControls(t);
  t.mock.method(Date, 'now', () => Date.parse('2030-01-01T00:00:00Z'));
  const items = {};
  function add(id, kind, name, extra = {}) {
    items[id] = {id, kind, name, groups:['event-1'], events:['event-1'], state:'pending', ...extra};
  }
  add('event-1', 'events', '活动', {opening:{startAt:'2030/01/03 12:00:00', timeZone:'Asia/Tokyo'}});
  add('music-2', 'musicTracks', '曲目', {dependencies:['贴纸 Degree-4', '任务 Mission-5']});
  add('member-card-1', 'memberCards', '卡牌');
  add('story-entry-main-2', 'stories', '剧情');
  add('support-card-3', 'supportCards', '已公开留影', {groups:[], events:[], visible:true, update:true});
  const row = {serverScopes:['jp'], summary:{items, entities:[], changedProjections:[], allowlist:true},
    revision:1, publication:'1_1', status:'pending', publishAt:null};
  const prompts = [], requests = [];
  let rejectEarly = true;
  const section = renderPublicationReview({region:'jp', node:{id:'test', canPublish:true}, enabled:true, el,
    profile:{id:'work', health:{publicationReviews:{status:'ready', regions:{jp:row}}}},
    confirm:async text => { prompts.push(text); return !(rejectEarly && text.includes('仍要提前发布')); },
    api:async (_, options) => requests.push(JSON.parse(options.body)), status:() => {}, refresh:async () => {}});
  const click = element => element.dispatchEvent(new Event('click'));
  const button = text => section.querySelectorAll('button').find(node => node.textContent === text);
  click(button('多选')); click(button('全选当前结果'));
  assert.ok(section.querySelectorAll('p').some(node => node.textContent.includes('已自动排除 1 项')));
  assert.ok(!section.querySelectorAll('input').find(node => node.value === 'item-0').checked);
  click(button('清空')); click(button('多选'));
  const picker = section.querySelectorAll('select').find(node => node.attrs['aria-label'] === '审核对象');
  picker.value = 'item-0'; picker.dispatchEvent(new Event('change'));
  const scope = section.querySelectorAll('select').find(node => node.attrs['aria-label'] === '操作范围');
  scope.value = 'group'; scope.dispatchEvent(new Event('change'));
  assert.equal(section.querySelectorAll('input').find(node => node.type === 'datetime-local').value, '2030-01-03T11:00:00');
  click(button('立即发布')); await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 0);
  const early = prompts.find(text => text.includes('仍要提前发布'));
  for (const label of ['贴纸 Degree-4','任务 Mission-5','卡牌','曲目','剧情','已公开留影','定时发布']) assert.ok(early.includes(label));
  rejectEarly = false;
  click(button('立即发布')); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(({target,confirmEarlyPublish,confirmApprovedUpdates}) =>
    [target,confirmEarlyPublish,confirmApprovedUpdates]), [['group-0',true,true]]);
});

for (const [action, label] of [['withdraw', '撤回已公开内容'], ['withdraw-cover', '撤回曲封贴纸'],
                                ['allow-cover', '恢复曲封贴纸'], ['publish', '立即发布']]) {
  test(action + ' blocks held updates and submits only after confirming the listed updates', async t => {
    const el = installControls(t);
    const song = {id:'music-2', kind:'musicTracks', name:'目标歌曲', groups:[], state:'held',
      visible:action === 'withdraw', holdCoverSticker:action === 'allow-cover'};
    const card = {id:'member-card-1', kind:'memberCards', name:'卡牌新版', groups:[], state:'held', visible:true, update:true};
    const row = {serverScopes:['jp'], publication:'2_1', revision:1, status:'pending', publishAt:null,
      remaining:'pending', summary:{items:{[song.id]:song, [card.id]:card}, entities:[], changedProjections:[], allowlist:true}};
    const requests = [], prompts = [];
    let accept = false;
    const section = renderPublicationReview({region:'jp', node:{id:action, canPublish:true}, enabled:true, el,
      profile:{id:'work', health:{publicationReviews:{status:'ready', regions:{jp:row}}}},
      confirm:async text => { prompts.push(text); return !text.includes('一并同步') || accept; },
      api:async (_, options) => requests.push(JSON.parse(options.body)), status:() => {}, refresh:async () => {}});
    const picker = section.querySelectorAll('select').find(node => node.attrs['aria-label'] === '审核对象');
    const target = action === 'publish' ? 'remaining' : 'item-1';
    assert.ok(picker.options.some(option => option.value === target));
    picker.value = target;
    picker.dispatchEvent(new Event('change'));
    const button = section.querySelectorAll('button').find(node => node.textContent === label);
    assert.equal(button.disabled, true);
    card.state = 'pending';
    picker.dispatchEvent(new Event('change'));
    assert.equal(button.disabled, false);
    const click = async () => { button.dispatchEvent(new Event('click')); await new Promise(resolve => setImmediate(resolve)); };
    await click();
    assert.ok(prompts.some(text => text.includes('一并同步') && text.includes('卡牌新版（member-card-1）')));
    assert.deepEqual(requests, []);
    accept = true;
    await click();
    assert.deepEqual(requests.map(({action, target, confirmApprovedUpdates}) => [action, target, confirmApprovedUpdates]),
      [[action, target, true]]);
  });
}

test('an otherwise published batch still surfaces its pending common changes', () => {
  const row = {status:'pending',remaining:'pending',summary:{items:{card:{state:'published'}}}};
  assert.equal(reviewStatusText(row),'通用资料待审');
  row.summary.items.event = {state:'pending'};
  assert.equal(reviewStatusText(row),'待审核 1 项 · 通用资料待审');
  row.summary.processing = true;
  assert.equal(reviewStatusText(row),'审核决定处理中');
});

test('the editor renders only the selected region and retains its own filters', t => {
  const el = installControls(t);
  const batch = name => ({status:'pending', publication:'1_1', revision:1, serverScopes:['jp'],publishAt:null,
    summary:{changedProjectionCount:0,changedProjections:[],entities:[],
      items:{a:{id:'character-1',kind:'characters',name,state:'pending',groups:[]}}}});
  const regions = {global:batch('国际服角色'),jp:batch('日服角色')};
  const render = region => renderPublicationReview({region,el,enabled:false,node:{id:'separate'},
    profile:{id:'work',health:{publicationReviews:{status:'ready',regions}}}});
  const jp = render('jp');
  const search = section => section.querySelectorAll('input').find(input=>input.type==='search');
  const options = section => section.querySelectorAll('select').find(select=>select.attrs['aria-label']==='审核对象').options;
  assert.equal(options(jp).length,1);
  assert.match(options(jp)[0].textContent,/日服角色/);
  search(jp).value='角色';search(jp).dispatchEvent(new Event('input'));
  assert.equal(search(render('global')).value,'');
  assert.equal(search(render('jp')).value,'角色');
  regions.jp.summary.items.a.visible = true;
  showPublished('separate','work','jp');
  const published = render('jp');
  assert.equal(search(published).value,'');
  assert.equal(published.querySelectorAll('select').find(s=>s.attrs['aria-label']==='审核状态').value,'published');
  assert.match(options(published)[0].textContent,/旧版公开中/);
  assert.equal(render('global').querySelectorAll('select').find(s=>s.attrs['aria-label']==='审核状态').value,'work');
});
