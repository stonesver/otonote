// Keep form values, validation, labels and dynamically replaced options on the original select.
let listId = 0;
export function installSiteSelects(root, {signal} = {}) {
  if (!HTMLElement.prototype.showPopover) return;
  let current, dismissTarget;
  // Light dismissal closes an auto popover before the trigger's click arrives.
  root.addEventListener('pointerdown', event => {
    dismissTarget = event.target === current ? current : null;
  }, {signal});
  function open(field, keyboard) {
    if (current === field) return;
    const menu = document.createElement('div');
    menu.className = 'ui-select-menu';
    menu.popover = 'auto';
    menu.toggleAttribute('data-keyboard', keyboard);
    const list = document.createElement('div');
    list.id = 'ui-options-' + ++listId;
    list.setAttribute('role', 'listbox');
    const label = field.labels?.[0]?.firstChild?.textContent?.trim();
    list.setAttribute('aria-label', field.getAttribute('aria-label') || label || field.selectedOptions[0]?.label || 'Options');
    list.tabIndex = -1;
    const options = [...field.options].filter(option => !option.closest('[hidden]'));
    const rows = options.map(option => {
      const row = document.createElement('div');
      row.id = list.id + '-' + option.index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(option.selected));
      if (option.matches(':disabled')) row.setAttribute('aria-disabled', 'true');
      const group = option.closest('optgroup');
      row.textContent = group ? group.label + ' · ' + option.label : option.label;
      row.addEventListener('click', () => choose(option));
      list.append(row);
      return {option, row};
    });
    const en = document.documentElement.lang.startsWith('en');
    const empty = document.createElement('div');
    empty.className = 'ui-select-empty';
    empty.textContent = en ? 'No matches' : '没有匹配的选项';
    empty.hidden = rows.length > 0;
    let focus = list;
    if (rows.length > 10) {
      const search = document.createElement('input');
      search.type = 'search';
      search.placeholder = en ? 'Search options' : '搜索选项';
      search.setAttribute('aria-label', search.placeholder);
      search.setAttribute('role', 'combobox');
      search.setAttribute('aria-controls', list.id);
      search.setAttribute('aria-expanded', 'true');
      search.addEventListener('input', event => {
        event.stopPropagation();
        menu.dataset.keyboard = '';
        const term = search.value.trim().toLowerCase();
        for (const {row} of rows) row.hidden = !row.textContent.toLowerCase().includes(term);
        empty.hidden = rows.some(({row}) => !row.hidden);
        highlight(available()[0]);
      });
      menu.append(search);
      focus = search;
    }
    menu.append(list, empty);
    const dialog = field.closest('dialog[open]');
    (dialog || document.body).append(menu);
    const events = new AbortController();
    const listen = (target, type, fn, capture = false) =>
      target.addEventListener(type, fn, {signal:events.signal, capture});
    const close = () => menu.hidePopover();
    function choose(option, fromKeyboard = false) {
      if (option.matches(':disabled')) return;
      close();
      if (fromKeyboard) field.focus({preventScroll:true});
      else field.blur();
      if (option.selected) return;
      option.selected = true;
      field.dispatchEvent(new Event('input', {bubbles:true}));
      field.dispatchEvent(new Event('change', {bubbles:true}));
    }
    let active;
    const available = () => rows.filter(({row, option}) => !row.hidden && !option.matches(':disabled'));
    function highlight(item) {
      active?.row.removeAttribute('data-active');
      active = item;
      if (!item) return focus.removeAttribute('aria-activedescendant');
      item.row.dataset.active = '';
      focus.setAttribute('aria-activedescendant', item.row.id);
      item.row.scrollIntoView({block:'nearest'});
    }
    listen(menu, 'click', event => event.stopPropagation());
    listen(menu, 'change', event => event.stopPropagation());
    listen(menu, 'pointermove', () => menu.removeAttribute('data-keyboard'));
    listen(menu, 'keydown', event => {
      if (event.isComposing) return;
      const {key} = event;
      if (key === 'Tab') { close(); field.focus({preventScroll:true}); return; }
      const items = available();
      const index = items.indexOf(active);
      if (key === 'Escape') { close(); field.focus({preventScroll:true}); }
      else if (key === 'Enter' || (key === ' ' && focus === list)) {
        if (active) choose(active.option, true);
      } else if (key === 'ArrowDown') highlight(items[Math.min(index + 1, items.length - 1)]);
      else if (key === 'ArrowUp') highlight(items[Math.max(0, index - 1)]);
      else if (key === 'Home' && focus === list) highlight(items[0]);
      else if (key === 'End' && focus === list) highlight(items.at(-1));
      else return;
      menu.dataset.keyboard = '';
      event.preventDefault();
      event.stopPropagation();
    });
    function position() {
      const rect = field.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport.offsetTop + 8;
      const bottom = top + viewport.height - 16;
      const room = bottom - rect.bottom - 5;
      const above = room < Math.min(260, rows.length * 40 + 12) && rect.top - top > room;
      const width = Math.min(viewport.width - 16, Math.max(rect.width, naturalWidth));
      menu.style.width = width + 'px';
      const left = viewport.offsetLeft + 8;
      menu.style.left = Math.max(left, Math.min(rect.left, left + viewport.width - width - 16)) + 'px';
      const anchor = above ? Math.min(bottom, rect.top - 5) : Math.max(top, rect.bottom + 5);
      menu.style.maxHeight = Math.min(360, above ? anchor - top : bottom - anchor) + 'px';
      menu.style.top = anchor + 'px';
      menu.style.transform = above ? 'translateY(-100%)' : '';
    }
    current = field;
    field.focus({preventScroll:true});
    menu.showPopover();
    const naturalWidth = Math.min(360, Math.max(184, menu.offsetWidth + 12));
    position();
    focus.focus({preventScroll:true});
    const items = available();
    highlight(items.find(({option}) => option.selected) || items[0]);
    listen(menu, 'beforetoggle', event => {
      if (event.newState === 'closed') {
        events.abort();
        queueMicrotask(() => menu.remove());
        if (current === field) current = null;
      }
    });
    listen(window.visualViewport, 'resize', position);
    listen(window.visualViewport, 'scroll', position);
    listen(window, 'scroll', event => { if (!menu.contains(event.target)) close(); }, true);
    if (dialog) listen(dialog, 'close', close);
    if (signal) listen(signal, 'abort', close);
  }
  function trigger(event) {
    const field = event.target;
    if (!(field instanceof HTMLSelectElement) || field.multiple || field.size > 1 ||
        field.matches(':disabled, [data-native-select]') || event.defaultPrevented) return;
    if (event.type === 'keydown') {
      if (!['Enter', ' ', 'ArrowUp', 'ArrowDown', 'F4'].includes(event.key)) return;
    } else if (event.button !== 0) return;
    event.preventDefault();
    // Suppress the native picker on press. Open only on completed activation.
    if (event.type === 'mousedown') return;
    if (event.type === 'click' && dismissTarget === field) {
      dismissTarget = null;
      field.blur();
      return;
    }
    open(field, event.type === 'keydown');
  }
  for (const type of ['mousedown', 'click', 'keydown']) root.addEventListener(type, trigger, {signal});
}
