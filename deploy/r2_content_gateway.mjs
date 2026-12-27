import {parseRevoked, reviewControl} from './revoked.mjs';

/** Serve only public content keys from a private R2 bucket on /content/*. */
const release = /^\/content\/releases\/([a-f0-9]{24})\/([A-Za-z0-9_./()\-]+)$/;
const chartPath = /^(en|zh-CN)\/(music-charts\/music-chart-[0-9]+\.json)$/;
const staticAsset = /^\/content\/static\/([a-f0-9]{24})\/([A-Za-z0-9_./()\-]+)$/;
const pointer = new Map([
  ['/content/current.json', 'content/current.json'],
  ['/content/global/current.json', 'content/current.json'],
  ['/content/jp/current.json', 'content/jp/current.json'],
]);

export function contentKey(pathname) {
  if (pointer.has(pathname)) return {key: pointer.get(pathname), mutable: true};
  const staticMatch = staticAsset.exec(pathname);
  const match = staticMatch ?? release.exec(pathname);
  if (!match) return null;
  const parts = match[2].split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))
      || /\.(?:apk|secret|credentials)$/i.test(pathname)) return null;
  if (staticMatch ? parts[0] !== 'public' || parts.length < 2
    : !['manifest.json', 'en', 'zh-CN', 'public', 'recognition'].includes(parts[0])
      || (parts[0] === 'manifest.json' && parts.length !== 1)) return null;
  return {key: pathname.slice(1), mutable: false};
}

const SHA256 = /^[a-f0-9]{64}$/;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const MAX_CONTROL_BYTES = 4 * 1024 * 1024;
const MAX_CHART_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const bucketCaches = new WeakMap();
const MAX_LOOKUP_BYTES = 1024 * 1024;
const MAX_LOOKUPS = 4096;
const IMMUTABLE_AGE_SECONDS = 14 * 86400;
const ACCESS_CACHE_TTL_MS = 60_000;
const POLICY_CACHE_TTL_MS = 5_000;
const SHARED_LAYOUT_V2 = 'shared-media-v2';
const SHARED_LAYOUTS = ['shared-media-v1', SHARED_LAYOUT_V2];
const utf8 = new TextEncoder();

async function hash(bytes) {
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(result)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function cacheFor(bucket) {
  if (!bucketCaches.has(bucket)) bucketCaches.set(bucket, {
    entries: new Map(), bytes: 0, lookups: new Map(), lookupBytes: 0, pending: new Map(),
  });
  return bucketCaches.get(bucket);
}

function remember(cache, key, value, bytes) {
  // Concurrent cold requests may finish loading the same immutable control.
  // Replacing its value must replace its byte charge as well.
  const previous = cache.entries.get(key);
  if (previous) {
    cache.bytes -= previous.bytes;
    cache.entries.delete(key);
  }
  while (cache.entries.size >= 64 || cache.bytes + bytes > MAX_CACHE_BYTES) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) return value;
    cache.bytes -= cache.entries.get(oldest).bytes;
    cache.entries.delete(oldest);
  }
  cache.entries.set(key, {value, bytes});
  cache.bytes += bytes;
  return value;
}

function rememberLookup(cache, key, value) {
  const bytes = utf8.encode(key).byteLength + utf8.encode(JSON.stringify(value)).byteLength;
  if (bytes > MAX_LOOKUP_BYTES) return value;
  const previous = cache.lookups.get(key);
  if (previous) { cache.lookupBytes -= previous.bytes; cache.lookups.delete(key); }
  while (cache.lookups.size >= MAX_LOOKUPS || cache.lookupBytes + bytes > MAX_LOOKUP_BYTES) {
    const oldest = cache.lookups.keys().next().value;
    cache.lookupBytes -= cache.lookups.get(oldest).bytes;
    cache.lookups.delete(oldest);
  }
  cache.lookups.set(key, {value, bytes});
  cache.lookupBytes += bytes;
  return value;
}

async function control(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  return readBytes(object, MAX_CONTROL_BYTES);
}

async function readBytes(object, limit) {
  if (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > limit) {
    await object.body?.cancel();
    throw Error('Oversized storage control object');
  }
  const reader = object.body.getReader();
  const bytes = new Uint8Array(object.size);
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      if (size + value.byteLength > object.size) throw Error('Oversized storage object');
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  if (size !== object.size) throw Error('Truncated storage control object');
  return bytes;
}

