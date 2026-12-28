// The sender against receivers over real HTTP, on a clock the test moves. Run: bun test src/telemetry/logExport.test.ts
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { EgressRefused, type PinnedInit } from '../net/publicEgress';
import { GiB, MiB } from './limits';
import { LogExport, type LogExportOptions, RESERVED_HEADER, type ReadAt, type Target, type TargetList, type To } from './logExport';
import type { LogRow } from './rows';
import { type Body, readHead } from './spool';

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
let reads = 0;
/** Each is newer than the one before it. */
const list = (...targets: Full[]) => ({ read: [++reads, 0] as ReadAt, targets, names: { app_1: 'shop' }, ours: ['203.0.113.7'] });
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
  const real = rig({ post: undefined }), bad = async (url: string) => { await real.feed(list(target('alt_1', url, { rev: ++reads }))); return real.x.test({ id: 'alt_1', rev: reads - 1 }); };
  for (const url of ['https://203.0.113.7/', 'https://10.0.0.1/', 'https://198.51.100.1:8443/', 'http://198.51.100.1/']) expect(await bad(url)).toEqual({ ok: false, http_status: null, error: 'address' });
  await real.feed(list(target('alt_1', '', { to: null })));
  expect(await real.x.test({ id: 'alt_1', rev: 1 })).toEqual({ ok: false, http_status: null, error: 'key' });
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
  expect([a.asked.length, readdirSync(join(r.dir, 'export', 'alt_1'))]).toEqual([n, []]);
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

test('a test says what came back, does not wait in the queue, and goes only where and when a line would', async () => {
  let status = 200, at = 0, most = 0;
  const a = receiver(async () => { most = Math.max(most, ++at); await Bun.sleep(50); at--; return status; }), r = rig(), all = Array.from({ length: 20 }, (_, i) => target(`alt_${i}`, a.url));
  await expect(r.x.test({ id: 'alt_0', rev: 1 })).rejects.toThrow('no list');
  await r.feed(list(...all));
  expect(await r.x.test({ id: 'alt_0', rev: 1 })).toEqual({ ok: true, http_status: 200, error: null });
  expect(a.lines()[0]).toStartWith('platinum: a test line');
  status = 403;
  expect(await r.x.test({ id: 'alt_0', rev: 1 })).toEqual({ ok: false, http_status: 403, error: null });
  // They take places, so that lines have some too; and one for a target at a time.
  const many = await Promise.allSettled([...all, all[0]!].map((t) => r.x.test({ id: t.id, rev: 1 })));
  expect([most, many.filter((x) => x.status === 'fulfilled').length]).toEqual([8, 8]);
  expect(r.state('alt_0')).toMatchObject({ status: 'ok', http_status: null });
  // Not as it was before a change, and not once nobody says any more which targets there are. One that is off can be tried.
  const next = list(target('alt_0', 'http://127.0.0.1:1/', { rev: 2 }), target('alt_1', a.url, { off: true })), n = a.asked.length;
  await r.feed(next);
  r.x.told({ alt_1: { rev: 1, to: next.targets[1]!.to } });
  await expect(r.x.test({ id: 'alt_0', rev: 1 })).rejects.toThrow();
  expect(await r.x.test({ id: 'alt_0', rev: 2 })).toEqual({ ok: false, http_status: null, error: 'unreachable' });
  expect(await r.x.test({ id: 'alt_1', rev: 1 })).toMatchObject({ http_status: 403 });
  r.clock.now += 61_000;
  await expect(r.x.test({ id: 'alt_1', rev: 1 })).rejects.toThrow();
  expect([a.asked.length, readdirSync(join(r.dir, 'export'))]).toEqual([n + 1, []]);
});

