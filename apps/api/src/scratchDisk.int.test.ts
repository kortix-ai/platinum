// Scratch disks (scratchDisk.ts, migration 0159) against real rows: what a
// host's report does to the row and the bill, where a boot moves it, what a
// host under pressure may evict, and that the volume meter settles it at the
// scratch price.
//
// Run:
//   DATABASE_URL=... bun test src/scratchDisk.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, SCRATCH_KEEP_STOPPED_MS } from './config';
import { objectStorageForFile } from './test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const ACTOR = 'scratchDisk.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', H1 = '', H2 = '';
const SBX: string[] = [];
const RUN = `${process.pid}${Date.now().toString(36)}`.toUpperCase().replace(/[^A-Z0-9]/g, '');
const CFG_KEYS = [K.BILL_VOLUMES, K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.SCRATCH_PRICE, K.ORG_OVERRIDES,
                  K.VOL_ROOT_VOLUME, K.SCRATCH_DISK] as const;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string }> = [];
const GIB = 1024 ** 3;
const HOUR = 3_600_000;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  H1 = await makeHost(pg, { state: 'ready' });
  H2 = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_scratch_disks WHERE org_id = ${ORG}`;
  for (const id of SBX) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${H1}, ${H2})`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by})`;
  }
  await loadConfig();
  await pg.end();
});

let n = 0;
/** A sandbox (state, stopped_at) with a scratch row on `host`. */
async function sandboxWithScratch(opts: { host: string; state?: string; stoppedAt?: Date | null; scratchState?: string; sizeGb?: number }): Promise<string> {
  const id = `sbx_SCR${RUN}${n++}`;
  SBX.push(id);
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime, stopped_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${opts.host}, ${opts.state ?? 'running'}, 1, 512, 2, now(), 'microvm', ${opts.stoppedAt ?? null})`;
  await pg!`INSERT INTO sandbox_scratch_disks (id, org_id, size_gb, host_id, state)
            VALUES (${id}, ${ORG}, ${opts.sizeGb ?? 100}, ${opts.host}, ${opts.scratchState ?? 'pending'})`;
  return id;
}
const row = async (id: string) => (await pg!`SELECT state, host_id, allocated_bytes::bigint AS b FROM sandbox_scratch_disks WHERE id = ${id}` as any[])[0];
const openInterval = async (id: string) => (await pg!`SELECT resource_kind, billable_bytes::bigint AS b FROM volume_billing_intervals
                                                     WHERE source_kind = 'sandbox_scratch_disks' AND resource_id = ${id} AND ended_at IS NULL` as any[])[0];

async function meterOn(): Promise<void> {
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await loadConfig();
}

