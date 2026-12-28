const drafts = new Map();
const submitted = new Map();
const targets = new Map();
const filters = new Map();
const eventScopes = new Map();
const batches = new Map();
const statuses = {pending:'待审核', scheduled:'等待公开时间', held:'已暂缓', published:'内容已放行', stale:'线上版本已变化'};
const kinds = {bands:'乐队', characters:'角色', memberCards:'成员卡', supportCards:'留影', musicTracks:'歌曲', events:'活动', stories:'剧情'};
const scopes = {'global-hmt':'港澳台', 'global-kr':'韩服', 'global-en':'EN', jp:'日服'};
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',hourCycle:'h23',dateStyle:'medium',timeStyle:'medium'});
const displayTime = stamp => clock.format(stamp * 1000);

export function reviewStatusText(row) {
  if (!row) return '暂无批次';
  if (!row.summary.items || row.status === 'stale') return statuses[row.status] || '状态未知';
  if (row.summary.processing) return '审核决定处理中';
  const rows = Object.values(row.summary.items);
  const count = state => rows.filter(item => item.state === state).length;
  const parts = [];
  const pending = count('pending');
  if (pending) parts.push(`待审核 ${pending} 项`);
  if (row.remaining === 'pending') parts.push('通用资料待审');
  for (const [state, label] of [['held','已暂缓'], ['scheduled','已定时'], ['withdrawing','撤回中']]) {
    const total = count(state);
    if (total) parts.push(`${label} ${total} 项`);
  }
  return parts.join(' · ') || '暂无待处理内容';
}

const reviewStates = {new:'新增待审', update:'更新待审', published:'已公开', held:'已暂缓', scheduled:'已定时', withdrawing:'撤回中'};
const reviewState = row => row.state === 'pending' ? (row.visible ? 'update' : 'new') : row.state;
const normalize = value => value.normalize('NFKC').trim().toLowerCase();