test('a target that is deleted or changed as its lines are read from the disk, or as its name is looked up, gets nothing where it was', async () => {
  const old = receiver(), next = receiver();
  for (const during of ['read', 'lookup'] as const) for (const then of [[], [target('alt_1', next.url, { rev: 2 })]]) {
    let gone = async () => {}, asked = 0;
    const r = rig({ post: async (url, init) => {
      asked++;
      if (during === 'lookup') await gone();
      if (init.refuse!('198.51.100.1')) throw new EgressRefused('blocked_address', 'one of ours');
      return fetch(url, { method: 'POST', body: init.body, headers: init.headers });
    } });
    await r.feed(list(target('alt_1', old.url)));
    gone = async () => { gone = async () => {}; await r.feed(list(...then)); };
    r.x.take([row('one')]);
    await r.x.tick();
    if (during === 'read') await gone();
    await Bun.sleep(50); await r.x.tick(); await Bun.sleep(50);
    expect([during, then.length, old.asked.length, next.lines().splice(0).length, asked]).toEqual([during, then.length, 0, then.length, then.length + Number(during === 'lookup')]);
    if (then.length) expect(r.state()).toMatchObject({ rev: 2, status: 'ok', sent_lines: 1, dropped_lines: 0 });
    next.got.splice(0);
  }
});

test('the parts of a body stop too once nobody says any more which targets there are', async () => {
  const a = receiver((g) => (g.raw > 100_000 ? 413 : 200)), r = rig();
  await r.feed(list(target('alt_1', a.url)));
  const began = r.clock.now, says = a.asked.push.bind(a.asked);
  a.asked.push = (g) => { r.clock.now += 10_000; return says(g); };
  for (let i = 0; i < 40; i++) r.x.take([row(long(`n${i}`))]);
  await r.x.tick();
  await r.until(() => r.clock.now > began + 60_000);
  await Bun.sleep(100);
  expect(a.asked.length).toBe(7);
  expect(r.state()!.sent_lines).toBe(a.lines().length);
});

test('what was taken of a body in parts is counted once and does not go again: not after a change of the address, nor after a restart', async () => {
  for (const then of ['change', 'restart'] as const) {
    let n = 0;
    const lines = Array.from({ length: 10 }, (_, i) => long(`n${i}`)), a = receiver((g) => (g.lines.length > 5 ? 413 : ++n > 1 ? 503 : 200)), b = receiver();
    let r = rig();
    await r.feed(list(target('alt_1', a.url)));
    for (const l of lines) r.x.take([row(l)]);
    await r.x.tick();
    await r.until(() => r.state()!.status === 'failing');
    if (then === 'restart') { await r.x.stop(); r = rig({}, r.dir); }
    await r.feed(list(target('alt_1', b.url, { rev: 2 })));
    await r.x.tick();
    await r.until(() => b.lines().length);
    await Bun.sleep(30);
    expect([then, a.lines().map((l) => l.split(' ')[0]), b.lines().map((l) => l.split(' ')[0])]).toEqual([then, ['n0', 'n1', 'n2', 'n3', 'n4'], ['n5', 'n6', 'n7', 'n8', 'n9']]);
    expect(r.state()).toMatchObject({ sent_lines: 10, dropped_lines: 0, waiting_bytes: 0 });
  }
});

test('a target that waits holds no memory, however far its body was sent', async () => {
  const bodies: WeakRef<Uint8Array>[] = [], ids = Array.from({ length: 72 }, (_, i) => `alt_${i}`), all = list(...ids.map((id) => target(id, 'https://x.test/')));
  const r = rig({ post: async (_, init) => {
    bodies.push(new WeakRef(init.body as Uint8Array));
    const raw = Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>);
    return new Response(null, { status: raw.length > 500_000 ? 413 : Buffer.from(raw).includes('"n0 ') ? 200 : 503 });
  } });
  // Nobody says yet where they are, so that all of it is one file each.
  await r.x.feed(all);
  for (let i = 0; i < 48; i++) { r.x.take([row(`n${i} ${crypto.getRandomValues(Buffer.alloc(12_000)).toString('base64')}`)]); if (i % 12 === 11) await r.x.tick(); }
  await r.feed(all);
  for (let i = 0; i < 5; i++) await r.until(() => ids.every((id) => r.state(id)!.status === 'failing')).catch((e) => { if (i === 4) throw e; });
  expect(r.x.states().every((s) => s.sent_lines === 24 && s.waiting_bytes > 0)).toBe(true);
  for (let i = 0; i < 5; i++) { await Bun.sleep(20); Bun.gc(true); }
  // Half a body for each would be 21 MiB.
  expect([bodies.length, bodies.reduce((n, b) => n + (b.deref()?.length ?? 0), 0) < 2 * MiB]).toEqual([3 * 72, true]);
}, 40_000);

