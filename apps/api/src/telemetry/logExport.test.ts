// The sender against receivers over real HTTP, on a clock the test moves. Run: bun test src/telemetry/logExport.test.ts
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import type { PinnedInit } from '../net/publicEgress';
import { GiB } from './limits';
import { LogExport, type LogExportOptions, RESERVED_HEADER, type Target, type TargetList, type To } from './logExport';
import type { LogRow } from './rows';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ends: (() => unknown)[] = [];
afterEach(async () => { for (const f of ends.splice(0)) await f(); });

type Got = { lines: string[]; headers: Headers; raw: number };
/** A receiver. `says` decides; what it answers 2xx to is in `got`. */
function receiver(says: (g: Got, n: number) => number | Response | Promise<number | Response> = () => 200) {
  const got: Got[] = [], asked: Got[] = [];
  const s = Bun.serve({ port: 0, fetch: async (req) => {
    const raw = Bun.gunzipSync(new Uint8Array(await req.arrayBuffer())), text = Buffer.from(raw).toString();
    const g = { lines: req.headers.get('content-type') === 'application/x-ndjson' ? text.trimEnd().split('\n').map((l) => JSON.parse(l).message as string) : [], headers: req.headers, raw: raw.length };
    asked.push(g);
    const a = await says(g, asked.length), res = typeof a === 'number' ? new Response('the token abc is not known', { status: a }) : a;
    if (res.ok) got.push(g);
    return res;
  } });
  ends.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/in`, got, asked, lines: () => got.flatMap((g) => g.lines) };
}
type Full = Target & { to: To | null };
const target = (id: string, url: string, more: Partial<Full> = {}): Full => ({ id, org: 'org_a', app: null, format: 'jsonl', rev: 1, off: false, to: { url, headers: { authorization: 'Bearer abc' } }, ...more });
const list = (...targets: Full[]) => ({ targets, names: { app_1: 'shop' }, ours: ['203.0.113.7'] });
type List = ReturnType<typeof list>;
const row = (line: string, more: Partial<LogRow> = {}): LogRow => ({ org_id: 'org_a', app_id: 'app_1', ts: '2026-12-28T10:00:00.123Z', sandbox_id: 'sbx_1', boot: 'b1', pos: 0, release: 7, source: 'app', level: 'info', line, ...more });
const long = (s: string) => `${s} ${'x'.repeat(16_000)}`;

function rig(o: Partial<LogExportOptions> = {}, dir = mkdtempSync(join(tmpdir(), 'logexport-'))) {
  const clock = { now: Date.now() }, inits: PinnedInit[] = [];
  const x = new LogExport({
    dir: join(dir, 'export'), stateDir: dir, box: 'box1', now: () => clock.now, queue: { free: async () => 100 * GiB },
    post: (url, init) => { inits.push(init); const { port: _p, refuse: _r, timeoutMs, ...rest } = init; return fetch(url, { ...rest, redirect: 'manual', signal: AbortSignal.any([init.signal!, AbortSignal.timeout(timeoutMs!)]) }); }, ...o,
  });
  ends.push(() => rmSync(dir, { recursive: true, force: true }), () => x.stop());
  const until = async (f: () => unknown) => { for (let i = 0; i < 400; i++) { if (f()) return; await Bun.sleep(5); } throw new Error('it did not happen'); };
  /** As a control plane does it: the list without what is secret, and then what is asked for. */
  const feed = async (l: List) => {
    const { need } = await x.feed({ ...l, targets: l.targets.map(({ to: _, ...t }) => t) } satisfies TargetList);
    if (need.length) x.told(Object.fromEntries(l.targets.filter((t) => need.includes(t.id)).map((t) => [t.id, { rev: t.rev, to: t.to }])));
    return need;
  };
  return {
    x, dir, clock, inits, until, feed,
    /** Lines, and what comes of them now. */
    put: async (...lines: string[]) => { x.take(lines.map((l) => row(l))); await x.tick(); await Bun.sleep(30); },
    /** Time goes by, a minute at a time, with a list each. */
    pass: async (ms: number, l: List, step = MIN) => { for (const end = clock.now + ms; clock.now < end;) { clock.now = Math.min(end, clock.now + step); await feed(l); await x.tick(); await Bun.sleep(20); } },
    state: (id = 'alt_1') => x.states().find((s) => s.target === id),
  };
}

test('lines go to each target of their org, with its headers and ours, and no other org\'s do', async () => {
  const a = receiver(), b = receiver(), r = rig();
  await r.feed(list(target('alt_1', a.url, { to: { url: a.url, headers: { authorization: 'Bearer abc', 'X-Forwarded-For': '8.8.8.8', 'content-type': 'text/plain', Host: 'other' } } }), target('alt_2', b.url, { app: 'app_2' }), target('alt_3', b.url, { org: 'org_b' })));
  r.x.take([row('one'), row('two', { pos: 4 }), row('of the other app', { app_id: 'app_2' })]);
  await r.x.tick();
  await r.until(() => a.got.length && b.got.length);
  expect([a.lines(), b.lines()]).toEqual([['one', 'two', 'of the other app'], ['of the other app']]);
  const h = a.got[0]!.headers;
  expect([h.get('authorization'), h.get('x-forwarded-for'), h.get('content-type'), h.get('content-encoding'), h.get('host')?.startsWith('127.0.0.1')]).toEqual(['Bearer abc', null, 'application/x-ndjson', 'gzip', true]);
  await r.until(() => r.state()!.sent_lines);
  expect(r.state()).toMatchObject({ status: 'ok', http_status: 200, error: null, sent_lines: 3, sent_bytes: a.got[0]!.raw, dropped_lines: 0, waiting_bytes: 0, oldest_at: null });
  expect(r.x.states().map((s) => s.sent_lines)).toEqual([3, 1, 0]);
});

test('only port 443, and never an address of ours: not one from the list, and not this machine\'s own', async () => {
  const r = rig();
  await r.feed(list(target('alt_1', receiver().url)));
  await r.put('one');
  const { refuse, port } = r.inits[0]!;
  expect([port, refuse!('203.0.113.7'), refuse!('::ffff:203.0.113.7'), refuse!('127.0.0.1'), refuse!('198.51.100.1')]).toEqual([443, true, true, true, false]);
  // The same with the request as it is in production: it ends before a connection is made.
  const real = rig({ post: undefined }), bad = (url: string) => real.x.test(target('alt_1', url));
  await expect(bad('https://203.0.113.7/')).rejects.toThrow('no list');
  await real.feed(list());
  for (const url of ['https://203.0.113.7/', 'https://10.0.0.1/', 'https://198.51.100.1:8443/', 'http://198.51.100.1/']) expect(await bad(url)).toEqual({ ok: false, http_status: null, error: 'address' });
  expect(await real.x.test(target('alt_1', '', { to: null }))).toEqual({ ok: false, http_status: null, error: 'key' });
});

test('a receiver that is down gets everything later, in order; it is asked less and less often, or when it said', async () => {
  let down = true, after: string | null = null;
  const a = receiver(() => (down ? new Response('no', { status: 503, headers: after ? { 'retry-after': after } : {} }) : 200)), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  const began = r.clock.now;
  await r.put('n0');
  expect(r.state()).toMatchObject({ status: 'failing', http_status: 503, since: new Date(began).toISOString(), sent_lines: 0 });
  for (let i = 1; i <= 20; i++) { r.x.take([row(`n${i}`)]); await r.pass(MIN, l, 10_000); }
  // 5 s, 10, 20, 40, 80, 160 and then every 5 minutes at most.
  expect(a.asked.length).toBeGreaterThanOrEqual(8);
  expect(a.asked.length).toBeLessThanOrEqual(14);
  down = false;
  await r.pass(5 * MIN, l);
  expect(a.lines()).toEqual(Array.from({ length: 21 }, (_, i) => `n${i}`));
  expect(r.state()).toMatchObject({ status: 'ok', http_status: 200, sent_lines: 21, dropped_lines: 0 });
  down = true; after = '120';
  await r.put('late');
  const n = a.asked.length;
  await r.pass(110_000, l, 10_000);
  expect(a.asked.length).toBe(n);
  await r.pass(20_000, l, 10_000);
  expect(a.asked.length).toBe(n + 1);
});

test('a token that ran out costs no line: it is tried every five minutes, and at once when its owner changes it', async () => {
  const a = receiver((g) => (g.headers.get('authorization') === 'Bearer new' ? 200 : 401)), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  await r.put('one');
  await r.pass(30 * MIN, l);
  expect(a.asked.length).toBeGreaterThanOrEqual(6);
  expect(a.asked.length).toBeLessThanOrEqual(8);
  await r.put('two');
  // Not what the receiver wrote, in which the token is.
  expect(JSON.stringify(r.x.states())).not.toContain('abc');
  await r.feed(list(target('alt_1', a.url, { rev: 2, to: { url: a.url, headers: { authorization: 'Bearer new' } } })));
  await r.until(() => a.lines().length === 2);
  // A control plane that had read the list before the change does not bring the old one back.
  await r.feed(l);
  expect(r.state()).toMatchObject({ rev: 2, status: 'ok', sent_lines: 2, dropped_lines: 0 });
});

test('a body that is too large goes in parts; what is refused for good is dropped and counted, and the next goes', async () => {
  const a = receiver((g) => (g.raw > 150_000 ? 413 : g.lines.some((l) => l.startsWith('bad')) ? 400 : 200)), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  const lines = Array.from({ length: 40 }, (_, i) => long(`n${i}`));
  await r.put(...lines);
  await r.until(() => a.lines().length === 40);
  expect(a.lines()).toEqual(lines);
  expect(a.asked.length).toBeLessThan(16);
  await r.put('bad'); await r.put('good');
  await r.pass(MIN, l);
  expect(a.lines().slice(40)).toEqual(['good']);
  expect(r.state()).toMatchObject({ status: 'ok', sent_lines: 41, dropped_lines: 1 });
  // A place that refuses everything loses a file for each try, not all of them at once.
  const b = receiver(() => 400), q = rig(), m = list(target('alt_1', b.url));
  await q.feed(m);
  for (let i = 0; i < 30; i++) { q.x.take([row(`n${i}`)]); await q.pass(MIN, m); }
  expect(b.asked.length).toBeLessThan(16);
  expect(q.state()).toMatchObject({ status: 'failing', http_status: 400 });
});

test('what was taken of a body in parts is not sent again when the rest fails for a while', async () => {
  let n = 0;
  const a = receiver((g) => (g.raw > 150_000 ? 413 : ++n > 2 && n < 6 ? 503 : 200)), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  const lines = Array.from({ length: 30 }, (_, i) => long(`n${i}`));
  await r.put(...lines);
  await r.pass(5 * MIN, l);
  expect(a.lines()).toEqual(lines);
});

test('a file that a receiver fails on for an hour makes way for the next', async () => {
  const a = receiver((g) => (g.lines.includes('poison') ? 500 : 200)), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  await r.put('poison');
  await r.pass(11 * MIN, l);
  r.x.take([row('fine')]);
  await r.pass(80 * MIN, l);
  expect(a.lines()).toEqual(['fine']);
  expect(r.state()).toMatchObject({ status: 'ok', dropped_lines: 1 });
});

test('after three days without one line taken a target is off and has nothing left, until it is changed', async () => {
  const a = receiver(() => 404), r = rig(), l = list(target('alt_1', a.url));
  await r.feed(l);
  for (let h = 0; h < 72; h++) { r.x.take([row(`n${h}`)]); await r.x.tick(); await r.pass(HOUR, l, 30 * MIN); }
  // From the first try that failed on.
  await r.pass(HOUR, l, 30 * MIN);
  expect(r.state()).toMatchObject({ status: 'off', http_status: 404, waiting_bytes: 0 });
  // The lines of the last two days had to go before, as they were a day old.
  expect(r.state()!.dropped_lines).toBeGreaterThan(40);
  const n = a.asked.length;
  await r.put('nobody takes this'); await r.pass(HOUR, l, 10 * MIN);
  expect([a.asked.length, readdirSync(join(r.dir, 'export'))]).toEqual([n, []]);
  const b = receiver();
  await r.feed(list(target('alt_1', b.url, { rev: 2 })));
  await r.put('again');
  await r.until(() => b.lines().length);
  expect([b.lines()[0], r.state()!.status]).toEqual(['again', 'ok']);
  // Another box switched it off.
  await r.feed(list(target('alt_1', b.url, { rev: 2, off: true })));
  await r.put('more');
  expect([r.state()!.status, b.lines().includes('more')]).toEqual(['off', false]);
}, 30_000);

test('receivers that are slow do not hold up the others, and each has one request at a time', async () => {
  let at = 0, most = 0;
  const slow = receiver(async () => { most = Math.max(most, ++at); await Bun.sleep(2_100); at--; return 200; }), quick = receiver(), r = rig();
  const ids = Array.from({ length: 24 }, (_, i) => `alt_s${i}`), l = list(...ids.map((id) => target(id, slow.url)), target('alt_q', quick.url));
  await r.feed(l);
  // The first round teaches which of them are slow: it is the only one that can take all 16 places.
  await r.put('n0');
  await Bun.sleep(4_600);
  expect(most).toBeLessThanOrEqual(16);
  most = 0;
  const began = Date.now();
  for (let i = 1; i <= 10; i++) { await r.put(`n${i}`); await r.until(() => quick.lines().includes(`n${i}`)); }
  expect(Date.now() - began).toBeLessThan(2_000);
  expect(most).toBeLessThanOrEqual(8);
}, 20_000);

test('nothing is sent before the first list after a start; what was taken by then is, and what is of no target any more never', async () => {
  const a = receiver(), first = rig(), l = list(target('alt_1', a.url), target('alt_2', a.url), target('alt_3', a.url, { app: 'app_9' }));
  await first.feed(l);
  first.x.take([row('before')]);
  await first.x.stop();
  expect(a.asked).toEqual([]);
  const file = join(first.dir, 'log-export.json'), saved = readFileSync(file, 'utf8');
  expect([saved.includes('abc'), saved.includes('127.0.0.1'), (statSync(file).mode & 0o777).toString(8)]).toEqual([false, false, '600']);

  const r = rig({}, first.dir);
  await r.put('after');
  await Bun.sleep(50);
  expect(a.asked).toEqual([]);
  await r.feed(list(target('alt_2', a.url)));
  await r.until(() => a.lines().length);
  await Bun.sleep(50);
  expect([a.lines(), readdirSync(join(r.dir, 'export'))]).toEqual([['before', 'after'], ['alt_2']]);
  // Nobody says any more which targets there are.
  r.clock.now += 61_000;
  await r.put('too late');
  expect(a.lines().length).toBe(2);
  await r.feed(list());
  await r.put('of nobody');
  expect([a.lines().length, readdirSync(join(r.dir, 'export')), r.x.states()]).toEqual([2, [], []]);
});

test('the stream itself says how many lines are missing, once, and why', async () => {
  let down = true;
  const a = receiver(() => (down ? 503 : 200)), r = rig({ queue: { free: async () => 100 * GiB, limits: { target: { bytes: 64 * 1024 * 1024, files: 2_000, ms: HOUR } } } }), l = list(target('alt_1', a.url));
  await r.feed(l);
  await r.put('one', 'two');
  await r.pass(2 * HOUR, l, 5 * MIN);
  down = false;
  await r.put('three');
  await r.pass(10 * MIN, l);
  expect(a.lines()).toEqual(['three', 'platinum: 2 lines from before this one could not be sent here: they waited for more than 24 hours']);
  expect(r.state()).toMatchObject({ sent_lines: 2, dropped_lines: 2 });
});

test('OTLP: lines a receiver says it left out of a body it took are counted, and the body does not go again', async () => {
  const partial = new BinaryWriter().tag(1, 2).fork().tag(1, 0).int64(2).tag(2, 2).string('too old').join().finish();
  const a = receiver((_, n) => (n === 1 ? new Response(partial as Uint8Array<ArrayBuffer>) : n === 2 ? Response.json({ partialSuccess: { rejectedLogRecords: '1' } }) : new Response(Buffer.from([255, 255, 255])))), r = rig(), l = list(target('alt_1', a.url, { format: 'otlp' }));
  await r.feed(l);
  for (const lines of [['a', 'b', 'c'], ['d', 'e'], ['f']]) await r.put(...lines);
  await r.until(() => a.got.length === 3);
  await Bun.sleep(20);
  expect(a.got[0]!.headers.get('content-type')).toBe('application/x-protobuf');
  expect(r.state()).toMatchObject({ status: 'ok', sent_lines: 3, dropped_lines: 3 });
});

test('where a target is is asked for once, and one that cannot be read is failing until it can', async () => {
  const a = receiver(), r = rig(), bad = list(target('alt_1', a.url, { to: null }), target('alt_2', a.url));
  expect([await r.feed(bad), await r.feed(bad)]).toEqual([['alt_1', 'alt_2'], ['alt_1']]);
  await r.put('one');
  expect([a.lines(), r.state()!.status, r.state()!.error, r.state()!.waiting_bytes > 0]).toEqual([['one'], 'failing', 'key', true]);
  await r.pass(6 * MIN, list(target('alt_1', a.url), target('alt_2', a.url)));
  expect([a.lines(), r.state()!.status, r.state()!.dropped_lines]).toEqual([['one', 'one'], 'ok', 0]);
  // What was asked for before a change says nothing of it.
  await r.feed(list(target('alt_1', 'http://127.0.0.1:1/', { rev: 2 })));
  r.x.told({ alt_1: { rev: 1, to: { url: a.url, headers: {} } } });
  await r.put('two');
  expect(a.lines().filter((l) => l === 'two').length).toBe(0);
});

test('a target that cannot be read here is not switched off for it, however long that lasts', async () => {
  const a = receiver(() => 503), r = rig(), bad = list(target('alt_1', a.url, { to: null }));
  await r.feed(bad);
  await r.pass(4 * DAY, bad, 2 * HOUR);
  expect(r.state()).toMatchObject({ status: 'failing', error: 'key' });
  // The key is there, and now the target itself fails: its three days begin here.
  await r.feed(list(target('alt_1', a.url)));
  await r.pass(HOUR, list(target('alt_1', a.url)), 10 * MIN);
  await r.put('one');
  await r.until(() => r.state()!.error === null);
  expect(r.state()).toMatchObject({ status: 'failing', http_status: 503 });
});

test('a test says what came back and does not wait in the queue', async () => {
  let status = 200;
  const a = receiver(() => status), r = rig();
  await r.feed(list());
  expect(await r.x.test(target('alt_9', a.url))).toEqual({ ok: true, http_status: 200, error: null });
  expect(a.lines()[0]).toStartWith('platinum: a test line');
  status = 403;
  expect(await r.x.test(target('alt_9', a.url))).toEqual({ ok: false, http_status: 403, error: null });
  expect(await r.x.test(target('alt_9', 'http://127.0.0.1:1/'))).toEqual({ ok: false, http_status: null, error: 'unreachable' });
  expect(readdirSync(join(r.dir, 'export'))).toEqual([]);
});

test('which headers are not an owner\'s to set', () => {
  for (const h of ['Host', 'content-length', 'Transfer-Encoding', 'forwarded', 'X-Forwarded-For', 'x-real-ip', 'CF-Connecting-IP', 'x-pt-peer-ip', 'proxy-authorization']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, true]);
  for (const h of ['authorization', 'x-api-key', 'dd-api-key', 'x-scope-orgid', 'hostname', 'signature']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, false]);
});
