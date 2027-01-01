// The JSON a /v1 handler parses is capped for tenants and the public routes
// (jsonBodyCap.ts). It used to be Bun's 128 MiB request cap for every route.
import { test, expect, describe } from 'bun:test';
import { Hono } from 'hono';
import { jsonBodyCap, jsonCapApplies, readTextCapped, v1JsonMaxBytes, V1_JSON_MAX_BYTES_DEFAULT, JsonBodyTooLargeError } from './jsonBodyCap';
import { apiOnError } from './apiOnError';

const CAP = 1024;

function app(role?: string) {
  const a = new Hono();
  a.onError(apiOnError);
  a.use('/v1/*', async (c: any, next) => { if (role) c.set('auth', { role, orgId: 'org_1' }); await next(); });
  a.use('/v1/*', jsonBodyCap(() => CAP));
  a.post('/v1/things', async (c) => c.json({ got: Object.keys(await c.req.json()).length }));
  a.post('/v1/optional', async (c) => c.json({ body: await c.req.json().catch(() => ({})) }));
  a.post('/v1/both', async (c) => { const j = await c.req.json(); const t = await c.req.text(); return c.json({ j, len: t.length }); });
  a.put('/v1/raw', async (c) => c.json({ bytes: (await c.req.raw.arrayBuffer()).byteLength }));
  a.post('/v1/inference/audio', async (c) => c.json({ got: Object.keys(await c.req.json()).length }));
  a.get('/v1/things', (c) => c.json({ ok: true }));
  return a;
}
const big = (n: number) => JSON.stringify({ pad: 'x'.repeat(n) });
const post = (a: Hono, path: string, body: any, headers: Record<string, string> = {}, method = 'POST') =>
  a.request(path, { method, body, headers: { 'content-type': 'application/json', ...headers } });
function chunked(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({ pull(ctl) { if (i >= bytes.length) return ctl.close(); ctl.enqueue(bytes.slice(i, i + 300)); i += 300; } });
}

describe('a tenant JSON body over the cap', () => {
  test('declared by Content-Length: 413 payload_too_large', async () => {
    const r = await post(app('org'), '/v1/things', big(CAP * 3));
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: 'request body too large', code: 'payload_too_large', max_bytes: CAP });
  });
  test('chunked, no Content-Length: refused once the count passes the cap', async () => {
    const r = await post(app('org'), '/v1/things', chunked(big(CAP * 3)) as any);
    expect(r.status).toBe(413);
  });
  test('with no credential at all (the public routes): held too', async () => {
    expect((await post(app(), '/v1/things', big(CAP * 3))).status).toBe(413);
  });
  test('a handler that turns a bad parse into {} sees {}, never the payload', async () => {
    const r = await post(app('org'), '/v1/optional', big(CAP * 3));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ body: {} });
  });
});

describe('what is untouched', () => {
  test('a body under the cap parses as before', async () => {
    const r = await post(app('org'), '/v1/things', JSON.stringify({ a: 1, b: 2 }));
    expect(await r.json()).toEqual({ got: 2 });
  });
  test('a chunked body under the cap parses as before', async () => {
    const r = await post(app('org'), '/v1/things', chunked(JSON.stringify({ a: 1, pad: 'y'.repeat(700) })) as any);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ got: 2 });
  });
  test('text() after json() still reads the same body (Hono body cache)', async () => {
    const body = JSON.stringify({ k: 'v' });
    const r = await post(app('org'), '/v1/both', body);
    expect(await r.json()).toEqual({ j: { k: 'v' }, len: body.length });
  });
  test('a raw-body route reads past the JSON cap', async () => {
    const r = await post(app('org'), '/v1/raw', new Uint8Array(CAP * 20), { 'content-type': 'application/octet-stream' }, 'PUT');
    expect(await r.json()).toEqual({ bytes: CAP * 20 });
  });
  test('host agents, cache nodes and platform admins keep the old ceiling', async () => {
    for (const role of ['host', 'cache', 'admin']) {
      expect((await post(app(role), '/v1/things', big(CAP * 3))).status).toBe(200);
    }
  });
  test('inference JSON (base64 audio and images) keeps the old ceiling', async () => {
    expect((await post(app('org'), '/v1/inference/audio', big(CAP * 3))).status).toBe(200);
    expect(jsonCapApplies('/v1/inferencex', 'org')).toBe(true);
  });
  test('safe methods are not wrapped', async () => {
    expect((await app('org').request('/v1/things')).status).toBe(200);
  });
});

