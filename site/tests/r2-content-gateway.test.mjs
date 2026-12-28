import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import gateway, {contentKey} from '../../deploy/r2_content_gateway.mjs';

const id = 'a'.repeat(24);

test('deployed gateway checks revocations before any cached response', () => {
  const file = new URL('../../deploy/r2-content-gateway.wrangler.example.json', import.meta.url);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(config.cache.enabled, false);
});

test('gateway admits only pointer and immutable public keys', () => {
  assert.deepEqual(contentKey('/content/global/current.json'), {key: 'content/current.json', mutable: true});
  assert.deepEqual(contentKey(`/content/releases/${id}/en/catalog.json`),
    {key: `content/releases/${id}/en/catalog.json`, mutable: false});
  for (const path of [`/content/releases/${id}/.receipt.json`, `/content/releases/${id}/private/key.json`,
    `/content/releases/${id}/en/../secret.json`, '/content/promotions/global/run.json', '/content/jp/previous.json']) {
    assert.equal(contentKey(path), null);
  }
});

test('gateway serves current without cache and supports media ranges', async () => {
  const calls = [];
  const object = {
    body: new TextEncoder().encode('hello'), size: 5, httpEtag: '"one"',
    writeHttpMetadata(headers) { headers.set('Content-Type', 'text/plain'); },
  };
  const env = {PUBLICATION_REVIEW: 'disabled', CONTENT: {
    async get(key, options) { if (key.startsWith('content/storage/')) return null; calls.push([key, options]); return object; },
    async head(key) { calls.push([key, 'head']); return object; },
  }};
  const pointer = await gateway.fetch(new Request('https://ournotes.stonebg.cn/content/current.json'), env);
  assert.equal(pointer.status, 200);
  assert.equal(pointer.headers.get('Cache-Control'), 'no-store');
  const media = await gateway.fetch(new Request(`https://ournotes.stonebg.cn/content/releases/${id}/public/media/x.webp`,
    {headers: {Range: 'bytes=0-2'}}), env);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(calls[1][1].range.get('Range'), 'bytes=0-2');
  const head = await gateway.fetch(new Request('https://ournotes.stonebg.cn/content/jp/current.json', {method: 'HEAD'}), env);
  assert.equal(head.status, 200);
  assert.equal(calls[2][1], 'head');
});

test('gateway refuses writes, query strings and internal release files', async () => {
  const env = {PUBLICATION_REVIEW: 'disabled', CONTENT: {get() {throw Error('unexpected read');}, head() {throw Error('unexpected read');}}};
  const post = await gateway.fetch(new Request('https://ournotes.stonebg.cn/content/current.json', {method: 'POST'}), env);
  assert.equal(post.status, 405);
  const query = await gateway.fetch(new Request('https://ournotes.stonebg.cn/content/current.json?debug=1'), env);
  assert.equal(query.status, 404);
  const privateObject = await gateway.fetch(new Request(`https://ournotes.stonebg.cn/content/releases/${id}/.receipt.json`), env);
  assert.equal(privateObject.status, 404);
});

test('full-span R2 metadata does not make ordinary GET or HEAD partial', async () => {
  const object = {body: new TextEncoder().encode('{}\n'), size: 3,
    httpEtag: '"one"', range: {offset: 0, length: 3},
    writeHttpMetadata(headers) {headers.set('Content-Type', 'application/json');}};
  const env = {PUBLICATION_REVIEW: 'disabled', CONTENT: {async get() {return object;}, async head() {return object;}}};
  for (const path of ['/content/current.json', `/content/releases/${id}/en/catalog.json`]) {
    for (const method of ['GET', 'HEAD']) {
      const result = await gateway.fetch(new Request('https://example.org' + path, {method}), env);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('Content-Range'), null);
      assert.equal(result.headers.get('Content-Length'), '3');
      assert.equal(await result.text(), method === 'GET' ? '{}\n' : '');
    }
  }
  const pointer = await gateway.fetch(new Request('https://example.org/content/current.json',
    {headers: {Range: 'bytes=0-1'}}), env);
  assert.equal(pointer.status, 200);
  assert.equal(pointer.headers.get('Content-Range'), null);
});


const hash = data => createHash('sha256').update(data).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
function clock(t, start = 1_800_000_000_000) {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  return milliseconds => {now += milliseconds;};
}

const emptyPolicy = region => ({schemaVersion:1, region, updatedAt:1, blobs:[], paths:[], releases:[]});
function sharedFixture() {
  const objects = new Map();
  for (const region of ['global', 'jp'])
    objects.set(`content/reviews/${region}/revoked.json`, encode(emptyPolicy(region)));
  const calls = [];
  const path = 'public/live2d/model/texture.png';
  const data = Buffer.from('abcdef');
  const manifest = encode({schemaVersion: 1, root: `/content/releases/${id}/`});
  const entry = {sha256: hash(data), bytes: data.length, etag: '"verified"', contentType: 'image/png'};
  const h = hash(path)[0];
  const modelPath = 'public/live2d/model/model3.json';
  const modelData = Buffer.from('{"FileReferences":{"Textures":["texture.png"]}}');
  const modelEntry = {sha256: hash(modelData), bytes: modelData.length, etag: '"verified"', contentType: 'application/json'};
  const filesByShard = {[h]: {[path]: entry}};
  const modelH = hash(modelPath)[0];
  (filesByShard[modelH] ??= {})[modelPath] = modelEntry;
  const descriptor = {schemaVersion: 1, layout: 'shared-media-v1', releaseId: id,
    manifestSha256: hash(manifest), inventorySha256: 'b'.repeat(64),
    shards: {}};
  for (const [prefix, files] of Object.entries(filesByShard)) {
    const shard = encode({schemaVersion: 1, releaseId: id, files});
    descriptor.shards[prefix] = {sha256: hash(shard), bytes: shard.length};
    objects.set(`content/storage/${id}/${prefix}.json`, shard);
  }
  const descriptorKey = `content/storage/${id}/descriptor.json`;
  objects.set(descriptorKey, encode(descriptor));
  objects.set(`content/releases/${id}/manifest.json`, manifest);
  objects.set(`content/blobs/${entry.sha256}`, data);
  objects.set(`content/blobs/${modelEntry.sha256}`, modelData);
  // Uploaded metadata can still claim the expected digest after the bytes change.
  const metadata = (key, bytes) => ({sha256: key.startsWith('content/charts/') ? key.split('/').pop() : hash(bytes)});
  const bucket = {
    async get(key, options) {
      calls.push([key, 'get']);
      const bytes = objects.get(key);
      if (!bytes) return null;
      const range = options?.range ? {offset: 1, length: 3} : null;
      const body = range ? bytes.subarray(1, 4) : bytes;
      return {size: bytes.length, httpEtag: '"verified"', range, customMetadata: metadata(key, bytes),
        body: new ReadableStream({start(controller) {controller.enqueue(body); controller.close();}}),
        writeHttpMetadata(headers) {headers.set('Content-Type', 'application/octet-stream');}};
    },
    async head(key) {
      calls.push([key, 'head']);
      const bytes = objects.get(key);
      return bytes ? {size: bytes.length, httpEtag: '"verified"', customMetadata: metadata(key, bytes), writeHttpMetadata() {}} : null;
    },
  };
  const env = {PUBLICATION_REVIEW: 'disabled', CONTENT: bucket};
  const url = `https://ournotes.stonebg.cn/content/releases/${id}/${path}`;
  return {env, objects, calls, path, data, entry, descriptor, descriptorKey, url, h};
}