export function openingTime(opening = {}) {
  const raw = String(opening.startAt || '').replaceAll('/', '-').replace(' ', 'T');
  if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return Date.parse(raw);
  if (!opening.timeZone || !raw) return NaN;
  const wall = Date.parse(raw + 'Z');
  if (!Number.isFinite(wall)) return NaN;
  // Resolve the Master's wall clock in its source zone, independently of the browser's zone.
  const formatter = new Intl.DateTimeFormat('sv-SE', {timeZone:opening.timeZone,
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
  let instant = wall;
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
    const local = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
    if (local === wall) return instant;
    instant += wall - local;
  }
  return NaN;
}

export function openingStatus(item, now = Date.now()) {
  const at = openingTime(item.opening);
  if (!Number.isFinite(at) && item.opening?.startAt && !item.opening.timeZone) {
    const wall = Date.parse(item.opening.startAt.replaceAll('/', '-').replace(' ', 'T') + 'Z');
    if (wall - 14 * 3600000 > now) return '未来未开放';
    if (wall + 12 * 3600000 <= now) return '已到开放时间';
  }
  return !Number.isFinite(at) ? '缺少开放时间' : at > now ? '未来未开放' : '已到开放时间';
}

const coverAction = action => ['withdraw-cover', 'allow-cover'].includes(action);
const syncsUpdates = action => ['publish', 'schedule', 'withdraw'].includes(action) || coverAction(action);

export function releaseSelection(items, selected, action = 'publish') {
  const ids = new Set(selected.map(item => item.id));
  const updates = Object.values(items).filter(item => item.update && (coverAction(action) || !ids.has(item.id)));
  const releasing = action === 'withdraw' || coverAction(action) ? updates : [...selected, ...updates];
  const events = new Set(releasing.filter(item => item.kind === 'events').map(item => item.id));
  const related = Object.values(items).filter(item => item.events?.some(id => events.has(id)));
  const closure = new Set();
  for (const item of [...releasing, ...related]) {
    closure.add(`${kinds[item.kind]} · ${item.name}（${item.id}）`);
    for (const dependency of item.dependencies || []) closure.add(dependency);
  }
  return {updates, releasing, closure:[...closure], held:updates.filter(item => item.state === 'held')};
}

export function showPublished(nodeId, profileId, region) {
  const key = `${nodeId}:${profileId}:${region}`;
  filters.set(key, {kind:'', state:'published', query:''});
  const batch = batches.get(key);
  if (batch) batch.enabled = batch.detail = false;
}

function itemPicker(items, identity, viewKey, el, remaining, allowlist, openDetail) {
  const wrapper = el('div', null, 'review-finder');
  const entries = Object.keys(items).sort().map(key => items[key]);
  const filter = filters.get(viewKey) || {kind:'', state:'work', query:''};
  filters.set(viewKey, filter);
  const saved = batches.get(viewKey);
  const batch = saved?.identity === identity ? saved : {identity, enabled:saved?.enabled || false, selected:new Set()};
  batches.set(viewKey, batch);
  const categories = el('div', null, 'review-categories');
  categories.setAttribute('role', 'group');
  categories.setAttribute('aria-label', '内容分类');
  const categoryButtons = new Map();
  for (const [kind, name] of [['','全部'], ['events','活动'], ['memberCards','成员卡'], ['supportCards','留影'], ['musicTracks','歌曲'], ['stories','剧情'], ['bands','乐队'], ['characters','角色']]) {
    if (kind && kind !== filter.kind && !entries.some(item => item.kind === kind)) continue;
    const button = el('button', name); button.type = 'button';
    button.addEventListener('click', () => { filter.kind = kind; render(); });
    categoryButtons.set(kind, button); categories.append(button);
  }
  const fields = el('div', null, 'review-search-fields');
  const search = el('input'); search.type = 'search'; search.placeholder = '名称、编号或活动名';
  search.setAttribute('aria-label', '查找审核对象'); search.value = filter.query;
  const state = el('select'); state.setAttribute('aria-label', '审核状态');
  state.add(new Option('待处理内容', 'work'));
  for (const [key, label] of Object.entries({'':'全部状态', ...reviewStates})) state.add(new Option(label, key));
  state.value = filter.state; fields.append(search, state);
  const jump = el('button','','review-jump');
  jump.type = 'button';
  jump.addEventListener('click',()=>{
    state.value = filter.state = filter.state === 'published' ? 'work' : 'published';
    filter.kind = filter.query = search.value = '';
    batch.detail = false;
    render();
  });
  const count = el('p', '', 'review-match-count'); count.setAttribute('role', 'status');
  const picker = el('div', null, 'review-results');
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', '审核对象');
  picker.dataset.reviewList = identity;
  const batchControls = el('div', null, 'review-batch-tools');
  const mode = el('button', '多选'); mode.type = 'button';
  const selectAll = el('button', '全选当前结果'); selectAll.type = 'button';
  const clear = el('button', '清空'); clear.type = 'button';
  const reviewBatch = el('button','审核已选','review-batch-next primary');
  reviewBatch.type = 'button';
  reviewBatch.addEventListener('click',openDetail);
  const selection = el('details', null, 'review-batch-selection');
  selection.dataset.disclosure = viewKey + ':selected';
  const selectionCount = el('summary');
  const selectedList = el('ul'); selection.append(selectionCount, selectedList);
  batchControls.append(selectAll, clear);
  const choices = new Map();
  const options = [];
  const byGroup = new Map();
  for (const entry of entries) {
    for (const key of entry.groups) {
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(entry);
    }
  }
  for (const [index, item] of entries.entries()) {
    const groupNames = item.groups.map(id => items[id]?.name || id);
    const category = kinds[item.kind] || item.kind;
    const stateKey = reviewState(item);
    const stateLabel = reviewStates[stateKey] || item.state;
    const query = normalize([item.id, item.name, ...groupNames].join(' '));
    const members = byGroup.get(item.id) || [];
    const states = members.length ? members.map(reviewState) : [stateKey];
    if (item.visible && !states.includes('published')) states.push('published');
    const pendingChildren = members.filter(entry => entry.id !== item.id && entry.state !== 'published').length;
    const value = 'item-' + index;
    const group = members.length > 1 ? 'group-' + index : '';
    if (item.state !== 'published') choices.set(value, {label:`${category} · ${item.name}`, items:[item]});
    if (group && members.some(entry => entry.state !== 'published'))
      choices.set(group, {label:`活动整组 · ${item.name}`, items:members.filter(entry => entry.state !== 'published')});
    options.push({value, group, kind:item.kind, category, name:item.name, states, stateKey, stateLabel, query,
      hint:item.visible && item.state !== 'published' ? '旧版公开中' : pendingChildren ? '组内待处理 ' + pendingChildren + ' 项' : item.state === 'scheduled' && item.at
        ? displayTime(item.at) + ' 发布' : item.state === 'published' ? item.id : openingStatus(item)});
  }
  if (remaining === 'pending' && (allowlist || entries.every(item => item.state === 'published'))) {
    options.push({value:'remaining', kind:'',category:'通用', name:'通用资料及关联媒体', states:['update'],
      stateKey:'update',stateLabel:'更新待审', query:'整版其他变更 通用资料及关联媒体',hint:'保留单独审核的决定'});
  }
  const byTarget = new Map(options.map(opt => [opt.value, opt]));
  const passes = (opt,key) => !key || (key === 'work' ? opt.states.some(s => s !== 'published') : opt.states.includes(key));
  for (const option of state.options) {
    option.textContent += '  ' + options.filter(opt => passes(opt,option.value)).length;
  }
  const empty = el('div',null,'empty');
  const reset = el('button','查看全部内容');
  reset.type = 'button';
  reset.addEventListener('click',()=>{
    search.value = filter.query = filter.kind = state.value = filter.state = '';
    render();
    search.focus();
  });
  empty.append(el('strong','没有符合条件的内容'),reset);
  const more = el('button','显示更多','review-more');
  more.type = 'button';
  const pageSize = 40;
  let matches = [];
  const selectedItems = () => [...new Map([...batch.selected].flatMap(key => choices.get(key).items)
    .map(item => [item.id, item])).values()];
  const resultKeys = () => matches.map(opt => opt.value).filter(key => choices.has(key));
  function syncSelection() {
    const keys = resultKeys();
    selectAll.disabled = !keys.some(key => !batch.selected.has(key));
    clear.disabled = !batch.selected.size;
    selection.hidden = !batch.enabled || !batch.selected.size;
    selectionCount.textContent = `已选 ${selectedItems().length} 项`;
    selectedList.replaceChildren(...[...batch.selected].map(key => {
      const entry = choices.get(key);
      const row = el('li', null, 'review-batch-selected');
      const remove = el('button', '移除'); remove.type = 'button';
      remove.setAttribute('aria-label', `移除 ${entry.label}`);
      remove.addEventListener('click', () => {
        batch.selected.delete(key); syncSelection();
        (batch.selected.size ? selectionCount : mode).focus();
      });
      row.append(el('span', entry.label), remove); return row;
    }));
    reviewBatch.hidden = !batch.enabled || !batch.selected.size;
    reviewBatch.textContent = '审核已选 ' + selectedItems().length + ' 项';
    for (const checkbox of picker.querySelectorAll('input')) checkbox.checked = batch.selected.has(checkbox.value);
    for (const button of picker.querySelectorAll('button')) {
      button.setAttribute('aria-pressed',String(button.value === picker.dataset.selected));
    }
    picker.dispatchEvent(new Event('change'));
  }
  function batchOption(key, label, accessibleLabel = label) {
    const row = el('label', null, 'review-batch-option');
    const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.value = key;
    checkbox.setAttribute('aria-label', accessibleLabel);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) batch.selected.add(key);
      else batch.selected.delete(key);
      syncSelection();
    });
    row.append(checkbox, typeof label === 'string' ? el('span',label) : label); return row;
  }
  function makeRow(opt) {
    const content = el('span',null,'review-row-body');
    const name = el('span',null,'review-row-name');
    name.append(el('strong',opt.name),el('small',opt.hint));
    const badge = el('span',opt.stateLabel,'review-state');
    badge.dataset.state = opt.stateKey;
    content.append(el('span',opt.category,'review-kind'),name,badge);
    if (batch.enabled) {
      const row = el('div',null,'review-batch-row');
      if (choices.has(opt.value)) row.append(batchOption(opt.value,content,choices.get(opt.value).label));
      else row.append(content);
      if (choices.has(opt.group)) {
        const group = choices.get(opt.group);
        row.append(batchOption(opt.group, '整组 · ' + group.items.length + ' 项', group.label));
      }
      return row;
    }
    const button = el('button',null,'review-row');
    button.type = 'button'; button.value = opt.value;
    button.append(content);
    button.addEventListener('click',()=>{
      targets.set(identity,opt.value);
      picker.dataset.selected = opt.value;
      syncSelection();
      openDetail();
    });
    return button;
  }
  function render(extend = false) {
    for (const [kind, button] of categoryButtons) button.setAttribute('aria-pressed', String(kind === filter.kind));
    const terms = normalize(filter.query).split(/\s+/).filter(Boolean);
    matches = options.filter(opt => (!filter.kind || opt.kind === filter.kind) && passes(opt,filter.state)
      && terms.every(word => opt.query.includes(word)));
    const index = matches.findIndex(opt => opt.value === targets.get(identity));
    const current = matches[Math.max(index,0)];
    picker.dataset.selected = current?.value || '';
    if (current) targets.set(identity,current.value);
    else targets.delete(identity);
    mode.setAttribute('aria-pressed', String(batch.enabled));
    mode.textContent = batch.enabled ? '退出多选' : '多选';
    jump.hidden = batch.enabled;
    jump.textContent = filter.state === 'published' ? '返回待处理' : '查看已公开';
    batchControls.hidden = !batch.enabled;
    const visible = batch.enabled ? matches.filter(opt => choices.has(opt.value) || choices.has(opt.group)) : matches;
    mode.disabled = !batch.enabled && !matches.some(opt => choices.has(opt.value) || choices.has(opt.group));
    picker.hidden = !visible.length;
    empty.hidden = !!visible.length;
    if (!extend) picker.scrollTop = 0;
    filter.limit = extend ? filter.limit + pageSize : Math.max(filter.limit || pageSize,index+1);
    more.hidden = visible.length <= filter.limit;
    const top = picker.scrollTop;
    picker.replaceChildren(...visible.slice(0,filter.limit).map(makeRow));
    if (!more.hidden) picker.append(more);
    picker.scrollTop = top;
    count.textContent = batch.enabled ? '可多选 ' + visible.length + ' 项' : '共 ' + matches.length + ' 项';
    if (batch.enabled && !visible.length && matches.length) count.textContent = '当前结果没有可批量处理的条目。';
    syncSelection();
  }
  more.addEventListener('click',()=>{
    const previous = filter.limit;
    render(true);
    const next = picker.children[previous];
    (batch.enabled ? next.querySelector('input') : next).focus();
  });
  search.addEventListener('input', () => { filter.query = search.value; render(); });
  state.addEventListener('change', () => { filter.state = state.value; render(); });
  mode.addEventListener('click', () => { batch.enabled = !batch.enabled; batch.detail = false; render(); });
  selectAll.addEventListener('click', () => {
    const excluded = new Set();
    for (const key of resultKeys()) {
      const [item] = choices.get(key).items;
      if (openingStatus(item) === '未来未开放') excluded.add(item.id);
      else batch.selected.add(key);
    }
    for (const key of [...batch.selected]) {
      const picked = choices.get(key).items;
      if (picked.some(item => excluded.has(item.id))) {
        batch.selected.delete(key);
        for (const item of picked) {
          if (!excluded.has(item.id)) batch.selected.add('item-' + entries.indexOf(item));
        }
      }
    }
    count.textContent = `匹配 ${matches.length} 个审核对象 · 已自动排除 ${excluded.size} 项未来未开放条目`;
    syncSelection();
  });
  clear.addEventListener('click', () => { batch.selected.clear(); syncSelection(); });
  const tools = el('div', null, 'review-tools');
  tools.append(count,jump,batchControls);
  fields.append(mode);
  const title = el('div', null, 'review-list-title');
  title.append(el('h4','内容列表'), tools);
  wrapper.append(title, fields, categories, picker, empty, selection, reviewBatch);
  render();
  return {wrapper,picker,batch,selectedItems,selected:()=>byTarget.get(picker.dataset.selected)};
}

