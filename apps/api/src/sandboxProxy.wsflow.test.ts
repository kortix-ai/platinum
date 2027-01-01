// A preview WebSocket on the control plane: its edge leg (apps/edge/src/guestWebSocket.ts)
// names the sandbox to the edge, pauses while the browser is backed up instead of
// dropping, and every open socket holds one slot in a pool of its own.
import { afterAll, expect, test } from 'bun:test';
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);   // the request meter admits nothing before config is read (sandboxProxy.wsmeter.test.ts)

const seenHosts: string[] = [];
const edge = Bun.serve<{ path: string }>({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    seenHosts.push(req.headers.get('host') ?? '');
    const path = new URL(req.url).pathname;
    if (path === '/revoked') return new Response('token-revoked', { status: 404, headers: { 'x-pt-edge-verdict': 'token-revoked' } });
    if (path === '/broken') return new Response('oops', { status: 500 });
    // The guest picks the SECOND protocol the browser offered.
    const headers = path === '/pick-second' ? { 'Sec-WebSocket-Protocol': 'graphql-ws' } : undefined;
    return srv.upgrade(req, { data: { path }, ...(headers ? { headers } : {}) }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    open(ws) { if (ws.data.path === '/many') for (let i = 0; i < 40; i++) ws.send(`m${i}`); },
    message(ws, m) { ws.send(m); },
  },
});
afterAll(() => { edge.stop(true); });
process.env.PT_EDGE_PORT = String(edge.port);
const { openSandboxProxyUpstream, closeSandboxProxyUpstream, drainSandboxProxy, forwardSandboxProxyMessage, sandboxProxyWsBudgetDiagnostics, prepareSandboxProxyUpstream, abandonSandboxProxyUpstream, cpWsBudgetLimitsFromEnv, CP_WS_BUDGET_DEFAULT_BYTES, CP_WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES } = await import('./sandboxProxy');
const { pendingRequests } = await import('./requestMeter');
const { acquireProxyWebSocket, proxyWebSocketStats, proxyWebSocketLimitsFromEnv, _resetProxyWebSocketsForTests, ProxyAdmissionRefused, PROXY_WS_DEFAULT_MAX_PER_SANDBOX, acquireProxyResponse, _resetProxyAdmissionForTests } = await import('./proxyAdmission');

const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await settle(10); }
}
function browser(path: string, sbxId: string, host = `3000-${sbxId.toLowerCase()}.sbx.example`) {
  const data: any = { kind: 'sandbox-proxy', upstreamUrl: `ws://127.0.0.1:${edge.port}${path}`, sbxId, orgId: 'org_wsflow', userId: null,
    upstreamHeaders: { host, 'x-forwarded-proto': 'https' }, pendingFromClient: [], pendingBytes: 0 };
  const b = {
    data, got: [] as string[], closed: null as null | [number, string], nextSend: [] as number[],
    send(m: any) { b.got.push(typeof m === 'string' ? m : `bin:${m.byteLength}`); return b.nextSend.shift() ?? 1; },
    close(code: number, reason: string) { if (!b.closed) b.closed = [code, reason]; },
  };
  return b as any;
}

test('the edge is told which sandbox: the Host the control plane resolved, not the edge\'s address', async () => {
  const b = browser('/echo', 'sbx_WSFLOW_HOST');
  openSandboxProxyUpstream(b);
  await until(() => b.data.upstream !== undefined);
  expect(seenHosts.at(-1)).toBe('3000-sbx_wsflow_host.sbx.example');
  forwardSandboxProxyMessage(b, 'ping');
  await until(() => b.got.length === 1);
  expect(b.got).toEqual(['ping']);
  closeSandboxProxyUpstream(b, 1000, 'done');
});

test('a browser that is backed up pauses the edge leg: nothing past the backed-up message until it drains, and nothing is lost', async () => {
  // Before: Bun's client could not be paused, so Bun.serve held 16 MiB and then dropped every further message.
  const b = browser('/many', 'sbx_WSFLOW_PAUSE');
  b.nextSend = [-1];
  openSandboxProxyUpstream(b);
  await until(() => b.got.length >= 1);
  await settle(150);
  expect(b.got).toEqual(['m0']);
  expect(sandboxProxyWsBudgetDiagnostics().heldBytes).toBeGreaterThan(0);
  drainSandboxProxy(b);
  await until(() => b.got.length === 40);
  expect(b.got).toEqual(Array.from({ length: 40 }, (_, i) => `m${i}`));
  closeSandboxProxyUpstream(b, 1000, 'done');
  await settle();
  expect(sandboxProxyWsBudgetDiagnostics().heldBytes).toBe(0);
});