test('review gate blocks unapproved requests and caches only valid permissions for 60 seconds', async t => {
  const advance = clock(t);
  const f = sharedFixture();
  delete f.env.PUBLICATION_REVIEW; // New gateways default to closed.
  const access = `content/access/${id}.json`;
  const jsonPath = `content/releases/${id}/en/catalog.json`;
  f.objects.set(jsonPath, Buffer.from('{}'));
  for (const path of [jsonPath, `content/releases/${id}/manifest.json`, `content/releases/${id}/${f.path}`]) {
    for (const options of [{}, {method: 'HEAD'}, {headers: {Range: 'bytes=1-3'}}]) {
      const result = await gateway.fetch(new Request('https://example.org/' + path, options), f.env);
      assert.equal(result.status, 404);
      assert.equal(result.headers.get('Cache-Control'), 'no-store');
    }
  }
  assert.ok(f.calls.every(([key]) => key === access));
  const approved = encode({schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: f.descriptor.manifestSha256});
  f.objects.set(access, approved);
  const fetch = () => gateway.fetch(new Request(f.url), f.env);
  assert.equal((await fetch()).status, 200);
  assert.equal((await gateway.fetch(new Request('https://example.org/' + jsonPath), f.env)).status, 200);
  f.objects.delete(access);
  advance(59_999);
  assert.equal((await fetch()).status, 200);
  advance(1);
  assert.equal((await fetch()).status, 404);
  f.objects.set(access, encode({schemaVersion: 1, releaseId: 'b'.repeat(24)}));
  assert.equal((await fetch()).status, 503);
  f.objects.set(access, approved);
  assert.equal((await fetch()).status, 200);
  assert.equal(contentKey('/' + access), null);
});

test('shared media keeps logical URL and MIME, including range and HEAD', async () => {
  const f = sharedFixture();
  const response = await gateway.fetch(new Request(f.url), f.env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'abcdef');
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal(response.headers.get('Location'), null);
  const controls = f.calls.filter(([key]) => key.startsWith('content/storage/')).length;
  const range = await gateway.fetch(new Request(f.url, {headers: {Range: 'bytes=1-3'}}), f.env);
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('Content-Range'), 'bytes 1-3/6');
  assert.equal(await range.text(), 'bcd');
  const head = await gateway.fetch(new Request(f.url, {method: 'HEAD'}), f.env);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '6');
  assert.equal(await head.text(), '');
  assert.equal(f.calls.filter(([key]) => key.startsWith('content/storage/')).length, controls);
  assert.ok(f.calls.some(([key, method]) => key === `content/blobs/${f.entry.sha256}` && method === 'head'));
});

test('shared media refuses invalid descriptor, manifest, shards and object identity', async () => {
  for (const mutate of [
    f => f.objects.set(f.descriptorKey, encode({...f.descriptor, releaseId: 'c'.repeat(24)})),
    f => f.objects.set(`content/releases/${id}/manifest.json`, Buffer.from('changed')),
    f => f.objects.delete(`content/storage/${id}/${f.h}.json`),
    f => f.objects.set(`content/storage/${id}/${f.h}.json`, Buffer.from('{}')),
    f => f.objects.set(`content/blobs/${f.entry.sha256}`, Buffer.from('wrong length')),
    f => {const head = f.env.CONTENT.head; f.env.CONTENT.head = async key => ({...await head(key), httpEtag: '"other"'});},
  ]) {
    const f = sharedFixture();
    f.objects.set(`content/releases/${id}/${f.path}`, Buffer.from('must not fall back'));
    mutate(f);
    const response = await gateway.fetch(new Request(f.url, {method: 'HEAD'}), f.env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.ok(!f.calls.some(([key]) => key === `content/releases/${id}/${f.path}`));
  }
});

test('shared media has no negative descriptor cache and locale JSON remains direct', async () => {
  const f = sharedFixture();
  const descriptor = f.objects.get(f.descriptorKey);
  f.objects.delete(f.descriptorKey);
  f.objects.set(`content/releases/${id}/${f.path}`, Buffer.from('legacy'));
  const legacy = await gateway.fetch(new Request(f.url), f.env);
  assert.equal(await legacy.text(), 'legacy');
  f.objects.set(f.descriptorKey, descriptor);
  const shared = await gateway.fetch(new Request(f.url), f.env);
  assert.equal(await shared.text(), 'abcdef');
  const jsonPath = `content/releases/${id}/en/catalog.json`;
  f.objects.set(jsonPath, Buffer.from('{"FileReferences":{"Textures":["texture.png"]}}'));
  const model = await gateway.fetch(new Request(`https://ournotes.stonebg.cn/${jsonPath}`), f.env);
  assert.equal(model.status, 200);
  assert.match(await model.text(), /texture.png/);
});

test('shared storage internals and missing mapped paths are not exposed', async () => {
  const f = sharedFixture();
  for (const path of [f.descriptorKey, `content/storage/${id}/${f.h}.json`, `content/blobs/${f.entry.sha256}`]) {
    assert.equal((await gateway.fetch(new Request(`https://ournotes.stonebg.cn/${path}`), f.env)).status, 404);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await gateway.fetch(new Request(f.url.replace('texture.png', 'missing.png')), f.env)).status, 404);
});

test('oversized storage controls fail closed before media lookup', async () => {
  for (const declared of [4 * 1024 * 1024 + 1, 1]) {
    const f = sharedFixture();
    const get = f.env.CONTENT.get;
    let cancelled = false;
    f.env.CONTENT.get = async (key, options) => key !== f.descriptorKey ? get(key, options) : {
      size: declared,
      body: new ReadableStream({
        start(controller) {controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));},
        cancel() {cancelled = true;},
      }),
    };
    const response = await gateway.fetch(new Request(f.url), f.env);
    assert.equal(response.status, 503);
    assert.equal(cancelled, true);
    assert.equal(f.calls.length, 0);
  }
});


test('shared Live2D JSON preserves relative texture references at the logical URL', async () => {
  const f = sharedFixture();
  const modelUrl = f.url.replace('texture.png', 'model3.json');
  const response = await gateway.fetch(new Request(modelUrl), f.env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'application/json');
  assert.equal(response.headers.get('Location'), null);
  const model = await response.json();
  assert.deepEqual(model.FileReferences.Textures, ['texture.png']);
  const textureUrl = new URL(model.FileReferences.Textures[0], modelUrl);
  assert.equal(textureUrl.href, f.url);
  const texture = await gateway.fetch(new Request(textureUrl), f.env);
  assert.equal(await texture.text(), 'abcdef');
});

function replaceShardFiles(f, files) {
  const bytes = encode({schemaVersion: 1, releaseId: id, files});
  f.objects.set(`content/storage/${id}/${f.h}.json`, bytes);
  f.descriptor.shards[f.h] = {sha256: hash(bytes), bytes: bytes.length};
  f.objects.set(f.descriptorKey, encode(f.descriptor));
}
function sameShardPath(f) {
  for (let i = 0; ; i++) {
    const path = `public/media/other-${i}.webp`;
    if (hash(path)[0] === f.h) return path;
  }
}

