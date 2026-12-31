import {GAME_SERVERS, currentServerContext} from './game-servers.mjs';

let loginStatus = 'checking';
let maintenance = {};
export function loginRestriction(serverId) {
  if (serverId === 'jp') return null;
  if (maintenance[serverId]) return 'maintenance';
  return loginStatus === 'available' ? null : loginStatus;
}

export function loginNotice(status, en = false) {
  if (status === 'paused') return en ? 'Online sign-in is paused.' : '本站登录服务已暂停。';
  if (status === 'checking') return en ? 'Checking sign-in availability…' : '正在检查登录服务…';
  return en ? 'Online sign-in is unavailable.' : '本站登录服务暂不可用。';
}

export function snapshotAge(observedAt, now, en) {
  const minutes = Math.floor((now - Date.parse(observedAt)) / 60000);
  if (!(minutes >= 0)) return '';
  const [n, unit] = minutes >= 1440 ? [Math.floor(minutes/1440), en?'d':'天']
    : minutes >= 60 ? [Math.floor(minutes/60), en?'h':'小时'] : [minutes,en?'min':'分钟'];
  return en ? `${n} ${unit} ago` : `${n} ${unit}前`;
}

export function maintenanceNotice(observation, locale = 'zh', now = Date.now()) {
  if (observation?.status !== 'maintenance') return '';
  const en = locale === 'en';
  const end = Date.parse(observation.maintenance?.expectedEndAt);
  const time = Number.isFinite(end) ? new Intl.DateTimeFormat(en ? 'en-GB' : 'zh-CN', {
    timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false
  }).format(end) : null;
  return en ? `Official game maintenance. Online reads are paused.${time ? end <= now
    ? ' The expected end time has passed; recovery is not confirmed.' : ` Expected end: ${time} (UTC+8).` : ''}`
    : `游戏官方维护中，在线读取暂时停止。${time ? end <= now
      ? '预计结束时间已过，等待官方恢复确认。' : `预计 ${time}（UTC+8）结束。` : ''}`;
}

// Automatic observations live only for the current page, never in the notice store.
export function retainMaintenance(previous, servers = {}) {
  const result = {};
  for (const {id} of GAME_SERVERS.filter(server => server.region === 'global')) {
    const row = servers?.[id];
    if (row?.status === 'maintenance') result[id] = {...row, uncertain:false};
    else if (previous[id] && row?.status !== 'no_maintenance_signal') result[id] = {...previous[id], uncertain:true};
  }
  return result;
}

export function maintenanceStatusRows(observations, {region, serverId, locale = 'zh-CN'}, now = Date.now()) {
  if (region !== 'global') return [];
  const en = locale === 'en';
  return GAME_SERVERS.filter(server => server.region === 'global' && (!serverId || server.id === serverId))
    .flatMap(server => {
      const row = observations[server.id];
      if (row?.status !== 'maintenance') return [];
      const end = Date.parse(row.maintenance?.expectedEndAt);
      const time = Number.isFinite(end) ? new Intl.DateTimeFormat(en ? 'en-GB' : 'zh-CN', {
        timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false
      }).format(end) : null;
      const pending = row.uncertain || Number.isFinite(end) && end <= now;
      return [{serverId:server.id,
        title:en ? `${server.englishLabel} · Game server updating` : `${server.label} · 游戏服务器更新中`,
        timing:(time ? en ? `Expected end: ${time} (UTC+8)` : `预计 ${time}（UTC+8）结束`
          : en ? 'End time to be confirmed' : '结束时间待定')
          + (pending ? en ? ' · Recovery not confirmed' : ' · 恢复待确认' : '')}];
    });
}

export function installGameServiceNotice(root) {
  if (!root) return;
  let rendered = '';
  return watchGameServiceStatus(observations => {
    let context;
    try { context = currentServerContext(); } catch { root.hidden = true; return; }
    const rows = maintenanceStatusRows(observations, {...context, locale:root.dataset.locale});
    if (context.region === 'global' && !rows.length && ['paused','unavailable'].includes(loginStatus)) {
      const en = root.dataset.locale === 'en';
      rows.push({title:loginNotice(loginStatus,en),timing:en
        ? 'Local imports and saved rankings remain available.' : '仍可导入本地文件、查看已采集榜单。'});
    }
    root.hidden = !rows.length;
    const signature = JSON.stringify(rows);
    if (signature === rendered) return;
    rendered = signature;
    const doc = root.ownerDocument;
    root.querySelector('[data-game-service-rows]').replaceChildren(...rows.map(row => {
      const item = doc.createElement('div'); item.className = 'game-service-notice__row';
      const title = doc.createElement('strong'); title.textContent = row.title;
      const timing = doc.createElement('span'); timing.textContent = row.timing;
      item.append(title, timing);
      return item;
    }));
  });
}

function watchGameServiceStatus(onChange, {fetcher = globalThis.fetch} = {}) {
  let disposed = false, suspended = false, inFlight = false, resumePending = false, timer, controller;
  maintenance = {};
  loginStatus = 'checking';
  const events = new AbortController();
  const publish = data => {
    maintenance = retainMaintenance(maintenance, data.servers);
    if (data.loginStatus !== 'checking') loginStatus = data.loginStatus ?? 'available';
    onChange(maintenance);
    window.dispatchEvent(new CustomEvent('game-service-status-change', {detail:{...data,loginStatus}}));
  };
  const refresh = async () => {
    if (disposed || suspended || document.hidden || inFlight) return;
    clearTimeout(timer);
    inFlight = true;
    const request = controller = new AbortController();
    const timeout = setTimeout(() => request.abort(), 9000);
    try {
      const response = await fetcher('/api/growth-export/status/', {
        credentials:'omit', cache:'no-store', signal:request.signal
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (data.schemaVersion !== 1 || !data.servers || Date.parse(data.validUntil) <= Date.now()
          || !Number.isFinite(Date.parse(data.validUntil))) throw Error();
      if (!disposed) publish(data);
    } catch {
      if (!disposed && request.signal.reason !== 'hidden') publish({servers:{},loginStatus:'unavailable'});
    } finally {
      clearTimeout(timeout);
      inFlight = false;
      const delay = resumePending ? 0 : 60000;
      resumePending = false;
      if (!disposed && !suspended && !document.hidden) timer = setTimeout(refresh,delay);
    }
  };
  const stop = () => { disposed=true; clearTimeout(timer); controller?.abort(); events.abort(); };
  const pause = () => { clearTimeout(timer); controller?.abort('hidden'); };
  const resume = () => {
    if (inFlight) resumePending ||= controller.signal.aborted;
    else refresh();
  };
  window.addEventListener('pagehide',event => {
    if (!event.persisted) stop();
    else { suspended=true; pause(); }
  },{signal:events.signal});
  window.addEventListener('pageshow',event => {
    if (event.persisted) { suspended=false; resume(); }
  },{signal:events.signal});
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) pause();
    else resume();
  },{signal:events.signal});
  document.addEventListener('ournotes:shell-dispose',stop,{once:true,signal:events.signal});
  refresh();
  return stop;
}
