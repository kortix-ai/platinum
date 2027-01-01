// The restricted CDP filter's own cost, with no network in the way: its relay (cdp-filter.cjs) between
// a client socket and a stand-in Chromium that answers at once, in this process, over loopback TCP.
// Three arms, interleaved in rounds (A B C, then C B A): base (a filter file without action speed),
// off (this branch's filter, fastAnswers false) and on (fastAnswers true). Per arm it times, one at a
// time: a CDP round trip with a small answer (Runtime.evaluate), a round trip with a screenshot-sized
// data-only answer, and a burst of events (Network.requestWillBeSent) to the last one's arrival.
//
//   bun verify/browser-speed/overhead.ts <base cdp-filter.cjs> <branch cdp-filter.cjs> [rounds] [out.json]
//
// Prints a table (µs per message, p50 and p90 over all rounds) and writes every sample to out.json.

import { createServer, connect, type Socket } from 'node:net';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const req = createRequire(import.meta.url);
const [baseFile, headFile, roundsArg, outFile] = process.argv.slice(2);
if (!baseFile || !headFile) { console.error('give <base cdp-filter.cjs> <branch cdp-filter.cjs>'); process.exit(2); }
const ROUNDS = Number(roundsArg || 6);
const SMALL = 400, SHOTS = 40, EVENTS = 2000;
const SHOT_B64 = Buffer.alloc(300 * 1024, 7).toString('base64');  // a ~400 KB base64 string, as a viewport PNG's
const now = () => performance.now();

function frame(op: number, p: Buffer, mask: boolean): Buffer {
  const n = p.length;
  const len = n < 126 ? Buffer.from([n]) : n < 65536 ? Buffer.from([126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(9); b[0] = 127; b.writeBigUInt64BE(BigInt(n), 1); return b; })();
  if (!mask) return Buffer.concat([Buffer.from([0x80 | op]), len, p]);
  len[0] |= 0x80;
  const key = Buffer.from([1, 2, 3, 4]), body = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i++) body[i] = p[i] ^ key[i & 3];
  return Buffer.concat([Buffer.from([0x80 | op]), len, key, body]);
}
/** Whole frames as they arrive on a socket (after `skip` bytes of handshake), unmasked. */
function reader(s: Socket, skip: number, on: (payload: Buffer) => void) {
  let buf = Buffer.alloc(0), skipped = 0;
  s.on('data', (d: Buffer) => {
    if (skipped < skip) { const k = Math.min(skip - skipped, d.length); skipped += k; d = d.subarray(k); }
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {
      if (buf.length < 2) return;
      let n = buf[1] & 127, off = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); off = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = !!(buf[1] & 0x80), key = masked ? buf.subarray(off, off + 4) : null;
      if (masked) off += 4;
      if (buf.length < off + n) return;
      const p = Buffer.from(buf.subarray(off, off + n));
      if (key) for (let i = 0; i < p.length; i++) p[i] ^= key[i & 3];
      buf = buf.subarray(off + n);
      on(p);
    }
  });
}
async function pair(): Promise<[Socket, Socket]> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const accepted = new Promise<Socket>((r) => srv.once('connection', r));
  const a = connect((srv.address() as any).port, '127.0.0.1');
  const b = await accepted;
  srv.close();
  await new Promise((r) => a.once('connect', r));
  a.setNoDelay(true); b.setNoDelay(true);
  return [a, b];
}
const ANSWER = 'HTTP/1.1 101 WebSocket Protocol Handshake\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n';

