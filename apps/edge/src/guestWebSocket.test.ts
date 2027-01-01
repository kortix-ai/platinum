// The guest leg of a preview WebSocket (guestWebSocket.ts), against real guests:
// Bun.serve where a well-behaved server does, a raw Bun.listen socket where the
// guest has to misbehave in ways Bun.serve will not.
import { test, expect, afterAll, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CP_TLS_NAME, loadOrMakeIdentity } from './cpTls';
import { ALL_AT_ONCE, endAfterDelivery, ENDING_MAX_EACH, endsWaiting, unfinished } from './endSocket';
import {
  prepareGuestWebSocket, handshakeRequest, acceptFor, ServerFrameReader, encodeClientFrame, closePayload,
  type GuestWsTarget, type FrameEvent,
} from './guestWebSocket';
import { callsTo, ciReceiveBuffer, smallSendBuffer } from './receiveBuffer.fixture';
import { prepareTcpTunnel } from './tcpTunnel';
import { createWsBudget, type WsBudget } from './wsBudget';
import type { ClientSocket, WsProxyData } from './wsProxy';

const MiB = 1024 * 1024;
const LIMITS = { maxMessageBytes: 16 * MiB, answerMs: 10_000 };
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await settle(10); }
}

// A budget that remembers the most it ever held.
function watchedBudget(perSandbox = 512 * MiB, total = 4 * 1024 * MiB) {
  const b = createWsBudget({ maxBytes: total, maxPerSandboxBytes: perSandbox });
  let peak = 0;
  const w: WsBudget & { peak(): number } = {
    take(k, n) { const ok = b.take(k, n); peak = Math.max(peak, b.diagnostics().heldBytes); return ok; },
    give: (k, n) => b.give(k, n),
    diagnostics: () => b.diagnostics(),
    peak: () => peak,
  };
  return w;
}

// The client leg as wsProxy hands it over: records what it is sent and how it closed.
type FakeClient = ClientSocket & { sent: Array<string | number>; closed: null | [number, string]; nextSend: number[] };
function fakeClient(): FakeClient {
  const data: WsProxyData = { upstreamUrl: 'ws://unused/', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 };
  const c: FakeClient = {
    data, sent: [], closed: null, nextSend: [],
    send(d: any) { c.sent.push(typeof d === 'string' ? d : (d as Uint8Array).byteLength); return c.nextSend.shift() ?? (typeof d === 'string' ? d.length : d.byteLength); },
    close(code = 1005, reason = '') { if (!c.closed) c.closed = [code, reason]; },
  } as any;
  return c;
}

// ── well-behaved guests: Bun.serve ────────────────────────────────────────────
const seen = { extensions: [] as (string | null)[], messages: [] as string[], closeCodes: [] as number[], pongs: 0, protocols: [] as (string | null)[] };
const bunGuest = Bun.serve<{ path: string }>({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    seen.extensions.push(req.headers.get('sec-websocket-extensions'));
    seen.protocols.push(req.headers.get('sec-websocket-protocol'));
    const p = new URL(req.url).pathname;
    if (p === '/refuse') return new Response('no', { status: 403 });
    const headers: Record<string, string> = {};
    if (p === '/pick-b') headers['Sec-WebSocket-Protocol'] = 'b';
    if (p === '/pick-z') headers['Sec-WebSocket-Protocol'] = 'z';
    // Bun throws on an empty headers object.
    return srv.upgrade(req, { data: { path: p }, ...(Object.keys(headers).length ? { headers } : {}) }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    perMessageDeflate: true,
    maxPayloadLength: 256 * MiB,
    backpressureLimit: 1024 * MiB,
    open(ws) {
      if (ws.data.path === '/zeros-120') ws.send(new Uint8Array(120 * MiB), true);
      if (ws.data.path === '/at-cap') ws.send(new Uint8Array(16 * MiB));
      if (ws.data.path === '/ping') ws.ping('hello');
      if (ws.data.path === '/many') for (let i = 0; i < 50; i++) ws.send(`m${i}`);
      if (ws.data.path === '/close-4001') ws.close(4001, 'policy');
    },
    message(ws, m) { seen.messages.push(typeof m === 'string' ? m : `bin:${m.byteLength}`); ws.send(typeof m === 'string' ? `echo:${m}` : m); },
    pong() { seen.pongs++; },
    close(_ws, code) { seen.closeCodes.push(code); },
  },
});
const T = (path: string, headers: Record<string, string> = {}): GuestWsTarget => ({ hostname: '127.0.0.1', port: bunGuest.port!, pathAndQs: path, headers });

