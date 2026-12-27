// The counters of visits: what adds up, what is left out past a limit, and that nothing is held without bound.
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';

const sent: { kind: string; rows: any[] }[] = [];
/** How many rows of a kind the store's writer takes. */
let takes = (_kind: string) => Infinity;
/** Whether a mark of what nobody can be named for is taken, and those that were. */
let marks = true;
const lost: string[] = [];
mock.module('./client', () => ({ markLost: (kind: string, since: string) => { if (marks) lost.push(`${kind} ${since}`); return marks; }, offer: (kind: string, rows: any[]) => { const n = Math.min(rows.length, takes(kind)); sent.push({ kind, rows: rows.slice(0, n) }); return n; } }));
const { bucketMs, COUNTERS_MAX, DAY_MAX_BYTES, flushRequestCounts, latencyBucket, LATENCY_BUCKETS, requestCountsHeld, Visit } = await import('./requests');

const to = (over: Record<string, unknown> = {}) => ({ orgId: 'org_a', sbxId: 'sbx_1', state: 'running', autoResume: false, release: 3, appAccess: { appId: 'app_a' }, ...over });
const visit = (status = 200, over: Record<string, unknown> = {}, byApp = true) => {
  const v = new Visit();
  v.to = to(over); v.byApp = byApp;
  v.answered(status);
  return v;
};
const flush = async () => {
  sent.length = 0;
  await flushRequestCounts();
  const of = (kind: string) => sent.filter((s) => s.kind === kind).flatMap((s) => s.rows);
  return { rows: of('requests'), usage: of('usage') };
};
let day = Date.UTC(2026, 11, 1);
const minute = (n = 0) => new Date(day + n * 60_000).toISOString().slice(0, 19).replace('T', ' ');
beforeEach(async () => { takes = () => Infinity; marks = true; setSystemTime(new Date(day += 86_400_000)); await flush(); await flush(); lost.length = 0; });
afterEach(() => { setSystemTime(); });

test('visits of one kind are one row, and a flush starts again at zero', async () => {
  for (let i = 0; i < 40; i++) visit(200);
  for (let i = 0; i < 10; i++) visit(503);
  const { rows, usage } = await flush();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ org_id: 'org_a', app_id: 'app_a', minute: minute(), release: 3, sandbox_id: 'sbx_1', kind: 'http', answered_by: 'app', status: 200, requests: 40 });
  expect(rows[1]).toMatchObject({ status: 503, requests: 10 });
  expect(rows[0].bucket_count.reduce((a: number, b: number) => a + b)).toBe(40);
  expect(usage).toEqual([]);
  expect(await flush()).toEqual({ rows: [], usage: [] });
});

test('who answered, and what the visit found, are kept apart', async () => {
  visit(502); visit(502, {}, false);
  visit(200, { autoResume: true, state: 'stopped' });
  visit(503, { autoResume: false, state: 'stopped' }, false); // it is down, not asleep
  visit(200, { sbxId: '', staticSite: {} });
  expect((await flush()).rows.map((r) => [r.kind, r.answered_by, r.status])).toEqual([
    ['http', 'app', 502], ['http', 'platform', 502], ['wake', 'app', 200], ['http', 'platform', 503], ['static', 'app', 200]]);
});

test('no app was visited: nothing is counted', async () => {
  const v = new Visit();
  v.sending(); v.bytesOut = 9; v.sent(); v.answered(200);
  const preview = new Visit();
  preview.to = to({ appAccess: undefined }); preview.answered(200);
  expect(requestCountsHeld()).toMatchObject({ counters: 0, open: 0 });
});