dbTest('a reported file is present and billed on its allocated bytes; one no longer reported is evicted and stops billing', async () => {
  const { reconcileScratchReport } = await import('./scratchDisk');
  await meterOn();
  const id = await sandboxWithScratch({ host: H1 });
  expect(await openInterval(id)).toBeUndefined();   // pending bills nothing

  const drop = await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 3 * GIB, sizeBytes: 100 * GIB }], new Set([id]));
  expect(drop).toEqual([]);
  expect(await row(id)).toMatchObject({ state: 'present', host_id: H1 });
  expect(Number((await row(id)).b)).toBe(3 * GIB);
  const iv = await openInterval(id);
  expect(iv.resource_kind).toBe('scratch');
  expect(Number(iv.b)).toBe(3 * GIB);

  // A big change re-opens the interval at once; billed bytes are whole GiB, rounded up.
  await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 50 * GIB - 7, sizeBytes: 100 * GIB }], new Set([id]));
  expect(Number((await openInterval(id)).b)).toBe(50 * GIB);
  const intervals = async () => Number((await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals
                                                   WHERE source_kind = 'sandbox_scratch_disks' AND resource_id = ${id}`)[0].n);
  const n0 = await intervals();
  // Reports every 30 s, each a different byte count: nothing is written while
  // the billed figure is unchanged, or moves less than 10% within 15 minutes.
  for (const b of [50 * GIB - 1, 50 * GIB - 4096, 50 * GIB + 1, 52.3 * GIB]) {
    await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: b, sizeBytes: 100 * GIB }], new Set([id]));
  }
  expect(await intervals()).toBe(n0);
  expect(Number((await openInterval(id)).b)).toBe(50 * GIB);
  // 15 minutes on, the small change is recorded.
  await pg!`UPDATE sandbox_scratch_disks SET updated_at = now() - interval '16 minutes' WHERE id = ${id}`;
  await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 52.3 * GIB, sizeBytes: 100 * GIB }], new Set([id]));
  expect(Number((await openInterval(id)).b)).toBe(53 * GIB);
  // reported_at moves on every report without touching the billing interval.
  const n1 = await intervals();
  await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 52.3 * GIB, sizeBytes: 100 * GIB }], new Set([id]));
  expect(await intervals()).toBe(n1);

  // The host's complete listing no longer has it (evicted under pressure, or lost).
  await reconcileScratchReport(H1, [], new Set());
  expect((await row(id)).state).toBe('evicted');
  expect(await openInterval(id)).toBeUndefined();
});

dbTest('a host that still holds the file re-adopts an evicted row while the sandbox lives there', async () => {
  const { reconcileScratchReport } = await import('./scratchDisk');
  await meterOn();
  const id = await sandboxWithScratch({ host: H1, state: 'running', scratchState: 'evicted' });
  const drop = await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 2 * GIB, sizeBytes: 10 * GIB }], new Set([id]));
  expect(drop).toEqual([]);
  expect(await row(id)).toMatchObject({ state: 'present', host_id: H1 });
  expect(Number((await openInterval(id)).b)).toBe(2 * GIB);
  // A stopped (not yet expired) sandbox's kept file is re-adopted too, not dropped.
  const kept = await sandboxWithScratch({ host: H1, state: 'stopped', stoppedAt: new Date(Date.now() - HOUR), scratchState: 'evicted' });
  expect(await reconcileScratchReport(H1, [{ sandboxId: kept, allocatedBytes: GIB, sizeBytes: 10 * GIB }], new Set([id]))).toEqual([]);
  expect((await row(kept)).state).toBe('present');
});

dbTest('a file is dropped when its sandbox is deleted, when it lives on another host, and after 7 days stopped; never while the host runs it', async () => {
  const { reconcileScratchReport } = await import('./scratchDisk');
  const deleted = await sandboxWithScratch({ host: H1, state: 'stopped', scratchState: 'present' });
  await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${deleted}`;
  const moved = await sandboxWithScratch({ host: H2, state: 'stopped', scratchState: 'present' });
  const old = await sandboxWithScratch({ host: H1, state: 'stopped', stoppedAt: new Date(Date.now() - SCRATCH_KEEP_STOPPED_MS - HOUR), scratchState: 'present' });
  const fresh = await sandboxWithScratch({ host: H1, state: 'stopped', stoppedAt: new Date(Date.now() - HOUR), scratchState: 'present' });
  const running = await sandboxWithScratch({ host: H2, state: 'running', scratchState: 'present' });
  const unknown = `sbx_NOROW${RUN}`;

  const report = [deleted, moved, old, fresh, running, unknown].map((sandboxId) => ({ sandboxId, allocatedBytes: GIB, sizeBytes: 100 * GIB }));
  // H1 reports all of them, and says it runs `running` (whose row says H2).
  const drop = await reconcileScratchReport(H1, report, new Set([running]));
  expect(new Set(drop)).toEqual(new Set([deleted, moved, old, unknown].slice(0, 5)));
  expect((await row(deleted)).state).toBe('deleted');
  expect((await row(moved)).state).toBe('present');      // H2's row, untouched by H1's report
  expect((await row(old)).state).toBe('evicted');
  expect((await row(fresh)).state).toBe('present');
  expect(drop).not.toContain(running);
  expect(drop).not.toContain(fresh);
});

