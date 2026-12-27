// The way from a control plane to the store: nothing called safe is lost, nothing is stored twice, everything is
// bounded, and nobody waits. A stand-in plays the store, so it can be down, slow, forgetful or refuse at will;
// process.int.test.ts asks a real one.
import { afterEach, expect, test } from 'bun:test';
import { cpSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Books } from './books';
import { DAY, GiB, KiB, MiB, ORG_SHARE, SPOOL, STOP_MS } from './limits';
import { type Options, type Telemetry, openTelemetry } from './process';
import { Refused, writeAll } from './spool';

type Rows = Record<string, any>[];
/** `one less`, `no number`: it has every row, and says so of one less, or of none. */
type Say = 'yes' | 'down' | 'took it and said nothing' | 'one less' | 'no number' | number;
const rmLater: string[] = [], stopLater: (() => unknown)[] = [];
afterEach(async () => { for (const f of stopLater.splice(0).reverse()) await f(); for (const d of rmLater.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A store that keeps rows by table, each token's rows once. A row it cannot read ends an insert, or is passed over when it is told to. */
function fakeStore(o: { used?: string } = {}) {
  const tables = new Map<string, Rows>(), tokens: string[] = [], seen = new Set<string>();
  const it = {
    say: (() => 'yes') as (table: string, rows: Rows) => Say, unreadable: (_: Rows[number]) => false as boolean,
    asked: 0, tokens, rows: (t: string) => tables.get(t) ?? [], url: '',
    text: (t: string) => it.rows(t).map((r) => r.line),
  };
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 60,
    async fetch(req) {
      const q = new URL(req.url).searchParams, bytes = Buffer.from(await req.arrayBuffer());
      it.asked++;
      const table = /INSERT INTO (\w+)/.exec(q.get('query') ?? '')?.[1];
      if (!table) return it.say('', []) === 'down' ? new Response('', { status: 502 }) : new Response(o.used ?? '');
      const all = (req.headers.get('content-encoding') === 'gzip' ? gunzipSync(bytes) : bytes).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const rows = all.filter((x) => !it.unreadable(x)), say = rows.length < all.length && q.get('input_format_allow_errors_num') === '0' ? 27 : it.say(table, all);
      if (say === 'down') return new Response('gateway', { status: 502 });
      if (typeof say === 'number') return new Response(`Code: ${say}. DB::Exception: x. (NO)`, { status: 400, headers: { 'x-clickhouse-exception-code': String(say) } });
      const token = q.get('insert_deduplication_token');
      if (token) tokens.push(token);
      if (!token || !seen.has(token)) { if (token) seen.add(token); tables.set(table, [...it.rows(table), ...rows]); }
      if (say === 'took it and said nothing') { await Bun.sleep(5); return new Response('', { status: 504 }); }
      return new Response('', { headers: say === 'no number' ? {} : { 'x-clickhouse-summary': JSON.stringify({ written_rows: String(rows.length - (say === 'one less' ? 1 : 0)) }) } });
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
  await until(() => !files(dir, 'logs').length && !t.status().lanes.logs.failing_since, 'an empty spool', 20_000);
  expect(store.text('app_logs')).toEqual(Array.from({ length: 80 }, (_, i) => `line ${i}`));
  expect(notes).toEqual(Array.from({ length: 40 }, (_, i) => i));
  expect([files(dir, 'logs'), t.status().lanes.logs]).toMatchObject([[], { bytes: 0, failing_since: null, error: null }]);
}, 30_000);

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
    const r = await fetch('http://t/v1/rows/logs', { unix: socket, method: 'POST', body: JSON.stringify(line(i)) } as RequestInit);
    return r.ok && (await r.json() as any).accepted === 1;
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
  expect([sum('app_1', 'app_day'), sum('app_9', 'app_day')]).toEqual([10 - first + 20, 0]);
  expect([sum('app_1', 'stored'), sum('app_9', 'stored')]).toEqual([first, 10]);
});

/** Rows as a control plane sends them; `id` is the control plane. */
const post = (socket: string, id: string, kind: string, rows: object[], h: Record<string, string> = {}) =>
  fetch(`http://t/v1/rows/${kind}`, { unix: socket, method: 'POST', body: rows.map((r) => JSON.stringify(r)).join('\n'), headers: { 'x-client': id, ...h } } as RequestInit).then(async (r) => (r.ok ? (await r.json() as any).accepted as number : `${r.status}`));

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
  await until(() => says.length === 1);
  expect([notes, files(dir, 'logs').length, t.status().lanes.logs.failing_since !== null]).toEqual([[], 1, true]);
  await until(() => notes.length > 0);
  expect([notes, store.text('app_logs'), new Set(store.tokens).size, t.status().bad_rows]).toEqual([[1], ['line 0', 'line 1'], 1, 0]);
});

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

