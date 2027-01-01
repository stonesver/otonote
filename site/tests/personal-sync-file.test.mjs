import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePersonalFile} from '../src/lib/personal-sync-file.mjs';
import {createHistoryModel} from '../src/lib/gacha-history.mjs';
import {createPersonalGrowthStore} from '../src/lib/personal-growth-store.mjs';
import {createSharedTeamRules} from './fixtures/shared-team-rules.mjs';

const serverId = 'global-en';
const source = {serverId, edition:'global', region:'global', clientVersion:'1.1.0'};
const queriedAt = '2026-10-18T05:24:31Z';
const growth = {
  format:'ournotes-growth-snapshot', schemaVersion:1, source,
  coverage:{memberCards:'observed', supportCards:'observed'},
  growth:{memberCards:[{masterId:1, exp:70, cardRank:1, awakeCount:1, liveSkillLevel:2, gekisouSkillLevel:3}],
    supportCards:[{masterId:1, exp:0, cardRank:1, duplicateCount:0}]},
};
const gacha = {
  format:'otonote-gacha-history', schemaVersion:1, source, queriedAt,
  coverage:{scope:'server_returned', historyKind:'execution'},
  batches:[{poolId:1, productId:null, executedAt:null, prizes:[{prizeId:1, converted:false}]}],
};
const arena = {
  format:'otonote-arena-personal', schemaVersion:1, source, queriedAt,
  seasonId:'6', bandId:'1', status:'ranked', rank:12345, point:100,
};
const file = results => ({format:'otonote-personal-sync', schemaVersion:1, serverId, results});

test('preview all sections but only save the selected server growth after confirmation', () => {
  const data = new Map();
  const storage = {length:0, getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v)};
  const store = createPersonalGrowthStore({storage, rules:createSharedTeamRules(),context:{region:'global',serverId}});
  const parsed = parsePersonalFile(file({growth,gacha,arena}),serverId);
  const preview = store.fromImport(parsed.growth);
  assert.deepEqual(preview.inventory.memberCardIds,['member-card-1']);
  assert.equal(createHistoryModel(parsed.gacha,{},serverId).records.length,1);
  assert.equal(parsed.arena.rank,12345);
  assert.equal(data.size,0);
  store.save(preview);
  assert.equal(data.size,1);
  assert.doesNotMatch(data.get(store.key),/prizeId|queriedAt|seasonId|12345/);
  assert.deepEqual(store.fromImport(parsePersonalFile(growth,serverId).growth),preview);
  assert.deepEqual(store.fromImport(parsePersonalFile(store.read(),serverId).growth),preview);
});

test('standalone draw and arena exports never create a growth preview', () => {
  for (const results of [{gacha},{arena},{gacha,arena}]) {
    assert.deepEqual(parsePersonalFile(file(results),serverId),results);
  }
});

test('reject unknown versions, missing data, cross-server and malformed sections before preview', () => {
  for (const invalid of [null, file({}), file({unknown:gacha}), {...file({gacha}),schemaVersion:2},
    file({growth:null}), file({growth:gacha}), file({growth,gacha:{...gacha,batches:[{}]}}),
    file({arena:{...arena,seasonId:'0'}}), file({arena:{...arena,bandId:1}}),
    file({arena:{...arena,rank:null}})]) {
    assert.throws(()=>parsePersonalFile(invalid,serverId));
  }
  for (const other of ['global-kr','global-hmt','jp',null]) {
    assert.throws(()=>parsePersonalFile(file({growth}),other),/区服/);
    for (const [key,section] of Object.entries({growth,gacha,arena})) {
      const mixed = file({growth,gacha,arena,[key]:{...section,source:{serverId:other}}});
      assert.throws(()=>parsePersonalFile(mixed,serverId),/区服/);
    }
  }
});
