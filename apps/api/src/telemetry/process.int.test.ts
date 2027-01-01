// The process against a real store: every row there once, whatever was lost on the way, and one org's rows never
// spoil or become another's.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Options, openTelemetry } from './process';
import { query, storedUntil } from './store';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

let store: TestStore;
beforeAll(async () => { if (haveStore) store = await testStore(); });
afterAll(() => store?.stop());

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const newDir = () => { const d = mkdtempSync(join(tmpdir(), 'telemetry-int-')); dirs.push(d); return d; };
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { for (const end = Date.now() + ms; !await f(); await Bun.sleep(10)) if (Date.now() > end) throw new Error('it did not happen'); };
async function start(o: Partial<Options> = {}) {
  const dir = o.dir ?? newDir();
  const t = await openTelemetry({ writeUrl: store.writeUrl, dir, lingerMs: 5, paceMs: 0, backoffMs: 5, saveMs: 20, ...o });
  await until(() => t.status().accepting);
  return { t, dir, socket: join(dir, 's'), [Symbol.asyncDispose]: () => t.stop() };
}
const empty = (t: Awaited<ReturnType<typeof openTelemetry>>) => until(() => Object.values(t.status().lanes).every((l) => l.files === 0));
const now = () => new Date().toISOString();
const minute = () => `${now().slice(0, 16)}:00Z`;
const count = (n: number, org: string) => ({ org_id: org, app_id: 'app_1', minute: minute(), release: 1, sandbox_id: 's', kind: 'http' as const, answered_by: 'app' as const, status: 200, requests: n, bytes_in: 1, bytes_out: 2, bucket: [3], bucket_count: [n] });
/** The store behind a line that delivers and then loses the answer `n` times. */
function lossy(n: number) {
  const to = new URL(store.writeUrl);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const u = new URL(req.url); u.host = to.host;
    const headers = new Headers(req.headers); headers.set('accept-encoding', 'identity');
    const res = await fetch(u.href, { method: 'POST', headers, body: await req.arrayBuffer() });
    return u.searchParams.get('query')?.includes('app_requests') && n-- > 0 ? new Response('', { status: 504 }) : new Response(await res.text(), { status: res.status, headers: res.headers });
  } });
  const u = new URL(store.writeUrl); u.host = `127.0.0.1:${server.port}`;
  return { url: u.href, [Symbol.dispose]: () => void server.stop(true) };
}
const requests = (org: string, how = 'FINAL') => store.rows<{ n: number; rows: number }>(`SELECT toUInt32(sum(requests)) AS n, toUInt32(count()) AS rows FROM app_requests ${how} WHERE org_id = '${org}'`).then((r) => [r[0]!.n, r[0]!.rows]);

storeTest('rows of every kind land in their tables, with what was stored of them', async () => {
  await using p = await start();
  await p.t.listen(p.socket);
  await Promise.all([
    p.t.ship('logs', [{ org_id: 'org_k', app_id: 'app_1', ts: now(), sandbox_id: 's', boot: 'b', pos: 0, level: 'info', line: 'hello' }]),
    p.t.ship('requests', [count(3, 'org_k'), count(4, 'org_k')]),
    p.t.ship('samples', [{ org_id: 'org_k', app_id: 'app_1', minute: minute(), sandbox_id: 's', release: 1, cpu_pct: 1.5, mem_mb: null }]),
  ]);
  await empty(p.t);
  expect(await store.rows(`SELECT line, level FROM app_logs WHERE org_id = 'org_k'`)).toEqual([{ line: 'hello', level: 'info' }]);
  expect(await requests('org_k')).toEqual([7, 2]);
  expect(await store.rows(`SELECT cpu_pct, mem_mb FROM app_vm_samples FINAL WHERE org_id = 'org_k'`)).toEqual([{ cpu_pct: 1.5, mem_mb: null }]);
  await p.t.stop();
  // Told at the stop, sent by whoever starts next.
  await using q = await start({ dir: p.dir }); await q.t.listen(p.socket); await empty(q.t);
  const usage = await query<{ signal: string; reason: string; rows: number }>('org_k', 'app_usage', { app: 'app_1', since: new Date(Date.now() - 3_600_000), until: new Date(Date.now() + 60_000) });
  expect(usage.map((u) => [u.signal, u.reason, u.rows])).toEqual([['logs', 'stored', 1], ['requests', 'stored', 2], ['samples', 'stored', 1]]);
});

