// CPU, memory and disk of an app, through the real route, a real Postgres and a
// real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/metrics.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { haveStore } from '../../telemetry/testStore';
import type { SampleRow } from '../../telemetry/rows';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { DISK_MS, type AppMetrics } from './metrics';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60, HOUR = 60 * MIN, DAY = 24 * HOUR;
const VM = ['sbx_01A', 'sbx_01B', 'sbx_01C'];
const now = () => Math.floor(Date.now() / 1000);
const row = (app: string, t: number, vm: number, x: Partial<SampleRow> = {}): SampleRow => ({ org_id: on.orgs[0]!, app_id: app, minute: new Date(Math.floor(t / MIN) * MIN * 1000).toISOString(), sandbox_id: VM[vm]!, release: 1, ...x });
const put = (rows: SampleRow[]) => on.store.insert('samples', rows);
const read = async (app: string, params: Record<string, string> = {}, org?: string): Promise<AppMetrics> => {
  const r = await on.get(`${app}/metrics`, params, org);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
/** What the app itself keeps, with no store. */
const keep = (app: string, points: object[]) => pg`INSERT INTO app_runtime (app_id, metrics) VALUES (${app}, ${pg.json(points as any)}) ON CONFLICT (app_id) DO UPDATE SET metrics = excluded.metrics`;
const uses = (cpu_pct: number | null, mem_mb: number | null, disk_used_mb: number | null) => ({ cpu_pct, mem_mb, mem_limit_mb: mem_mb === null ? null : 512, disk_used_mb, disk_total_mb: disk_used_mb === null ? null : 1000 });

storeTest('of several VMs: CPU on average, memory added up, the fullest disk; by the minute first, then by the step', async () => {
  // Two minutes of one step of 5 minutes, 2 hours ago.
  const app = await on.app(), t = Math.floor((now() - 2 * HOUR) / 300) * 300;
  const rows = [
    row(app, t, 0, uses(10, 100, 400)), row(app, t, 1, uses(50, 300, 700)),
    row(app, t + MIN, 0, uses(90, 200, 500)), row(app, t + MIN, 1, { ...uses(null, null, 900), disk_total_mb: 2000 }),
  ];
  await put(rows);
  await put(rows);
  const r = await read(app, { range: '6h' });
  // CPU: (30 + 90) / 2, not (10 + 50 + 90) / 3. Memory: (400 of 1024 + 200 of 512) / 2. Disk: 70 % is fuller than 900 of 2000.
  expect(r).toEqual({ points: [{ t, cpu_pct: 60, mem_mb: 300, vms: 2, mem_limit_mb: 768, disk_used_mb: 700, disk_limit_mb: 1000 }], step_s: 300, disk_unavailable: false, mem_limit_mb: null, vms: 0 });
  expect((await read(app, { range: '6h', vm: VM[1]! })).points).toEqual([{ t, cpu_pct: 50, mem_mb: 300, vms: 1, mem_limit_mb: 512, disk_used_mb: 700, disk_limit_mb: 1000 }]);
  expect((await read(app, { range: '6h', vm: VM[2]! })).points).toEqual([]);
});

storeTest('in the minute a release takes over, its VMs count and not those it replaces as well', async () => {
  const app = await on.app(), t = Math.floor((now() - 2 * HOUR) / 300) * 300;
  await put([row(app, t, 0, uses(10, 100, 1)), row(app, t, 1, { ...uses(30, 150, 2), release: 2 }), row(app, t, 2, { ...uses(50, 150, 1), release: 2 })]);
  expect((await read(app, { range: '6h' })).points).toEqual([{ t, cpu_pct: 40, mem_mb: 300, vms: 2, mem_limit_mb: 1024, disk_used_mb: 2, disk_limit_mb: 1000 }]);
});

storeTest('what no VM said is null and not zero, and a time without a sample has no point', async () => {
  const app = await on.app(), t = Math.floor((now() - 3 * HOUR) / 300) * 300;
  await put([row(app, t, 0, uses(null, null, 5)), row(app, t + HOUR, 0, uses(0, null, null)), row(app, t + 2 * HOUR, 0, { ...uses(1, 50, null), mem_limit_mb: null, disk_used_mb: 7 })]);
  const none = { cpu_pct: null, mem_mb: null, vms: 0, mem_limit_mb: null, disk_used_mb: null, disk_limit_mb: null };
  expect((await read(app, { range: '6h' })).points).toEqual([
    { ...none, t, disk_used_mb: 5, disk_limit_mb: 1000 }, { ...none, t: t + HOUR, cpu_pct: 0 }, { ...none, t: t + 2 * HOUR, cpu_pct: 1, mem_mb: 50, vms: 1 },
  ]);
});

storeTest('every range holds what is in it, one VM\'s hour too, and nothing older than what is kept', async () => {
  const app = await on.app(), n = now();
  const at = [2 * MIN, 3 * HOUR, 20 * HOUR, 6 * DAY, 29 * DAY, 33 * DAY].map((ago) => n - ago);
  await put(at.map((t) => row(app, t, 0, uses(1, 1, 1))));
  for (const [range, count, step] of [['1h', 1, 60], ['6h', 2, 300], ['24h', 3, 900], ['7d', 4, 3600], ['30d', 5, 21600]] as const) {
    const r = await read(app, { range, vm: VM[0]! }), steps = new Set(at.slice(0, count).map((t) => Math.floor(t / step) * step));
    expect([range, r.points.map((p) => p.t), r.step_s]).toEqual([range, [...steps].reverse(), step]);
  }
});

storeTest('the last hour and day are the app\'s own, as without a store, with the disks beside them, or word that they could not be read', async () => {
  const app = await on.app(), n = now(), kept = [{ t: n - 5 * MIN, cpu_pct: 1.5, mem_mb: 10, vms: 1, mem_limit_mb: 512 }, { t: n - 2 * MIN, cpu_pct: 2, mem_mb: 11 }];
  await keep(app, kept);
  await put([row(app, n - 5 * MIN, 0, uses(99, 99, 250))]);
  const no = { disk_used_mb: null, disk_limit_mb: null }, of = (d0: object, disk_unavailable = false) => ({ points: [{ ...kept[0], ...d0 }, { ...kept[1], ...no }], step_s: 60, disk_unavailable, mem_limit_mb: null, vms: 0 }) as AppMetrics;
  expect(await read(app)).toEqual(of({ disk_used_mb: 250, disk_limit_mb: 1000 }));
  expect((await read(app, { range: '24h' })).points[0]).toMatchObject({ cpu_pct: 1.5, disk_used_mb: 250 });
  // A disk is read in the step it is shown in, or not at all.
  const other = await on.app();
  await keep(other, [{ t: n - 31 * MIN, cpu_pct: 1, mem_mb: 1 }, { t: n - 5 * MIN, cpu_pct: 1, mem_mb: 1 }, { t: n - 4 * MIN, cpu_pct: 1, mem_mb: 1 }]);
  await put([row(other, n - 31 * MIN, 0, uses(1, 1, 100)), row(other, n - 5 * MIN, 0, uses(1, 1, 200))]);
  expect((await read(other)).points.map((p) => p.disk_used_mb)).toEqual([100, 200, null]);
  // A store that is slow, or fails, costs the disks and little time, and the answer says so; none at all never knew.
  await on.through(() => Bun.sleep(20_000), async () => { const t0 = Date.now(); expect(await read(app)).toEqual(of(no, true)); expect(Date.now() - t0).toBeLessThan(DISK_MS + 1_000); });
  await on.through(() => Observed.tooBroad('reads'), async () => expect(await read(app)).toEqual(of(no, true)));
  const was = process.env.PT_TELEMETRY_READ_URL;
  try { delete process.env.PT_TELEMETRY_READ_URL; expect(await read(app)).toEqual(of(no)); }
  finally { process.env.PT_TELEMETRY_READ_URL = was; }
});

storeTest('another organization sees nothing of it: not the app, nor its samples under the same id', async () => {
  const app = await on.app(), theirs = on.orgs[1]!, other = await on.app(theirs), t = now() - 2 * HOUR;
  await put([row(app, t, 0, uses(1, 1, 1)), row(other, t, 0, uses(2, 2, 2))]); // the last under our organization, with their app's id
  expect((await on.get(`${app}/metrics`, { range: '6h' }, theirs)).status).toBe(404);
  expect((await read(other, { range: '6h' }, theirs)).points).toEqual([]);
  expect((await read(other, { range: '6h', vm: VM[0]! }, theirs)).points).toEqual([]);
});

storeTest('longer times need the store: refused without one, 503 while it is away', async () => {
  const app = await on.app(), was = process.env.PT_TELEMETRY_READ_URL;
  const ask = async (p: Record<string, string>) => { const r = await on.get(`${app}/metrics`, p); return [r.status, r.body.code]; };
  for (const p of [{ range: '2h' }, { range: 'toString' }, { vm: 'x' }, { range: '7d', vm: 'app_1' }] as Record<string, string>[]) expect(await ask(p)).toEqual([400, 'bad_request']);
  try {
    process.env.PT_TELEMETRY_READ_URL = 'http://r:r@127.0.0.1:1/telemetry';
    for (const p of [{ range: '7d' }, { vm: VM[0]! }] as Record<string, string>[]) expect(await ask(p)).toEqual([503, 'telemetry_unavailable']);
    expect((await on.get(`${app}/metrics`)).status).toBe(200);
    delete process.env.PT_TELEMETRY_READ_URL;
    for (const p of [{ range: '6h' }, { range: '30d' }, { vm: VM[0]! }] as Record<string, string>[]) expect(await ask(p)).toEqual([400, 'bad_request']);
    expect((await on.get(`${app}/metrics`, { range: '30d' })).body.error).toBe('range must be 1h or 24h');
  } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});