test('a counted socket to an app is held back and let go on as any other, and each message is counted once', async () => {
  const { Visit } = await import('./telemetry/requests');
  const b = browser('/many', 'sbx_WSFLOW_COUNTED');
  const visit = b.data.visit = new Visit(true);
  let buffered = Infinity;
  b.getBufferedAmount = () => buffered;
  b.nextSend = [-1];
  openSandboxProxyUpstream(b);
  await until(() => b.got.length >= 1);
  drainSandboxProxy(b); // some was written, and it is still backed up
  await settle(150);
  expect(b.got).toEqual(['m0']);
  expect(visit).toMatchObject({ messages: 1, bytesOut: 2 }); // it waits in the browser's buffer, and goes
  buffered = 0;
  drainSandboxProxy(b);
  await until(() => b.got.length === 40);
  expect(visit).toMatchObject({ messages: 40, bytesOut: b.got.join('').length, bytesIn: 0 });
  closeSandboxProxyUpstream(b, 1000, 'done');
});

test('a message that the browser was not sent is not counted: dropped, or its send threw', async () => {
  const { Visit } = await import('./telemetry/requests');
  const dropped = browser('/many', 'sbx_WSFLOW_DROPPED');
  dropped.data.visit = new Visit(true);
  dropped.nextSend = [1, 0];
  openSandboxProxyUpstream(dropped);
  await until(() => dropped.closed !== null);
  expect(dropped.got).toEqual(['m0', 'm1']);
  expect(dropped.closed[0]).toBe(1011);                      // the 0 reached the edge leg
  expect(dropped.data.visit).toMatchObject({ messages: 1, bytesOut: 2 });
  closeSandboxProxyUpstream(dropped, 1011, 'done');

  const threw = browser('/many', 'sbx_WSFLOW_THREW');
  threw.data.visit = new Visit(true);
  threw.send = () => { throw new Error('gone'); };
  openSandboxProxyUpstream(threw);
  await until(() => threw.closed !== null);
  expect(threw.closed[0]).toBe(1011);                        // and so did the throw
  expect(threw.data.visit).toMatchObject({ messages: 0, bytesOut: 0 });
  closeSandboxProxyUpstream(threw, 1011, 'done');
});

test('an upgrade that fails after the edge accepted is the 500 it is answered with, and a 499 only when the visitor left', () => {
  for (const [signal, status] of [[undefined, 500], [new AbortController().signal, 500], [AbortSignal.abort(), 499]] as const) {
    const b = browser('/echo', 'sbx_WSFLOW_ABANDONED'), said: number[] = [];
    b.data.visit = { answered: (n: number) => said.push(n) };
    abandonSandboxProxyUpstream(b.data, signal);
    expect(said).toEqual([status]);
  }
});

test('preview WebSockets have a pool of their own: 1024 per sandbox by default, and a sandbox at its cap still gets preview HTTP', () => {
  _resetProxyWebSocketsForTests(); _resetProxyAdmissionForTests();
  expect(PROXY_WS_DEFAULT_MAX_PER_SANDBOX).toBe(1024);
  const held = Array.from({ length: PROXY_WS_DEFAULT_MAX_PER_SANDBOX }, () => acquireProxyWebSocket('sbx_busy'));
  expect(() => acquireProxyWebSocket('sbx_busy')).toThrow(ProxyAdmissionRefused);
  const other = acquireProxyWebSocket('sbx_quiet');
  const http = acquireProxyResponse('sbx_busy');
  for (const r of held) r();
  other(); http();
  expect(proxyWebSocketStats().active).toBe(0);
  _resetProxyWebSocketsForTests(); _resetProxyAdmissionForTests();
});

test('pool and budget knobs: defaults, clamping, a per-address cap by default (proxyAdmission.test.ts holds the budget invariant)', () => {
  expect(proxyWebSocketLimitsFromEnv({})).toEqual({ maxActive: 16_384, maxPerSandbox: 1024, maxPerIp: 256 });
  expect(proxyWebSocketLimitsFromEnv({ PT_PROXY_WS_MAX_ACTIVE: '10', PT_PROXY_WS_MAX_PER_SANDBOX: '50', PT_PROXY_WS_MAX_PER_IP: '20' })).toEqual({ maxActive: 10, maxPerSandbox: 10, maxPerIp: 10 });
  expect(proxyWebSocketLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '1' }).maxActive).toBe(16_384);
  expect(cpWsBudgetLimitsFromEnv({})).toEqual({ maxBytes: CP_WS_BUDGET_DEFAULT_BYTES, maxPerSandboxBytes: CP_WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES });
  expect(cpWsBudgetLimitsFromEnv({ PT_CP_WS_BUDGET_BYTES: '1000', PT_CP_WS_BUDGET_PER_SANDBOX_BYTES: '5000' })).toEqual({ maxBytes: 1000, maxPerSandboxBytes: 1000 });
  expect(cpWsBudgetLimitsFromEnv({ PT_CP_WS_BUDGET_BYTES: 'x' }).maxBytes).toBe(CP_WS_BUDGET_DEFAULT_BYTES);
});