function cachedControl(bucket, key, ttlMs, {parse, ctx}) {
  return reviewControl(bucket, key, ttlMs, async () => {
    const bytes = await control(bucket, key);
    return bytes === null ? null : parse(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
  }, ctx);
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function staticManifest(bucket, id) {
  const key = `content/static/${id}/manifest.json`;
  const cache = cacheFor(bucket);
  const stored = cache.entries.get(key);
  if (stored) return stored.value;

  const accessBytes = await control(bucket, `content/access/static/${id}.json`);
  if (accessBytes === null) return null;
  const decode = new TextDecoder('utf-8', {fatal: true});
  const access = JSON.parse(decode.decode(accessBytes));
  if (!record(access) || access.schemaVersion !== 1 || access.kind !== 'static-asset' || access.releaseId !== id
      || typeof access.manifestSha256 !== 'string' || !SHA256.test(access.manifestSha256))
    throw Error('Invalid static asset permission');

  const bytes = await control(bucket, key);
  if (bytes === null || await hash(bytes) !== access.manifestSha256)
    throw Error('Missing or invalid static asset manifest');
  const manifest = JSON.parse(decode.decode(bytes));
  if (!record(manifest) || manifest.schemaVersion !== 1 || !record(manifest.files))
    throw Error('Invalid static asset manifest');
  // A published static permission and its authenticated manifest are immutable.
  return remember(cache, key, manifest, accessBytes.byteLength + bytes.byteLength);
}

function sharedPath(path) {
  return path.startsWith('public/');
}

// The first request owns the R2 streams through validation. Peers share only
// validated data, never streams. Discard the read even on absence or failure.
function coalesce(cache, key, ctx, load) {
  const stored = cache.entries.get(key);
  if (stored) return stored.value;
  const pending = cache.pending.get(key);
  if (pending) return pending;
  const read = load();
  cache.pending.set(key, read);
  const clear = () => cache.pending.delete(key);
  const settled = read.then(clear, clear);
  ctx?.waitUntil(settled);
  return read;
}

function releaseManifest(bucket, id, sha, ctx) {
  const path = `content/releases/${id}/manifest.json`;
  const key = `${path}:${sha}`;
  const cache = cacheFor(bucket);
  return coalesce(cache, key, ctx, async () => {
    const bytes = await control(bucket, path);
    if (!bytes || await hash(bytes) !== sha) throw Error('Release manifest mismatch');
    // Media needs only the digest. Parse the manifest on the first chart lookup.
    return remember(cache, key, {bytes}, bytes.byteLength);
  });
}

async function chartObject(bucket, access, match, ctx) {
  const stored = await releaseManifest(bucket, access.releaseId, access.manifestSha256, ctx);
  if (stored.bytes) {
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(stored.bytes));
    if (!record(value) || value.schemaVersion !== 1 || value.root !== `/content/releases/${access.releaseId}/`)
      throw Error('Invalid release manifest');
    stored.manifest = value;
    delete stored.bytes;
  }
  const {manifest} = stored;
  if (manifest.chartStorage === undefined) {
    const {region = 'global'} = manifest;
    if (region !== access.region) throw Error('Wrong chart region');
    return null; // Original direct layout.
  }
  const files = manifest.locales?.[match[1]]?.files;
  if (manifest.chartStorage !== 'sha256-v1' || manifest.region !== access.region
      || manifest.channel !== 'production' || !record(files)) throw Error('Invalid chart manifest');
  const name = 'projection/' + match[2];
  if (!Object.hasOwn(files, name)) return {missing: true};
  const entry = files[name];
  if (!record(entry) || entry.path !== match[0] || typeof entry.sha256 !== 'string'
      || !SHA256.test(entry.sha256) || !Number.isSafeInteger(entry.bytes)
      || entry.bytes <= 0 || entry.bytes > MAX_CHART_BYTES) throw Error('Invalid chart record');
  return {key: `content/charts/${entry.sha256}`, sha256: entry.sha256, bytes: entry.bytes};
}

function chartBody(bucket, chart, ctx) {
  const key = `${chart.key}:${chart.bytes}`;
  return coalesce(cacheFor(bucket), key, ctx, async () => {
    const object = await bucket.get(chart.key);
    if (!object) return null;
    const bytes = await readBytes(object, chart.bytes);
    if (bytes.length !== chart.bytes || await hash(bytes) !== chart.sha256) throw Error('Invalid chart bytes');
    return {bytes, size: bytes.length, httpEtag: object.httpEtag};
  });
}

// R2 custom metadata cannot authenticate a slice. Slice the verified body instead.
function chartRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !(match[1] || match[2])) return null; // Ignore unsupported or multipart ranges.
  const [, start, end] = match;
  const offset = start ? Number(start) : Math.max(0, size - Number(end));
  const limit = start && end ? Math.min(size, Number(end) + 1) : size;
  return {offset, length: limit - offset};
}

