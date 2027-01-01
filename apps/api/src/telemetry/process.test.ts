// The way from a control plane to the store: nothing called safe is lost, nothing is stored twice, everything is
// bounded, and nobody waits. A stand-in plays the store, so it can be down, slow, forgetful or refuse at will;
// process.int.test.ts asks a real one.
import { afterEach, expect, test } from 'bun:test';
import { cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Books } from './books';
import { offer, processStatus, startTelemetryClient, stopTelemetryClient } from './client';
import { DAY, GiB, KiB, MiB, ORG_SHARE, SPOOL, STOP_MS } from './limits';
import { type Options, type Telemetry, openTelemetry } from './process';
import { HEAD_MAX, Refused, Spool, writeAll } from './spool';

type Rows = Record<string, any>[];
/** `one less`: it has all rows but the last, says so, and takes them all under the same token later. `no number`: it has every row, and does not say how many. */
type Say = 'yes' | 'down' | 'took it and said nothing' | 'one less' | 'no number' | number;
const rmLater: string[] = [], stopLater: (() => unknown)[] = [];
afterEach(async () => { for (const f of stopLater.splice(0).reverse()) await f(); for (const d of rmLater.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A store that keeps rows by table, each token's rows once. A row it cannot read ends an insert, or is passed over when it is told to. */
function fakeStore(o: { used?: string } = {}) {
  const tables = new Map<string, Rows>(), tokens: string[] = [], seen = new Set<string>();
  const it = {
    say: (() => 'yes') as (table: string, rows: Rows) => Say | Promise<Say>, unreadable: (_: Rows[number]) => false as boolean,
    asked: 0, short: [] as Rows, tokens, rows: (t: string) => tables.get(t) ?? [], url: '',
    text: (t: string) => it.rows(t).map((r) => r.line),
  };
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 60,
    async fetch(req) {
      const q = new URL(req.url).searchParams, bytes = Buffer.from(await req.arrayBuffer());
      it.asked++;
      const table = /INSERT INTO (\w+)/.exec(q.get('query') ?? '')?.[1];
      if (!table) return await it.say('', []) === 'down' ? new Response('', { status: 502 }) : new Response(o.used ?? '');
      const all = (req.headers.get('content-encoding') === 'gzip' ? gunzipSync(bytes) : bytes).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const rows = all.filter((x) => !it.unreadable(x)), say = rows.length < all.length && q.get('input_format_allow_errors_num') === '0' ? 27 : await it.say(table, all);
      if (say === 'down') return new Response('gateway', { status: 502 });
      if (typeof say === 'number') return new Response(`Code: ${say}. DB::Exception: x. (NO)`, { status: 400, headers: { 'x-clickhouse-exception-code': String(say) } });
      const token = q.get('insert_deduplication_token');
      if (token) tokens.push(token);
      if (say === 'one less') { it.short = rows.slice(0, -1); return new Response('', { headers: { 'x-clickhouse-summary': JSON.stringify({ written_rows: String(rows.length - 1) }) } }); }
      if (!token || !seen.has(token)) { if (token) seen.add(token); tables.set(table, [...it.rows(table), ...rows]); }
      if (say === 'took it and said nothing') { await Bun.sleep(5); return new Response('', { status: 504 }); }
      return new Response('', { headers: say === 'no number' ? {} : { 'x-clickhouse-summary': JSON.stringify({ written_rows: String(rows.length) }) } });
    },
  });
  it.url = `http://writer:pw@127.0.0.1:${server.port}/t`;
  stopLater.push(() => server.stop(true));
  return it;
}
const newDir = () => { const d = mkdtempSync(join(tmpdir(), 'telemetry-')); rmLater.push(d); return d; };
const quick = { lingerMs: 5, paceMs: 0, backoffMs: 5, saveMs: 20, tellMs: 60_000, free: async () => 100 * GiB };
async function start(o: Partial<Options> & { writeUrl: string; dir: string }): Promise<Telemetry> {
  const t = await openTelemetry({ ...quick, ...o });
  stopLater.push(() => t.stop());
  return t;
}
const until = async (f: () => boolean, what = 'it', ms = 5_000) => { for (const end = Date.now() + ms; !f(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`${what} did not happen`); };
const accepting = (t: Telemetry) => until(() => t.status().accepting, 'accepting');
const line = (n: number, o: Record<string, any> = {}) => ({ org_id: 'org_1', app_id: 'app_1', ts: '2026-12-27T00:00:00Z', sandbox_id: 's', boot: 'b', pos: n, line: `line ${n}`, ...o });
const noise = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(Math.min(65_536, Math.ceil(bytes * 0.75))))).toString('base64');
const count = (n: number, org = 'org_1', app = 'app_1') => ({ org_id: org, app_id: app, minute: '2026-12-27T00:00:00Z', release: 1, sandbox_id: 's', kind: 'http' as const, answered_by: 'app' as const, status: 200, requests: n, bytes_in: 0, bytes_out: 0 });
const span = (org = 'org_1') => ({ org_id: org, app_id: 'app_1', received: '2026-12-27T00:00:00Z', started: '2026-12-27T00:00:00Z', trace_id: 'a', span_id: 'b', name: 'n', kind: 'server' as const, duration_us: 1, sandbox_id: 's', release: 1 });
const files = (dir: string, lane: string) => readdirSync(join(dir, 'spool', lane));
const refusal = (p: Promise<unknown>) => p.then(() => 'taken', (e) => (e instanceof Refused ? e.reason : `${e}`));

test('a store that is down: rows wait on the disk, and each arrives once when it is back', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir }), notes: number[] = [];
  t.onStored('logs', (n) => { notes.push(n); });
  await accepting(t);
  await t.listen(join(dir, 's'));
  store.say = () => 'down';
  for (let i = 0; i < 40; i++) expect(await t.ship('logs', [line(2 * i), line(2 * i + 1)], i)).toBe(2);
  await until(() => t.status().lanes.logs.failing_since !== null, 'a failure');
  expect([store.rows('app_logs').length, notes.length]).toEqual([0, 0]);
  expect(files(dir, 'logs').length).toBeGreaterThan(0);
  store.say = () => 'yes';
  await until(() => !t.status().lanes.logs.files && !t.status().lanes.logs.failing_since, 'an empty spool', 20_000);
  expect(store.text('app_logs')).toEqual(Array.from({ length: 80 }, (_, i) => `line ${i}`));
  expect(notes).toEqual(Array.from({ length: 40 }, (_, i) => i));
  expect([files(dir, 'logs'), t.status().lanes.logs]).toMatchObject([[], { bytes: 0, failing_since: null, error: null }]);
}, 30_000);

test('a batch somebody waits for does not linger, also when the store is long away, until what is kept for that is used', async () => {
  const store = fakeStore(), dir = newDir(), limits = { ...SPOOL, logs: { ...SPOOL.logs, files: 40 } };
  // One second, and five while the store takes nothing: as in production.
  const t = await start({ writeUrl: store.url, dir, limits, lingerMs: undefined });
  await accepting(t);
  await t.listen(join(dir, 's'));
  store.say = () => 'down';
  const took = async (hurry: boolean) => { const at = Date.now(), safe = Promise.all([t.ship('logs', [line(at)]), t.ship('logs', [line(at + 1)])]); await Bun.sleep(5); for (let i = 0; hurry && i < 3; i++) t.hurry('logs'); await safe; return Date.now() - at; };
  expect(await took(true)).toBeLessThan(700);
  await until(() => t.status().lanes.logs.failing_since !== null, 'a failure');
  // Both rows of it in one file, up to half of the files the lane may hold.
  while (files(dir, 'logs').length < 20) expect(await took(true)).toBeLessThan(700);
  // Of the other half such batches have a twentieth of all: two of 40. Then they wait as long as any other.
  expect([await took(true), await took(true)].every((ms) => ms < 700)).toBe(true);
  expect(files(dir, 'logs')).toHaveLength(22);
  expect(await took(true)).toBeGreaterThan(4_000);
  // The store is back, and so is what was kept.
  store.say = () => 'yes';
  await until(() => !files(dir, 'logs').length && !t.status().lanes.logs.failing_since, 'an empty spool', 20_000);
  store.say = () => 'down';
  while (files(dir, 'logs').length < 22) expect(await took(true)).toBeLessThan(700);
}, 40_000);

test('an answer that never came: the same batch goes again under the same token', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir });
  let lost = 3;
  store.say = (table) => (table === 'app_requests' && lost-- > 0 ? 'took it and said nothing' : 'yes');
  await accepting(t); await t.listen(join(dir, 's'));
  await t.ship('requests', [count(7), count(9)]);
  await until(() => t.status().lanes.metrics.files === 0);
  expect([store.tokens.length, new Set(store.tokens).size]).toEqual([4, 1]);
  // Whoever forgets the token still tells the rows apart: identity is stamped once, before the first try.
  expect(store.rows('app_requests').map((r) => [r.requests, r.writer, r.flush, r.row])).toEqual([[7, t.writer, 1, 0], [9, t.writer, 1, 1]]);
});