test('closing the browser releases its pool slot exactly once, even when close is reported twice', async () => {
  _resetProxyWebSocketsForTests();
  const b = browser('/echo', 'sbx_WSFLOW_SLOT');
  b.data.release = acquireProxyWebSocket('sbx_WSFLOW_SLOT');
  openSandboxProxyUpstream(b);
  await until(() => b.data.upstream !== undefined);
  expect(proxyWebSocketStats().active).toBe(1);
  closeSandboxProxyUpstream(b, 1000, 'done');
  closeSandboxProxyUpstream(b, 1000, 'again');
  expect(proxyWebSocketStats().active).toBe(0);
});

test('the edge is dialled before the browser\'s 101: the browser is told the protocol the guest picked, and the meter counts once, on open', async () => {
  const id = 'sbx_WSFLOW_PROTO';
  const before = pendingRequests().get(id) ?? 0;
  const b = browser('/pick-second', id);
  b.data.upstreamHeaders['sec-websocket-protocol'] = 'graphql-transport-ws, graphql-ws';
  const up = await prepareSandboxProxyUpstream(b.data);
  expect(up).toEqual({ ok: true, protocol: 'graphql-ws' });
  expect(pendingRequests().get(id) ?? 0).toBe(before);       // not counted until the browser's socket opens
  openSandboxProxyUpstream(b);
  expect(pendingRequests().get(id)).toBe(before + 1);
  forwardSandboxProxyMessage(b, 'subscribe');
  await until(() => b.got.length === 1);
  expect(b.got).toEqual(['subscribe']);
  closeSandboxProxyUpstream(b, 1000, 'done');
});

test('an edge refusal before the 101 is that status (404 stays 404), anything else is 502, and neither is counted', async () => {
  const id = 'sbx_WSFLOW_REFUSED';
  const before = pendingRequests().get(id) ?? 0;
  const r1 = await prepareSandboxProxyUpstream(browser('/revoked', id).data);
  expect(r1.ok).toBe(false);
  expect(!r1.ok && r1.response.status).toBe(404);
  const r2 = await prepareSandboxProxyUpstream(browser('/broken', id).data);
  expect(!r2.ok && r2.response.status).toBe(502);
  expect(pendingRequests().get(id) ?? 0).toBe(before);
});

test('a browser upgrade that fails after the edge accepted closes the edge leg and counts nothing', async () => {
  const id = 'sbx_WSFLOW_ABANDON';
  const before = pendingRequests().get(id) ?? 0;
  const b = browser('/echo', id);
  expect((await prepareSandboxProxyUpstream(b.data)).ok).toBe(true);
  abandonSandboxProxyUpstream(b.data);
  expect(b.data.prepared).toBeUndefined();
  await settle();
  expect(pendingRequests().get(id) ?? 0).toBe(before);
  expect(sandboxProxyWsBudgetDiagnostics().heldBytes).toBe(0);
});

test('server.ts: both preview upgrade sites dial the edge before the 101, name its protocol, release the slot when anything fails, and Bun.serve forwards drain to the tunnel', () => {
  const src = require('node:fs').readFileSync(new URL('./server.ts', import.meta.url), 'utf8') as string;
  const sites = [...src.matchAll(/const r = await resolveSandboxWebSocketUpgrade\([^)]*\);\s*if \(r\.kind === 'response'\) return r\.response;[\s\S]{0,300}?const up = await prepareSandboxProxyUpstream\(r\.data, req\.signal\);\s*if \(!up\.ok\) \{ r\.data\.release\?\.\(\); return up\.response; \}[\s\S]{0,300}?'Sec-WebSocket-Protocol': up\.protocol[\s\S]{0,120}?if \(!ok\) \{ abandonSandboxProxyUpstream\(r\.data, req\.signal\); r\.data\.release\?\.\(\); \}/g)];
  expect(sites.length).toBe(2);
  expect(src).toMatch(/drain\(ws\) \{\s*if \(\(ws\.data as any\)\?\.kind === 'sandbox-proxy'\) drainSandboxProxy\(ws as any\);/);
});
