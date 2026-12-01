import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../deploy/static-site.mjs';

test('withdrawal gates both editions of prerendered HTML and old payloads', async () => {
  const visibility = 'a'.repeat(24), other = 'b'.repeat(24);
  const pair = other + '-' + visibility;
  const env = {SITE_ORIGIN:'https://example.org', RENDER_EPOCHS:{global:null,jp:null},
    RENDER_PAIRS:{global:pair,jp:pair},
    CONTENT:{async get(key) {return key.includes('/global/') ? {json:async()=>({epoch:visibility})} : null;}},
    ASSETS:{async fetch(request) {return new Response(new URL(request.url).pathname === '/__entry/' ? 'shell' : 'page');}}};
  const read = path => worker.fetch(new Request('https://example.org' + path), env);
  for (const region of ['global','jp']) assert.equal(await (await read('/'+region+'/en/music/')).text(), 'shell');
  assert.equal((await read('/rendered/releases/'+pair+'/payloads/x.json')).status, 404);
  env.RENDER_EPOCHS.global = visibility;
  assert.equal(await (await read('/global/en/music/')).text(), 'page');
  assert.equal((await read('/rendered/releases/'+pair+'/payloads/x.json')).status, 200);
  assert.equal((await read('/rendered/releases/older/payloads/x.json')).status, 404);
});
