// A dashboard origin reading a volume file cross-origin: the preflight for the
// SDK's Authorization + Range request must pass, and the streamed answer must
// carry CORS headers and expose the length and commit the SDK resumes with.
// Real Bun.serve, real gateway body, the real middleware and contentResponse.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { __resetDashboardOriginsForTests, dashboardCors } from './dashboardOrigins';
import { contentResponse } from './vol/files';

const ORIGIN = 'https://dash.example.test';
beforeEach(() => {
  process.env.PT_DASHBOARD_ORIGINS = ORIGIN;
  __resetDashboardOriginsForTests();
});

const BODY = new Uint8Array(100_000).fill(7);
const gateway = Bun.serve({ port: 0, fetch: () => new Response(BODY, { headers: { 'content-length': String(BODY.length) } }) });

const app = new Hono();
app.use('*', dashboardCors((host) => host.startsWith('app.sbx.')));
app.get('/v1/volumes/:v/files/content', async () =>
  contentResponse(await fetch(`http://127.0.0.1:${gateway.port}/`), new Headers({ 'x-pt-commit': 'vc_1' })));
app.get('/v1/volumes', (c) => c.json({ volumes: [] }));
const cp = Bun.serve({ port: 0, fetch: app.fetch });
afterAll(() => { cp.stop(true); gateway.stop(true); });

const url = (p: string) => `http://127.0.0.1:${cp.port}${p}`;
const list = (v: string | null) => (v ?? '').toLowerCase().split(',').map((s) => s.trim());

test('the preflight for an authorized Range read passes', async () => {
  const res = await fetch(url('/v1/volumes/vol_1/files/content?path=/a'), {
    method: 'OPTIONS',
    headers: { origin: ORIGIN, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,range' },
  });
  expect(res.status).toBe(204);
  expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  expect(list(res.headers.get('access-control-allow-headers'))).toEqual(expect.arrayContaining(['authorization', 'range']));
  expect(list(res.headers.get('access-control-allow-methods'))).toContain('get');
});

test('a streamed download carries CORS and exposes its length and commit', async () => {
  const res = await fetch(url('/v1/volumes/vol_1/files/content?path=/a'), { headers: { origin: ORIGIN } });
  expect(res.status).toBe(200);
  expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  expect(list(res.headers.get('access-control-expose-headers')))
    .toEqual(expect.arrayContaining(['x-pt-content-length', 'x-pt-commit', 'content-range', 'retry-after']));
  expect(res.headers.get('x-pt-content-length')).toBe(String(BODY.length));
  expect((await res.arrayBuffer()).byteLength).toBe(BODY.length);
});

test('a JSON answer carries the same headers', async () => {
  const res = await fetch(url('/v1/volumes'), { headers: { origin: ORIGIN } });
  expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  expect(list(res.headers.get('access-control-expose-headers'))).toContain('x-pt-commit');
});

test('any other origin gets no CORS headers, and a sandbox host preflight is not answered here', async () => {
  const other = await fetch(url('/v1/volumes/vol_1/files/content?path=/a'), { headers: { origin: 'https://evil.example.test' } });
  expect(other.headers.get('access-control-allow-origin')).toBeNull();
  await other.arrayBuffer();
  const pre = await fetch(url('/v1/volumes/vol_1/files/content'), {
    method: 'OPTIONS', headers: { origin: ORIGIN, host: 'app.sbx.example.test', 'access-control-request-method': 'GET' },
  });
  expect(pre.status).toBe(404);
});
