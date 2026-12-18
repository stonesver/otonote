import {bindTeamInputs,revealTool} from '../runtime/tool-startup.mjs';
import {resolvePageUrls} from '../runtime/page-urls.mjs';
import {prepareTeamAssets} from '../runtime/page-readiness.mjs';

// Cache only inert templates, never connected tools, live controls or workers.
// Each of the five fixed paths reads its selection from the URL on connection.
const pages = new Map();
const warmed = new Set();
let activeStyle;

async function requestPage(url,background) {
  const team=globalThis[Symbol.for('ournotes.prerender.v1')]?.team;
  // A cold shell has no approved panel bundle. Keep its original snapshot renderer.
  if (!team) return globalThis[Symbol.for('ournotes.team-page.v1')](url,{background});
  const panel=team.panels[url.pathname];
  const root=globalThis[Symbol.for('ournotes.code-root.v1')];
  const [style,body,cards,rules]=await Promise.all([
    prepareTeamAssets(panel,root,panel.modules,background),
    panel.initial ?? team.read(panel.hash),
    panel.cards && team.read(panel.cards),
    panel.rules && team.read(panel.rules)
  ]);
  if (background) return;
  const value=body.data && {...body.data,...cards,[panel.field]:rules};
  return {html:body.html,style,initialCss:team.initialCss,teamInputs:{value},
    scripts:body.scripts.map(path=>new URL(path,root).href)};
}

// Only warm destinations linked from this view. Never mount a workbench on idle.
export function warmTeamTabs(nav,signal) {
  const paused=()=>signal.aborted || document.hidden || nav.pending ||
    navigator.connection?.saveData || ['slow-2g','2g'].includes(navigator.connection?.effectiveType);
  const idle=window.requestIdleCallback ?? (fn=>setTimeout(fn,300));
  function schedule() {
    if (paused()) return;
    const busy=nav.closest('main').querySelector('[data-tool-pending],.tc-trial-entry[aria-busy]');
    if (busy) {
      const observer=new MutationObserver(()=>{observer.disconnect();schedule();});
      observer.observe(busy,{attributes:true,attributeFilter:['data-tool-pending','aria-busy']});
      signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
      return;
    }
    idle(async ()=>{
      if (paused()) return;
      for (const link of nav.querySelectorAll('[data-section][href]:not([aria-current])')) {
        if (pages.has(link.pathname) || warmed.has(link.pathname)) continue;
        warmed.add(link.pathname);
        try {
          await requestPage(new URL(link.href),true);
        } catch { return; } // A real click can retry. Stop speculative work on failure.
        schedule();
        return;
      }
    });
  }
  const afterLoad=()=>setTimeout(schedule,400);
  if (document.readyState==='complete') afterLoad();
  else window.addEventListener('load',afterLoad,{once:true,signal});
}

async function prepare(url) {
  const {html,style,initialCss,teamInputs,scripts}=await requestPage(url,false);
  const page=new DOMParser().parseFromString(html,'text/html');
  const main=page.querySelector('main');
  const pending=main.querySelector('[data-tool-pending]');
  if (pending) {
    main.querySelector('[data-tool-gate]')?.remove();
    revealTool(pending);
  }
  if (!scripts) resolvePageUrls(main,globalThis.__OURNOTES_BASE__,globalThis[Symbol.for('ournotes.code-root.v1')],
    globalThis[Symbol.for('ournotes.content-root.v1')]);
  activeStyle ??= [...document.querySelectorAll('link[rel=stylesheet]')].find(link=>link.href===initialCss);
  const modules=scripts ?? [...page.querySelectorAll('script[type=module][src]')].map(script=>script.src);
  await Promise.all(modules.map(src=>import(src)));
  const editions=page.querySelector('[data-page-editions]');
  const switcher=page.querySelector('.context-switcher__panel');
  // Release the rest of the parsed site shell.
  page.head.replaceChildren();
  page.body.replaceChildren(main,switcher,...(editions?[editions]:[]));
  return {main,style,editions,switcher,teamInputs};
}

export function teamPage(url) {
  if (!pages.has(url.pathname)) {
    pages.set(url.pathname,prepare(url).catch(error=>{
      pages.delete(url.pathname);
      throw error;
    }));
  }
  return pages.get(url.pathname);
}

export function showTeamPage({main,style,editions,switcher,teamInputs}) {
  window.scrollTo({top:0,behavior:'instant'});
  const next=main.cloneNode(true);
  bindTeamInputs(next,teamInputs);
  const current=document.querySelector('main');
  const notice=current.querySelector('[data-game-service-notice]');
  if (notice) next.querySelector('[data-game-service-notice]').replaceWith(notice);
  if (activeStyle!==style) {
    activeStyle.media='not all';
    style.media='all';
    activeStyle=style;
  }
  document.querySelector('[data-page-editions]')?.remove();
  if (editions) document.querySelector('.site-header-lead').append(editions.cloneNode(true));
  document.querySelector('.context-switcher__panel').replaceWith(switcher.cloneNode(true));
  // As on cold startup, avoid laying out the intermediate form for every
  // synchronous connectedCallback. Reveal before the next paint.
  current.setAttribute('data-tool-pending','');
  current.replaceChildren(...next.childNodes);
  current.removeAttribute('data-tool-pending');
  document.dispatchEvent(new Event('team-center:change'));
}
