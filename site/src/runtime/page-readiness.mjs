/** Both tasks start immediately. A failed task never leaves an unhandled rejection. */
export async function loadPageInputs(loadContent, loadRoute) {
  const [content, route] = await Promise.all([loadContent(), loadRoute()]);
  return {content, route};
}

export function loadStylesheet(href, document, timeoutMs = 20000, media = 'all') {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.media = media;
    const finish = error => {
      clearTimeout(timer);
      link.onload = link.onerror = null;
      if (error) { link.remove(); reject(error); } else resolve(link);
    };
    const timer = setTimeout(() => finish(new Error('样式加载超时 / Stylesheet timed out')), timeoutMs);
    link.onload = () => finish();
    link.onerror = () => finish(new Error('样式暂时无法加载 / Stylesheet unavailable'));
    document.head.append(link);
  });
}

const teamStyles = new Map();
export function prepareTeamAssets(route, root, modules, background) {
  const css = new URL(route.css,root).href;
  const existing = [...document.querySelectorAll('link[rel=stylesheet]')].find(link=>link.href===css);
  // Non-matching stylesheets wait behind images. A foreground preload promotes
  // even an in-flight warmup without applying the destination theme early.
  let hint;
  if (!background && !existing?.sheet) {
    hint=document.createElement('link');
    hint.rel='preload';
    hint.as='style';
    hint.fetchPriority='high';
    hint.href=css;
    document.head.append(hint);
  }
  if (!teamStyles.has(css)) {
    const style = existing ?? loadStylesheet(css,document,20000,'not all').catch(error=>{
      teamStyles.delete(css);
      throw error;
    });
    teamStyles.set(css,style);
  }
  const loaded = new Set([...document.querySelectorAll('link[rel=modulepreload]')].map(link=>link.href));
  for (const path of new Set(modules)) {
    const href = new URL(path,root).href;
    if (loaded.has(href)) continue;
    const link = document.createElement('link');
    link.rel='modulepreload';
    link.href=href;
    if (background) link.fetchPriority='low';
    link.onerror=()=>link.remove();
    document.head.append(link);
  }
  const ready=teamStyles.get(css);
  return hint ? Promise.resolve(ready).finally(()=>hint.remove()) : ready;
}
