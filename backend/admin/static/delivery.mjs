// Public pages and the fallback server have independent HTML receipts.
const matches = (receipt, pointer) => receipt.releaseId === pointer.releaseId
  && receipt.manifestSha256 === pointer.manifestSha256;

export function deliveryStatus(profile, region) {
  const health = profile.health?.status === 'unavailable' ? null : profile.health;
  const remote = health?.delivery?.[region];
  const site = health?.siteDelivery?.[region];
  const origin = profile.delivery?.status === 'ready' ? profile.delivery.regions[region] : null;
  const other = health?.delivery?.[region === 'global' ? 'jp' : 'global'];
  const status = receipt => {
    if (!receipt || !remote?.releaseId) return '未核对';
    if (!matches(receipt, remote)) return '版本不一致';
    if (receipt.library) {
      if (!other?.releaseId) return '关联版本未核对';
      if (!matches(receipt.library, other)) return '关联版本不一致';
    }
    return '内容一致';
  };
  return {remote, site, origin, siteStatus:status(site), originStatus:status(origin)};
}
