// The way from a control plane to the store: nothing called safe is lost, nothing is stored twice, everything is
// bounded, and nobody waits. A stand-in plays the store, so it can be down, slow, forgetful or refuse at will;
// process.int.test.ts asks a real one.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { GiB, KiB, MiB, SPOOL } from './limits';
import { type Options, type Telemetry, openTelemetry } from './process';
import { Refused } from './spool';

type Rows = Record<string, any>[];
type Say = 'yes' | 'down' | 'took it and said nothing' | number;
const rmLater: string[] = [], stopLater: (() => unknown)[] = [];
afterEach(async () => { for (const f of stopLater.splice(0).reverse()) await f(); for (const d of rmLater.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A store that keeps rows by table, each token's rows once. */
function fakeStore(o: { used?: string } = {}) {
  const tables = new Map<string, Rows>(), tokens: string[] = [], seen = new Set<string>();
  const it = {
    say: (() => 'yes') as (table: string, rows: Rows) => Say,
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
      const rows = (req.headers.get('content-encoding') === 'gzip' ? gunzipSync(bytes) : bytes).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const say = it.say(table, rows);
      if (say === 'down') return new Response('gateway', { status: 502 });
      if (typeof say === 'number') return new Response(`Code: ${say}. DB::Exception: x. (NO)`, { status: 400, headers: { 'x-clickhouse-exception-code': String(say) } });
      const token = q.get('insert_deduplication_token');
      if (token) tokens.push(token);
      if (!token || !seen.has(token)) { if (token) seen.add(token); tables.set(table, [...it.rows(table), ...rows]); }
      if (say !== 'yes') { await Bun.sleep(5); return new Response('', { status: 504 }); }
      return new Response('', { headers: { 'x-clickhouse-summary': JSON.stringify({ written_rows: String(rows.length) }) } });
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

test('kill -9 loses nothing that was called safe, and a restart sends it once', async () => {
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
  // A stop in order ends within the unit's patience, with success.
  again.kill('SIGTERM');
  expect(await again.exited).toBe(0);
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
  expect(await fill('org_1')).toBe('spool_full');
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
  expect(told.filter(([k]: any) => k === 'requests\torg_1\tapp_1\tspool_full').reduce((n: number, [, s]: any) => n + s.rows, 0)).toBe(dropped);
}, 40_000);
const readBooks = async (dir: string) => JSON.parse(readFileSync(join(dir, 'state/books.json'), 'utf8'));

test('accept() answers before the disk has the rows, and counts those there is no room for: nobody brings them again', async () => {
  const store = fakeStore(), dir = newDir();
  store.say = (table) => (table === 'app_spans' ? 'down' : 'yes');
  const t = await start({ writeUrl: store.url, dir, lingerMs: 400, tellMs: 50, limits: { ...SPOOL, spans: { ...SPOOL.spans, files: 1 } } });
  await accepting(t); await t.listen(join(dir, 's'));
  expect(await t.accept('spans', [span()])).toBe(1);
  expect([files(dir, 'spans').length, t.status().lost_at.spans]).toEqual([0, null]);
  await until(() => files(dir, 'spans').length > 0, 'a batch on the disk');
  expect(await refusal(t.accept('spans', [span(), span()]))).toBe('spool_full');
  await until(() => store.rows('app_usage').some((r) => r.signal === 'spans' && r.app_id === 'app_1' && r.reason === 'refused' && r.rows === 2), 'the count of what was left out');
  expect([t.status().dropped_rows, t.status().lost_at.spans !== null]).toEqual([2, true]);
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
  const store = fakeStore({ used: `logs\torg_1\tapp_1\t10\t${gone}\n` });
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
  const store = fakeStore({ used: 'requests\torg_1\tapp_1\t2999980\t1000\n' }), dir = newDir(), socket = join(dir, 's');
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

test('usage rows have their own daily limit; past it they are added up, and no visit that was left out goes untold', async () => {
  const store = fakeStore({ used: 'usage\torg_1\tapp_1\t49990\t1000\nusage\torg_2\tapp_9\t250000\t1000\n' }), dir = newDir(), socket = join(dir, 's');
  const t = await start({ writeUrl: store.url, dir });
  await accepting(t); await t.listen(socket);
  const left = (org: string, app: string, i: number) => ({ org_id: org, app_id: app, minute: `2026-12-27T00:${String(i).padStart(2, '0')}:00Z`, signal: 'requests', reason: i % 2 ? 'series' : 'behind', rows: 100, bytes: 0 });
  // For all of it: the app's rest of the day is 10 rows. Org 2 has none left, and app_2 has its own.
  expect(await post(socket, 'blue', 'usage', Array.from({ length: 30 }, (_, i) => left('org_1', 'app_1', i)))).toBe(10);
  expect(await post(socket, 'green', 'usage', [left('org_1', 'app_1', 31), left('org_2', 'app_1', 1), left('org_1', 'app_2', 1)])).toBe(1);
  await t.stop();
  const u = await start({ writeUrl: store.url, dir }); await accepting(u); await u.listen(socket);
  await until(() => u.status().lanes.metrics.files === 0);
  const rows = store.rows('app_usage').filter((r) => r.reason !== 'stored'), sum = (org: string, app: string) => rows.filter((r) => r.org_id === org && r.app_id === app).reduce((n, r) => n + r.rows, 0);
  expect([sum('org_1', 'app_1'), sum('org_2', 'app_1'), sum('org_1', 'app_2')]).toEqual([3_100, 100, 100]);
  // 10 as they came, and one a reason for the other 21.
  expect(rows.filter((r) => r.org_id === 'org_1' && r.app_id === 'app_1')).toHaveLength(12);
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
  t = await start({ writeUrl: store.url, dir, tellMs: 20 });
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
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), o = { writeUrl: store.url, dir, tellMs: 20, goneMs: 700 };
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

test('a file cut by a crash or changed on the disk is dropped and counted, the rest goes on', async () => {
  const store = fakeStore(), dir = newDir();
  let t = await start({ writeUrl: store.url, dir, lingerMs: 0 });
  store.say = (x) => (x ? 'down' : 'yes');
  await accepting(t);
  for (let i = 0; i < 3; i++) await t.ship('logs', [line(i)]);
  await t.stop();
  const [a, , c] = files(dir, 'logs').sort();
  writeFileSync(join(dir, 'spool/logs', a!), 'xx');
  writeFileSync(join(dir, 'spool/logs', `${c!}.tmp`), 'half a file');
  store.say = () => 'yes';
  t = await start({ writeUrl: store.url, dir });
  await t.listen(join(dir, 's'));
  await until(() => store.rows('app_logs').length === 2);
  expect([store.text('app_logs'), files(dir, 'logs').filter((f) => f.endsWith('.tmp'))]).toEqual([['line 1', 'line 2'], []]);
  expect(t.status().lost_at.logs).not.toBeNull();
});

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
  const store = fakeStore(), dir = newDir(), socket = join(dir, 's'), t = await start({ writeUrl: store.url, dir, tellMs: 20 });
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