test('concurrent cold reads share one verified descriptor, manifest and shard', async () => {
  const f = sharedFixture();
  const bytes = encode({schemaVersion: 1, releaseId: id, files: {[f.path]: f.entry},
    padding: 'x'.repeat(1024 * 1024)});
  f.objects.set(`content/storage/${id}/${f.h}.json`, bytes);
  f.descriptor.shards[f.h] = {sha256: hash(bytes), bytes: bytes.length};
  f.objects.set(f.descriptorKey, encode(f.descriptor));
  const responses = await Promise.all(Array.from({length: 12}, () =>
    gateway.fetch(new Request(f.url, {method: 'HEAD'}), f.env)));
  assert.ok(responses.every(response => response.status === 200));
  const controlReads = () => f.calls.filter(([key]) =>
    key.startsWith('content/storage/') || key.endsWith('/manifest.json')).length;
  assert.equal(controlReads(), 3);
  for (let i = 0; i < 3; i++) {
    assert.equal((await gateway.fetch(new Request(f.url, {method: 'HEAD'}), f.env)).status, 200);
  }
  assert.equal(controlReads(), 3, 'warm requests must keep the verified controls cached');
});

test('sharing an index keeps withdrawal decisions separate for each image', async t => {
  const advance = clock(t), f = sharedFixture(), other = sameShardPath(f);
  const removed = {...f.entry, sha256: hash('removed')};
  replaceShardFiles(f, {[f.path]: f.entry, [other]: removed});
  f.env.PUBLICATION_REVIEW = 'required';
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'global',
    manifestSha256:f.descriptor.manifestSha256}));
  const policy = 'content/reviews/global/revoked.json';
  const revoke = sha => f.objects.set(policy, encode({schemaVersion:1, region:'global', updatedAt:1,
    blobs:[sha], paths:[], releases:[]}));
  const read = path => gateway.fetch(new Request(f.url.replace(f.path, path)), f.env);
  revoke(removed.sha256);
  const [allowed, denied] = await Promise.all([read(f.path), read(other)]);
  assert.equal(await allowed.text(), 'abcdef');
  assert.equal(denied.status, 404);
  assert.equal(denied.headers.get('Cache-Control'), 'no-store');
  assert.ok(!f.calls.some(([key]) => key.endsWith(removed.sha256)));
  revoke(f.entry.sha256);
  advance(5000);
  assert.equal((await read(f.path)).status, 404);
  assert.equal(f.calls.filter(([key]) => key === f.descriptorKey).length, 1);
});

test('a failed manifest check affects only waiters on the same bucket and allows retry', async () => {
  const f = sharedFixture(), other = sharedFixture(), key = `content/releases/${id}/manifest.json`;
  const original = f.objects.get(key);
  f.objects.set(key, encode({invalid:true}));
  const read = fixture => gateway.fetch(new Request(fixture.url), fixture.env);
  const burst = Promise.all(Array.from({length:8}, () => read(f)));
  assert.equal((await read(other)).status, 200);
  assert.ok((await burst).every(r => r.status === 503 && r.headers.get('Cache-Control') === 'no-store'));
  assert.equal(f.calls.filter(([name]) => name === key).length, 1);
  f.objects.set(key, original);
  assert.equal((await read(f)).status, 200);
});

test('a failed shard read can be retried without reloading the verified descriptor', async () => {
  const f = sharedFixture(), key = `content/storage/${id}/${f.h}.json`;
  const original = f.objects.get(key);
  f.objects.delete(key);
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 503);
  f.objects.set(key, original);
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 200);
  assert.equal(f.calls.filter(([name]) => name === f.descriptorKey).length, 1);
  assert.equal(f.calls.filter(([name]) => name === key).length, 2);
});

test('shared lookup validates only the requested entry in a large authenticated shard', async () => {
  const f = sharedFixture();
  const files = Object.fromEntries(Array.from({length: 10000}, (_, i) => [`public/media/unrelated-${i}.webp`, f.entry]));
  // A malformed unrelated record cannot break access to the requested object.
  // It remains inaccessible itself, and the complete control body is SHA-bound.
  files[sameShardPath(f)] = {sha256: '../../private/credentials'};
  files['private/credentials.json'] = f.entry;
  files[f.path] = f.entry;
  replaceShardFiles(f, files);
  const result = await gateway.fetch(new Request(f.url, {headers: {Range: 'bytes=1-3'}}), f.env);
  assert.equal(result.status, 206);
  assert.equal(await result.text(), 'bcd');
  assert.equal(result.headers.get('Content-Range'), 'bytes 1-3/6');
  const calls = f.calls.length;
  const privateResult = await gateway.fetch(new Request(`https://example.org/content/releases/${id}/private/credentials.json`), f.env);
  assert.equal(privateResult.status, 404);
  assert.equal(f.calls.length, calls);
});