test('kill -9 while the store takes nothing: what was called safe is all there after a restart, once; and a stop ends in the time the unit gives it', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 'socket');
  const env = { PATH: process.env.PATH!, PT_TELEMETRY_WRITE_URL: store.url, PT_TELEMETRY_DIR: dir, PT_TELEMETRY_SOCKET: socket };
  const run = async () => {
    const p = Bun.spawn([process.execPath, 'scripts/telemetry.ts'], { cwd: join(import.meta.dir, '../..'), env, stdout: 'ignore', stderr: 'ignore' });
    stopLater.push(() => p.kill(9));
    const ask = () => fetch('http://t/v1/status', { unix: socket } as RequestInit).then((r) => r.json() as any, () => null);
    for (let i = 0; !(await ask())?.accepting; i++) { if (i > 400) throw new Error('it did not start'); await Bun.sleep(25); }
    return p;
  };
  const p = await run();
  // The store's row says it has them all; from here it takes nothing.
  store.say = (table) => (table === 'app_logs' ? 'down' : 'yes');
  const sent = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
    return await post(socket, `plane-${i}`, 'logs', [line(i)]) === 1;
  }));
  expect(sent.every(Boolean)).toBe(true);
  p.kill(9); await p.exited;
  expect(store.rows('app_logs')).toHaveLength(0);
  store.say = () => 'yes';
  const again = await run();
  await until(() => store.rows('app_logs').length >= 30, 'their arrival', 10_000);
  expect(store.text('app_logs').sort()).toEqual(Array.from({ length: 30 }, (_, i) => `line ${i}`).sort());
  const patience = 1_000 * Number(/^TimeoutStopSec=(\d+)$/m.exec(readFileSync(join(import.meta.dir, '../../../../infra/systemd/platinum-telemetry.service'), 'utf8'))![1]), t0 = Date.now();
  again.kill('SIGTERM');
  expect([await again.exited, Date.now() - t0 < patience, STOP_MS + 2_000 < patience]).toEqual([0, true, true]);
}, 40_000);

test('without a store the process ends at once, with success, and touches nothing', async () => {
  const dir = newDir();
  const p = Bun.spawn([process.execPath, 'scripts/telemetry.ts'], { cwd: join(import.meta.dir, '../..'), env: { PATH: process.env.PATH!, PT_TELEMETRY_DIR: join(dir, 'x') }, stdout: 'pipe', stderr: 'pipe' });
  expect([await p.exited, await new Response(p.stdout).text(), await new Response(p.stderr).text(), readdirSync(dir)]).toEqual([0, '', '', []]);
});

test('the spool keeps its bounds: logs are refused, an org has its share, counters make room, a full disk stops growth', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (t) => (t ? 'down' : 'yes');
  const limits: typeof SPOOL = { logs: { bytes: 400 * KiB, files: 100, full: 'refuse' }, spans: { bytes: 400 * KiB, files: 3, full: 'refuse' }, metrics: { bytes: 100 * KiB, files: 1000, full: 'drop_oldest' } };
  const t = await start({ writeUrl: store.url, dir, limits, lingerMs: 0 });
  await accepting(t);
  const size = (lane: string) => files(dir, lane).reduce((n, f) => n + statSync(join(dir, 'spool', lane, f)).size, 0);
  const fill = async (org: string) => { for (let i = 0; i < 100; i++) { const r = await refusal(t.ship('logs', [line(i, { org_id: org, line: noise(20 * KiB) })])); if (r !== 'taken') return r; } return 'no end'; };
  expect(await fill('org_1')).toBe('org_full');
  // A quarter for one org, and one batch.
  expect(size('logs')).toBeLessThanOrEqual(130 * KiB);
  expect(await refusal(t.ship('logs', [line(0, { org_id: 'org_2' })]))).toBe('taken');
  for (const org of ['org_2', 'org_3', 'org_4', 'org_5', 'org_6']) await fill(org);
  expect(size('logs')).toBeLessThanOrEqual(400 * KiB);
  expect(t.status().lanes.logs.bytes).toBe(size('logs'));
  // Files are counted too.
  const spans = []; for (let i = 0; i < 5; i++) spans.push(await refusal(t.ship('spans', [span(`org_${i}`)])));
  expect(spans).toEqual(['taken', 'taken', 'taken', 'spool_full', 'spool_full']);
  // Counters: the newest stay, and what made room is counted for its app.
  for (let i = 0; i < 30; i++) expect(await t.ship('requests', [{ ...count(i), sandbox_id: noise(10 * KiB) }])).toBe(1);
  expect(size('metrics')).toBeLessThanOrEqual(100 * KiB);
  const dropped = t.status().dropped_rows;
  expect(dropped).toBeGreaterThan(15);
  expect(t.status().lost_at.requests).not.toBeNull();
  // Nothing of another signal went for it.
  expect(t.status().lost_at.logs).toBeNull();
  store.say = () => 'yes';
  await t.listen(join(dir, 's'));
  await until(() => Object.values(t.status().lanes).every((l) => l.files === 0), 'an empty spool', 20_000);
  expect(store.rows('app_requests').at(-1)!.requests).toBe(29);
  expect(store.rows('app_requests')).toHaveLength(30 - dropped);
  await t.stop();
  expect(readdirSync(dir)).toContain('spool');
  const told = (await readBooks(dir)).untold.concat(store.rows('app_usage').map((r) => [`${r.signal}\t${r.org_id}\t${r.app_id}\t${r.reason}`, r]));
  expect(told.filter(([k]: any) => k.startsWith('requests\torg_1\tapp_1\tspool_full')).reduce((n: number, [, s]: any) => n + s.rows, 0)).toBe(dropped);
}, 40_000);
const readBooks = async (dir: string) => JSON.parse(readFileSync(join(dir, 'state/books.json'), 'utf8'));

test('accept() answers before the disk has the rows, and counts those there is no room for: nobody brings them again', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (table) => (table === 'app_spans' ? 'down' : 'yes');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 400, tellMs: 50, limits: { ...SPOOL, spans: { ...SPOOL.spans, files: 1 } } });
  await accepting(t); await t.listen(join(dir, 's'));
  expect(await t.accept('spans', [span()])).toBe(1);
  expect([files(dir, 'spans').length, t.status().lost_at.spans]).toEqual([0, null]);
  await until(() => t.status().lanes.spans.files === 1, 'a batch on the disk');
  expect(await refusal(t.accept('spans', [span(), span()]))).toBe('spool_full');
  await until(() => store.rows('app_usage').some((r) => r.signal === 'spans' && r.app_id === 'app_1' && r.reason === 'refused' && r.rows === 2), 'the count of what was left out');
  expect([t.status().dropped_rows, t.status().lost_at.spans !== null]).toEqual([2, true]);
});

test('what accept() has no memory for is still the caller\'s, so it is not counted as lost', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, tellMs: 50 });
  await accepting(t); await t.listen(join(dir, 's'));
  const free = t.reserve(t.status().memory.limit_bytes - MiB / 2)!;
  expect(await refusal(t.accept('spans', [span(), span()]))).toBe('memory');
  expect([t.status().dropped_rows, t.status().lost_at.spans]).toEqual([0, null]);
  free();
  expect(await t.accept('spans', [span(), span()])).toBe(2);
  await until(() => store.rows('app_usage').some((r) => r.signal === 'spans' && r.reason === 'stored'), 'the count of what was stored');
  expect(store.rows('app_usage').filter((r) => r.signal === 'spans' && r.reason !== 'stored')).toEqual([]);
});

test('of a batch that is more than is left of the day each trace is kept whole or not at all', async () => {
  // Two boxes: another one stored all but three spans of the app's day.
  const store = fakeStore({ used: `spans\torg_1\tapp_1\t${DAY.spans.app.rows - 3}\t0\t0` }), dir = newDir(), t = await start({ writeUrl: store.url, dir, tellMs: 50 });
  await accepting(t); await t.listen(join(dir, 's'));
  await until(() => t.dayLeft('spans', 'org_1', 'app_1').rows === 3, 'what is left');
  const of = (trace_id: string, ...ids: string[]) => ids.map((span_id) => ({ ...span(), trace_id, span_id }));
  const [root, child] = of('two', '1', '2');
  // The second one's spans lie on both sides of the last that fits.
  expect(await t.accept('spans', [...of('one', '1'), root!, ...of('three', '1', '2'), child!])).toBe(3);
  await until(() => store.rows('app_spans').length > 0 && store.rows('app_usage').some((r) => r.reason === 'app_day'), 'rows');
  expect(store.rows('app_spans').map((r) => `${r.trace_id} ${r.span_id}`).sort()).toEqual(['one 1', 'two 1', 'two 2']);
  expect(store.rows('app_usage').filter((r) => r.reason === 'app_day')).toMatchObject([{ signal: 'spans', rows: 2 }]);
  // A smaller one still fits where a larger did not.
  expect(await t.accept('spans', of('four', '1'))).toBe(0);
});

test('with little disk left no lane grows past 32 MiB, and counters still find a place', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (t) => (t ? 'down' : 'yes');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 0, free: async () => 4 * GiB });
  await accepting(t);
  const rows = (n: number) => Array.from({ length: 80 }, (_, i) => line(i, { org_id: `org_${n}`, line: noise(64 * KiB) }));
  let last = ''; for (let i = 0; i < 12 && last !== 'spool_full'; i++) last = await refusal(t.ship('logs', rows(i)));
  expect([last, t.status().low_disk]).toEqual(['spool_full', true]);
  expect(t.status().lanes.logs.bytes).toBeLessThanOrEqual(32 * MiB);
  expect(await refusal(t.ship('requests', [count(1)]))).toBe('taken');
}, 30_000);

