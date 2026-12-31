import { accountCapabilitiesUrl, accountServer } from './account-servers.mjs';
import { loginNotice, maintenanceNotice } from './game-service-status.mjs';

export const GACHA_HANDOFF_KEY = 'ournotes:gacha-handoff:v1';
const GACHA_MEMORY_SYMBOL = Symbol.for('ournotes.gacha.session.v1');

export const SYNC_SERVICES = Object.freeze([
  {
    id: 'growth',
    zh: '卡库与养成档案',
    en: 'Cards & personal growth',
    hintZh: '成员卡、留影、乐器、角色评级与 TGW（预览确认后保存，全站共用）',
    hintEn: 'Members, snaps, instruments, character ranks, and TGW (preview before saving).',
  },
  {
    id: 'gacha',
    zh: '抽卡记录查询',
    en: 'Gacha draw history',
    hintZh: '本次官方返回记录（仅存页面会话内存，刷新或离开后清空）',
    hintEn: 'Draws returned by the game server (session memory only; cleared on leave).',
  },
  {
    id: 'arena',
    zh: '激奏舞台本人排名',
    en: 'Personal arena rank',
    hintZh: '仅查询当前选定的激奏舞台赛季与乐队排名',
    hintEn: 'Queries your rank for the currently selected arena season and band.',
  },
]);

const ERROR_MESSAGES = {
  credentials_rejected: '账号或密码校验未通过，请检查后重新登录。',
  account_not_found: '官方服务提示当前区服下不存在此账号角色。',
  verification_required: '需要额外验证，本次同步已停止。',
  rate_limited: '请求过于频繁，请稍后再试。',
};

const FATAL_REASONS = new Set(['credentials_rejected', 'account_not_found']);

export function stageGachaHandoff(snapshot, serverId, storage = globalThis.sessionStorage) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  globalThis[GACHA_MEMORY_SYMBOL] = { snapshot, serverId };
  try {
    storage?.setItem(GACHA_HANDOFF_KEY, JSON.stringify({ snapshot, serverId }));
    return true;
  } catch {
    return false;
  }
}

export function consumeGachaHandoff(expectedServerId = null, storage = globalThis.sessionStorage) {
  let payload = globalThis[GACHA_MEMORY_SYMBOL] ?? null;
  delete globalThis[GACHA_MEMORY_SYMBOL];
  try {
    const raw = storage?.getItem(GACHA_HANDOFF_KEY);
    storage?.removeItem(GACHA_HANDOFF_KEY);
    if (!payload && raw) payload = JSON.parse(raw);
  } catch {
    try { storage?.removeItem(GACHA_HANDOFF_KEY); } catch {}
  }
  if (!payload || typeof payload !== 'object' || !payload.snapshot) return null;
  if (expectedServerId && payload.serverId && payload.serverId !== expectedServerId) return null;
  return payload.snapshot;
}

export function clearGachaHandoff(storage = globalThis.sessionStorage) {
  delete globalThis[GACHA_MEMORY_SYMBOL];
  try {
    storage?.removeItem(GACHA_HANDOFF_KEY);
  } catch {}
}