storeTest('lost answers, a restart and a second writer: every request counts once', async () => {
  using line = lossy(3);
  const dir = newDir();
  {
    await using p = await start({ dir, writeUrl: line.url });
    await p.t.listen(p.socket);
    for (let i = 0; i < 5; i++) await p.t.ship('requests', [count(1, 'org_l'), count(1, 'org_l')]);
  }
  await using p = await start({ dir }); await using other = await start();
  await Promise.all([p, other].map(async (x) => { await x.t.listen(x.socket); await x.t.ship('requests', [count(10, 'org_l')]); await empty(x.t); }));
  expect(await requests('org_l')).toEqual([30, 12]);
});

storeTest('a batch sent again after the store forgot its token is stored twice and still counts once', async () => {
  await store.owner('ALTER TABLE app_requests MODIFY SETTING non_replicated_deduplication_window = 0');
  await store.owner('SYSTEM STOP MERGES app_requests');
  try {
    using line = lossy(2);
    await using p = await start({ writeUrl: line.url });
    await p.t.listen(p.socket);
    await p.t.ship('requests', [count(5, 'org_w'), count(6, 'org_w')]);
    await empty(p.t);
    expect(await requests('org_w', '')).toEqual([33, 6]);
    expect(await requests('org_w')).toEqual([11, 2]);
  } finally {
    await store.owner('SYSTEM START MERGES app_requests');
    await store.owner('ALTER TABLE app_requests MODIFY SETTING non_replicated_deduplication_window = 1000');
  }
});

storeTest('one org\'s row that cannot be read leaves the other orgs\' rows of its batch alone', async () => {
  await using p = await start({ lingerMs: 100 });
  await p.t.listen(p.socket);
  const bad = [{ status: -1 }, { status: 1.5 }, { minute: 'yesterday' }, { requests: 1e30 }, { kind: 'nonsense' }].map((x) => ({ ...count(1, 'org_bad'), ...x }) as any);
  await Promise.all([p.t.ship('requests', [count(2, 'org_good')]), p.t.ship('requests', bad), p.t.ship('requests', [count(3, 'org_good')])]);
  await empty(p.t);
  expect(await requests('org_good')).toEqual([5, 2]);
  expect(await requests('org_bad')).toEqual([0, 0]);
  expect(p.t.status().bad_rows).toBe(5);
});

storeTest('a log row the store cannot read: the others are there once, its app is told, and only its own note is not given on', async () => {
  await using p = await start({ lingerMs: 100 });
  const notes: number[] = [], log = (org: string, pos: number, o: object = {}) => ({ org_id: org, app_id: 'app_1', ts: now(), sandbox_id: 's', boot: 'b', pos, line: `line ${pos}`, ...o });
  p.t.onStored('logs', (n) => { notes.push(n); });
  await p.t.listen(p.socket);
  const many = (org: string, n: number) => Array.from({ length: n }, (_, i) => log(org, i));
  await Promise.all([p.t.ship('logs', many('org_n1', 3_000), 1), p.t.ship('logs', [...many('org_n2', 500), log('org_n2', 500, { level: 'nonsense' }) as any, log('org_n2', 501)], 2), p.t.ship('logs', many('org_n3', 1_000), 3)]);
  await empty(p.t);
  expect([notes, p.t.status().bad_rows, p.t.status().lost_at.logs]).toEqual([[1, 3], 1, null]);
  expect(await store.rows(`SELECT org_id, toUInt32(count()) AS n, toUInt32(uniqExact(pos)) AS u FROM app_logs WHERE org_id LIKE 'org_n_' GROUP BY org_id ORDER BY org_id`)).toEqual([{ org_id: 'org_n1', n: 3_000, u: 3_000 }, { org_id: 'org_n2', n: 501, u: 501 }, { org_id: 'org_n3', n: 1_000, u: 1_000 }]);
  await p.t.stop();
  await using q = await start({ dir: p.dir }); await q.t.listen(p.socket); await empty(q.t);
  expect(await store.rows(`SELECT reason, toUInt32(sum(rows)) AS n FROM app_usage FINAL WHERE org_id = 'org_n2' GROUP BY reason ORDER BY reason`)).toEqual([{ reason: 'stored', n: 501 }, { reason: 'unreadable', n: 1 }]);
});

