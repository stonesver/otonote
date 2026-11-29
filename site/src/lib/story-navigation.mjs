import { documentNavigationTarget } from './navigation-feedback.mjs';
import { requestPageResource } from './page-resource.mjs';
import { resolvePageUrls } from '../runtime/page-urls.mjs';

export function installStoryNavigation(reader, setupReader) {
  let chapter = new AbortController();
  setupReader(reader, chapter.signal);

  // Static Astro pages and browsers without same-document navigation keep native links.
  const navigation = window.navigation;
  if (!navigation || !globalThis[Symbol.for('ournotes.page-resource.v1')]) return;
  const links = '.st-directory a[href], .st-adjacent a[href]';
  const markLocalLinks = reader => {
    for (const link of reader.querySelectorAll(links)) link.dataset.astroPrefetch = 'false';
  };
  markLocalLinks(reader);
  const base = globalThis.__OURNOTES_BASE__;
  const episodes = base + 'stories/episodes/';
  const chapterId = url => {
    if (url.origin !== location.origin || !url.pathname.startsWith(episodes)) return null;
    return /^([^/]+)\/?$/.exec(url.pathname.slice(episodes.length))?.[1];
  };

  document.addEventListener('click', event => {
    const link = event.target.closest?.(links);
    const url = documentNavigationTarget(event, link, location.href);
    if (!url || !chapterId(url) || url.searchParams.get('server') !== new URL(location.href).searchParams.get('server')) return;
    event.preventDefault();
    navigation.navigate(url.href, { info: { storyChapter: true } });
  });

  navigation.addEventListener('navigate', event => {
    const url = new URL(event.destination.url);
    const id = chapterId(url);
    const traverse = event.navigationType === 'traverse' && event.destination.sameDocument;
    if (!event.canIntercept || !id || (!event.info?.storyChapter && !traverse) || event.hashChange) return;
    if (id === reader.dataset.storyId) return;
    event.intercept({ handler: async () => {
      try {
        const response = await requestPageResource(url.href, { signal: event.signal });
        if (!response.ok) throw Error('Story unavailable');
        const page = new DOMParser().parseFromString(await response.text(), 'text/html');
        event.signal.throwIfAborted();
        const next = page.querySelector('[data-text-reader]');
        if (next?.dataset.storyId !== id) throw Error('Unexpected story');
        const backdrop = next.closest('.st-reader-backdrop');
        resolvePageUrls(backdrop, base, globalThis[Symbol.for('ournotes.code-root.v1')], globalThis[Symbol.for('ournotes.content-root.v1')]);
        chapter.abort();
        chapter = new AbortController();
        reader.closest('.st-reader-backdrop').replaceWith(backdrop);
        document.title = page.title;
        for (const selector of ['meta[name="description"]', 'meta[property="og:title"]', 'meta[property="og:description"]']) {
          document.querySelector(selector).content = page.querySelector(selector).content;
        }
        const crumb = '.site-breadcrumb [aria-current="page"]';
        document.querySelector(crumb).textContent = page.querySelector(crumb).textContent;
        const switcherLinks = '.context-switcher__panel a';
        for (const link of page.querySelectorAll(switcherLinks)) {
          const selector = link.lang ? `[lang="${link.lang}"]` : `[data-game-server="${link.dataset.gameServer}"]`;
          document.querySelector(switcherLinks + selector)?.setAttribute('href', link.getAttribute('href'));
        }
        const activeRoute = page.querySelector('.site-nav a[aria-current="page"]')?.dataset.loadingRoute;
        for (const link of document.querySelectorAll('.site-nav a[data-loading-route]')) {
          if (link.dataset.loadingRoute === activeRoute) link.setAttribute('aria-current', 'page');
          else link.removeAttribute('aria-current');
        }
        reader = next;
        markLocalLinks(reader);
        setupReader(reader, chapter.signal);
      } catch {
        if (!event.signal.aborted) location.reload();
      }
    }});
  });
}