async function sharedObject(bucket, id, path, ctx) {
  const cache = cacheFor(bucket);
  // Only positive, authenticated immutable mappings enter this bounded LRU.
  // Keep hot paths after a large shard is evicted; still HEAD/GET and verify
  // the blob identity below on every request. Bucket and release are isolated.
  const lookupKey = `${id}/${path}`;
  const hit = cache.lookups.get(lookupKey);
  if (hit) {
    cache.lookups.delete(lookupKey);
    cache.lookups.set(lookupKey, hit);
    return hit.value;
  }
  const descriptorKey = `content/storage/${id}/descriptor.json`;
  const descriptor = await coalesce(cache, descriptorKey, ctx, async () => {
    const bytes = await control(bucket, descriptorKey);
    // Never cache absence: a release may be in the middle of publication.
    if (bytes === null) return null;
    const descriptor = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    if (!record(descriptor) || descriptor.schemaVersion !== 1 || !SHARED_LAYOUTS.includes(descriptor.layout)
        || descriptor.releaseId !== id || (typeof descriptor.manifestSha256 !== 'string' || !SHA256.test(descriptor.manifestSha256))
        || (typeof descriptor.inventorySha256 !== 'string' || !SHA256.test(descriptor.inventorySha256)) || !record(descriptor.shards)
        || Object.keys(descriptor.shards).length > 16) throw Error('Invalid storage descriptor');
    for (const [name, shard] of Object.entries(descriptor.shards)) {
      if (!/^[a-f0-9]$/.test(name) || !record(shard) || Object.keys(shard).sort().join(',') !== 'bytes,sha256'
          || typeof shard.sha256 !== 'string' || !SHA256.test(shard.sha256)
          || !Number.isSafeInteger(shard.bytes) || shard.bytes <= 0 || shard.bytes > MAX_CONTROL_BYTES)
        throw Error('Invalid storage shard record');
    }
    await releaseManifest(bucket, id, descriptor.manifestSha256, ctx);
    return remember(cache, descriptorKey, descriptor, bytes.byteLength);
  });
  if (!descriptor) return null;
  const prefix = (await hash(utf8.encode(path)))[0];
  const expected = descriptor.shards[prefix];
  if (!expected) return {missing: true};
  const shardKey = `content/storage/${id}/${prefix}.json`;
  const shard = await coalesce(cache, shardKey, ctx, async () => {
    const bytes = await control(bucket, shardKey);
    if (bytes === null || bytes.byteLength !== expected.bytes || await hash(bytes) !== expected.sha256)
      throw Error('Missing or invalid storage shard');
    const shard = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    if (!record(shard) || shard.schemaVersion !== 1 || shard.releaseId !== id || !record(shard.files)
        || Object.keys(shard.files).length > 100000) throw Error('Invalid storage shard');
    return remember(cache, shardKey, shard, bytes.byteLength);
  });
  if (!Object.hasOwn(shard.files, path)) return {missing: true};
  const entry = shard.files[path];
  // The bounded control body and its release identity/SHA were verified above.
  // Validate only this lookup, including cache hits: walking every unrelated
  // record in a large shard spends CPU on media this request will never read.
  const hasPublicationTime = record(entry) && Object.hasOwn(entry, 'firstPublishedAt');
  const entryFields = hasPublicationTime ? 'bytes,contentType,etag,firstPublishedAt,sha256' : 'bytes,contentType,etag,sha256';
  if (!sharedPath(path) || !contentKey(`/content/releases/${id}/${path}`) || !record(entry)
      || Object.keys(entry).sort().join(',') !== entryFields
      || (hasPublicationTime && (descriptor.layout !== SHARED_LAYOUT_V2
        || !Number.isSafeInteger(entry.firstPublishedAt) || entry.firstPublishedAt <= 0))
      || typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
      || typeof entry.etag !== 'string' || !/^"[A-Za-z0-9-]{1,128}"$/.test(entry.etag)
      || typeof entry.contentType !== 'string' || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(entry.contentType))
    throw Error('Invalid shared media entry');
  return rememberLookup(cache, lookupKey, {...entry, key: `content/blobs/${entry.sha256}`});
}