// ── misbehaving guests: a raw socket that answers the handshake, then runs a script ──
type Script = (write: (b: Uint8Array | string) => void, end: () => void) => void;
const scripts = new Map<string, { script: Script; handshake?: (key: string) => string | Uint8Array }>();
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const over = new Set<string | undefined>();   // the paths whose connection has ended
type RawState = { buf: string; done: boolean; out: Uint8Array[]; ending: boolean };
// Socket writes can be partial: queue the rest and finish it on drain.
function rawWrite(s: import('bun').Socket<RawState>, b: Uint8Array | string) {
  let bytes = typeof b === 'string' ? new TextEncoder().encode(b) : b;
  if (s.data.out.length === 0) {
    const n = s.write(bytes);
    if (n >= bytes.byteLength) return;
    bytes = bytes.subarray(Math.max(n, 0));
  }
  s.data.out.push(bytes.slice());
}
const rawGuest = Bun.listen<RawState>({
  hostname: '127.0.0.1', port: 0,
  data: { buf: '', done: false, out: [], ending: false },
  socket: {
    open(s) { s.data = { buf: '', done: false, out: [], ending: false }; },
    close(s) { over.add(/^GET (\S+)/.exec(s.data.buf)?.[1]); },
    drain(s) {
      while (s.data.out.length) {
        const head = s.data.out[0]!;
        const n = s.write(head);
        if (n < head.byteLength) { s.data.out[0] = head.subarray(Math.max(n, 0)); return; }
        s.data.out.shift();
      }
      if (s.data.ending) s.end();
    },
    data(s, d) {
      if (s.data.done) return;
      s.data.buf += Buffer.from(d).toString('latin1');
      const end = s.data.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      s.data.done = true;
      // Anything but a WebSocket handshake (a port probe) is hung up on.
      const path = /^GET (\S+)/.exec(s.data.buf)?.[1];
      const key = /sec-websocket-key: ([^\r\n]+)/i.exec(s.data.buf)?.[1]?.trim();
      const entry = path ? scripts.get(path) : undefined;
      if (!entry || !key) { s.end(); return; }
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      rawWrite(s, entry.handshake ? entry.handshake(key) : `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      entry.script((b) => rawWrite(s, b), () => { if (s.data.out.length) s.data.ending = true; else s.end(); });
    },
  },
});
const R = (path: string): GuestWsTarget => ({ hostname: '127.0.0.1', port: rawGuest.port, pathAndQs: path, headers: {} });
// One server→client frame: unmasked unless asked.
function frame(opcode: number, payload: Uint8Array | string, opts: { fin?: boolean; masked?: boolean; rsv?: number; claimLen?: number } = {}): Uint8Array {
  const p = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const n = opts.claimLen ?? p.byteLength;
  const ext = n < 126 ? 0 : n < 65536 ? 2 : 8;
  const mask = opts.masked ? 4 : 0;
  const out = new Uint8Array(2 + ext + mask + p.byteLength);
  out[0] = ((opts.fin ?? true) ? 0x80 : 0) | (opts.rsv ?? 0) | opcode;
  out[1] = (opts.masked ? 0x80 : 0) | (ext === 0 ? n : ext === 2 ? 126 : 127);
  if (ext === 2) { out[2] = n >>> 8; out[3] = n & 0xff; }
  if (ext === 8) new DataView(out.buffer).setBigUint64(2, BigInt(n));
  out.set(p, 2 + ext + mask);   // a zero mask key: the bytes are unchanged
  return out;
}

afterAll(() => { bunGuest.stop(true); rawGuest.stop(true); });

test('the edge offers the guest no extension, so a deflating guest sends what it means — 120 MiB of zeros is refused at its header, not inflated', async () => {
  // Before: Bun's client offered permessage-deflate, and 122,593 bytes on the
  // wire became a 120 MiB message (262 MB RSS) before the edge could see it.
  const budget = watchedBudget();
  const p = await prepareGuestWebSocket(T('/zeros-120'), LIMITS, { budget, sandboxKey: 's1', log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => c.closed !== null);
  expect(seen.extensions.at(-1)).toBeNull();
  expect(c.closed).toEqual([1009, 'guest message too big']);
  expect(c.sent).toEqual([]);
  // Refused from the frame header: all that was held is what came in one read with the guest's 101.
  expect(budget.peak()).toBeLessThanOrEqual(512 * 1024);
  expect(budget.diagnostics().heldBytes).toBe(0);
});

test('a message of exactly 16 MiB is relayed whole; the cap is "over 16 MiB"', async () => {
  const budget = watchedBudget();
  const p = await prepareGuestWebSocket(T('/at-cap'), LIMITS, { budget, sandboxKey: 's1', log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => c.sent.length === 1);
  expect(c.sent).toEqual([16 * MiB]);
  expect(c.closed).toBeNull();
  p.close(1000, 'done');
  await settle();
  expect(budget.diagnostics().heldBytes).toBe(0);
});

test('a guest that never finishes its message holds at most the cap, and the edge closes it 1009 at the frame that crosses it', async () => {
  // Before: 16 sockets each fed 100 MiB of unfinished fragments held 2,028 MiB, indefinitely.
  scripts.set('/unfinished', { script: (write) => {
    const piece = new Uint8Array(MiB);
    write(frame(2, piece, { fin: false }));
    for (let i = 0; i < 40; i++) write(frame(0, piece, { fin: false }));
  } });
  const budget = watchedBudget();
  const p = await prepareGuestWebSocket(R('/unfinished'), LIMITS, { budget, sandboxKey: 's2', log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => c.closed !== null);
  expect(c.closed).toEqual([1009, 'guest message too big']);
  expect(budget.peak()).toBeLessThanOrEqual(16 * MiB);
  expect(budget.diagnostics().heldBytes).toBe(0);
});

test('past the sandbox budget the socket that grows is closed 1013, and what it held is released', async () => {
  scripts.set('/grow', { script: (write) => {
    const piece = new Uint8Array(512 * 1024);
    write(frame(2, piece, { fin: false }));
    for (let i = 0; i < 8; i++) write(frame(0, piece, { fin: false }));
  } });
  const budget = watchedBudget(2 * MiB);
  const p = await prepareGuestWebSocket(R('/grow'), LIMITS, { budget, sandboxKey: 's3', log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => c.closed !== null);
  expect(c.closed).toEqual([1013, 'edge memory budget']);
  expect(budget.peak()).toBeLessThanOrEqual(2 * MiB);
  expect(budget.diagnostics().heldBytes).toBe(0);
  expect(budget.diagnostics().refusedSandbox).toBeGreaterThan(0);
});

test('one sandbox at its budget does not refuse another sandbox', () => {
  const b = createWsBudget({ maxBytes: 10 * MiB, maxPerSandboxBytes: 4 * MiB });
  expect(b.take('a', 4 * MiB)).toBe(true);
  expect(b.take('a', 1)).toBe(false);
  expect(b.take('b', 4 * MiB)).toBe(true);
  // The process is now at 8 of 10: a third sandbox gets the rest, then nothing.
  expect(b.take('c', 3 * MiB)).toBe(false);
  expect(b.take('c', 2 * MiB)).toBe(true);
  b.give('a', 4 * MiB); b.give('b', 4 * MiB); b.give('c', 2 * MiB);
  expect(b.diagnostics()).toMatchObject({ heldBytes: 0, sandboxes: 0, refused: 2, refusedSandbox: 1 });
});

test('protocol violations close both legs: masked frame and RSV bits 1002, bad UTF-8 1007', async () => {
  scripts.set('/masked', { script: (write) => write(frame(1, 'hi', { masked: true })) });
  scripts.set('/rsv', { script: (write) => write(frame(2, new Uint8Array(10), { rsv: 0x40 })) });
  scripts.set('/badutf8', { script: (write) => write(frame(1, new Uint8Array([0xff, 0xfe]))) });
  scripts.set('/stray-continuation', { script: (write) => write(frame(0, 'x')) });
  for (const [path, code] of [['/masked', 1002], ['/rsv', 1002], ['/badutf8', 1007], ['/stray-continuation', 1002]] as const) {
    const budget = watchedBudget();
    const p = await prepareGuestWebSocket(R(path), LIMITS, { budget, sandboxKey: 's4', log: () => {} });
    const c = fakeClient(); p.attach(c);
    await until(() => c.closed !== null);
    expect({ path, code: c.closed![0] }).toEqual({ path, code });
    expect(budget.diagnostics().heldBytes).toBe(0);
    await until(() => over.has(path));   // without a word from the client
  }
});

test('a 64-bit length past 2^53 is refused as too big, not mis-read', async () => {
  scripts.set('/huge-len', { script: (write) => {
    const h = new Uint8Array(10); h[0] = 0x82; h[1] = 127; new DataView(h.buffer).setUint32(2, 0xffffffff); new DataView(h.buffer).setUint32(6, 0xffffffff);
    write(h);
  } });
  const p = await prepareGuestWebSocket(R('/huge-len'), LIMITS, { log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => c.closed !== null);
  expect(c.closed![0]).toBe(1009);
});

test('the handshake is checked: a wrong accept, an extension nobody offered, a non-101 and an endless head are all refused before acceptance', async () => {
  scripts.set('/bad-accept', { script: () => {}, handshake: () => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAA\r\n\r\n' });
  scripts.set('/ext', { script: () => {}, handshake: (k) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(k)}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n` });
  scripts.set('/endless', { script: () => {}, handshake: () => 'HTTP/1.1 101 Switching Protocols\r\nX: ' + 'a'.repeat(70 * 1024) });
  await expect(prepareGuestWebSocket(R('/bad-accept'), LIMITS, { log: () => {} })).rejects.toThrow('wrong Sec-WebSocket-Accept');
  await expect(prepareGuestWebSocket(R('/ext'), LIMITS, { log: () => {} })).rejects.toThrow('extension');
  await expect(prepareGuestWebSocket(R('/endless'), LIMITS, { log: () => {} })).rejects.toThrow('too large');
  await expect(prepareGuestWebSocket(T('/refuse'), LIMITS, { log: () => {} })).rejects.toThrow('guest answered 403');
  await expect(prepareGuestWebSocket({ ...T('/x'), port: 1 }, LIMITS, { log: () => {} })).rejects.toThrow('guest WebSocket');
});

test('a guest that takes the upgrade and does not answer it, or only begins to, is let go after its time', async () => {
  const time = { ...LIMITS, answerMs: 200 };
  await Promise.all([['/silent', ''], ['/begins', 'HTTP/1.1 101 Switching Protocols\r\n']].map(async ([path, says]) => {
    scripts.set(path!, { script: () => {}, handshake: () => says! });
    const leg = await prepareGuestWebSocket(R(path!), time, { log: () => {} }).catch((e) => e.message);
    expect(leg).toBe('no answer to the WebSocket upgrade 200 ms after the dial');
    await until(() => over.has(path));
  }));
});

const once = `
import { prepareGuestWebSocket } from './guestWebSocket.ts';
const guest = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req, srv) => { srv.upgrade(req); }, websocket: { message() {} } });
(await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guest.port, pathAndQs: '/', headers: {} }, { maxMessageBytes: 1024, answerMs: 60_000 })).close(1000);
await guest.stop();
`;
test('a leg that is over leaves no timer behind: a process that has nothing else to do ends', async () => {
  const child = Bun.spawn([process.execPath, '-e', once], { cwd: import.meta.dir, stdout: 'inherit', stderr: 'inherit' });
  try { expect(await Promise.race([child.exited, settle(5000)])).toBe(0); } finally { child.kill(); }
}, 10_000);

test('the subprotocol the guest picked is reported (the client must be told "b", not the first it offered); one nobody offered is refused', async () => {
  const p = await prepareGuestWebSocket(T('/pick-b', { 'sec-websocket-protocol': 'a, b' }), LIMITS, { log: () => {} });
  expect(seen.protocols.at(-1)).toBe('a, b');
  expect(p.protocol).toBe('b');
  p.close(1000, '');
  await expect(prepareGuestWebSocket(T('/pick-z', { 'sec-websocket-protocol': 'a, b' }), LIMITS, { log: () => {} })).rejects.toThrow('did not offer');
  const none = await prepareGuestWebSocket(T('/echo'), LIMITS, { log: () => {} });
  expect(none.protocol).toBeNull();
  none.close(1000, '');
});

test('client frames reach the guest masked (Bun.serve refuses unmasked ones) and echoes come back, text as text and binary as binary', async () => {
  const p = await prepareGuestWebSocket(T('/echo'), LIMITS, { log: () => {} });
  const c = fakeClient(); p.attach(c);
  c.data.upstream!.send('hi');
  c.data.upstream!.send(new Uint8Array(70_000));
  await until(() => c.sent.length === 2);
  expect(c.sent).toEqual(['echo:hi', 70_000]);
  expect(seen.messages.slice(-2)).toEqual(['hi', 'bin:70000']);
  p.close(1000, 'bye');
  await until(() => seen.closeCodes.at(-1) === 1000);
});

test("a guest's ping is answered with a pong carrying its payload", async () => {
  const before = seen.pongs;
  const p = await prepareGuestWebSocket(T('/ping'), LIMITS, { log: () => {} });
  const c = fakeClient(); p.attach(c);
  await until(() => seen.pongs > before);
  p.close(1000, '');
});

test('a client close reaches the guest with its code; a guest close reaches the client through relayClose', async () => {
  const p = await prepareGuestWebSocket(T('/echo'), LIMITS, { log: () => {} });
  const c = fakeClient(); p.attach(c);
  p.close(4002, 'client left');
  await until(() => seen.closeCodes.at(-1) === 4002);
  const q = await prepareGuestWebSocket(T('/close-4001'), LIMITS, { log: () => {}, relayClose: (code, reason) => ({ code, reason: `relayed ${reason}` }) });
  const d = fakeClient(); q.attach(d);
  await until(() => d.closed !== null);
  expect(d.closed).toEqual([4001, 'relayed policy']);
});

// A guest on a raw socket that shakes hands, says `first`, and then looks at nothing for 100 ms: by then the client has left.
// `pour`: what it does whenever it can write from then on. `queues`: most of what it is sent stays in this process until it reads.
// Its client is told of a close as by Bun: the close handler runs at once. `calls`: what was done to our socket.
type Raw = import('bun').Socket<unknown>;
async function lateGuest(tls: boolean, then: { first?: Uint8Array; pour?(s: Raw): void; data?(s: Raw, b: Buffer): void; close?(e?: Error & { code?: string }): void; allowHalfOpen?: boolean; queues?: boolean; sandbox?: string; perSandbox?: number; nextSend?: number[] }) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-leg-')), id = tls ? loadOrMakeIdentity(dir) : undefined;
  rmSync(dir, { recursive: true });
  let head = '', up = false, awake = false;
  const leg = { gone: false, read: 0, calls: [] as string[] };
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: then.allowHalfOpen, ...(id && { tls: { cert: id.certPem, key: id.keyPem } }), socket: {
    open(s) { ciReceiveBuffer(s); },
    data(s, b) {
      if (up) return then.data?.(s, b);
      head += b.toString('latin1'); up = head.endsWith('\r\n\r\n');
      if (!up) return;
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(/sec-websocket-key: (\S+)/i.exec(head)![1]!)}\r\n\r\n`);
      if (then.first) s.write(then.first);
      s.pause(); setTimeout(() => { awake = true; s.resume(); then.pour?.(s); }, 100);
    },
    drain(s) { if (awake) then.pour?.(s); },
    end() {},
    close(_s, e) { then.close?.(e); },
  } });
  const connect = ((o: Bun.TCPSocketConnectOptions<unknown>) => Bun.connect<unknown>({ ...o, socket: { ...o.socket,
    open(s) { if (then.queues) smallSendBuffer(s); leg.calls = callsTo(s, 'pause', 'resume', 'shutdown', 'end', 'terminate'); o.socket.open!(s); },
    data(s, b) { leg.read += b.byteLength; o.socket.data!(s, b); }, close(s, e) { leg.gone = true; o.socket.close!(s, e); } } })) as typeof Bun.connect;
  const budget = watchedBudget(then.perSandbox), client = fakeClient(), closed = client.close;
  client.nextSend = then.nextSend ?? [];
  client.close = (code, reason) => { closed(code, reason); p.close(code, reason); };
  const p = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guest.port, pathAndQs: '/', headers: {}, ...(id && { tls: { ca: id.certPem, serverName: CP_TLS_NAME } }) },
    LIMITS, { log: () => {}, budget, sandboxKey: then.sandbox ?? 's', connect });
  p.attach(client);
  return { leg, guest, budget, client, p };
}

/** Client→server frames of whole messages, unmasked: what a guest makes of them. */
function clientFrames(wire: Uint8Array) {
  const all: Array<{ opcode: number; payload: Uint8Array }> = [], view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  for (let at = 0; at < wire.byteLength;) {
    expect([wire[at]! & 0xf0, wire[at + 1]! & 0x80]).toEqual([0x80, 0x80]);   // whole, no extension, masked
    const short = wire[at + 1]! & 0x7f, n = short < 126 ? short : short === 126 ? view.getUint16(at + 2) : Number(view.getBigUint64(at + 2));
    const key = at + (short < 126 ? 2 : short === 126 ? 4 : 10), body = wire.slice(key + 4, key + 4 + n);
    expect(body.byteLength).toBe(n);
    for (let i = 0; i < n; i++) body[i]! ^= wire[key + (i & 3)]!;
    all.push({ opcode: wire[at]! & 0x0f, payload: body });
    at = key + 4 + n;
  }
  return all;
}

// What a client sent just before it left is still on its way when the edge ends the guest's connection. Linux throws it
// away if the guest says something then, unless the edge reads on.
for (const tls of [false, true]) test.skipIf(process.platform !== 'linux')(`a client that sends and leaves${tls ? ', over TLS' : ''}: a guest that answers while it reads gets every message, the close, and a normal end`, async () => {
  const messages = Array.from({ length: 64 }, () => crypto.getRandomValues(new Uint8Array(64 * 1024))), others = endsWaiting(), open = unfinished.size, got: Uint8Array[] = [];
  let end = '';
  const { leg, guest, budget, client, p } = await lateGuest(tls, {
    data(s, b) { got.push(b.slice()); s.write(frame(1, 'ok')); },
    close(e) { end = e ? e.code ?? e.message : 'normal'; },
  });
  try {
    for (const m of messages) (client.data.upstream as WebSocket).send(m);
    p.close(1000, 'client closed');
    await until(() => end !== '' && leg.gone);
    const frames = clientFrames(Buffer.concat(got)), said = (o: number, p: Uint8Array) => `${o} ${Bun.hash(p)}`;
    expect(frames.map((f) => said(f.opcode, f.payload))).toEqual([...messages.map((m) => said(2, m)), said(8, closePayload(1000, 'client closed'))]);
    expect({ end, held: budget.diagnostics().heldBytes }).toEqual({ end: 'normal', held: 0 });
    expect(endsWaiting()).toBeLessThanOrEqual(others);   // the guest has closed, so nothing waits for it any more
    expect(unfinished.size).toBeLessThanOrEqual(open);
  } finally { guest.stop(true); }
});

// With an ordinary close the guest has its time, as long as it takes some of it. If something is wrong, as with access that was taken away, it has 5 s in all.
test.skipIf(process.platform !== 'linux')('a client that sends and leaves a guest that reads slowly: what is still queued here arrives too, however long that takes, over TLS too. An error ends that after 5 s', async () => {
  const messages = Array.from({ length: 128 }, () => crypto.getRandomValues(new Uint8Array(64 * 1024))), said = (o: number, p: Uint8Array) => `${o} ${Bun.hash(p)}`;
  const run = async (code: number | undefined, { tls = false, slowMs = 6500 } = {}) => {
    const got: Uint8Array[] = [], t0 = performance.now();
    let end = '';
    const { leg, guest, budget, client, p } = await lateGuest(tls, { queues: true,
      data(s, b) { got.push(b.slice()); s.pause(); setTimeout(() => s.resume(), performance.now() - t0 < slowMs ? 700 : 5); },
      close(e) { end = e ? e.code ?? e.message : 'normal'; },
    });
    try {
      for (const m of messages) (client.data.upstream as WebSocket).send(m);
      p.close(code, 'bye');
      const left = performance.now();
      expect(budget.diagnostics().heldBytes).toBeGreaterThan(7 * MiB);
      await until(() => leg.gone, 15_000);
      const took = performance.now() - left;
      expect(budget.diagnostics().heldBytes).toBe(0);
      await until(() => end !== '');
      return { code, end, took, told: client.closed, calls: leg.calls.filter((c) => c !== 'pause' && c !== 'resume'), wire: Buffer.concat(got) };
    } finally { guest.stop(true); }
  };
  const [whole, cut] = await Promise.all([
    Promise.all([run(1000), run(1000, { tls: true }), run(undefined), run(1001), run(1012), run(4000)]),
    Promise.all([run(1008, { slowMs: Infinity }), run(1011, { slowMs: Infinity })]),
  ]);
  for (const { code, end, took, told, calls, wire } of whole) {
    expect({ code, end, told, calls, frames: clientFrames(wire).map((f) => said(f.opcode, f.payload)) })
      .toEqual({ code, end: 'normal', told: null, calls: ['shutdown'], frames: [...messages.map((m) => said(2, m)), said(8, closePayload(code, 'bye'))] });
    expect(took).toBeGreaterThan(6000);
  }
  for (const { end, took, calls, wire } of cut) expect([end, calls, took > 4900, took < 9000, wire.byteLength < 7 * MiB]).toEqual(['ECONNRESET', ['terminate'], true, true, true]);
}, 25_000);

test('a guest closes while its client is backed up: its socket is ended once, and not read any more if its sandbox has had its part of that', async () => {
  const nothing = () => {}, other = { fd: 1, pause: nothing, resume: nothing, shutdown: nothing, end: nothing, terminate: nothing } as unknown as Raw;
  const { leg, guest, client, p } = await lateGuest(false, { sandbox: 'busy', allowHalfOpen: true, nextSend: [-1], first: Buffer.concat([frame(1, 'a'), frame(1, 'b'), frame(8, closePayload(4001, 'bye'))]) });
  try {
    await until(() => client.sent.length > 0 && leg.calls.at(-1) === 'pause');
    const flood = endAfterDelivery(other, 'busy', 'one that sent on and on');
    flood.drop({ byteLength: 2 * ALL_AT_ONCE } as Uint8Array); flood.closed();
    leg.calls.length = 0;
    p.drain();
    expect({ sent: client.sent, told: client.closed, calls: leg.calls }).toEqual({ sent: ['a', 'b'], told: [4001, 'bye'], calls: ['shutdown', 'pause'] });
  } finally { guest.stop(true); }
});

test('a guest that never closes its side and sends for ever: its memory is given back at once, it is not read at full speed, and it is let go after the wait, over TLS too', async () => {
  const half = frame(2, new Uint8Array(60_000)).subarray(0, 30_000), flood = new Uint8Array(MiB);
  const pour = (s: Raw) => { while (s.write(flood) === flood.byteLength); };
  const legs = await Promise.all([false, true].map((tls) => lateGuest(tls, { allowHalfOpen: true, first: half, pour })));
  // One that never reads either: what it did not get is in the log, with the name of its sandbox.
  const stuck = await lateGuest(false, { allowHalfOpen: true, pour(s) { s.pause(); } }), warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    (stuck.client.data.upstream as WebSocket).send(new Uint8Array(MiB));
    stuck.p.close(1000, 'client closed');
    for (const l of legs) {
      await until(() => l.budget.diagnostics().heldBytes > 0);   // the first half of a message
      l.p.close(1000, 'client closed');
      expect(l.budget.diagnostics().heldBytes).toBe(0);
    }
    const t0 = performance.now();
    await until(() => [...legs, stuck].every((l) => l.leg.gone), 24_000);
    for (const l of legs) expect([l.leg.gone, l.leg.read / (performance.now() - t0) < 100_000]).toEqual([true, true]);   // bytes per ms
    expect(stuck.leg.gone).toBe(true);
    expect(warn.mock.calls.flat().join('\n')).toMatch(new RegExp(`^\\[end-socket\\] sandbox s, WebSocket to 127\\.0\\.0\\.1:${stuck.guest.port}: closed with .+ bytes not delivered yet`, 'm'));
  } finally { warn.mockRestore(); for (const l of [...legs, stuck]) l.guest.stop(true); }
}, 30_000);

test.skipIf(process.platform !== 'linux')('previews and TCP tunnels of a sandbox share its places among those that wait for their end', async () => {
  await until(() => endsWaiting() === 0, 24_000);
  const quiet = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: {   // shakes hands, and never closes its side
    data(s, b) {
      const key = /sec-websocket-key: (\S+)/i.exec(b.toString('latin1'))?.[1];
      if (key) s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`);
    },
    end() {},
  } });
  try {
    const at = { hostname: '127.0.0.1', port: quiet.port }, opts = { sandboxKey: 's', log: () => {} };
    const legs = await Promise.all(Array.from({ length: ENDING_MAX_EACH + 20 }, (_, i) =>
      i % 2 ? prepareTcpTunnel(at, opts) : prepareGuestWebSocket({ ...at, pathAndQs: '/', headers: {} }, LIMITS, opts)));
    for (const l of legs) l.close(1000, '');
    expect(endsWaiting()).toBe(ENDING_MAX_EACH);
  } finally { quiet.stop(true); }
}, 30_000);

