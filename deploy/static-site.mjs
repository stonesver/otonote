import {parseRevoked} from './revoked.mjs';

// Rendered release directories and their payloads belong to the region that produced the pair.
const denied = (status = 404) => new Response(null, {status, headers: {'Cache-Control':'no-store'}});
const noStore = response => {
  const safe = new Response(response.body, response);
  safe.headers.set('Cache-Control', 'no-store');
  return safe;
};

// Short in-process cache for visibility reads, isolated per CONTENT binding and region.
const VISIBILITY_TTL_MS = 5_000;
const visibilityCache = new WeakMap();

async function readPolicy(bucket, region) {
  const cached = visibilityCache.get(bucket)?.get(region);
  if (cached && cached.expires > Date.now()) return cached;
  const prefix = `content/reviews/${region}/`;
  const [revokedBlob, epochBlob] = await Promise.all([
    bucket.get(prefix + 'revoked.json'), bucket.get(prefix + 'visibility.json'),
  ]);
  const revoked = revokedBlob ? parseRevoked(await revokedBlob.json(), region) : null;
  const epoch = epochBlob ? (await epochBlob.json()).epoch : null;
  if (epochBlob && (typeof epoch !== 'string' || !/^[a-f0-9]{24}$/.test(epoch))) throw Error('invalid epoch');
  const policy = {epoch, releases: revoked?.releases, expires: Date.now() + VISIBILITY_TTL_MS};
  const byRegion = visibilityCache.get(bucket) ?? new Map();
  visibilityCache.set(bucket, byRegion);
  byRegion.set(region, policy);
  return policy;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!['GET','HEAD'].includes(request.method)) return denied(405);
    if (url.pathname.startsWith('/content/') || url.pathname === '/site-notices.json' ||
        /^\/api\/v1\/(?:player-rankings|arena-rankings)$/.test(url.pathname)) {
      if (url.origin === env.SITE_ORIGIN) return fetch(request);
      const origin = new URL(url.pathname + url.search, env.SITE_ORIGIN);
      const response = await fetch(origin, { method: request.method, redirect: 'manual' });
      if (response.status >= 300 && response.status < 400) return denied();
      return new Response(response.body, { status: response.status, headers: {
        'Content-Type': response.headers.get('Content-Type') || 'application/octet-stream',
        'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex'
      } });
    }
    // Accept normal escaped Unicode routes while rejecting encoded path separators.
    if (/%(?:2f|5c|2e|25)|\\/i.test(url.pathname)) return denied();
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return denied(); }
    if (pathname.includes('//')) return denied();
    const shell = () => env.ASSETS.fetch(new Request(new URL('/__entry/', url), request));
    const render = pathname.startsWith('/rendered/');
    const page = /^\/(global|jp)(?:\/|$)/.test(pathname);
    if (page || render) {
      let regions;
      if (render) {
        const pair = pathname.split('/')[3];
        regions = Object.entries(env.RENDER_PAIRS ?? {}).filter(([, value]) => value === pair).map(([region]) => region);
        if (!regions.length) return denied();
      } else {
        regions = [pathname.split('/')[1]];
      }
      let stale;
      try {
        const policies = await Promise.all(regions.map(region => readPolicy(env.CONTENT, region)));
        stale = regions.some((region, i) => policies[i].releases?.has(env.RENDER_RELEASES?.[region])
          || policies[i].epoch !== (env.RENDER_EPOCHS?.[region] ?? null));
      } catch { return denied(503); }
      if (stale) return render ? denied() : noStore(await shell());
    }
    // Non-stale asset hits keep the cache headers declared by the deployed `_headers`.
    const response = await env.ASSETS.fetch(request);
    if (response.status !== 404) return response;
    if (page && !url.pathname.split('/').pop().includes('.')) return shell();
    // Only operational/code requests may fall back to the origin after a withdrawal.
    if (!render && !page && url.origin === env.SITE_ORIGIN) return fetch(request);
    return denied();
  }
};
