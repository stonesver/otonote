import {bindTeamInputs} from '../runtime/tool-startup.mjs';
import {loadStylesheet} from '../runtime/page-readiness.mjs';
import {resolvePageUrls} from '../runtime/page-urls.mjs';

// Cache only inert templates, never connected tools, live controls or workers.
// Each of the five fixed paths reads its selection from the URL on connection.
const pages = new Map();
let activeStyle;

async function prepare(url) {
  const {html,css,initialCss,teamInputs}=await globalThis[Symbol.for('ournotes.team-page.v1')](url);
  const page=new DOMParser().parseFromString(html,'text/html');
  const main=page.querySelector('main');
  resolvePageUrls(main,globalThis.__OURNOTES_BASE__,globalThis[Symbol.for('ournotes.code-root.v1')],
    globalThis[Symbol.for('ournotes.content-root.v1')]);
  const styles=[...document.querySelectorAll('link[rel=stylesheet]')];
  activeStyle ??= styles.find(link=>link.href===initialCss);
  const existing=styles.find(link=>link.href===css);
  const [style]=await Promise.all([
    existing ?? loadStylesheet(css,document,20000,'not all'),
    ...[...page.querySelectorAll('script[type=module][src]')].map(script=>import(script.src))
  ]);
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