/** A leg whose guest is a script: its socket takes what `takes` says at each write, then all. `got`: the bytes it took.
 *  `early`: what it says before the client is there. */
async function scripted(kind: 'preview' | 'tunnel', budget: WsBudget, early?: Uint8Array) {
  const got: Uint8Array[] = [], calls: string[] = [], nothing = () => {};
  let on!: Record<string, (...args: unknown[]) => void>, request = '';
  const guest = {
    fd: 1, takes: [] as number[], data: undefined as unknown as { queue: Uint8Array[] }, pause: nothing, resume: nothing, end: nothing,
    write(b: Uint8Array | string) {
      if (typeof b === 'string') { request += b; return b.length; }
      if (calls.length) return -1;   // it has our end
      const n = Math.min(guest.takes.shift() ?? Infinity, b.byteLength);
      got.push(b.slice(0, n));
      return n;
    },
    shutdown() { calls.push('shutdown'); },
    terminate() { calls.push('terminate'); on.close!(guest); },
  };
  const connect = (async (o: any) => { guest.data = o.data; on = o.socket; on.open!(guest); return guest; }) as unknown as typeof Bun.connect;
  const at = { hostname: 'guest', port: 1 }, opts = { log: () => {}, budget, sandboxKey: 's', connect };
  const leg = kind === 'tunnel' ? prepareTcpTunnel(at, opts) : prepareGuestWebSocket({ ...at, pathAndQs: '/', headers: {} }, LIMITS, opts);
  if (kind === 'preview') on.data!(guest, Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(/sec-websocket-key: (\S+)/i.exec(request)![1]!)}\r\n\r\n`));
  if (early) on.data!(guest, Buffer.from(early));
  const p = await leg, client = fakeClient(), closed = client.close;
  client.close = (code, reason) => { closed(code, reason); p.close(code, reason); };   // as Bun does: the close handler runs at once
  p.attach(client);
  return { p, client, guest, calls, wire: () => Buffer.concat(got), send: (b: Uint8Array) => (client.data.upstream as WebSocket).send(b),
    drain: () => on.drain!(guest), says: (b: Uint8Array) => on.data!(guest, Buffer.from(b)), closes: () => on.close!(guest) };
}

for (const kind of ['preview', 'tunnel'] as const) test(`what is held for a guest that takes little at a time is what is charged, with one large message and with many of a byte, ${kind}`, async () => {
  for (const messages of [[8 * MiB, MiB], Array(20_000).fill(1)]) {
    const budget = watchedBudget(), g = await scripted(kind, budget), all = crypto.getRandomValues(new Uint8Array(messages.reduce((a, b) => a + b))), step = Math.floor(all.byteLength / 100), some = messages.length / 100;
    let over = 0, most = 0, looks = 0, at = 0;
    const send = (n: number) => { for (const size of messages.splice(0, Math.ceil(n))) g.send(all.subarray(at, at += size)); };
    const look = () => {
      const { queue } = g.guest.data, buffers = new Set(queue.map((b) => b.buffer)), charged = budget.diagnostics().heldBytes;
      over = Math.max(over, [...buffers].reduce((n, b) => n + b.byteLength, 0) - charged);
      most = Math.max(most, queue.length); looks++;
    };
    g.guest.takes = [0]; send(messages.length / 2); look();
    while (messages.length || budget.diagnostics().heldBytes) { g.guest.takes = [step, step, 0]; g.drain(); send(some); look(); }
    expect([over < 128 * 1024, most < all.byteLength / 60_000 + 20, looks > 20]).toEqual([true, true, true]);
    const wire = g.wire(), got = kind === 'tunnel' ? wire : Buffer.concat(clientFrames(wire).map((f) => f.payload));
    expect(Bun.hash(got)).toBe(Bun.hash(all));
    g.p.close(1000, ''); g.closes();
  }
});

test('no room in the budget for the rest of a frame: nothing follows the part that went out, and the guest gets a reset. The close frame needs no room', async () => {
  // A message, and the answer to a ping.
  for (const cut of [(g: Awaited<ReturnType<typeof scripted>>) => g.send(new Uint8Array(100)), (g: Awaited<ReturnType<typeof scripted>>) => g.says(frame(9, new Uint8Array(100)))]) {
    const budget = watchedBudget(10), g = await scripted('preview', budget);
    g.guest.takes = [50];
    for (const next of [cut, () => g.send(new Uint8Array(1))]) {
      next(g);
      expect({ told: g.client.closed, calls: g.calls, sent: g.wire().byteLength, held: budget.diagnostics().heldBytes }).toEqual({ told: [1013, 'edge memory budget'], calls: ['terminate'], sent: 50, held: 0 });
    }
  }
  const budget = watchedBudget(10), g = await scripted('preview', budget);
  budget.take('s', 8);   // another connection of the sandbox
  g.guest.takes = [3, 2];
  g.p.close(1000, 'bye');
  g.drain();
  expect([g.calls, g.wire().byteLength]).toEqual([[], 5]);
  g.drain();
  expect([g.calls, clientFrames(g.wire()), budget.diagnostics().heldBytes]).toEqual([['shutdown'], [{ opcode: 8, payload: closePayload(1000, 'bye') }], 8]);
  g.closes();
  // A message for which there is no room at all is not begun: the guest gets what was queued before it, and the close.
  const full = watchedBudget(10), h = await scripted('preview', full), four = new Uint8Array(4);
  h.guest.takes = [0];
  h.send(four); h.send(four);
  expect([h.client.closed, h.calls, full.diagnostics().heldBytes]).toEqual([[1013, 'edge memory budget'], [], 10]);
  h.drain();
  const told = { opcode: 8, payload: closePayload(1013, 'edge memory budget') };
  expect([h.calls, clientFrames(h.wire()), full.diagnostics().heldBytes]).toEqual([['shutdown'], [{ opcode: 2, payload: four }, told], 0]);
  h.closes();
  // The guest itself says more than there is room for, before the client is there.
  const early = await scripted('preview', watchedBudget(10), frame(2, new Uint8Array(100)));
  expect([early.client.closed, early.calls, clientFrames(early.wire())]).toEqual([[1013, 'edge memory budget'], ['shutdown'], [told]]);
  early.closes();
});

test('once a client that was behind has left, only what is queued for its guest is held, and nothing it left unread is answered', async () => {
  const budget = watchedBudget(), g = await scripted('preview', budget), held = () => budget.diagnostics().heldBytes;
  g.client.nextSend = [-1];
  g.says(Buffer.concat([frame(2, new Uint8Array(1000)), frame(9, new Uint8Array(5))]));   // it does not come to the ping
  g.guest.takes = [0];
  g.send(new Uint8Array(100));
  g.p.close(1000, '');
  const queued = 106 + 8;   // the message and the close
  expect(held()).toBe(queued);
  g.p.drain!();
  expect(held()).toBe(queued);
  g.drain();
  expect([held(), clientFrames(g.wire()).map((f) => f.opcode), g.calls]).toEqual([0, [2, 8], ['shutdown']]);
  g.closes();
});

test('a guest that has only a part of a message, as the budget is used up, gets a reset and not a normal end', async () => {
  let end = '';
  const { guest, client } = await lateGuest(false, { queues: true, perSandbox: MiB, close(e) { end = e ? e.code ?? e.message : 'normal'; } });
  try {
    (client.data.upstream as WebSocket).send(new Uint8Array(8 * MiB));
    await until(() => end !== '');
    expect({ end, told: client.closed }).toEqual({ end: 'ECONNRESET', told: [1013, 'edge memory budget'] });
  } finally { guest.stop(true); }
});

test('a guest gone without a close frame is a 1006 for relayClose to name', async () => {
  scripts.set('/vanish', { script: (_w, end) => setTimeout(end, 30) });
  const p = await prepareGuestWebSocket(R('/vanish'), LIMITS, { log: () => {}, relayClose: (code) => ({ code: code === 1006 ? 1011 : code, reason: `upstream connection lost (${code})` }) });
  const c = fakeClient(); p.attach(c);
  await until(() => c.closed !== null);
  expect(c.closed).toEqual([1011, 'upstream connection lost (1006)']);
});

test('a client that is backed up pauses the guest: nothing is sent past the message that hit backpressure until it drains, and nothing is lost', async () => {
  // Before: Bun.serve's send() dropped every message past its 16 MiB buffer (492 of 512 measured).
  const budget = watchedBudget();
  const p = await prepareGuestWebSocket(T('/many'), LIMITS, { budget, sandboxKey: 's5', log: () => {} });
  const c = fakeClient();
  c.nextSend = [-1];          // the first message is queued under backpressure
  p.attach(c);
  await settle(200);
  expect(c.sent).toEqual(['m0']);
  // Its charge stays until the client drains.
  expect(budget.diagnostics().heldBytes).toBeGreaterThan(0);
  c.nextSend = [3, -1];       // two more go, the second backs up again
  p.drain();
  await settle(50);
  expect(c.sent).toEqual(['m0', 'm1', 'm2']);
  p.drain();
  await until(() => c.sent.length === 50);
  expect(c.sent).toEqual(Array.from({ length: 50 }, (_, i) => `m${i}`));
  p.close(1000, '');
  await settle();
  expect(budget.diagnostics().heldBytes).toBe(0);
});

test('a client that leaves while a message still waits for it: its charge is given back once, not a second time at a late drain', async () => {
  const budget = watchedBudget(), other = 1000;
  budget.take('s6', other);   // of another connection of this sandbox
  const p = await prepareGuestWebSocket(T('/many'), LIMITS, { budget, sandboxKey: 's6', log: () => {} }), c = fakeClient();
  c.nextSend = [-1];
  p.attach(c);
  await until(() => budget.diagnostics().heldBytes > other);
  p.close(1000, '');
  expect(budget.diagnostics().heldBytes).toBe(other);
  p.drain();
  await settle();
  expect(budget.diagnostics().heldBytes).toBe(other);
});

for (const leaves of [false, true]) test(`EOF while paused ${leaves ? 'gives back what was kept, if the client leaves too' : 'preserves buffered messages and the close frame across drains'}`, async () => {
  // Use a real handshake, then force the data → pause → EOF order seen on
  // macOS, independent of how the kernel splits or schedules the last read.
  scripts.set('/paused-eof', { script: () => {} });
  let lastRead!: () => void;
  let closed = false;
  const connect = ((o: Bun.TCPSocketConnectOptions<unknown>) => Bun.connect<unknown>({
    ...o, socket: {
      ...o.socket,
      open(s) {
        lastRead = () => {
          const bytes = Buffer.concat([frame(1, 'one'), frame(1, 'two'), frame(8, closePayload(1000, 'done'))]);
          o.socket.data!(s, bytes);
          s.terminate();
        };
        o.socket.open!(s);
      },
      close(s, e) { closed = true; o.socket.close!(s, e); },
    },
  })) as typeof Bun.connect;
  const budget = watchedBudget();
  const p = await prepareGuestWebSocket(R('/paused-eof'), LIMITS, { connect, budget });
  const c = fakeClient();
  c.nextSend = [-1, -1];
  p.attach(c);
  lastRead();
  await until(() => closed);
  expect(c.sent).toEqual(['one']);
  expect(c.closed).toBeNull();
  if (leaves) { p.close(1000, ''); expect(budget.diagnostics().heldBytes).toBe(0); return; }
  p.drain();
  expect(c.sent).toEqual(['one', 'two']);
  expect(c.closed).toBeNull();
  p.drain();
  expect(c.closed).toEqual([1000, 'done']);
  expect(budget.diagnostics().heldBytes).toBe(0);
});

// The guest's 101, its messages, its close and its end can come in one packet, before there is a client to tell.
test('what the guest says before the client is attached arrives, and its close only after it', async () => {
  const says = (path: string, ...frames: Uint8Array[]) => scripts.set(path, {
    handshake: (key) => Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`), ...frames]),
    script: (_write, end) => end(),
  });
  says('/bye', frame(1, 'one'), frame(1, 'two'), frame(1, 'three'), frame(8, closePayload(1000, 'done')));
  says('/gone', frame(1, 'one'), frame(1, 'two'), frame(1, 'three'));
  for (const [path, close] of [['/bye', [1000, 'done']], ['/gone', [1006, '']]] as const) {
    for (const late of [0, 50]) {
      const budget = watchedBudget();
      const p = await prepareGuestWebSocket(R(path), LIMITS, { budget, log: () => {} });
      if (late) await settle(late);
      const c = fakeClient(); p.attach(c);
      await until(() => c.closed !== null);
      expect({ path, late, sent: c.sent, closed: c.closed, held: budget.diagnostics().heldBytes }).toEqual({ path, late, sent: ['one', 'two', 'three'], closed: [...close], held: 0 });
      // The same for a client that is backed up from the first message on.
      const q = await prepareGuestWebSocket(R(path), LIMITS, { log: () => {} });
      if (late) await settle(late);
      const slow = fakeClient(); slow.nextSend = [-1]; q.attach(slow);
      await settle(20);
      expect({ sent: slow.sent, closed: slow.closed }).toEqual({ sent: ['one'], closed: null });
      q.drain();
      await until(() => slow.closed !== null);
      expect({ sent: slow.sent, closed: slow.closed }).toEqual({ sent: ['one', 'two', 'three'], closed: [...close] });
    }
  }
});

