import {parseRevoked, reviewControl} from './revoked.mjs';

// Rendered release directories and their payloads belong to the region that produced the pair.
const denied = (status = 404) => new Response(null, {status, headers: {'Cache-Control':'no-store'}});
const noStore = response => {
  const safe = new Response(response.body, response);
  safe.headers.set('Cache-Control', 'no-store');
  return safe;
};

// Short in-process cache for revocation reads, isolated per CONTENT binding and region.
const POLICY_TTL_MS = 5_000;

async function readPolicy(bucket, region) {
  const object = await bucket.get(`content/reviews/${region}/revoked.json`);
  if (!object) throw Error('Missing revocation policy');
  return parseRevoked(await object.json(), region).releases;
}

export default {
  async fetch(request, env, ctx) {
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
        const policies = await Promise.all(regions.map(region =>
          reviewControl(env.CONTENT, region, POLICY_TTL_MS, () => readPolicy(env.CONTENT, region), ctx)));
        stale = regions.some((region, i) => policies[i].has(env.RENDER_RELEASES[region]));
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
