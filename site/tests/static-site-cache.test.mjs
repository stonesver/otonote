import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../deploy/static-site.mjs';

const policy = region => ({schemaVersion:1, region, updatedAt:10, blobs:[], paths:[], releases:[]});
const environment = reads => ({
  SITE_ORIGIN: 'https://example.org',
  RENDER_RELEASES: {global:'a'.repeat(24), jp:'b'.repeat(24)},
  RENDER_PAIRS: {global: 'global-pair', jp: 'jp-pair'},
  CONTENT: {async get(key) {
    reads.push(key);
    return {json: async () => policy(key.split('/')[2])};
  }},
  ASSETS: {async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/__entry/') return new Response('shell', {headers: {'Cache-Control': 'no-store'}});
    if (path.startsWith('/rendered/releases/')) return new Response('payload', {headers: {'Cache-Control': 'public, max-age=31536000, immutable'}});
    return new Response('page', {headers: {'Cache-Control': 'private, max-age=30, must-revalidate'}});
  }}
});

const read = (env, path) => worker.fetch(new Request('https://example.org' + path), env);

test('revocation reads share the per-binding and per-region policy cache', async () => {
  const reads = [];
  const env = environment(reads);
  await read(env, '/global/en/music/');
  await read(env, '/global/en/music/');
  await read(env, '/rendered/releases/global-pair/payloads/x.json');
  assert.deepEqual(reads, ['content/reviews/global/revoked.json']);

  await read(env, '/jp/en/music/');
  assert.deepEqual(reads, ['content/reviews/global/revoked.json', 'content/reviews/jp/revoked.json']);

  const other = environment(reads);
  await read(other, '/global/en/music/');
  assert.equal(reads.length, 3);
});

test('an expired entry is read again and a withdrawn edition still wins', async () => {
  const reads = [];
  const env = environment(reads);
  await read(env, '/global/en/music/');
  const realNow = Date.now;
  Date.now = () => realNow() + 6_000;
  try {
    env.CONTENT.get = async key => {
      reads.push(key);
      return {json: async () => ({...policy('global'), releases:[env.RENDER_RELEASES.global]})};
    };
    const response = await read(env, '/global/en/music/');
    assert.equal(await response.text(), 'shell');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  } finally { Date.now = realNow; }
});

test('concurrent pages and payloads share one policy read and retry a failed read', async () => {
  const reads = [];
  const env = environment(reads);
  const get = env.CONTENT.get;
  env.CONTENT.get = async key => {reads.push(key); throw Error('unavailable');};
  const burst = () => Promise.all(Array.from({length:12}, (_, i) => read(env,
    i % 2 ? '/global/en/music/' : '/rendered/releases/global-pair/payloads/x.json')));
  assert.ok((await burst()).every(r => r.status === 503 && r.headers.get('Cache-Control') === 'no-store'));
  assert.equal(reads.length, 1);
  env.CONTENT.get = get;
  assert.ok((await burst()).every(r => r.status === 200));
  assert.equal(reads.length, 2);
});

test('non-stale asset hits keep the deployed cache headers', async () => {
  const env = environment([]);
  const page = await read(env, '/global/en/music/');
  assert.equal(page.headers.get('Cache-Control'), 'private, max-age=30, must-revalidate');
  const payload = await read(env, '/rendered/releases/global-pair/payloads/x.json');
  assert.equal(payload.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
});