test('a client that never comes: the guest gets the close, and its leg is gone with it, not after a wait', async () => {
  let gone = false;
  const connect = ((o: Bun.TCPSocketConnectOptions<unknown>) => Bun.connect<unknown>({
    ...o, socket: { ...o.socket, close(s, e) { gone = true; o.socket.close!(s, e); } },
  })) as typeof Bun.connect;
  const budget = watchedBudget(), before = seen.closeCodes.length;
  const p = await prepareGuestWebSocket(T('/many'), LIMITS, { connect, budget, log: () => {} });
  p.close(1011, 'client upgrade failed');
  await until(() => gone && seen.closeCodes.length > before, 2000);   // the wait is longer
  expect(seen.closeCodes.at(-1)).toBe(1011);
  expect(budget.diagnostics().heldBytes).toBe(0);
});

test('a send the client leg dropped ends the connection instead of losing the message silently', async () => {
  const p = await prepareGuestWebSocket(T('/many'), LIMITS, { log: () => {} });
  const c = fakeClient();
  c.nextSend = [0];
  p.attach(c);
  await until(() => c.closed !== null);
  expect(c.closed).toEqual([1011, 'client send buffer full']);
  expect(c.sent).toEqual(['m0']);
});

test('handshakeRequest: client headers pass, but one carrying CR/LF, a non-token name, or a handshake header of its own is dropped', () => {
  const req = handshakeRequest({ hostname: '10.0.0.2', port: 3000, pathAndQs: '/socket?x=1', headers: {
    'sec-websocket-protocol': 'graphql-ws', origin: 'https://a.example', 'x-evil': 'a\r\nX-Injected: 1', 'bad name': 'v',
    'sec-websocket-extensions': 'permessage-deflate', host: 'evil.example', 'x-forwarded-for': '1.2.3.4',
  } }, 'dGhlIHNhbXBsZSBub25jZQ==');
  const lines = req.split('\r\n');
  expect(lines[0]).toBe('GET /socket?x=1 HTTP/1.1');
  expect(lines).toContain('Host: 10.0.0.2:3000');
  expect(lines).toContain('sec-websocket-protocol: graphql-ws');
  expect(lines).toContain('origin: https://a.example');
  expect(lines).toContain('x-forwarded-for: 1.2.3.4');
  expect(req).not.toContain('X-Injected');
  expect(req).not.toContain('bad name');
  expect(req).not.toContain('evil.example');
  expect(req.toLowerCase()).not.toContain('sec-websocket-extensions');
  expect(req.endsWith('\r\n\r\n')).toBe(true);
  // A path that would break the request line falls back to /.
  expect(handshakeRequest({ hostname: 'h', port: 1, pathAndQs: '/a b\r\nX: y', headers: {} }, 'k').split('\r\n')[0]).toBe('GET / HTTP/1.1');
});

