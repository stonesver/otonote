import {renderToString, renderContext} from './astro.mjs';
import {artifact,artifactGlob} from './content.mjs';
import {routeParams} from './routes.mjs';
import {loadStylesheet} from './page-readiness.mjs';

export async function renderPageResource(input, app, context, options = {}) {
  options.signal?.throwIfAborted();
  const url = new URL(input, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith(context.base)) throw new Error('Unsupported page resource');
  const logical = url.pathname.slice(context.base.length).replace(/\/$/, '');
  const endpoint = app.endpoints[logical];
  if (endpoint) return (await import(new URL(endpoint.module, app.root).href)).GET();
  const pattern = logical.startsWith('stories/episodes/') ? 'stories/episodes/[id]' : 'database/details/[...record]';
  const route = app.routes.find(r => r.pattern === pattern);
  const params = route && routeParams(route.pattern, logical);
  if (!params) throw new Error('Unknown page resource');
  const page = await import(new URL(route.module, app.root).href);
  const entry = (await page.getStaticPaths({})).find(p => Object.entries(params).every(([key, value]) => p.params[key] === value));
  if (!entry) return new Response('', {status:404});
  let html = await renderToString(renderContext(url, params, app), page.default, entry.props, {}, false);
  if (context.locale === 'en') html = (await import('../lib/html-localizer.ts')).localizeHtmlWithStats(html, 'en').html;
  options.signal?.throwIfAborted();
  return new Response(html, {headers:{'Content-Type':'text/html; charset=utf-8'}});
}

const teamStyles = new Map();
function prepareTeamAssets(route, app, background) {
  const css = new URL(route.css,app.root).href;
  if (!teamStyles.has(css)) {
    const existing = [...document.querySelectorAll('link[rel=stylesheet]')].find(link=>link.href===css);
    const style = existing ?? loadStylesheet(css,document,20000,'not all').catch(error=>{
      teamStyles.delete(css);
      throw error;
    });
    teamStyles.set(css,style);
  }
  const loaded = new Set([...document.querySelectorAll('link[rel=modulepreload]')].map(link=>link.href));
  const modules = [...route.teamModules, ...route.teamScripts.flatMap(src=>app.modulePreloads[src])];
  for (const path of new Set(modules)) {
    const href = new URL(path,app.root).href;
    if (loaded.has(href)) continue;
    const link = document.createElement('link');
    link.rel='modulepreload';
    link.href=href;
    if (background) link.fetchPriority='low';
    link.onerror=()=>link.remove();
    document.head.append(link);
  }
  return teamStyles.get(css);
}

// Render the same compiled Astro template against the document's pinned manifest.
// Keep navigation, history and workbench lifecycle in the team center.
export async function renderTeamPage(url, app, context, {background=false}={}) {
  const find = path => app.routes.find(item => item.pattern === path.replace(/^\/|\/$/g, ''));
  const route = find(url.pathname.slice(context.base.length));
  const profile=app.dataProfiles[route.dataProfile];
  // The first visit may still need the card and skill collections. Start
  // them together instead of discovering each after the previous await.
  const [style,page] = await Promise.all([
    prepareTeamAssets(route,app,background),
    !background && import(new URL(route.module, app.root).href),
    ...profile.files.map(name=>artifact(name,{optional:true})),
    ...profile.groups.map(pattern=>artifactGlob(pattern))
  ]);
  if (background) return;
  const teamInputs = {};
  let html = await renderToString(renderContext(url, {}, app, {teamInputs}), page.default, {}, {}, true);
  if (context.locale === 'en') html = (await import('../lib/html-localizer.ts')).localizeHtmlWithStats(html, 'en').html;
  return {html, teamInputs, style, initialCss:new URL(find(context.route).css, app.root).href};
}
