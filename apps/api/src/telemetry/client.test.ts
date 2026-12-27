// offer() and handOver() never make their caller wait, whatever the process beside them does: it is a stand-in here.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handOver, offer, processStatus, markLost, startTelemetryClient, stopTelemetryClient } from './client';
import { MiB, OFFER } from './limits';

const dir = mkdtempSync(join(tmpdir(), 'telemetry-client-'));
let n = 0, got: { path: string; rows: any[]; headers: Headers; bytes: number }[] = [], answer: (path: string) => Response | Promise<Response> = () => Response.json({ accepted: 1 });
let server: { stop(force?: boolean): unknown } | null = null;
const listen = () => { server = Bun.serve({ unix: process.env.PT_TELEMETRY_SOCKET!, async fetch(req) {
  const path = new URL(req.url).pathname, text = await req.text();
  const res = await answer(path);
  if (path.startsWith('/v1/rows/')) got.push({ path, rows: text.split('\n').filter(Boolean).map((l) => JSON.parse(l)), headers: req.headers, bytes: Buffer.byteLength(text) });
  else got.push({ path, rows: [text], headers: req.headers, bytes: Buffer.byteLength(text) });
  return res;
} }); };
const count = (i: number, app = 'app_1') => ({ org_id: 'org_1', app_id: app, minute: '2026-12-27T00:00:00Z', release: 1, sandbox_id: 's', kind: 'http' as const, answered_by: 'app' as const, status: 200, requests: i, bytes_in: 0, bytes_out: 0 });
const until = async (f: () => boolean, ms = 8_000) => { for (const end = Date.now() + ms; !f(); await Bun.sleep(10)) if (Date.now() > end) throw new Error('it did not happen'); };
/** What the file of this control plane says: null when there is none. */
const file = () => { const d = join(process.env.PT_TELEMETRY_DIR!, 'state/clients'); const [f] = existsSync(d) ? readdirSync(d) : []; return f ? readFileSync(join(d, f), 'utf8') : null; };
const rows = (kind: string) => got.filter((g) => g.path === `/v1/rows/${kind}`).flatMap((g) => g.rows);

beforeEach(() => { process.env.PT_TELEMETRY_WRITE_URL = 'http://w:p@127.0.0.1:1/t'; process.env.PT_TELEMETRY_SOCKET = join(dir, `s${++n}`); process.env.PT_TELEMETRY_DIR = join(dir, `d${n}`); got = []; answer = () => Response.json({ accepted: 1 }); startTelemetryClient(); });
afterEach(async () => {
  // Nothing of one test waits for the next.
  answer = () => Response.json({ accepted: 1 });
  if (process.env.PT_TELEMETRY_WRITE_URL) { await server?.stop(true); listen(); await stopTelemetryClient(5_000); expect(processStatus()!.waiting_bytes).toBe(0); }
  await server?.stop(true); server = null;
});
afterAll(() => { delete process.env.PT_TELEMETRY_WRITE_URL; delete process.env.PT_TELEMETRY_SOCKET; delete process.env.PT_TELEMETRY_DIR; rmSync(dir, { recursive: true, force: true }); });

test('without a store nothing is taken, started, written or contacted', async () => {
  await stopTelemetryClient(100);
  rmSync(process.env.PT_TELEMETRY_DIR!, { recursive: true });
  delete process.env.PT_TELEMETRY_WRITE_URL;
  listen();
  startTelemetryClient();
  expect(offer('requests', [count(1)])).toBe(0);
  expect(await handOver('traces', new Uint8Array(3))).toBeNull();
  await stopTelemetryClient(1_000);
  markLost('requests');
  await Bun.sleep(1_200);
  expect([got, processStatus(), existsSync(process.env.PT_TELEMETRY_DIR!)]).toEqual([[], null, false]);
});

