// The org's GPU limit in the passes that boot a sandbox again by themselves, against
// real Postgres. Within the limit each recovers its sandbox, whose own GPU never
// counts against it. Past it the recovery ends on the first pass: the row says why,
// nothing is booked, and no later pass takes it up, not even once a GPU is free.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { K, __setConfigValueForTest } from './config';
import { advanceRestart, restartOf } from './boxRestart';
import { flushAudit } from './audit';
import { reconcileFailedColdBoots, reconcileLostHostSandboxes, reconcileRestoringFailures, restoreLostStopSnap, restorePhantomReaped } from './reconciler';

const POOL = `gpurecover${process.pid}`;
let pg: ReturnType<typeof postgres>;
let ORG = '', TPL = '', OLD = '', NEW = '';
const ago = (min: number) => new Date(Date.now() - min * 60_000);
const limit = (n?: number) => __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { pools: [POOL], ...(n ? { maxTotalGpus: n } : {}) } });
const booked = async (h: string) => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${h}`)[0].gpu_allocated);
const rowOf = async (id: string) => (await pg`SELECT state, host_id, error_message, metadata, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;
async function gpuBox(state: string, set: Record<string, unknown> = {}, gpus = 1) {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: OLD }, { state });
  await pg`UPDATE sandboxes SET ${pg({ gpus, region: 'fr-par', pool: POOL, started_at: ago(60), ...set } as any)} WHERE id = ${id}`;
  return id;
}
const failedCommand = (id: string, op: string, error: string) => pg`
  INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at, error_message)
  VALUES (${`cmd_${id}`}, ${OLD}, ${id}, ${op}, '{}', 'failed', now(), ${error})`;

const backup = { backup_s3_key: 'b/x', backup_state: 'completed', backup_interval_min: 60, last_backup_at: ago(10) };
const NO_AGENT = "in-VM agent didn't respond within 30s";
/** Each pass: how its sandbox looks before it, and the state it comes back in. */
const passes: Array<{ what: string; pass: () => Promise<unknown>; make: () => Promise<string>; back: string; restorable: boolean }> = [
  { what: 'a sandbox reaped as a phantom', pass: () => restorePhantomReaped(), back: 'restoring', restorable: true,
    make: () => gpuBox('failed-start', { ...backup, stopped_at: ago(5), error_message: 'reaped: VM not in host ownedSandboxes for >60s (host=h1)' }) },
  { what: 'a lost stop snapshot', pass: () => restoreLostStopSnap(), back: 'restoring', restorable: true,
    make: () => gpuBox('failed-start', { ...backup, stopped_at: ago(5), error_message: 'read stop-meta: open /x/stop-meta.json: no such file or directory' }) },
  { what: 'a first boot that failed', pass: () => reconcileFailedColdBoots(), back: 'provisioning', restorable: false,
    make: async () => {
      const id = await gpuBox('failed-start', { started_at: null, stopped_at: new Date(), error_message: NO_AGENT });
      await failedCommand(id, 'sandbox.create', NO_AGENT);
      return id;
    } },
  { what: 'a restore its host failed', pass: () => reconcileRestoringFailures(), back: 'restoring', restorable: true,
    make: async () => {
      const id = await gpuBox('restoring', backup);
      await failedCommand(id, 'sandbox.restore_from_backup', 'boom');
      return id;
    } },
  { what: 'a sandbox whose host was lost', pass: () => reconcileLostHostSandboxes(), back: 'restoring', restorable: true,
    make: async () => {
      await pg`UPDATE hosts SET state = 'lost', last_heartbeat = ${ago(20)} WHERE id = ${OLD}`;
      return gpuBox('running', backup);
    } },
];