test('bytes that move after the answer are added when they do, in their own minute, and never as another visit', async () => {
  const v = new Visit();
  v.to = to(); v.byApp = true;
  v.bytesOut = 999;                       // of a VM that did not answer
  v.sending();
  v.bytesIn = 5; v.bytesOut = 10;
  v.answered(200);
  expect((await flush()).rows).toMatchObject([{ requests: 1, bytes_in: 5, bytes_out: 10 }]);
  setSystemTime(new Date(day + 60_000));
  v.bytesOut += 100;
  expect((await flush()).rows).toMatchObject([{ requests: 0, bytes_out: 100, bucket: [], minute: minute(1) }]);
  expect((await flush()).rows).toEqual([]);       // open, and nothing moved
  v.bytesOut += 7;
  v.sent();
  expect(requestCountsHeld().open).toBe(0);
  expect((await flush()).rows).toMatchObject([{ requests: 0, bytes_out: 7 }]);
  expect(requestCountsHeld().armed).toBe(false);
});

test('a WebSocket: one visit, its messages as they pass, and how many are open as long as any is', async () => {
  const open = () => { const v = new Visit(true); v.to = to(); v.opened(); return v; };
  const [a, b] = [open(), open()];
  a.messages = 3; a.bytesIn = 30; b.messages = 1; b.bytesOut = 4;
  expect((await flush()).rows).toMatchObject([{ kind: 'websocket', status: 101, answered_by: 'app', requests: 2, messages: 4, bytes_in: 30, bytes_out: 4, sockets_open: 2, latency_ms_sum: 0, bucket: [] }]);
  expect((await flush()).rows).toMatchObject([{ requests: 0, messages: 0, sockets_open: 2 }]); // quiet, and still open
  // Over a change of minute: every row of a flush says how many are open at that flush.
  a.sent(); a.sent();
  setSystemTime(new Date(day + 60_000));
  expect((await flush()).rows).toMatchObject([{ minute: minute(), sockets_open: 1, open_at: minute(1) }, { minute: minute(1), sockets_open: 1, open_at: minute(1) }]);
  b.sent();
  expect((await flush()).rows).toMatchObject([{ requests: 0, sockets_open: 0 }]);
  expect((await flush()).rows).toEqual([]);
  expect(requestCountsHeld()).toMatchObject({ open: 0, armed: false });
});

test('a WebSocket opened when its app has no room is said to be missing, and is there as soon as there is room', async () => {
  for (let status = 0; status < COUNTERS_MAX.app; status++) visit(status);
  const v = new Visit(true);
  v.to = to({ sbxId: 'sbx_2' }); v.opened();
  v.messages = 5; v.bytesIn = 50;
  const full = await flush();
  expect(full.rows.some((r) => r.kind === 'websocket')).toBe(false);
  expect(full.usage).toMatchObject([{ app_id: 'app_a', reason: 'series', rows: 1 }]);
  v.messages += 2; v.bytesIn += 20;
  const at = { kind: 'websocket', sandbox_id: 'sbx_2', status: 101, requests: 0 };
  expect((await flush()).rows).toMatchObject([{ ...at, messages: 2, bytes_in: 20, sockets_open: 1 }]);
  expect((await flush()).rows).toMatchObject([{ ...at, messages: 0, sockets_open: 1 }]);
  v.sent();
  expect((await flush()).rows).toMatchObject([{ ...at, sockets_open: 0 }]);
  expect(requestCountsHeld()).toMatchObject({ open: 0, armed: false });
});

test('sockets that open and close while a flush runs are in its count or out of it, and the next one is exact', async () => {
  const open = () => { const v = new Visit(true); v.to = to(); v.opened(); return v; };
  const held = Array.from({ length: 1000 }, open);
  const running = flush();
  for (let i = 0; i < 4; i++) { await new Promise((r) => setImmediate(r)); held.pop()!.sent(); held.push(open(), open()); }
  await running;
  expect((await flush()).rows).toMatchObject([{ sockets_open: 1004 }]);
  for (const v of held) v.sent();
  expect((await flush()).rows).toMatchObject([{ sockets_open: 0 }]);
});

