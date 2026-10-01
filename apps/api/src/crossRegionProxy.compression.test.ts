import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { gzipSync, brotliCompressSync } from 'node:zlib';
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
app.post('/create', async c => forwardCreateToRegion(c, peer.url.origin, await c.req.json()));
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
