// The restricted-CDP filter's part of browser action speed (cdp-filter.cjs answerPassesAsIs, the
// relay's fastAnswers, which the CDP proxy turns on with PT_BROWSER_ACTION_SPEED): an answer of
// Chromium's goes to the client without being parsed, byte for byte, as event() would have handed
// it back anyway; every event, and an answer the filter waits to read, are read as before, so a
// cookie is still cut. Over real sockets: a fake Chromium on one side, a raw client on the other.

import { afterAll, afterEach, expect, test } from 'bun:test';
import { createServer, connect, type Socket } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A private context (the login component's, credentialGuest.ts): its id is a file in this directory.
const privateDir = mkdtempSync(join(tmpdir(), 'pt-action-speed-private-'));
process.env.PT_CDP_PRIVATE_DIR = privateDir;
const PRIV = 'ABCDEF0123456789ABCDEF0123456789';
writeFileSync(join(privateDir, PRIV), '');
afterAll(() => rmSync(privateDir, { recursive: true, force: true }));

type Target = { targetId?: string; type?: string; url?: string };
type Watch = (port: number, onReady: () => void, onLost: (why: string) => void) => { targets: Map<string, Target>; close(): void };
const filter = require('./cdp-filter.cjs') as {
  relay(client: Socket, upstream: Socket, head: Buffer, log?: (...a: unknown[]) => void, opts?: { watch?: Watch; prove?: () => Promise<boolean>; fastAnswers?: boolean }): void;
  answerPassesAsIs(payload: Buffer, hidden?: Set<string>): boolean;
  passesUnread(payload: Buffer, st: any): boolean;
  event(text: string, sessions: Map<string, Target>, st?: any): string | null;
  command(text: string, sessions: Map<string, Target>, st?: any): { forward?: string; reply?: string };
  newState(sessions?: Map<string, Target>): any;
};
const SECRET = 'sid=s3cr3t-session-value';

function wsFrame(op: number, payload: Buffer | string, o: { mask?: boolean; fin?: boolean; rsv?: number } = {}): Buffer {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = p.length;
  const len = n < 126 ? Buffer.from([n]) : n < 65536 ? Buffer.from([126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(9); b[0] = 127; b.writeBigUInt64BE(BigInt(n), 1); return b; })();
  const b0 = Buffer.from([(o.fin === false ? 0 : 0x80) | (o.rsv ?? 0) | op]);
  if (!o.mask) return Buffer.concat([b0, len, p]);
  len[0] |= 0x80;
  const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const body = Buffer.from(p.map((x, i) => x ^ key[i & 3]));
  return Buffer.concat([b0, len, key, body]);
}
/** Frames read off a buffer (unmasked as needed). */
function readFrames(buf: Buffer): { op: number; fin: boolean; masked: boolean; payload: Buffer }[] {
  const out = [];
  let i = 0;
  while (i + 2 <= buf.length) {
    const b0 = buf[i], b1 = buf[i + 1];
    let n = b1 & 127, off = i + 2;
    if (n === 126) { n = buf.readUInt16BE(off); off += 2; } else if (n === 127) { n = Number(buf.readBigUInt64BE(off)); off += 8; }
    const masked = !!(b1 & 0x80);
    const key = masked ? buf.subarray(off, off + 4) : null;
    if (masked) off += 4;
    if (off + n > buf.length) break;
    const payload = Buffer.from(buf.subarray(off, off + n));
    if (key) for (let j = 0; j < payload.length; j++) payload[j] ^= key[j & 3];
    out.push({ op: b0 & 15, fin: !!(b0 & 0x80), masked, payload });
    i = off + n;
  }
  return out;
}

const open: Socket[] = [];
afterEach(() => { for (const s of open.splice(0)) s.destroy(); });
/** Two connected sockets. */
async function pair(): Promise<[Socket, Socket]> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const accepted = new Promise<Socket>((r) => srv.once('connection', r));
  const a = connect(port, '127.0.0.1');
  const b = await accepted;
  srv.close();
  await new Promise((r) => a.once('connect', r));
  open.push(a, b);
  return [a, b];
}
/** Collects what a socket receives. */
const sink = (s: Socket) => { const got: Buffer[] = []; s.on('data', (d) => got.push(Buffer.from(d))); return { all: () => Buffer.concat(got), closed: new Promise((r) => s.once('close', r)) }; };
const until = async (f: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(5); return f(); };
const ANSWER = 'HTTP/1.1 101 WebSocket Protocol Handshake\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n';