test('all rows of a flush say how many were open at its open_at, whatever opens and closes between its turns', async () => {
  const open = (sbxId: string) => { const v = new Visit(true); v.to = to({ sbxId }); v.opened(); return v; };
  const held = [open('sbx_1'), open('sbx_1')], closes = open('sbx_2');
  for (let status = 200; status < 500; status++) visit(status); // more than a turn between the rows of the two minutes
  setSystemTime(new Date(day + 60_000));
  const said = (rows: any[]) => rows.filter((r) => r.kind === 'websocket').map((r) => [r.sandbox_id, r.minute, r.sockets_open, r.open_at]);
  const running = flush();                                // its first turn is over
  expect(sent).toHaveLength(1);
  held.push(open('sbx_1')); closes.sent();
  expect(said((await running).rows)).toEqual([
    ['sbx_1', minute(), 2, minute(1)], ['sbx_2', minute(), 1, minute(1)], ['sbx_1', minute(1), 2, minute(1)], ['sbx_2', minute(1), 1, minute(1)]]);
  expect(said((await flush()).rows)).toEqual([['sbx_1', minute(1), 3, minute(1)], ['sbx_2', minute(1), 0, minute(1)]]);
  for (const v of held) v.sent();
});

test('a WebSocket that did not open is one visit, and none is open', async () => {
  const v = new Visit(true);
  v.to = to({ autoResume: true, state: 'stopped' });
  v.answered(502);
  expect((await flush()).rows).toMatchObject([{ kind: 'websocket', status: 502, answered_by: 'platform', requests: 1 }]);
  expect((await flush()).rows).toEqual([]);
});

test('a visitor who left has no latency', async () => {
  visit(499, {}, false);
  expect((await flush()).rows).toMatchObject([{ status: 499, requests: 1, latency_ms_sum: 0, bucket: [] }]);
});

test('latency: any up to the longest wait lands in a bucket within a tenth of it', async () => {
  for (let ms = 1; ms <= 150_000; ms *= 1.01) {
    const b = latencyBucket(ms);
    expect(b).toBeLessThan(LATENCY_BUCKETS);
    expect(Math.abs(bucketMs(b) - ms) / ms).toBeLessThan(0.0911);
  }
  expect([0, 0.99, 1, 1e12].map(latencyBucket)).toEqual([0, 0, 1, LATENCY_BUCKETS - 1]);
});

test('an app that answers with ever more statuses keeps to its own room, and what is left out is said', async () => {
  for (let vm = 0; vm < 10; vm++) for (let status = 200; status < 300; status++) visit(status, { sbxId: `sbx_${vm}` });
  visit(200, { appAccess: { appId: 'app_b' } });
  expect(requestCountsHeld().counters).toBe(COUNTERS_MAX.app + 1);
  const { rows, usage } = await flush();
  expect(rows).toHaveLength(COUNTERS_MAX.app + 1);
  expect(usage).toEqual([expect.objectContaining({ org_id: 'org_a', app_id: 'app_a', signal: 'requests', reason: 'series', minute: minute(), rows: 1000 - COUNTERS_MAX.app })]);
  // A status it already has is still counted.
  for (let i = 0; i < 600; i++) visit(200 + i % 2);
  expect((await flush()).rows.map((r) => r.requests)).toEqual([300, 300]);
});

test('an organization, and the process, are held to theirs', async () => {
  for (let i = 0; i < 3000; i++) visit(200, { appAccess: { appId: `app_${i}` } });
  expect(requestCountsHeld().counters).toBe(COUNTERS_MAX.org);
  for (let i = 0; i < 30_000; i++) visit(200, { orgId: `org_${i % 20}`, appAccess: { appId: `app_${i}` } });
  expect(requestCountsHeld().counters).toBe(COUNTERS_MAX.process);
  const { rows, usage } = await flush();
  expect(rows).toHaveLength(COUNTERS_MAX.process);
  expect(rows.reduce((n, r) => n + r.requests, 0) + usage.reduce((n, u) => n + u.rows, 0)).toBe(33_000);
});

