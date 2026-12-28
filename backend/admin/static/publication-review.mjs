const drafts = new Map();
const submitted = new Map();
const targets = new Map();
const filters = new Map();
const eventScopes = new Map();
const batches = new Map();
const statuses = {pending:'待审核', scheduled:'等待公开时间', held:'已暂缓', published:'内容已放行', stale:'线上版本已变化'};
const kinds = {bands:'乐队', characters:'角色', memberCards:'成员卡', supportCards:'留影', musicTracks:'歌曲', events:'活动', stories:'剧情'};
const scopes = {'global-hmt':'港澳台', 'global-kr':'韩服', 'global-en':'EN', jp:'日服'};
const displayTime = stamp => new Date(stamp * 1000).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false});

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
  if (batch) batch.enabled = false;
}

function itemPicker(items, identity, viewKey, el, remaining, allowlist) {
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
  const count = el('p', '', 'review-match-count'); count.setAttribute('role', 'status');
  const picker = el('select', null, 'review-results'); picker.size = 6;
  picker.setAttribute('aria-label', '审核对象');
  picker.dataset.reviewList = viewKey;
  const batchControls = el('div', null, 'review-batch-tools');
  const mode = el('button', '多选'); mode.type = 'button';
  const selectAll = el('button', '全选当前结果'); selectAll.type = 'button';
  const clear = el('button', '清空'); clear.type = 'button';
  const batchResults = el('div', null, 'review-batch-results');
  batchResults.dataset.reviewList = viewKey + ':batch';
  batchResults.setAttribute('role', 'group'); batchResults.setAttribute('aria-label', '多选审核对象');
  const selection = el('details', null, 'review-batch-selection');
  selection.dataset.disclosure = viewKey + ':selected';
  const selectionCount = el('summary');
  const selectedList = el('ul'); selection.append(selectionCount, selectedList);
  batchControls.append(mode, selectAll, clear);
  const choices = new Map();
  const options = [];
  for (const [index, item] of entries.entries()) {
    const groupNames = item.groups.map(id => items[id]?.name || id);
    const category = kinds[item.kind] || item.kind;
    const stateKey = reviewState(item);
    const stateLabel = (reviewStates[stateKey] || item.state) + (item.visible && item.state !== 'published' ? '（旧版公开中）' : '');
    const query = normalize([item.id, item.name, ...groupNames].join(' '));
    const members = item.kind === 'events' ? entries.filter(entry => entry.groups.includes(item.id)) : [];
    const states = members.length ? members.map(reviewState) : [stateKey];
    if (item.visible && !states.includes('published')) states.push('published');
    const pendingChildren = members.filter(entry => entry.id !== item.id && entry.state !== 'published').length;
    const suffix = pendingChildren ? ` · 组内待处理 ${pendingChildren} 项` : '';
    const value = 'item-' + index;
    const group = members.length > 1 ? 'group-' + index : '';
    if (item.state !== 'published') choices.set(value, {label:`${category} · ${item.name}`, items:[item]});
    if (group && members.some(entry => entry.state !== 'published'))
      choices.set(group, {label:`活动整组 · ${item.name}`, items:members.filter(entry => entry.state !== 'published')});
    options.push({value, group, kind:item.kind, states, query,
      label:`${category} · ${item.name} · ${stateLabel} · ${openingStatus(item)}${suffix}`});
  }
  if (remaining === 'pending' && (allowlist || entries.every(item => item.state === 'published'))) {
    const label = '整版其他变更（通用资料及其引用的媒体）';
    options.push({value:'remaining', kind:'', states:['update'], query:normalize(label), label});
  }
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
    for (const checkbox of batchResults.querySelectorAll('input')) checkbox.checked = batch.selected.has(checkbox.value);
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
    row.append(checkbox, el('span', label)); return row;
  }
  function render() {
    for (const [kind, button] of categoryButtons) button.setAttribute('aria-pressed', String(kind === filter.kind));
    const terms = normalize(filter.query).split(/\s+/).filter(Boolean);
    matches = options.filter(opt => (!filter.kind || opt.kind === filter.kind)
      && (!filter.state || (filter.state === 'work' ? opt.states.some(key => key !== 'published') : opt.states.includes(filter.state))) && terms.every(word => opt.query.includes(word)));
    const selected = targets.get(identity);
    picker.replaceChildren(...matches.map(opt => new Option(opt.label, opt.value)));
    if (selected && matches.some(opt => opt.value === selected)) picker.value = selected;
    else { picker.selectedIndex = -1; targets.delete(identity); }
    picker.hidden = batch.enabled || matches.length === 0;
    mode.setAttribute('aria-pressed', String(batch.enabled));
    selectAll.hidden = clear.hidden = !batch.enabled;
    const batchOptions = matches.filter(opt => choices.has(opt.value) || choices.has(opt.group));
    batchResults.hidden = !batch.enabled || !batchOptions.length;
    batchResults.replaceChildren(...(batch.enabled ? batchOptions.map(opt => {
      const entry = el('div', null, 'review-batch-row');
      if (choices.has(opt.value)) entry.append(batchOption(opt.value, opt.label));
      else entry.append(el('span', opt.label));
      if (choices.has(opt.group)) {
        const group = choices.get(opt.group);
        entry.append(batchOption(opt.group, `整组 · ${group.items.length} 项`, `${group.label} · ${group.items.length} 项`));
      }
      return entry;
    }) : []));
    count.textContent = matches.length ? `匹配 ${matches.length} 个审核对象` : (filter.state === 'work' ? '当前筛选下没有待处理内容。切换到“已公开”可查找和撤回历史条目。' : '没有匹配的审核对象，可更换分类、状态或关键词。');
    if (batch.enabled && !batchOptions.length && matches.length) count.textContent = '当前结果没有可批量处理的条目。';
    syncSelection();
  }
  picker.addEventListener('change', () => {
    if (picker.value) targets.set(identity, picker.value);
    else targets.delete(identity);
  });
  search.addEventListener('input', () => { filter.query = search.value; render(); });
  state.addEventListener('change', () => { filter.state = state.value; render(); });
  mode.addEventListener('click', () => { batch.enabled = !batch.enabled; render(); });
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
  tools.append(count, batchControls);
  wrapper.append(categories, fields, tools, picker, batchResults, selection); render();
  return {wrapper, picker, batch, selectedItems};
}

