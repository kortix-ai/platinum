// SSRF guard invariants — the property that keeps webhook delivery from being
// turned into a server-side request forgery primitive: every URL a tenant can
// register is vetted, at delivery time, against internal address ranges. A
// regression here re-opens "point your webhook at 169.254.169.254 and read the
// cloud metadata service / internal admin API". Pure + table-driven, no network.
// Run: `bun test src/webhookEmitter.test.ts`.
import { test, expect } from 'bun:test';
import { isBlockedIp, assertDeliverableUrl, deliveryDialPlan } from './webhookEmitter';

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

test('delivery dial plan preserves an HTTPS hostname for certificate SNI', () => {
  expect(deliveryDialPlan('https://hooks.example.com/events', ['203.0.113.7'], false)).toEqual({
    url: 'https://hooks.example.com/events', headers: {},
  });
});

test('delivery dial plan still pins plain HTTP to the vetted public address', () => {
  expect(deliveryDialPlan('http://hooks.example.com:8080/events', ['203.0.113.7'], false)).toEqual({
    url: 'http://203.0.113.7:8080/events', headers: { host: 'hooks.example.com:8080' },
  });
});