test('a day has room for so many bytes of an app: then its rows are left out until the next', async () => {
  const was = DAY_MAX_BYTES.app;
  DAY_MAX_BYTES.app = 5_000;
  try {
    for (let i = 0; i < 30; i++) visit(200 + i);
    visit(200, { appAccess: { appId: 'app_b' } });
    const { rows, usage } = await flush();
    expect(JSON.stringify(rows.filter((r) => r.app_id === 'app_a')).length).toBeLessThan(DAY_MAX_BYTES.app);
    const kept = rows.filter((r) => r.app_id === 'app_a').length;
    expect(kept).toBeGreaterThan(5);
    expect(rows.some((r) => r.app_id === 'app_b')).toBe(true);
    expect(usage).toEqual([expect.objectContaining({ app_id: 'app_a', reason: 'app_day', rows: 30 - kept })]);
    setSystemTime(new Date(day + 86_400_000));
    visit(200);
    expect((await flush()).rows).toHaveLength(1);
  } finally { DAY_MAX_BYTES.app = was; }
});

test('what the store\'s writer refuses is counted, said as soon as it takes that, and never held without bound', async () => {
  takes = (kind) => (kind === 'requests' ? 1 : 0);
  visit(200); visit(200); visit(404); visit(404); visit(404);
  expect(await flush()).toEqual({ rows: [expect.objectContaining({ status: 200, requests: 2 })], usage: [] });
  expect(requestCountsHeld()).toMatchObject({ counters: 0, leftOut: 1, armed: true });
  takes = () => Infinity;
  setSystemTime(new Date(day + 60_000));
  expect((await flush()).usage).toEqual([{ org_id: 'org_a', app_id: 'app_a', minute: minute(), signal: 'requests', reason: 'behind', rows: 3, bytes: 0 }]);
  expect(requestCountsHeld()).toMatchObject({ leftOut: 0, armed: false });
  takes = () => 0;
  for (let i = 0; i < 25_000; i++) { visit(200, { orgId: `org_${i}`, appAccess: { appId: `app_${i}` } }); if (i % 10_000 === 0) await flush(); }
  await flush();
  expect(requestCountsHeld()).toMatchObject({ counters: 0, leftOut: 20_000 });
  takes = () => Infinity;
  await flush();
  expect(requestCountsHeld().leftOut).toBe(0);
});

test('refused for long, apps and orgs leave nothing behind', async () => {
  takes = () => 0;
  let n = 0;
  const some = (k: number) => { for (let i = 0; i < k; i++) { visit(200, { orgId: `org_${n}`, appAccess: { appId: `app_${n++}` } }); } };
  for (let round = 0; round < 4; round++) {
    some(30_000);
    expect(requestCountsHeld()).toMatchObject({ counters: COUNTERS_MAX.process, apps: COUNTERS_MAX.process, orgs: COUNTERS_MAX.process });
    await flush();
    expect(requestCountsHeld()).toMatchObject({ counters: 0, apps: 0, orgs: 0, todayApps: 0, todayOrgs: 0, leftOut: 20_000 });
  }
  takes = () => Infinity;
  for (let round = 0; round < 3; round++) { some(20_000); await flush(); }
  expect(requestCountsHeld()).toMatchObject({ todayApps: 50_000, todayOrgs: 50_000 });
});

test('a full flush goes in small turns, one batch at a time, and visits are counted meanwhile', async () => {
  for (let i = 0; i < COUNTERS_MAX.process; i++) visit(200, { orgId: `org_${i % 20}`, appAccess: { appId: `app_${i}` } });
  sent.length = 0;
  let ticks = 0, done = false;
  const tick = () => { ticks++; if (!done) setImmediate(tick); };
  setImmediate(tick);
  const first = flushRequestCounts();
  expect(requestCountsHeld().counters).toBe(0);           // set aside at once
  visit(204);
  const second = flushRequestCounts();                    // waits for the first
  await Promise.all([first, second]); done = true;
  expect(sent.flatMap((s) => s.rows).findIndex((r) => r.status === 204)).toBe(COUNTERS_MAX.process);
  expect(Math.max(...sent.map((s) => s.rows.length))).toBeLessThanOrEqual(250);
  expect(ticks).toBeGreaterThanOrEqual(79);
  expect(sent.flatMap((s) => s.rows).reduce((a, r) => a + r.requests, 0)).toBe(COUNTERS_MAX.process + 1);
});

