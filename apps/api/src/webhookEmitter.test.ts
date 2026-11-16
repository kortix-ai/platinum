// SSRF guard invariants — the property that keeps webhook delivery from being
// turned into a server-side request forgery primitive: every URL a tenant can
// register is vetted, at delivery time, against internal address ranges. A
// regression here re-opens "point your webhook at 169.254.169.254 and read the
// cloud metadata service / internal admin API". Pure + table-driven, no network.
// Run: `bun test src/webhookEmitter.test.ts`.
import { test, expect } from 'bun:test';
import { isBlockedIp, assertDeliverableUrl, canonicalIp, platformHostIps, __setPlatformHostIpsLoaderForTests, UNDELIVERABLE } from './webhookEmitter';

// Every range an attacker would pivot to must be blocked.
const BLOCKED: [string, string][] = [
  ['0.0.0.0', 'this-host / 0.0.0.0/8'],
  ['127.0.0.1', 'loopback'],
  ['127.255.255.254', 'loopback edge'],
  ['10.0.0.1', 'RFC1918 10/8'],
  ['172.16.0.1', 'RFC1918 172.16 low edge'],
  ['172.31.255.254', 'RFC1918 172.31 high edge'],
  ['192.168.1.1', 'RFC1918 192.168'],
  ['169.254.169.254', 'link-local / cloud metadata'],
  ['100.64.0.1', 'CGNAT low edge'],
  ['100.127.255.254', 'CGNAT high edge'],
  ['::1', 'IPv6 loopback'],
  ['::', 'IPv6 unspecified'],
  ['fe80::1', 'IPv6 link-local'],
  ['fc00::1', 'IPv6 ULA fc'],
  ['fd12:3456::1', 'IPv6 ULA fd'],
  ['::ffff:127.0.0.1', 'IPv4-mapped loopback (bypass attempt)'],
  ['::ffff:169.254.169.254', 'IPv4-mapped metadata (bypass attempt)'],
  ['64:ff9b::a9fe:a9fe', 'NAT64 embedding 169.254.169.254 (metadata bypass)'],
  ['64:ff9b::7f00:1', 'NAT64 embedding 127.0.0.1 (loopback bypass)'],
  ['2002:a9fe:a9fe::', '6to4 embedding 169.254.169.254 (metadata bypass)'],
  ['::7f00:1', 'IPv4-compatible loopback (deprecated, still routable)'],
  ['fe80::1%eth0', 'link-local with zone id'],
  ['febf::1', 'fe80::/10 upper edge'],
  ['256.1.1.1', 'malformed octet → fail closed'],
  ['not-an-ip', 'unparseable → fail closed'],
  // Ranges the host egress proxy blocks (safeaddr.go blockedPrefixes) and the
  // remaining special-use v4 space: every edge of each.
  ['0.255.255.255', '0.0.0.0/8 high edge'],
  ['100.64.0.0', '100.64.0.0/10 base'],
  ['100.127.255.255', '100.64.0.0/10 broadcast edge'],
  ['192.0.0.0', '192.0.0.0/24 low edge'],
  ['192.0.0.192', 'Oracle metadata (192.0.0.0/24)'],
  ['192.0.0.255', '192.0.0.0/24 high edge'],
  ['198.18.0.0', 'benchmarking 198.18.0.0/15 low edge'],
  ['198.19.255.255', 'benchmarking 198.18.0.0/15 high edge'],
  ['224.0.0.1', 'multicast 224.0.0.0/4'],
  ['239.255.255.255', 'multicast high edge'],
  ['240.0.0.1', 'reserved 240.0.0.0/4'],
  ['255.255.255.255', 'broadcast'],
  ['10.42.0.1', 'the sandbox bridge (10.42/16)'],
  // IPv4-mapped (::ffff:0:0/96) spelled every way a resolver or URL may hand it over.
  ['::FFFF:127.0.0.1', 'mapped loopback, upper case'],
  ['::ffff:7f00:1', 'mapped loopback, hex tail'],
  ['::ffff:7F00:0001', 'mapped loopback, hex tail with zero padding'],
  ['0:0:0:0:0:ffff:7f00:1', 'mapped loopback, uncompressed'],
  ['0000:0000:0000:0000:0000:ffff:127.0.0.1', 'mapped loopback, fully padded, dotted tail'],
  ['::0:ffff:10.0.0.1', 'mapped RFC 1918, odd compression'],
  ['::ffff:a9fe:a9fe', 'mapped metadata, hex tail'],
  ['::ffff:192.0.0.192', 'mapped Oracle metadata'],
  ['::ffff:100.64.0.1', 'mapped CGNAT'],
  ['::ffff:224.0.0.1', 'mapped multicast'],
  ['::ffff:0:127.0.0.1', 'IPv4-translated (::ffff:0:0:0/96) loopback'],
  ['::ffff:0:a9fe:a9fe', 'IPv4-translated metadata'],
  ['::127.0.0.1', 'IPv4-compatible loopback, dotted'],
  ['64:ff9b::10.0.0.1', 'NAT64 of RFC 1918, dotted'],
  ['64:ff9b::c000:c0', 'NAT64 of 192.0.0.192'],
  ['64:ff9b:1::1', 'local-use NAT64 64:ff9b:1::/48'],
  ['2002:a9fe::1', '6to4 of 169.254/16 (safeaddr.go 2002:a9fe::/32)'],
  ['2002:c612::1', '6to4 of benchmarking 198.18/15'],
  ['fd00:ec2::254', 'AWS IMDSv6 (in fc00::/7)'],
  ['fd7a:115c:a1e0::1', 'tailnet v6 (in fc00::/7)'],
  ['fec0::1', 'site-local fec0::/10'],
  ['ff02::1', 'v6 multicast ff00::/8'],
  ['ff0e::1', 'v6 multicast global scope'],
  ['100::1', 'discard-only 100::/64'],
  ['0:0:0:0:0:0:0:1', '::1 uncompressed'],
  ['0::1', '::1 odd compression'],
  ['::0', ':: odd spelling'],
  ['0x10::1', 'hex prefix is not an address → fail closed'],
  ['::ffff:7f00:1zz', 'trailing junk → fail closed'],
  ['::ffff:127.0.0.256', 'malformed dotted tail → fail closed'],
];
for (const [ip, why] of BLOCKED) {
  test(`isBlockedIp blocks ${ip} (${why})`, () => expect(isBlockedIp(ip)).toBe(true));
}

