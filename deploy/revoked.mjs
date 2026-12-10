// Both Workers validate the entire region policy before caching an authorization decision.
export function parseRevoked(value, region) {
  const list = (entries, accepts) => Array.isArray(entries)
    && entries.every(entry => typeof entry === 'string' && accepts(entry));
  const path = name => /^(?:manifest\.json|(?:en|zh-CN|public|recognition)\/[A-Za-z0-9_./()-]+)$/.test(name)
    && !/\.(?:apk|secret|credentials)$/i.test(name)
    && name.split('/').every(part => part && !part.startsWith('.'));
  if (value?.schemaVersion !== 1 || value.region !== region
      || !Number.isSafeInteger(value.updatedAt) || value.updatedAt <= 0
      || !list(value.blobs, sha => /^[0-9a-f]{64}$/.test(sha))
      || !list(value.paths, path)
      || !list(value.releases, id => /^[0-9a-f]{24}$/.test(id))) {
    throw Error('Invalid revocation policy');
  }
  return {blobs: new Set(value.blobs), paths: new Set(value.paths), releases: new Set(value.releases)};
}