test('a day\'s limit holds for an app and an org, over a restart and over what other boxes stored', async () => {
  const dir = newDir(), gone = 2 * GiB - 5_000;
  // Another box stored most of app_1's logs today; app_9 of the same org used nothing.
  const store = fakeStore({ used: `logs\torg_1\tapp_1\t10\t${gone}\t0\n` });
  let t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(join(dir, 's'));
  const long = (n: number) => Array.from({ length: n }, (_, i) => line(i, { line: 'x'.repeat(900) }));
  const first = await t.ship('logs', long(10));
  expect(first).toBeGreaterThan(2); expect(first).toBeLessThan(6);
  expect(await t.ship('logs', long(10))).toBe(0);
  expect(await t.ship('logs', long(10).map((r) => ({ ...r, app_id: 'app_9' })))).toBe(10);
  expect(t.dayLeft('logs', 'org_1', 'app_1')).toMatchObject({ by: 'app_day' });
  expect(t.dayLeft('logs', 'org_1', 'app_1').bytes).toBeLessThan(1_100);
  // A long one has no room, and a short one after it does: `each` hears of the one that was taken.
  const heard: string[] = [];
  expect(await t.ship('logs', [line(20, { line: 'x'.repeat(2_000) }), line(21, { line: 'short' })], undefined, undefined, (rows) => heard.push(...rows.map((r) => r.line)))).toBe(1);
  expect(heard).toEqual(['short']);
  await t.stop();
  // Started again while the store is down: it still knows.
  store.say = () => 'down';
  t = await start({ writeUrl: store.url, dir });
  await accepting(t);
  expect(await t.ship('logs', long(10))).toBe(0);
  // What was left out is said, per app and reason, once the store is back.
  await t.stop();
  store.say = () => 'yes';
  t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(join(dir, 's'));
  await until(() => t.status().lanes.metrics.files === 0);
  await t.stop();
  const told = [...store.rows('app_usage').map((r) => [r.app_id, r.reason, r.rows]), ...(await readBooks(dir)).untold.map(([k, s]: any) => { const [, , app, why] = k.split('\t'); return [app, why, s.rows]; })];
  const sum = (app: string, why: string) => told.filter((x) => x[0] === app && x[1] === why).reduce((n, x) => n + x[2], 0);
  expect([sum('app_1', 'app_day'), sum('app_9', 'app_day')]).toEqual([10 - first + 21, 0]);
  expect([sum('app_1', 'stored'), sum('app_9', 'stored')]).toEqual([first + 1, 10]);
});

let messages = 0;
/** Rows as a control plane sends them; `id` is the control plane. Another message each time, unless `h` says which. */
const post = (socket: string, id: string, kind: string, rows: object[], h: Record<string, string> = {}) =>
  fetch(`http://t/v1/rows/${kind}`, { unix: socket, method: 'POST', body: rows.map((r) => JSON.stringify(r)).join('\n'), headers: { 'x-client': id, 'x-message': `${++messages}`, ...h } } as RequestInit).then(async (r) => (r.ok ? (await r.json() as any).accepted as number : `${r.status}`));

test('old and new control planes at once, one that starts again, and a new process: one allowance for all of them', async () => {
  // All but 20 rows of the day are used, on other boxes.
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t2999980\t1000\t0\n' }), dir = newDir(), socket = join(dir, 's');
  let t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  const send = async (id: string, times: number) => { let n = 0; for (let i = 0; i < times; i++) n += await post(socket, id, 'requests', [count(1), count(2), count(3)]) as number; return n; };
  // 12 rows each, side by side as in a release.
  const [blue, green] = await Promise.all([send('blue', 4), send('green', 4)]);
  expect(blue! + green!).toBe(20);
  // Green goes, and comes back as a new process that has counted nothing yet.
  expect(await send('green-again', 2)).toBe(0);
  // Another app of the org is not held up by it.
  expect(await post(socket, 'blue', 'requests', [count(1, 'org_1', 'app_2')])).toBe(1);
  await t.stop();
  t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  expect(await send('blue-again', 1)).toBe(0);
  await t.stop();
  const stored = store.rows('app_requests').filter((r) => r.app_id === 'app_1').length;
  expect(stored).toBeLessThanOrEqual(20);
  // Each of the 13 rows too many is told, once.
  t = await start({ writeUrl: store.url, dir }); await accepting(t); await t.listen(socket);
  await until(() => t.status().lanes.metrics.files === 0);
  expect(store.rows('app_requests').filter((r) => r.app_id === 'app_1')).toHaveLength(20);
  expect(store.rows('app_usage').filter((r) => r.app_id === 'app_1' && r.reason === 'app_day').reduce((n, r) => n + r.rows, 0)).toBe(24 - 20 + 6 + 3);
}, 20_000);

test('usage rows have their own daily limit; past it they are added up by the minute, and no visit that was left out goes untold', async () => {
  const store = fakeStore({ used: 'usage\torg_1\tapp_1\t49990\t1000\t0\nusage\torg_2\tapp_9\t250000\t1000\t0\n' }), dir = newDir(), socket = join(dir, 's');
  const t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  const left = (org: string, app: string, i: number) => ({ org_id: org, app_id: app, minute: `2026-12-27T00:0${i % 3}:00Z`, signal: 'requests', reason: i % 2 ? 'series' : 'behind', rows: 100, bytes: 0 });
  // For all of it: the app's rest of the day is 10 rows. Org 2 has none left, and app_2 has its own.
  expect(await post(socket, 'blue', 'usage', Array.from({ length: 30 }, (_, i) => left('org_1', 'app_1', i)))).toBe(10);
  expect(await post(socket, 'green', 'usage', [left('org_1', 'app_1', 31), left('org_2', 'app_1', 1), left('org_1', 'app_2', 1)])).toBe(1);
  await t.stop();
  const u = await start({ writeUrl: store.url, dir }); await accepting(u); await u.listen(socket);
  await until(() => u.status().lanes.metrics.files === 0);
  const rows = store.rows('app_usage').filter((r) => r.reason !== 'stored'), sum = (org: string, app: string) => rows.filter((r) => r.org_id === org && r.app_id === app).reduce((n, r) => n + r.rows, 0);
  expect([sum('org_1', 'app_1'), sum('org_2', 'app_1'), sum('org_1', 'app_2')]).toEqual([3_100, 100, 100]);
  // 10 as they came, and one for each minute and reason of the other 21.
  const mine = rows.filter((r) => r.org_id === 'org_1' && r.app_id === 'app_1');
  expect([mine.length, mine.filter((r) => r.minute === '2026-12-27T00:01:00Z').reduce((n, r) => n + r.rows, 0)]).toEqual([16, 1_100]);
  expect(Object.values(u.status().lost_at)).toEqual([null, null, null, null, null]);
}, 20_000);

test('a loss is remembered over a restart, and told to the store with the first word of how far it is', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's');
  let t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  const t0 = Date.now();
  // A control plane whose own list of what it left out was full.
  expect(await post(socket, 'blue', 'requests', [count(1)], { 'x-lost': 'requests' })).toBe(1);
  expect(Date.parse(t.status().lost_at.requests!)).toBeGreaterThanOrEqual(t0);
  const at = t.status().lost_at.requests;
  await t.stop();
  t = await start({ writeUrl: store.url, dir, tellMs: 20, markMs: 20 });
  await accepting(t); await t.listen(socket);
  expect(t.status().lost_at).toMatchObject({ requests: at, logs: null, usage: null });
  await fetch('http://t/v1/status', { unix: socket, headers: { 'x-client': 'blue' } } as RequestInit);
  await until(() => store.rows('stored_until').length > 0);
  expect(store.rows('stored_until').find((r) => r.signal === 'requests')).toMatchObject({ lost_at: at });
  expect(store.rows('stored_until').find((r) => r.signal === 'logs')).toMatchObject({ lost_at: '1970-01-01T00:00:00Z' });
});

/** A control plane that offers what it is told on stdin, one JSON array a line, and stops on SIGTERM as server.ts does. */
function controlPlane(dir: string, socket: string, stopMs = 1_000) {
  const code = `import { offer, startTelemetryClient, stopTelemetryClient } from ${JSON.stringify(join(import.meta.dir, 'client.ts'))};
startTelemetryClient();
process.on('SIGTERM', async () => { await stopTelemetryClient(${stopMs}); process.exit(0); });
console.log('up');
for await (const line of console) { offer('requests', JSON.parse(line)); console.log('offered'); }
setInterval(() => {}, 1000);`;
  const p = Bun.spawn([process.execPath, '-e', code], { env: { PATH: process.env.PATH!, PT_TELEMETRY_WRITE_URL: 'http://w:p@127.0.0.1:1/t', PT_TELEMETRY_DIR: dir, PT_TELEMETRY_SOCKET: socket }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  stopLater.push(() => p.kill(9));
  const reader = p.stdout.getReader(); let text = '';
  const says = async (w: string) => { while (!text.includes(w)) { const r = await reader.read(); if (r.done) throw new Error('it ended'); text += new TextDecoder().decode(r.value); } text = ''; };
  return { p, says, offer: async (rows: object[]) => { p.stdin.write(`${JSON.stringify(rows)}\n`); p.stdin.flush(); await says('offered'); } };
}
const clientFiles = (dir: string) => readdirSync(join(dir, 'state/clients'));

test('a control plane that stops in order loses nothing; one that is killed, or stops while nobody is there, is a marked loss', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), o = { writeUrl: store.url, dir, tellMs: 20, markMs: 20, goneMs: 700 };
  let t = await start(o);
  await accepting(t); await t.listen(socket);
  const stored = () => store.rows('app_requests').map((r) => r.requests).sort();
  const a = controlPlane(dir, socket);
  await a.says('up'); await a.offer([count(1), count(2)]);
  a.p.kill('SIGTERM');
  expect(await a.p.exited).toBe(0);
  await until(() => stored().length === 2);
  await Bun.sleep(1_000);
  expect([stored(), clientFiles(dir), Object.values(t.status().lost_at)]).toEqual([[1, 2], [], [null, null, null, null, null]]);
  // Killed with a row in hand: nobody can say what it held.
  const b = controlPlane(dir, socket);
  await b.says('up'); await b.offer([count(3)]);
  b.p.kill(9); await b.p.exited;
  const until0 = Date.now();
  await until(() => t.status().lost_at.requests !== null, 'a mark');
  expect([clientFiles(dir), Object.values(t.status().lost_at).every(Boolean)]).toEqual([[], true]);
  expect(Date.parse(t.status().lost_at.requests!)).toBeGreaterThanOrEqual(until0);
  await t.stop();
  // Nobody there: it stops in its time, and the process hears of it when it is back.
  await Bun.sleep(1_100);
  const c = controlPlane(dir, socket, 300);
  await c.says('up'); await c.offer([count(4)]);
  const t1 = Date.now();
  c.p.kill('SIGTERM');
  expect([await c.p.exited, Date.now() - t1 < 1_500]).toEqual([0, true]);
  expect(clientFiles(dir)).toHaveLength(1);
  t = await start(o);
  await until(() => Date.parse(t.status().lost_at.requests!) >= t1, 'the mark');
  // Of that kind alone, and of the moment it stopped, not of when it was read.
  expect(Date.parse(t.status().lost_at.logs!)).toBeLessThan(t1);
  expect(clientFiles(dir)).toEqual([]);
  expect(stored()).toEqual([1, 2]);
}, 20_000);