test('every requested entry is validated on cached shard hits without direct fallback', async () => {
  for (const invalid of [null, [], {}, {bytes: -1}, {bytes: 1.5}, {bytes: Number.MAX_SAFE_INTEGER + 1},
    {sha256: '../private/secret'}, {sha256: 1}, {etag: 'unquoted'}, {etag: '"bad\\etag"'},
    {contentType: 'text/plain; charset=utf-8'}, {contentType: 1}, {unexpected: true}]) {
    const f = sharedFixture();
    const other = sameShardPath(f);
    replaceShardFiles(f, {[f.path]: f.entry, [other]: invalid === null || Array.isArray(invalid) ? invalid : {...f.entry, ...invalid}});
    if (invalid && !Array.isArray(invalid) && !Object.keys(invalid).length) {
      replaceShardFiles(f, {[f.path]: f.entry, [other]: {}});
    }
    assert.equal((await gateway.fetch(new Request(f.url, {method: 'HEAD'}), f.env)).status, 200);
    const controlReads = f.calls.filter(([key]) => key.startsWith('content/storage/')).length;
    const mediaReads = f.calls.filter(([key]) => key.startsWith('content/blobs/')).length;
    const url = `https://example.org/content/releases/${id}/${other}`;
    f.objects.set(`content/releases/${id}/${other}`, Buffer.from('must not fall back'));
    const response = await gateway.fetch(new Request(url), f.env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(f.calls.filter(([key]) => key.startsWith('content/storage/')).length, controlReads);
    assert.equal(f.calls.filter(([key]) => key.startsWith('content/blobs/')).length, mediaReads);
    assert.ok(!f.calls.some(([key]) => key === `content/releases/${id}/${other}`));
  }
});

test('lazy entries retain shard identity, schema and entry-count boundaries', async () => {
  for (const patch of [{releaseId: 'c'.repeat(24)}, {schemaVersion: 2}, {files: []},
    {files: Object.fromEntries(Array.from({length: 100001}, (_, i) => [`x${i}`, null]))}]) {
    const f = sharedFixture();
    const bytes = encode({schemaVersion: 1, releaseId: id, files: {[f.path]: f.entry}, ...patch});
    f.objects.set(`content/storage/${id}/${f.h}.json`, bytes);
    f.descriptor.shards[f.h] = {sha256: hash(bytes), bytes: bytes.length};
    f.objects.set(f.descriptorKey, encode(f.descriptor));
    const response = await gateway.fetch(new Request(f.url), f.env);
    assert.equal(response.status, 503);
    assert.ok(!f.calls.some(([key]) => key.startsWith('content/blobs/')));
  }
});

test('hot verified paths survive large shard churn with bounded lookup reuse', async () => {
  const f = sharedFixture(), paths = [];
  for (const prefix of '0123456789abcdef') {
    let path;
    for (let n = 0; ; n++) {
      path = `public/media/hot-${prefix}-${n}.png`;
      if (hash(path)[0] === prefix) break;
    }
    paths.push(path);
    const bytes = encode({schemaVersion: 1, releaseId: id, files: {[path]: f.entry}, padding: 'x'.repeat(600000)});
    f.objects.set(`content/storage/${id}/${prefix}.json`, bytes);
    f.descriptor.shards[prefix] = {bytes: bytes.length, sha256: hash(bytes)};
  }
  f.objects.set(f.descriptorKey, encode(f.descriptor));
  const request = path => gateway.fetch(new Request(`https://example.org/content/releases/${id}/${path}`, {method: 'HEAD'}), f.env);
  for (const path of paths) assert.equal((await request(path)).status, 200);
  const controls = () => f.calls.filter(([key]) => key.startsWith('content/storage/') || key.endsWith('/manifest.json')).length;
  const before = controls();
  for (let round = 0; round < 4; round++) {
    const responses = await Promise.all(paths.map(request));
    assert.ok(responses.every(response => response.status === 200));
  }
  assert.equal(controls(), before, 'hot lookup reuse must not reload evicted multi-MB controls');
  const head = f.env.CONTENT.head;
  f.env.CONTENT.head = async key => ({...await head(key), httpEtag: '"changed"'});
  assert.equal((await request(paths[0])).status, 503, 'positive lookup cache cannot bypass blob identity checks');
  const other = sharedFixture();
  assert.equal((await gateway.fetch(new Request(`https://example.org/content/releases/${id}/${paths[0]}`), other.env)).status, 404, 'cache must be bucket scoped');
});

test('operational receipts are inaccessible without any R2 reads', async () => {
  const f = sharedFixture();
  for (const region of ['global', 'jp']) {
    assert.equal((await gateway.fetch(new Request(`https://example.org/content/operations/${region}/latest.json`), f.env)).status, 404);
  }
  assert.equal(f.calls.length, 0);
});


test('positive lookup cache evicts old keys instead of growing without bound', async () => {
  const f = sharedFixture(), paths = [], shards = {};
  for (let n = 0; n < 4200; n++) {
    const path = `public/media/budget-${n}.png`, prefix = hash(path)[0];
    (shards[prefix] ??= {})[path] = f.entry;
  }
  for (const prefix of '0123456789abcdef') {
    const files = shards[prefix];paths.push(...Object.keys(files));
    const bytes = encode({schemaVersion: 1, releaseId: id, files, padding: 'x'.repeat(600000)});
    f.objects.set(`content/storage/${id}/${prefix}.json`, bytes);
    f.descriptor.shards[prefix] = {bytes: bytes.length, sha256: hash(bytes)};
  }
  f.objects.set(f.descriptorKey, encode(f.descriptor));
  const request = path => gateway.fetch(new Request(`https://example.org/content/releases/${id}/${path}`, {method: 'HEAD'}), f.env);
  for (const path of paths) assert.equal((await request(path)).status, 200);
  const controls = () => f.calls.filter(([key]) => key.startsWith('content/storage/')).length;
  const before = controls();
  assert.equal((await request(paths[0])).status, 200);
  assert.ok(controls() > before, 'old lookup and its shard must be evicted within the bounds');
});

test('a burst shares permission reads across URLs and rechecks withdrawal at five seconds', async t => {
  const advance = clock(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const access = `content/access/${id}.json`, prefix = 'content/reviews/global/';
  f.objects.set(access, encode({schemaVersion:1, releaseId:id, region:'global', manifestSha256:f.descriptor.manifestSha256}));
  const batch = () => Promise.all(Array.from({length:24}, (_, i) => {
    const path = `en/music-charts/music-chart-${i}.json`;
    f.objects.set(`content/releases/${id}/${path}`, encode({i}));
    return gateway.fetch(new Request(f.url.replace(f.path, path)), f.env);
  }));
  const reads = () => [access, prefix+'revoked.json'].map(key =>
    f.calls.filter(([name]) => name === key).length);
  assert.ok((await batch()).every(response => response.status === 200));
  assert.deepEqual(reads(), [1,1]);
  advance(5000);
  f.objects.set(prefix+'revoked.json', encode({schemaVersion:1, region:'global', updatedAt:1,
    releases:[id], paths:[], blobs:[]}));
  assert.ok((await batch()).every(response => response.status === 404));
  assert.deepEqual(reads(), [1,2]);
});

test('a late failed policy read cannot evict a newer withdrawal', async t => {
  const advance = clock(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'global',
    manifestSha256:f.descriptor.manifestSha256}));
  const key = 'content/reviews/global/revoked.json';
  const read = () => gateway.fetch(new Request(f.url.replace(f.path, 'manifest.json')), f.env);
  const started = Promise.withResolvers(), slow = Promise.withResolvers();
  const get = f.env.CONTENT.get;
  f.env.CONTENT.get = name => {
    if (name !== key) return get(name);
    started.resolve();
    return slow.promise;
  };
  const first = read();
  await started.promise;
  advance(5000);
  f.env.CONTENT.get = get;
  f.objects.set(key, encode({...emptyPolicy('global'), releases:[id], blobs:[f.entry.sha256]}));
  assert.equal((await read()).status, 404);
  slow.reject(Error('late failure'));
  assert.equal((await first).status, 503);
  f.objects.delete(key);
  assert.equal((await read()).status, 404);
  assert.equal(f.calls.filter(([name]) => name === key).length, 1);
});

test('withdrawal closes warm JSON and media after the five-second policy cache expires', async t => {
  const advance = clock(t);
  const f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const permission = {schemaVersion:1, releaseId:id, region:'global', manifestSha256:f.descriptor.manifestSha256};
  f.objects.set(`content/access/${id}.json`, encode(permission));
  f.objects.set(`content/releases/${id}/en/catalog.json`, encode({}));
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 200);
  f.objects.set('content/reviews/global/revoked.json', encode({...emptyPolicy('global'), releases:[id], blobs:[f.entry.sha256]}));
  advance(4_999);
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 200);
  advance(1);
  for (const path of [f.url, f.url.replace(f.path, 'en/catalog.json')]) {
    for (const options of [{}, {method:'HEAD'}, {headers:{Range:'bytes=0-1'}}]) {
      const result = await gateway.fetch(new Request(path, options), f.env);
      assert.equal(result.status, 404);
      assert.equal(result.headers.get('Cache-Control'), 'no-store');
    }
  }
});

test('a legacy chart without a manifest region is global only, even with a cached body', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  const path = 'en/music-charts/music-chart-11.json';
  f.objects.set(`content/releases/${id}/${path}`, encode({old:true}));
  const grant = region => f.objects.set(`content/access/${id}.json`, encode({
    schemaVersion:1, releaseId:id, region, manifestSha256:f.descriptor.manifestSha256,
  }));
  const read = () => gateway.fetch(new Request(f.url.replace(f.path, path)), f.env, cache.ctx);
  grant('global');
  assert.deepEqual(await (await read()).json(), {old:true});
  await cache.flush();
  assert.equal((await read()).headers.get('X-Content-Cache'), 'HIT');
  grant('jp');
  advance(60_000);
  const response = await read();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('retired chart URLs do not remap across releases or consult a cached response', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture(), clean = 'c'.repeat(24);
  f.env.PUBLICATION_REVIEW = 'required';
  const manifest = encode({schemaVersion: 1, root: `/content/releases/${id}/`, region: 'jp'});
  f.objects.set(`content/releases/${id}/manifest.json`, manifest);
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'jp',
    manifestSha256:hash(manifest), epoch:clean}));
  for (const locale of ['zh-CN', 'en']) {
    const path = `${locale}/music-charts/music-chart-11.json`;
    f.objects.set(`content/releases/${id}/${path}`, encode({old:true}));
    f.objects.set(`content/releases/${clean}/${path}`, encode({approved:true}));
    const read = options => gateway.fetch(new Request(f.url.replace(f.path, path), options), f.env, cache.ctx);
    f.objects.set('content/reviews/jp/revoked.json', encode(emptyPolicy('jp')));
    advance(5000);
    assert.deepEqual(await (await read()).json(), {old:true});
    await cache.flush();
    f.objects.set('content/reviews/jp/revoked.json', encode({...emptyPolicy('jp'), legacyReleases:[id]}));
    advance(5000);
    for (const options of [{}, {method:'HEAD'}, {headers:{Range:'bytes=0-1'}}]) {
      const response = await read(options);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
  }
  assert.ok(!f.calls.some(([key]) => key.includes(clean)));
});