test('ServerFrameReader: frames split at every byte boundary decode the same, and a fragmented message is reassembled in order', () => {
  const msg = new Uint8Array(300).map((_, i) => i & 0xff);
  const wire = new Uint8Array([...frame(2, msg.subarray(0, 100), { fin: false }), ...frame(9, 'p'), ...frame(0, msg.subarray(100), { fin: true }), ...frame(1, 'héllo')]);
  for (const step of [1, 2, 3, 7, 64, wire.byteLength]) {
    const got: FrameEvent[] = [];
    const r = new ServerFrameReader(16 * MiB, (e) => { got.push(e as FrameEvent); });
    for (let i = 0; i < wire.byteLength; i += step) r.push(wire.subarray(i, i + step));
    expect(got.map((e) => e.kind)).toEqual(['ping', 'message', 'message']);
    expect(Array.from((got[1] as any).data)).toEqual(Array.from(msg));
    expect((got[2] as any).text).toBe('héllo');
    expect(r.held).toBe(0);
  }
});

test('encodeClientFrame masks every byte and uses the shortest length form; closePayload cuts a long reason on a character boundary', () => {
  const f = encodeClientFrame(1, new TextEncoder().encode('abc'), new Uint8Array([1, 2, 3, 4]));
  expect(Array.from(f)).toEqual([0x81, 0x83, 1, 2, 3, 4, 'a'.charCodeAt(0) ^ 1, 'b'.charCodeAt(0) ^ 2, 'c'.charCodeAt(0) ^ 3]);
  expect(encodeClientFrame(2, new Uint8Array(200))[1]).toBe(0x80 | 126);
  expect(encodeClientFrame(2, new Uint8Array(70_000))[1]).toBe(0x80 | 127);
  const p = closePayload(1000, 'é'.repeat(100));
  expect(p.byteLength).toBeLessThanOrEqual(125);
  expect(() => new TextDecoder('utf-8', { fatal: true }).decode(p.subarray(2))).not.toThrow();
});