test('a box that does not know what was used today takes nothing until the store says', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = () => 'down';
  const t = await start({ writeUrl: store.url, dir });
  await until(() => store.asked > 0);
  expect(await refusal(t.ship('logs', [line(1)]))).toBe('starting');
  expect(t.status().accepting).toBe(false);
  store.say = () => 'yes';
  await until(() => t.status().accepting, 'accepting', 8_000);
  expect(await t.ship('logs', [line(1)])).toBe(1);
}, 15_000);

test('a batch the store never takes does not hold up the others for good, and is counted', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  store.say = (_t, rows) => (rows.some((r) => r.line === 'poison') ? 27 : 'yes');
  await accepting(t);
  await t.ship('logs', [line(0, { line: 'poison' })]);
  for (let i = 1; i < 5; i++) await t.ship('logs', [line(i)]);
  await t.listen(join(dir, 's'));
  await until(() => t.status().lanes.logs.files === 0, 'an empty spool', 10_000);
  expect(store.text('app_logs')).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
  expect(t.status()).toMatchObject({ dropped_rows: 1 });
  // One that has no room now is another matter: it waits, in its place.
  let busy = 12;
  store.say = () => (busy-- > 0 ? 241 : 'yes');
  for (let i = 5; i < 8; i++) await t.ship('logs', [line(i)]);
  await until(() => t.status().lanes.logs.files === 0, 'an empty spool', 10_000);
  expect(store.text('app_logs').slice(4)).toEqual(['line 5', 'line 6', 'line 7']);
}, 20_000);

test('a file that is not as it was written, in its head or its rows, is deleted, marked and told; the rest goes on', async () => {
  const store = fakeStore(), dir = newDir();
  let t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  store.say = (x) => (x ? 'down' : 'yes');
  await accepting(t);
  for (let i = 0; i < 6; i++) await t.ship('logs', [line(i, { app_id: `app_${i}` })]);
  await t.stop();
  const path = (f: string) => join(dir, 'spool/logs', f), [a, b, c, d, , f] = files(dir, 'logs').sort() as string[];
  const flip = (file: string, at: number) => { const bytes = readFileSync(path(file)); bytes[at < 0 ? bytes.length + at : at]! ^= 1; writeFileSync(path(file), bytes); };
  writeFileSync(path(a!), 'xx');
  // Its head as it was, its rows cut short; one bit of the rows another; one bit of the head another.
  writeFileSync(path(b!), readFileSync(path(b!)).subarray(0, -10));
  flip(c!, -20); flip(d!, 40);
  writeFileSync(path(`${f!}.tmp`), 'half a file');
  store.say = () => 'yes';
  t = await start({ writeUrl: store.url, dir, tellMs: 50 });
  await t.listen(join(dir, 's'));
  await until(() => store.rows('app_logs').length === 2 && !files(dir, 'logs').length);
  expect([store.text('app_logs'), t.status().lanes.logs.files]).toEqual([['line 4', 'line 5'], 0]);
  expect(t.status().lost_at.logs).not.toBeNull();
  // Whose rows they were is known while the head is whole.
  await until(() => store.rows('app_usage').some((r) => r.reason === 'damaged'), 'word of it');
  expect(store.rows('app_usage').filter((r) => r.reason === 'damaged').map((r) => [r.app_id, r.rows])).toEqual([['app_2', 1]]);
});

test('a write that takes only a part is gone on with', async () => {
  const got: number[] = [], parts = [new Uint8Array([1, 2, 3, 4, 5, 6, 7]), new Uint8Array(), new Uint8Array([8, 9])];
  await writeAll({ write: async (b, at) => { const part = b.subarray(at, at + 3); got.push(...part); return { bytesWritten: part.length }; } }, parts);
  expect(got).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await expect(writeAll({ write: async () => ({ bytesWritten: 0 }) }, parts)).rejects.toThrow('took nothing');
});

test('a note is given on only when the store confirmed every row: an answer with a smaller number, or none, is asked again', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir }), notes: number[] = [], says: Say[] = ['one less', 'no number', 'one less'];
  t.onStored('logs', (n) => { notes.push(n); });
  store.say = (table) => (table === 'app_logs' && says.length ? says.shift()! : 'yes');
  await accepting(t); await t.listen(join(dir, 's'));
  await t.ship('logs', [line(0), line(1)], 1);
  // Short, without a number, short again. The store has less than it was sent, and the file is still there each time.
  for (const left of [2, 1, 0]) { await until(() => says.length === left); expect([notes, files(dir, 'logs').length]).toEqual([[], 1]); }
  expect([store.short.map((r) => r.line), t.status().lanes.logs.failing_since !== null]).toEqual([['line 0'], true]);
  await until(() => notes.length > 0);
  expect([notes, store.text('app_logs'), new Set(store.tokens).size, t.status().bad_rows]).toEqual([[1], ['line 0', 'line 1'], 1, 0]);
  await until(() => !files(dir, 'logs').length);
  await t.stop();
  // Told once, however often it was sent.
  await drain({ writeUrl: store.url, dir });
  expect(sums(store.rows('app_usage'))).toEqual({ 'logs org_1 app_1 stored': 2 });
});

/** A socket in front of `to`. It passes everything on, but where the answer to rows should come back it cuts the line, `cuts` times. */
function cutter(dir: string, to: string, cuts: number) {
  const at = join(dir, 'cut'), it = { at, left: cuts };
  const server = createServer((c) => {
    const up = connect(to); let rows = false;
    c.on('data', (d) => { rows = d.includes('POST /v1/rows/') || (rows && !d.includes('GET /v1/')); up.write(d); });
    up.on('data', (d) => { if (rows && it.left > 0) { it.left--; c.destroy(); up.destroy(); } else c.write(d); });
    for (const [a, b] of [[c, up], [up, c]] as const) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
  }).listen(at);
  stopLater.push(() => server.close());
  return it;
}
/** Starts and stops the process until nothing of its directory is left to store or to tell. */
async function drain(o: { writeUrl: string; dir: string }): Promise<void> {
  const all = () => ['logs', 'spans', 'metrics'].flatMap((l) => files(o.dir, l));
  for (let left = true; left;) {
    const t = await start(o); await accepting(t); await t.listen(join(o.dir, 's'));
    await until(() => !all().length, 'an empty spool');
    await t.stop();
    const b = await readBooks(o.dir);
    left = all().length + b.untold.length + b.telling.length > 0;
  }
}
const sums = (rows: Rows) => { const m: Record<string, number> = {}; for (const r of rows) m[`${r.signal} ${r.org_id} ${r.app_id} ${r.reason}`] = (m[`${r.signal} ${r.org_id} ${r.app_id} ${r.reason}`] ?? 0) + r.rows; return m; };

test('an answer that is lost on its way: the control plane sends the message again, and it is stored, charged and told once', async () => {
  // Five rows are left of app_1's day.
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t2999995\t1000\t0\n' }), dir = newDir(), socket = join(dir, 's');
  const t = await start({ writeUrl: store.url, dir }); await accepting(t); await t.listen(socket);
  const cut = cutter(dir, socket, 4), env = { PT_TELEMETRY_WRITE_URL: store.url, PT_TELEMETRY_DIR: dir, PT_TELEMETRY_SOCKET: cut.at };
  Object.assign(process.env, env);
  stopLater.push(() => { for (const k of Object.keys(env)) delete process.env[k]; });
  startTelemetryClient();
  expect(offer('requests', [...Array.from({ length: 8 }, (_, i) => count(i)), ...Array.from({ length: 3 }, (_, i) => count(i, 'org_1', 'app_2'))])).toBe(11);
  expect(offer('logs', [line(1), line(2, { org_id: 'org_2' })])).toBe(2);
  // A control plane that ends tries again at once, until it has an answer.
  await stopTelemetryClient(5_000);
  expect([cut.left, processStatus()!.waiting_bytes]).toEqual([0, 0]);
  expect([t.dayLeft('requests', 'org_1', 'app_1').rows, t.dayLeft('requests', 'org_1', 'app_2').rows, t.dayLeft('logs', 'org_2', 'app_1').rows]).toEqual([0, 3_000_000 - 3, 20_000_000 - 1]);
  await t.stop();
  await drain({ writeUrl: store.url, dir });
  expect([store.rows('app_requests').length, store.text('app_logs')]).toEqual([8, ['line 1', 'line 2']]);
  expect(sums(store.rows('app_usage'))).toEqual({ 'requests org_1 app_1 stored': 5, 'requests org_1 app_1 app_day': 3, 'requests org_1 app_2 stored': 3, 'logs org_1 app_1 stored': 1, 'logs org_2 app_1 stored': 1 });
}, 20_000);

test('what became of a message is known while it is being written, after a crash, and until its control plane is gone', async () => {
  const store = fakeStore(), dir = newDir(), rows = [count(1), count(2)], o = { writeUrl: store.url, saveMs: 60_000, lingerMs: 100, markMs: 20, goneMs: 1_000 };
  store.say = (x) => (x ? 'down' : 'yes');
  let t = await start({ ...o, dir }); await accepting(t); await t.listen(join(dir, 's'));
  const left = () => 3_000_000 - t.dayLeft('requests', 'org_1', 'app_1').rows, send = (d: string, n: number, id = 'blue') => post(join(d, 's'), id, 'requests', rows, { 'x-message': `${n}` });
  // It asks again before the first is on the disk, and after.
  expect(await Promise.all([send(dir, 1), Bun.sleep(30).then(() => send(dir, 1))])).toEqual([2, 2]);
  expect([await send(dir, 1), left()]).toEqual([2, 2]);
  // A crash before anybody heard of it, and before the books were saved.
  const again = crashed(dir);
  t = await start({ ...o, dir: again }); await accepting(t); await t.listen(join(again, 's'));
  expect([await send(again, 1), left()]).toEqual([2, 2]);
  // Another message, and the first of another control plane, are not it.
  expect([await send(again, 2), await send(again, 1, 'green'), left()]).toEqual([2, 2, 6]);
  store.say = () => 'yes';
  await until(() => store.rows('app_requests').length >= 6);
  expect(store.rows('app_requests')).toHaveLength(6);
  // One for each control plane and kind, and none for one that is gone.
  for (let n = 3; n < 6; n++) await send(again, n);
  await send(again, 1, 'green');
  const kept = () => t.status().memory.answers;
  expect(kept()).toBe(2);
  await fetch('http://t/v1/status', { unix: join(again, 's'), headers: { 'x-client': 'blue', 'x-leaving': '1' } } as RequestInit);
  await until(() => kept() === 1);
  await until(() => kept() === 0);
}, 15_000);