function edgeCache(t) {
  const prior = globalThis.caches, entries = new Map(), pending = [];
  globalThis.caches = {default: {
    async match(request) {
      const entry = entries.get(request.url);
      if (!entry) return undefined;
      const headers = new Headers(entry.headers);
      if (request.headers.get('If-None-Match') === headers.get('ETag')) {
        headers.delete('Content-Length');
        return new Response(null, {status: 304, headers});
      }
      if (request.headers.get('Range') === 'bytes=1-3') {
        headers.set('Content-Range', `bytes 1-3/${entry.body.byteLength}`);
        headers.set('Content-Length', '3');
        return new Response(entry.body.slice(1, 4), {status: 206, headers});
      }
      return new Response(entry.body.slice(0), {status: entry.status, headers});
    },
    async put(request, response) {
      entries.set(request.url, {body: await response.arrayBuffer(), status: response.status, headers: [...response.headers]});
    },
  }};
  t.after(() => {if (prior === undefined) delete globalThis.caches; else globalThis.caches = prior;});
  return {entries, ctx: {waitUntil(promise) {pending.push(promise);}}, flush: () => Promise.all(pending)};
}

function staticFixture() {
  const f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const prefix = `content/static/${id}/`;
  const manifestKey = prefix + 'manifest.json';
  const accessKey = `content/access/static/${id}.json`;
  const files = Object.fromEntries(Array.from({length: 5}, (_, index) => {
    const path = `public/images/filter-bands/band-${index + 1}.png`;
    f.objects.set(prefix + path, f.data);
    return [path, hash(f.data)];
  }));
  const manifest = encode({schemaVersion: 1, kind: 'arena-band-icons', files});
  const access = {schemaVersion: 1, kind: 'static-asset', releaseId: id, manifestSha256: hash(manifest)};
  f.objects.set(manifestKey, manifest);
  f.objects.set(accessKey, encode(access));
  const url = path => 'https://example.org/' + prefix + path;
  return {...f, prefix, manifestKey, accessKey, access, paths: Object.keys(files), url};
}

test('static badges support immutable GET, HEAD, Range and 304 independently of regional revocations', async t => {
  const cache = edgeCache(t);
  const f = staticFixture();
  const fetchBadge = (path, options, ctx) => gateway.fetch(new Request(f.url(path), options), f.env, ctx);
  function assertImmutable(response, status) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('CDN-Cache-Control'), null);
  }

  for (const path of f.paths) {
    const first = await fetchBadge(path, {}, cache.ctx);
    assertImmutable(first, 200);
    assert.equal(first.headers.get('X-Content-Cache'), 'MISS');
    assert.equal(await first.text(), 'abcdef');
    const revalidated = await fetchBadge(path, {headers: {'If-None-Match': '"verified"'}});
    assertImmutable(revalidated, 304);
    assert.equal(await revalidated.text(), '');
  }
  await cache.flush();
  f.objects.set('content/reviews/global/revoked.json', Buffer.from('invalid policy'));
  const before = f.calls.length;
  for (const path of f.paths) {
    const cached = await fetchBadge(path, {}, cache.ctx);
    assertImmutable(cached, 200);
    assert.equal(cached.headers.get('X-Content-Cache'), 'HIT');
    assert.equal(await cached.text(), 'abcdef');
    const revalidated = await fetchBadge(path, {headers: {'If-None-Match': '"verified"'}}, cache.ctx);
    assertImmutable(revalidated, 304);
    assert.equal(revalidated.headers.get('X-Content-Cache'), 'HIT');
    assert.equal(await revalidated.text(), '');
  }
  assert.equal(f.calls.length, before);
  const head = await fetchBadge(f.paths[0], {method: 'HEAD'});
  assertImmutable(head, 200);
  assert.equal(head.headers.get('Content-Length'), '6');
  assert.equal(await head.text(), '');
  const range = await fetchBadge(f.paths[0], {headers: {Range: 'bytes=1-3'}});
  assertImmutable(range, 206);
  assert.equal(range.headers.get('Content-Range'), 'bytes 1-3/6');
  assert.equal(await range.text(), 'bcd');
  assert.deepEqual([...new Set(f.calls.map(([key]) => key))],
    [f.accessKey, f.manifestKey, ...f.paths.map(path => f.prefix + path)]);
});