storeTest('a line is only ever a line: text made to look like rows, settings or half a character', async () => {
  await using p = await start();
  await p.t.listen(p.socket);
  const lines = ['"}\n{"org_id":"org_victim","app_id":"app_1","ts":"2026-12-27","line":"forged"}', '\u0000\u0001\u001b[31m', '\ud800 half', 'x\udc00', '\\N', "'; DROP TABLE app_logs; --", '😀'.repeat(100), ''];
  await p.t.ship('logs', lines.map((line, pos) => ({ org_id: 'org_text', app_id: 'app_1', ts: now(), sandbox_id: 's', boot: 'b', pos, line })));
  await empty(p.t);
  const got = await store.rows<{ line: string }>(`SELECT line FROM app_logs WHERE org_id = 'org_text' ORDER BY pos`);
  expect(got).toHaveLength(lines.length);
  for (const i of [0, 1, 4, 5, 6, 7]) expect(got[i]!.line).toBe(lines[i]!);
  expect(await store.rows(`SELECT count() AS n FROM app_logs WHERE org_id = 'org_victim'`)).toEqual([{ n: 0 }]);
});

storeTest('what another box stored today counts against the day here', async () => {
  await store.insert('usage', [{ org_id: 'org_day', app_id: 'app_1', minute: minute().slice(0, 19).replace('T', ' '), signal: 'spans', reason: 'stored', rows: 999_999, bytes: 5, writer: 'elsewhere.1', flush: 1, row: 0 }]);
  await using p = await start();
  expect(p.t.dayLeft('spans', 'org_day', 'app_1')).toMatchObject({ rows: 1, by: 'app_day' });
});

storeTest('a box whose books are gone or cut asks the store what it took itself today', async () => {
  const dir = newDir();
  { await using p = await start({ dir }); await p.t.ship('samples', Array.from({ length: 7 }, (_, i) => ({ org_id: 'org_own', app_id: 'app_1', minute: minute(), sandbox_id: `s${i}`, release: 1 }))); await p.t.listen(p.socket); await empty(p.t); }
  // It tells what it stored as it stops; this one sends that.
  { await using p = await start({ dir }); await p.t.listen(p.socket); await empty(p.t); expect(p.t.dayLeft('samples', 'org_own', 'app_1').rows).toBe(200_000 - 7); }
  for (const text of ['{"v":1,"day":"20', null]) {
    if (text) writeFileSync(join(dir, 'state/books.json'), text); else rmSync(join(dir, 'state/books.json'));
    await using p = await start({ dir });
    expect(p.t.dayLeft('samples', 'org_own', 'app_1').rows).toBe(200_000 - 7);
    expect(p.t.status().lost_at.usage).not.toBeNull();
  }
});

storeTest('up to when a signal is stored: the box furthest behind decides, and silence is not an answer', async () => {
  expect(await storedUntil('samples')).toBeNull();
  await using a = await start({ markMs: 50 }); await using b = await start({ markMs: 50 });
  await a.t.listen(a.socket); await b.t.listen(b.socket);
  const beat = (x: typeof a, holds: number) => fetch('http://t/v1/status', { unix: x.socket, headers: { 'x-client': 'cp', 'x-holds-since': String(holds) } } as RequestInit);
  const t0 = Date.now(), behind = t0 - 60_000;
  await beat(a, t0); await beat(b, behind);
  await until(() => [a, b].every((x) => x.t.status().stored_until.samples !== null));
  await Bun.sleep(5_100);   // the reader asks the store at most every 5 s
  expect(await storedUntil('samples')).toEqual({ until: new Date(behind), lost_at: null });
  // What was left out is told by app in the usage table: as long as that is behind or not whole, no count is.
  const say = (writer: string, signal: string, until: number, lost: number, at: number) => store.owner(`INSERT INTO stored_until (org_id, writer, signal, until, lost_at, at) VALUES ('platinum-store', '${writer}', '${signal}', ${[until, lost, at].map((t) => `fromUnixTimestamp64Milli(${t})`).join(', ')})`);
  await say('box_c', 'usage', behind - 5_000, t0 - 7_000, Date.now());
  // A box nobody heard for hours holds nobody back, and what it held was not stored.
  await say('box_d', 'requests', t0 - 9_000_000, 0, t0 - 8_000_000);
  await Bun.sleep(5_100);
  expect(await storedUntil('samples')).toEqual({ until: new Date(behind - 5_000), lost_at: new Date(t0 - 7_000) });
  expect(await storedUntil('requests')).toEqual({ until: new Date(behind - 5_000), lost_at: new Date(t0 - 7_000) });
  await say('box_e', 'requests', t0 - 3_700_000, 0, t0 - 3_602_000);
  await Bun.sleep(5_100);
  expect((await storedUntil('requests'))!.lost_at).toEqual(new Date(t0 - 2_000));
}, 30_000);