/** A stand-in for the connection's discovery session (watchTargets): ready at once unless told
 *  otherwise, its target map open to the test, and a way to end it. */
function fakeWatch(readyNow = true) {
  const w = { targets: new Map<string, Target>(), ready: () => {}, lose: (_why: string) => {}, closed: false };
  const watch: Watch = (_port, onReady, onLost) => {
    w.ready = onReady; w.lose = onLost;
    if (readyNow) queueMicrotask(onReady);
    return { targets: w.targets, close: () => { w.closed = true; } };
  };
  return { w, watch };
}

async function rig(fastAnswers: boolean) {
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  filter.relay(proxyClient, proxyUp, Buffer.alloc(0), () => {}, { watch: fakeWatch().watch, prove: async () => true, fastAnswers });
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(ANSWER);
  await until(() => atClient.all().length >= ANSWER.length);
  return { client, chromium, atClient, atChromium, framesAtClient: () => readFrames(atClient.all().subarray(ANSWER.length)), framesAtChromium: () => readFrames(atChromium.all()) };
}

test('answerPassesAsIs: a data-only answer, and nothing else', () => {
  const data = 'A'.repeat(40);
  const yes = [`{"id":1,"result":{"data":"${data}"}}`, `{"id":2000000001,"result":{"data":"${data}"},"sessionId":"S1A"}`.replace('},"sessionId"', '},"sessionId"')];
  for (const s of yes) expect([s, filter.answerPassesAsIs(Buffer.from(s))]).toEqual([s, true]);
  const no = [
    '{"method":"Network.requestWillBeSent","params":{}}', // an event
    `{"id":3,"result":{"data":"${data}"},"method":"X.y"}`, // anything after the data but the session id
    `{"id":3,"result":{"data":"${data}","eof":true}}`, // another key
    `{"id":3,"result":{"data":"${data.slice(0, 10)}\\"${data.slice(10)}"}}`, // an escape in the string
    `{"id":3,"result":{"targetInfos":[{"targetId":"T","browserContextId":"${data}"}]}}`, // a target list
    `{"id":3,"result":{"result":{"objectId":"${data}"}}}`, // a remote object
    `{"id":3,"result":{}}`, `{"id":"3","result":{"data":"${data}"}}`, `{"id":,"result":{"data":"${data}"}}`, ` {"id":3,"result":{"data":"${data}"}}`,
    `{"id":3,"result":{"data":"${data}"}}x`, `{"id":3,"result":{"data":"${data}"},"sessionId":"a b"}`, '{"id":1,"result":{"data":"A"}}', '',
  ];
  for (const s of no) expect([s, filter.answerPassesAsIs(Buffer.from(s))]).toEqual([s, false]);
  // Every one it lets through is one event() hands back unchanged.
  for (const s of yes) expect(filter.event(s, new Map())).toBe(s);
  // An answer on a private target's session (hidden) is read, and dropped there; another session's is not.
  expect(filter.answerPassesAsIs(Buffer.from(yes[1]), new Set(['S1A']))).toBe(false);
  expect(filter.answerPassesAsIs(Buffer.from(yes[1]), new Set(['S1B']))).toBe(true);
  expect(filter.answerPassesAsIs(Buffer.from(yes[0]), new Set(['S1A']))).toBe(true);
});