// Historical snapshots may use only the exact paths and bytes approved at cutover.
async function historicalMedia(bucket, region, policy, path, shared, ctx) {
  const digest = policy.legacyMediaSha256;
  if (!digest) return null;
  const key = `content/reviews/${region}/legacy-media/${digest}.json`;
  const cache = cacheFor(bucket);
  const index = await coalesce(cache, key, ctx, async () => {
    const raw = await control(bucket, key);
    if (!raw || await hash(raw) !== digest) throw Error('Invalid historical media index');
    const index = JSON.parse(new TextDecoder().decode(raw));
    if (index.region !== region || !record(index.pairs) || !Array.isArray(index.releases))
      throw Error('Invalid historical media index');
    return remember(cache, key, index, raw.byteLength);
  });
  if (index.releases.length !== policy.legacyReleases.size
      || !index.releases.every(id => policy.legacyReleases.has(id))) throw Error('Historical media scope changed');
  const pair = await hash(utf8.encode(`${path}\0${shared.sha256}`));
  if (!Object.hasOwn(index.pairs, pair)) return null;
  // A historical descriptor can predate publication timestamps.
  return {...shared, firstPublishedAt: index.pairs[pair] ?? undefined};
}

export default {
  async fetch(request, env, ctx) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, {status: 405, headers: {'Allow': 'GET, HEAD', 'Cache-Control': 'no-store'}});
    }
    const url = new URL(request.url);
    if (url.search || url.hash || /%(?:2f|5c|2e)/i.test(url.pathname)) {
      return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    }
    const allowed = contentKey(url.pathname);
    if (!allowed) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    let shared = null;
    let chart = null;
    const match = release.exec(url.pathname);
    const staticMatch = staticAsset.exec(url.pathname);
    const chartMatch = match && chartPath.exec(match[2]);
    const reviewed = !staticMatch && (env.PUBLICATION_REVIEW !== 'disabled' || !!chartMatch);
    try {
      if (staticMatch) {
        const manifest = await staticManifest(env.CONTENT, staticMatch[1]);
        if (!manifest || !Object.hasOwn(manifest.files, staticMatch[2]))
          return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
      }
      if (match && reviewed) {
        const access = await cachedControl(env.CONTENT, `content/access/${match[1]}.json`, ACCESS_CACHE_TTL_MS, {
          ctx,
          parse(value) {
            if (!record(value) || value.schemaVersion !== 1 || value.releaseId !== match[1]
                || !['global', 'jp'].includes(value.region)
                || typeof value.manifestSha256 !== 'string' || !SHA256.test(value.manifestSha256))
              throw Error('Invalid publication permission');
            const {chartRevision = 0} = value;
            if (!Number.isSafeInteger(chartRevision) || chartRevision < 0) throw Error('Invalid chart permission');
            return {releaseId: value.releaseId, region: value.region, manifestSha256: value.manifestSha256, chartRevision};
          },
        });
        if (access === null) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
        const {region} = access;
        const revoked = await cachedControl(env.CONTENT, `content/reviews/${region}/revoked.json`, POLICY_CACHE_TTL_MS, {
          ctx, parse: value => parseRevoked(value, region),
        });
        if (!revoked) throw Error('Missing revocation policy');
        if (sharedPath(match[2])) shared = await sharedObject(env.CONTENT, match[1], match[2], ctx);
        if (shared?.sha256) {
          if (revoked.blobs.has(shared.sha256))
            return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
          if (revoked.legacyReleases.has(match[1])) {
            shared = await historicalMedia(env.CONTENT, region, revoked, match[2], shared, ctx);
            if (!shared) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
          }
        } else if (revoked.releases.has(match[1]) || revoked.paths.has(match[2])
            || (chartMatch && access.chartRevision < (revoked.chartRevisions[match[2]] ?? 0))) {
          return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
        }
        if (chartMatch) chart = await chartObject(env.CONTENT, access, chartMatch, ctx);
      }
      if (match && env.PUBLICATION_REVIEW === 'disabled' && sharedPath(match[2]))
        shared = await sharedObject(env.CONTENT, match[1], match[2], ctx);
    } catch {
      return new Response(null, {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
    if (shared?.missing || chart?.missing) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    const objectKey = chart?.key ?? shared?.key ?? allowed.key;
    // Consult the body cache after the applicable permission check.
    const cache = !allowed.mutable && ctx && globalThis.caches?.default;
    const cacheURL = new URL(`/__reviewed_content_cache/v1/${objectKey}`, url.origin);
    if (shared) cacheURL.searchParams.set('type', shared.contentType);
    if (chart) cacheURL.searchParams.set('bytes', chart.bytes);
    const cacheHeaders = new Headers();
    for (const name of ['Range', 'If-None-Match']) {
      if (request.headers.has(name) && (name !== 'Range' || request.method === 'GET'))
        cacheHeaders.set(name, request.headers.get(name));
    }
    const cacheRequest = new Request(cacheURL, {headers: cacheHeaders});
    const firstPublishedAt = shared?.firstPublishedAt;
    const isStableMedia = reviewed && firstPublishedAt !== undefined
      && Math.floor(Date.now() / 1000) - firstPublishedAt >= IMMUTABLE_AGE_SECONDS;
    const browserCache = allowed.mutable ? 'no-store'
      : !reviewed || isStableMedia ? IMMUTABLE_CACHE
      : 'private, no-cache, must-revalidate';
    const deliver = async (response, cacheStatus) => {
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', browserCache);
      if (staticMatch || isStableMedia) headers.delete('CDN-Cache-Control');
      else if (reviewed) headers.set('CDN-Cache-Control', 'no-store');
      if (cacheStatus) headers.set('X-Content-Cache', cacheStatus);
      if (request.method === 'HEAD') {
        await response.body?.cancel();
        return new Response(null, {status: response.status, headers});
      }
      return new Response(response.body, {status: response.status, headers});
    };
    if (cache) {
      const hit = await cache.match(cacheRequest).catch(() => undefined);
      if (hit) return deliver(hit, 'HIT');
    }
    const requestedRange = !allowed.mutable && request.headers.has('range') && request.method === 'GET';
    let object;
    try {
      if (chart) object = await chartBody(env.CONTENT, chart, ctx);
      else if (request.method === 'HEAD') object = await env.CONTENT.head(objectKey);
      else object = await env.CONTENT.get(objectKey, requestedRange ? {range: request.headers} : undefined);
    } catch {
      return new Response(null, {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
    if (!object) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    if (shared && (object.size !== shared.bytes || object.httpEtag !== shared.etag)) {
      await object.body?.cancel();
      return new Response(null, {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
    const headers = new Headers();
    if (chart) headers.set('Content-Type', 'application/json');
    else object.writeHttpMetadata(headers);
    if (shared) headers.set('Content-Type', shared.contentType);
    headers.set('ETag', object.httpEtag);
    headers.set('Cache-Control', IMMUTABLE_CACHE);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');
    if (!allowed.mutable && request.headers.get('If-None-Match')?.split(',')
      .some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === object.httpEtag)) {
      await object.body?.cancel();
      headers.delete('Content-Length');
      headers.delete('Content-Range');
      return deliver(new Response(null, {status: 304, headers}), 'MISS');
    }
    // R2 may report the full returned span even for an ordinary GET. Only a
    // client range request can turn that metadata into an HTTP 206 response.
    const range = requestedRange && (chart ? chartRange(request.headers.get('Range'), object.size) : object.range);
    let body = chart ? object.bytes : object.body;
    if (range) {
      const {offset, length} = range;
      if (chart) {
        if (length <= 0) return new Response(null, {status: 416, headers: {
          'Content-Range': `bytes */${object.size}`, 'Cache-Control': 'no-store',
        }});
        body = body.subarray(offset, offset + length);
      }
      headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
      headers.set('Content-Length', String(length));
    } else {
      headers.set('Content-Length', String(object.size));
    }
    const response = new Response(request.method === 'HEAD' ? null : body,
      {status: range ? 206 : 200, headers});
    // Cache API accepts full GET responses, never HEAD bodies or partial 206s.
    if (cache && request.method === 'GET' && !requestedRange && !object.caching) {
      if (chart) object.caching = true;
      ctx.waitUntil(cache.put(new Request(cacheURL), response.clone()).catch(error => {
        console.warn('Content cache write failed', {name: error.name});
      }));
    }
    return deliver(response, cache ? 'MISS' : null);
  },
};
