import {currentServerContext, GAME_SERVERS} from '../lib/game-servers.mjs';
import {restoreServerLabels} from '../lib/server-label.mjs';
import {needsTeamCards} from '../lib/fixed-team-inputs.mjs';
import {preloadCardDetails} from '../lib/shared-team-loader.mjs';
import { pageContext } from './content.mjs';
import { renderToString, renderContext } from './astro.mjs';
import { routeParams } from './routes.mjs';
import { resolvePageUrls } from './page-urls.mjs';
import { renderPageResource, renderTeamPage } from './prerender-resource.mjs';
import { startPageInputs } from './startup.mjs';
import { loadStylesheet } from './page-readiness.mjs';
import { bindTeamInputs, stageClientTools } from './tool-startup.mjs';

export { routeParams, renderToString, renderContext, renderPageResource };

async function start() {
  currentServerContext(); // Reject mismatched explicit server links before loading data.
  const context = pageContext();
  if (!/^\/(global|jp)\//.test(location.pathname)) { location.replace(context.base); return; }
  globalThis.__OURNOTES_BASE__ = context.base;
  const root = new URL('./', import.meta.url);
  globalThis[Symbol.for('ournotes.code-root.v1')] = root.href;
  const fixedTeam = /^\/tools\/(team|song-calculator)\/?$/.test(context.route);
  const teamInputs = {initial:true, deferCards:fixedTeam && !needsTeamCards(new URL(location.href))};
  const [{content, route: {app, page, params, sharedStylesheet, stylesheet}}, localizer] = await Promise.all([
    startPageInputs(globalThis[Symbol.for('ournotes.code-manifest.v1')], root.href),
    context.locale === 'en' && import('../lib/html-localizer.ts'),
    fixedTeam && !teamInputs.deferCards && preloadCardDetails()
  ]);
  globalThis[Symbol.for('ournotes.content-root.v1')] = content.root;
  globalThis[Symbol.for('ournotes.page-resource.v1')] = (url, options) => renderPageResource(url, app, context, options);
  globalThis[Symbol.for('ournotes.team-page.v1')] = (url,options) => renderTeamPage(url, app, context, options);
  let props = {};
  if (page.getStaticPaths) {
    const entries = await page.getStaticPaths({});
    const entry = entries.find(item => Object.entries(params).every(([key, value]) => String(item.params?.[key]) === value));
    if (!entry) throw new Error('内容不存在 / Content not found');
    props = entry.props ?? {};
  }
  let html = await renderToString(renderContext(new URL(location.href), params, app, {teamInputs}), page.default, props, {}, true);
  if (html instanceof Response) { location.replace(html.headers.get('location')); return; }
  if (localizer) html = localizer.localizeHtmlWithStats(html, 'en').html;
  const documentNext = new DOMParser().parseFromString(html, 'text/html');
  bindTeamInputs(documentNext, teamInputs);
  const revealTools = stageClientTools(documentNext, context.locale);
  restoreServerLabels(documentNext, GAME_SERVERS);
  resolvePageUrls(documentNext, context.base, root, content.root);
  // Download independent interaction modules together, preserving execution order.
  const preloads = [];
  const modules = new Set();
  const dependencies = documentNext.querySelector('team-center-nav') && app.modulePreloads;
  for (const script of documentNext.querySelectorAll('script[type="module"][src]')) {
    // Match prerendered tools: fetch shared chunks once, without executing a second workbench.
    const paths = dependencies && dependencies[script.src.slice(root.href.length)];
    if (paths) for (const path of paths) modules.add(new URL(path, root).href);
    else modules.add(script.src);
  }
  for (const href of modules) {
    const preload = document.createElement('link');
    preload.rel = 'modulepreload'; preload.href = href;
    document.head.append(preload);
    preloads.push(preload);
  }
  document.dispatchEvent(new Event('ournotes:shell-dispose'));
  // Carry the active palette from the cold shell into the rendered page.
  const pageRoot = document.documentElement;
  for (const name of ['data-theme', 'data-site-theme']) {
    if (pageRoot.hasAttribute(name)) documentNext.documentElement.setAttribute(name, pageRoot.getAttribute(name));
  }
  for (const name of pageRoot.classList) documentNext.documentElement.classList.add(name);
  for (const name of pageRoot.style) {
    if (/^--(?:theme|font)-/.test(name)) documentNext.documentElement.style.setProperty(name, pageRoot.style.getPropertyValue(name), pageRoot.style.getPropertyPriority(name));
  }
  for (const attr of [...document.documentElement.attributes]) document.documentElement.removeAttribute(attr.name);
  for (const attr of documentNext.documentElement.attributes) document.documentElement.setAttribute(attr.name, attr.value);
  // Keep the loaded shared & route stylesheets attached while replacing other head nodes.
  for (const node of [...document.head.childNodes]) if (node !== sharedStylesheet && node !== stylesheet && !preloads.includes(node)) node.remove();
  document.head.prepend(...documentNext.head.childNodes);
  document.body.replaceChildren(...documentNext.body.childNodes);
  // Lazy-load workspace modal CSS on first user intent or idle (keeps initial route CSS tiny).
  if (app.workspaceCss) {
    let wsCssPromise = null;
    const ensureWorkspaceCss = () => {
      if (!wsCssPromise) wsCssPromise = loadStylesheet(new URL(app.workspaceCss, root).href, document).catch(() => { wsCssPromise = null; });
      return wsCssPromise;
    };
    for (const ev of ['account-hub:open', 'team-workspace:open', 'team-workspace:save', 'playlist-workspace:open']) {
      document.addEventListener(ev, ensureWorkspaceCss, { capture: true, once: true });
    }
    const intentSelector = '[data-account-hub-open],[data-team-workspace-open],[data-workspace-quick-open],[data-open-team-workspace],[data-playlist-workspace-open]';
    const onIntent = (e) => { if (e.target instanceof Element && e.target.closest(intentSelector)) ensureWorkspaceCss(); };
    document.addEventListener('pointerenter', onIntent, { capture: true, passive: true });
    document.addEventListener('focusin', onIntent, { capture: true, passive: true });
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => ensureWorkspaceCss(), { timeout: 3500 });
    else setTimeout(() => ensureWorkspaceCss(), 2500);
  }
  // Scripts produced by template rendering are inert until explicitly attached; run modules in parallel.
  const pendingLoads = [];
  for (const previous of [...document.querySelectorAll('script')]) {
    if (previous.type && !['module','text/javascript','application/javascript'].includes(previous.type)) continue;
    const script = document.createElement('script');
    for (const attr of previous.attributes) script.setAttribute(attr.name, attr.value);
    script.textContent = previous.textContent;
    if (script.src || script.type === 'module') {
      pendingLoads.push(new Promise((resolve, reject) => { script.onload = resolve; script.onerror = reject; }));
    }
    previous.replaceWith(script);
  }
  await Promise.all(pendingLoads);
  document.dispatchEvent(new Event('astro:page-load'));
  revealTools();
  document.documentElement.dataset.contentReady = 'true';
}
if (typeof document !== 'undefined') start().catch(error => {
  console.error(error);
  const toolGate = document.querySelector('[data-tool-gate]');
  if (toolGate) {
    const en = document.documentElement.lang === 'en';
    toolGate.textContent = en ? 'Could not prepare this tool. ' : '工具准备失败，';
    const retry = document.createElement('a');
    retry.href = location.href;
    retry.textContent = en ? 'Reload to try again' : '重新加载后重试';
    toolGate.append(retry);
    return;
  }
  const showLoadingError = globalThis[Symbol.for('ournotes.loading-error.v1')];
  if (showLoadingError) { showLoadingError(); return; }
  let target = document.querySelector('[data-content-status]');
  if (!target) { target = document.createElement('p'); document.body.prepend(target); }
  target.textContent = error.message || '内容暂时无法加载，请刷新重试。';
  target.setAttribute('role', 'alert');
  const retry = document.createElement('a');
  retry.href = location.href;
  retry.textContent = document.documentElement.lang === 'en' ? ' Try again' : ' 重新加载';
  target.append(retry);
});
