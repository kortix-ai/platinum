import { beforeEach, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const id = 'sbx_01TESTTESTTESTTESTTESTTEST';
const host = `8080-${id.slice(4).toLowerCase()}.sbx.test`;
let revoked = false, unavailable = false, stalled = false, cancelled = false;
let seen: unknown[][] = [];
const row = { sbx_id: id, public_ip: '127.0.0.1', internal_ip: '10.42.1.16', org_id: 'org_test',
  state: 'running', exposed_ports: [8080], metadata: { exposures: { '8080': { public: false, has_token: true } } }, deleted_at: null };
mock.module('./db/client', () => ({
  url: 'postgres://127.0.0.1:1/unused_test', db: { execute: async () => [] },
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => {
    if (!parts.join('').includes('token_revocations')) return Promise.resolve([row]);
    seen.push(values);
    if (stalled) return Object.assign(new Promise(() => {}), { cancel: () => { cancelled = true; } });
    return unavailable ? Promise.reject(new Error('catalogue unavailable')) : Promise.resolve(revoked ? [{ revoked: true }] : []);
  },
}));
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');
const { previewRevocationDenial } = await import('./previewRevocation');
beforeEach(() => { revoked = unavailable = stalled = cancelled = false; seen = []; });
const request = (query = '', headers: Record<string, string> = {}) => new Request(`http://${host}/${query}`, { headers: { host, ...headers } });

for (const carrier of ['query', 'x-pt-token', 'x-pt-preview-token']) {
  test(`revoked ${carrier} token never reaches HTTP upstream or WS admission`, async () => {
    revoked = true;
    const req = carrier === 'query' ? request('?t=fixture-revoked') : request('', { [carrier]: 'fixture-revoked' });
    const http = await proxySandboxRequest(req);
    expect(http.status).toBe(404);
    expect(http.headers.get('x-pt-edge-verdict')).toBe('bad-token');
    const ws = await resolveSandboxWebSocketUpgrade(req);
    expect(ws.kind).toBe('response');
    if (ws.kind === 'response') expect(ws.response.status).toBe(404);
    expect(seen).toEqual([['fixture-revoked'], ['fixture-revoked']]);
  });
}
test('a previously allowed token is refused after revocation, without stale allow caching', async () => {
  const req = request('?t=fixture');
  expect((await resolveSandboxWebSocketUpgrade(req)).kind).toBe('upgrade');
  revoked = true;
  expect((await resolveSandboxWebSocketUpgrade(req)).kind).toBe('response');
});
test('query carrier takes precedence and public/missing-token checks leave HMAC to edge', async () => {
  expect(await previewRevocationDenial(request('?t=query', { 'x-pt-token': 'header' }), false)).toBeNull();
  expect(seen).toEqual([['query']]);
  unavailable = true;
  expect(await previewRevocationDenial(request('?t=query'), true)).toBeNull();
  expect(await previewRevocationDenial(request(), false)).toBeNull();
  expect(seen).toHaveLength(1);
});
test('catalogue failure refuses HTTP and WS rather than forwarding', async () => {
  unavailable = true;
  expect((await proxySandboxRequest(request('?t=fixture'))).status).toBe(503);
  const ws = await resolveSandboxWebSocketUpgrade(request('?t=fixture'));
  expect(ws.kind).toBe('response');
  if (ws.kind === 'response') expect(ws.response.status).toBe(503);
});
test('oversized tokens do not touch the database', async () => {
  expect((await previewRevocationDenial(request('?t=' + 'a'.repeat(8193)), false))?.status).toBe(404);
  expect(seen).toHaveLength(0);
});
test('a stalled catalogue is cancelled and denied within a bounded deadline', async () => {
  stalled = true;
  const start = Date.now();
  expect((await previewRevocationDenial(request('?t=fixture'), false))?.status).toBe(503);
  expect(cancelled).toBe(true);
  expect(Date.now() - start).toBeLessThan(3000);
});
