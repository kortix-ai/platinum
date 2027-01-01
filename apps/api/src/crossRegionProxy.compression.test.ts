import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { z } from 'zod';
import { forwardCreateToRegion, forwardToRegion, PROXY_HEADER } from './crossRegionProxy';

const payload = JSON.stringify({ id: 'sbx_regional', metadata: { message: 'regional payload '.repeat(300) } });
const binary = Uint8Array.from({ length: 8192 }, (_, i) => i % 251);
let calls: Array<{ method: string; body: string; authorization: string | null; proxied: string | null }> = [];
// Real sockets and compressed wire bytes: a mocked fetch hides automatic decoding.
const peer = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  calls.push({ method: req.method, body: await req.text(), authorization: req.headers.get('authorization'), proxied: req.headers.get(PROXY_HEADER) });
  const url = new URL(req.url);
  const source = url.pathname === '/binary' ? binary : Buffer.from(payload);
  const encoding = url.searchParams.get('encoding') ?? 'gzip';
  const wire = encoding === 'br' ? brotliCompressSync(source) : gzipSync(source);
  return new Response(wire, { status: url.pathname === '/error' ? 409 : 200, headers: {
    'content-type': url.pathname === '/binary' ? 'application/octet-stream' : 'application/json',
    'content-encoding': encoding, 'content-length': String(wire.byteLength),
  } });
} });
const app = new Hono();
app.post('/create', async c => { await c.req.json(); return forwardCreateToRegion(c, peer.url.origin); });
// The create handler parses with a schema whose OUTPUT is not valid INPUT: an
// absent template becomes `template: null` (sandboxes.ts CreateBody). Before
// 2026-10-04 that output was what got forwarded, and the us-east CP refused it.
const createLike = z.object({ template: z.string().optional(), region: z.string().optional() })
  .transform((b) => ({ ...b, template: b.template ?? null }));
app.post('/create-parsed', async c => {
  const parsed = createLike.parse(await c.req.json());
  expect(parsed.template).toBeNull();
  return forwardCreateToRegion(c, peer.url.origin);
});
app.all('*', c => forwardToRegion(c, peer.url.origin));
const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
afterAll(() => { proxy.stop(true); peer.stop(true); });

for (const encoding of ['gzip', 'br']) {
  for (const path of ['/detail', '/binary', '/error', '/create']) {
    test(`${encoding} ${path} survives the regional HTTP hop with exactly one authenticated request`, async () => {
      calls = [];
      const create = path === '/create';
      const body = JSON.stringify({ region: 'us-east', template: 'tpl_fixture' });
      const r = await fetch(`${proxy.url.origin}${path}?encoding=${encoding}`, {
        method: create ? 'POST' : 'GET',
        headers: { authorization: 'Bearer regional-fixture', 'content-type': 'application/json' },
        body: create ? body : undefined,
      });
      expect(r.status).toBe(path === '/error' ? 409 : 200);
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(path === '/binary' ? binary : new Uint8Array(Buffer.from(payload)));
      expect(calls).toEqual([{ method: create ? 'POST' : 'GET', body: create ? body : '', authorization: 'Bearer regional-fixture', proxied: '1' }]);
    });
  }
}

test('a create is forwarded as the caller sent it, not as the handler parsed it', async () => {
  calls = [];
  const sent = JSON.stringify({ region: 'us-east' });
  const r = await fetch(`${proxy.url.origin}/create-parsed`, {
    method: 'POST', headers: { authorization: 'Bearer regional-fixture', 'content-type': 'application/json' }, body: sent,
  });
  expect(r.status).toBe(200);
  expect(calls.map((x) => x.body)).toEqual([sent]);
  // The target parses what it receives as INPUT; a forwarded `template: null` was a 400 there.
  expect(createLike.safeParse(JSON.parse(calls[0].body)).success).toBe(true);
  expect(createLike.safeParse({ region: 'us-east', template: null }).success).toBe(false);
});
