// The rows the store gets of what an app's VMs use: apps deployed over the real
// routes, looked at by the real monitor, on a real Postgres (apps/testRig.ts).
// With a store to test against (testStore.ts) they go through it too.
// Run: bun test src/telemetry/samples.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';

const offered: any[] = [];
let on = true;
const realStore = { ...(await import('./store')) };
mock.module('./store', () => ({ ...realStore, telemetryOn: () => on }));
mock.module('./client', () => ({ offer: (kind: string, rows: any[]) => { if (kind === 'samples') offered.push(...rows); return rows.length; } }));
let reads = 0;
const realSandboxes = { ...(await import('../api/sandboxes')) };
// The monitor asks this of each VM it read, so with one VM it counts the reads.
mock.module('../api/sandboxes', () => ({ ...realSandboxes, liveUtil: (s: any) => { reads++; return realSandboxes.liveUtil(s); } }));
const { storeTest, testStore } = await import('./testStore');
const { Rig } = await import('../apps/testRig');
const { offerSamples } = await import('./samples');

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let monitorPass: typeof import('../apps/monitor').monitorPass;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('../apps/worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('../apps/monitor'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });
beforeEach(() => { on = true; });

const MIB = 2 ** 20, START = Math.floor(Date.now() / 60_000) * 60_000;
let minutes = 0;
/** What the monitor hands over of these apps in a minute of its own, looking every 10 s as it does. */
async function aMinute(...apps: string[]) {
  const from = START + ++minutes * 60_000;
  offered.length = 0;
  for (let s = 0; s < 60; s += 10) await monitorPass(new Date(from + s * 1000));
  return { minute: new Date(from).toISOString(), rows: offered.filter((r) => apps.includes(r.app_id)).sort((a, b) => (a.sandbox_id < b.sandbox_id ? -1 : 1)) };
}
const says = (vm: string, what: { res?: object; vmDisk?: object }) => {
  const at = new Date().toISOString();
  return pg`UPDATE sandboxes SET metadata = (COALESCE(metadata, '{}') - 'res' - 'vmDisk') || ${pg.json(Object.fromEntries(Object.entries(what).map(([k, v]) => [k, { ...v, at }])) as any)} WHERE id = ${vm}`;
};
const live = async (n = 1) => {
  const a = await rig.create('web:1', 'v1'), d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  if (n > 1) await pg`UPDATE apps SET replicas = ${n} WHERE id = ${a.id}`;
  const vms = await rig.until(`${n} healthy VMs`, async () => { await monitorPass(); const v = (await rig.call('GET', `/${a.id}`)).body.vms; return v.length === n && v.every((x: any) => x.state === 'running' && x.health === 'healthy') && v.map((x: any) => x.id).sort(); }) as string[];
  return { ...a, vms };
};

dbTest('each VM is a row a minute, under its release, with what its host said of it and null for what it did not', async () => {
  const a = await live(3), [one, two, three] = a.vms;
  await says(one!, { res: { cpuPct: 12.5, memCurrentBytes: 100 * MIB, memLimitBytes: 512 * MIB }, vmDisk: { totalBytes: 1000 * MIB, availBytes: 400 * MIB, usedPct: 60 } });
  await says(two!, { vmDisk: { totalBytes: 1000 * MIB, availBytes: 900 * MIB, usedPct: 10 } });
  await says(three!, { res: { cpuPct: 0 } });
  const { minute, rows } = await aMinute(a.id), of = { org_id: rig.org, app_id: a.id, minute, release: 1 };
  const nothing = { cpu_pct: null, mem_mb: null, mem_limit_mb: null, disk_used_mb: null, disk_total_mb: null };
  expect(rows).toEqual([
    { ...of, sandbox_id: one, cpu_pct: 12.5, mem_mb: 100, mem_limit_mb: 512, disk_used_mb: 600, disk_total_mb: 1000 },
    { ...of, ...nothing, sandbox_id: two, disk_used_mb: 100, disk_total_mb: 1000 },
    { ...of, ...nothing, sandbox_id: three, cpu_pct: 0 },
  ]);
  // One that only says how full its disk is adds nothing to the chart that is kept without a store.
  for (const vm of [one!, three!]) await pg`UPDATE sandboxes SET metadata = metadata - 'res' WHERE id = ${vm}`;
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  expect((await aMinute(a.id)).rows.map((r) => r.sandbox_id)).toEqual([one, two]);
  expect((await pg`SELECT metrics FROM app_runtime WHERE app_id = ${a.id}`)[0]!.metrics).toEqual([]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('nothing is said of a VM that is stopped or whose host went quiet, nor without a store; the chart of today stays', async () => {
  const a = await live(), vm = a.vms[0]!, res = { cpuPct: 1, memCurrentBytes: MIB, memLimitBytes: 512 * MIB };
  await says(vm, { res });
  expect((await aMinute(a.id)).rows).toHaveLength(1);
  await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ res: { ...res, at: new Date(Date.now() - 600_000).toISOString() } })} WHERE id = ${vm}`;
  expect((await aMinute(a.id)).rows).toEqual([]);
  await says(vm, { res });
  on = false;
  await pg`UPDATE app_runtime SET metrics = '[]' WHERE app_id = ${a.id}`;
  expect((await aMinute(a.id)).rows).toEqual([]);
  expect((await pg`SELECT metrics FROM app_runtime WHERE app_id = ${a.id}`)[0]!.metrics).toMatchObject([{ cpu_pct: 1, mem_mb: 1, vms: 1 }]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('the VMs of an app are read once a minute, with a store as without one, whenever in the minute the last time was', async () => {
  const a = await live(), vm = a.vms[0]!;
  const threeMinutes = async () => {
    const from = START + (minutes += 4) * 60_000;
    await says(vm, { res: { cpuPct: 1, memCurrentBytes: MIB, memLimitBytes: 512 * MIB } });
    await pg`UPDATE app_runtime SET metrics = ${pg.json([{ t: from / 1000 - 2, cpu_pct: 1, mem_mb: 1, vms: 1, mem_limit_mb: 512 }] as any)} WHERE app_id = ${a.id}`;
    offered.length = reads = 0;
    for (let s = 5; s < 180; s += 10) await monitorPass(new Date(from + s * 1000));
    return { reads, stored: offered.filter((r) => r.app_id === a.id).map((r) => (Date.parse(r.minute) - from) / 60_000), kept: (await pg`SELECT metrics FROM app_runtime WHERE app_id = ${a.id}`)[0]!.metrics.slice(1).map((p: any) => p.t - from / 1000) };
  };
  expect(await threeMinutes()).toEqual({ reads: 3, stored: [0, 1, 2], kept: [5, 65, 125] });
  on = false;
  expect(await threeMinutes()).toEqual({ reads: 3, stored: [], kept: [5, 65, 125] });
  await rig.call('DELETE', `/${a.id}`);
});

const used = (id: string, x: object = {}) => ({ id, cpu_pct: 1, mem_used_mb: 1, mem_limit_mb: 2, disk_used_mb: 3, disk_avail_bytes: MIB, ...x });
const rowsOf = (org: string, app: string, now: Date, vms: any[]) => { offered.length = 0; offerSamples({ orgId: org, id: app }, 4, now, vms); return [...offered]; };

test('a number no column holds, which a VM can make up, is left out', () => {
  const rows = rowsOf('org_a', 'app_a', new Date(START), [used('sbx_a', { disk_used_mb: -5 }), used('sbx_b', { disk_used_mb: 2 ** 40, disk_avail_bytes: 2 ** 70 }), used('sbx_c', { disk_used_mb: 2 ** 32 - 1 }), used('sbx_d', { cpu_pct: -1, mem_used_mb: NaN })]);
  expect(rows.map((r) => [r.cpu_pct, r.mem_mb, r.disk_used_mb, r.disk_total_mb])).toEqual([[1, 1, null, null], [1, 1, null, null], [1, 1, 2 ** 32 - 1, null], [null, null, 3, 4]]);
});

storeTest('the store takes them all, and of a minute handed over twice it shows one', async () => {
  const store = await testStore();
  try {
    const now = new Date(START), vms = [used('sbx_a', { cpu_pct: 33.25 }), used('sbx_b', { disk_used_mb: 2 ** 40 })];
    await store.insert('samples', rowsOf('org_a', 'app_a', now, vms));
    await store.insert('samples', rowsOf('org_a', 'app_a', new Date(START + 30_000), vms));
    const seen = await store.rows(`SELECT sandbox_id, release, cpu_pct, disk_used_mb, net_in_bytes, egress_hour_bytes FROM app_vm_samples FINAL WHERE org_id = 'org_a' ORDER BY sandbox_id`);
    expect(seen.map((r) => Object.values(r))).toEqual([['sbx_a', 4, 33.25, 3, null, null], ['sbx_b', 4, 1, null, null, null]]);
  } finally { await store.stop(); }
});