test('a crash after a batch was stored and before the books were saved: what its control plane was told is not lost with it', async () => {
  const store = fakeStore(), dir = newDir(), rows = [count(1), count(2)];
  let t = await start({ writeUrl: store.url, dir }); await accepting(t); await t.stop();
  t = await start({ writeUrl: store.url, dir, lingerMs: 0, saveMs: 60_000 }); await t.listen(join(dir, 's'));
  const send = (d: string) => post(join(d, 's'), 'blue', 'samples', rows, { 'x-message': '1' });
  expect(await send(dir)).toBe(2);
  await until(() => store.rows('app_vm_samples').length === 2);
  await Bun.sleep(100);
  // Two crashes: what the second start finds is in the books of the first already, which the store does not answer.
  let again = dir;
  for (let i = 0; i < 2; i++) {
    again = crashed(again);
    store.say = (table) => (table && !i ? 'down' : 'yes');
    t = await start({ writeUrl: store.url, dir: again, saveMs: i ? 20 : 60_000 }); await accepting(t); await t.listen(join(again, 's'));
    expect([await send(again), DAY.samples.app.rows - t.dayLeft('samples', 'org_1', 'app_1').rows]).toEqual([2, 2]);
  }
  await until(() => !t.status().lanes.metrics.files);
  await t.stop();
  await drain({ writeUrl: store.url, dir: again });
  expect([store.rows('app_vm_samples').length, sums(store.rows('app_usage'))]).toEqual([2, { 'samples org_1 app_1 stored': 2 }]);
}, 20_000);

test('a batch that is stored after the last save of a stop is left for the next process, which tells it', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  store.say = async (table) => { if (table === 'app_logs') await Bun.sleep(400); return 'yes' as const; };
  await accepting(t); await t.listen(join(dir, 's'));
  await t.ship('logs', [line(1)]);
  await t.stop(600);
  await until(() => store.rows('app_logs').length === 1);
  await Bun.sleep(50);
  store.say = () => 'yes';
  await drain({ writeUrl: store.url, dir });
  expect([store.text('app_logs'), sums(store.rows('app_usage'))]).toEqual([['line 1'], { 'logs org_1 app_1 stored': 1 }]);
}, 20_000);

test('the books count a batch once, also when they were saved while it was written and the process crashed after', async () => {
  const path = join(newDir(), 'books.json'), books = () => new Books(path, 'box'), counts = [{ org: 'org_1', app: 'app_1', rows: 2, bytes: 200 }];
  const left = (b: Books) => { const { rows, bytes } = b.left('spans', 'org_1', 'app_1'); return [1_000_000 - rows, 256 * MiB - bytes]; };
  const b = books(); b.known = true;
  const use = () => { for (let i = 0; i < 2; i++) b.take('spans', 'org_1', 'app_1', 100); };
  use(); b.written('00000000000001-a', 'spans', counts, []);
  use();
  // Of an app that has nothing on the disk, and never gets it there.
  b.take('spans', 'org_2', 'app_2', 100);
  await b.save();
  b.written('00000000000002-a', 'spans', counts, []);
  expect(left(b)).toEqual([4, 400]);
  const again = books();
  again.found({ id: '00000000000002-a', at: Date.now() } as any, { kind: 'spans', counts, answers: [] } as any);
  expect([left(again), again.left('spans', 'org_2', 'app_2').rows]).toEqual([[4, 400], 1_000_000]);
  // One that was not kept leaves nothing behind.
  again.take('spans', 'org_1', 'app_1', 100); again.giveBack('spans', [{ ...counts[0]!, rows: 1, bytes: 100 }]);
  expect(left(again)).toEqual([4, 400]);
});

test('a call of which a row was left out has no note, whatever the reason; the caller hears of it at once', async () => {
  const store = fakeStore({ used: 'logs\torg_1\tapp_1\t19999997\t1000\t0\n' }), dir = newDir(), t = await start({ writeUrl: store.url, dir }), notes: string[] = [];
  t.onStored('logs', (n) => { notes.push(n); });
  await accepting(t); await t.listen(join(dir, 's'));
  expect(await t.ship('logs', [line(1), line(2, { app_id: 'app\t' })], 'an id')).toBe(1);
  expect(await t.ship('logs', [line(3), line(4), line(5)], 'the day')).toBe(2);
  expect(await t.ship('logs', [line(6)], 'nothing of it')).toBe(0);
  expect(await t.ship('logs', [], 'no rows')).toBe(0);
  expect(await t.ship('logs', [line(7, { app_id: 'app_2' })], 'all of it')).toBe(1);
  await until(() => notes.length > 0 && !files(dir, 'logs').length);
  expect([notes, store.text('app_logs')]).toEqual([['all of it'], ['line 1', 'line 3', 'line 4', 'line 7']]);
});

test('a batch of very many apps or long notes is never one its reader calls damaged: it is parted, or refused before anyone is told yes', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (x) => (x ? 'down' : 'yes');
  let t = await start({ writeUrl: store.url, dir, lingerMs: 200 }); await accepting(t);
  const apps = (from: number, n: number) => Array.from({ length: n }, (_, i) => count(1, 'org_1', `app_${from + i}_`.padEnd(128, 'x')));
  await expect(t.ship('requests', apps(0, 30_000))).rejects.toThrow('at most');
  // As many as one message of a control plane may bring, six at once.
  expect(await Promise.all(Array.from({ length: 6 }, (_, i) => t.ship('requests', apps(i * 5_000, 5_000))))).toEqual(Array(6).fill(5_000));
  // And the longest notes, more than one head has room for.
  expect(await Promise.all(Array.from({ length: 600 }, (_, i) => t.ship('logs', [line(i)], `${i} ${'n'.repeat(16_000)}`)))).toEqual(Array(600).fill(1));
  await t.stop();
  const notes = new Set<string>();
  store.say = () => 'yes';
  t = await start({ writeUrl: store.url, dir }); t.onStored('logs', (n) => { notes.add(n); }); await accepting(t); await t.listen(join(dir, 's'));
  await until(() => !files(dir, 'metrics').length && !files(dir, 'logs').length, 'an empty spool', 20_000);
  expect([store.rows('app_requests').length, store.rows('app_logs').length, notes.size, t.status().lost_at.requests, t.status().lost_at.logs]).toEqual([30_000, 600, 600, null, null]);
  // The writer has the reader's own limit.
  const spool = new Spool({ dir: newDir(), dropped: () => {}, free: async () => 100 * GiB });
  await expect(spool.add('00000000000001-a', { kind: 'logs', token: 'x'.repeat(HEAD_MAX), since: 1, rows: 0, counts: [], notes: [], answers: [] }, new Uint8Array())).rejects.toThrow('at most');
  expect(spool.waiting('logs')).toEqual([]);
}, 40_000);

test('a file that cannot be deleted stays in the count and is tried again; its rows are stored and told once, and the others go on', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), t = await start({ writeUrl: store.url, dir, lingerMs: 0, tellMs: 50 }), notes: number[] = [];
  t.onStored('logs', (n) => { notes.push(n); });
  let stuck = '';
  // A directory in its place cannot be deleted as a file, not even by root.
  store.say = (table) => { if (table === 'app_logs' && !stuck) { stuck = join(dir, 'spool/logs', files(dir, 'logs').sort()[0]!); rmSync(stuck); mkdirSync(stuck); } return 'yes'; };
  await accepting(t); await t.listen(socket);
  await t.ship('logs', [line(1)], 1);
  await until(() => notes.length > 0);
  const size = t.status().lanes.logs.bytes;
  await t.ship('logs', [line(2)], 2);
  await until(() => notes.includes(2) && t.status().lanes.logs.files === 1);
  await Bun.sleep(100);
  expect([t.status().lanes.logs.files, t.status().lanes.logs.bytes === size && size > 0, notes, store.text('app_logs'), t.status().dropped_rows]).toEqual([1, true, [1, 2], ['line 1', 'line 2'], 0]);
  rmdirSync(stuck);
  await until(() => t.status().lanes.logs.files === 0, 'its end', 12_000);
  expect([t.status().lanes.logs.bytes, notes, t.status().lost_at.logs]).toEqual([0, [1, 2], null]);
  await t.stop();
  await drain({ writeUrl: store.url, dir });
  expect(sums(store.rows('app_usage'))).toEqual({ 'logs org_1 app_1 stored': 2 });
}, 20_000);