function configuredTime(opening) {
  const zone = opening.timeZone === 'Asia/Tokyo' ? '日本时间 UTC+9' : opening.timeZone || '原表未标时区';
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
    if (row.publishAt !== null) card.append(el('p', `已确认公开时间：${displayTime(row.publishAt)}（北京时间）`));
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
      const identity = `${node.id}:${region}:${row.publication}:${row.revision}`;
      const controls = items ? itemPicker(items, identity, `${node.id}:${profile.id}:${region}`, el, row.remaining, row.summary.allowlist) : null;
      const picker = controls?.picker;
      const workspace = el('div', null, controls ? 'review-workspace' : '');
      card.append(workspace);
      if (controls) workspace.append(controls.wrapper);
      const panel = el('section', null, 'review-publish-panel');
      const heading = el('h4'), badge = el('span', '', 'review-selected-state');
      const header = el('div', null, 'review-selected-heading'); header.append(heading, badge);
      const facts = el('dl', null, 'review-opening');
      const label = el('label', '网站定时发布时间（北京时间）');
      const input = document.createElement('input'); input.type = 'datetime-local'; input.step = '1';
      const scopeLabel = el('label', '操作范围', 'review-event-scope');
      const scope = el('select'); scope.setAttribute('aria-label', '操作范围');
      scope.add(new Option('仅活动本身', 'item')); scope.add(new Option('整组', 'group'));
      scopeLabel.append(scope);
      const actionTarget = () => {
        if (controls?.batch.enabled) return controls.batch.selected.size ? 'batch:' + [...controls.batch.selected].sort().join(',') : '';
        const value = picker?.value || '';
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
      if (!canWrite) message.textContent = '当前为只读模式，审核操作未开放。';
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
        updateNotice.textContent = held.length ? '请先解除这些公开更新的暂缓，或将其一并选中：' + held.map(item => item.name).join('、')
          : updates.length ? '本次轻编译还会同步以下公开更新：' + updates.map(item => item.name).join('、') : '';
        updateNotice.hidden = !updateNotice.textContent || !actionTarget();
        const future = releasing.map(item => openingTime(item.opening)).filter(at => at > Date.now());
        if (actionTarget() && future.length && !drafts.has(draftKey())) {
          input.value = new Date(Math.max(...future) + 8 * 3600000).toISOString().slice(0,19);
          schedule.open = true;
        }
        if (actionTarget() && releasing.some(item => openingStatus(item) === '未来未开放')) schedule.open = true;
      }
      function selectedDetails() {
        if (controls?.batch.enabled) {
          const picked = controls.selectedItems();
          scopeLabel.hidden = facts.hidden = true;
          heading.textContent = picked.length ? `批量审核 ${picked.length} 项` : '请勾选要审核的条目';
          badge.hidden = true;
          input.value = drafts.get(draftKey()) ?? '';
          refreshGuidance();
          return;
        }
        const [type, ordinal] = (picker?.value || '').split('-');
        const item = items?.[ordered[Number(ordinal)]];
        const members = item?.kind === 'events' ? Object.values(items).filter(entry => entry.groups.includes(item.id)) : [];
        scopeLabel.hidden = members.length < 2;
        scope.options[1].textContent = `整组（含 ${members.length} 项）`;
        scope.value = eventScopes.get(identity + ':' + picker?.value) || 'item';
        const group = !scopeLabel.hidden && scope.value === 'group';
        heading.textContent = item ? item.name : type === 'remaining' ? '整版其他变更' : picker ? '请选择审核对象' : '整批发布';
        badge.textContent = item ? (group ? '活动整组' : kinds[item.kind] + ' · ' + reviewStates[reviewState(item)]) : '';
        badge.hidden = !item;
        if (item) renderOpening(facts, item, group, items, el);
        else facts.replaceChildren();
        facts.hidden = !facts.childElementCount;
        const at = picker ? (!group && item?.at) : row.publishAt;
        input.value = drafts.get(draftKey()) ?? (at ? new Date(at * 1000 + 8 * 3600000).toISOString().slice(0,16) : '');
        refreshGuidance();
      }
      scope.addEventListener('change', () => {
        eventScopes.set(identity + ':' + picker.value, scope.value);
        picker.dispatchEvent(new Event('change'));
      });
      selectedDetails();
      picker?.addEventListener('change', selectedDetails);
      function applicable(action) {
        if (!picker || ['process','cancel'].includes(action)) return true;
        if (syncsUpdates(action) && releaseDetails(action).held.length) return false;
        if (controls.batch.enabled) return ['publish', 'schedule', 'hold'].includes(action) && controls.batch.selected.size > 0;
        if (picker.value === 'remaining') return action === 'publish';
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
        };
        update();
        picker?.addEventListener('change', update);
        controls?.wrapper.addEventListener('input', update);
        button.addEventListener('click', async () => {
          const target = ['process','cancel'].includes(action) ? null : actionTarget();
          if (target === 'remaining' && action !== 'publish') { message.textContent = '其余变更仅支持确认后发布。'; return; }
          if (!['process','cancel'].includes(action) && picker && !target) { message.textContent = '请先选择审核对象。'; return; }
          const picked = controls?.batch.enabled ? controls.selectedItems() : [];
          const selected = picked.length ? `${picked.slice(0,3).map(item => item.name).join('、')}${picked.length > 3 ? `等 ${picked.length} 项` : ''}`
            : !scopeLabel.hidden ? heading.textContent + ' · ' + scope.selectedOptions[0].textContent
            : target ? picker.selectedOptions[0].textContent : '本批次全部内容';
          if (action === 'withdraw' && !await confirm(`撤回「${selected}」？已公开内容将重新生成，旧版本链接的访问许可也会更新。`)) return;
          if (coverAction(action) && !await confirm(`确认对「${selected}」执行“${text}”？`)) return;
          if (action === 'hold' && picked.length && !await confirm(`暂缓「${selected}」的本次更新？`)) return;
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
                details.updates.map(item => item.name + '（' + item.id + '）').join('\n'));
              if (!confirmApprovedUpdates) return;
            }
            if (action === 'publish' && details.releasing.some(item => openingStatus(item) === '未来未开放')) {
              confirmEarlyPublish = await confirm('所选内容含未来未开放条目。建议取消并使用已填入开放时间的“定时发布”。仍要提前发布？\n关联内容：\n' + details.closure.join('\n'));
              if (!confirmEarlyPublish) return;
            }
          }
          if (['publish', 'schedule'].includes(action) && !await confirm(action === 'publish'
            ? `确认「${selected}」已在 ${row.serverScopes.map(scope => scopes[scope]).join('、')} 正式公开，并立即发布？`
            : `确认「${selected}」在 ${row.serverScopes.map(scope => scopes[scope]).join('、')} 的正式公开时间为 ${displayTime(publishAt)}（北京时间），届时发布？`)) return;
          actions.querySelectorAll('button').forEach(item => { item.disabled = true; });
          submitted.set(identity, '正在提交审核决定，请稍候。');
          message.textContent = submitted.get(identity);
          try {
            await api(`/api/nodes/${encodeURIComponent(node.id)}/publication-review`, {method:'POST',
              headers:{'Content-Type':'application/json','X-OurNotes-Request':'1'},
              body:JSON.stringify({region, publication:row.publication, revision:row.revision, action, publishAt, ...(confirmEarlyPublish ? {confirmEarlyPublish} : {}),
                ...(confirmApprovedUpdates ? {confirmApprovedUpdates} : {}), ...(target ? {target} : {})})});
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
      panel.append(header, scopeLabel, facts, updateNotice, actions, message);
      workspace.append(panel);
    }
  } else section.append(el('p', '暂无待审批次。', 'caption'));
  return section;
}
