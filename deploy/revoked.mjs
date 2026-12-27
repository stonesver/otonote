const controls = new WeakMap();
const MAX_CONTROLS = 256;

// Only share the parsed result. The initiating request owns the R2 stream
// and keeps the read alive if its client disconnects while peers are waiting.
export function reviewControl(bucket, key, ttlMs, read, ctx) {
  let cache = controls.get(bucket);
  if (!cache) controls.set(bucket, cache = new Map());
  const now = Date.now();
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    if (now < hit.expiresAt) {
      cache.set(key, hit);
      return hit.value;
    }
  }
  const entry = {expiresAt: now + ttlMs, value: read()};
  if (cache.size >= MAX_CONTROLS) cache.delete(cache.keys().next().value);
  cache.set(key, entry);
  // A late read must never evict or overwrite a newer generation.
  const discard = () => {
    if (cache.get(key) === entry) cache.delete(key);
  };
  const settled = entry.value.then(value => {
    if (value === null) discard();
    else entry.value = value;
  }, discard);
  ctx?.waitUntil(settled);
  return entry.value;
}

// Both Workers validate the entire region policy before caching an authorization decision.
export function parseRevoked(value, region) {
  const list = (entries, accepts) => Array.isArray(entries)
    && entries.every(entry => typeof entry === 'string' && accepts(entry));
  const release = id => /^[0-9a-f]{24}$/.test(id);
  const path = name => /^(?:manifest\.json|(?:en|zh-CN|public|recognition)\/[A-Za-z0-9_./()-]+)$/.test(name)
    && !/\.(?:apk|secret|credentials)$/i.test(name)
    && name.split('/').every(part => part && !part.startsWith('.'));
  if (value?.schemaVersion !== 1 || value.region !== region
      || !Number.isSafeInteger(value.updatedAt) || value.updatedAt <= 0
      || !list(value.blobs, sha => /^[0-9a-f]{64}$/.test(sha))
      || !list(value.paths, path)
      || !list(value.releases, release)
      || (value.legacyMediaSha256 !== undefined && (typeof value.legacyMediaSha256 !== 'string'
          || !/^[0-9a-f]{64}$/.test(value.legacyMediaSha256)))
      || (value.legacyReleases !== undefined && !list(value.legacyReleases, release))) {
    throw Error('Invalid revocation policy');
  }
  const {chartRevisions = {}} = value;
  if (!chartRevisions || typeof chartRevisions !== 'object' || Array.isArray(chartRevisions)
      || !Object.entries(chartRevisions).every(([name, revision]) =>
        /^(en|zh-CN)\/music-charts\/music-chart-[0-9]+\.json$/.test(name)
        && Number.isSafeInteger(revision) && revision > 0))
    throw Error('Invalid chart revocations');
  return {blobs: new Set(value.blobs), paths: new Set(value.paths), chartRevisions,
    releases: new Set([...value.releases, ...(value.legacyReleases ?? [])]),
    legacyReleases: new Set(value.legacyReleases), legacyMediaSha256: value.legacyMediaSha256};
}
