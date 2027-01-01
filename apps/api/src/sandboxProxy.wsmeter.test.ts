// A WEBSOCKET CONNECTION IS ONE REQUEST — counted when the edge ACCEPTS it.
//
// The HTTP path meters once the edge answered without a verdict; the WS path
// had no meter at all, so a Worker or app spoken to over WebSockets was free,
// and one the edge refused (no token) must stay free. Same fake-edge pattern as
// requestMeter.proxy.int.test.ts: PT_EDGE_PORT is read at import, so the fake
// listens first.
import { test, expect } from 'bun:test';

// THE PRECONDITION THIS FILE NEEDS STATED. The request meter admits nothing
// until the configuration has been read once — capturing against an unloaded
// cache would freeze OUR default price and OUR default write mode into a
// receipt, permanently. server.ts awaits loadConfig() before it serves, so a
// real upgrade always arrives after that; this file drives the proxy directly
// and never boots the control plane, so it declares the precondition rather
// than inheriting it. Nothing else here involves config.
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);

const edge = Bun.serve<{ drop?: boolean }>({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    if (new URL(req.url).pathname === '/ws-ok') return srv.upgrade(req, { data: {} }) ? undefined : new Response('no upgrade', { status: 500 });
    if (new URL(req.url).pathname === '/ws-drop') return srv.upgrade(req, { data: { drop: true } }) ? undefined : new Response('no upgrade', { status: 500 });
    return new Response('token-required', { status: 404, headers: { 'x-pt-edge-verdict': 'token-required' } });
  },
  websocket: {
    message() {},
    open(ws) { edgeSockets.open++; if (ws.data?.drop) setTimeout(() => ws.terminate(), 50); },   // the edge dies mid-connection: no close frame
    close() { edgeSockets.closed++; },
  },
});
const edgeSockets = { open: 0, closed: 0 };   // what the host edge sees: one upstream per client, closed when the client goes
process.env.PT_EDGE_PORT = String(edge.port);
const { openSandboxProxyUpstream, closeSandboxProxyUpstream } = await import('./sandboxProxy');
const { pendingRequests } = await import('./requestMeter');

function fakeClientWs(path: string, sbxId: string) {
  const data: any = { kind: 'sandbox-proxy', upstreamUrl: `ws://127.0.0.1:${edge.port}${path}`, sbxId, orgId: 'org_ws_meter_test', userId: null, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  return { data, closed: null as null | [number, string], send() {}, close(code: number, reason: string) { this.closed = [code, reason]; } } as any;
}
const settle = () => new Promise((r) => setTimeout(r, 400));

test('an upgrade the edge accepts counts one request for the sandbox', async () => {
  const ws = fakeClientWs('/ws-ok', 'sbx_WSMETER_OK');
  openSandboxProxyUpstream(ws);
  await settle();
  expect(pendingRequests().get('sbx_WSMETER_OK')).toBe(1);
  expect(ws.closed).toBeNull();
  ws.data.upstream?.close();
});

test('an upgrade the edge refuses counts nothing — and the client is closed, not left hanging', async () => {
  const ws = fakeClientWs('/ws-reject', 'sbx_WSMETER_NO');
  openSandboxProxyUpstream(ws);
  await settle();
  expect(pendingRequests().get('sbx_WSMETER_NO')).toBeUndefined();
  expect(ws.closed?.[0]).toBeGreaterThanOrEqual(1000);   // Bun surfaces the refused handshake as 1002; the point is the client is not left open
});

// THE UPSTREAM DIES WITH THE CLIENT. A reconnecting client (a control-plane
// swap closes every live socket with 1012; the client comes back) opens a new
// upstream each time. If the old upstream outlived the client the control
// plane would hold one host-edge socket per reconnect — 1806 in one seven-minute
// probe on 2026-09-05 — with nothing in a test to say so.
test("closing the client closes its upstream — the host edge sees one close per socket, nothing leaks", async () => {
  const before = { ...edgeSockets };
  const ws = fakeClientWs('/ws-ok', 'sbx_WSLEAK_OPEN');
  openSandboxProxyUpstream(ws);
  await settle();
  expect(edgeSockets.open - before.open).toBe(1);
  closeSandboxProxyUpstream(ws, 1000, 'client went away');
  await settle();
  expect(edgeSockets.closed - before.closed).toBe(1);
  expect(ws.data.upstream?.readyState).toBe(WebSocket.CLOSED);
});

test('…and a client that leaves while the upstream is still connecting leaves no half-open upstream behind', async () => {
  const before = { ...edgeSockets };
  const ws = fakeClientWs('/ws-ok', 'sbx_WSLEAK_EARLY');
  openSandboxProxyUpstream(ws);
  closeSandboxProxyUpstream(ws, 1001, 'gone before open');   // no settle: the upstream is CONNECTING
  await settle();
  expect(edgeSockets.open - before.open).toBe(edgeSockets.closed - before.closed);   // whatever opened, closed
  // The edge leg that finished its handshake after the client left was closed, never attached.
  expect(ws.data.upstream).toBeUndefined();
  expect(pendingRequests().get('sbx_WSLEAK_EARLY')).toBeUndefined();
});

test('a reconnect is a second accepted connection, while an early-close race is never counted', async () => {
  const id = 'sbx_WS_RECONNECT';
  const before = pendingRequests().get(id) ?? 0;
  const first = fakeClientWs('/ws-ok', id);
  openSandboxProxyUpstream(first);
  await settle();
  closeSandboxProxyUpstream(first, 1000, 'reconnect');
  const second = fakeClientWs('/ws-ok', id);
  openSandboxProxyUpstream(second);
  await settle();
  expect(pendingRequests().get(id)).toBe(before + 2);
  closeSandboxProxyUpstream(second, 1000, 'done');
});

test('an edge-side socket that dies without a close frame reaches the client as 1011 naming 1006 — not as a polite 1000', async () => {
  const ws = fakeClientWs('/ws-drop', 'sbx_WSMETER_DROP');
  openSandboxProxyUpstream(ws);
  await settle();
  expect(ws.closed?.[0]).toBe(1011);
  expect(ws.closed?.[1]).toContain('1006');
});
