import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

import { previewVerdicts, revocationSeconds, syncReliabilityMetrics, reliabilityMetricsLines } from './reliabilityMetrics';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const id = 'sbx_01TESTTESTTESTTESTTESTTEST';
const host = `8080-${id.slice(4).toLowerCase()}.sbx.test`;
let revoked = false, unavailable = false, stalled = false, cancelled = false;
let held: { release: () => void } | null = null;
let seen: unknown[][] = [];
const row = { sbx_id: id, public_ip: '127.0.0.1', internal_ip: '10.42.1.16', org_id: 'org_test',
  state: 'running', exposed_ports: [8080], metadata: { exposures: { '8080': { public: false, has_token: true } } }, deleted_at: null };
mock.module('./db/client', () => ({
  url: 'postgres://127.0.0.1:1/unused_test', db: { execute: async () => [] },
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => {
    if (!parts.join('').includes('token_revocations')) return Promise.resolve([row]);
    seen.push(values);
    if (stalled) return Object.assign(new Promise(() => {}), { cancel: () => { cancelled = true; } });
    const answer = () => unavailable ? Promise.reject(new Error('catalogue unavailable')) : Promise.resolve(revoked ? [{ revoked: true }] : []);
    if (held) { const gate = held; return new Promise((resolve) => { gate.release = () => resolve(null); }).then(answer); }
    return answer();
  },
}));
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');
const { previewRevocationDenial } = await import('./previewRevocation');
beforeEach(() => { revoked = unavailable = stalled = cancelled = false; held = null; seen = []; });
const request = (query = '', headers: Record<string, string> = {}) => new Request(`http://${host}/${query}`, { headers: { host, ...headers } });

