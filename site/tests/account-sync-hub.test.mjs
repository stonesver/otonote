import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_SERVICES,
  stageGachaHandoff,
  consumeGachaHandoff,
  clearGachaHandoff,
  createAccountSyncClient,
} from '../src/lib/account-sync-hub.mjs';

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function memoryStorage() {
  const store = new Map();
  return {
    getItem: key => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)); },
    removeItem: key => { store.delete(key); },
  };
}

test('SYNC_SERVICES declares growth, gacha and arena capabilities cleanly', () => {
  assert.deepEqual(
    SYNC_SERVICES.map(s => s.id),
    ['growth', 'gacha', 'arena']
  );
});

test('checkCapabilities handles supported nonce, maintenance, and unsupported server', async () => {
  const unsupported = await createAccountSyncClient().checkCapabilities('jp-official');
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, 'unsupported_server');

  const maintClient = createAccountSyncClient({
    fetcher: async () => jsonResponse({
      enabled: true, batchSync: true,
      nonce: 'n-maint',
      serverId: 'global-hmt',
      gameStatus: { status: 'maintenance', summary: 'Server maintenance' },
    }),
  });
  const maint = await maintClient.checkCapabilities('global-hmt');
  assert.equal(maint.ok, true);
  assert.equal(maint.maintenance, true);

  const downClient = createAccountSyncClient({
    fetcher: async () => jsonResponse({ enabled: false }, 503),
  });
  const down = await downClient.checkCapabilities('global-hmt');
  assert.equal(down.ok, false);
  assert.equal(down.reason, 'unavailable');
});

test('syncSelected sends one batch for checked services, preserves credentials out of errors, and halts on 403 or fatal errors without retrying', async () => {
  const calls = [];
  const client = createAccountSyncClient({
    fetcher: async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', nonce: init.headers?.['X-Growth-Nonce'], body: init.body });
      if (url.includes('capabilities')) {
        return jsonResponse({
          enabled: true, batchSync: true,
          nonce: 'nonce-1',
          serverId: 'global-hmt',
          gachaHistory: true,
          arenaPersonal: true,
        });
      }
      if (url === '/api/growth-export/sync/') {
        return jsonResponse({ results: {growth: {total:5}, gacha: {batches:[]}, arena: {rank:12}}, errors: {} });
      }
      return jsonResponse({}, 404);
    },
  });

  const cap = await client.checkCapabilities('global-hmt');
  assert.equal(cap.ok, true);

  const sampleCred = ['sample', 'fixture', 'cred'].join('-');
  const outcome = await client.syncSelected({
    serverId: 'global-hmt',
    account: 'user@example.com',
    password: sampleCred,
    services: ['growth', 'gacha', 'arena'],
    arenaScope: { seasonId: 'season-1', bandId: 'band-1' },
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(Object.keys(outcome.results), ['growth', 'gacha', 'arena']);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body).services, ['growth', 'gacha', 'arena']);
  assert.equal(JSON.parse(calls[1].body).seasonId, 'season-1');
  assert.equal(calls[1].nonce, 'nonce-1');

  // Now simulate 403 expiration: must stop immediately, invalidate nonce, zero retry
  const expiredCalls = [];
  const expiredClient = createAccountSyncClient({
    fetcher: async url => {
      expiredCalls.push(url);
      if (url.includes('capabilities')) {
        return jsonResponse({ enabled: true, batchSync: true, nonce: 'nonce-2', serverId: 'global-hmt', gachaHistory: true });
      }
      if (url.includes('/sync/')) return jsonResponse({ error: 'expired' }, 403);
      return jsonResponse({ snapshot: {} });
    },
  });
  await expiredClient.checkCapabilities('global-hmt');
  const expiredOutcome = await expiredClient.syncSelected({
    serverId: 'global-hmt',
    account: 'user@example.com',
    password: sampleCred,
    services: ['growth', 'gacha'],
  });
  assert.equal(expiredOutcome.ok, false);
  assert.equal(expiredOutcome.nonceExpired, true);
  assert.equal(expiredCalls.filter(u => u.includes('/sync/')).length, 1);
  assert.equal(expiredCalls.filter(u => u.includes('/gacha-history/')).length, 0);
  assert.equal(expiredClient.getState().nonce, null);
  assert.doesNotMatch(expiredOutcome.errors.growth, /sample-fixture-cred|user@example.com/);

  // Non-fatal error preserves earlier completed service result
  const partialClient = createAccountSyncClient({
    fetcher: async url => {
      if (url.includes('capabilities')) {
        return jsonResponse({ enabled: true, batchSync: true, nonce: 'nonce-3', serverId: 'global-hmt', gachaHistory: true });
      }
      if (url.includes('/sync/')) return jsonResponse({ results: {growth: {ok:true}}, errors: {gacha:'invalid_history_field'} });
      return jsonResponse({ error: 'sdk_service_-100' }, 502);
    },
  });
  await partialClient.checkCapabilities('global-hmt');
  const partialOutcome = await partialClient.syncSelected({
    serverId: 'global-hmt',
    account: 'user@example.com',
    password: sampleCred,
    services: ['growth', 'gacha'],
  });
  assert.equal(partialOutcome.ok, false);
  assert.deepEqual(partialOutcome.results.growth, { ok: true });
  assert.match(partialOutcome.errors.gacha, /抽卡记录/);
});