dbTest('a boot moves the row to its host: elsewhere it starts empty (pending), on the same host it keeps its state', async () => {
  const { scratchForCommand } = await import('./scratchDisk');
  const id = await sandboxWithScratch({ host: H1, state: 'stopped', scratchState: 'present', sizeGb: 64 });
  await pg!`UPDATE sandbox_scratch_disks SET allocated_bytes = ${GIB} WHERE id = ${id}`;
  expect(await scratchForCommand((await import("./db/client")).db, id, H1)).toEqual({ sizeGb: 64 });
  expect(await row(id)).toMatchObject({ state: 'present', host_id: H1 });
  expect(await scratchForCommand((await import("./db/client")).db, id, H2)).toEqual({ sizeGb: 64 });
  expect(await row(id)).toMatchObject({ state: 'pending', host_id: H2 });
  expect(Number((await row(id)).b)).toBe(0);
  // A deleted sandbox's row carries nothing.
  await pg!`UPDATE sandbox_scratch_disks SET state = 'deleted' WHERE id = ${id}`;
  expect(await scratchForCommand((await import("./db/client")).db, id, H1)).toBeNull();
});

dbTest('a host under pressure may evict only stopped sandboxes, oldest stop first', async () => {
  const { evictableScratch, markScratchEvicted } = await import('./scratchDisk');
  const H3 = await makeHost(pg!, { state: 'ready' });
  try {
    const newer = await sandboxWithScratch({ host: H3, state: 'stopped', stoppedAt: new Date(Date.now() - HOUR), scratchState: 'present' });
    const older = await sandboxWithScratch({ host: H3, state: 'stopped', stoppedAt: new Date(Date.now() - 5 * HOUR), scratchState: 'present' });
    await sandboxWithScratch({ host: H3, state: 'running', scratchState: 'present' });
    const ev = await evictableScratch(H3);
    expect(ev.map((e) => e.sandboxId)).toEqual([older, newer]);
    expect(await markScratchEvicted(H3, [older])).toBe(1);
    expect((await row(older)).state).toBe('evicted');
    expect((await evictableScratch(H3)).map((e) => e.sandboxId)).toEqual([newer]);
  } finally {
    await pg!`UPDATE sandbox_scratch_disks SET host_id = NULL WHERE host_id = ${H3}`;
    await pg!`UPDATE sandboxes SET host_id = NULL WHERE host_id = ${H3}`;
    await pg!`DELETE FROM hosts WHERE id = ${H3}`;
  }
});

