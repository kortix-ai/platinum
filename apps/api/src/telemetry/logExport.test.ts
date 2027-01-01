// The sender against receivers over real HTTP, on a clock the test moves. Run: bun test src/telemetry/logExport.test.ts
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { EgressRefused, type PinnedInit, pinnedFetch } from '../net/publicEgress';
import { GiB, MiB } from './limits';
import { lost, nothing, older, takeAddresses, takeList } from './exportOrder';
import { LogExport, type LogExportOptions, RESERVED_HEADER, type ReadAt, type Target, type TargetList, type To } from './logExport';
import type { LogRow } from './rows';
import { writeWhole } from './spool';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ends: (() => unknown)[] = [], stops: (() => unknown)[] = [];
// The senders first, as one that cannot write any more tries it for a second.
afterEach(async () => { await Promise.all(stops.splice(0).map((f) => f())); for (const f of ends.splice(0)) await f(); });

type Got = { lines: string[]; headers: Headers; raw: number };
/** Requests that a receiver has and does not answer yet. */
let held = 0;
/** A receiver. `says` decides; what it answers 2xx to is in `got`. */
function receiver(says: (g: Got, n: number) => number | Response | Promise<number | Response> = () => 200) {
  const got: Got[] = [], asked: Got[] = [];
  const s = Bun.serve({ port: 0, fetch: async (req) => {
    const raw = Bun.gunzipSync(new Uint8Array(await req.arrayBuffer())), text = Buffer.from(raw).toString();
    const g = { lines: req.headers.get('content-type') === 'application/x-ndjson' ? text.trimEnd().split('\n').map((l) => JSON.parse(l).message as string) : [], headers: req.headers, raw: raw.length };
    asked.push(g);
    held++;
    const a = await says(g, asked.length), res = typeof a === 'number' ? new Response('the token abc is not known', { status: a }) : a;
    held--;
    if (res.ok) got.push(g);
    return res;
  } });
  ends.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/in`, got, asked, lines: () => got.flatMap((g) => g.lines) };
}
type Full = Target & { to: To | null };
const target = (id: string, url: string, more: Partial<Full> = {}): Full => {
  const t = { id, org: 'org_a', app: null, format: 'jsonl' as const, rev: 1, off: null as string | null, to: { url, headers: { authorization: 'Bearer abc' } } as To | null, ...more };
  return { version: Bun.hash(JSON.stringify([t.rev, t.to])).toString(36), change: `${t.rev}`, ...t };
};
let reads = 0;
/** Each is newer than the one before it. */
const list = (...targets: Full[]) => ({ read: [++reads, 0] as ReadAt, targets, names: { app_1: 'shop' }, ours: ['203.0.113.7'] });
type List = ReturnType<typeof list>;
const row = (line: string, more: Partial<LogRow> = {}): LogRow => ({ org_id: 'org_a', app_id: 'app_1', ts: '2026-12-28T10:00:00.123Z', sandbox_id: 'sbx_1', boot: 'b1', pos: 0, release: 7, source: 'app', level: 'info', line, ...more });
const long = (s: string) => `${s} ${'x'.repeat(16_000)}`;

function rig(o: Partial<LogExportOptions> = {}, dir = mkdtempSync(join(tmpdir(), 'logexport-'))) {
  /** `ahead`: by how much what the machine says is the time is before or after that, as when somebody sets it. */
  const clock = { now: Date.now(), ahead: 0 }, inits: PinnedInit[] = [], box = { dead: false, ticket: '' };
  const x = new LogExport({
    dir: join(dir, 'export'), stateDir: dir, box: 'box1', now: () => clock.now + clock.ahead, steady: () => clock.now, queue: { free: async () => 100 * GiB },
    post: (url, init) => { inits.push(init); const { port: _p, refuse: _r, timeoutMs, ...rest } = init; return fetch(url, { ...rest, redirect: 'manual', signal: AbortSignal.any([init.signal!, AbortSignal.timeout(timeoutMs!)]) }); }, ...o,
  });
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  stops.push(() => (box.dead ? null : x.stop().catch(() => {})));
  const until = async (f: () => unknown) => { for (let i = 0; i < 400; i++) { if (f()) return quiet(0); await Bun.sleep(5); } throw new Error('it did not happen'); };
  /** What was begun has gone, but for what a receiver or a test holds back: a clock that a test moves does not wait for a machine that is busy. */
  const quiet = async (ms: number) => { await Bun.sleep(ms); for (let i = 0; i < 200 && (x['due'] || x['under'].size > held); i++) await Bun.sleep(5); };
  /** As a control plane does it: the list without what is secret, and then what is asked for. */
  const feed = async (l: List) => {
    const { need, ticket } = await x.feed({ ...l, targets: l.targets.map(({ to: _, ...t }) => t) } satisfies TargetList);
    box.ticket = ticket;
    if (need.length) tell(...l.targets.filter((t) => need.includes(t.id)));
    return need;
  };
  /** Says where targets are, as somebody who looked after the last answer. */
  const tell = (...of: Full[]) => x.told({ ticket: box.ticket, targets: Object.fromEntries(of.map((t) => [t.id, t])) });
  return {
    x, dir, clock, inits, until, feed, tell, box,
    /** Lines, and what comes of them now. */
    put: async (...lines: string[]) => { x.take(lines.map((l) => row(l))); await x.tick(); await quiet(30); },
    /** Time goes by, a minute at a time, with a list each. */
    pass: async (ms: number, l: List, step = MIN) => { for (const end = clock.now + ms; clock.now < end;) { clock.now = Math.min(end, clock.now + step); await feed(l); await x.tick(); await quiet(20); } },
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
  await r.until(() => r.state()!.sent_lines && r.state('alt_2')!.sent_lines);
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
  const real = rig({ post: undefined }), tried = async (t: Full) => { await real.feed(list(t)); return real.x.test(t); }, bad = (url: string) => tried(target('alt_1', url));
  for (const url of ['https://203.0.113.7/', 'https://10.0.0.1/', 'https://198.51.100.1:8443/', 'http://198.51.100.1/']) expect(await bad(url)).toEqual({ ok: false, http_status: null, error: 'address' });
  expect(await tried(target('alt_1', '', { to: null }))).toEqual({ ok: false, http_status: null, error: 'key' });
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
  await r.until(() => a.lines().length === 2 && r.state()!.sent_lines === 2);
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
  const long = '2026-12-01T00:00:00.000Z';
  await r.feed(list(target('alt_1', b.url, { rev: 2, off: long })));
  await r.put('more');
  // It says when it was found, and not when this box heard of it.
  expect([r.state()!.status, r.state()!.since, b.lines().includes('more')]).toEqual(['off', long, false]);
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
  r.tell(target('alt_1', a.url));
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
  await expect(r.x.test(all[0]!)).rejects.toThrow('no list');
  await r.feed(list(...all));
  expect(await r.x.test(all[0]!)).toEqual({ ok: true, http_status: 200, error: null });
  expect(a.lines()[0]).toStartWith('platinum: a test line');
  status = 403;
  expect(await r.x.test(all[0]!)).toEqual({ ok: false, http_status: 403, error: null });
  // They take places, so that lines have some too; and one for a target at a time.
  const many = await Promise.allSettled([...all, all[0]!].map((t) => r.x.test(t)));
  expect([most, many.filter((x) => x.status === 'fulfilled').length]).toEqual([8, 8]);
  expect(r.state('alt_0')).toMatchObject({ status: 'ok', http_status: null });
  // Not as it was before a change, and not once nobody says any more which targets there are. One that is off can be tried.
  const next = list(target('alt_0', 'http://127.0.0.1:1/', { rev: 2 }), target('alt_1', a.url, { off: new Date().toISOString() })), n = a.asked.length;
  await r.feed(next);
  r.tell(next.targets[1]!);
  await expect(r.x.test(all[0]!)).rejects.toThrow();
  expect(await r.x.test(next.targets[0]!)).toEqual({ ok: false, http_status: null, error: 'unreachable' });
  expect(await r.x.test(all[1]!)).toMatchObject({ http_status: 403 });
  r.clock.now += 61_000;
  await expect(r.x.test(all[1]!)).rejects.toThrow();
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
  await r.feed(late);
  expect(r.x.states().map((s) => s.target)).toEqual(['alt_2']);
});

test('a list that is older than the last one deletes nothing, also when none came for a minute: what it lacks is paused, and goes on with the next that has it', async () => {
  const a = receiver(), first = rig(), all = [target('alt_1', a.url), target('alt_2', a.url, { to: null })], late = [1, 2].map(() => list(all[0]!)), waits = (r: ReturnType<typeof rig>) => r.state('alt_2')?.waiting_bytes ?? 0;
  await first.feed(list(...all));
  await first.put('one');
  const had = waits(first);
  expect(had).toBeGreaterThan(0);
  first.clock.now += 61_000;
  // Two that were read before alt_2 was made: the second is newer than the first, and says no more than it.
  for (const l of late) await first.feed(l);
  expect(waits(first)).toBe(had);
  await first.x.stop();
  const r = rig({}, first.dir), now = target('alt_2', a.url), needs = await r.feed(late[1]!);
  // Paused: nothing goes there, not even what is asked for, and lines go on waiting. The others go on.
  r.tell(now);
  await r.put('two');
  await expect(r.x.test(now)).rejects.toThrow('no list');
  expect([needs, waits(r) > had, a.lines()]).toEqual([['alt_1'], true, ['one', 'two']]);
  await r.feed(list(target('alt_1', a.url), now));
  await r.until(() => a.lines().length === 4);
  expect([a.lines().slice(2), r.state('alt_2')]).toEqual([['one', 'two'], expect.objectContaining({ sent_lines: 2, dropped_lines: 0 })]);
  // One that is newer than the last that had it: it is no more.
  await r.feed(list(target('alt_1', a.url)));
  expect([r.x.states().map((s) => s.target), readdirSync(join(r.dir, 'export')).includes('alt_2')]).toEqual([['alt_1'], false]);
});

test('a late list that has a target as it was before a change, when it was off: no line of it is lost, and none goes before a newer list came', async () => {
  let up = false;
  const a = receiver(() => (up ? 200 : 503)), r = rig(), was = list(target('alt_1', a.url, { off: '2026-12-01T00:00:00.000Z' })), now = () => list(target('alt_1', a.url, { rev: 2 })), lost = () => [r.state()!.waiting_bytes > 0, r.state()!.dropped_lines];
  await r.feed(was);
  expect(r.state()!.status).toBe('off');
  await r.feed(now());
  await r.put('one');
  await r.until(() => a.asked.length === 1);
  r.clock.now += 61_000;
  // Whoever looks now does not find it as that list has it.
  await r.x.feed(was); await r.x.tick();
  expect([r.state()!.status, lost()]).toEqual(['failing', [true, 0]]);
  up = true;
  await r.put('two');
  expect(a.asked.length).toBe(1);
  await r.feed(now());
  await r.until(() => a.lines().length === 2);
  expect([a.lines(), r.state()!.dropped_lines]).toEqual([['one', 'two'], 0]);
});

test('a target that is missing for a day: all that waits is counted as lost, how new it may be, and it says so when it is back', async () => {
  const a = receiver(), r = rig(), late = list(), t = target('alt_1', a.url), waits = () => r.state()!.waiting_bytes > 0;
  await r.feed(list(t));
  await r.put('zero');
  await r.pass(2 * MIN, late);
  await r.put('one', 'two');
  await r.pass(DAY - 5 * MIN, late, HOUR);
  await r.put('three');
  expect([waits(), r.state()!.dropped_lines]).toEqual([true, 0]);
  await r.pass(10 * MIN, late, 5 * MIN);
  await r.put('four');
  expect(r.state()).toMatchObject({ waiting_bytes: 0, sent_lines: 1, dropped_lines: 3 });
  // Somebody looked, and it is there.
  await r.feed({ ...list(t), read: late.read });
  await r.put('five');
  await r.x.tick();
  await r.until(() => a.lines().length === 3);
  expect(a.lines()).toEqual(['zero', 'five', 'platinum: 3 lines from before this one could not be sent here: this target was on no list for 24 hours']);
  await r.pass(2 * DAY + 3 * HOUR, late, HOUR);
  expect([r.x.states(), readdirSync(join(r.dir, 'export'))]).toEqual([[], []]);
});

test('a target that is missing as no list comes any more: after a day its lines are counted as lost, and it takes none, before the next list', async () => {
  const a = receiver(), r = rig(), late = list(), t = target('alt_1', a.url);
  await r.feed(list(t));
  r.clock.now += 61_000;
  await r.feed(late);
  r.clock.now += DAY - HOUR;
  await r.put('one', 'two');
  expect(r.state()).toMatchObject({ dropped_lines: 0 });
  r.clock.now += 2 * HOUR;
  await r.put('three');
  expect(r.state()).toMatchObject({ waiting_bytes: 0, dropped_lines: 2 });
  // Somebody looked, and it is there: it says so.
  await r.feed({ ...list(t), read: late.read });
  await r.put('four');
  await r.x.tick();
  await r.until(() => a.lines().length === 2);
  expect(a.lines()).toEqual(['four', 'platinum: 2 lines from before this one could not be sent here: this target was on no list for 24 hours']);
});

test('a target that fails for three days is off then, also when lists from before its last change came late meanwhile', async () => {
  const a = receiver(() => 503), r = rig(), was = list(target('alt_1', a.url)), t = target('alt_1', a.url, { rev: 2 }), now = () => list(t);
  await r.feed(was); await r.feed(now()); await r.put('one');
  const { since } = r.state()!;
  for (let i = 0; i < 6; i++) {
    r.clock.now += 11 * HOUR;
    // Where it is now is what somebody says who looks: not what the list says.
    await r.x.feed({ ...was, read: [was.read[0], 0] }); r.tell(t);
    expect(r.state()).toMatchObject({ status: 'failing', since, rev: 2 });
    await r.feed(now()); await r.put(`n${i}`);
  }
  expect(r.state()).toMatchObject({ status: 'failing', since });
  r.clock.now += 7 * HOUR; await r.feed(now()); await r.put('last');
  await r.until(() => r.state()!.status === 'off');
});

test('a database that was put back to when a target was not off: it is tried again once somebody looked, and that it was off is not said of what it is now', async () => {
  const a = receiver(), r = rig(), was = list(target('alt_1', a.url)), since = '2026-12-01T00:00:00.000Z';
  await r.feed(list(target('alt_1', a.url, { rev: 2, off: since })));
  r.clock.now += 61_000;
  const { need, states } = await r.x.feed(was);
  expect([need, states.map((s) => [s.status, s.since, s.rev])]).toEqual([['alt_1'], [['off', since, 2]]]);
  await r.feed(was); await r.put('one');
  await r.until(() => a.lines().length);
  await r.feed(was);
  expect([a.lines(), r.state()]).toEqual([['one'], expect.objectContaining({ status: 'ok', rev: 1 })]);
});

test('what was written down of targets is gone, and their lines wait: a first list that says off loses none, a second does, or whoever looks', async () => {
  for (const really of [false, true, 'looked'] as const) {
    const a = receiver(() => 503), first = rig(), t = target('alt_1', a.url);
    await first.feed(list(t));
    await first.put('one');
    await first.x.stop();
    rmSync(join(first.dir, 'log-export.json'));
    const b = receiver(), r = rig({}, first.dir), off = target('alt_1', b.url, { off: '2026-12-01T00:00:00.000Z' });
    const { ticket } = await r.x.feed(list(off)); await r.x.tick(); await Bun.sleep(20);
    expect([r.state()!.waiting_bytes > 0, r.state()!.dropped_lines, b.asked.length]).toEqual([true, 0, 0]);
    if (really === 'looked') { r.box.ticket = ticket; r.tell(off); } else await r.feed(list(really ? off : target('alt_1', b.url, { rev: 2 })));
    if (!really) await r.until(() => b.lines().length);
    expect([r.state()!.status, r.state()!.waiting_bytes, r.state()!.dropped_lines, b.lines()]).toEqual(really ? ['off', 0, 1, []] : ['ok', 0, 0, ['one']]);
  }
});

test('off was heard, and lists that do not know it come late: nothing goes there, until its owner changes it. So it is when the one that says off is late', async () => {
  const a = receiver(), first = rig(), on = target('alt_1', a.url), off = target('alt_1', a.url, { off: '2026-12-01T00:00:00.000Z' });
  await first.feed(list({ ...on, to: null }));
  await first.put('one');
  await first.x.stop();
  rmSync(join(first.dir, 'log-export.json'));
  const r = rig({}, first.dir), says = list(off), same = { ...list(on), read: says.read };
  // Two control planes at once: both read the targets in one moment, and only the second that this one is off.
  await r.x.feed(says);
  expect(r.state()).toMatchObject({ status: 'ok', dropped_lines: 0 });
  // The second has the same change, and there is no other.
  const { need } = await r.x.feed(same);
  expect(need).toEqual([]);
  await r.put('two'); await r.feed(list(on)); await r.put('three');
  expect([a.asked.length, r.state()!.status, r.state()!.waiting_bytes, r.state()!.dropped_lines]).toEqual([0, 'off', 0, 1]);
  await r.feed(list(target('alt_1', a.url, { rev: 2 }))); await r.put('four');
  await r.until(() => a.lines().includes('four'));
  // It is on, at an address that is known. A list that was read before says that it is off, as whoever read it looked at that last.
  const b = receiver(), q = rig(), early = list(target('alt_1', b.url, { off: '2026-12-01T00:00:00.000Z' }));
  await q.feed(list(target('alt_1', b.url))); await q.put('five');
  await q.feed(early); await q.put('six'); await q.feed(list(target('alt_1', b.url))); await q.put('seven');
  expect([b.lines(), q.state()!.status, q.state()!.since]).toEqual([['five'], 'off', '2026-12-01T00:00:00.000Z']);
});

/** A disk that takes a while: what it is given stays on its way until `go`. */
function slowDisk() {
  let go = () => {}, wait = Promise.resolve();
  return { hold: () => { wait = new Promise((ok) => { go = ok; }); }, go: () => go(), queue: { free: async () => 100 * GiB, write: async (path: string, parts: readonly Uint8Array[]) => { await wait; await writeWhole(path, parts); } } };
}
test('a target was missing for too long as a line of it was on its way to the disk, was read from it, or was sent, and then somebody says that it is there: that line is given up, and those that come after are sent', async () => {
  for (const where of ['disk', 'read', 'receiver'] as const) {
    let answer = (_: number) => {}, reading = false;
    const disk = slowDisk(), a = receiver(() => (a.asked.length === 1 && where === 'receiver' ? new Promise<number>((ok) => { answer = ok; }) : 200)), r = rig({ queue: disk.queue }), late = list(), t = target('alt_1', a.url);
    await r.feed(list(t));
    const read = Promise.withResolvers<void>(), queue = r.x['queue'], whole = queue.read.bind(queue);
    if (where === 'read') queue.read = async (...of) => { reading = true; await read.promise; return whole(...of); };
    if (where === 'read') { await r.put('one'); await r.until(() => reading); }
    if (where === 'receiver') { await r.put('one'); await r.until(() => a.asked.length); }
    r.clock.now += 61_000; await r.feed(late);
    r.clock.now += DAY - 1;
    const { ticket } = await r.x.feed({ ...list(t), read: late.read });
    let writing: Promise<void> | null = null;
    if (where === 'disk') { disk.hold(); r.x.take([row('one')]); writing = r.x.tick(); await Bun.sleep(20); }
    r.clock.now += 2;
    r.box.ticket = ticket; r.tell(t);
    disk.go(); read.resolve(); answer(503); await writing; await Bun.sleep(30);
    expect([where, r.state()!.dropped_lines, r.state()!.waiting_bytes]).toEqual([where, 1, 0]);
    r.clock.now += HOUR; await r.feed({ ...list(t), read: late.read }); r.tell(t); await r.put('two'); await r.x.tick();
    await r.until(() => a.lines().includes('two'));
    expect([where, a.lines().includes('one')]).toEqual([where, false]);
  }
});

test('lines of a target that is to be deleted are given up: how many is in an answer before it goes, also with two lists at once, a line that is being written, or after days without one', async () => {
  for (const how of ['two at once', 'being written', 'no list for days'] as const) {
    const disk = slowDisk(), r = rig({ queue: disk.queue }), late = list(), said: number[] = [];
    const answers = async () => { const a = await r.x.feed(late); said.push(a.states[0]?.dropped_lines ?? -1); };
    await r.feed(list(target('alt_1', receiver().url)));
    r.clock.now += 61_000; await r.feed(late);
    r.clock.now += DAY - 1;
    if (how === 'being written') disk.hold();
    r.x.take([row('one')]); const writing = r.x.tick();
    if (how !== 'being written') await writing; else await Bun.sleep(20);
    if (how === 'no list for days') { r.clock.now += 2; await r.x.tick(); }
    r.clock.now += DAY + 2;
    await Promise.all([answers(), answers()]);
    disk.go(); await writing;
    for (let i = 0; i < 3; i++) await answers();
    // Lines that are lost are said, and then there is no such target.
    expect([how, said.includes(1), said.at(-1)]).toEqual([how, true, -1]);
  }
});

test('a target that was missing for too long, and a list that comes before the clock was looked at: what waited till then is counted as lost, and not sent', async () => {
  for (const days of [1, 2]) for (const there of [true, false]) {
    const a = receiver(), r = rig(), late = list(), t = target('alt_1', a.url);
    await r.feed(list(t));
    r.clock.now += 61_000; await r.feed(late);
    r.clock.now += DAY - 1;
    r.x.take([row('one')]);
    r.clock.now += 2 + (days - 1) * DAY;
    // No tick in between.
    const answer = await r.x.feed(there ? { ...list(t), read: late.read } : late);
    expect([days, there, answer.states.map((s) => [s.dropped_lines, s.waiting_bytes])]).toEqual([days, there, [[1, 0]]]);
    if (there) { r.box.ticket = answer.ticket; r.tell(t); await r.put('two'); await r.x.tick(); await r.until(() => a.lines().length === 2); expect(a.lines()[0]).toBe('two'); }
    // How many was said, and it can go.
    else expect((await r.x.feed(late)).states.length).toBe(days === 1 ? 1 : 0);
  }
});

test('a change that somebody confirmed is what is said of at once, not only after the next list', async () => {
  const a = receiver(), r = rig(), was = list(target('alt_1', a.url));
  await r.feed(list(target('alt_1', a.url, { rev: 2 })));
  r.clock.now += 61_000;
  const { states } = await r.x.feed(was);
  expect(states[0]!.rev).toBe(2);
  r.box.ticket = (await r.x.feed(was)).ticket; r.tell(was.targets[0]!);
  expect(r.state()).toMatchObject({ rev: 1, status: 'ok' });
});

test('the clock of the machine is put back or forward: a list that is too old stays so, a target that is missing for too long takes no lines, and one that fails is off after three days', async () => {
  const a = receiver(), r = rig(), late = list(), t = target('alt_1', a.url), l = list(t);
  await r.feed(l);
  r.clock.now += 61_000; r.clock.ahead = -HOUR;
  await r.put('one');
  expect(a.asked.length).toBe(0);
  await r.feed(late);
  r.clock.now += DAY + 1; r.clock.ahead = -3 * DAY;
  await r.put('two');
  expect(r.state()).toMatchObject({ waiting_bytes: 0, dropped_lines: 1 });
  // Another one fails, and the clock goes to and fro.
  const b = receiver(() => 503), q = rig(), m = list(target('alt_1', b.url));
  await q.feed(m); await q.put('one');
  const { since } = q.state()!;
  q.clock.ahead = 9 * DAY; await q.pass(HOUR, m, 10 * MIN);
  expect(q.state()).toMatchObject({ status: 'failing', since });
  q.clock.ahead = -9 * DAY;
  for (let i = 0; i < 12; i++) { await q.pass(6 * HOUR, m, 2 * HOUR); q.x.take([row(`n${i}`)]); await q.x.tick(); await Bun.sleep(20); }
  await q.pass(HOUR, m, 10 * MIN);
  expect(q.state()!.status).toBe('off');
});

test('a restart after the clock was put back: what waits for a missing target waits a day more at most, and is given up then', async () => {
  const first = rig(), late = list();
  await first.feed(list(target('alt_1', receiver().url))); first.clock.now += 61_000; await first.feed(late);
  first.clock.now += 20 * HOUR; await first.put('one'); await first.x.stop();
  const began = first.clock.now - 9 * DAY;
  let now = began;
  const next = new LogExport({ dir: join(first.dir, 'export'), stateDir: first.dir, box: 'box1', now: () => now, queue: { free: async () => 100 * GiB } });
  stops.push(() => next.stop().catch(() => {}));
  const how = async () => { await next.tick(); return next.states().map((s) => [s.waiting_bytes > 0, s.dropped_lines]); };
  now = began + DAY; expect(await how()).toEqual([[true, 0]]);
  now += 1; expect(await how()).toEqual([[false, 1]]);
});

test('whoever tests a target all the time does not keep its lines from it', async () => {
  const a = receiver(async () => { await Bun.sleep(5); return 200; }), r = rig(), t = target('alt_1', a.url);
  await r.feed(list(t));
  let on = true;
  const tests = (async () => { while (on) await r.x.test(t); })();
  await Bun.sleep(30);
  for (let i = 1; i <= 5; i++) { r.x.take([row(`n${i}`)]); await r.x.tick(); await Bun.sleep(40); }
  on = false; await tests;
  expect(a.lines().filter((l) => l.startsWith('n'))).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
});

test('sealed again, a target that is off stays off, and one that fails keeps the time since when it does', async () => {
  const a = receiver(() => 503), r = rig(), l = list(target('alt_1', a.url)), sealed = (n: number) => list(target('alt_1', a.url, { version: `sealed ${n}` }));
  await r.feed(l);
  await r.put('one');
  const { since } = r.state()!;
  await r.pass(2 * DAY, l, 4 * HOUR);
  expect(await r.feed(sealed(1))).toEqual(['alt_1']);
  expect(r.state()).toMatchObject({ status: 'failing', since });
  await r.pass(DAY, sealed(1), 4 * HOUR);
  r.x.take([row('two')]);
  await r.pass(8 * HOUR, sealed(1), HOUR);
  expect(r.state()!.status).toBe('off');
  const n = a.asked.length;
  await r.feed(sealed(2)); await r.put('three');
  expect([r.state()!.status, a.asked.length]).toEqual(['off', n]);
  await r.feed(list(target('alt_1', a.url, { version: 'changed', change: '2' })));
  await r.put('four');
  expect([r.state()!.status, a.asked.length]).toEqual(['failing', n + 1]);
});

test('a database that was put back: the same id and revision can be another address, and nothing goes to the one from before', async () => {
  const lost = receiver(), here = receiver(), r = rig(), back = reads;
  const edited = target('alt_1', lost.url, { rev: 2 }), again = target('alt_1', here.url, { rev: 2 });
  await r.feed({ ...list(edited), read: [back + 100, 0] });
  await r.put('one');
  await r.until(() => lost.lines().length);
  // Put back to before the edit, and edited anew: the same count, and what the process still knows of it is asked again.
  r.clock.now += 61_000;
  const l = { ...list(again), read: [back + 50, 0] as ReadAt };
  await r.x.feed(l);
  r.tell(edited);
  await r.put('two');
  await expect(r.x.test(edited)).rejects.toThrow('no list');
  expect([lost.lines(), here.lines(), await r.feed(l)]).toEqual([['one'], [], ['alt_1']]);
  await r.until(() => here.lines().length);
  expect([lost.lines(), here.lines()]).toEqual([['one'], ['two']]);
});

test('each address of a name is asked about right before it is tried: a target that went while the first was tried is not called at the second', async () => {
  const dialed: string[] = [], real = globalThis.fetch, l = list(target('alt_1', 'https://logs.example.test/in'));
  for (const then of ['deleted', 'moved', 'still there'] as const) {
    let meanwhile = async () => {};
    const r = rig({ post: (url, init) => pinnedFetch(url, init, async () => ['8.8.8.8', '1.1.1.1']) });
    globalThis.fetch = (async (url: string) => {
      const host = new URL(url).hostname; dialed.push(`${then} ${host}`);
      if (host === '1.1.1.1') return new Response('');
      await meanwhile();
      throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' });
    }) as any;
    try {
      await r.feed({ ...l, read: list().read });
      meanwhile = async () => { if (then !== 'still there') await r.x.feed(list(...then === 'moved' ? [target('alt_1', 'https://other.example.test/', { rev: 2 })] : [])); };
      await r.put('one');
      if (then === 'moved') expect(r.state()).toMatchObject({ status: 'ok', sent_lines: 0, dropped_lines: 0 });
    } finally { globalThis.fetch = real; }
  }
  expect(dialed).toEqual(['deleted 8.8.8.8', 'moved 8.8.8.8', 'still there 8.8.8.8', 'still there 1.1.1.1']);
});

test('one request at a time for a target, lines or a test, and 16 in all, also when targets are replaced while theirs are under way', async () => {
  let at = 0, most = 0, hold = Promise.withResolvers<void>();
  const a = receiver(async () => { most = Math.max(most, ++at); await hold.promise; at--; return 200; }), r = rig(), one = target('alt_1', a.url);
  await r.feed(list(one));
  await r.put('one');
  const said = r.x.test(one);
  // It waits for its turn, and there is no second one.
  await expect(r.x.test(one)).rejects.toThrow();
  await Bun.sleep(50);
  expect([a.asked.length, most]).toEqual([1, 1]);
  hold.resolve();
  expect(await said).toMatchObject({ ok: true });
  expect([a.lines(), most]).toEqual([['one', 'platinum: a test line. The log lines of your apps will arrive here'], 1]);

  hold = Promise.withResolvers(); most = 0;
  for (let round = 0; round < 3; round++) {
    await r.feed(list(...Array.from({ length: 20 }, (_, i) => target(`alt_${round}_${i}`, a.url))));
    await r.put('two');
  }
  expect([at, most]).toEqual([16, 16]);
  await expect(r.x.test(target('alt_2_0', a.url))).rejects.toThrow('too many');
  hold.resolve();
  await r.until(() => a.lines().length === 2 + 16 + 20);
  expect(most).toBe(16);
});

test('an end that the disk did not take is told, with how many lines go twice; without one they go on from where they were', async () => {
  for (const fails of [true, false]) {
    const lines = Array.from({ length: 20 }, (_, i) => long(`n${i}`)), short = (l: string[]) => l.map((x) => x.split(' ')[0]);
    let taken = 0;
    const a = receiver((g) => (g.lines.length > 5 ? 413 : ++taken > 2 ? 503 : 200)), b = receiver(), r = rig(), own = join(r.dir, 'export', 'alt_1');
    await r.feed(list(target('alt_1', a.url, { to: null })));
    for (const l of lines) r.x.take([row(l)]);
    await r.x.tick();
    const [file] = readdirSync(own), way = join(own, file!.replace('.seg', '.done.tmp'));
    if (fails) mkdirSync(way);
    await r.feed(list(target('alt_1', a.url, { rev: 2 })));
    await r.until(() => r.state()!.sent_lines === 10);
    await r.until(() => a.asked.length === 5);
    await Bun.sleep(20);
    if (fails) { await expect(r.x.stop()).rejects.toThrow('10 lines that targets have go to them again'); rmSync(way, { recursive: true }); }
    else await r.x.stop();
    const next = rig({}, r.dir);
    await next.feed(list(target('alt_1', b.url, { rev: 3 })));
    await next.x.tick();
    await next.until(() => b.lines().length);
    expect([fails, short(a.lines()), short(b.lines())]).toEqual([fails, short(lines.slice(0, 10)), short(lines.slice(fails ? 0 : 10))]);
  }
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
      await r.feed(list(target('alt_1', a.url, { off: new Date().toISOString() })));
      go();
      await Bun.sleep(50); await r.x.tick();
    }
    const s = r.state()!;
    expect([who, s.status, s.waiting_bytes, s.sent_lines, s.dropped_lines]).toEqual([who, 'off', 0, 0, who === 'itself' ? 4 + 2 * 12 : 4]);
  }
}, 20_000);

/**
 * Everything at once, in any order: lines, lists that are new, lists that took long, also when none came for a minute, a
 * database that is put back and edited anew, targets that are made, changed, switched off, deleted and tested, names with
 * several addresses of which some do not answer, bodies that are too large or refused, answers that are lost, a kill, a stop.
 * Then all is well, and what is left goes out.
 */
async function anything(steps: number, ends_: boolean): Promise<{ got: number; paused: number; held: number; back: number; tested: number }> {
  const pick = <T>(of: T[]) => of[Math.floor(Math.random() * of.length)]!, chance = (p: number) => Math.random() < p;
  /** `at`: where it is, another number for each change there ever was, also of one that was undone. */
  type T = { id: string; rev: number; at: number; seal: number };
  let db = new Map<string, T>(), read = 0;
  const off = new Set<string>(), dir = mkdtempSync(join(tmpdir(), 'logexport-')), isOff = (t: T) => off.has(`${t.id}:${t.at}`);
  /** The targets that the process has. */
  type Known = T & { off: boolean; begun: string };
  let known = new Map<string, Known>();
  /** The rule has a test of its own (exportOrder.test.ts). Beside it, what must hold of each request whatever it says. */
  let order = nothing(0), n = 0, newest_: { read: ReadAt; has: Map<string, number>; n: number } = { read: [0, 0], has: new Map(), n: 0 };
  /** Of each target the newest list that had it. */
  const had = new Map<string, ReadAt>();
  /** Of a target at a place: that it was heard to be off, from a list that was gone by or from somebody who looked. That stays true. */
  const heard = new Set<string>();
  /** When somebody last said where a target is. */
  const given = new Map<string, number>();
  /** Lines are taken for these. */
  const takes = () => [...known.values()].filter((t) => !t.off && !lost(order.targets.get(t.id)!, clock.now)).map((t) => t.id);
  let made = 0, line = 0, well = false, loose: string[] = [], pauses = 0, held = 0, days = 0, backs = 0, tested = 0, backup = { db: new Map(db), read };
  /** Of each target: what was taken for it, what came, how often, and what may be missing, or may come twice. */
  const wants = new Map<string, Set<string>>(), came = new Map<string, Map<string, number>>(), mayMiss = new Set<string>(), mayRepeat = new Set<string>();
  /** What a target was heard to have taken. */
  const said: string[] = [];
  /** Its line that says how many are missing can be lost as well: refused, too old, or as it is switched off. */
  const notes = new Map<string, { refused: number; off: number; old: number }>();
  /** Deleted, or gone for a day, and there again: its counts began anew. */
  const anew = new Set<string>();
  const wrong: string[] = [], clock = { now: Date.now() }, under = new Map<string, number>();
  const missed = (id: string) => { for (const x of wants.get(id)!) if (!came.get(id)!.has(x)) mayMiss.add(`${id} ${x}`); };
  const start = () => {
    order = { ...nothing(clock.now), read: order.read, targets: new Map([...order.targets].map(([id, k]) => [id, { ...k, known: false, from: 0 }])) };
    under.clear();
    const it: ReturnType<typeof rig> = rig({ now: () => clock.now, steady: () => clock.now, post: async (url, init) => {
      if (box.dead) await new Promise(() => {});
      const [id, at] = new URL(url).pathname.slice(1).split('/') as [string, string], raw = Buffer.from(Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>)), all = raw.toString().trimEnd().split('\n').map((l) => JSON.parse(l).message as string);
      const lines = all.map((l) => l.split(' ')[0]!), test = all[0]!.startsWith('platinum: a test line');
      const late = async () => { await Bun.sleep(Math.random() * 4); if (box.dead) await new Promise(() => {}); init.signal!.throwIfAborted(); };
      const asks = [...under.values()].reduce((n, x) => n + x, 0);
      if (under.get(id) || asks >= 16) wrong.push(`${under.get(id)} requests to ${id} and ${asks} in all, and one more`);
      under.set(id, 1);
      try {
        const no = () => new EgressRefused('blocked_address', 'one of ours');
        // Its name is looked up, and has several addresses.
        if (chance(0.5)) await late();
        const addresses = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, (_, i) => `198.51.100.${i + 1}`);
        if (addresses.some(init.refuse!)) throw no();
        for (const [i, ip] of addresses.entries()) {
          if (init.refuse!(ip)) throw no();
          const t = known.get(id);
          if (!t || (t.off && !test) || String(t.at) !== at || !order.heard || clock.now - order.heardAt > MIN) wrong.push(`a request to ${id}/${at}, which is ${JSON.stringify(t)}, ${clock.now - order.heardAt} ms after a list`);
          else if (!test && heard.has(`${id}/${at}`)) wrong.push(`a request to ${id}/${at}, which was heard to be off`);
          else if (newest_.has.get(id) !== t.at && !((given.get(`${id}/${at}`) ?? 0) > newest_.n)) wrong.push(`a request to ${id}/${at}, which the newest list lacks, and nobody has looked since`);
          if (i === addresses.length - 1 || chance(0.4)) break;
          await late();
        }
        if (test) { tested++; await late(); return new Response(null, { status: 200 }); }
        if (raw.length > 40_000) { await late(); return new Response(null, { status: 413 }); }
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
      } finally { if (!box.dead) under.delete(id); }
    } }, dir);
    const { box } = it;
    return it;
  };
  let r = start();
  const look = (list = true) => ({ read: [list ? ++read : read, 0] as ReadAt, targets: [...db.values()].map((t) => ({ ...target(t.id, `https://x.test/${t.id}/${t.at}`, { rev: t.rev, off: isOff(t) ? new Date(clock.now).toISOString() : null, change: `${t.at}`, version: `${t.at} ${t.seal}` }), at: t.at })), names: { app_1: 'shop' }, ours: [] as string[] });
  let lists = [look()];
  const feed = async (l: ReturnType<typeof look>) => {
    if (!older(l.read, newest_.read)) newest_ = { read: l.read, has: new Map(l.targets.map((t) => [t.id, t.at])), n: ++n };
    const by = takeList(order, l, clock.now);
    order = by.order;
    for (const t of l.targets) if (t.off) heard.add(`${t.id}/${t.at}`);
    if (by.went) {
      for (const id of by.deeds.gone) { known.delete(id); had.delete(id); missed(id); anew.add(id); }
      // One that is off stays so until it is sure that it was changed, whatever an older list says.
      for (const t of l.targets) { const was = known.get(t.id), { begun } = order.targets.get(t.id)!; known.set(t.id, { begun, id: t.id, rev: t.rev, at: t.at, seal: 0, off: was?.begun === begun && was.off }); }
      for (const t of l.targets) { if (t.off && order.targets.get(t.id)!.begun !== t.change) held++; if (!had.has(t.id) || !older(l.read, had.get(t.id)!)) had.set(t.id, l.read); }
      for (const t of known.values()) { const k = order.targets.get(t.id)!; if (t.off || lost(k, clock.now)) missed(t.id); if (k.paused) pauses++; }
    }
    for (const id of Object.keys(by.deeds.off)) { known.get(id)!.off = true; missed(id); }
    const it = r, { need, ticket } = await it.x.feed(l), looked = ++n, at = look(false).targets.filter((t) => need.includes(t.id));
    // Somebody looks now where they are, and says so now or a little later.
    if (chance(0.2)) await Bun.sleep(Math.random() * 5);
    const by_ = takeAddresses(order, Number(ticket.split('.')[1]), Object.fromEntries(at.map((t) => [t.id, t])));
    order = by_.order;
    for (const id of by_.anew) Object.assign(known.get(id)!, { off: false, begun: order.targets.get(id)!.begun });
    for (const t of at) if (t.off) heard.add(`${t.id}/${t.at}`);
    for (const id of Object.keys(by_.off)) { known.get(id)!.off = true; missed(id); }
    for (const t of at) given.set(`${t.id}/${t.at}`, Math.max(looked, given.get(`${t.id}/${t.at}`) ?? 0));
    it.x.told({ ticket, targets: Object.fromEntries(at.map((t) => [t.id, { version: t.version, change: t.change, off: t.off, to: { url: `https://x.test/${t.id}/${t.at}`, headers: {} } }])) });
  };
  const newest = async () => { lists = [...lists.slice(-6), look()]; await feed(lists.at(-1)!); };
  const doing: Promise<unknown>[] = [];
  for (let i = 0; i < steps; i++) {
    const p = Math.random();
    if (p < 0.38) {
      const lines = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => `n${++line}`);
      for (const id of takes()) for (const l of lines) { wants.get(id)!.add(l); loose.push(`${id} ${l}`); }
      r.x.take(lines.map((l) => row(`${l} ${'x'.repeat(Math.random() * 12_000)}`)));
    } else if (p < 0.58) { const n = loose.length; const t = r.x.tick(); if (chance(0.5)) { await t; loose = loose.slice(n); } else doing.push(t); }
    else if (p < 0.7) doing.push(newest());
    else if (p < 0.78) { if (chance(0.3)) clock.now += 61_000; doing.push(feed(pick(lists))); }
    else if (p < 0.82 && db.size < 5) { const id = `alt_${++made}`; db.set(id, { id, rev: 1, at: ++made, seal: 0 }); wants.set(id, new Set()); came.set(id, new Map()); notes.set(id, { refused: 0, off: 0, old: 0 }); }
    else if (p < 0.875 && db.size) { const t = pick([...db.values()]); db.set(t.id, { ...t, rev: t.rev + 1, at: ++made }); }
    else if (p < 0.883 && db.size) { const t = pick([...db.values()]); db.set(t.id, { ...t, seal: ++made }); }
    else if (p < 0.89 && db.size) { const t = pick([...db.values()]); off.add(`${t.id}:${t.at}`); notes.get(t.id)!.off++; }
    else if (p < 0.905 && db.size) db.delete(pick([...db.keys()]));
    else if (p < 0.912) backup = { db: new Map(db), read };
    // From here on it counts again what it had counted, and gives the same revisions to other addresses.
    else if (p < 0.92) { db = new Map(backup.db); read = backup.read; backs++; }
    else if (p < 0.935 && known.size) { const t = pick([...known.values()]); doing.push(r.x.test({ id: t.id, version: order.targets.get(t.id)!.version }).catch(() => {})); }
    // More than a day: whatever waits is too old, and who was missing before is given up. What is not on the disk yet is as
    // old as the first line of it, so that goes there before new lines come. Twice at most: after three days one that fails is switched off.
    else if (p < 0.937 && days < 2) { days++; await r.x.tick(); await r.x.tick(); clock.now += DAY + HOUR; for (const id of known.keys()) { missed(id); notes.get(id)!.old++; } await r.x.tick(); }
    else if (p < 0.95 && ends_) {
      await Promise.all(doing.splice(0));
      if (chance(0.5)) await r.x.stop();
      else {
        // What is not on the disk yet is lost with it.
        clock.now += 5_000; await r.x.tick(); loose = [];
        for (const id of takes()) { wants.get(id)!.add(`n${++line}`); mayMiss.add(`${id} n${line}`); }
        r.x.take([row(`n${line}`)]);
        // Of what was sent, only what no answer was heard to goes again.
        r.box.dead = true;
        // It is in this process still, and must begin nothing more with files that are the next one's by then.
        r.x['ending'].abort(); await Bun.sleep(15);
      }
      r = start();
      if (chance(0.5)) await feed(lists.at(-1)!);
    } else clock.now += Math.random() * 20_000;
    if (chance(0.3)) await Bun.sleep(Math.random() * 5);
  }
  await Promise.all(doing); await r.x.tick();
  well = true;
  clock.now += 61_000;
  await newest();
  const on = [...db.values()].filter((t) => !isOff(t));
  for (const t of on) wants.get(t.id)!.add('n0');
  r.x.take([row('n0')]);
  // On a clock of its own at first, for what waits after a failure, and then as long as this machine needs.
  for (let i = 0; i < 400 && (i < 2 || on.some((t) => r.state(t.id)!.waiting_bytes)); i++) { clock.now += i < 60 ? 6 * MIN : 1_000; await newest(); await r.x.tick(); await Bun.sleep(40); }
  expect(wrong).toEqual([]);
  for (const t of on) {
    const had = came.get(t.id)!, ours = [...had.keys()].filter((l) => l.startsWith('n')), s = r.state(t.id)!;
    expect([s.status, s.waiting_bytes, ours.filter((l) => !wants.get(t.id)!.has(l))]).toEqual(['ok', 0, []]);
    const missing = [...wants.get(t.id)!].filter((l) => !had.has(l));
    expect(missing.filter((l) => !mayMiss.has(`${t.id} ${l}`))).toEqual([]);
    expect(ours.filter((l) => had.get(l)! > 1 && !mayRepeat.has(`${t.id} ${l}`))).toEqual([]);
    // Without a kill each line is in one of the two counts, and in it once.
    const took = said.filter((x) => x.startsWith(`${t.id} `)), lines = took.filter((x) => !x.endsWith(' platinum:'));
    if (ends_ || anew.has(t.id)) continue;
    const { refused, off: offs, old } = notes.get(t.id)!, more = s.dropped_lines - (wants.get(t.id)!.size - lines.length);
    expect([t.id, s.sent_lines, new Set(lines).size, more >= refused && more <= refused + offs + old]).toEqual([t.id, took.length, lines.length, true]);
  }
  return { got: [...came.values()].reduce((n, c) => n + c.size, 0), paused: pauses, held, back: backs, tested };
}
test('whatever happens in whatever order, each line is sent once or counted as lost, and nothing goes to a target that is no more or has moved', async () => {
  const all = await Promise.all(Array.from({ length: 8 }, (_, i) => anything(300, i % 2 === 1)));
  // So that it is no test of nothing.
  const of = (what: 'got' | 'paused' | 'held' | 'back' | 'tested') => all.reduce((n, x) => n + x[what], 0);
  expect([of('got') > 400, of('paused') > 0, of('back') > 0, of('tested') > 0]).toEqual([true, true, true, true]);
}, 60_000);

test('which headers are not an owner\'s to set', () => {
  for (const h of ['Host', 'content-length', 'Transfer-Encoding', 'forwarded', 'X-Forwarded-For', 'x-real-ip', 'CF-Connecting-IP', 'x-pt-peer-ip', 'proxy-authorization']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, true]);
  for (const h of ['authorization', 'x-api-key', 'dd-api-key', 'x-scope-orgid', 'hostname', 'signature']) expect([h, RESERVED_HEADER.test(h)]).toEqual([h, false]);
});