for (const carrier of ['query', 'x-pt-token', 'x-pt-preview-token']) {
  test(`revoked ${carrier} token never reaches HTTP upstream or WS admission`, async () => {
    revoked = true;
    const t = await mintHmacToken(id, 8080, 600);
    const req = carrier === 'query' ? request('?t=' + t) : request('', { [carrier]: t });
    const http = await proxySandboxRequest(req);
    expect(http.status).toBe(404);
    expect(http.headers.get('x-pt-edge-verdict')).toBe('bad-token');
    const ws = await resolveSandboxWebSocketUpgrade(req);
    expect(ws.kind).toBe('response');
    if (ws.kind === 'response') expect(ws.response.status).toBe(404);
    expect(seen).toEqual([[t], [t]]);
  });
}
test('a token this CP did not sign for this sandbox, or an expired one, never touches the database', async () => {
  revoked = true; // would deny, were it looked up
  const junk = ['fixture', 'not.a-token', 'a'.repeat(4000),
    await mintHmacToken('sbx_01OTHEROTHEROTHEROTHEROTHE', 8080, 600), await mintHmacToken(id, 8080, -10)];
  for (const t of junk) expect(await previewRevocationDenial(request('?t=' + encodeURIComponent(t)), false, id)).toBeNull();
  expect(seen).toHaveLength(0);
  // A re-spelled signed token (non-canonical base64url) is not looked up either; the verifier refuses it.
  // Padding is a re-spelling every token admits (a '-' -> '+' swap is a no-op for a token without '-').
  const t = await mintHmacToken(id, 8080, 600);
  for (const respelled of [t + '=', t.replace('.', '=.'), ' ' + t]) {
    expect(await previewRevocationDenial(request('?t=' + encodeURIComponent(respelled)), false, id)).toBeNull();
  }
  // The WS path still answers the junk with the verifier's 404 bad-token, before any upgrade.
  const ws = await resolveSandboxWebSocketUpgrade(request('?t=fixture'));
  expect(ws.kind).toBe('response');
  if (ws.kind === 'response') expect(ws.response.status).toBe(404);
  expect(seen).toHaveLength(0);
});
test('a signed token on another port or generation is still looked up (revocation is by token)', async () => {
  for (const t of [await mintHmacToken(id, 9090, 600), await mintHmacToken(id, 8080, 600, 3)]) {
    seen = [];
    await previewRevocationDenial(request('?t=' + t), false, id);
    expect(seen).toEqual([[t]]);
  }
});
test('a previously allowed token is refused after revocation, without stale allow caching', async () => {
  const req = request('?t=' + await mintHmacToken(id, 8080, 600));
  expect((await resolveSandboxWebSocketUpgrade(req)).kind).toBe('upgrade');
  revoked = true;
  expect((await resolveSandboxWebSocketUpgrade(req)).kind).toBe('response');
});
// A Kortix App page sends ~200 requests at once with one token; each used to run
// its own SELECT, and prod answered 503 revocation-unavailable to up to half.
test('concurrent requests with one token share one lookup; the next request after it looks up again', async () => {
  const t = await mintHmacToken(id, 8080, 600);
  for (const outcome of ['allowed', 'revoked', 'unavailable'] as const) {
    seen = []; revoked = outcome === 'revoked'; unavailable = outcome === 'unavailable';
    held = { release: () => {} };
    const burst = Array.from({ length: 200 }, () => previewRevocationDenial(request('?t=' + t), false, id));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual([[t]]);
    held.release(); held = null;
    const answers = await Promise.all(burst);
    const expected = outcome === 'allowed' ? null : outcome === 'revoked' ? 404 : 503;
    expect(new Set(answers.map((a) => a?.status ?? null))).toEqual(new Set([expected]));
    await previewRevocationDenial(request('?t=' + t), false, id);
    expect(seen).toEqual([[t], [t]]);
  }
  // Two tokens never share a lookup.
  seen = []; revoked = unavailable = false;
  const other = await mintHmacToken(id, 8080, 601);
  await Promise.all([previewRevocationDenial(request('?t=' + t), false, id), previewRevocationDenial(request('?t=' + other), false, id)]);
  expect(seen.map(([token]) => token).sort()).toEqual([t, other].sort());
});
test('query carrier takes precedence and public/missing-token checks leave HMAC to edge', async () => {
  const q = await mintHmacToken(id, 8080, 600), h = await mintHmacToken(id, 8080, 601);
  expect(await previewRevocationDenial(request('?t=' + q, { 'x-pt-token': h }), false, id)).toBeNull();
  expect(seen).toEqual([[q]]);
  unavailable = true;
  expect(await previewRevocationDenial(request('?t=' + q), true, id)).toBeNull();
  expect(await previewRevocationDenial(request(), false, id)).toBeNull();
  expect(seen).toHaveLength(1);
});
test('catalogue failure refuses HTTP and WS rather than forwarding', async () => {
  unavailable = true;
  const t = await mintHmacToken(id, 8080, 600);
  expect((await proxySandboxRequest(request('?t=' + t))).status).toBe(503);
  const ws = await resolveSandboxWebSocketUpgrade(request('?t=' + t));
  expect(ws.kind).toBe('response');
  if (ws.kind === 'response') expect(ws.response.status).toBe(503);
});
test('oversized tokens do not touch the database', async () => {
  expect((await previewRevocationDenial(request('?t=' + 'a'.repeat(8193)), false, id))?.status).toBe(404);
  expect(seen).toHaveLength(0);
});
test('a stalled catalogue is cancelled and denied within a bounded deadline', async () => {
  stalled = true;
  const start = Date.now();
  expect((await previewRevocationDenial(request('?t=' + await mintHmacToken(id, 8080, 600)), false, id))?.status).toBe(503);
  expect(cancelled).toBe(true);
  expect(Date.now() - start).toBeLessThan(3000);
});