test('relay with fastAnswers: a data-only answer on a private target\'s session is dropped, as it is without', async () => {
  for (const fast of [false, true]) {
    const r = await rig(fast);
    // Chromium auto-attaches the connection to a private target: the filter hides it and detaches it.
    r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'H1', targetInfo: { targetId: 'P1', type: 'page', url: 'about:blank', browserContextId: PRIV }, waitingForDebugger: false } })));
    await until(() => r.framesAtChromium().length >= 1);
    const own = JSON.parse(r.framesAtChromium()[0].payload.toString());
    expect(own).toMatchObject({ method: 'Target.detachFromTarget', params: { sessionId: 'H1' } });
    // Its own command answered (nothing of the filter's is outstanding), then two data-only answers.
    r.chromium.write(wsFrame(1, JSON.stringify({ id: own.id, result: {} })));
    r.chromium.write(wsFrame(1, JSON.stringify({ id: 7, result: { data: 'A'.repeat(4096) }, sessionId: 'H1' })));
    r.chromium.write(wsFrame(1, JSON.stringify({ id: 8, result: { data: 'B'.repeat(4096) }, sessionId: 'S2' })));
    await until(() => r.framesAtClient().length >= 1);
    await Bun.sleep(50);
    expect([fast, r.framesAtClient().map((f) => JSON.parse(f.payload.toString()).id)]).toEqual([fast, [8]]);
  }
});

// The fast path's whole contract: whatever the connection's state, a message it passes unread is one
// event() hands back unchanged with that state. States are built the way a connection builds them
// (command() and event()): a page session with its world and a remote object it was handed, a private
// target's hidden session, and each ask the filter waits to read. A rule added to event() later that
// changes or drops a data-only answer fails here instead of being skipped with the flag on.
test('passesUnread: with the state filled in, every message it passes is one event() hands back unchanged', () => {
  const B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const ev = (st: any, m: object) => filter.event(JSON.stringify(m), st.sessions, st);
  const cmd = (st: any, m: object) => { const r = filter.command(JSON.stringify(m), st.sessions, st); expect([m, r.forward !== undefined]).toEqual([m, true]); };
  /** A page session S1 with Runtime on, its world, a remote object handed to it, and a private target's hidden session H1. */
  const filled = () => {
    const st = filter.newState(new Map());
    ev(st, { method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: 'T1', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } });
    for (const method of ['Page.enable', 'Runtime.enable']) cmd(st, { id: 90, method, sessionId: 'S1' });
    ev(st, { method: 'Runtime.executionContextCreated', sessionId: 'S1', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u-1', auxData: { frameId: 'T1', isDefault: true } } } });
    cmd(st, { id: 91, method: 'Runtime.evaluate', params: { expression: 'document.body', contextId: 1 }, sessionId: 'S1' });
    ev(st, { id: 91, result: { result: { type: 'object', objectId: '-7.1.5' } }, sessionId: 'S1' });
    ev(st, { method: 'Target.attachedToTarget', params: { sessionId: 'H1', targetInfo: { targetId: 'P1', type: 'page', url: 'https://login.example/', browserContextId: PRIV }, waitingForDebugger: false } });
    expect([st.hiddenSessions.has('H1'), st.objectAsks.size, st.sessions.has('S1')]).toEqual([true, 0, true]);
    return st;
  };
  const states: [string, () => any][] = [
    ['empty', () => filter.newState(new Map())],
    ['filled', filled],
    ['a history step pending', () => { const st = filled(); cmd(st, { id: 20, method: 'Page.getNavigationHistory', sessionId: 'S1' }); return st; }],
    ['a remote object pending', () => { const st = filled(); cmd(st, { id: 20, method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: 'S1' }); return st; }],
    ['an isolated world pending', () => { const st = filled(); cmd(st, { id: 20, method: 'Page.createIsolatedWorld', params: { frameId: 'T1', worldName: 'w' }, sessionId: 'S1' }); return st; }],
  ];
  const messages = [
    { id: 5, result: { data: B64 } }, { id: 5, result: { data: B64 }, sessionId: 'S1' }, { id: 20, result: { data: B64 }, sessionId: 'S1' },
    { id: 5, result: { data: B64 }, sessionId: 'H1' }, { id: 5, result: { data: B64 }, sessionId: 'S9' },
    { id: 6, result: { targetInfos: [{ targetId: 'P1', type: 'page', browserContextId: PRIV }] } },
    { id: 7, result: { result: { type: 'object', objectId: '-7.2.9' } }, sessionId: 'S1' },
  ];
  let passed = 0;
  for (const [name, make] of states) {
    for (const m of messages) {
      const text = JSON.stringify(m), st = make();
      const fast = filter.passesUnread(Buffer.from(text), st);
      const out = filter.event(text, st.sessions, st);
      if (fast) { passed++; expect([name, text, out]).toEqual([name, text, text]); }
    }
  }
  // The fast path is taken at all: the five data-only answers with the state empty (H1 is no one's
  // there), and four of them filled (not H1's); never while an ask is pending.
  expect(passed).toBe(9);
  // A screenshot-shaped answer on the hidden session: not passed, and event() drops it.
  const st = filled(), hidden = JSON.stringify(messages[3]);
  expect([filter.passesUnread(Buffer.from(hidden), st), filter.event(hidden, st.sessions, st)]).toEqual([false, null]);
});

test('relay with fastAnswers: a large answer passes byte for byte, and a cookie event is still cut', async () => {
  const r = await rig(true);
  const big = Buffer.from(JSON.stringify({ id: 5, result: { data: 'A'.repeat(6 * 1024 * 1024) }, sessionId: 'S' }));
  const bigFrame = wsFrame(1, big);
  for (let i = 0; i < bigFrame.length; i += 65536) r.chromium.write(bigFrame.subarray(i, i + 65536));
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: '1', headers: { Cookie: SECRET } } })));
  // An answer that names a method somewhere (as no Chromium answer does) is read as before.
  r.chromium.write(wsFrame(1, JSON.stringify({ id: 6, result: {}, method: 'Network.responseReceivedExtraInfo', params: { requestId: '2', headers: { 'Set-Cookie': SECRET } } })));
  await until(() => r.framesAtClient().length >= 3, 10_000);
  const got = r.framesAtClient();
  expect(r.atClient.all().subarray(ANSWER.length, ANSWER.length + bigFrame.length).equals(bigFrame)).toBe(true);
  expect(JSON.parse(got[1].payload.toString())).toEqual({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: '1', headers: {} } });
  expect(got[2].payload.toString()).not.toContain(SECRET);
});

