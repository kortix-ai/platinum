// A preview WebSocket carries a guest message far past Bun's 16 MiB default
// through the real relay: client → control plane (sandboxProxy.ts) → edge
// (apps/edge wsProxy.ts) → guest, each Bun.serve with the production limits
// (PREVIEW_WS_SERVE_LIMITS). A browser's CDP socket sends single messages this
// large (a full-page screenshot, Page.printToPDF). Past a cap, either way, the
// socket closes instead of the call waiting forever.
import { afterAll, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);   // the request meter admits nothing before config is read (see sandboxProxy.wsmeter.test.ts)

const { openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream, drainSandboxProxy, prepareSandboxProxyUpstream } = await import('./sandboxProxy');
const { makeWsProxyHandlers, prepareWsProxy } = await import('../../edge/src/wsProxy');
const { PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES, PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES, PREVIEW_WS_SERVE_LIMITS } = await import('../../edge/src/guestWebSocket');

const MiB = 1024 * 1024;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// 40 MiB of base64, the shape of a CDP screenshot or PDF result.
const BIG = randomBytes(30 * MiB).toString('base64');
const guestCloses: number[] = [];

// The guest app accepts anything and queues whatever it sends (it is not the
// hop under test); `send:<n>` makes it send BIG then n small messages.
const guest = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 400 }); },
  websocket: {
    maxPayloadLength: 1024 * MiB,
    backpressureLimit: 1024 * MiB,
    message(ws, m) {
      const s = String(m);
      if (s.startsWith('send:')) { ws.send(BIG); for (let i = 0; i < Number(s.slice(5)); i++) ws.send(`after-${i}`); return; }
      if (s === 'over') { ws.send('y'.repeat(PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES + 1)); return; }
      ws.send(s.length > 1024 ? `sha:${sha(s)}` : `echo:${s}`);
    },
    close(_ws, code) { guestCloses.push(code); },
  },
});
// The host edge, as apps/edge/src/server.ts serves an upgrade: guest leg first, then the 101.
const edge = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const data: any = { upstreamUrl: `ws://127.0.0.1:${guest.port}/`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
    data.prepared = await prepareWsProxy(data, { pendingBufferBytes: 4 * MiB, sandboxKey: 'wslarge' });
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: { ...makeWsProxyHandlers({ pendingBufferBytes: 4 * MiB, log: () => {} }), ...PREVIEW_WS_SERVE_LIMITS } as any,
});
// The control plane, as apps/api/src/server.ts serves a preview upgrade.
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const data: any = {
      kind: 'sandbox-proxy', upstreamUrl: `ws://127.0.0.1:${edge.port}/`, sbxId: 'sbx_WSLARGE', orgId: 'org_wslarge', userId: null,
      upstreamHeaders: { host: `3000-wslarge.sbx.test` }, pendingFromClient: [], pendingBytes: 0,
    };
    const up = await prepareSandboxProxyUpstream(data);
    if (!up.ok) return up.response;
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    ...PREVIEW_WS_SERVE_LIMITS,
    open(ws) { openSandboxProxyUpstream(ws); },
    message(ws, m) { forwardSandboxProxyMessage(ws, m); },
    drain(ws) { drainSandboxProxy(ws); },
    close(ws, code, reason) { closeSandboxProxyUpstream(ws, code, reason); },
  },
});
afterAll(() => { cp.stop(true); edge.stop(true); guest.stop(true); });

type Seen = { messages: string[]; closed: Promise<{ code: number; reason: string }>; ws: WebSocket };
async function connect(): Promise<Seen> {
  const ws = new WebSocket(`ws://127.0.0.1:${cp.port}/`);
  const messages: string[] = [];
  ws.addEventListener('message', (e) => messages.push(String(e.data)));
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.addEventListener('close', (e) => r({ code: e.code, reason: e.reason })));
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  return { messages, closed, ws };
}
const until = async (cond: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(10);
};

test('a 40 MiB guest message reaches the client intact, and the messages behind it are not dropped', async () => {
  const c = await connect();
  c.ws.send('send:5');
  await until(() => c.messages.length >= 6);
  expect(c.messages.length).toBe(6);
  expect(c.messages[0]!.length).toBe(BIG.length);
  expect(sha(c.messages[0]!)).toBe(sha(BIG));
  expect(c.messages.slice(1)).toEqual(['after-0', 'after-1', 'after-2', 'after-3', 'after-4']);
  c.ws.close(1000);
}, 30_000);

test('a client message up to the 8 MiB cap reaches the guest intact, and the one behind it too', async () => {
  const c = await connect();
  const atCap = BIG.slice(0, PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES);
  expect(atCap.length).toBe(8 * MiB);
  c.ws.send(atCap);
  c.ws.send('next');
  await until(() => c.messages.length >= 2);
  expect(c.messages).toEqual([`sha:${sha(atCap)}`, 'echo:next']);
  c.ws.close(1000);
}, 30_000);

test('a guest message over the cap closes the client with 1009 instead of hanging', async () => {
  const c = await connect();
  c.ws.send('over');
  const r = await Promise.race([c.closed, Bun.sleep(20_000).then(() => null)]);
  expect(r?.code).toBe(1009);
  expect(r?.reason).toBe('guest message too big');
  expect(c.messages).toEqual([]);
}, 30_000);

test('a 40 MiB client message closes the socket and the guest leg instead of hanging', async () => {
  const c = await connect();
  const before = guestCloses.length;
  c.ws.send(BIG);
  const r = await Promise.race([c.closed, Bun.sleep(20_000).then(() => null)]);
  // Bun.serve drops a connection whose message is over maxPayloadLength without a close frame.
  expect(r?.code).toBe(1006);
  await until(() => guestCloses.length > before);
  expect(guestCloses.length).toBe(before + 1);
  expect(c.messages).toEqual([]);
}, 30_000);