test('a list that took long on its way changes nothing: a target that was made since keeps its lines, also after a restart', async () => {
  const a = receiver(), first = rig(), late = list(target('alt_1', a.url)), now = list(target('alt_1', a.url, { rev: 2 }), target('alt_2', a.url, { to: null }));
  await first.feed(now);
  await first.put('one');
  await first.feed(late);
  expect(first.x.states().map((s) => [s.target, s.rev, s.waiting_bytes > 0])).toEqual([['alt_1', 2, false], ['alt_2', 1, true]]);
  // A crash: nothing is written any more.
  const r = rig({}, first.dir);
  await r.feed(late);
  expect(r.x.states().map((s) => [s.target, s.rev, s.waiting_bytes > 0])).toEqual([['alt_1', 2, false], ['alt_2', 1, true]]);
  await r.put('two');
  expect(a.lines()).toEqual(['one']);
  // Read in the same moment but for one transaction that has ended since.
  await r.feed({ ...now, read: [now.read[0], 1], targets: [now.targets[1]!] });
  await r.feed(now);
  expect(r.x.states().map((s) => s.target)).toEqual(['alt_2']);
  // A database that was put back to an earlier day: a minute without a newer list, and it counts from there.
  await r.feed(late);
  expect(r.x.states().map((s) => s.target)).toEqual(['alt_2']);
  r.clock.now += 61_000;
  await r.feed(late);
  expect(r.x.states().map((s) => s.target)).toEqual(['alt_1']);
});

test('what still waits as a target is switched off is counted as lost, whoever switched it off', async () => {
  for (const who of ['itself', 'another box'] as const) {
    let hold = Promise.resolve();
    const a = receiver(async () => { await hold; return 503; }), r = rig(), l = list(target('alt_1', a.url));
    await r.feed(l);
    await r.put('one', 'two');
    if (who === 'itself') { await r.pass(4 * DAY, l, HOUR); expect(r.state()!.dropped_lines).toBe(2); await r.feed(list(target('alt_1', a.url, { rev: 2 }))); await r.put('three', 'four'); for (const end = r.clock.now + 3 * DAY; r.clock.now < end;) { r.clock.now += 6 * HOUR; await r.feed(list(target('alt_1', a.url, { rev: 2 }))); r.x.take([row('x'), row('y')]); await r.x.tick(); await Bun.sleep(20); } await r.pass(6 * HOUR, list(target('alt_1', a.url, { rev: 2 })), 10 * MIN); }
    else {
      // One request is under way as it is heard, and one more line comes just before.
      let go = () => {};
      hold = new Promise((ok) => { go = ok; });
      r.clock.now += MIN; await r.feed(l); await r.x.tick();
      await r.until(() => a.asked.length > 1);
      r.x.take([row('three'), row('four')]);
      await r.feed(list(target('alt_1', a.url, { off: true })));
      go();
      await Bun.sleep(50); await r.x.tick();
    }
    const s = r.state()!;
    expect([who, s.status, s.waiting_bytes, s.sent_lines, s.dropped_lines]).toEqual([who, 'off', 0, 0, who === 'itself' ? 4 + 2 * 12 : 4]);
  }
}, 20_000);

/**
 * Everything at once, in any order: lines, lists that are new and lists that took long, targets that are made, changed,
 * switched off and deleted, bodies that are too large or refused, answers that are lost, a kill, a stop. Then all is well,
 * and what is left goes out.
 */
