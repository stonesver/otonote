export function resolvePageUrls(container, base, root, contentRoot) {
  for (const element of container.querySelectorAll('[href],[src],[poster],[data-src]')) {
    for (const name of ['href','src','poster','data-src']) {
      const value = element.getAttribute(name);
      const resource = value?.replace(/^\/(?:global|jp)\/(zh-CN|en)/, '');
      if (/^\/(vendor|brand|images)\//.test(resource ?? '') || resource === '/favicon.svg') {
        element.setAttribute(name, new URL(resource.slice(1), root).href);
        continue;
      }
      if (/^\/(media|gallery|live2d|auto-stage|growth|system-banners|mission-rewards)\//.test(resource ?? '') || /^\/immersive\/.*\.[a-z0-9]+$/i.test(resource ?? '')) {
        element.setAttribute(name, contentRoot + 'public' + resource);
        continue;
      }
      if (value?.startsWith('/') && !/^\/(?:\/|global\/|jp\/|content\/|app\/|anontokyo\/)/.test(value)) element.setAttribute(name, base + value.slice(1));
    }
  }
}