// The CP judges a private port's token BEFORE the 101 (giga network.edge_websocket,
// 2026-10-16: no token got a 101 then close 1011 "upstream error", which a browser
// reads as a crash). Same verdicts as the edge, same verifier.
const verdictOf = async (req: Request) => {
  const r = await resolveSandboxWebSocketUpgrade(req);
  if (r.kind === 'upgrade') return 'upgrade';
  return `${r.response.status} ${(await r.response.text()).match(/(token-required|bad-token|port-not-exposed)/)?.[1] ?? '?'}`;
};
test('a private port without a token is a 404 token-required, never a 101', async () => {
  expect(await verdictOf(request())).toBe('404 token-required');
});
test('a forged, expired, foreign or stale-generation token is a 404 bad-token before the upgrade', async () => {
  expect(await verdictOf(request('?t=not.a-token'))).toBe('404 bad-token');
  expect(await verdictOf(request('?t=' + await mintHmacToken(id, 8080, -10)))).toBe('404 bad-token');
  expect(await verdictOf(request('?t=' + await mintHmacToken('sbx_01OTHEROTHEROTHEROTHEROTHE', 8080, 600)))).toBe('404 bad-token');
  expect(await verdictOf(request('?t=' + await mintHmacToken(id, 9090, 600)))).toBe('404 bad-token');
  expect(await verdictOf(request('?t=' + await mintHmacToken(id, 8080, 600, 3)))).toBe('404 bad-token');
});
test('a valid token on any carrier upgrades', async () => {
  const t = await mintHmacToken(id, 8080, 600);
  expect(await verdictOf(request('?t=' + t))).toBe('upgrade');
  expect(await verdictOf(request('', { 'x-pt-preview-token': t }))).toBe('upgrade');
  expect(await verdictOf(request('', { 'x-daytona-preview-token': t }))).toBe('upgrade');
});
test('a public port needs no token, and a port that is not exposed is refused', async () => {
  const saved = row.metadata.exposures['8080'];
  row.metadata.exposures['8080'] = { public: true, has_token: false } as any;
  try { expect(await verdictOf(request())).toBe('upgrade'); } finally { row.metadata.exposures['8080'] = saved; }
  const other = new Request(`http://9090-${id.slice(4).toLowerCase()}.sbx.test/`, { headers: { host: `9090-${id.slice(4).toLowerCase()}.sbx.test` } });
  expect(await verdictOf(other)).toBe('404 port-not-exposed');
});

// Fixed diagnostics must distinguish the fail-closed deadline from an ordinary
// DB rejection without recording token, sandbox, URL, error or row contents.
afterEach(() => syncReliabilityMetrics(false));
test('opt-in revocation telemetry covers success, revoked, DB error, 2s deadline and genuinely public without changing admission', async () => {
  syncReliabilityMetrics(true); previewVerdicts.reset(); revocationSeconds.reset();
  const t = await mintHmacToken(id, 8080, 600), req = request('?t=' + t);
  expect(await previewRevocationDenial(req, false, id)).toBeNull();
  revoked = true;
  expect((await proxySandboxRequest(req)).status).toBe(404);
  revoked = false; unavailable = true;
  const error = await proxySandboxRequest(req);
  expect(error.status).toBe(503);
  expect(error.headers.get('x-pt-edge-verdict')).toBe('revocation-unavailable');
  unavailable = false; stalled = true;
  const deadline = await proxySandboxRequest(req);
  expect(deadline.status).toBe(503);
  expect(deadline.headers.get('x-pt-edge-verdict')).toBe('revocation-unavailable');
  expect(cancelled).toBe(true);
  const queries = seen.length;
  expect(await previewRevocationDenial(req, true, id)).toBeNull();
  expect(seen).toHaveLength(queries);
  for (const verdict of ['allowed', 'revoked', 'error', 'deadline', 'public']) expect(previewVerdicts.get({ verdict })).toBe(1);
  expect(revocationSeconds.count({ outcome: 'ok' })).toBe(2);
  expect(revocationSeconds.count({ outcome: 'error' })).toBe(1);
  expect(revocationSeconds.count({ outcome: 'deadline' })).toBe(1);
  const text = reliabilityMetricsLines().join('\n');
  for (const secret of [t, id, host, 'catalogue unavailable', 'token_revocations']) expect(text).not.toContain(secret);
  syncReliabilityMetrics(false);
  expect(reliabilityMetricsLines().join('\n')).not.toContain('platinum_revocation_lookup_seconds_count');
  stalled = false;
  await previewRevocationDenial(req, false, id);
  expect(previewVerdicts.get({ verdict: 'allowed' })).toBe(1);
});
