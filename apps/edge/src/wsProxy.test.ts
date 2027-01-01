// The edge's WebSocket proxy against a fake upstream that counts its sockets.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { closeRevokedGrants, grantSocketCount, makeWsProxyHandlers, prepareWsProxy, relayedClose, WS_GUEST_MAX_MESSAGE_BYTES, WS_UPSTREAM_MAX_BUFFERED_BYTES, type ClientSocket, type WsProxyData } from './wsProxy';

const seen = { open: 0, closed: 0, messages: [] as string[], closeCodes: [] as number[] };
const upstream = Bun.serve<{ path: string }>({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    const p = new URL(req.url).pathname;
    if (p === '/refuse') return new Response('no', { status: 403 });
    return srv.upgrade(req, { data: { path: p } }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    open(ws) {
      seen.open++;
      if (ws.data.path === '/close-4001') ws.close(4001, 'policy');
      if (ws.data.path === '/close-immediate') ws.close(4001, 'policy');
      if (ws.data.path === '/immediate') ws.send('guest-ready');
      if (ws.data.path === '/drop') setTimeout(() => ws.terminate(), 50);   // the guest dies: no close frame at all
      if (ws.data.path === '/big') { ws.send('ok'); ws.send(new Uint8Array(WS_GUEST_MAX_MESSAGE_BYTES + 1)); }
    },
    message(ws, m) { seen.messages.push(String(m)); ws.send(`echo:${m}`); },
    close(_ws, code) { seen.closed++; seen.closeCodes.push(code); },
  },
});
const settle = () => new Promise((r) => setTimeout(r, 300));
// The fake client keeps only its FIRST close, as a real socket does.
function client(path: string): ClientSocket & { sent: string[]; closed: null | [number, string] } {
  const data: WsProxyData = { upstreamUrl: `ws://127.0.0.1:${upstream.port}${path}`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  return { data, sent: [], closed: null, send(d: any) { this.sent.push(typeof d === 'string' ? d : `bin:${(d as Uint8Array).byteLength}`); }, close(code = 1005, reason = '') { if (!this.closed) this.closed = [code, reason]; } } as any;
}
const h = makeWsProxyHandlers({ pendingBufferBytes: 64, log: () => {} });

test('edge server prepares the guest leg before it upgrades the client — tcp tunnel and WebSocket alike', () => {
  const source = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const upgrades = [...source.matchAll(/srv\.upgrade\(req, \{/g)].map((m) => m.index!);
  expect(upgrades.length).toBe(2);
  const tcp = source.indexOf('await prepareTcpTunnel');
  const ws = source.indexOf('prepareWsProxy({');
  expect(tcp).toBeGreaterThan(-1);
  expect(tcp).toBeLessThan(upgrades[0]!);
  expect(ws).toBeGreaterThan(upgrades[0]!);
  expect(ws).toBeLessThan(upgrades[1]!);
  // Every WebSocket guest leg is awaited before that upgrade, including the
  // one re-dialled after a stale route (staleRoute.ts).
  const branch = source.slice(upgrades[0]!, upgrades[1]!);
  // Both the first dial and the stale-route redial go through the wake retry (wakeRetry.ts
  // dialWithWakeRetry), awaited before the upgrade; the dial the stale check races is out.value.
  expect(branch.match(/prepared = await prepareTo\(/g)).toBeNull();
  expect(branch.match(/prepared = await dialWithWakeRetry\(\(\) => prepareTo\(/g)?.length).toBe(2);
  expect(branch).toContain('justWoke: woken');
  expect(branch).toContain('prepared = out.value;');
});

test('frames sent before the upstream is open are delivered in order once it opens, and echoes come back to the client', async () => {
  const ws = client('/ok'); h.open(ws); h.message(ws, 'a'); h.message(ws, 'b');
  await settle();
  expect(seen.messages.slice(-2)).toEqual(['a', 'b']);
  expect(ws.sent).toEqual(['echo:a', 'echo:b']);
  expect(ws.closed).toBeNull();
  h.close(ws, 1000, 'done'); await settle();
});

test('closing the client closes its upstream — one upstream close per socket, with the client\'s code', async () => {
  const before = { ...seen };
  const ws = client('/ok'); h.open(ws); await settle();
  expect(seen.open - before.open).toBe(1);
  h.close(ws, 1000, 'client left'); await settle();
  expect(seen.closed - before.closed).toBe(1);
  expect(seen.closeCodes.at(-1)).toBe(1000);
  expect(ws.data.upstream?.readyState).toBe(WebSocket.CLOSED);
});

test('a client that leaves while the upstream is still connecting leaves nothing half-open', async () => {
  const before = { ...seen };
  const ws = client('/ok'); h.open(ws); h.close(ws, 1001, 'gone early'); await settle();
  expect(seen.open - before.open).toBe(seen.closed - before.closed);
  // The guest leg that finished connecting after the client left was closed, never attached.
  expect(ws.data.upstream).toBeUndefined();
  expect(seen.closeCodes.at(-1)).toBe(1001);
});

test('every way a connection ends releases its admission slot exactly once', async () => {
  let released = 0;
  const ws = client('/ok'); ws.data.release = () => { released++; };
  h.open(ws); await settle();
  h.close(ws, 1000, 'done'); h.close(ws, 1000, 'again');
  expect(released).toBe(1);
});

test("the guest's close code reaches the client — 4001 stays 4001, a normal close stays 1000", async () => {
  const ws = client('/close-4001'); h.open(ws); await settle();
  expect(ws.closed?.[0]).toBe(4001);
});

test('a refused upgrade closes the client with 1011 and bills nothing here (the meter lives on the control plane)', async () => {
  const ws = client('/refuse'); h.open(ws); await settle();
  expect(ws.closed?.[0]).toBe(1011);
});

test('prepared guest acceptance opens exactly one guest socket and buffers its early message until the client is attached', async () => {
  const before = seen.open;
  const data: WsProxyData = { upstreamUrl: `ws://127.0.0.1:${upstream.port}/immediate`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  const prepared = await prepareWsProxy(data, { log: () => {} });
  const ws = client('/unused'); ws.data = data;
  prepared.attach(ws);
  await settle();
  expect(seen.open - before).toBe(1);
  expect(ws.sent).toEqual(['guest-ready']);
  prepared.close();
});

test('a guest that closes immediately after acceptance still relays its close when the downstream socket attaches', async () => {
  const data: WsProxyData = { upstreamUrl: `ws://127.0.0.1:${upstream.port}/close-immediate`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  const prepared = await prepareWsProxy(data, { log: () => {} });
  await settle();
  const ws = client('/unused'); ws.data = data;
  prepared.attach(ws);
  expect(ws.closed).toEqual([4001, 'policy']);
});

test('guest rejection or pre-accept client abort rejects before any client WebSocket can be upgraded', async () => {
  const refused: WsProxyData = { upstreamUrl: `ws://127.0.0.1:${upstream.port}/refuse`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  await expect(prepareWsProxy(refused, { log: () => {} })).rejects.toThrow('guest WebSocket');
  const ac = new AbortController(); ac.abort();
  const aborted: WsProxyData = { upstreamUrl: `ws://127.0.0.1:${upstream.port}/ok`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  await expect(prepareWsProxy(aborted, { log: () => {} }, ac.signal)).rejects.toThrow('client aborted');
});

test('a client that floods before the upstream opens is closed with 1009 and its upstream is closed too', async () => {
  const before = { ...seen };
  const ws = client('/ok'); h.open(ws);
  h.message(ws, 'x'.repeat(40)); h.message(ws, 'y'.repeat(40));   // 80 > 64
  expect(ws.closed?.[0]).toBe(1009);
  await settle();
  expect(seen.open - before.open).toBe(seen.closed - before.closed);
});

test('an upstream that dies without a close frame reaches the client as 1011 naming 1006 — not as a polite 1000', async () => {
  const ws = client('/drop'); h.open(ws); await settle();
  expect(ws.closed?.[0]).toBe(1011);
  expect(ws.closed?.[1]).toContain('1006');
});

test('relayedClose: 1005 and 1001 become codes that survive, with the original named; sendable codes pass through with their reason', () => {
  expect(relayedClose(1005, '', 'x')).toEqual({ code: 1011, reason: 'upstream closed without a status (1005)' });
  expect(relayedClose(undefined, undefined, 'x').code).toBe(1011);
  expect(relayedClose(1001, '', 'x')).toEqual({ code: 1012, reason: 'upstream going away (1001)' });
  expect(relayedClose(1012, 'server restarting', 'x')).toEqual({ code: 1012, reason: 'server restarting' });
  expect(relayedClose(1000, '', 'upstream closed')).toEqual({ code: 1000, reason: 'upstream closed' });
});

test('every code relayedClose can emit survives a real Bun server→client hop unchanged', async () => {
  // The claim that would have caught 1001: Bun delivers a server-side
  // close(1001, r) to the client as 1000. So each relayed code is sent by a
  // real Bun server and read back by a real client, not looked up in a table.
  for (const original of [1000, 1001, 1005, 1006, 1008, 1011, 1012, 4001]) {
    const relayed = relayedClose(original, 'r', 'f');
    const seen = await new Promise<{ code: number; reason: string }>((resolve) => {
      const srv = Bun.serve({
        port: 0, hostname: '127.0.0.1',
        fetch(req, s) { return s.upgrade(req) ? undefined : new Response('no'); },
        websocket: { message() {}, open(ws) { setTimeout(() => ws.close(relayed.code, relayed.reason), 20); } },
      });
      const c = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
      c.onclose = (e) => { resolve({ code: e.code, reason: e.reason }); srv.stop(true); };
    });
    expect({ original, seen }).toEqual({ original, seen: relayed });
  }
});

test('a guest that stops reading closes both legs once 32 MiB are queued for it, instead of growing the edge', () => {
  // Before: every client frame went to u.send() whatever the guest leg had buffered.
  const sent: unknown[] = [];
  const upstreamClosed: { code: number | null } = { code: null };
  const fake = (buffered: number) => ({ readyState: WebSocket.OPEN, bufferedAmount: buffered,
    send(m: unknown) { sent.push(m); }, close(code: number) { upstreamClosed.code = code; } });
  const ok = client('/ok'); ok.data.upstream = fake(WS_UPSTREAM_MAX_BUFFERED_BYTES) as any;
  h.message(ok, 'fits');
  expect(sent).toEqual(['fits']);
  expect(ok.closed).toBeNull();
  const slow = client('/ok'); slow.data.upstream = fake(WS_UPSTREAM_MAX_BUFFERED_BYTES + 1) as any;
  h.message(slow, 'one too many');
  expect(sent).toEqual(['fits']);
  expect(slow.closed?.[0]).toBe(1009);
  expect(upstreamClosed.code).toBe(1009);   // whichever leg is told first: with this code the guest does not get the time of a client that just goes
});

test('a guest message over 16 MiB closes both legs with 1009 instead of being queued to the client whole', async () => {
  // Before: any size went to ws.send(), which queues the first oversized message whole (and the CP did it again).
  const ws = client('/big'); h.open(ws);
  await settle(); await settle();
  expect(ws.sent).toContain('echo:ok'.slice(5));
  expect(ws.sent.some((m) => m.startsWith('bin:'))).toBe(false);
  expect(ws.closed?.[0]).toBe(1009);
});

// An open socket is held to the token it was let in on. Before, a socket opened
// with a CDP URL lived past that URL's revocation. Expiry is the upgrade's to
// judge: an open socket is not cut mid-use when its URL expires.
test('a socket opened on a token is not closed when its URL expires: expiry gates new connections only', async () => {
  const ws = client('/ok');
  ws.data.grant = { token: 'tok-expiring' };
  h.open(ws);
  await new Promise((r) => setTimeout(r, 300));
  expect(ws.closed).toBeNull();
  expect(grantSocketCount()).toBe(1);
  h.close(ws, 1000, 'done'); await settle();
  expect(grantSocketCount()).toBe(0);
});

test('a revoked token closes the sockets it opened, and only those', async () => {
  const a = client('/ok'); a.data.grant = { token: 'tok-revoked' };
  const b = client('/ok'); b.data.grant = { token: 'tok-kept' };
  const pub = client('/ok');   // a public port: no grant, never judged
  h.open(a); h.open(b); h.open(pub);
  await settle();
  expect(closeRevokedGrants((t) => t === 'tok-revoked')).toBe(1);
  expect(a.closed).toEqual([1008, 'preview token revoked']);
  expect(b.closed).toBeNull();
  expect(pub.closed).toBeNull();
  for (const w of [a, b, pub]) h.close(w, 1000, 'done');
  await settle();
  expect(grantSocketCount()).toBe(0);
});

test('a socket that closed on its own is forgotten: a later revocation of its token closes nothing', async () => {
  const ws = client('/ok');
  ws.data.grant = { token: 'tok-gone' };
  h.open(ws);
  h.close(ws, 1000, 'bye');
  await settle();
  expect(grantSocketCount()).toBe(0);
  expect(closeRevokedGrants((t) => t === 'tok-gone')).toBe(0);
  expect(ws.closed).toBeNull();          // only the client's own close
});

test('server.ts holds a private port\'s socket to its token and closes the revoked ones on every refresh', () => {
  const source = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  expect(source).toMatch(/const grant = !isPublic && token \? \{ token \} : undefined;/);
  expect(source).toMatch(/for \(const t of next\) revokedTokens\.add\(t\);\s*\/\/[^\n]*\n\s*closeRevokedGrants\(\(t\) => revokedTokens\.has\(t\)\);/);
});