test('a file that is done with, or whose turn it is, is not the one to make room', async () => {
  const store = fakeStore(), dir = newDir(), limits: typeof SPOOL = { ...SPOOL, metrics: { bytes: 10 * MiB, files: 2, full: 'drop_oldest' } };
  const t = await start({ writeUrl: store.url, dir, lingerMs: 0, paceMs: 300, tellMs: 60_000, limits });
  let stuck = '';
  store.say = (table) => { if (table === 'app_requests' && !stuck) { stuck = join(dir, 'spool/metrics', files(dir, 'metrics').sort()[0]!); rmSync(stuck); mkdirSync(stuck); } return 'yes'; };
  await accepting(t); await t.listen(join(dir, 's'));
  // Stored, and its file does not go.
  await t.ship('requests', [count(1)]);
  await until(() => store.rows('app_requests').length === 1);
  // The next waits for its place in the pace; the third needs room.
  await t.ship('requests', [count(2)]);
  await Bun.sleep(50);
  expect(await refusal(t.ship('requests', [count(3)]))).toBe('spool_full');
  await until(() => store.rows('app_requests').length === 2);
  rmdirSync(stuck);
  await until(() => !t.status().lanes.metrics.files, 'its end', 8_000);
  expect([t.status().dropped_rows, t.status().lost_at.requests, t.status().lanes.metrics.bytes]).toEqual([0, null, 0]);
  await t.stop();
  await drain({ writeUrl: store.url, dir });
  expect(sums(store.rows('app_usage'))).toEqual({ 'requests org_1 app_1 stored': 2 });
}, 20_000);

test('room is made only by a file that is gone', async () => {
  const dir = newDir(), dropped: string[] = [], limits: typeof SPOOL = { ...SPOOL, metrics: { bytes: 10 * MiB, files: 2, full: 'drop_oldest' } };
  const spool = new Spool({ dir, limits, dropped: (_, lane, why) => { dropped.push(`${lane} ${why}`); }, free: async () => 100 * GiB });
  const add = (n: number) => spool.add(`0000000000000${n}-a`, { kind: 'requests', token: `${n}`, since: 1, rows: 1, counts: [], notes: [], answers: [] }, new Uint8Array(100));
  await add(1); await add(2);
  const oldest = spool.path(spool.waiting('metrics')[0]!), used = spool.used('metrics');
  rmSync(oldest); mkdirSync(oldest);
  expect(await refusal(add(3))).toBe('disk');
  expect([spool.used('metrics'), dropped]).toEqual([used, []]);
  rmdirSync(oldest);
  await add(4);
  expect([spool.used('metrics').files, dropped, readdirSync(join(dir, 'metrics')).sort()]).toEqual([2, ['metrics spool_full'], ['00000000000002-a.seg', '00000000000004-a.seg']]);
  // Nor by one that the books on the disk do not know yet.
  const t = await start({ writeUrl: fakeStore().url, dir: newDir(), saveMs: 1_000, limits: { ...limits, metrics: { ...limits.metrics, files: 1 } } });
  await accepting(t);
  await t.ship('requests', [count(1)]);
  expect(await refusal(t.ship('requests', [count(2)]))).toBe('spool_full');
  await Bun.sleep(1_100);
  expect([await t.ship('requests', [count(2)]), t.status().dropped_rows]).toEqual([1, 1]);
});

test('an org\'s share of the disk counts what its notes and names take there, and not what another\'s do', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (x) => (x ? 'down' : 'yes');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 30, limits: { ...SPOOL, logs: { bytes: 800 * KiB, files: 100, full: 'refuse' } } });
  await accepting(t);
  // One org sends next to nothing with long notes, the other long lines that shrink to next to nothing.
  const said: string[][] = [];
  for (let i = 0; i < 20; i++) said.push(await Promise.all([refusal(t.ship('logs', [line(i)], 'n'.repeat(16_000))), refusal(t.ship('logs', [line(i, { org_id: 'org_2', line: 'x'.repeat(200 * KiB) })]))]));
  // A quarter is 200 KiB: 12 or 13 notes.
  const first = said.findIndex(([a]) => a === 'org_full');
  expect([first >= 11, first <= 14, new Set(said.map(([, b]) => b))]).toEqual([true, true, new Set(['taken'])]);
}, 15_000);

test('a row the store cannot read is found among the others: they are stored once, its app is told, and its note is not given on', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 100, tellMs: 50 }), notes: number[] = [];
  t.onStored('logs', (n) => { notes.push(n); });
  store.unreadable = (r) => /^bad/.test(r.line);
  await accepting(t); await t.listen(join(dir, 's'));
  const many = (from: number, n: number, org: string) => Array.from({ length: n }, (_, i) => line(from + i, { org_id: org }));
  await Promise.all([t.ship('logs', many(0, 400, 'org_1'), 1), t.ship('logs', [...many(400, 100, 'org_2'), line(0, { org_id: 'org_2', app_id: 'app_x', line: 'bad' }), ...many(500, 100, 'org_2')], 2), t.ship('logs', many(600, 300, 'org_3'), 3)]);
  await until(() => t.status().lanes.logs.files === 0);
  expect(store.text('app_logs').sort()).toEqual(many(0, 900, '').map((r) => r.line).sort());
  expect([notes, t.status().bad_rows, t.status().lost_at.logs]).toEqual([[1, 3], 1, null]);
  await until(() => store.rows('app_usage').some((r) => r.reason === 'unreadable'), 'word of it');
  expect(store.rows('app_usage').filter((r) => r.reason === 'unreadable').map((r) => [r.org_id, r.app_id, r.rows])).toEqual([['org_2', 'app_x', 1]]);
  // And the disk each org has a share of is as empty as it is.
  expect(t.status().lanes.logs.bytes).toBe(0);
  // More of them than are worth finding: the others are stored all the same, in a bounded number of inserts.
  const before = store.asked;
  await Promise.all([t.ship('logs', Array.from({ length: 5_000 }, (_, i) => line(i, { line: `bad ${i}` })), 4), t.ship('logs', many(1_000, 500, 'org_3'), 5)]);
  await until(() => t.status().lanes.logs.files === 0);
  expect(store.text('app_logs')).toHaveLength(1_400);
  expect([notes.includes(4), t.status().bad_rows, t.status().lost_at.logs !== null, store.asked - before < 200]).toEqual([false, 5_001, true, true]);
}, 15_000);

test('of one message, the rows of an org that has its share of the disk are left out and told; the others\' are taken once, and it does not come again', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 0, tellMs: 50, limits: { ...SPOOL, logs: { bytes: 400 * KiB, files: 100, full: 'refuse' } } });
  store.say = (table) => (table === 'app_logs' ? 'down' : 'yes');
  await accepting(t); await t.listen(socket);
  while (await refusal(t.ship('logs', [line(0, { line: noise(20 * KiB) })])) === 'taken');
  const used = t.dayLeft('logs', 'org_2', 'app_1').rows;
  expect(await post(socket, 'blue', 'logs', [line(1), line(2, { org_id: 'org_2' }), line(3)])).toBe(1);
  // Alone it is not sent back either: the rows of others wait behind it in the control plane.
  expect(await post(socket, 'blue', 'logs', [line(4)])).toBe(0);
  expect(used - t.dayLeft('logs', 'org_2', 'app_1').rows).toBe(1);
  await until(() => store.rows('app_usage').filter((r) => r.reason === 'spool_full').reduce((n, r) => n + r.rows, 0) === 3, 'word of what was left out');
  store.say = () => 'yes';
  await until(() => store.rows('app_logs').some((r) => r.org_id === 'org_2'));
  expect(store.rows('app_logs').filter((r) => r.org_id === 'org_2').map((r) => r.line)).toEqual(['line 2']);
});

test('calls at once: an org gets its share of the disk and one batch, and the free part of the disk stays free', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (x) => (x ? 'down' : 'yes');
  const size = (d: string) => files(d, 'logs').reduce((n, f) => n + (statSync(join(d, 'spool/logs', f), { throwIfNoEntry: false })?.size ?? 0), 0);
  const some = (org: string) => Array.from({ length: 48 }, (_, i) => line(i, { org_id: org, line: noise(64 * KiB) }));
  let t = await start({ writeUrl: store.url, dir, limits: { ...SPOOL, logs: { bytes: 40 * MiB, files: 100, full: 'refuse' } } });
  await accepting(t);
  const said = await Promise.all(Array.from({ length: 14 }, () => refusal(t.ship('logs', some('org_1')))));
  expect(new Set(said)).toEqual(new Set(['taken', 'org_full']));
  // A batch is at most 8 MiB of rows, and random text shrinks to three quarters.
  expect(size(dir)).toBeLessThanOrEqual(40 * MiB * ORG_SHARE + 6.5 * MiB);
  await t.stop();
  // 40 MiB more than must stay free, and nothing else writes.
  const other = newDir();
  t = await start({ writeUrl: store.url, dir: other, lingerMs: 0, free: async () => 5 * GiB + 40 * MiB - size(other) });
  await accepting(t);
  let last = ''; for (let i = 0; i < 30 && last !== 'spool_full'; i++) last = await refusal(t.ship('logs', some(`org_${i}`)));
  expect([last, size(other) <= 40 * MiB, size(other) > 32 * MiB]).toEqual(['spool_full', true, true]);
}, 30_000);

test('memory is taken before rows are written out, and for notes and long characters too', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 200 });
  await accepting(t);
  const chars = '漢'.repeat(10_000), rows = [line(1, { line: chars })], bytes = Buffer.byteLength(JSON.stringify(rows[0]));
  const ships = Array.from({ length: 20 }, (_, i) => t.ship('logs', rows, 'x'.repeat(15_000)));
  await Bun.sleep(50);
  expect(t.status().memory.reserved_bytes).toBeGreaterThanOrEqual(20 * (bytes + 15_000));
  await Promise.all(ships);
  expect(t.status().memory.reserved_bytes).toBe(0);
  const free = t.reserve(62 * MiB)!;
  let written = 0;
  const text = { toJSON: () => { written++; return 'x'.repeat(100 * KiB); } } as any;
  expect(await refusal(t.ship('logs', Array.from({ length: 100 }, (_, i) => line(i, { line: text }))))).toBe('memory');
  expect(written).toBeLessThan(15);
  free();
  expect(t.status().memory.reserved_bytes).toBe(0);
});

