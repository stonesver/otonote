import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../deploy/static-site.mjs';

const release = seed => seed.repeat(24);
const policy = region => ({schemaVersion:1, region, updatedAt:10, blobs:[], paths:[], releases:[]});
const environment = () => ({
  SITE_ORIGIN: 'https://example.org',
  RENDER_RELEASES: {global:release('a'), jp:release('b')},
  RENDER_PAIRS: {global:'global-pair', jp:'jp-pair'},
  CONTENT: {async get(key) {
    return {json: async () => policy(key.split('/')[2])};
  }},
  ASSETS: {async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/__entry/') return new Response('shell', {headers: {'Cache-Control': 'private, max-age=30, must-revalidate'}});
    if (path.startsWith('/rendered/releases/')) return new Response('payload', {headers: {'Cache-Control': 'public, max-age=31536000, immutable'}});
    return new Response('page', {headers: {'Cache-Control': 'private, max-age=30, must-revalidate'}});
  }}
});

const read = (env, path) => worker.fetch(new Request('https://example.org' + path), env);

test('only the deployed pairs can serve payloads', async () => {
  const env = environment();
  assert.equal((await read(env, '/rendered/releases/global-pair/payloads/x.json')).status, 200);
  assert.equal((await read(env, '/rendered/releases/jp-pair/payloads/x.json')).status, 200);
  assert.equal((await read(env, '/rendered/releases/older/payloads/x.json')).status, 404);
  assert.equal((await read(env, '/rendered/releases/')).status, 404);
});

test('a missing or unreadable policy fails closed without caching', async () => {
  const env = environment(), get = env.CONTENT.get;
  for (const failure of [async () => null, async () => { throw Error('unavailable'); }]) {
    env.CONTENT.get = failure;
    assert.equal((await read(env, '/global/en/music/')).status, 503);
    assert.equal((await read(env, '/rendered/releases/global-pair/payloads/x.json')).status, 503);
  }
  env.CONTENT.get = get;
  assert.equal(await (await read(env, '/global/en/music/')).text(), 'page');
});

for (const list of ['releases', 'legacyReleases']) {
  test(`${list} fall back in their own region and invalid policies retry`, async () => {
    const env = environment(), get = env.CONTENT.get;
    const policy = {schemaVersion:1, region:'global', updatedAt:10, blobs:[], paths:[], releases:[], [list]:[release('a')]};
    env.CONTENT.get = async key => key === 'content/reviews/global/revoked.json' ? {json:async () => policy} : get(key);
    policy.paths = null;
    const failed = await read(env, '/global/en/music/');
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('Cache-Control'), 'no-store');
    policy.paths = [];
    const shell = await read(env, '/global/en/music/');
    assert.equal(await shell.text(), 'shell');
    assert.equal(shell.headers.get('Cache-Control'), 'no-store');
    assert.equal((await read(env, '/rendered/releases/global-pair/data.json')).status, 404);
    assert.equal(await (await read(env, '/jp/en/music/')).text(), 'page');
    assert.equal((await read(env, '/rendered/releases/jp-pair/data.json')).status, 200);
  });
}