test('rows arrive once each, stamped with who, which flush and which place', async () => {
  listen();
  expect(offer('requests', [count(1), count(2)])).toBe(2);
  expect(offer('requests', [count(3)])).toBe(1);
  expect(offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1, cpu_pct: null }])).toBe(1);
  await until(() => rows('requests').length === 3 && rows('samples').length === 1);
  const r = rows('requests');
  expect(new Set(r.map((x) => `${x.writer} ${x.flush} ${x.row}`)).size).toBe(3);
  expect(r.map((x) => [x.requests, x.row])).toEqual([[1, 0], [2, 1], [3, 0]]);
  expect(rows('samples')[0]).not.toHaveProperty('writer');
});

test('a message that was not taken goes again as it was, under the same number', async () => {
  let fails = 2;
  answer = (path) => (path.startsWith('/v1/rows/') && fails-- > 0 ? Response.json({ error: 'memory' }, { status: 503 }) : Response.json({}));
  listen();
  offer('requests', [count(5), count(6)]);
  await until(() => got.filter((g) => g.path === '/v1/rows/requests').length === 3, 15_000);
  const [a, b, c] = got.filter((g) => g.path === '/v1/rows/requests').map((g) => JSON.stringify(g.rows));
  expect([b, c]).toEqual([a, a]);
  const n = got.filter((g) => g.path === '/v1/rows/requests').map((g) => Number(g.headers.get('x-message')));
  expect([n[0]! > 0, n[1], n[2]]).toEqual([true, n[0], n[0]]);
  // The next one has another.
  offer('requests', [count(7)]); offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }]);
  await until(() => rows('samples').length === 1 && rows('requests').length === 7);
  expect(new Set(got.filter((g) => g.path.startsWith('/v1/rows/')).map((g) => g.headers.get('x-message'))).size).toBe(3);
}, 20_000);

test('a kind that never runs dry leaves the others their turn', async () => {
  let more = true;
  // Another message is there before each answer.
  answer = (path) => { if (more && path === '/v1/rows/requests') offer('requests', Array.from({ length: 5_000 }, (_, i) => count(i))); return Response.json({}); };
  listen();
  offer('requests', [count(1)]);
  offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }]);
  offer('usage', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', signal: 'requests', reason: 'behind', rows: 1, bytes: 0 }]);
  await until(() => got.filter((g) => g.path === '/v1/rows/requests').length > 6);
  more = false;
  const order = got.filter((g) => g.path.startsWith('/v1/rows/')).map((g) => g.path.slice(9));
  expect([order.indexOf('samples') <= 2, order.indexOf('usage') <= 2, order.indexOf('samples') >= 0, order.indexOf('usage') >= 0]).toEqual([true, true, true, true]);
}, 20_000);

test('a kind that gets no answer again and again leaves the others their turn, and waits on as it was', async () => {
  // For the client a redirect is what a timeout is: the call ends with no answer.
  answer = (path) => (path === '/v1/rows/requests' ? Response.redirect('http://t/') : Response.json({}));
  listen();
  offer('requests', [count(1)]);
  for (let i = 0; i < 2; i++) {
    offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }]);
    await until(() => rows('samples').length === i + 1);
  }
  answer = () => Response.json({});
  const tried = got.filter((g) => g.path === '/v1/rows/requests').length;
  await until(() => processStatus()!.waiting_bytes === 0, 12_000);
  const all = got.filter((g) => g.path === '/v1/rows/requests');
  expect([tried > 0, all.length, new Set(all.map((g) => g.headers.get('x-message'))).size]).toEqual([true, tried + 1, 1]);
}, 30_000);

test('a row about an earlier minute holds back that minute, from any place in the queue', async () => {
  answer = () => Response.json({ error: 'memory' }, { status: 503 });
  listen();
  const minute = Date.parse('2026-12-27T00:03:00Z'), left = (m: string) => ({ org_id: 'org_1', app_id: 'app_1', minute: m, signal: 'requests' as const, reason: 'behind', rows: 1, bytes: 0 });
  offer('usage', [left('2026-12-27T00:05:00Z')]);
  await until(() => got.some((g) => g.path === '/v1/rows/usage'));
  // The first is on its way, so this one waits behind it.
  offer('usage', [left('2026-12-27T00:04:00Z'), left('2026-12-27T00:03:00Z'), left('not a time')]);
  got = [];
  await until(() => got.some((g) => g.path === '/v1/rows/usage'));
  expect(got.map((g) => Number(g.headers.get('x-holds-since')))).toEqual(got.map(() => minute));
});