test('what was left out holds back the mark of its minute until the store has it: in the books, in a batch and on the disk', async () => {
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t3000000\t1000\t0\n' }), dir = newDir(), socket = join(dir, 's');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 100, tellMs: 300, markMs: 5 });
  await accepting(t); await t.listen(socket);
  const minute = `${new Date(Date.now() - 120_000).toISOString().slice(0, 16)}:00Z`, marks = () => store.rows('stored_until').filter((r) => r.signal === 'usage').map((r) => Date.parse(r.until));
  store.say = (table) => (table === 'app_usage' ? 'down' : 'yes');
  expect(await post(socket, 'blue', 'requests', [{ ...count(7), minute }])).toBe(0);
  const from = marks().length;
  await until(() => files(dir, 'metrics').length > 0, 'its batch');
  const inBooks = marks().length;
  await until(() => marks().length > inBooks + 10);
  expect(inBooks - from).toBeGreaterThan(10);
  // The first may have been on its way.
  expect(marks().slice(from + 1).filter((x) => x > Date.parse(minute))).toEqual([]);
  store.say = () => 'yes';
  await until(() => marks().at(-1)! > Date.parse(minute), 'its end');
  // The minute it happened in, not the one it was told in.
  expect(store.rows('app_usage').map((r) => [r.minute, r.signal, r.reason, r.rows])).toEqual([[minute, 'requests', 'app_day', 1]]);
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
  for (let i = 0; i < 10; i++) b.take('spans', 'org_1', 'app_1', 100);
  now -= 10 * 60_000;
  expect(left()).toBe(1_000_000 - 10);
  b.take('spans', 'org_1', 'app_1', 100);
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

test('a full spool is read a file at a time when the process starts', async () => {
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
console.log(JSON.stringify([t.status().lanes.logs.files, process.resourceUsage().maxRSS]));
process.exit(0);`;
  const p = Bun.spawn([process.execPath, '-e', code], { env: { PATH: process.env.PATH! }, stdout: 'pipe', stderr: 'ignore' });
  const [found, rss] = JSON.parse(await new Response(p.stdout).text()) as [number, number];
  console.log(`# ${found} files, ${Math.round(rss / 1024)} MiB at most`);
  expect(found).toBeGreaterThanOrEqual(400);
  // All heads at once are 400 MiB, and twice that as they are read. Without a limit on the machine the runtime is in no
  // hurry to free what is read; under the unit's 512 MiB it is (evidence).
  expect(rss * 1024).toBeLessThan(550 * MiB);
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
  // From the socket, rows of several orgs are parted here.
  const post = (body: string) => fetch('http://t/v1/rows/logs', { unix: socket, method: 'POST', body } as RequestInit);
  expect(await (await post([line(1), line(2, { org_id: 'org_2' })].map((x) => JSON.stringify(x)).join('\n'))).json()).toEqual({ accepted: 2 });
  expect((await post('{"org_id": ')).status).toBe(400);
  expect((await post('5')).status).toBe(400);
  // A line that spells out another org's row stays a line.
  const forged = '"}\n{"org_id":"org_2","app_id":"app_1","line":"forged"}\n';
  await t.ship('logs', [line(3, { line: forged })]);
  await until(() => store.rows('app_logs').some((r) => r.line === forged));
  expect(store.rows('app_logs').filter((r) => r.org_id === 'org_2').map((r) => r.line)).toEqual(['line 2']);
});

test('two processes never share a socket; one left behind by a crash is taken over', async () => {
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's');
  const a = await start({ writeUrl: store.url, dir }), b = await start({ writeUrl: store.url, dir: newDir() });
  writeFileSync(socket, '');
  await a.listen(socket);
  await expect(b.listen(socket)).rejects.toThrow('another telemetry process');
});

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