test('a flush ends however many visits keep coming, and the next one has the rest', async () => {
  const moving = () => { const v = new Visit(); v.to = to(); v.byApp = true; v.sending(); v.answered(200); return v; };
  const all = Array.from({ length: 1000 }, moving);
  let refills = 0, done = false;
  const refill = () => { if (done || refills === 50) return; refills++; for (let i = 0; i < 300; i++) all.push(moving()); setImmediate(refill); };
  setImmediate(refill);
  const first = await flush(); done = true;
  expect(refills).toBeGreaterThan(1);
  expect(refills).toBeLessThan(10);
  all[0]!.bytesOut += 3; all.at(-1)!.bytesOut += 7;
  const rows = [...first.rows, ...(await flush()).rows];
  expect(rows.reduce((n, r) => n + r.requests, 0)).toBe(all.length);
  expect(rows.reduce((n, r) => n + r.bytes_out, 0)).toBe(10);
  for (const v of all) v.sent();
  expect(requestCountsHeld().open).toBe(0);
});

test('more left out than there is room to say of whom: since when is kept until it is taken, and then starts anew', async () => {
  takes = () => 0; marks = false;
  const fill = () => { for (let i = 0; i < 20_000; i++) visit(200, { orgId: `org_${i}`, appAccess: { appId: `app_${i}` } }); };
  fill(); await flush();
  expect(requestCountsHeld()).toMatchObject({ leftOut: 20_000, lostSince: '' });
  setSystemTime(new Date(day + 60_000)); fill(); await flush();
  setSystemTime(new Date(day + 120_000)); fill(); await flush();
  expect(requestCountsHeld()).toMatchObject({ leftOut: 20_000, lostSince: minute(1), armed: true });
  takes = () => Infinity;
  expect((await flush()).usage).toHaveLength(20_000);     // the notes go, the mark is still not taken
  expect(requestCountsHeld()).toMatchObject({ leftOut: 0, lostSince: minute(1), armed: true });
  marks = true;
  await flush();
  expect(lost).toEqual([`requests ${minute(1)}`]);
  expect(requestCountsHeld()).toMatchObject({ lostSince: '', armed: false });
  await flush();
  expect(lost).toHaveLength(1);
});

test('an answer that is still on its way when its app has no room is found again when it has', async () => {
  for (let status = 0; status < COUNTERS_MAX.app; status++) visit(status);
  const v = new Visit();
  v.to = to({ sbxId: 'sbx_2' }); v.byApp = true;
  v.sending(); v.bytesOut = 10; v.answered(200);
  expect(requestCountsHeld().open).toBe(1);
  expect((await flush()).usage).toMatchObject([{ reason: 'series', rows: 1 }]);
  v.bytesOut += 7;
  expect((await flush()).rows).toMatchObject([{ sandbox_id: 'sbx_2', requests: 0, bytes_out: 7 }]);
  v.sent();
});

test('a row is never longer than it is charged for', async () => {
  const v = new Visit();
  v.to = to({ orgId: `org_${'a'.repeat(26)}`, sbxId: `sbx_${'b'.repeat(26)}`, release: 999_999, appAccess: { appId: `app_${'c'.repeat(26)}` } });
  v.bytesIn = v.bytesOut = Number.MAX_SAFE_INTEGER;
  v.answered(503);
  const row = { ...(await flush()).rows[0], kind: 'websocket', requests: 4e9, messages: 4e9, sockets_open: 4e9, open_at: minute(), latency_ms_sum: Number.MAX_SAFE_INTEGER, writer: 'w'.repeat(26), flush: 4e9, row: 20_000, bucket: [], bucket_count: [] };
  expect(JSON.stringify(row).length).toBeLessThan(560);
});