dbTest('the sweep ends rows of deleted sandboxes and of hosts down or retired; a missing report alone evicts nothing', async () => {
  const { sweepScratchDisks } = await import('./scratchDisk');
  const gone = await sandboxWithScratch({ host: H1, state: 'stopped', scratchState: 'present' });
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone}`;
  // Never reported for a day, on a ready host: kept (the host re-reports it).
  const silent = await sandboxWithScratch({ host: H1, state: 'stopped', scratchState: 'present' });
  await pg!`UPDATE sandbox_scratch_disks SET reported_at = now() - interval '1 day' WHERE id = ${silent}`;
  const HL = await makeHost(pg!, { state: 'lost' });
  const onLost = await sandboxWithScratch({ host: HL, state: 'running', scratchState: 'present' });
  try {
    await sweepScratchDisks();
    expect((await row(gone)).state).toBe('deleted');
    expect((await row(silent)).state).toBe('present');
    expect((await row(onLost)).state).toBe('evicted');
  } finally {
    await pg!`UPDATE sandbox_scratch_disks SET host_id = NULL WHERE host_id = ${HL}`;
    await pg!`UPDATE sandboxes SET host_id = NULL WHERE host_id = ${HL}`;
    await pg!`DELETE FROM hosts WHERE id = ${HL}`;
  }
});

dbTest('placement reserves a running box\'s full scratch size on its host; per-user spend counts scratch', async () => {
  const { scratchReserveGb, reconcileScratchReport } = await import('./scratchDisk');
  const { reconcileHostCapacity } = await import('./scheduler');
  const { volumeUserPeriodSpend } = await import('./volumeMeteringUsage');
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const HC = await makeHost(pg!, { state: 'ready' });
  try {
    const user = `usr_scr_${RUN}`;
    const id = await sandboxWithScratch({ host: HC, state: 'running', scratchState: 'pending', sizeGb: 300 });
    await pg!`UPDATE sandbox_scratch_disks SET created_by = ${user} WHERE id = ${id}`;
    expect(await scratchReserveGb(id)).toBe(300);
    await reconcileHostCapacity();
    const [h] = await pg!`SELECT disk_allocated_gb FROM hosts WHERE id = ${HC}` as any[];
    expect(Number(h.disk_allocated_gb)).toBe(2 + 300);           // disk_gb 2 + the scratch disk
    // Stopped: no longer reserved (the real-disk gate and pressure eviction cover a kept one).
    await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
    await reconcileHostCapacity();
    const [h2] = await pg!`SELECT disk_allocated_gb FROM hosts WHERE id = ${HC}` as any[];
    expect(Number(h2.disk_allocated_gb)).toBe(0);

    await meterOn();
    await reconcileScratchReport(HC, [{ sandboxId: id, allocatedBytes: 10 * GIB, sizeBytes: 300 * GIB }], new Set());
    for (let i = 0; i < 3; i++) await sampleVolumeBilling({ now: new Date(Date.now() + 2 * HOUR) });
    const d = new Date();
    const spend = await volumeUserPeriodSpend(ORG, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), (await import('./db/client')).db, user);
    expect(spend.get(user) ?? 0).toBeGreaterThan(0);
  } finally {
    await pg!`UPDATE sandbox_scratch_disks SET host_id = NULL WHERE host_id = ${HC}`;
    await pg!`UPDATE sandboxes SET host_id = NULL WHERE host_id = ${HC}`;
    await pg!`DELETE FROM hosts WHERE id = ${HC}`;
  }
});

dbTest('the volume meter settles a scratch disk at pricing.scratch_gb_hour_micros (default 36 µ$/GiB-h)', async () => {
  const { reconcileScratchReport } = await import('./scratchDisk');
  const { sampleVolumeBilling } = await import('./volumeMetering');
  await meterOn();
  const id = await sandboxWithScratch({ host: H1 });
  await reconcileScratchReport(H1, [{ sandboxId: id, allocatedBytes: 10 * GIB, sizeBytes: 100 * GIB }], new Set([id]));
  for (let i = 0; i < 3; i++) await sampleVolumeBilling({ now: new Date(Date.now() + 2 * HOUR) });
  const [r] = await pg!`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS m, COALESCE(SUM(gib_hours), 0)::float8 AS h
                          FROM volume_billing_usage WHERE resource_kind = 'scratch' AND resource_id = ${id}` as any[];
  // 10 GiB x 2 h x 36 µ$, give or take the settlement's millisecond edges.
  expect(Math.abs(Number(r.h) - 20)).toBeLessThan(0.01);
  expect(Math.abs(Number(r.m) - 720)).toBeLessThanOrEqual(1);
});

dbTest('create validation: only with root_volume, only where enabled, scratch_from needs a scratch disk of the same org', async () => {
  const { parseScratchCreate, ScratchError } = await import('./scratchDisk');
  const fail = async (raw: any) => { try { await parseScratchCreate(ORG, raw); return null; } catch (e) { return e as InstanceType<typeof ScratchError>; } };
  expect(await parseScratchCreate(ORG, {})).toBeNull();
  expect(await parseScratchCreate(ORG, { scratch_gb: 0 })).toBeNull();
  expect((await fail({ scratch_from: 'sbx_X' }))?.status).toBe(400);
  expect((await fail({ scratch_gb: 500, root_volume: true }))?.status).toBe(400);
  expect((await fail({ scratch_gb: 10 }))?.code).toBe('bad_request');                 // no root_volume
  await setConfig(K.SCRATCH_DISK, false, ACTOR); await loadConfig();
  expect((await fail({ scratch_gb: 10, root_volume: true }))?.status).toBe(404);     // flag off
  await setConfig(K.VOL_ROOT_VOLUME, true, ACTOR);
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { scratchDisk: true } }, ACTOR);
  await loadConfig();
  expect(await parseScratchCreate(ORG, { scratch_gb: 10, root_volume: true })).toEqual({ sizeGb: 10, from: null, fromHostId: null });
  const src = await sandboxWithScratch({ host: H2 });
  expect(await parseScratchCreate(ORG, { scratch_gb: 10, root_volume: true, scratch_from: src })).toEqual({ sizeGb: 10, from: src, fromHostId: H2 });
  expect((await fail({ scratch_gb: 10, root_volume: true, scratch_from: 'sbx_NOPE' }))?.status).toBe(404);
});
