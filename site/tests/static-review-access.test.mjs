import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../deploy/static-site.mjs';

const epoch = seed => seed.repeat(24);

const environment = (visibility, pairs, epochs) => ({
  SITE_ORIGIN: 'https://example.org',
  RENDER_EPOCHS: epochs,
  RENDER_PAIRS: pairs,
  CONTENT: {async get(key) {
    if (key.endsWith('/revoked.json')) return null;
    const token = visibility[key.split('/')[2]];
    return token === undefined ? null : {json: async () => ({epoch: token})};
  }},
  ASSETS: {async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/__entry/') return new Response('shell', {headers: {'Cache-Control': 'private, max-age=30, must-revalidate'}});
    if (path.startsWith('/rendered/releases/')) return new Response('payload', {headers: {'Cache-Control': 'public, max-age=31536000, immutable'}});
    return new Response('page', {headers: {'Cache-Control': 'private, max-age=30, must-revalidate'}});
  }}
});

const read = (env, path) => worker.fetch(new Request('https://example.org' + path), env);

test('a withdrawn edition gates only its own pages and payloads', async () => {
  const env = environment(
    {global: epoch('a'), jp: epoch('b')},
    {global: 'global-pair', jp: 'jp-pair'},
    {global: epoch('a'), jp: epoch('b')}
  );
  assert.equal(await (await read(env, '/global/en/music/')).text(), 'page');
  assert.equal(await (await read(env, '/jp/en/music/')).text(), 'page');
  assert.equal((await read(env, '/rendered/releases/global-pair/payloads/x.json')).status, 200);
  assert.equal((await read(env, '/rendered/releases/jp-pair/payloads/x.json')).status, 200);

  env.RENDER_EPOCHS.global = epoch('c');
  const withdrawn = await read(env, '/global/en/music/');
  assert.equal(await withdrawn.text(), 'shell');
  assert.equal(withdrawn.headers.get('Cache-Control'), 'no-store');
  assert.equal((await read(env, '/rendered/releases/global-pair/payloads/x.json')).status, 404);
  assert.equal(await (await read(env, '/jp/en/music/')).text(), 'page');
  assert.equal((await read(env, '/rendered/releases/jp-pair/payloads/x.json')).status, 200);
});

test('a pair outside the deployed releases is denied and old payloads stay gone', async () => {
  const env = environment(
    {global: epoch('a'), jp: epoch('b')},
    {global: 'global-pair', jp: 'jp-pair'},
    {global: epoch('a'), jp: epoch('b')}
  );
  assert.equal((await read(env, '/rendered/releases/older/payloads/x.json')).status, 404);
  assert.equal((await read(env, '/rendered/releases/')).status, 404);
});

test('an unreadable visibility record fails closed without caching', async () => {
  const env = environment(
    {global: 'not-an-epoch', jp: epoch('b')},
    {global: 'global-pair', jp: 'jp-pair'},
    {global: epoch('a'), jp: epoch('b')}
  );
  assert.equal((await read(env, '/global/en/music/')).status, 503);
  assert.equal((await read(env, '/rendered/releases/global-pair/payloads/x.json')).status, 503);

  const failing = environment({}, {global: 'global-pair'}, {global: null});
  failing.CONTENT.get = async () => { throw Error('unavailable'); };
  assert.equal((await read(failing, '/global/en/music/')).status, 503);
  failing.CONTENT.get = async () => null;
  assert.equal(await (await read(failing, '/global/en/music/')).text(), 'page');
});

test('a region without a visibility record matches an unset epoch', async () => {
  const env = environment({global: epoch('a')}, {global: 'global-pair', jp: 'jp-pair'}, {global: epoch('a')});
  assert.equal(await (await read(env, '/jp/en/music/')).text(), 'page');
  assert.equal((await read(env, '/rendered/releases/jp-pair/payloads/x.json')).status, 200);
});

for (const list of ['releases', 'legacyReleases']) {
  test(`${list} fall back in their own region and invalid policies retry`, async () => {
    const env = environment({}, {global:'global-pair', jp:'jp-pair'}, {});
    env.RENDER_RELEASES = {global:epoch('a'), jp:epoch('b')};
    const policy = {schemaVersion:1, region:'global', updatedAt:10, blobs:[], paths:[], releases:[], [list]:[epoch('a')]};
    env.CONTENT.get = async key => key === 'content/reviews/global/revoked.json' ? {json:async () => policy} : null;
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
