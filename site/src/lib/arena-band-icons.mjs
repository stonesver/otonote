import bandIcons from './arena-band-icons.json' with { type: 'json' };

/** @param {string | number | undefined} bandIdOrMasterId */
export function bandIconUrl(bandIdOrMasterId) {
  const id = String(bandIdOrMasterId).replace(/^band-/, '');
  const path = `public/images/filter-bands/band-${id}.png`;
  return Object.hasOwn(bandIcons.files, path) ? `/content/static/${bandIcons.releaseId}/${path}` : undefined;
}