async function anything(steps: number, ends_: boolean): Promise<{ got: number }> {
  const pick = <T>(of: T[]) => of[Math.floor(Math.random() * of.length)]!, chance = (p: number) => Math.random() < p;
  type T = { id: string; rev: number; off: boolean };
  const db = new Map<string, T>(), dir = mkdtempSync(join(tmpdir(), 'logexport-'));
  let known = new Map<string, T>(), heard = 0, read = 0, made = 0, line = 0, well = false, loose: string[] = [];
  /** Of each target: what was taken for it, what came, how often, and what may be missing, or may come twice. */
  const wants = new Map<string, Set<string>>(), came = new Map<string, Map<string, number>>(), mayMiss = new Set<string>(), mayRepeat = new Set<string>();
  /** What a target was heard to have taken. */
  const said: string[] = [];
  /** Its line that says how many are missing can be lost as well: refused, or as it is switched off. */
  const notes = new Map<string, { refused: number; off: number }>();
  const wrong: string[] = [], clock = { now: Date.now() };
  const start = () => {
    const box = { dead: false };
    const it = rig({ now: () => clock.now, post: async (url, init) => {
      if (box.dead) await new Promise(() => {});
      const [id, rev] = new URL(url).pathname.slice(1).split('/') as [string, string], lines = Buffer.from(Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>)).toString().trimEnd().split('\n').map((l) => JSON.parse(l).message.split(' ')[0] as string);
      const late = async () => { await Bun.sleep(Math.random() * 4); if (box.dead) await new Promise(() => {}); init.signal!.throwIfAborted(); };
      // Its name is looked up.
      if (chance(0.5)) await late();
      if (init.refuse!('198.51.100.1')) throw new EgressRefused('blocked_address', 'one of ours');
      const t = known.get(id);
      if (!t || t.off || String(t.rev) !== rev || clock.now - heard > MIN) wrong.push(`a request to ${id}/${rev}, which is ${JSON.stringify(t)}, ${clock.now - heard} ms after a list`);
      if (Buffer.concat([Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>)]).length > 40_000) { await late(); return new Response(null, { status: 413 }); }
      if (!well && chance(0.3)) { await late(); return new Response(null, { status: 503 }); }
      if (!well && chance(0.05)) { await late(); for (const l of lines) mayMiss.add(`${id} ${l}`); notes.get(id)!.refused += lines.filter((l) => l === 'platinum:').length; return new Response(null, { status: 400 }); }
      const c = came.get(id)!, open = lines.map((l) => `${id} ${l}`).filter((l) => !mayRepeat.has(l));
      for (const l of lines) c.set(l, (c.get(l) ?? 0) + 1);
      for (const l of open) mayRepeat.add(l);
      await late();
      if (!well && chance(0.03)) throw new Error('reset');
      for (const l of open) mayRepeat.delete(l);
      for (const l of lines) said.push(`${id} ${l}`);
      return new Response(null, { status: 200 });
    } }, dir);
    return Object.assign(it, { box });
  };
  let r = start();
  const look = () => ({ read: [++read, 0] as ReadAt, targets: [...db.values()].map((t): Full => ({ ...target(t.id, `https://x.test/${t.id}/${t.rev}`), rev: t.rev, off: t.off })), names: { app_1: 'shop' }, ours: [] as string[] });
  let lists = [look()];
  const feed = async (l: List) => {
    if (l.read[0] >= read) {
      heard = clock.now; known = new Map(l.targets.map((t) => [t.id, { id: t.id, rev: t.rev, off: t.off }]));
      for (const t of known.values()) if (t.off) for (const x of wants.get(t.id)!) if (!came.get(t.id)!.has(x)) mayMiss.add(`${t.id} ${x}`);
    }
    await r.feed(l);
  };
  const newest = async () => { lists = [...lists.slice(-4), look()]; await feed(lists.at(-1)!); };
  const under: Promise<unknown>[] = [];
  for (let i = 0; i < steps; i++) {
    const p = Math.random();
    if (p < 0.4) {
      const lines = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => `n${++line}`);
      for (const t of known.values()) if (!t.off) for (const l of lines) { wants.get(t.id)!.add(l); loose.push(`${t.id} ${l}`); }
      r.x.take(lines.map((l) => row(`${l} ${'x'.repeat(Math.random() * 12_000)}`)));
    } else if (p < 0.6) { const n = loose.length; const t = r.x.tick(); if (chance(0.5)) { await t; loose = loose.slice(n); } else under.push(t); }
    else if (p < 0.72) under.push(newest());
    else if (p < 0.8) { if (clock.now - heard < MIN - 1_000) under.push(feed(pick(lists))); }
    else if (p < 0.84 && db.size < 5) { const id = `alt_${++made}`; db.set(id, { id, rev: 1, off: false }); wants.set(id, new Set()); came.set(id, new Map()); notes.set(id, { refused: 0, off: 0 }); }
    else if (p < 0.9 && db.size) { const t = pick([...db.values()]); db.set(t.id, { ...t, rev: t.rev + 1, off: false }); }
    else if (p < 0.91 && db.size) { const t = pick([...db.values()]); db.set(t.id, { ...t, off: true }); notes.get(t.id)!.off++; }
    else if (p < 0.925 && db.size) db.delete(pick([...db.keys()]));
    else if (p < 0.94 && ends_) {
      await Promise.all(under.splice(0));
      if (chance(0.5)) await r.x.stop();
      else {
        // What is not on the disk yet is lost with it.
        await r.x.tick(); loose = [];
        for (const t of known.values()) if (!t.off) { wants.get(t.id)!.add(`n${++line}`); mayMiss.add(`${t.id} n${line}`); }
        r.x.take([row(`n${line}`)]);
        // How far a file was sent is written every few seconds, so of one that was sent in part it may all go again.
        const files = join(dir, 'export');
        for (const id of readdirSync(files)) for (const f of readdirSync(join(files, id))) {
          const h = readHead<Body>(join(files, id, f))!;
          for (const l of Buffer.from(Bun.gunzipSync(new Uint8Array(readFileSync(join(files, id, f)).subarray(h.from)))).toString().trimEnd().split('\n')) mayRepeat.add(`${id} ${JSON.parse(l).message.split(' ')[0]}`);
        }
        r.box.dead = true; await Bun.sleep(15);
      }
      r = start();
      if (chance(0.5)) await feed(lists.at(-1)!);
    } else clock.now += Math.random() * 20_000;
    if (chance(0.3)) await Bun.sleep(Math.random() * 5);
  }
  await Promise.all(under); await r.x.tick();
  well = true;
  await newest();
  const on = [...db.values()].filter((t) => !t.off);
  for (const t of on) wants.get(t.id)!.add('n0');
  r.x.take([row('n0')]);
  for (let i = 0; i < 60 && (i < 2 || on.some((t) => r.state(t.id)!.waiting_bytes)); i++) { clock.now += 6 * MIN; await newest(); await r.x.tick(); await Bun.sleep(40); }
  expect(wrong).toEqual([]);
  for (const t of on) {
    const had = came.get(t.id)!, ours = [...had.keys()].filter((l) => l.startsWith('n')), s = r.state(t.id)!;
    expect([s.status, s.waiting_bytes, ours.filter((l) => !wants.get(t.id)!.has(l))]).toEqual(['ok', 0, []]);
    const missing = [...wants.get(t.id)!].filter((l) => !had.has(l));
    expect(missing.filter((l) => !mayMiss.has(`${t.id} ${l}`))).toEqual([]);
    expect(ours.filter((l) => had.get(l)! > 1 && !mayRepeat.has(`${t.id} ${l}`))).toEqual([]);
    // Without a kill each line is in one of the two counts, and in it once.
    const took = said.filter((x) => x.startsWith(`${t.id} `)), lines = took.filter((x) => !x.endsWith(' platinum:'));
    if (ends_) continue;
    const { refused, off } = notes.get(t.id)!, more = s.dropped_lines - (wants.get(t.id)!.size - lines.length);
    expect([t.id, s.sent_lines, new Set(lines).size, more >= refused && more <= refused + off]).toEqual([t.id, took.length, lines.length, true]);
  }
  return { got: [...came.values()].reduce((n, c) => n + c.size, 0) };
}
test('whatever happens in whatever order, each line is sent once or counted as lost, and nothing goes to a target that is no more or has moved', async () => {
  const all = await Promise.all(Array.from({ length: 8 }, (_, i) => anything(300, i % 2 === 1)));
  // So that it is no test of nothing.
  expect(all.reduce((n, x) => n + x.got, 0)).toBeGreaterThan(400);
}, 60_000);

test('which headers are not an owner\'s to set', () => {
  for (const h of ['Host', 'content-length', 'Transfer-Encoding', 'forwarded', 'X-Forwarded-For', 'x-real-ip', 'CF-Connecting-IP', 'x-pt-peer-ip', 'proxy-authorization']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, true]);
  for (const h of ['authorization', 'x-api-key', 'dd-api-key', 'x-scope-orgid', 'hostname', 'signature']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, false]);
});