test('relay with fastAnswers: the answer to a Page.getNavigationHistory the filter asked for is still read', async () => {
  const r = await rig(true);
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'W', targetInfo: { targetId: 'W', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } })));
  await until(() => r.framesAtClient().length >= 1);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Page.getNavigationHistory', sessionId: 'W' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1);
  r.chromium.write(wsFrame(1, JSON.stringify({ id: 1, result: { currentIndex: 0, entries: [{ id: 11, url: 'https://a.example/' }, { id: 12, url: 'https://b.example/' }] }, sessionId: 'W' })));
  await until(() => r.framesAtClient().length >= 2);
  // The entries it read are the ones the session may step to: 12 passes, 99 is refused.
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Page.navigateToHistoryEntry', params: { entryId: 12 }, sessionId: 'W' }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 3, method: 'Page.navigateToHistoryEntry', params: { entryId: 99 }, sessionId: 'W' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 2 && r.framesAtClient().length >= 3);
  await Bun.sleep(50);
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([1, 2]);
  expect(JSON.parse(r.framesAtClient()[2].payload.toString())).toMatchObject({ id: 3, error: {} });
});

test('relay without fastAnswers (the default) still passes a large answer byte for byte', async () => {
  const r = await rig(false);
  const big = Buffer.from(JSON.stringify({ id: 5, result: { data: 'B'.repeat(1024 * 1024) } }));
  const bigFrame = wsFrame(1, big);
  r.chromium.write(bigFrame);
  await until(() => r.framesAtClient().length >= 1, 10_000);
  expect(r.atClient.all().subarray(ANSWER.length, ANSWER.length + bigFrame.length).equals(bigFrame)).toBe(true);
});
