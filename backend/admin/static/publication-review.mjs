const drafts = new Map();
const submitted = new Map();
const targets = new Map();
const searches = new Map();
const statuses = {pending:'待审核', scheduled:'等待公开时间', held:'已暂缓', published:'内容已放行', stale:'线上版本已变化'};
const kinds = {bands:'乐队', characters:'角色', memberCards:'成员卡', supportCards:'留影', musicTracks:'歌曲', events:'活动', stories:'剧情'};
const scopes = {'global-hmt':'港澳台', 'global-kr':'韩服', 'global-en':'EN', jp:'日服'};
const displayTime = stamp => new Date(stamp * 1000).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false});

function itemPicker(items, identity, el, remaining) {
  const wrapper = el('div');
  const search = el('input'); search.type = 'search'; search.placeholder = '按名称或编号查找';
  search.setAttribute('aria-label', '查找审核对象');
  search.value = searches.get(identity) || '';
  const picker = el('select');
  picker.setAttribute('aria-label', '审核对象');
  const empty = el('option', '选择活动或单项内容'); empty.value = ''; picker.append(empty);
  const states = {pending:'待审核', held:'暂缓', scheduled:'定时', published:'已放行', withdrawing:'撤回处理中'};
  const indices = new Map(Object.keys(items).sort().map((key, i) => [key, i]));
  const rows = Object.values(items);
  function option(group, id, title, key = '') {
    const entry = el('option', title); entry.value = id; entry.dataset.search = key; group.append(entry);
  }
  function item(group, row) {
    option(group, 'item-' + indices.get(row.id), `${kinds[row.kind]} · ${row.name} · ${states[row.state]}${row.visible && row.state !== 'published' ? '（旧版已公开）' : ''}`, row.id);
  }
  const groups = new Map();
  for (const event of rows.filter(row => row.kind === 'events')) {
    const group = el('optgroup'); group.label = event.name; picker.append(group);
    option(group, 'group-' + indices.get(event.id), '整组 · ' + event.name);
    groups.set(event.id, group);
  }
  const independent = el('optgroup'); independent.label = '独立内容'; picker.append(independent);
  for (const row of rows) {
    if (!row.groups.length) item(independent, row);
    for (const event of row.groups) item(groups.get(event) || independent, row);
  }
  if (remaining !== 'published' && rows.every(row => row.state === 'published')) option(picker, 'remaining', '整版其他变更（通用资料及其引用的媒体）');
  picker.value = targets.get(identity) || '';
  picker.addEventListener('change', () => targets.set(identity, picker.value));
  const options = Array.from(picker.options);
  function filter() {
    const query = search.value.trim().toLocaleLowerCase();
    searches.set(identity, search.value);
    for (const opt of options) {
      opt.hidden = !!opt.value && ![opt.textContent, opt.dataset.search, opt.parentElement.label].join(' ').toLocaleLowerCase().includes(query);
    }
    if (picker.selectedOptions[0]?.hidden) { picker.value = ''; targets.delete(identity); }
  }
  search.addEventListener('input', filter); filter();
  wrapper.append(search, picker);
  return {wrapper, picker};
}