test('what was left out holds back the mark of its minute until the store has it: in the books, in a batch, on the disk, and over a restart', async () => {
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t3000000\t1000\t0\n' }), dir = newDir(), socket = join(dir, 's'), o = { writeUrl: store.url, dir, lingerMs: 300, tellMs: 300, markMs: 5 };
  const minute = `${new Date(Date.now() - 120_000).toISOString().slice(0, 16)}:00Z`, told = { org_id: 'org_1', app_id: 'app_2', minute, signal: 'requests', reason: 'behind', rows: 3, bytes: 0 };
  const marks = () => store.rows('stored_until').filter((r) => r.signal === 'usage').map((r) => Date.parse(r.until));
  // One by the process, over the day's limit; one by a control plane, of a minute that is long over.
  for (const [kind, row, taken, places] of [['requests', { ...count(7), minute }, 0, ['books', 'batch', 'disk']], ['usage', told, 1, ['batch', 'disk']]] as const) {
    store.say = (table) => (table === 'app_usage' ? 'down' : 'yes');
    let t = await start(o); await accepting(t); await t.listen(socket);
    const beats = setInterval(() => void fetch('http://t/v1/status', { unix: socket, headers: { 'x-client': 'blue' } } as RequestInit).catch(() => {}), 10);
    const had = store.rows('app_usage').length;
    await until(() => (marks().at(-1) ?? 0) > Date.parse(minute));
    const answer = post(socket, 'blue', kind, [row]);
    const seen: Record<string, number[]> = { books: [], batch: [], disk: [] };
    // Where it is now, and what the marks say meanwhile. The first may have been on its way.
    await until(() => t.status().memory.reserved_bytes > 0 || files(dir, 'metrics').length > 0 || kind === 'requests');
    let n = marks().length + 2, disk = 0;
    await until(() => {
      const at = files(dir, 'metrics').length ? 'disk' : t.status().memory.reserved_bytes > 0 ? 'batch' : 'books';
      seen[at]!.push(...marks().slice(n)); n = Math.max(n, marks().length);
      return at === 'disk' && ++disk > 20;
    }, 'every place');
    expect(await answer).toBe(taken);
    for (const at of places) expect([kind, at, seen[at]!.length > 3, seen[at]!.filter((x) => x > Date.parse(minute))]).toEqual([kind, at, true, []]);
    await t.stop();
    t = await start(o); await accepting(t); await t.listen(socket);
    const from = marks().length;
    await until(() => marks().length > from + 5);
    expect(marks().slice(from).filter((x) => x > Date.parse(minute))).toEqual([]);
    store.say = () => 'yes';
    await until(() => marks().at(-1)! > Date.parse(minute), 'its end');
    // The minute it happened in, not the one it was told in.
    expect(store.rows('app_usage').slice(had).filter((r) => r.reason !== 'stored').map((r) => [r.minute, r.signal, r.reason, r.rows])).toEqual([[minute, 'requests', kind === 'usage' ? 'behind' : 'app_day', kind === 'usage' ? 3 : 1]]);
    clearInterval(beats);
    await t.stop();
  }
}, 20_000);

test('the lines of our own health check hold back no mark: not in the books, not in a batch or on the disk, and not after a restart', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), o = { writeUrl: store.url, dir, lingerMs: 100, tellMs: 60, markMs: 5 };
  store.say = (table) => (table === 'app_usage' ? 'down' : 'yes');
  const at = Date.now() - 120_000, marks = () => store.rows('stored_until').filter((r) => r.signal === 'usage').map((r) => Date.parse(r.until));
  const beats = setInterval(() => void fetch('http://t/v1/status', { unix: socket, headers: { 'x-client': 'blue' } } as RequestInit).catch(() => {}), 10);
  stopLater.push(() => clearInterval(beats));
  let t = await start(o); await accepting(t); await t.listen(socket);
  t.leftOut('logs', 'org_1', 'app_1', 'health_check', 3, 90, at);
  await until(() => files(dir, 'metrics').some((f) => f.endsWith('.seg')) && marks().length > 5, 'the batch that tells it');
  await t.stop();
  t = await start(o); await accepting(t); await t.listen(socket);
  const from = marks().length;
  await until(() => marks().length > from + 5);
  expect(marks().filter((x) => x < at + 60_000)).toEqual([]);
  store.say = () => 'yes';
  await until(() => store.rows('app_usage').length > 0, 'the count');
  expect(sums(store.rows('app_usage'))).toEqual({ 'logs org_1 app_1 health_check': 3 });
});

test('a row holds back the mark while its batch is still open', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 400, markMs: 5 });
  await accepting(t); await t.listen(join(dir, 's'));
  // A control plane that holds nothing says so all the time.
  const beats = setInterval(() => void fetch('http://t/v1/status', { unix: join(dir, 's'), headers: { 'x-client': 'blue' } } as RequestInit).catch(() => {}), 10);
  stopLater.push(() => clearInterval(beats));
  const marks = () => store.rows('stored_until').filter((r) => r.signal === 'samples').map((r) => Date.parse(r.until));
  await until(() => marks().length > 0);
  await Bun.sleep(50);
  const t0 = Date.now(), safe = t.ship('samples', [{ org_id: 'org_1', app_id: 'app_1', minute: '2026-12-27T00:00:00Z', sandbox_id: 's', release: 1 }]), from = marks().length;
  await safe;
  expect([marks().length - from > 10, Math.max(...marks()) <= t0 + 5]).toEqual([true, true]);
  await until(() => marks().at(-1)! > t0 + 400);
});

/** What a crash at this moment would leave. */
const crashed = (dir: string) => { const to = newDir(); for (const d of ['spool', 'state']) cpSync(join(dir, d), join(to, d), { recursive: true }); return to; };

test('a crash between a batch and the next save of the books: what was left out counts once, what was taken stays taken, and the time is marked', async () => {
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t3000000\t1000\t0\n' }), dir = newDir();
  store.say = (table) => (table ? 'down' : 'yes');
  let t = await start({ writeUrl: store.url, dir, saveMs: 60_000, tellMs: 200 });
  await accepting(t);
  await Promise.all([t.ship('requests', [count(1), count(2)]), t.ship('spans', [span(), span()])]);
  await until(() => files(dir, 'metrics').some((f) => f.endsWith('.seg')), 'the batch that tells it');
  const again = crashed(dir);
  store.say = () => 'yes';
  t = await start({ writeUrl: store.url, dir: again, tellMs: 50 });
  await accepting(t); await t.listen(join(again, 's'));
  const day = () => store.rows('app_usage').filter((r) => r.reason === 'app_day');
  await until(() => day().length > 1, 'the batch, and the books telling it again');
  await Bun.sleep(200);
  const told = day();
  // Sent by both, and one row to a table that keeps one for each identity.
  expect([told.length, new Set(told.map((r) => [r.org_id, r.app_id, r.minute, r.writer, r.flush, r.row].join())).size, told[0]!.rows]).toEqual([2, 1, 2]);
  expect([t.dayLeft('spans', 'org_1', 'app_1').rows, t.status().lost_at.usage !== null, t.status().lost_at.requests]).toEqual([1_000_000 - 2, true, null]);
  await t.stop();
  // One that stopped in order left nothing out.
  const calm = newDir();
  t = await start({ writeUrl: store.url, dir: calm });
  await accepting(t); await t.stop();
  t = await start({ writeUrl: store.url, dir: calm });
  expect(t.status().lost_at.usage).toBeNull();
});

test('a clock that goes back gives nobody a second day, not over a restart either', async () => {
  let now = Date.parse('2026-12-27T00:05:00Z');
  const path = join(newDir(), 'books.json'), books = () => new Books(path, 'box', () => now);
  let b = books(); b.known = true;
  const left = () => b.left('spans', 'org_1', 'app_1').rows;
  const use = (n: number) => { for (let i = 0; i < n; i++) b.take('spans', 'org_1', 'app_1', 100); b.written('1', 'spans', [{ org: 'org_1', app: 'app_1', rows: n, bytes: 100 * n }], []); };
  use(10);
  now -= 10 * 60_000;
  expect(left()).toBe(1_000_000 - 10);
  use(1);
  await b.save();
  b = books();
  expect(left()).toBe(1_000_000 - 11);
  now += 10 * 60_000;
  expect(left()).toBe(1_000_000 - 11);
  now += 86_400_000;
  expect(left()).toBe(1_000_000);
});

test('a stop is over in its time, whatever hangs', async () => {
  const store = fakeStore(), dir = newDir(), t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  await accepting(t); await t.listen(join(dir, 's'));
  await t.ship('requests', [count(1)]);
  await t.stop();
  const other = newDir();
  let hangs = false;
  const u = await start({ writeUrl: store.url, dir: other, lingerMs: 0, free: () => (hangs ? new Promise(() => {}) : Promise.resolve(100 * GiB)) });
  await accepting(u); await u.listen(join(other, 's'));
  hangs = true;
  void u.ship('requests', [count(1)]).catch(() => {});
  const t0 = Date.now();
  await u.stop(400);
  expect(Date.now() - t0).toBeLessThan(900);
});

test.skipIf(process.platform !== 'linux')('a full spool is read a file at a time when the process starts', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (x) => (x ? 'down' : 'yes');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  await accepting(t);
  // A head of 1 MiB, as large as notes can make it. 400 files of it, which are one on the disk: each is read by itself.
  await Promise.all(Array.from({ length: 64 }, (_, i) => t.ship('logs', [line(i)], 'n'.repeat(16_000))));
  const [one] = files(dir, 'logs').map((f) => join(dir, 'spool/logs', f)).sort((a, b) => statSync(b).size - statSync(a).size);
  expect(statSync(one!).size).toBeGreaterThan(MiB * 0.9);
  await t.stop();
  for (let i = 0; i < 400; i++) linkSync(one!, join(dir, 'spool/logs', `${String(1_000 + i).padStart(14, '0')}-copy.seg`));
  const code = `import { openTelemetry } from ${JSON.stringify(join(import.meta.dir, 'process.ts'))};
const t = await openTelemetry({ writeUrl: ${JSON.stringify(store.url)}, dir: ${JSON.stringify(dir)} });
console.log(JSON.stringify([t.status().lanes.logs.files, Number(/VmHWM:\\s+(\\d+)/.exec(require('node:fs').readFileSync('/proc/self/status', 'utf8'))[1])]));
process.exit(0);`;
  const p = Bun.spawn([process.execPath, '-e', code], { env: { PATH: process.env.PATH! }, stdout: 'pipe', stderr: 'ignore' });
  const [found, most] = JSON.parse(await new Response(p.stdout).text()) as [number, number];
  console.log(`# ${found} files, ${Math.round(most / 1024)} MiB at most`);
  expect(found).toBeGreaterThanOrEqual(400);
  // 130 to 160 MiB, and past 700 with all heads kept. Its own peak, from /proc: maxRSS begins at that of the process that
  // starts it, which here is every test of this file.
  expect(most * 1024).toBeLessThan(300 * MiB);
}, 30_000);

