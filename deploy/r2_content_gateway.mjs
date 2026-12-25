import {parseRevoked, reviewControl} from './revoked.mjs';

/** Serve only public content keys from a private R2 bucket on /content/*. */
const release = /^\/content\/releases\/([a-f0-9]{24})\/([A-Za-z0-9_./()\-]+)$/;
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
  if (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > MAX_CONTROL_BYTES) {
    await object.body?.cancel();
    throw Error('Oversized storage control object');
  }
  const reader = object.body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CONTROL_BYTES) throw Error('Oversized storage control object');
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
  if (size !== object.size) throw Error('Truncated storage control object');
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}

function cachedControl(bucket, key, ttlMs, {parse, cacheMissing, ctx}) {
  return reviewControl(bucket, key, ttlMs, async () => {
    const bytes = await control(bucket, key);
    return bytes === null ? null : parse(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
  }, ctx, cacheMissing);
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
// the parsed index. Discard the in-flight read even on absence or failure.
function mediaIndex(cache, key, ctx, load) {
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
  const descriptor = await mediaIndex(cache, descriptorKey, ctx, async () => {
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
    const manifest = await control(bucket, `content/releases/${id}/manifest.json`);
    if (manifest === null || await hash(manifest) !== descriptor.manifestSha256)
      throw Error('Storage descriptor does not match release manifest');
    return remember(cache, descriptorKey, descriptor, bytes.byteLength);
  });
  if (!descriptor) return null;
  const prefix = (await hash(utf8.encode(path)))[0];
  const expected = descriptor.shards[prefix];
  if (!expected) return {missing: true};
  const shardKey = `content/storage/${id}/${prefix}.json`;
  const shard = await mediaIndex(cache, shardKey, ctx, async () => {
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
    let reviewedChartKey;
    const match = release.exec(url.pathname);
    const staticMatch = staticAsset.exec(url.pathname);
    try {
      if (staticMatch) {
        const manifest = await staticManifest(env.CONTENT, staticMatch[1]);
        if (!manifest || !Object.hasOwn(manifest.files, staticMatch[2]))
          return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
      }
      if (match && env.PUBLICATION_REVIEW !== 'disabled') {
        const access = await cachedControl(env.CONTENT, `content/access/${match[1]}.json`, ACCESS_CACHE_TTL_MS, {
          ctx,
          parse(value) {
            if (!record(value) || value.schemaVersion !== 1 || value.releaseId !== match[1]
                || !['global', 'jp'].includes(value.region)
                || typeof value.manifestSha256 !== 'string' || !SHA256.test(value.manifestSha256)
                || (value.epoch != null && (typeof value.epoch !== 'string' || !/^[a-f0-9]{24}$/.test(value.epoch))))
              throw Error('Invalid publication permission');
            return {region: value.region, epoch: value.epoch ?? null};
          },
        });
        if (access === null) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
        const [revoked, visibility] = await Promise.all([
          cachedControl(env.CONTENT, `content/reviews/${access.region}/revoked.json`, POLICY_CACHE_TTL_MS, {
            ctx, cacheMissing: true, parse: value => parseRevoked(value, access.region),
          }),
          cachedControl(env.CONTENT, `content/reviews/${access.region}/visibility.json`, POLICY_CACHE_TTL_MS, {
            ctx, cacheMissing: true,
            parse(value) {
              if (typeof value?.epoch !== 'string' || !/^[a-f0-9]{24}$/.test(value.epoch))
                throw Error('Invalid visibility epoch');
              if (value.previousEpoch != null && (typeof value.previousEpoch !== 'string'
                  || !/^[a-f0-9]{24}$/.test(value.previousEpoch))) throw Error('Invalid previous epoch');
              return value;
            },
          }),
        ]);
        if (sharedPath(match[2])) shared = await sharedObject(env.CONTENT, match[1], match[2], ctx);
        const listed = revoked?.releases.has(match[1]);
        if (shared?.sha256 ? revoked?.blobs.has(shared.sha256) : listed || revoked?.paths.has(match[2]))
          return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
        const epoch = visibility?.epoch ?? null;
        // The precise writer covered the formerly active epoch. Permissions
        // retired by older epoch-only withdrawals still need the legacy check.
        const coveredMedia = revoked?.preciseReleases.has(match[1]) && shared?.sha256
          && visibility?.previousEpoch === access.epoch;
        if (access.epoch !== epoch && !coveredMedia) {
          // Keep old image/audio URLs only for identical bytes that the clean
          // snapshot independently permits. Old aggregate JSON stays closed.
          const old = shared;
          shared = null;
          if (epoch && old?.key) {
            const clean = await sharedObject(env.CONTENT, epoch, match[2], ctx);
            if (old.key === clean?.key) shared = clean;
          }
          if (epoch && /^(?:zh-CN|en)\/music-charts\/music-chart-[0-9]+\.json$/.test(match[2])
              && await env.CONTENT.head(allowed.key)) {
            reviewedChartKey = `content/releases/${epoch}/${match[2]}`;
          }
          if (!shared && !reviewedChartKey) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
        }
      }
      if (match && env.PUBLICATION_REVIEW === 'disabled' && sharedPath(match[2]))
        shared = await sharedObject(env.CONTENT, match[1], match[2], ctx);
    } catch {
      return new Response(null, {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
    if (shared?.missing) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    const objectKey = shared?.key ?? reviewedChartKey ?? allowed.key;
    // Consult the body cache after the applicable permission check.
    // Key by resolved immutable object, so an old chart URL cannot reuse the
    // body from a different clean snapshot. Internal keys are not public routes.
    const cache = !allowed.mutable && ctx && globalThis.caches?.default;
    const cacheURL = new URL(`/__reviewed_content_cache/v1/${objectKey}`, url.origin);
    if (shared) cacheURL.searchParams.set('type', shared.contentType);
    const cacheHeaders = new Headers();
    for (const name of ['Range', 'If-None-Match']) {
      if (request.headers.has(name) && (name !== 'Range' || request.method === 'GET'))
        cacheHeaders.set(name, request.headers.get(name));
    }
    const cacheRequest = new Request(cacheURL, {headers: cacheHeaders});
    const reviewed = !staticMatch && env.PUBLICATION_REVIEW !== 'disabled';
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
    const object = request.method === 'HEAD'
      ? await env.CONTENT.head(objectKey)
      : await env.CONTENT.get(objectKey, requestedRange ? {range: request.headers} : undefined);
    if (!object) return new Response(null, {status: 404, headers: {'Cache-Control': 'no-store'}});
    if (shared && (object.size !== shared.bytes || object.httpEtag !== shared.etag)) {
      await object.body?.cancel();
      return new Response(null, {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    if (shared) headers.set('Content-Type', shared.contentType);
    headers.set('ETag', object.httpEtag);
    headers.set('Cache-Control', IMMUTABLE_CACHE);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');
    // R2 may report the full returned span even for an ordinary GET. Only a
    // client range request can turn that metadata into an HTTP 206 response.
    const partial = requestedRange && object.range;
    if (partial) {
      headers.set('Content-Range', `bytes ${object.range.offset}-${object.range.offset + object.range.length - 1}/${object.size}`);
      headers.set('Content-Length', String(object.range.length));
    } else {
      headers.set('Content-Length', String(object.size));
    }
    if (!allowed.mutable && request.headers.get('If-None-Match')?.split(',')
      .some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === object.httpEtag)) {
      await object.body?.cancel();
      headers.delete('Content-Length');
      headers.delete('Content-Range');
      return deliver(new Response(null, {status: 304, headers}), 'MISS');
    }
    const response = new Response(request.method === 'HEAD' ? null : object.body,
      {status: partial ? 206 : 200, headers});
    // Cache API accepts full GET responses, never HEAD bodies or partial 206s.
    if (cache && request.method === 'GET' && !requestedRange) {
      ctx.waitUntil(cache.put(new Request(cacheURL), response.clone()).catch(error => {
        console.warn('Content cache write failed', {name: error.name});
      }));
    }
    return deliver(response, cache ? 'MISS' : null);
  },
};