test('static routes reject unlisted paths and invalid controls without returning badge bytes', async () => {
  const f = staticFixture();
  const path = f.paths[0];
  const fetchBadge = name => gateway.fetch(new Request(f.url(name)), f.env);
  for (const name of ['manifest.json', 'en/private.png', 'public/.hidden.png', 'public/example.APK',
    'public/example.secret', 'public/example.credentials', 'public//example.png', 'public/%2fexample.png']) {
    assert.equal(contentKey(f.url(name).replace('https://example.org', '')), null);
    assert.equal((await fetchBadge(name)).status, 404);
  }
  assert.equal(f.calls.length, 0);

  for (const [access, status] of [[null, 404], [{...f.access, kind: 'regional'}, 503],
    [{...f.access, releaseId: 'b'.repeat(24)}, 503], [{...f.access, manifestSha256: '0'.repeat(64)}, 503]]) {
    if (access) f.objects.set(f.accessKey, encode(access));
    else f.objects.delete(f.accessKey);
    const response = await fetchBadge(path);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  f.objects.set(f.accessKey, encode(f.access));
  const unlisted = 'public/images/filter-bands/extra.png';
  f.objects.set(f.prefix + unlisted, f.data);
  const response = await fetchBadge(unlisted);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.ok(f.calls.every(([key]) => key === f.accessKey || key === f.manifestKey));
});

test('warm body cache still checks withdrawal, missing permission and failed control reads', async t => {
  const advance = clock(t);
  const cache = edgeCache(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const permission = `content/access/${id}.json`;
  const approved = encode({schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: f.descriptor.manifestSha256});
  f.objects.set(permission, approved);
  const fetch = options => gateway.fetch(new Request(f.url, options), f.env, cache.ctx);
  const first = await fetch();
  assert.equal(first.headers.get('X-Content-Cache'), 'MISS');
  assert.equal(first.headers.get('Cache-Control'), 'private, no-cache, must-revalidate');
  assert.equal(first.headers.get('CDN-Cache-Control'), 'no-store');
  assert.equal(await first.text(), 'abcdef');
  await cache.flush();
  const reads = () => f.calls.filter(([key]) => key.startsWith('content/blobs/')).length;
  const before = reads();
  const hit = await fetch();
  assert.equal(hit.headers.get('X-Content-Cache'), 'HIT');
  assert.equal(await hit.text(), 'abcdef');
  assert.equal(reads(), before, 'warm body avoids another R2 blob read');
  assert.equal(await (await fetch({method: 'HEAD'})).text(), '');
  for (const mode of ['withdrawn', 'missing', 'broken']) {
    f.objects.set(permission, approved);
    f.objects.set('content/reviews/global/revoked.json', encode(emptyPolicy('global')));
    if (mode === 'withdrawn') f.objects.set('content/reviews/global/revoked.json', encode({...emptyPolicy('global'), blobs:[f.entry.sha256]}));
    if (mode === 'missing') f.objects.delete(permission);
    if (mode === 'broken') f.objects.set('content/reviews/global/revoked.json', Buffer.from('invalid'));
    advance(mode === 'missing' ? 60_000 : 5_000);
    for (const options of [{}, {method:'HEAD'}, {headers:{Range:'bytes=1-3'}}, {headers:{'If-None-Match':'"verified"'}}]) {
      const response = await fetch(options);
      assert.equal(response.status, mode === 'broken' ? 503 : 404);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(await response.text(), '');
    }
  }
});

test('revocation policy expires and R2 failures never cache an authorization decision', async t => {
  const advance = clock(t);
  const f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const policy = 'content/reviews/global/revoked.json';
  f.objects.set(`content/access/${id}.json`, encode({
    schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: f.descriptor.manifestSha256,
  }));
  f.objects.set(policy, encode(emptyPolicy('global')));
  const fetch = () => gateway.fetch(new Request(f.url), f.env);
  assert.equal((await fetch()).status, 200);

  const original = f.env.CONTENT.get;
  f.env.CONTENT.get = async (key, options) => {
    if (key === policy) throw Error('R2 unavailable');
    return original(key, options);
  };
  advance(4_999);
  assert.equal((await fetch()).status, 200);
  advance(1);
  const failed = await fetch();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  f.env.CONTENT.get = original;
  f.objects.set(policy, encode({...emptyPolicy('global'), blobs:[null]}));
  assert.equal((await fetch()).status, 503);
  f.objects.set(policy, encode(emptyPolicy('global')));
  assert.equal((await fetch()).status, 200);
});

test('reviewed v2 media upgrades cached GET and 304 at 14 days', async t => {
  const firstPublishedAt = 1_700_000_000;
  const advance = clock(t, (firstPublishedAt + 14 * 86_400) * 1_000 - 1);
  const cache = edgeCache(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  f.descriptor.layout = 'shared-media-v2';
  replaceShardFiles(f, {[f.path]: {...f.entry, firstPublishedAt}});
  f.objects.set(`content/access/${id}.json`, encode({
    schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: f.descriptor.manifestSha256,
  }));
  const fetch = (options, ctx = cache.ctx) => gateway.fetch(new Request(f.url, options), f.env, ctx);
  const revalidate = {headers: {'If-None-Match': '"verified"'}};
  const recent = await fetch();
  assert.equal(recent.headers.get('Cache-Control'), 'private, no-cache, must-revalidate');
  assert.equal(recent.headers.get('CDN-Cache-Control'), 'no-store');
  assert.equal(await recent.text(), 'abcdef');
  await cache.flush();
  const stored = [...cache.entries.values()][0];
  assert.equal(new Headers(stored.headers).get('Cache-Control'), 'public, max-age=31536000, immutable');
  stored.headers.push(['CDN-Cache-Control', 'no-store']);
  const recent304 = await fetch(revalidate);
  assert.equal(recent304.status, 304);
  assert.equal(recent304.headers.get('Cache-Control'), 'private, no-cache, must-revalidate');

  advance(1);
  const hit = await fetch();
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('X-Content-Cache'), 'HIT');
  for (const response of [hit, await fetch(revalidate), await fetch(revalidate, null)]) {
    assert.equal(response.status, response === hit ? 200 : 304);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('CDN-Cache-Control'), null);
  }
});

test('firstPublishedAt is optional in v2 and rejected in v1 or when invalid', async () => {
  for (const [layout, stamp, status] of [
    ['shared-media-v1', 1, 503], ['shared-media-v2', 0, 503], ['shared-media-v2', 1.5, 503],
    ['shared-media-v2', '1', 503], ['shared-media-v2', undefined, 200],
  ]) {
    const f = sharedFixture();
    f.env.PUBLICATION_REVIEW = 'required';
    f.descriptor.layout = layout;
    replaceShardFiles(f, {[f.path]: {...f.entry, firstPublishedAt: stamp}});
    f.objects.set(`content/access/${id}.json`, encode({
      schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: f.descriptor.manifestSha256,
    }));
    const response = await gateway.fetch(new Request(f.url), f.env);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), status === 200 ? 'private, no-cache, must-revalidate' : 'no-store');
  }
});

test('conditional and range responses never populate the full-body cache', async t => {
  const cache = edgeCache(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'global', manifestSha256:f.descriptor.manifestSha256}));
  const fetch = options => gateway.fetch(new Request(f.url, options), f.env, cache.ctx);
  const notModified = await fetch({headers:{'If-None-Match':'W/"verified"'}});
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');
  const partial = await fetch({headers:{Range:'bytes=1-3'}});
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), 'bcd');
  await fetch({method:'HEAD'});
  await cache.flush();
  assert.equal(cache.entries.size, 0);
});

test('revocations apply before the body cache and distinguish shared bytes from release files', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  f.descriptor.layout = 'shared-media-v2';
  replaceShardFiles(f, {[f.path]: {...f.entry, firstPublishedAt: 1}});
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'global',
    manifestSha256:f.descriptor.manifestSha256}));
  const detail = 'en/story-text/9.json', aggregate = 'en/catalog.json';
  for (const path of [detail, aggregate]) f.objects.set(`content/releases/${id}/${path}`, encode({}));
  const read = (path, options) => gateway.fetch(new Request(f.url.replace(f.path, path), options), f.env, cache.ctx);
  for (const path of [f.path, detail, aggregate]) assert.equal((await read(path)).status, 200);
  await cache.flush();
  const key = 'content/reviews/global/revoked.json';
  const policy = {schemaVersion:1, region:'global', updatedAt:100, blobs:[f.entry.sha256], paths:[detail], releases:[]};
  f.objects.set(key, encode(policy));
  advance(4999);
  assert.equal((await read(f.path)).status, 200);
  advance(1);
  for (const path of [f.path, detail]) {
    for (const options of [{}, {method:'HEAD'}, {headers:{'If-None-Match':'"verified"'}}, {headers:{Range:'bytes=0-1'}}]) {
      const result = await read(path, options);
      assert.equal(result.status, 404);
      assert.equal(result.headers.get('Cache-Control'), 'no-store');
    }
  }
  assert.equal((await read(aggregate)).status, 200);
  f.objects.set(key, encode({...policy, blobs:[], paths:[], releases:[id]}));
  advance(5000);
  const media = await read(f.path);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal((await read(aggregate)).status, 404);
});

