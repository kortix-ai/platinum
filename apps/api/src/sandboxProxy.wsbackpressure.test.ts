// The WebSocket relay holds at most a bounded amount of memory per connection.
//  - guest → client: Bun's WebSocket client accepts a message of any size and
//    Bun.serve's send() queues the first one whole, so one huge guest message
//    was that much control-plane memory. Over SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES
//    it is dropped and both legs close 1009.
//  - client → guest: a guest that stops reading left every client message
//    queued in the upstream socket. Past SANDBOX_PROXY_WS_MAX_UPSTREAM_BUFFERED_BYTES
//    both legs close 1009 and the upstream is dropped.
import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);   // the request meter admits nothing before config is read (see sandboxProxy.wsmeter.test.ts)

const MiB = 1024 * 1024;
const edgeCloses: Array<{ path: string; code: number }> = [];
// The host edge with a guest behind it that answers with one message of the size in the path.
const edge = Bun.serve<{ path: string; send: string | Uint8Array }>({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    const p = new URL(req.url).pathname;
    const send = p === '/text' ? '€'.repeat(43 * MiB)           // 43 Mi characters, 129 MiB of UTF-8
      : new Uint8Array(Number(p.slice(1)));
    return srv.upgrade(req, { data: { path: p, send } }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    open(ws) { ws.send(ws.data.send); },
    message() {},
    close(ws, code) { edgeCloses.push({ path: ws.data.path, code }); },
  },
});
// A guest that completes the handshake and then never reads another byte.
const stalled = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      const st = s as any;
      if (st.upgraded) return;
      st.head = (st.head ?? '') + Buffer.from(chunk).toString('latin1');
      if (!st.head.includes('\r\n\r\n')) return;
      const key = /sec-websocket-key:\s*(\S+)/i.exec(st.head)![1];
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      s.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
      st.upgraded = true;
      s.pause();
    },
    error() {},
  },
});
afterAll(() => { edge.stop(true); stalled.stop(true); });

const {
  openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream,
  SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES, SANDBOX_PROXY_WS_MAX_UPSTREAM_BUFFERED_BYTES,
} = await import('./sandboxProxy');

function client(upstreamUrl: string) {
  const data: any = { kind: 'sandbox-proxy', upstreamUrl, sbxId: 'sbx_WSBP', orgId: 'org_wsbp', userId: null, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  return {
    data, relayed: [] as number[], closed: null as null | [number, string],
    send(m: string | ArrayBuffer) { this.relayed.push(typeof m === 'string' ? Buffer.byteLength(m) : m.byteLength); return 1; },
    close(code: number, reason: string) { this.closed ??= [code, reason]; },
  } as any;
}
const until = async (cond: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(10);
};

test('the caps', () => {
  expect(SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES).toBe(128 * MiB);
  expect(SANDBOX_PROXY_WS_MAX_UPSTREAM_BUFFERED_BYTES).toBe(32 * MiB);
});

test('a guest message of exactly the cap is relayed and the connection stays open', async () => {
  const ws = client(`ws://127.0.0.1:${edge.port}/${SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES}`);
  openSandboxProxyUpstream(ws);
  await until(() => ws.relayed.length > 0);
  expect(ws.relayed).toEqual([SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES]);
  expect(ws.closed).toBeNull();
  closeSandboxProxyUpstream(ws, 1000, 'done');
});

test('a guest message one byte over the cap is dropped and both legs close 1009', async () => {
  const path = `/${SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES + 1}`;
  const ws = client(`ws://127.0.0.1:${edge.port}${path}`);
  openSandboxProxyUpstream(ws);
  const guestSaw = () => edgeCloses.filter((c) => c.path === path).map((c) => c.code);
  await until(() => ws.closed !== null && guestSaw().length > 0);
  expect(ws.relayed).toEqual([]);
  expect(ws.closed?.[0]).toBe(1009);
  expect(guestSaw()).toEqual([1009]);
});

test('a text message is measured in UTF-8 bytes, not characters', async () => {
  const ws = client(`ws://127.0.0.1:${edge.port}/text`);
  openSandboxProxyUpstream(ws);
  await until(() => ws.closed !== null);
  expect(ws.relayed).toEqual([]);
  expect(ws.closed?.[0]).toBe(1009);
});

test('a guest that stops reading: past the buffered cap both legs close 1009 and the backlog is dropped', async () => {
  const ws = client(`ws://127.0.0.1:${stalled.port}/`);
  openSandboxProxyUpstream(ws);
  await until(() => ws.data.upstream?.readyState === WebSocket.OPEN);
  expect(ws.data.upstream.readyState).toBe(WebSocket.OPEN);
  const chunk = new Uint8Array(MiB);
  let sent = 0;
  for (; sent < 64 && ws.closed === null; sent++) forwardSandboxProxyMessage(ws, chunk);
  expect(ws.closed?.[0]).toBe(1009);
  // Closed soon after the backlog passed 32 MiB, not after 64. The kernel's
  // socket buffer absorbs a few MiB first, more on a loaded machine (35 seen).
  expect(sent).toBeLessThanOrEqual(40);
  await until(() => ws.data.upstream.readyState === WebSocket.CLOSED);
  expect(ws.data.upstream.readyState).toBe(WebSocket.CLOSED);
  // Nothing more is queued for a guest that has gone.
  forwardSandboxProxyMessage(ws, chunk);
  expect(ws.data.upstream.bufferedAmount).toBe(0);
});

test('a guest that reads keeps the connection however much the client sends', async () => {
  const ws = client(`ws://127.0.0.1:${edge.port}/1`);
  openSandboxProxyUpstream(ws);
  await until(() => ws.relayed.length > 0);
  const chunk = new Uint8Array(MiB);
  for (let i = 0; i < 64; i++) {
    forwardSandboxProxyMessage(ws, chunk);
    await until(() => ws.data.upstream.bufferedAmount < 8 * MiB);
  }
  expect(ws.closed).toBeNull();
  closeSandboxProxyUpstream(ws, 1000, 'done');
});
