// Rendered directories and their payloads can contain both editions' library data.
const denied = (status = 404) => new Response(null, {status, headers: {'Cache-Control':'no-store'}});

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
      let epochs;
      try {
        epochs = await Promise.all(['global','jp'].map(async region => {
          const blob = await env.CONTENT.get(`content/reviews/${region}/visibility.json`);
          if (!blob) return null;
          const token = (await blob.json()).epoch;
          if (typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)) throw Error('invalid epoch');
          return token;
        }));
      } catch { return denied(503); }
      const stale = ['global','jp'].some((region,i) => epochs[i] !== (env.RENDER_EPOCHS?.[region] ?? null));
      if (stale) return render ? denied() : shell();
      if (render && epochs.some(Boolean) && !Object.values(env.RENDER_PAIRS).includes(pathname.split('/')[3]))
        return denied();
    }
    const response = await env.ASSETS.fetch(request);
    if (response.status !== 404) {
      if (!page && !render) return response;
      const safe = new Response(response.body, response);
      safe.headers.set('Cache-Control', 'no-store');
      return safe;
    }
    if (page && !url.pathname.split('/').pop().includes('.')) return shell();
    // Only operational/code requests may fall back to the origin after a withdrawal.
    if (!render && !page && url.origin === env.SITE_ORIGIN) return fetch(request);
    return denied();
  }
};