test('a process that is gone or hangs: offer returns at once, holds its share and no more, and the rest is told as lost', async () => {
  const many = Array.from({ length: 5_000 }, (_, i) => count(i));
  const before = processStatus()!.refused_rows;
  let accepted = 0, slowest = 0;
  for (let i = 0; i < 40; i++) { const t = performance.now(); accepted += offer('requests', many); slowest = Math.max(slowest, performance.now() - t); }
  expect(processStatus()!.refused_rows - before).toBe(200_000 - accepted);
  expect(slowest).toBeLessThan(50);
  // Another kind still has its own room.
  expect(offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }])).toBe(1);
  // It comes back: what was accepted arrives, and that some was not is said once.
  listen();
  await until(() => rows('requests').length === accepted, 20_000);
  // What it held, as it was sent: its share, and not one row more or less.
  const sent = got.filter((g) => g.path === '/v1/rows/requests').reduce((n, g) => n + g.bytes + 1, 0);
  expect([sent <= OFFER.requests, sent > OFFER.requests - 1_000]).toEqual([true, true]);
  expect(got.map((g) => g.headers.get('x-lost'))).toEqual(['requests', ...got.slice(1).map(() => null)]);
}, 30_000);

test('long characters count as they are sent', async () => {
  const text = '漢'.repeat(10_000), log = (i: number) => ({ org_id: 'org_1', app_id: 'app_1', ts: '2026-12-27T00:00:00Z', pos: i, line: text });
  let taken = 0; while (offer('logs', [log(taken)])) taken++;
  expect(taken).toBe(Math.floor(OFFER.logs / (Buffer.byteLength(JSON.stringify(log(10))) + 1)));
  listen();
  await until(() => rows('logs').length === taken);
});

test('all the rows there is room for, at once, hold the event loop for a moment only', async () => {
  listen();
  let worst = 0, last = performance.now(), on = true;
  const tick = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; if (on) setImmediate(tick); };
  const many = Array.from({ length: 7_500 }, (_, i) => count(i));
  last = performance.now(); tick();
  offer('requests', many);
  await until(() => rows('requests').length === 7_500);
  on = false;
  // The stand-in reads the messages in this same process.
  expect(worst).toBeLessThan(60);
});

test('rows that cannot be written, and nonsense, cost the caller nothing', async () => {
  listen();
  const loop: any = count(1); loop.self = loop;
  expect(offer('requests', [loop, count(2)])).toBe(2);
  expect(offer('requests', null as any)).toBe(0);
  expect(offer('nothing' as any, [count(1)] as any)).toBe(0);
  await until(() => rows('requests').length === 1);
  expect(rows('requests')[0].requests).toBe(2);
});

test('bytes are handed over as they are; a process that is gone is told as null, one that has no room by its status', async () => {
  expect(await handOver('traces', new Uint8Array([1, 2]))).toBeNull();
  listen();
  answer = () => Response.json({ error: 'memory' }, { status: 503 });
  expect((await handOver('traces', new Uint8Array([1, 2]), { headers: { 'x-app': 'app_1' } }))?.status).toBe(503);
  expect(got.at(-1)).toMatchObject({ path: '/v1/call/traces' });
  expect(got.at(-1)!.headers.get('x-app')).toBe('app_1');
  answer = () => new Promise<Response>(() => {});
  const t = performance.now();
  expect(await handOver('traces', new Uint8Array(MiB), { timeoutMs: 100 })).toBeNull();
  expect(performance.now() - t).toBeLessThan(1_000);
});