export function createAccountSyncClient({ fetcher = fetch, timeout = 150000 } = {}) {
  let nonce = null;
  let capabilities = null;
  let activeServerId = null;
  let maintenance = false;
  let checkAbort = null;
  let syncAbort = null;
  let busy = false;

  const getState = () => ({ nonce, capabilities, serverId: activeServerId, maintenance, busy });

  async function checkCapabilities(serverId, en = false) {
    if (busy) return { ok: false, reason: 'busy', message: '正在执行同步，请稍候。' };
    checkAbort?.abort('cancelled');
    nonce = null;
    capabilities = null;
    activeServerId = serverId ?? null;
    maintenance = false;

    if (!accountServer(serverId)) {
      return {
        ok: false,
        reason: 'unsupported_server',
        message: '请先在顶部区服切换器中选择港澳台、EN 或韩服账号区服。',
      };
    }

    const controller = (checkAbort = new AbortController());
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetcher(accountCapabilitiesUrl(serverId), {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (response.status === 503) {
        const body = await response.json().catch(() => null);
        const reason = body?.error === 'login_paused' ? 'paused' : 'unavailable';
        return { ok: false, reason, message: loginNotice(reason,en) };
      }
      if (!response.ok) {
        return { ok: false, reason: 'unavailable', message: '登录服务暂不可用，请稍后重新检查。' };
      }
      const result = await response.json();
      if (
        result?.enabled !== true || result.batchSync !== true ||
        typeof result.nonce !== 'string' ||
        !result.nonce ||
        (result.serverId && result.serverId !== serverId)
      ) {
        return { ok: false, reason: 'unavailable', message: '登录服务返回配置不完整，请稍后重新检查。' };
      }
      if (controller.signal.aborted) {
        return { ok: false, reason: 'aborted', message: '连接检查已取消。' };
      }
      nonce = result.nonce;
      capabilities = result;
      activeServerId = serverId;
      maintenance = result.gameStatus?.status === 'maintenance';
      return {
        ok: true,
        serverId,
        nonce,
        capabilities: result,
        maintenance,
        message: maintenance
          ? maintenanceNotice(result.gameStatus,en?'en':'zh')
          : en ? 'Connected. Manual sync only. Passwords and tokens are not saved.' : '共用登录服务已连接 · 每次点击手动同步，不保存密码或令牌',
      };
    } catch (error) {
      if (controller.signal.reason === 'cancelled') return { ok:false, reason:'aborted', message:'连接检查已取消。' };
      return {
        ok: false,
        reason: error?.name === 'AbortError' ? 'timeout' : 'unavailable',
        message: error?.name === 'AbortError' ? '检查登录服务超时，请重试。' : '暂时无法连接登录服务，请稍后重试或使用本地 JSON 导入。',
      };
    } finally {
      clearTimeout(timer);
      if (checkAbort === controller) checkAbort = null;
    }
  }

  function applyGameStatus(observation, status, en = false) {
    if (status === 'paused' || status === 'unavailable') {
      checkAbort?.abort('cancelled');
      nonce = null;
      return { blocked:true, maintenance, message:loginNotice(status,en) };
    }
    if (maintenance && observation?.status !== 'no_maintenance_signal' && observation?.status !== 'maintenance') {
      return { maintenance, message:maintenanceNotice(capabilities?.gameStatus,en?'en':'zh') };
    }
    maintenance = observation?.status === 'maintenance';
    if (capabilities) {
      capabilities = { ...capabilities, gameStatus: observation };
    }
    return {
      maintenance,
      message: maintenance
        ? maintenanceNotice(observation,en?'en':'zh')
        : en ? 'Connected. Manual sync only. Passwords and tokens are not saved.' : '共用登录服务已连接 · 每次点击手动同步，不保存密码或令牌',
    };
  }

  function abortSync() {
    syncAbort?.abort();
  }

  /**
   * @param {{serverId: string | null, account: string, password: string, services?: string[],
   *   arenaScope?: {seasonId?: string, bandId?: string} | null,
   *   onProgress?: (step: {label: string, index: number, total: number, status: string}) => void}} options
   */
  async function syncSelected({ serverId, account, password, services = [], arenaScope = null, onProgress = () => {} }) {
    let userAccount = typeof account === 'string' ? account.trim() : '';
    let userPassword = typeof password === 'string' ? password : '';
    account = '';
    password = '';

    const selected = [...new Set(services)].filter(id => ['growth', 'gacha', 'arena'].includes(id));
    if (busy) {
      userAccount = '';
      userPassword = '';
      throw Error('正在同步中，请等待当前请求完成。');
    }
    if (!accountServer(serverId) || serverId !== activeServerId) {
      userAccount = '';
      userPassword = '';
      throw Error('当前区服尚未完成登录服务检查，请先检查连接状态。');
    }
    if (!nonce || maintenance) {
      userAccount = '';
      userPassword = '';
      throw Error(maintenance ? '当前区服正在维护，暂不可在线同步。' : '登录连接已失效，请点击“重新检查”。');
    }
    if (!selected.length) {
      userAccount = '';
      userPassword = '';
      throw Error('请至少勾选一项要同步的功能。');
    }
    if (!userAccount || !userPassword) {
      userAccount = '';
      userPassword = '';
      throw Error('请输入 BHK 邮箱账号与密码。');
    }

    busy = true;
    const controller = (syncAbort = new AbortController());
    /** @type {Record<string, unknown>} */
    const results = {};
    /** @type {Record<string, string>} */
    const errors = {};
    let nonceExpired = false;
    let abortedReason = null;

    const specs = {
      growth: { label: '卡库与养成档案', maxBytes: 2_000_000 },
      gacha: { label: '抽卡记录', maxBytes: 2_000_000 },
      arena: { label: '激奏舞台本人排名', maxBytes: 16_384 },
    };
    const requested = selected.filter(id => {
      if (id === 'gacha' && !capabilities?.gachaHistory) errors.gacha = '当前服务端未开放抽卡记录查询。';
      if (id === 'arena' && (!capabilities?.arenaPersonal || !arenaScope?.seasonId || !arenaScope?.bandId)) {
        errors.arena = '未指定激奏舞台赛季或乐队，已跳过个人排名查询。';
      }
      return !errors[id];
    });
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      if (requested.length) {
        const scope = requested.includes('arena') ? { seasonId: arenaScope.seasonId, bandId: arenaScope.bandId } : {};
        onProgress({ label: requested.map(id => specs[id].label).join('、'), index: 0, total: 1, status: 'running' });
        const pending = fetcher('/api/growth-export/sync/', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Content-Type': 'application/json', 'X-Growth-Nonce': nonce },
          body: JSON.stringify({ serverId, account: userAccount, password: userPassword, services: requested, ...scope }),
          signal: controller.signal,
        });
        userAccount = userPassword = '';
        const response = await pending;
        const max = requested.reduce((n, id) => n + specs[id].maxBytes, 2048);
        const declared = Number(response.headers?.get?.('content-length'));
        if (declared > max) throw Error('oversized');
        const text = await response.text();
        if (text.length > max) throw Error('oversized');
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = {}; }
        if (!response.ok) {
          if (response.status === 403) {
            nonce = null;
            nonceExpired = true;
            abortedReason = 'expired';
          } else if (parsed?.error === 'game_maintenance' || parsed?.gameStatus?.status === 'maintenance') {
            applyGameStatus(parsed.gameStatus ?? { status: 'maintenance' });
            abortedReason = 'maintenance';
          } else if (parsed?.error === 'game_client_update_required') {
            abortedReason = 'update';
          } else if (response.status === 429) {
            abortedReason = 'rate_limited';
          } else if (parsed?.error === 'login_control_unavailable' || (response.status === 503 && !parsed?.error)) {
            nonce = null;
            abortedReason = 'unavailable';
          } else if (['login_paused', 'sdk_service_800000', 'sdk_http_429'].includes(parsed?.error)
              || ['verification_required', 'rate_limited'].includes(parsed?.reason)) {
            nonce = null;
            abortedReason = 'paused';
          } else if (FATAL_REASONS.has(parsed?.reason)) {
            abortedReason = parsed.reason;
          } else {
            abortedReason = 'failed';
          }
          const messages = {
            ...ERROR_MESSAGES, expired: '本次连接校验已过期，请点击“重新检查”。',
            paused: '登录服务已暂停，请稍后重新检查或使用本地 JSON 导入。',
            unavailable: '登录服务暂不可用，请稍后重新检查或使用本地 JSON 导入。',
            update: '游戏要求更新客户端，本次同步已停止。',
            maintenance: maintenance ? maintenanceNotice(capabilities.gameStatus) : '',
            failed: '同步失败，请稍后重新检查。',
          };
          for (const id of requested) errors[id] = messages[abortedReason];
        } else {
          for (const id of requested) {
            const value = parsed?.results?.[id];
            if (value && typeof value === 'object' && !Array.isArray(value)
                && JSON.stringify(value).length <= specs[id].maxBytes) {
              results[id] = value;
            } else {
              errors[id] = specs[id].label + '读取未完成。';
            }
          }
        }
      }
    } catch (error) {
      abortedReason = error?.name === 'AbortError' ? 'aborted' : 'failed';
      for (const id of requested) errors[id] = abortedReason === 'aborted' ? '读取超时或已取消。' : '同步请求未完成。';
    } finally {
      clearTimeout(timer);
      userAccount = '';
      userPassword = '';
      busy = false;
      if (syncAbort === controller) syncAbort = null;
    }

    return {
      ok: Object.keys(errors).length === 0,
      results,
      errors,
      abortedReason,
      nonceExpired,
      maintenance,
    };
  }

  return {
    getState,
    checkCapabilities,
    applyGameStatus,
    syncSelected,
    abortSync,
  };
}