// Genuinely public addresses — and the off-by-one boundaries — must be allowed,
// or the guard becomes a false-positive that breaks legitimate webhooks.
const ALLOWED: [string, string][] = [
  ['8.8.8.8', 'public'],
  ['1.1.1.1', 'public'],
  ['172.15.255.255', 'just below 172.16/12'],
  ['172.32.0.1', 'just above 172.16/12'],
  ['100.63.255.255', 'just below CGNAT'],
  ['100.128.0.1', 'just above CGNAT'],
  ['11.0.0.1', 'adjacent to 10/8 but public'],
  ['2606:4700::1111', 'public IPv6 (Cloudflare)'],
  ['2002:0808:0808::', '6to4 wrapping public 8.8.8.8 (must stay allowed)'],
  ['64:ff9b::0808:0808', 'NAT64 wrapping public 8.8.8.8 (must stay allowed)'],
  ['1.0.0.0', 'just above 0.0.0.0/8'],
  ['191.255.255.255', 'just below 192.0.0.0/24'],
  ['192.0.1.0', 'just above 192.0.0.0/24'],
  ['198.17.255.255', 'just below 198.18.0.0/15'],
  ['198.20.0.0', 'just above 198.18.0.0/15'],
  ['223.255.255.255', 'just below multicast'],
  ['::ffff:8.8.8.8', 'mapped public stays allowed'],
  ['::ffff:0808:0808', 'mapped public, hex tail'],
  ['2a00:1450:4007:80e::200e', 'public IPv6 (Google)'],
  ['fbff::1', 'just below fc00::/7'],
  ['fe00::1', 'between fc00::/7 and fe80::/10'],
  ['fe7f:ffff::1', 'just below fe80::/10'],
];
for (const [ip, why] of ALLOWED) {
  test(`isBlockedIp allows ${ip} (${why})`, () => expect(isBlockedIp(ip)).toBe(false));
}

