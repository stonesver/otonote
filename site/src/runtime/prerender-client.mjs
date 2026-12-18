import {pinSnapshot} from './pin-snapshot.mjs';
import {checkedJson, pageContext, snapshot} from './content.mjs';
import {prepareTool,whenDocumentParsed} from './tool-startup.mjs';

const config = globalThis[Symbol.for('ournotes.prerender.v1')];
const context = pageContext();
const app = {...config.app, root:new URL(config.codeRoot, location.href).href};
globalThis.__OURNOTES_BASE__ = context.base;
globalThis[Symbol.for('ournotes.code-root.v1')] = app.root;
pinSnapshot(config.pointer);
let fullAppPromise = null;
async function loadFullApp() {
  if (app.routes && app.endpoints && app.scripts) return app;
  fullAppPromise ??= fetch(new URL('manifest.json', app.root).href, {
    cache: 'force-cache',
    credentials: 'same-origin'
  }).then(async response => {
    if (!response.ok) throw new Error(`App manifest unavailable (${response.status})`);
    const manifest = await response.json();
    return {
      ...manifest,
      ...app,
      routes: manifest.routes,
      endpoints: manifest.endpoints,
      scripts: manifest.scripts,
      root: app.root
    };
  }).catch(error => {
    fullAppPromise = null;
    throw error;
  });
  return fullAppPromise;
}
const resource = name => async (url, options) => {
  const [module, resolvedApp] = await Promise.all([
    import(new URL('prerender/resource.js', app.root).href),
    loadFullApp(),
    // A team switch always needs the pinned content manifest. Fetch it alongside the renderer.
    name==='renderTeamPage' && snapshot()
  ]);
  return module[name](url, resolvedApp, context, options);
};
globalThis[Symbol.for('ournotes.page-resource.v1')] = resource('renderPageResource');
globalThis[Symbol.for('ournotes.team-page.v1')] = resource('renderTeamPage');

const readJson=(url,hash)=>checkedJson(url,hash,undefined,{timeoutMs:30000});
function teamReader(team) {
  const entry=team.panels[context.base+context.route.replace(/^\/|\/$/g,'')+'/'];
  team.initialCss=new URL(entry.css,app.root).href;
  const inputs=document.querySelector('script[data-deferred-json]');
  const combined=inputs && !inputs.dataset.deferredCards && inputs.dataset.sha256;
  const cache=new Map();
  // Only hashes inside this document's pinned release are shared. A rejected
  // speculative read is evicted so a foreground click can retry it.
  team.read=hash=>{
    if (!cache.has(hash)) cache.set(hash,readJson(team.root+hash+'.json',hash).catch(error=>{
      cache.delete(hash);
      throw error;
    }));
    return cache.get(hash);
  };
  return async (url,hash)=>{
    const data=await team.read(hash);
    // Event, auto and arena already received full cards with their first paint.
    if (hash===combined && entry.cards) {
      cache.set(entry.cards,Promise.resolve({memberCards:data.memberCards,supportCards:data.supportCards}));
    }
    return data;
  };
}

whenDocumentParsed(document,() => {
  const retry = document.querySelector('[data-tool-retry]');
  retry?.addEventListener('click', () => location.reload());
  void prepareTool({document, locale:context.locale,
    readJson:config.team ? teamReader(config.team) : readJson,
    importModule:url => import(new URL(url, location.href).href),
    onReady:() => document.dispatchEvent(new Event('astro:page-load'))
  });
});
function ready() {
  document.documentElement.dataset.contentReady = 'true';
  document.dispatchEvent(new Event('astro:page-load'));
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, {once:true});
else ready();
