// The requests of an app, through the real route, a real Postgres and a real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/requests.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { ulid } from 'ulid';
import { latencyBucket } from '../../telemetry/requests';
import { haveStore } from '../../telemetry/testStore';
import type { RequestRow } from '../../telemetry/rows';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { type AppRequests, RANGES, type Range, percentile, stepsOf } from './requests';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60_000, DAY = 1440 * MIN;
const VM = ['sbx_01A', 'sbx_01B'];
let flush = 0;
/** Counted `ago` ms ago: `n` requests that each waited `ms`. */
const row = (app: string, ago: number, n: number, x: Partial<RequestRow> & { ms?: number; writer?: string } = {}) => {
  const { ms = 100, ...rest } = x;
  return {
    org_id: on.orgs[0]!, app_id: app, minute: new Date(Math.floor((Date.now() - ago) / MIN) * MIN).toISOString(), release: 1, sandbox_id: VM[0]!, kind: 'http' as const, answered_by: 'app' as const, status: 200,
    requests: n, bytes_in: 10 * n, bytes_out: 100 * n, bucket: [latencyBucket(ms)], bucket_count: [n], writer: 'w1', flush: ++flush, row: 0, ...rest,
  };
};
const put = (rows: ReturnType<typeof row>[]) => on.store.insert('requests', rows);
const read = async (app: string, params: Record<string, string | number> = {}): Promise<AppRequests> => {
  const r = await on.get(`${app}/requests`, params);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const busy = (r: AppRequests) => r.points.filter((p) => p.requests);

test('whole steps up to now, and percentiles within 9.1 %', () => {
  for (const range of Object.keys(RANGES) as Range[]) {
    const now = 1_700_000_123, { step, from, count } = stepsOf(range, now);
    expect([range, count >= 60 && count <= 168, from % step, from + count * step > now, from + (count - 1) * step <= now]).toEqual([range, true, 0, true, true]);
  }
  const waited = new Map<number, number>();
  for (let ms = 1; ms <= 10_000; ms++) waited.set(latencyBucket(ms), (waited.get(latencyBucket(ms)) ?? 0) + 1);
  for (const [part, ms] of [[0.5, 5_000], [0.95, 9_500], [0.99, 9_900]] as const) expect(Math.abs(percentile(waited, part)! / ms - 1)).toBeLessThan(0.0915);
  expect(percentile(new Map(), 0.5)).toBeNull();
  // The one number of a wait alone, from 1 ms on and at both ends of each bucket.
  const ends = Array.from({ length: 60 }, (_, i) => [2 ** (i / 4), 2 ** ((i + 1) / 4) * 0.999999]).flat();
  for (const ms of [...ends, ...Array.from({ length: 200 }, (_, i) => 1 + i / 10)]) expect([ms, Math.abs(percentile(new Map([[latencyBucket(ms), 1]]), 0.5)! / ms - 1) <= 0.091]).toEqual([ms, true]);
});

storeTest('known traffic gives known numbers, and a row sent twice counts once', async () => {
  const app = await on.app();
  const rows = [
    row(app, 10 * MIN, 100, { ms: 40 }), row(app, 10 * MIN, 5, { status: 302, ms: 40 }), row(app, 10 * MIN, 4, { status: 404, ms: 40 }), row(app, 10 * MIN, 3, { status: 500, ms: 900 }),
    row(app, 10 * MIN, 2, { status: 502, answered_by: 'platform', ms: 900 }), row(app, 10 * MIN, 1, { status: 499, answered_by: 'platform', bucket: [], bucket_count: [] }),
    // The app's own 503 is not a VM that did not answer.
    row(app, 10 * MIN, 6, { status: 503, ms: 900 }),
    row(app, 5 * MIN, 7, { kind: 'wake', ms: 9_000 }), row(app, 5 * MIN, 8, { kind: 'static', sandbox_id: '', ms: 3 }),
    row(app, 5 * MIN, 9, { kind: 'websocket', status: 101, bytes_in: 1_000, bytes_out: 2_000, bucket: [], bucket_count: [] }),
  ];
  await put(rows);
  await put(rows);
  const r = await read(app), [a, b] = busy(r);
  expect([r.step_s, r.points.length, busy(r).length]).toEqual([60, 60, 2]);
  expect(a).toMatchObject({ requests: 121, s2: 100, s3: 5, s4: 5, s5: 9, no_answer: 2, wakes: 0, bytes_in: 1210, bytes_out: 12100 });
  expect(Math.abs(a!.p50_ms! / 40 - 1)).toBeLessThan(0.0915);
  expect(Math.abs(a!.p95_ms! / 900 - 1)).toBeLessThan(0.0915);
  expect(b).toMatchObject({ requests: 15, s2: 15, wakes: 7, bytes_in: 1150, bytes_out: 3500 });
  // The seven that woke it are in no latency.
  expect(b!.p99_ms!).toBeLessThan(4);
  expect(r.total).toMatchObject({ requests: 136, errors: 11 });
  expect(r.points[0]).toMatchObject({ requests: 0, p50_ms: null, bytes_out: 0 });
  expect([r.capped, r.missing, r.releases]).toEqual([[], [], []]);
});

storeTest('two processes that count at once add up, and every range holds what is in it', async () => {
  const app = await on.app();
  await put([row(app, 2 * MIN, 1), row(app, 2 * MIN, 1, { writer: 'w2' }), row(app, 3 * 60 * MIN, 1), row(app, 20 * 60 * MIN, 1), row(app, 6 * DAY, 1), row(app, 29 * DAY, 1)]);
  for (const [range, n] of [['1h', 2], ['6h', 3], ['24h', 4], ['7d', 5], ['30d', 6]] as const) expect([range, (await read(app, { range })).total.requests]).toEqual([range, n]);
});

storeTest('by VM and by release', async () => {
  const app = await on.app();
  await put([row(app, MIN, 1), row(app, MIN, 2, { sandbox_id: VM[1], release: 2 }), row(app, MIN, 4, { sandbox_id: VM[1], release: 3 })]);
  const n = async (p: Record<string, string | number>) => (await read(app, p)).total.requests;
  expect([await n({}), await n({ vm: VM[0]! }), await n({ vm: VM[1]! }), await n({ release: 2 }), await n({ vm: VM[0]!, release: 2 })]).toEqual([7, 1, 6, 2, 0]);
});

storeTest('what was served and not counted is said, not shown as a dip', async () => {
  const app = await on.app(), now = Date.now(), m = (ago: number) => Math.floor((now - ago) / MIN) * MIN;
  const usage = (ago: number, reason: string, rows: number) => ({ org_id: on.orgs[0]!, app_id: app, minute: new Date(m(ago)).toISOString(), signal: 'requests' as const, reason, rows, bytes: 0, writer: 'w1', flush: ++flush, row: 0 });
  // The last: more bytes of visits that were counted.
  const rows = [usage(20 * MIN, 'behind', 30), usage(10 * MIN, 'series', 12), usage(10 * MIN, 'stored', 999), { ...usage(15 * MIN, 'app_day', 0), bytes: 9 }];
  await on.store.insert('usage', rows);
  await on.store.insert('usage', rows);
  const iso = (ms: number) => new Date(ms).toISOString(), some = await read(app);
  expect(some.capped).toEqual([{ since: iso(m(20 * MIN)), until: iso(m(20 * MIN) + MIN), requests: 30 }, { since: iso(m(10 * MIN)), until: iso(m(10 * MIN) + MIN), requests: 12 }]);
  // The steps in between are zeros too, and those are true.
  expect(some.missing).toEqual([{ since: iso(m(20 * MIN)), until: iso(m(20 * MIN) + MIN) }, { since: iso(m(10 * MIN)), until: iso(m(10 * MIN) + MIN) }]);
  expect(some.total.requests).toBe(0);
  await on.store.insert('usage', [usage(2 * MIN, 'app_day', 5)]);
  // Over the day's limit it goes on until the day ends, and another day is a time of its own.
  const ends = Math.floor(m(2 * MIN) / DAY) * DAY + DAY, before = Math.floor(now / DAY) * DAY - 3 * DAY + 5 * 60 * MIN;
  expect((await read(app)).capped.at(-1)).toEqual({ since: iso(m(2 * MIN)), until: iso(ends), requests: 5 });
  await on.store.insert('usage', [{ ...usage(0, 'org_day', 7), minute: iso(before) }]);
  expect((await read(app, { range: '7d' })).capped[0]).toEqual({ since: iso(before), until: iso(Math.floor(before / DAY) * DAY + DAY), requests: 7 });
});

storeTest('two losses hours apart in one step are two times, unless a limit of the day joins them', async () => {
  const app = await on.app(), day = Math.floor(Date.now() / DAY) * DAY - 10 * DAY, HOUR = 60 * MIN, iso = (ms: number) => new Date(ms).toISOString();
  const lost = (ms: number, rows: number, reason = 'behind') => ({ org_id: on.orgs[0]!, app_id: app, minute: iso(ms), signal: 'requests' as const, reason, rows, bytes: 0, writer: 'w1', flush: ++flush, row: 0 });
  const minute = (ms: number) => ({ since: iso(ms), until: iso(ms + MIN) });
  await on.store.insert('usage', [lost(day + HOUR, 3), lost(day + 5 * HOUR, 4), lost(day + DAY + HOUR, 5, 'app_day'), lost(day + DAY + 5 * HOUR, 6)]);
  const r = await read(app, { range: '30d' });
  expect(r.step_s).toBe(6 * 3600);
  expect(r.missing).toEqual([day + HOUR, day + 5 * HOUR, day + DAY + HOUR, day + DAY + 5 * HOUR].map(minute));
  expect(r.capped).toEqual([{ ...minute(day + HOUR), requests: 3 }, { ...minute(day + 5 * HOUR), requests: 4 }, { since: iso(day + DAY + HOUR), until: iso(day + 2 * DAY), requests: 11 }]);
});

storeTest('the releases that went live in this time, and not those that never served', async () => {
  const app = await on.app();
  const release = async (seq: number, status: string, ago: number, switched: string) => {
    const id = `dpl_${ulid()}`;
    await pg`INSERT INTO app_deployments (id, org_id, app_id, seq, status, source, finished_at, steps) VALUES (${id}, ${on.orgs[0]!}, ${app}, ${seq}, ${status}, ${pg.json({ kind: 'image', image: 'web:1' })}, ${new Date(Date.now() - ago)}, ${pg.json([{ name: 'switch', status: switched }] as any)})`;
    return id;
  };
  await release(1, 'superseded', 2 * DAY, 'done');
  const two = await release(2, 'superseded', 30 * MIN, 'done');
  await release(3, 'superseded', 25 * MIN, 'skipped');
  await release(4, 'failed', 20 * MIN, 'done');
  const five = await release(5, 'live', 10 * MIN, 'done');
  expect((await read(app)).releases.map((r) => [r.number, r.id])).toEqual([[2, two], [5, five]]);
  expect((await read(app, { range: '7d' })).releases.map((r) => r.number)).toEqual([1, 2, 5]);
});

storeTest('another organization sees nothing, what it cannot read it refuses, and a store that is away says so', async () => {
  const [, theirs] = on.orgs as [string, string], app = await on.app(), was = process.env.PT_TELEMETRY_READ_URL;
  await put([row(app, MIN, 5), { ...row(app, MIN, 50), org_id: theirs }]);
  expect((await read(app)).total.requests).toBe(5);
  expect((await on.get(`${app}/requests`, {}, theirs)).status).toBe(404);
  for (const p of [{ range: '2h' }, { ranges: '1h' }, { vm: 'x' }, { release: 0 }] as Record<string, string | number>[]) expect([p, (await on.get(`${app}/requests`, p)).status]).toEqual([p, 400]);
  try {
    process.env.PT_TELEMETRY_READ_URL = 'http://r:r@127.0.0.1:1/telemetry';
    expect((await on.get(`${app}/requests`)).body.code).toBe('telemetry_unavailable');
    delete process.env.PT_TELEMETRY_READ_URL;
    expect((await on.get(`${app}/requests`)).body.code).toBe('telemetry_off');
  } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});