function configuredTime(opening) {
  const zone = {'Asia/Tokyo':'日本时间','Asia/Shanghai':'北京时间'}[opening.timeZone] || opening.timeZone || '原表未标时区';
  return `${opening.startAt}（${zone}）`;
}

function renderOpening(host, item, group, items, el) {
  host.replaceChildren();
  const opening = item.opening || {};
  function fact(name, value) { host.append(el('dt', name), el('dd', value)); }
  fact('开放状态', openingStatus(item));
  if (opening.startAt) fact(group ? '活动配置开始时间' : '游戏配置开放时间', configuredTime(opening));
  else fact('游戏配置开放时间', '未提供单项时间');
  if (item.kind === 'stories') {
    for (const id of item.events || []) {
      const event = items[id];
      if (event?.opening?.startAt) fact('关联活动开始', `${event.name} · ${configuredTime(event.opening)}`);
      const points = opening.eventPoints?.[id];
      if (points) fact('解锁条件', `${event?.name || id} · 活动积分 ${points}`);
    }
    if (opening.friendshipLevel) fact('解锁条件', `羁绊等级 ${opening.friendshipLevel}`);
  }
  if (!group && item.state === 'scheduled' && item.at) fact('已定时发布', displayTime(item.at) + '（北京时间）');
}