export function renderPublicationReview({node, profile, enabled, el, api, status, refresh, confirm}) {
  const section = el('section', null, 'content-review');
  section.append(el('h4', '公开前审核'));
  const reviews = profile.health?.status === 'unavailable' ? null : profile.health?.publicationReviews;
  if (!reviews || reviews.status !== 'ready') {
    section.append(el('p', reviews?.status === 'disabled' ? '尚未启用发布审核。' : '审核状态暂不可用，请刷新或检查健康采样。', 'caption'));
    return section;
  }
  section.append(el('p', '选择活动整组或单项内容。正式公开时间须覆盖下列区服；解包配置日期不会自动批准。时间按北京时间填写，到期后由后台检查发布。', 'caption'));
  for (const region of ['global', 'jp']) {
    const row = reviews.regions?.[region];
    const card = el('section', null, 'delivery-region');
    card.append(el('h4', region === 'global' ? 'Global 国际服' : 'JP 日服'));
    if (!row) { card.append(el('p', '暂无待审批次。')); section.append(card); continue; }
    card.append(el('strong', statuses[row.status] || '状态未知'), el('p', row.contentReleaseId));
    card.append(el('p', `适用区服：${row.serverScopes.map(scope => scopes[scope] || scope).join('、')}`, 'caption'));
    if (row.publishAt !== null) card.append(el('p', `已确认公开时间：${displayTime(row.publishAt)}（北京时间）`));
    const summary = el('details'); summary.dataset.disclosure = `${node.id}:review:${region}`;
    summary.append(el('summary', `本批次内容 · ${row.summary.changedProjectionCount} 份资料变化`));
    for (const item of row.summary.entities) {
      summary.append(el('p', `${kinds[item.kind] || item.kind}：新增 ${item.added} 项${item.names.length ? ' · ' + item.names.join('、') : ''}${item.added > item.names.length ? ' 等' : ''}`));
    }
    summary.append(el('p', '新增名称仅为概览；既有条目的文本、媒体和其他资料变化见本批次变更文件。', 'caption'));
    const files = el('ul');
    for (const name of row.summary.changedProjections) files.append(el('li', name));
    summary.append(files, el('small', `批次 ${row.publication} · ${row.releaseId}`)); card.append(summary);
    if (row.status === 'stale') card.append(el('p', '请基于当前线上版本重新准备候选后审核。', 'caption'));
    const items = row.summary.items;
    if (items) card.append(el('p', '放行与撤回会更新公开内容。页面交付进度见分服状态。', 'caption'));
    if (['pending', 'scheduled', 'held'].includes(row.status) || (items && row.status === 'published')) {
      const identity = `${node.id}:${region}:${row.publication}:${row.revision}`;
      const controls = items ? itemPicker(items, identity, el, row.remaining) : null;
      const picker = controls?.picker;
      if (controls) card.append(controls.wrapper);
      const label = el('label', '正式公开时间（北京时间）');
      const input = document.createElement('input'); input.type = 'datetime-local';
      input.value = drafts.get(identity) ?? (row.publishAt == null ? '' : new Date(row.publishAt * 1000 + 8 * 3600000).toISOString().slice(0, 16));
      input.addEventListener('input', () => drafts.set(identity, input.value)); label.append(input);
      const actions = el('div', null, 'toolbar'), message = el('p', '', 'caption'); message.setAttribute('role', 'status');
      const canWrite = enabled && node.canPublish;
      if (!canWrite) message.textContent = '当前账号或工作台尚未开放发布审核操作。';
      else if (submitted.has(identity)) message.textContent = submitted.get(identity);
      const ordered = items ? Object.keys(items).sort() : [];
      function applicable(action) {
        if (!picker || ['process','cancel'].includes(action)) return true;
        if (picker.value === 'remaining') return action === 'publish';
        const match = /^(item|group)-(\d+)$/.exec(picker.value);
        if (!match) return false;
        const id = ordered[Number(match[2])];
        const selection = match[1] === 'group' ? Object.values(items).filter(item => item.groups.includes(id)) : [items[id]];
        if (action === 'withdraw') return selection.some(item => item.visible);
        return selection.some(item => item.state !== 'published');
      }
      const choices = [['publish','立即发布'], ['schedule','按此时间发布'], ['hold','暂缓'], ...(items ? [['withdraw','撤回已公开内容']] : [])];
      for (const [action, text] of row.summary.processing ? [['process','重试已保存的审核决定'], ['cancel','取消未生效的决定']] : choices) {
        const button = el('button', text); button.type = 'button';
        const update = () => { button.disabled = !canWrite || submitted.has(identity) || !applicable(action); };
        update();
        picker?.addEventListener('change', update);
        controls?.wrapper.addEventListener('input', update);
        button.addEventListener('click', async () => {
          const target = ['process','cancel'].includes(action) ? null : picker?.value;
          if (target === 'remaining' && action !== 'publish') { message.textContent = '其余变更仅支持确认后发布。'; return; }
          if (!['process','cancel'].includes(action) && picker && !target) { message.textContent = '请先选择审核对象。'; return; }
          const selected = target ? picker.selectedOptions[0].textContent : '本批次全部内容';
          if (action === 'withdraw' && !await confirm(`撤回「${selected}」？已公开内容将重新生成，旧版本链接的访问许可也会更新。`)) return;
          const publishAt = action === 'schedule' ? Date.parse(input.value + '+08:00') / 1000 : null;
          if (action === 'schedule' && (!Number.isFinite(publishAt) || publishAt <= Date.now() / 1000)) {
            message.textContent = '请填写未来的、已确认的正式公开时间。'; return;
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
              body:JSON.stringify({region, publication:row.publication, revision:row.revision, action, publishAt, ...(target ? {target} : {})})});
            submitted.set(identity, '审核决定已提交 Actions，尚不代表内容已发布。请等待运行完成及状态采样更新。');
            status(submitted.get(identity));
          } catch (error) {
            submitted.set(identity, `${error.message} 请先核对 Actions 和最新审核状态，再重新载入页面。`);
            status(submitted.get(identity), true);
          }
          message.textContent = submitted.get(identity);
          await refresh();
        });
        actions.append(button);
      }
      card.append(label, actions, message);
    }
    section.append(card);
  }
  return section;
}