// assertDeliverableUrl over IP-literal hosts (no DNS) — full-path checks.
test('assertDeliverableUrl rejects non-http(s) schemes', async () => {
  await expect(assertDeliverableUrl('ftp://8.8.8.8/x')).rejects.toThrow(/http/);
  await expect(assertDeliverableUrl('file:///etc/passwd')).rejects.toThrow();
  await expect(assertDeliverableUrl('gopher://8.8.8.8')).rejects.toThrow();
});
test('assertDeliverableUrl rejects malformed URLs', async () => {
  await expect(assertDeliverableUrl('not a url')).rejects.toThrow(/invalid/);
});
test('assertDeliverableUrl rejects a literal internal target', async () => {
  await expect(assertDeliverableUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://127.0.0.1:3000/internal')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://[::1]/x')).rejects.toThrow(/blocked/);
});
test('assertDeliverableUrl accepts a literal public target and returns the vetted addr', async () => {
  await expect(assertDeliverableUrl('https://8.8.8.8/hook')).resolves.toEqual(['8.8.8.8']);
});

// The literal forms a URL may carry reach the guard already normalised by the
// URL parser; each must still be refused.
test('assertDeliverableUrl refuses IPv4-mapped / translated literals in brackets', async () => {
  for (const u of ['http://[::ffff:127.0.0.1]/x', 'http://[::FFFF:7f00:1]:8080/x', 'https://[0:0:0:0:0:ffff:a9fe:a9fe]/x',
    'http://[::ffff:0:10.0.0.1]/x', 'http://[64:ff9b::10.0.0.1]/x', 'http://[ff02::1]/x', 'http://224.0.0.1/x',
    'http://198.18.0.1/x', 'http://192.0.0.192/opc/v2/instance/']) {
    await expect(assertDeliverableUrl(u)).rejects.toThrow(/blocked/);
  }
});

test('canonicalIp: one spelling per address', () => {
  expect(canonicalIp('::ffff:51.158.1.2')).toBe('51.158.1.2');
  expect(canonicalIp('::FFFF:339e:102')).toBe('51.158.1.2');
  expect(canonicalIp('[2001:DB8::1]')).toBe('2001:db8:0:0:0:0:0:1');
  expect(canonicalIp('51.158.1.2')).toBe('51.158.1.2');
  expect(canonicalIp('example.com')).toBeNull();
});

// The platform's own hosts: refused unless https on 443 (the public preview
// front, which any client reaches the same way).
test('a platform host address is refused on every port but https/443', async () => {
  __setPlatformHostIpsLoaderForTests(async () => ['8.8.4.4', '2001:4860:4860::8844']);
  await expect(assertDeliverableUrl('http://8.8.4.4/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://8.8.4.4:18048/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('https://8.8.4.4:18048/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://[::ffff:8.8.4.4]/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://[2001:4860:4860:0:0:0:0:8844]:80/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('https://8.8.4.4/x')).resolves.toEqual(['8.8.4.4']);
  await expect(assertDeliverableUrl('https://8.8.4.4:443/x')).resolves.toEqual(['8.8.4.4']);
  // Another public address is untouched.
  await expect(assertDeliverableUrl('http://8.8.8.8/x')).resolves.toEqual(['8.8.8.8']);
});

test('the host list is read at most once per 60 s', async () => {
  let reads = 0;
  __setPlatformHostIpsLoaderForTests(async () => { reads++; return ['8.8.4.4']; });
  const t0 = 1_900_000_000_000;
  expect((await platformHostIps(t0)).has('8.8.4.4')).toBe(true);
  await platformHostIps(t0 + 1_000);
  await platformHostIps(t0 + 59_999);
  expect(reads).toBe(1);
  await platformHostIps(t0 + 60_000);
  expect(reads).toBe(2);
});

test('a failed host-list read fails OPEN for host addresses only, never for the private ranges', async () => {
  __setPlatformHostIpsLoaderForTests(async () => { throw new Error('db down'); });
  await expect(assertDeliverableUrl('http://8.8.4.4/x')).resolves.toEqual(['8.8.4.4']);
  await expect(assertDeliverableUrl('http://10.0.0.1/x')).rejects.toThrow(/blocked/);
  await expect(assertDeliverableUrl('http://[::ffff:169.254.169.254]/x')).rejects.toThrow(/blocked/);
  // A set read earlier survives a later failure.
  let fail = false;
  __setPlatformHostIpsLoaderForTests(async () => { if (fail) throw new Error('db down'); return ['8.8.4.4']; });
  const t0 = 1_900_000_000_000;
  await platformHostIps(t0);
  fail = true;
  expect((await platformHostIps(t0 + 61_000)).has('8.8.4.4')).toBe(true);
});

test('a host list that never answers does not hold a delivery past 1 s', async () => {
  __setPlatformHostIpsLoaderForTests(() => new Promise(() => {}));
  const t = performance.now();
  await expect(assertDeliverableUrl('http://8.8.4.4/x')).resolves.toEqual(['8.8.4.4']);
  expect(performance.now() - t).toBeLessThan(2_000);
});

// The refusal is returned to the caller by POST/PATCH /v1/webhooks: it must not
// name the address a host resolved to, nor tell "no such name" from "internal".
test('a refusal names neither the resolved address nor whether the name exists', async () => {
  const blocked = await assertDeliverableUrl('http://10.1.2.3/x').catch((e: Error) => e.message);
  const missing = await assertDeliverableUrl('https://no-such-host.invalid/x').catch((e: Error) => e.message);
  expect(blocked).toBe(UNDELIVERABLE);
  expect(missing).toBe(UNDELIVERABLE);
  expect(blocked).not.toContain('10.1.2.3');
});
