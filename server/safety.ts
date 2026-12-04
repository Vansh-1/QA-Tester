import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

function privateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}

function privateIp(ip: string): boolean {
  if (isIP(ip) === 4) return privateIpv4(ip);
  const v = ip.toLowerCase();
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') ||
    v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') ||
    v.startsWith('feb') || v.startsWith('::ffff:127.') || v.startsWith('::ffff:10.') ||
    v.startsWith('::ffff:192.168.') || v.startsWith('::ffff:169.254.');
}

export async function assertPublicHttpUrl(input: string): Promise<URL> {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('Enter a valid website URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS websites are supported.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Private and local network addresses are not allowed.');
  }
  if (isIP(hostname)) {
    if (privateIp(hostname)) throw new Error('Private and local network addresses are not allowed.');
  } else {
    let addresses;
    try { addresses = await lookup(hostname, { all: true, verbatim: true }); }
    catch { throw new Error(`Could not resolve ${hostname}.`); }
    if (!addresses.length || addresses.some(({ address }) => privateIp(address))) {
      throw new Error('The website resolves to a private or local network address, which is not allowed.');
    }
  }
  return url;
}