test('historical media requires the sealed path and content pair before any cached response', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  f.env.PUBLICATION_REVIEW = 'required';
  const key = 'content/reviews/global/revoked.json';
  const policy = {...emptyPolicy('global'), legacyReleases:[id]};
  const index = pairs => {
    const bytes = encode({region:'global', releases:[id], pairs:Object.fromEntries(pairs.map(p => [p, 1]))});
    const digest = hash(bytes);
    const name = `content/reviews/global/legacy-media/${digest}.json`;
    f.objects.set(name, bytes);
    f.objects.set(key, encode({...policy, legacyMediaSha256:digest}));
    advance(5000);
    return name;
  };
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'global',
    manifestSha256:f.descriptor.manifestSha256}));
  const read = options => gateway.fetch(new Request(f.url, options), f.env, cache.ctx);
  const pair = hash(`${f.path}\0${f.entry.sha256}`);
  assert.equal((await read()).status, 200);
  await cache.flush();
  f.objects.set(key, encode(policy));
  advance(5000);
  assert.equal((await read()).status, 404);
  index([hash(`other.webp\0${f.entry.sha256}`), hash(`${f.path}\0${hash('other')}`)]);
  for (const options of [{}, {method:'HEAD'}, {headers:{Range:'bytes=0-1'}}, {headers:{'If-None-Match':'"verified"'}}]) {
    const response = await read(options);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  const name = index([pair]), original = f.objects.get(name);
  f.objects.delete(name);
  assert.equal((await read()).status, 503);
  f.objects.set(name, encode({pairs:[pair]}));
  assert.equal((await read()).status, 503);
  f.objects.set(name, original);
  const allowed = await read();
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  const valid = JSON.parse(f.objects.get(key));
  f.objects.set(key, encode({...valid, blobs:[f.entry.sha256]}));
  advance(5000);
  assert.equal((await read()).status, 404);
  f.objects.set(key, encode({...valid, legacyReleases:[id, 'b'.repeat(24)]}));
  advance(5000);
  assert.equal((await read()).status, 503);
  f.objects.set(key, encode({...emptyPolicy('global'), releases:[id]}));
  advance(5000);
  assert.equal((await read()).status, 200);
});

test('invalid revocation records fail closed and are never cached', async () => {
  const f = sharedFixture(), key = 'content/reviews/jp/revoked.json';
  f.env.PUBLICATION_REVIEW = 'required';
  f.objects.set(`content/access/${id}.json`, encode({schemaVersion:1, releaseId:id, region:'jp',
    manifestSha256:f.descriptor.manifestSha256}));
  const policy = {schemaVersion:1, region:'jp', updatedAt:1, blobs:[], paths:[], releases:[]};
  for (const patch of [{schemaVersion:2}, {region:'global'}, {updatedAt:null}, {blobs:['bad']}, {paths:['../file']}, {releases:[1]}, {legacyReleases:null}, {legacyReleases:['bad']}, {legacyMediaSha256:1}]) {
    f.objects.set(key, encode({...policy, ...patch}));
    const res = await gateway.fetch(new Request(f.url), f.env);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }
  f.objects.set(key, Buffer.from('invalid json'));
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 503);
  f.objects.delete(key);
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 503);
  f.objects.set(key, encode(policy));
  assert.equal((await gateway.fetch(new Request(f.url), f.env)).status, 200);
});

function chartRelease(f, cache, identifier = id, region = 'global', change = () => {}) {
  const root = '/content/releases/' + identifier + '/';
  const path = 'music-charts/music-chart-11.json';
  const body = encode({notes: [1, 2, 3]});
  const sha = hash(body), key = 'content/charts/' + sha;
  const access = 'content/access/' + identifier + '.json';
  const manifest = {schemaVersion: 1, channel: 'production', root, region, chartStorage: 'sha256-v1', locales: {}};
  for (const locale of ['en', 'zh-CN']) {
    manifest.locales[locale] = {files: {['projection/' + path]: {
      path: locale + '/' + path, bytes: body.length, sha256: sha,
    }}};
  }
  change(manifest, manifest.locales.en.files['projection/' + path]);
  const raw = encode(manifest);
  f.env.PUBLICATION_REVIEW = 'required';
  f.objects.set(key, body);
  f.objects.set(root.slice(1) + 'manifest.json', raw);
  f.objects.set(access, encode({schemaVersion: 1, releaseId: identifier, region, manifestSha256: hash(raw)}));
  const policy = value => f.objects.set('content/reviews/' + region + '/revoked.json',
    encode({...emptyPolicy(region), ...value}));
  const read = (locale = 'en', options = {}) => gateway.fetch(
    new Request('https://example.org' + root + locale + '/' + path, options), f.env, cache.ctx);
  return {root, path, body, key, access, policy, read};
}

test('24 cold bilingual chart GETs share one permission, policy, manifest, body and cache fill', async t => {
  const cache = edgeCache(t), f = sharedFixture();
  const {read, body, key, root, access} = chartRelease(f, cache);
  const writes = t.mock.method(caches.default, 'put');
  const batch = () => Promise.all(Array.from({length: 24}, (_, i) => read(i % 2 ? 'en' : 'zh-CN')));
  for (const status of ['MISS', 'HIT']) {
    for (const response of await batch()) {
      assert.equal(response.headers.get('X-Content-Cache'), status);
      assert.equal(response.headers.get('Content-Type'), 'application/json');
      assert.equal(response.headers.get('Cache-Control'), 'private, no-cache, must-revalidate');
      assert.equal(response.headers.get('CDN-Cache-Control'), 'no-store');
      assert.equal(await response.text(), body.toString());
    }
    await cache.flush();
    assert.deepEqual(f.calls.map(([name]) => name), [
      access, 'content/reviews/global/revoked.json', root.slice(1) + 'manifest.json', key,
    ]);
    assert.equal(writes.mock.callCount(), 1);
  }
  const other = chartRelease(f, cache, 'b'.repeat(24), 'jp');
  assert.equal((await other.read()).headers.get('X-Content-Cache'), 'HIT');
  assert.equal(f.calls.length, 7);
  assert.equal(f.calls.filter(([name]) => name === key).length, 1);
});

test('charts revalidate on cold and cached HEAD, Range and 304 even after 14 days', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  const {read, body} = chartRelease(f, cache, id, 'global', (_, row) => {row.firstPublishedAt = 1;});
  for (const status of ['MISS', 'HIT']) {
    const head = await read('en', {method: 'HEAD'});
    const range = await read('en', {headers: {Range: 'bytes=1-3'}});
    const conditional = await read('en', {headers: {'If-None-Match': '"verified"'}});
    for (const r of [head, range, conditional]) {
      assert.equal(r.headers.get('X-Content-Cache'), status);
      assert.equal(r.headers.get('Cache-Control'), 'private, no-cache, must-revalidate');
      assert.equal(r.headers.get('CDN-Cache-Control'), 'no-store');
      assert.equal(r.headers.get('ETag'), '"verified"');
    }
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), String(body.length));
    assert.equal(await head.text(), '');
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('Content-Range'), 'bytes 1-3/' + body.length);
    assert.equal(await range.text(), body.toString().slice(1, 4));
    assert.equal(conditional.status, 304);
    assert.equal(await conditional.text(), '');
    await cache.flush();
    if (status === 'MISS') {
      assert.equal(cache.entries.size, 0);
      assert.equal((await read()).status, 200);
      await cache.flush();
      advance(15 * 86400_000);
    }
  }
});