describe('the bound itself', () => {
  test('8 MiB by default; PT_V1_JSON_MAX_BYTES moves it; nonsense or tiny values do not', () => {
    expect(V1_JSON_MAX_BYTES_DEFAULT).toBe(8 * 1024 * 1024);
    expect(v1JsonMaxBytes({} as any)).toBe(V1_JSON_MAX_BYTES_DEFAULT);
    expect(v1JsonMaxBytes({ PT_V1_JSON_MAX_BYTES: String(32 * 1024 * 1024) } as any)).toBe(32 * 1024 * 1024);
    for (const v of ['abc', '-1', '100']) expect(v1JsonMaxBytes({ PT_V1_JSON_MAX_BYTES: v } as any)).toBe(V1_JSON_MAX_BYTES_DEFAULT);
  });
  test('the declared length is refused before a byte is buffered, and the rest is drained', async () => {
    const req = new Request('http://x/v1/a', { method: 'POST', body: big(CAP * 4), headers: { 'content-length': String(CAP * 4 + 10) } });
    await expect(readTextCapped(req, CAP)).rejects.toBeInstanceOf(JsonBodyTooLargeError);
    expect(req.bodyUsed).toBe(true);
  });
});

test('server.ts mounts the cap before the first /v1 route, and apiOnError answers it 413', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const mount = src.indexOf("app.use('/v1/*', jsonBodyCap())");
  expect(mount).toBeGreaterThan(0);
  const firstV1 = src.search(/^app\.(post|get|put|patch|delete|all|route)\(['`]\/v1/m);
  expect(mount).toBeLessThan(firstV1);
  expect(mount).toBeLessThan(src.indexOf("app.use('/v1/*', authMiddleware)"));
  const onErr = await Bun.file(new URL('./apiOnError.ts', import.meta.url)).text();
  expect(onErr).toContain("err?.name === 'JsonBodyTooLargeError'");
});

test('server.ts holds the compat planes (mounted outside /v1/*) to the cap before any of their routes', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const mount = src.indexOf("for (const p of ['/api/e2b/*', '/api/daytona/*', '/sandbox/*', '/toolbox/*']) app.use(p, jsonBodyCap());");
  expect(mount).toBeGreaterThan(0);
  for (const r of [
    "app.route('/api/e2b', e2bControlPlane)", "app.route('/api/daytona/sandbox', daytonaCompatRoute)",
    "app.route('/api/daytona/toolbox', daytonaToolboxRoute)", "app.route('/sandbox', daytonaCompatRoute)", "app.route('/toolbox', daytonaToolboxRoute)",
  ]) {
    expect({ r, after: src.indexOf(r) > mount }).toEqual({ r, after: true });
  }
});

test('a route that authenticates in its handler (no auth on the context, as compat) is held to the cap', async () => {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.use('/toolbox/*', jsonBodyCap(() => 64 * 1024));
  app.post('/toolbox/:id/process/execute', async (c) => c.json({ got: await c.req.json().catch(() => ({})) }));
  const big = JSON.stringify({ command: 'x'.repeat(70 * 1024) });
  const r = await app.request('/toolbox/sbx_1/process/execute', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
  expect(await r.json()).toEqual({ got: {} });
  const ok = await app.request('/toolbox/sbx_1/process/execute', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"command":"ls"}' });
  expect(await ok.json()).toEqual({ got: { command: 'ls' } });
});
