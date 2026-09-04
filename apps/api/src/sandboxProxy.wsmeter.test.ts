// A WEBSOCKET CONNECTION IS ONE REQUEST — counted when the edge ACCEPTS it.
//
// The HTTP path meters once the edge answered without a verdict; the WS path
// had no meter at all, so a Worker or app spoken to over WebSockets was free,
// and one the edge refused (no token) must stay free. Same fake-edge pattern as
// requestMeter.proxy.int.test.ts: PT_EDGE_PORT is read at import, so the fake
// listens first.
import { test, expect } from 'bun:test';

const edge = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    if (new URL(req.url).pathname === '/ws-ok') return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 500 });
    return new Response('token-required', { status: 404, headers: { 'x-pt-edge-verdict': 'token-required' } });
  },
  websocket: { message() {}, open() {}, close() {} },
});
process.env.PT_EDGE_PORT = String(edge.port);
const { openSandboxProxyUpstream } = await import('./sandboxProxy');
const { pendingRequests } = await import('./requestMeter');

function fakeClientWs(path: string, sbxId: string) {
  const data: any = { kind: 'sandbox-proxy', upstreamUrl: `ws://127.0.0.1:${edge.port}${path}`, sbxId, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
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