test('a route gets the bytes as they were sent, never more than its limit, and only while there is memory', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), t = await start({ writeUrl: store.url, dir });
  const got: any[] = [];
  const go: (() => void)[] = [];
  t.route('traces', 1_000, ({ bytes, headers, query }) => { got.push([[...bytes], headers.get('content-type'), query.get('app')]); return { taken: bytes.length }; });
  t.route('slow', 20 * MiB, () => new Promise<object>((r) => { go.push(() => r({})); }));
  await accepting(t); await t.listen(socket);
  const send = (path: string, body: Uint8Array<ArrayBuffer>, headers = {}) => fetch(`http://t${path}`, { unix: socket, method: 'POST', body, headers } as RequestInit);
  const odd = new Uint8Array([0, 255, 10, 13, 31, 139]);
  expect(await (await send('/v1/call/traces?app=app_1', odd, { 'content-type': 'application/x-protobuf' })).json()).toEqual({ taken: 6 });
  expect(got).toEqual([[[...odd], 'application/x-protobuf', 'app_1']]);
  expect((await send('/v1/call/traces', new Uint8Array(1_001))).status).toBe(413);
  expect((await send('/v1/call/nothing', odd)).status).toBe(404);
  // Four of 15 MiB fit into 64; the fifth is told at once.
  const big = new Uint8Array(15 * MiB), held = [1, 2, 3, 4].map(() => send('/v1/call/slow', big));
  await until(() => go.length === 4);
  expect(t.status().memory.reserved_bytes).toBe(60 * MiB);
  const fifth = await send('/v1/call/slow', big);
  expect([fifth.status, await fifth.json()]).toEqual([503, { error: 'memory' }]);
  expect(t.reserve(5 * MiB)).toBeNull();
  go.forEach((f) => f());
  expect((await Promise.all(held)).map((x) => x.status)).toEqual([200, 200, 200, 200]);
  expect(t.status().memory.reserved_bytes).toBe(0);
}, 15_000);

test('what it is given is checked: ids, sizes, one org at a time, and bytes that are no rows', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  await expect(t.ship('logs', [line(1), line(2, { org_id: 'org_2' })])).rejects.toThrow('one org at a time');
  await expect(t.ship('logs', Array.from({ length: 50_001 }, (_, i) => line(i)))).rejects.toThrow('at most');
  await expect(t.ship('logs', [line(1)], 'x'.repeat(17 * KiB))).rejects.toThrow('note');
  expect(await t.ship('logs', [line(1, { org_id: 'org\t1' })])).toBe(0);
  expect(t.status().bad_rows).toBe(1);
  // From the socket, rows of several orgs may come together.
  const raw = (body: string, headers: Record<string, string> = { 'x-client': 'blue', 'x-message': `${++messages}` }) => fetch('http://t/v1/rows/logs', { unix: socket, method: 'POST', body, headers } as RequestInit);
  const two = [line(1), line(2, { org_id: 'org_2' })].map((x) => JSON.stringify(x)).join('\n');
  expect(await (await raw(two)).json()).toEqual({ accepted: 2 });
  expect((await raw('{"org_id": ')).status).toBe(400);
  expect((await raw('null')).status).toBe(400);
  // Something without an app is no row.
  expect(await (await raw('5\n{"org_id":"org_1"}')).json()).toEqual({ accepted: 0 });
  // Rows nobody could send again without doubling them are not taken.
  expect([(await raw(two, {})).status, (await raw(two, { 'x-client': 'blue' })).status]).toEqual([400, 400]);
  // A line that spells out another org's row stays a line.
  const forged = '"}\n{"org_id":"org_2","app_id":"app_1","line":"forged"}\n';
  await t.ship('logs', [line(3, { line: forged })]);
  await until(() => store.rows('app_logs').some((r) => r.line === forged));
  expect(store.rows('app_logs').filter((r) => r.org_id === 'org_2').map((r) => r.line)).toEqual(['line 2']);
});

test('one process has the directory: of two started at once, and beside one that hangs, the other ends at once and touches nothing; it is free as soon as its owner is killed', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's');
  store.say = (x) => (x ? 'down' : 'yes');
  const run = () => { const p = Bun.spawn([process.execPath, 'scripts/telemetry.ts'], { cwd: join(import.meta.dir, '../..'), env: { PATH: process.env.PATH!, PT_TELEMETRY_WRITE_URL: store.url, PT_TELEMETRY_DIR: dir, PT_TELEMETRY_SOCKET: socket }, stdout: 'ignore', stderr: 'pipe' }); stopLater.push(() => p.kill('SIGKILL')); return p; };
  const refused = async (p: ReturnType<typeof run>) => [await p.exited, (await new Response(p.stderr).text()).includes('another telemetry process')];
  const ready = () => fetch('http://t/v1/status', { unix: socket } as RequestInit).then((r) => r.json() as any).then((x) => x.accepting === true, () => false);
  const two = [run(), run()], out = two.map((p) => p.exited), late = await Promise.race([out[0]!.then(() => 0), out[1]!.then(() => 1), Bun.sleep(4_000).then(() => -1)]);
  expect(late).not.toBe(-1);
  expect(await refused(two[late]!)).toEqual([1, true]);
  const owner = two[1 - late]!;
  for (let i = 0; i < 100 && !await ready(); i++) await Bun.sleep(50);
  expect(await post(socket, 'blue', 'requests', [count(1)])).toBe(1);
  // As a batch is being written, by one that does not answer now.
  writeFileSync(join(dir, 'spool/logs/00000000000001-x.seg.tmp'), 'half');
  owner.kill('SIGSTOP');
  const box = () => readFileSync(join(dir, 'state/box'), 'utf8'), before = box(), t0 = Date.now();
  expect(await refused(run())).toEqual([1, true]);
  expect([Date.now() - t0 < 2_000, files(dir, 'logs'), files(dir, 'metrics').length, box()]).toEqual([true, ['00000000000001-x.seg.tmp'], 1, before]);
  owner.kill('SIGKILL'); await owner.exited;
  run();
  for (let i = 0; i < 60 && !await ready(); i++) await Bun.sleep(50);
  expect([await ready(), files(dir, 'logs')]).toEqual([true, []]);
}, 25_000);

test('up to when it is all stored: held back by what waits here, in a control plane, or in a store that is down', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), t = await start({ writeUrl: store.url, dir, tellMs: 20, markMs: 20 });
  await accepting(t); await t.listen(socket);
  const beat = (id: string, h: Record<string, string> = {}) => fetch('http://t/v1/status', { unix: socket, headers: { 'x-client': id, ...h } } as RequestInit).then((r) => r.json() as any);
  const at = (kind = 'requests') => Date.parse((t.status().stored_until as any)[kind] ?? '');
  await Bun.sleep(60);
  // Nobody said how far the control planes are: not known.
  expect(at()).toBeNaN();
  const t0 = Date.now();
  await beat('blue'); await until(() => at() >= t0, 'a mark');
  expect(at()).toBeLessThanOrEqual(Date.now());
  // Green still holds rows of ten seconds ago.
  const holds = Date.now() - 10_000;
  await beat('green', { 'x-holds-since': String(holds) });
  await until(() => at() === holds, 'the hold');
  await beat('green', { 'x-leaving': '1' }); await beat('blue');
  await until(() => at() >= t0);
  // Handed over, a row still counts from when the control plane had it: while it is in a batch, and on the disk.
  store.say = (table) => (table === 'app_requests' ? 'down' : 'yes');
  const had = Date.now() - 8_000;
  await post(socket, 'blue', 'requests', [count(1)], { 'x-holds-since': String(had) });
  await beat('blue');
  const n = store.rows('stored_until').length;
  await until(() => store.rows('stored_until').length > n + 15);
  expect([at(), at('samples') > had]).toEqual([had, true]);
  store.say = () => 'yes';
  await until(() => at() > t0);
  // The store takes the marks and not the rows: the signal stands still, the others go on.
  store.say = (table) => (table === 'app_requests' ? 'down' : 'yes');
  const before = Date.now();
  await t.ship('requests', [count(1)]);
  await Bun.sleep(50); await beat('blue');
  await until(() => at('samples') > before + 40, 'samples going on');
  expect(at()).toBeLessThanOrEqual(before + 5);
  expect(store.rows('stored_until').at(-1)).toMatchObject({ writer: t.writer.split('.')[0], lost_at: '1970-01-01T00:00:00Z' });
  // A control plane that says it dropped rows of a signal marks that signal.
  expect((await beat('blue', { 'x-lost': 'requests' })).lost_at).toMatchObject({ requests: expect.any(String), logs: null });
});

test('neither the process nor the client pulls in the database', () => {
  const seen = new Set<string>(), src = join(import.meta.dir, '..');
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const i of new Bun.Transpiler({ loader: 'ts' }).scanImports(readFileSync(file, 'utf8'))) if (i.path.startsWith('.')) walk(Bun.resolveSync(i.path, dirname(file))); else seen.add(i.path);
  };
  walk(join(src, '../scripts/telemetry.ts')); walk(join(src, 'telemetry/client.ts'));
  expect([...seen].filter((f) => /\/db\/|^postgres$|drizzle/.test(f))).toEqual([]);
});
