// /internal/tls-ask (tlsAsk.ts) is public: /internal/* is routed from the
// internet and nothing gates this path. Every ask was an uncached three-table
// join (lookupRoute fresh:true), from anyone, at any rate, and it said yes for
// every port of an existing sandbox. Caddy, the one legitimate caller, asks from
// our own network and must never be refused by a limiter.
// Run: `bun test src/tlsAsk.test.ts`
import { beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
process.env.PT_SHED_DELAY_MS = '0';
const { tlsAsk, TLS_ASK_RATE } = await import('./tlsAsk');
const { tlsPortServable } = await import('./sandboxProxy');
const { __resetBucketsForTest } = await import('./rateLimit');
beforeEach(() => { process.env.PT_SHED_DELAY_MS = '0'; __resetBucketsForTest(); });

const app = new Hono().get('/internal/tls-ask', tlsAsk);
// A name that is never a preview host: the answer is a 403 without a lookup.
const ask = async (headers: Record<string, string>) =>
  (await app.request('/internal/tls-ask?domain=probe.evil.example', { headers })).status;

test('a caller from the internet gets its burst, then 429s', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < TLS_ASK_RATE.burst + 5; i++) statuses.push(await ask({ 'x-pt-peer-ip': '203.0.113.9' }));
  expect(statuses.slice(0, TLS_ASK_RATE.burst).every((s) => s === 403)).toBe(true);
  expect(statuses.slice(TLS_ASK_RATE.burst)).toEqual([429, 429, 429, 429, 429]);
  // The same client behind our proxy (X-Real-IP from Caddy) is the same bucket.
  expect(await ask({ 'x-pt-peer-ip': '127.0.0.1', 'x-real-ip': '203.0.113.9' })).toBe(429);
  // Rotating inside one IPv6 /64 does not buy a fresh bucket.
  for (let i = 0; i < TLS_ASK_RATE.burst; i++) await ask({ 'x-pt-peer-ip': `2001:db8:9:9::${(i + 1).toString(16)}` });
  expect(await ask({ 'x-pt-peer-ip': '2001:db8:9:9::ffff' })).toBe(429);
});

test("Caddy's own asks (loopback, or the compose network) are never limited", async () => {
  for (const peer of ['127.0.0.1', '::ffff:127.0.0.1', '::1', '172.18.0.3']) {
    for (let i = 0; i < TLS_ASK_RATE.burst * 3; i++) expect(await ask({ 'x-pt-peer-ip': peer })).toBe(403);
  }
});

test('a certificate only for a port the sandbox exposes, or the e2b envd channel', () => {
  expect(tlsPortServable([8080, 3000], 8080, false)).toBe(true);
  expect(tlsPortServable([8080, 3000], 3000, false)).toBe(true);
  expect(tlsPortServable([8080], 8081, false)).toBe(false);
  expect(tlsPortServable([], 1, false)).toBe(false);
  expect(tlsPortServable([], 49983, true)).toBe(true);
});

test('sandboxHostServable applies the port check to the row it looked up', async () => {
  const src = await Bun.file(new URL('./sandboxProxy.ts', import.meta.url)).text();
  const at = src.indexOf('export async function sandboxHostServable');
  expect(src.slice(at, src.indexOf('\n}\n', at))).toContain('tlsPortServable(row.exposedPorts, m.port, !!matchEnvdHost(hostHeader))');
});

test('a padded port spelling (08080-<id>) gets no certificate, refused before any lookup', async () => {
  process.env.PT_SBX_DOMAIN = 'sbx.tlsask.test';
  const sp = await import('./sandboxProxy');
  (sp as any).__resetSbxDomainForTests?.();
  const id = '01jdz8q3s7m5x2n4p6r8t0v1w3';
  for (const host of [`08080-${id}.sbx.tlsask.test`, `008080-${id}.eu-west.sbx.tlsask.test`, `0003000-${id}.sbx.tlsask.test:443`]) {
    expect({ host, ok: await sp.sandboxHostServable(host) }).toEqual({ host, ok: false });
  }
});