test('how far it is: the oldest row that waits is said with every call, and a stop hands over what waits and says goodbye', async () => {
  const t0 = Date.now();
  offer('requests', [count(1)]);
  await Bun.sleep(30);
  listen();
  await stopTelemetryClient(2_000);
  const first = got.find((g) => g.path === '/v1/rows/requests')!, bye = got.at(-1)!;
  expect(Number(first.headers.get('x-holds-since')) - t0).toBeLessThan(20);
  expect([bye.path, bye.headers.get('x-leaving'), Number(bye.headers.get('x-holds-since')) >= t0 + 30]).toEqual(['/v1/status', '1', true]);
  expect(file()).toBeNull();
});

test('a stop with nobody there ends in its time, and what it could not hand over is marked in its file', async () => {
  // From the start: a control plane that crashes says nothing any more, and its file is still there.
  expect(file()).toBe('');
  offer('requests', [count(2)]);
  const t = performance.now();
  await stopTelemetryClient(400);
  expect([performance.now() - t < 700, got, file(), processStatus()!.waiting_bytes]).toEqual([true, [], 'requests', 0]);
  // Rows that come after that are refused, and marked too.
  expect(offer('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }])).toBe(0);
  expect(file()).toBe('requests,samples');
});

test('a stop throws nothing into the end of the control plane, and still says goodbye', async () => {
  listen();
  // Something is in the place of its file that cannot be removed like one.
  const d = join(process.env.PT_TELEMETRY_DIR!, 'state/clients'), [f] = readdirSync(d);
  rmSync(join(d, f!)); mkdirSync(join(d, f!, 'x'), { recursive: true });
  expect(await stopTelemetryClient(400).then(() => 'fine', (e) => `${e}`)).toBe('fine');
  expect(got.at(-1)!.headers.get('x-leaving')).toBe('1');
  rmSync(join(d, f!), { recursive: true });
});

test('a stop while the process takes nothing: over in its time, and said in the goodbye', async () => {
  answer = (path) => (path === '/v1/status' ? Response.json({}) : new Promise<Response>(() => {}));
  listen();
  offer('requests', [count(3)]); offer('usage', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', signal: 'requests', reason: 'behind', rows: 1, bytes: 0 }]);
  const t = performance.now();
  await stopTelemetryClient(600);
  expect(performance.now() - t).toBeLessThan(900);
  const bye = got.at(-1)!;
  expect([bye.headers.get('x-leaving'), bye.headers.get('x-lost'), file()]).toEqual(['1', 'requests,usage', 'requests,usage']);
});

test('a stop that ran out of time does not go on in a client that is started again', async () => {
  offer('requests', [count(1)]);
  await stopTelemetryClient(200);
  startTelemetryClient();
  answer = async () => { await Bun.sleep(300); return Response.json({}); };
  listen();
  offer('requests', [count(2)]);
  await stopTelemetryClient(3_000);
  expect([rows('requests').map((r) => r.requests), processStatus()!.waiting_bytes]).toEqual([[2], 0]);
});

test('a stop while the process is being restarted: it is asked again, and nothing is lost', async () => {
  offer('requests', [count(4)]);
  setTimeout(listen, 500);
  await stopTelemetryClient(3_000);
  expect([rows('requests').map((r) => r.requests), got.some((g) => g.headers.has('x-lost')), file()]).toEqual([[4], false, null]);
});

test('rows the caller lost itself are told with the next call; a loss during a call goes with the one after', async () => {
  listen();
  let go = () => {};
  answer = (path) => (path === '/v1/rows/requests' ? new Promise<Response>((r) => { go = () => r(Response.json({})); }) : Response.json({}));
  markLost('requests');
  offer('requests', [count(1)]);
  await until(() => String(go) !== '() => {}');
  markLost('requests');
  answer = () => Response.json({});
  go();
  await until(() => rows('requests').length === 1);
  await handOver('any', new Uint8Array(1));
  await handOver('any', new Uint8Array(1));
  // Not the word of its start, which may still arrive.
  expect(got.filter((g) => g.path !== '/v1/status').map((g) => g.headers.get('x-lost'))).toEqual(['requests', 'requests', null]);
});