async function clear() {
  await pg`DELETE FROM host_commands WHERE host_id IN (${OLD}, ${NEW})`;
  await pg`DELETE FROM host_events WHERE host_id IN (${OLD}, ${NEW})`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: true, internal: 'true' })} WHERE id = ${ORG}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  OLD = await makeHost(pg, { state: 'draining', region: 'fr-par' });
  NEW = await makeHost(pg, { state: 'draining', region: 'fr-par' });
});
beforeEach(async () => {
  if (!DB_READY) return;
  limit();
  await clear();
  const gpus = Array.from({ length: 8 }, (_, i) => ({ bdf: `0000:0${i}:00.0`, model: '10de:2330', state: 'free' }));
  await pg`UPDATE hosts SET state = 'ready', pool = ${POOL}, cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = 8,
             cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0, proxy_reachable = true, last_heartbeat = now(),
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus })} WHERE id = ${NEW}`;
  // The sandboxes' last host: up, so nothing is lost by itself, and never a target.
  await pg`UPDATE hosts SET state = 'draining', pool = ${POOL}, gpu_allocated = 0, last_heartbeat = now() WHERE id = ${OLD}`;
});
afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await flushAudit();
  await clear();
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${OLD}, ${NEW})`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

for (const { what, pass, make, back, restorable } of passes) {
  dbTest(`${what}: within the limit it is booted again, its own GPU counted once`, async () => {
    await gpuBox('running', { host_id: NEW });
    const id = await make();
    await pass();
    expect(await rowOf(id)).toMatchObject({ state: back, host_id: NEW });
    expect(await booked(NEW)).toBe(1);
  });

  dbTest(`${what}: past the limit it ends on the first pass, says why and stays ended`, async () => {
    const others = [await gpuBox('running', { host_id: NEW }), await gpuBox('running', { host_id: NEW })];
    const id = await make();
    await pass();
    const ended = await rowOf(id);
    expect([ended.state, ended.deleted_at, await booked(NEW)]).toEqual(['failed-start', null, 0]);
    expect(ended.error_message).toContain('this organization is at its GPU limit (2 of 2 in use, this sandbox needs 1)');
    expect(ended.error_message).toContain(restorable ? 'restore-from-backup' : 'create this one again');

    // No pass comes back to it: not at the limit, nor once a GPU is free.
    for (const p of passes) await p.pass();
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id IN ${pg(others)}`;
    for (const p of passes) await p.pass();
    expect(await rowOf(id)).toEqual(ended);
    expect(await booked(NEW)).toBe(0);
    expect((await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${id} AND status = 'pending'`).length).toBe(0);
  });
}

dbTest('two sandboxes reaped together with one GPU left: one comes back, the other ends with the reason', async () => {
  limit(1);
  const ids = [await passes[0]!.make(), await passes[0]!.make()];
  await Promise.all([restorePhantomReaped(), restorePhantomReaped()]);
  await restorePhantomReaped();
  const rows = await Promise.all(ids.map(rowOf));
  expect(rows.map((r) => r.state).sort()).toEqual(['failed-start', 'restoring']);
  expect(rows.find((r) => r.state === 'failed-start').error_message).toContain('GPU limit (1 of 1 in use');
  expect(await booked(NEW)).toBe(1);
});

dbTest('a restart whose GPU was taken while the sandbox was stopped fails at once, with the limit as its reason', async () => {
  await gpuBox('running', { host_id: NEW });
  await gpuBox('running', { host_id: NEW });
  const restart = { id: 'rst_x', reason: 'user', phase: 'stopping', requested_at: new Date().toISOString(), move: false, hung: false, hung_since: null, host_from: OLD, attempts: 0 };
  const id = await gpuBox('stopped', { stopped_at: new Date(), metadata: pg.json({ restart }) });
  await pg`INSERT INTO volumes (id, org_id, name, region, size_gb, state) VALUES (${`vol_${id}`}, ${ORG}, ${`root-${id}`}, 'fr-par', 2, 'available')`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, exclusive) VALUES (${`mnt_${id}`}, ${`vol_${id}`}, ${ORG}, ${id}, '/', 'pending', true)`;
  const r = await advanceRestart(id);
  expect(r).toMatchObject({ phase: 'failed', attempts: 1 });
  expect(r!.error).toContain('2/2 GPU(s) in use');
  expect(r!.error).toContain('pool_exceeded');
  expect(restartOf((await rowOf(id)).metadata)?.phase).toBe('failed');
  expect((await rowOf(id)).state).toBe('stopped');
});