test('cold chart ranges and HEAD share one full verification and never cache a partial response', async t => {
  const cache = edgeCache(t), f = sharedFixture();
  const {read, body, key} = chartRelease(f, cache);
  const ranges = [['1-3', 1, 4], ['3-', 3, body.length], ['-2', body.length - 2, body.length],
    ['2-999', 2, body.length]];
  const [head, invalid, conditional, ...parts] = await Promise.all([
    read('en', {method:'HEAD', headers:{Range:'bytes=1-3'}}),
    read('en', {headers:{Range:'bytes=999-'}}),
    read('en', {headers:{Range:'bytes=999-', 'If-None-Match':'"verified"'}}),
    ...ranges.map(([range]) => read('zh-CN', {headers:{Range:'bytes=' + range}})),
  ]);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(body.length));
  assert.equal(await head.text(), '');
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('Content-Range'), 'bytes */' + body.length);
  assert.equal(invalid.headers.get('Cache-Control'), 'no-store');
  assert.equal(conditional.status, 304);
  assert.equal(conditional.headers.get('Content-Range'), null);
  for (const [index, response] of parts.entries()) {
    const [, start, end] = ranges[index];
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${end - 1}/${body.length}`);
    assert.equal(response.headers.get('Content-Length'), String(end - start));
    assert.equal(await response.text(), body.subarray(start, end).toString());
  }
  await cache.flush();
  assert.deepEqual(f.calls.filter(([name]) => name === key), [[key, 'get']]);
  assert.equal(cache.entries.size, 0);
});

test('chart cache never grants access across releases, locales, withdrawals or regions', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  const old = chartRelease(f, cache);
  const jp = chartRelease(f, cache, 'b'.repeat(24), 'jp');
  const next = chartRelease(f, cache, 'c'.repeat(24));
  const access = f.objects.get(next.access);
  f.objects.delete(next.access);
  assert.equal((await old.read()).status, 200);
  await cache.flush();
  const matches = t.mock.method(caches.default, 'match');
  const denied = async read => {
    const count = matches.mock.callCount();
    for (const options of [{}, {method: 'HEAD'}, {headers: {Range: 'bytes=1-3'}}, {headers: {'If-None-Match': '"verified"'}}]) {
      const response = await read('en', options);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
    assert.equal(matches.mock.callCount(), count);
  };
  await denied(next.read);
  old.policy({paths: ['en/' + old.path]});
  advance(4999);
  assert.equal((await old.read()).status, 200);
  advance(1);
  await denied(old.read);
  assert.equal((await old.read('zh-CN')).status, 200);
  assert.equal((await jp.read()).status, 200);
  f.objects.set(next.access, access);
  await denied(next.read);
  old.policy({releases: [id]});
  advance(5000);
  assert.equal((await next.read()).headers.get('X-Content-Cache'), 'HIT');
  await denied(old.read);
  assert.equal((await old.read('zh-CN')).status, 404);
  f.objects.delete(next.access);
  advance(60_000);
  await denied(next.read);
  assert.equal((await jp.read()).status, 200);
  assert.equal(f.calls.filter(([name]) => name === old.key).length, 1);
});

test('reapproval leaves older chart permissions denied only on the withdrawn path and region', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  const older = chartRelease(f, cache);
  const jp = chartRelease(f, cache, 'b'.repeat(24), 'jp');
  const approved = chartRelease(f, cache, 'c'.repeat(24));
  const path = 'en/' + older.path;
  assert.equal((await older.read()).status, 200);
  await cache.flush();
  const permission = JSON.parse(f.objects.get(approved.access));
  f.objects.set(approved.access, encode({...permission, chartRevision: 1}));
  older.policy({chartRevisions: {[path]: 1}});
  advance(5000);
  assert.equal((await approved.read()).headers.get('X-Content-Cache'), 'HIT');
  assert.equal((await older.read('zh-CN')).status, 200);
  assert.equal((await jp.read()).status, 200);
  const matches = t.mock.method(caches.default, 'match');
  const denied = await older.read();
  assert.equal(denied.status, 404);
  assert.equal(denied.headers.get('Cache-Control'), 'no-store');
  older.policy({chartRevisions: {[path]: 2}});
  advance(5000);
  assert.equal((await approved.read()).status, 404);
  assert.equal(matches.mock.callCount(), 0);
  assert.equal(f.calls.filter(([name]) => name === older.key).length, 1);
});

test('malformed chart revision records fail closed before cache lookup', async t => {
  const cache = edgeCache(t);
  const matches = t.mock.method(caches.default, 'match');
  for (const revisions of [null, [], {bad: 1}, {'en/music-charts/music-chart-11.json': '2'}, {}]) {
    const f = sharedFixture(), chart = chartRelease(f, cache);
    chart.policy({chartRevisions: revisions});
    if (revisions && !Array.isArray(revisions) && !Object.keys(revisions).length) {
      f.objects.set(chart.access, encode({...JSON.parse(f.objects.get(chart.access)), chartRevision: null}));
    }
    const response = await chart.read();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  assert.equal(matches.mock.callCount(), 0);
});

test('chart failures do not fall back to direct keys, unverified bytes or cached grants', async t => {
  const cache = edgeCache(t);
  for (const [status, change] of [
    [404, m => {m.locales.en.files = {};}],
    [503, m => {m.region = 'jp';}],
    [503, m => {m.root = '/content/releases/' + 'b'.repeat(24) + '/';}],
    [503, m => {m.chartStorage = 'unknown';}],
    [503, (_, r) => {r.path = r.path.replace('en/', 'zh-CN/');}],
    [503, (_, r) => {r.sha256 = r.sha256.slice(0, 24);}],
    [503, (_, r) => {r.bytes++;}],
  ]) {
    const f = sharedFixture(), chart = chartRelease(f, cache, id, 'global', change);
    const direct = chart.root.slice(1) + 'en/' + chart.path;
    f.objects.set(direct, chart.body);
    const response = await chart.read();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.ok(!f.calls.some(([name]) => name === direct));
  }
  const f = sharedFixture(), chart = chartRelease(f, cache);
  assert.equal(contentKey('/' + chart.key), null);
  f.env.PUBLICATION_REVIEW = 'disabled';
  const grant = f.objects.get(chart.access);
  f.objects.delete(chart.access);
  assert.equal((await chart.read()).status, 404);
  f.objects.set(chart.access, grant);
  const path = chart.root.slice(1) + 'manifest.json', raw = f.objects.get(path);
  f.objects.set(path, encode({}));
  assert.equal((await chart.read()).status, 503);
  f.objects.set(path, raw);
  f.objects.delete(chart.key);
  assert.equal((await chart.read()).status, 404);
  f.objects.set(chart.key, Buffer.alloc(chart.body.length));
  const failed = await Promise.all(Array.from({length: 12}, () => chart.read()));
  assert.ok(failed.every(r => r.status === 503 && r.headers.get('Cache-Control') === 'no-store'));
  assert.equal(f.calls.filter(([key]) => key === chart.key).length, 2);
  for (const options of [{method: 'HEAD'}, {headers: {Range: 'bytes=1-3'}}, {method:'HEAD', headers:{'If-None-Match':'"verified"'}}]) {
    const failure = await chart.read('en', options);
    assert.equal(failure.status, 503);
    assert.equal(failure.headers.get('Cache-Control'), 'no-store');
    assert.equal(await failure.text(), '');
  }
  assert.equal(cache.entries.size, 0);
  f.objects.set(chart.key, chart.body);
  assert.equal((await chart.read()).status, 200);
  await cache.flush();
});

test('a chart can use the manifest verified for an image but only under its own grant', async t => {
  const advance = clock(t), cache = edgeCache(t), f = sharedFixture();
  const {read, root, access} = chartRelease(f, cache);
  const manifestKey = root.slice(1) + 'manifest.json';
  f.descriptor.manifestSha256 = hash(f.objects.get(manifestKey));
  f.objects.set(f.descriptorKey, encode(f.descriptor));
  assert.equal((await gateway.fetch(new Request(f.url), f.env, cache.ctx)).status, 200);
  assert.equal((await read()).status, 200);
  await cache.flush();
  assert.equal(f.calls.filter(([name]) => name === manifestKey).length, 1);
  advance(60_000);
  f.objects.set(access, encode({schemaVersion: 1, releaseId: id, region: 'global', manifestSha256: '0'.repeat(64)}));
  const denied = await read();
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get('Cache-Control'), 'no-store');
});
