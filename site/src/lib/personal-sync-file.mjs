import { accountServer, snapshotServer } from './account-servers.mjs';
import { validateArenaPersonal } from './arena-personal.mjs';
import { createHistoryModel } from './gacha-history.mjs';

const validId = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));

/** Validate all sections before handing any of them to the hub. The growth store
 * still owns catalog validation, legacy backups and the explicit save step. */
export function parsePersonalFile(value, serverId, en = false) {
  const invalid = en ? 'Unsupported personal data file.' : '个人数据文件格式不受支持。';
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(invalid);
  if (value?.format !== 'otonote-personal-sync') return { growth: value };
  const wrongServer = en ? 'Select the server used for this export.' : '请切换到导出文件对应的区服。';
  if (!accountServer(serverId) || value.serverId !== serverId) throw Error(wrongServer);
  const results = value.results;
  if (value.schemaVersion !== 1 || !results || typeof results !== 'object' || !Object.keys(results).length) throw Error(invalid);
  for (const [key, section] of Object.entries(results)) {
    if (!['growth', 'gacha', 'arena'].includes(key) || !section?.source) throw Error(invalid);
    if (snapshotServer(section.source) !== serverId) throw Error(wrongServer);
  }
  const { growth, gacha, arena } = results;
  if (growth && growth.format !== 'ournotes-growth-snapshot') throw Error(invalid);
  if (gacha) createHistoryModel(gacha, {}, serverId);
  if (arena) {
    const { seasonId, bandId } = arena;
    if (!validId(seasonId) || !validId(bandId)) throw Error(invalid);
    try { validateArenaPersonal(arena, { serverId, seasonId, bandId }); }
    catch { throw Error(en ? 'Invalid arena rank record.' : '激奏排名记录无效。'); }
  }
  return results;
}
