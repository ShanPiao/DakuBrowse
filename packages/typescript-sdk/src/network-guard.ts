import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32]
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10],
  ['ff00::', 8], ['64:ff9b::', 96]
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length);
      if (isIP(mapped) === 4) return blocked.check(mapped, 'ipv4');
    }
    return blocked.check(address, 'ipv6');
  }
  return true;
}

/**
 * Reject URLs that resolve to private, loopback, link-local or otherwise
 * non-public addresses. DNS is checked before the request; callers must also
 * disable redirect following so a public URL cannot bounce to an internal one.
 */
export async function assertSafeHttpUrl(input: string | URL): Promise<URL> {
  let url: URL;
  try { url = input instanceof URL ? new URL(input.href) : new URL(input); }
  catch { throw new Error('Invalid HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Only credential-free HTTP(S) URLs are allowed');
  }
  if (process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK === '1') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new Error('URL resolves to a non-public address');
    return url;
  }
  const addresses = await lookup(host, { all: true, verbatim: false });
  if (!addresses.length) throw new Error('URL host did not resolve');
  if (addresses.some(entry => isBlockedAddress(entry.address))) {
    throw new Error('URL resolves to a non-public address');
  }
  return url;
}

/** Fetch without automatic redirects; every redirect must be revalidated by the caller. */
export async function guardedFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = await assertSafeHttpUrl(input);
  return fetch(url, { ...init, redirect: 'error' });
}