/** One relay of `file`, a stand-in Chromium answering every command at once, and a client. */
async function rig(file: string, fastAnswers: boolean) {
  const f = req(resolve(file));
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  const watch = (_p: number, onReady: () => void) => { queueMicrotask(onReady); return { targets: new Map(), close() {} }; };
  f.relay(proxyClient, proxyUp, Buffer.alloc(0), () => {}, { watch, prove: async () => true, fastAnswers });
  const send = (s: Socket, m: object, mask: boolean) => s.write(frame(1, Buffer.from(JSON.stringify(m)), mask));
  const reached: Record<string, number> = {};
  reader(chromium, 0, (p) => {
    const m = JSON.parse(p.toString());
    reached[m.method] = (reached[m.method] ?? 0) + 1;
    const result = m.method === 'Page.captureScreenshot' ? { data: SHOT_B64 } : m.method === 'Runtime.evaluate' ? { result: { type: 'number', value: 2, description: '2' } } : {};
    send(chromium, { id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }, false);
  });
  const waiting = new Map<number, () => void>();
  let events = 0, eventsDone: (() => void) | null = null, eventsWant = 0;
  let open!: () => void; const opened = new Promise<void>((r) => { open = r; });
  let got = 0;
  client.on('data', (d: Buffer) => { if (got < ANSWER.length) { got += d.length; if (got >= ANSWER.length) open(); } });
  reader(client, ANSWER.length, (p) => {
    if (p[2] === 0x6d) { if (++events === eventsWant && eventsDone) eventsDone(); return; }  // {"method"...
    const m = /^\{"id":(\d+)/.exec(p.subarray(0, 32).toString('latin1'));
    if (m) { waiting.get(+m[1])?.(); waiting.delete(+m[1]); }
  });
  chromium.write(ANSWER);
  await opened;
  // A page session with Runtime on and its world, as a client's would be.
  send(chromium, { method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: 'T1', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } }, false);
  let id = 0;
  const call = (method: string, params: object = {}) => new Promise<void>((r) => { const i = ++id; waiting.set(i, r); send(client, { id: i, method, params, sessionId: 'S1' }, true); });
  await new Promise((r) => setTimeout(r, 20));
  events = 0;
  await call('Page.enable'); await call('Runtime.enable');
  send(chromium, { method: 'Runtime.executionContextCreated', sessionId: 'S1', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u1', auxData: { frameId: 'T1', isDefault: true } } } }, false);
  await new Promise((r) => setTimeout(r, 20));
  const burst = (n: number) => new Promise<void>((r) => {
    events = 0; eventsWant = n; eventsDone = r;
    const ev = { method: 'Network.requestWillBeSent', sessionId: 'S1', params: { requestId: 'r', loaderId: 'l', documentURL: 'https://a.example/', request: { url: 'https://a.example/x.js', method: 'GET', headers: { Accept: '*/*' } }, timestamp: 1, wallTime: 1, initiator: { type: 'parser' }, type: 'Script', frameId: 'T1' } };
    for (let i = 0; i < n; i++) send(chromium, ev, false);
  });
  return { call, burst, reached, close: () => { client.destroy(); chromium.destroy(); proxyClient.destroy(); proxyUp.destroy(); } };
}

const arms: [string, string, boolean][] = [['base', baseFile, false], ['off', headFile, false], ['on', headFile, true]];
const samples: Record<string, Record<string, number[]>> = {};
for (let r = 0; r < ROUNDS; r++) {
  for (const [name, file, fast] of r % 2 ? [...arms].reverse() : arms) {
    const g = await rig(file, fast);
    const s = (samples[name] ??= { small_rtt_us: [], shot_rtt_us: [], event_us: [] });
    for (let i = 0; i < 50; i++) await g.call('Runtime.evaluate', { expression: '1+1', contextId: 1 });  // warm
    for (let i = 0; i < SMALL; i++) { const t = now(); await g.call('Runtime.evaluate', { expression: '1+1', contextId: 1 }); s.small_rtt_us.push((now() - t) * 1000); }
    for (let i = 0; i < SHOTS; i++) { const t = now(); await g.call('Page.captureScreenshot'); s.shot_rtt_us.push((now() - t) * 1000); }
    for (let i = 0; i < 5; i++) { const t = now(); await g.burst(EVENTS); s.event_us.push((now() - t) * 1000 / EVENTS); }
    // Every command reached the stand-in Chromium (none was answered by the filter itself).
    if (g.reached['Runtime.evaluate'] !== 50 + SMALL || g.reached['Page.captureScreenshot'] !== SHOTS) throw new Error(`${name}: commands reached Chromium ${JSON.stringify(g.reached)}`);
    g.close();
  }
}
const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
console.log(`| arm | small answer round trip µs p50 (p90), n | ${Math.round(SHOT_B64.length / 1024)} KB data answer round trip µs p50 (p90), n | event relay µs per event p50 (p90), n bursts of ${EVENTS} |`);
console.log('|---|---|---|---|');
for (const [name] of arms) {
  const s = samples[name], c = (k: string) => `${q(s[k], .5).toFixed(0)} (${q(s[k], .9).toFixed(0)}), ${s[k].length}`;
  console.log(`| ${name} | ${c('small_rtt_us')} | ${c('shot_rtt_us')} | ${c('event_us')} |`);
}
if (outFile) writeFileSync(outFile, JSON.stringify({ rounds: ROUNDS, samples }, null, 1));
process.exit(0);