export function renderPublicationReview({node, profile, region, enabled, el, api, status, refresh, confirm}) {
  const section = el('section', null, 'content-review');
  const title = el('div', null, 'review-title');
  title.append(el('h3', `${region === 'global' ? '国际服' : '日服'} · 公开前审核`));
  section.append(title);
  const reviews = profile.health?.status === 'unavailable' ? null : profile.health?.publicationReviews;
  if (!reviews || reviews.status !== 'ready') {
    section.append(el('p', reviews?.status === 'disabled' ? '尚未启用发布审核。' : '审核状态暂不可用，请刷新或检查健康采样。', 'caption'));
    return section;
  }
  const row = reviews.regions?.[region];
  if (row) {
    title.append(el('span', `适用区服 · ${row.serverScopes.map(scope => scopes[scope] || scope).join('、')}`));
    const card = el('div', null, 'review-body');
    section.append(card);
    if (row.publishAt != null && !row.summary.processing) title.append(el('span', `下次定时发布 · ${displayTime(row.publishAt)}（北京时间）`));
    const summary = el('details', null, 'review-summary'); summary.dataset.disclosure = `${node.id}:review:${region}`;
    summary.append(el('summary', `批次变更 · ${row.summary.changedProjectionCount} 份资料`),
      el('p', row.contentReleaseId, 'delivery-version'));
    for (const item of row.summary.entities) {
      summary.append(el('p', `${kinds[item.kind] || item.kind}：新增 ${item.added} 项${item.names.length ? ' · ' + item.names.join('、') : ''}${item.added > item.names.length ? ' 等' : ''}`));
    }
    summary.append(el('p', '新增数按批次生成时统计，包含随后已公开的条目。', 'caption'));
    const files = el('ul');
    for (const name of row.summary.changedProjections) files.append(el('li', name));
    summary.append(files, el('small', `批次 ${row.publication} · ${row.releaseId}`)); section.append(summary);
    if (row.status === 'stale') card.append(el('p', '请基于当前线上版本重新准备候选后审核。', 'caption'));
    const items = row.summary.items;
    if (['pending', 'scheduled', 'held'].includes(row.status) || (items && row.status === 'published')) {
      const identity = `${node.id}:${profile.id}:${region}:${row.publication}:${row.revision}`;
      const back = el('button','返回列表','review-back');
      back.type = 'button';
      back.setAttribute('aria-label','返回列表');
      function openDetail() {
        controls.batch.top = picker.scrollTop;
        workspace.dataset.detail = 'true';
        controls.batch.detail = true;
        if (back.offsetWidth) {
          back.focus({preventScroll:true});
          workspace.scrollIntoView({block:'start'});
        }
      }
      const controls = items && !row.summary.processing ? itemPicker(items, identity, `${node.id}:${profile.id}:${region}`, el, row.remaining, row.summary.allowlist, openDetail) : null;
      const picker = controls?.picker;
      const workspace = el('div', null, controls ? 'review-workspace' : '');
      card.append(workspace);
      if (controls) {
        workspace.dataset.detail = String(!!controls.batch.detail);
        workspace.append(controls.wrapper);
        back.addEventListener('click',()=>{
          workspace.dataset.detail = 'false';
          controls.batch.detail = false;
          picker.scrollTop = controls.batch.top || 0;
          const target = controls.wrapper.querySelector('.review-batch-next:not([hidden]),.review-row[aria-pressed=true]');
          target?.focus({preventScroll:true});
          workspace.scrollIntoView({block:'start'});
        });
      }
      const panel = el('section', null, 'review-publish-panel');
      panel.setAttribute('aria-label','审核详情');
      const context = el('div',null,'review-context');
      const range = el('p','发布范围 · '+row.serverScopes.map(key=>scopes[key] || key).join('、'),'review-range');
      const heading = el('h4'), badge = el('span', '', 'review-selected-state');
      const header = el('div', null, 'review-selected-heading');
      header.append(badge, heading);
      heading.setAttribute('aria-live','polite');
      const facts = el('dl', null, 'review-opening');
      const label = el('label', '网站定时发布时间（北京时间）');
      const input = document.createElement('input'); input.type = 'datetime-local'; input.step = '1';
      const scopeLabel = el('label', '操作范围', 'review-event-scope');
      const scope = el('select'); scope.setAttribute('aria-label', '操作范围');
      scope.add(new Option('仅活动本身', 'item')); scope.add(new Option('整组', 'group'));
      scopeLabel.append(scope);
      const actionTarget = () => {
        if (controls?.batch.enabled) return controls.batch.selected.size ? 'batch:' + [...controls.batch.selected].sort().join(',') : '';
        const value = picker?.dataset.selected || '';
        return !scopeLabel.hidden && scope.value === 'group' ? value.replace('item-', 'group-') : value;
      };
      const draftKey = () => identity + ':' + (controls?.batch.enabled ? 'batch' : actionTarget());
      input.addEventListener('input', () => drafts.set(draftKey(), input.value)); label.append(input);
      const actions = el('div', null, 'review-publish-actions'), immediate = el('div', null, 'toolbar');
      const schedule = el('details', null, 'review-publish-schedule');
      schedule.dataset.disclosure = identity + ':schedule';
      schedule.append(el('summary', '定时发布'), label);
      const message = el('p', '', 'caption'); message.setAttribute('role', 'status');
      actions.append(immediate);
      const canWrite = enabled && node.canPublish;
      input.disabled = !canWrite;
      if (!canWrite) message.textContent = '只读模式 · 无法提交审核决定';
      else if (submitted.has(identity)) message.textContent = submitted.get(identity);
      const ordered = items ? Object.keys(items).sort() : [];
      function releaseDetails(action) {
        const target = actionTarget();
        const [type, ordinal] = target.split('-');
        const id = ordered[Number(ordinal)];
        const selected = controls?.batch.enabled ? controls.selectedItems()
          : type === 'group' ? Object.values(items).filter(item => item.groups.includes(id))
          : items?.[id] ? [items[id]] : [];
        return releaseSelection(items || {}, selected, action);
      }
      const updateNotice = el('p', '', 'review-update-warning');
      function refreshGuidance() {
        const {updates, held, releasing} = releaseDetails();
        const target = actionTarget();
        const single = controls && !controls.batch.enabled ? controls.selected() : null;
        const published = single?.stateKey === 'published' && !target.startsWith('group-');
        actions.hidden = !!picker && !target && !row.summary.processing;
        schedule.hidden = published || target === 'remaining';
        if (canWrite && !submitted.has(identity)) message.textContent = '';
        updateNotice.textContent = held.length ? '请先解除这些公开更新的暂缓，或将其一并选中：' + held.map(item => item.name).join('、')
          : updates.length ? '同时更新已公开的内容 · ' + updates.map(item => item.name).join('、') : '';
        updateNotice.hidden = !updateNotice.textContent || !actionTarget();
        schedule.open = !!drafts.get(draftKey()) || single?.stateKey === 'scheduled';
        const future = releasing.map(item => openingTime(item.opening)).filter(at => at > Date.now());
        if (actionTarget() && future.length && !drafts.has(draftKey())) {
          input.value = new Date(Math.max(...future) + 8 * 3600000).toISOString().slice(0,19);
          schedule.open = true;
        }
        if (actionTarget() && releasing.some(item => openingStatus(item) === '未来未开放')) schedule.open = true;
      }
      function showItems(label, names) {
        const list = el('ul');
        for (const name of names) list.append(el('li', name));
        context.append(el('strong',label), list);
      }
      function selectedDetails() {
        if (controls) workspace.dataset.detail = String(!!controls.batch.detail);
        context.replaceChildren();
        if (row.summary.processing) {
          scopeLabel.hidden = badge.hidden = facts.hidden = updateNotice.hidden = true;
          heading.textContent = '审核决定处理中';
          context.append(el('p','请先核对 Actions 的运行结果。若执行失败，可重试已保存的决定，或取消尚未生效的决定。'));
          return;
        }
        if (controls?.batch.enabled) {
          const picked = controls.selectedItems();
          scopeLabel.hidden = facts.hidden = true;
          heading.textContent = picked.length ? `批量审核 ${picked.length} 项` : '请勾选要审核的条目';
          badge.hidden = true;
          if (picked.length) showItems('本次审核',picked.map(item=>kinds[item.kind]+' · '+item.name));
          else context.append(el('p','可以跨分类选择内容。全选当前结果会跳过未来才开放的条目。'));
          input.value = drafts.get(draftKey()) ?? '';
          refreshGuidance();
          return;
        }
        const [type, ordinal] = (picker?.dataset.selected || '').split('-');
        const item = items?.[ordered[Number(ordinal)]];
        const members = item?.kind === 'events' ? Object.values(items).filter(entry => entry.groups.includes(item.id)) : [];
        scopeLabel.hidden = members.length < 2;
        scope.options[1].textContent = `整组（含 ${members.length} 项）`;
        scope.value = eventScopes.get(identity + ':' + picker?.dataset.selected) || 'item';
        const group = !scopeLabel.hidden && scope.value === 'group';
        heading.textContent = item ? item.name : type === 'remaining' ? '通用资料及关联媒体' : picker ? '请选择审核对象' : '整批发布';
        badge.textContent = item ? (group ? '活动整组' : kinds[item.kind] + ' · ' + reviewStates[reviewState(item)]) : '';
        badge.hidden = !item;
        if (item) {
          renderOpening(facts, item, group, items, el);
          if (members.length > 1) {
            const related = members.filter(entry=>entry.id !== item.id);
            showItems(group ? '随活动一起审核' : '关联内容 · 本次未选',related.map(entry=>kinds[entry.kind]+' · '+entry.name));
          } else if (item.kind !== 'events' && item.groups.length) {
            const names = item.groups.map(id => items[id]?.name || id);
            facts.append(el('dt','所属活动'),el('dd',names.join('、')));
          }
          if (item.dependencies?.length) showItems('关联资料',item.dependencies);
        } else {
          facts.replaceChildren();
          if (type === 'remaining') {
            context.append(el('p','确认后将发布本批其余通用资料及其引用的媒体。单独审核的条目保留原决定。'));
            if (row.summary.changedProjections.length) showItems('本批次变更的资料',row.summary.changedProjections);
          } else if (picker) context.append(el('p','调整筛选条件，选择要审核的内容。'));
        }
        facts.hidden = !facts.childElementCount;
        const at = picker ? (!group && item?.at) : row.publishAt;
        input.value = drafts.get(draftKey()) ?? (at ? new Date(at * 1000 + 8 * 3600000).toISOString().slice(0,16) : '');
        refreshGuidance();
      }
      scope.addEventListener('change', () => {
        eventScopes.set(identity + ':' + picker.dataset.selected, scope.value);
        picker.dispatchEvent(new Event('change'));
      });
      selectedDetails();
      picker?.addEventListener('change', selectedDetails);
      function applicable(action) {
        if (!picker || ['process','cancel'].includes(action)) return true;
        if (syncsUpdates(action) && releaseDetails(action).held.length) return false;
        if (controls.batch.enabled) return ['publish', 'schedule', 'hold'].includes(action) && controls.batch.selected.size > 0;
        if (picker.dataset.selected === 'remaining') return action === 'publish';
        const match = /^(item|group)-(\d+)$/.exec(actionTarget());
        if (!match) return false;
        const id = ordered[Number(match[2])];
        const selection = match[1] === 'group' ? Object.values(items).filter(item => item.groups.includes(id)) : [items[id]];
        if (action === 'withdraw') return selection.some(item => item.visible);
        if (coverAction(action)) {
          const song = items[id];
          return match[1] === 'item' && song.kind === 'musicTracks' && (action === 'allow-cover'
            ? song.holdCoverSticker : !song.holdCoverSticker && !song.visible && song.state === 'held');
        }
        return selection.some(item => item.state !== 'published');
      }
      const choices = [['publish','立即发布'], ['schedule','按此时间发布'], ['hold','暂缓'], ...(items ? [['withdraw','撤回已公开内容']] : [])];
      if (row.summary.allowlist) choices.push(['withdraw-cover', '撤回曲封贴纸'], ['allow-cover', '恢复曲封贴纸']);
      for (const [action, text] of row.summary.processing ? [['process','重试已保存的审核决定'], ['cancel','取消未生效的决定']] : choices) {
        const button = el('button', text); button.type = 'button';
        const update = () => {
          const available = applicable(action);
          button.disabled = !canWrite || submitted.has(identity) || !available;
          if (action === 'withdraw' || coverAction(action)) button.hidden = !available;
          if (action === 'publish' || action === 'hold') {
            const published = controls?.selected()?.stateKey === 'published';
            button.hidden = !!picker && !controls.batch.enabled && (published && !actionTarget().startsWith('group-')
              || action === 'hold' && actionTarget() === 'remaining');
          }
        };
        update();
        picker?.addEventListener('change', update);
        button.addEventListener('click', async () => {
          const target = ['process','cancel'].includes(action) ? null : actionTarget();
          if (target === 'remaining' && action !== 'publish') { message.textContent = '其余变更仅支持确认后发布。'; return; }
          if (!['process','cancel'].includes(action) && picker && !target) { message.textContent = '请先选择审核对象。'; return; }
          const picked = controls?.batch.enabled ? controls.selectedItems() : [];
          const selected = picked.length ? `${picked.slice(0,3).map(item => item.name).join('、')}${picked.length > 3 ? `等 ${picked.length} 项` : ''}`
            : !scopeLabel.hidden ? heading.textContent + ' · ' + scope.selectedOptions[0].textContent
            : target ? controls.selected().category + ' · ' + controls.selected().name : '本批次全部内容';
          if (['process','cancel'].includes(action) && !await confirm(`确定对${region === 'global' ? '国际服' : '日服'}批次 ${row.publication} 执行此操作？`,text)) return;
          if (action === 'withdraw' && !await confirm(`撤回「${selected}」？已公开内容将重新生成，旧版本链接的访问许可也会更新。`,text)) return;
          if (coverAction(action) && !await confirm(`确认对「${selected}」执行“${text}”？`,text)) return;
          if (action === 'hold' && !await confirm(`暂缓「${selected}」的本次更新？`,text)) return;
          const publishAt = action === 'schedule' ? Date.parse(input.value + '+08:00') / 1000 : null;
          if (action === 'schedule' && (!Number.isFinite(publishAt) || publishAt <= Date.now() / 1000)) {
            message.textContent = '请填写未来的、已确认的正式公开时间。'; return;
          }
          let confirmApprovedUpdates = false, confirmEarlyPublish = false;
          if (syncsUpdates(action) && items) {
            const details = releaseDetails(action);
            if (details.held.length) { message.textContent = updateNotice.textContent; return; }
            if (details.updates.length) {
              confirmApprovedUpdates = await confirm('以下已公开条目的新版也会随本次操作发布，确认一并同步？\n' +
                details.updates.map(item => item.name + '（' + item.id + '）').join('\n'), '一并同步');
              if (!confirmApprovedUpdates) return;
            }
            if (action === 'publish' && details.releasing.some(item => openingStatus(item) === '未来未开放')) {
              confirmEarlyPublish = await confirm('所选内容含未来未开放条目。建议取消并使用已填入开放时间的“定时发布”。确认后还需核对发布范围。仍要提前发布？\n关联内容：\n' + details.closure.join('\n'), '提前发布');
              if (!confirmEarlyPublish) return;
            }
          }
          if (['publish', 'schedule'].includes(action) && !await confirm(action === 'publish'
            ? `确认「${selected}」已在 ${row.serverScopes.map(scope => scopes[scope]).join('、')} 正式公开，并立即发布？`
            : `确认「${selected}」在 ${row.serverScopes.map(scope => scopes[scope]).join('、')} 的正式公开时间为 ${displayTime(publishAt)}（北京时间），届时发布？`,action === 'publish' ? text : '定时发布')) return;
          const payload = JSON.stringify({region,publication:row.publication,revision:row.revision,action,publishAt,
            ...(confirmEarlyPublish ? {confirmEarlyPublish} : {}),...(confirmApprovedUpdates ? {confirmApprovedUpdates} : {}),...(target ? {target} : {})});
          if (payload.length > 4096) {
            message.textContent = '已选条目超过单次提交上限。请减少选择，分批审核。';
            return;
          }
          actions.querySelectorAll('button').forEach(item => { item.disabled = true; });
          submitted.set(identity, '正在提交审核决定，请稍候。');
          message.textContent = submitted.get(identity);
          try {
            await api(`/api/nodes/${encodeURIComponent(node.id)}/publication-review`, {method:'POST',
              headers:{'Content-Type':'application/json','X-OurNotes-Request':'1'},
              body:payload});
            submitted.set(identity, '审核决定已提交 Actions，尚不代表内容已发布。请等待运行完成及状态采样更新。');
            status(submitted.get(identity));
          } catch (error) {
            submitted.set(identity, `${error.message} 请先核对 Actions 和最新审核状态，再重新载入页面。`);
            status(submitted.get(identity), true);
          }
          message.textContent = submitted.get(identity);
          await refresh();
        });
        if (action === 'schedule') { schedule.append(button); actions.append(schedule); }
        else immediate.append(button);
        button.dataset.action = action;
      }
      if (controls) panel.append(back);
      panel.append(header, range, scopeLabel, facts, context, updateNotice, actions, message);
      workspace.append(panel);
    }
  } else section.append(el('p', '暂无待审批次。', 'caption'));
  return section;
}