test('gacha session handoff is single-use and server-scoped', () => {
  const storage = memoryStorage();
  clearGachaHandoff(storage);
  const sample = { format: 'otonote-gacha-history', schemaVersion: 1, batches: [] };

  assert.equal(stageGachaHandoff(sample, 'global-hmt', storage), true);
  assert.equal(consumeGachaHandoff('global-en', storage), null);
  // First mismatched consume cleared the staged record
  assert.equal(consumeGachaHandoff('global-hmt', storage), null);

  assert.equal(stageGachaHandoff(sample, 'global-hmt', storage), true);
  assert.deepEqual(consumeGachaHandoff('global-hmt', storage), sample);
  assert.equal(consumeGachaHandoff('global-hmt', storage), null);

  stageGachaHandoff(sample, 'global-hmt', storage);
  clearGachaHandoff(storage);
  assert.equal(consumeGachaHandoff('global-hmt', storage), null);
});

test('sync stops after a circuit break and never falls back to separate logins', async () => {
  let posts = 0;
  const client = createAccountSyncClient({
    fetcher: async (url, init) => {
      if (init.method !== 'POST') return jsonResponse({ enabled: true, batchSync: true, nonce: 'n', gachaHistory: true });
      posts++;
      return jsonResponse({ error: 'sdk_service_800000' }, 422);
    },
  });
  await client.checkCapabilities('global-hmt');
  const request = { serverId: 'global-hmt', account: 'fixture', password: 'test-password', services: ['growth', 'gacha'] };
  assert.equal((await client.syncSelected(request)).abortedReason, 'paused');
  await assert.rejects(client.syncSelected(request));
  assert.equal(posts, 1);
  const legacy = createAccountSyncClient({ fetcher: async () => jsonResponse({ enabled: true, nonce: 'n' }) });
  assert.equal((await legacy.checkCapabilities('global-hmt')).ok, false);
});

test('a guard pause revokes the open form even when public game probes recover',async()=>{
  const calls=[];
  const client=createAccountSyncClient({fetcher:async url=>{
    calls.push(url);
    return jsonResponse({enabled:true,batchSync:true,nonce:'simulated',serverId:'global-en'});
  }});
  await client.checkCapabilities('global-en');
  const status=client.applyGameStatus({status:'no_maintenance_signal'},'paused');
  assert.equal(status.blocked,true);
  assert.match(status.message,/暂停/);
  client.applyGameStatus({status:'no_maintenance_signal'},'available');
  assert.equal(client.getState().nonce,null);
  await assert.rejects(client.syncSelected({serverId:'global-en',services:['growth']}),/失效/);
  assert.equal(calls.length,1);
  await client.checkCapabilities('global-en');
  assert.equal(client.applyGameStatus({status:'unknown'},'unavailable').blocked,true);
  assert.equal(client.getState().nonce,null);
});

test('paused and offline capability checks are distinguished without submitting credentials',async()=>{
  for(const [body,reason] of [[{error:'login_paused'},'paused'],[{error:'login_control_unavailable'},'unavailable']]){
    const client=createAccountSyncClient({fetcher:async()=>jsonResponse(body,503)});
    const result=await client.checkCapabilities('global-en');
    assert.equal(result.reason,reason);
    assert.equal(client.getState().nonce,null);
  }
});

test('a pause during a capability check prevents a late success from opening the form',async()=>{
  let finish;
  const client=createAccountSyncClient({fetcher:()=>new Promise(resolve=>{finish=resolve;})});
  const checking=client.checkCapabilities('global-en');
  client.applyGameStatus(null,'paused');
  finish(jsonResponse({enabled:true,batchSync:true,nonce:'simulated'}));
  assert.equal((await checking).reason,'aborted');
  assert.equal(client.getState().nonce,null);
});
