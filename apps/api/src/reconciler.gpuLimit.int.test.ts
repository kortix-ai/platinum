// The org's GPU limit in the passes that boot a sandbox again by themselves, against
// real Postgres. Within the limit each recovers its sandbox, whose own GPU never
// counts against it. Past it the recovery ends on the first pass: the row says why,
// nothing is booked, and no later pass takes it up, not even once a GPU is free.
import { afterAll, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { K, __setConfigValueForTest } from './config';
import { advanceRestart, restartOf } from './boxRestart';
import { flushAudit } from './audit';
import * as scheduler from './scheduler';
import { reconcileFailedColdBoots, reconcileLostHostSandboxes, reconcileRestoringFailures, restoreLostStopSnap, restorePhantomReaped } from './reconciler';

const POOL = `gpurecover${process.pid}`;
let pg: ReturnType<typeof postgres>;
let ORG = '', OTHER = '', TPL = '', OLD = '', NEW = '';
const ago = (min: number) => new Date(Date.now() - min * 60_000);
const limit = (n?: number) => __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { pools: [POOL], ...(n ? { maxTotalGpus: n } : {}) }, [OTHER]: { pools: [POOL] } });
const booked = async (h: string) => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${h}`)[0].gpu_allocated);
const rowOf = async (id: string) => (await pg`SELECT state, host_id, error_message, metadata, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;
async function gpuBox(state: string, set: Record<string, unknown> = {}, gpus = 1, orgId = ORG) {
  const id = await makeSandbox(pg, { orgId, templateId: TPL, hostId: OLD }, { state });
  await pg`UPDATE sandboxes SET ${pg({ gpus, region: 'fr-par', pool: POOL, started_at: ago(60), ...set } as any)} WHERE id = ${id}`;
  return id;
}
const failedCommand = (id: string, op: string, error: string) => pg`
  INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at, error_message)
  VALUES (${`cmd_${id}`}, ${OLD}, ${id}, ${op}, '{}', 'failed', now(), ${error})`;

const backup = { backup_s3_key: 'b/x', backup_state: 'completed', backup_interval_min: 60, last_backup_at: ago(10) };
const NO_AGENT = "in-VM agent didn't respond within 30s";
/** Each pass: how its sandbox looks before it, and the state it comes back in. */
const passes: Array<{ what: string; pass: () => Promise<unknown>; make: (org?: string) => Promise<string>; back: string; restorable: boolean }> = [
  { what: 'a sandbox reaped as a phantom', pass: () => restorePhantomReaped(), back: 'restoring', restorable: true,
    make: () => gpuBox('failed-start', { ...backup, stopped_at: ago(5), error_message: 'reaped: VM not in host ownedSandboxes for >60s (host=h1)' }) },
  { what: 'a lost stop snapshot', pass: () => restoreLostStopSnap(), back: 'restoring', restorable: true,
    make: () => gpuBox('failed-start', { ...backup, stopped_at: ago(5), error_message: 'read stop-meta: open /x/stop-meta.json: no such file or directory' }) },
  { what: 'a first boot that failed', pass: () => reconcileFailedColdBoots(), back: 'provisioning', restorable: false,
    make: async (org) => {
      const id = await gpuBox('failed-start', { started_at: null, stopped_at: new Date(), error_message: NO_AGENT }, 1, org);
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

/** The reasons recorded for a sandbox (host_events is written behind the pass). */
async function limitEvents(id: string): Promise<string[]> {
  for (let i = 0; i < 20; i++) {
    const rows = await pg`SELECT kind FROM host_events WHERE sandbox_id = ${id}`;
    if (rows.length) return rows.map((r) => r.kind);
    await Bun.sleep(50);
  }
  return [];
}
/** Run `pass` up to the org's GPU lock, which is after its own check and its booking, then `meanwhile`, then the rest. */
async function heldAtTheLock(pass: () => Promise<unknown>, meanwhile: () => Promise<unknown>) {
  let running: Promise<unknown> = Promise.resolve();
  await pg.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`sbx-gpus:${ORG}`}))`;
    running = pass();
    for (let i = 0; ; i++) {
      const waits = await pg`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = (hashtext(${`sbx-gpus:${ORG}`})::bigint & 4294967295)`;
      if (waits.length) break;
      if (i > 200) throw new Error('the pass never asked for the lock');
      await Bun.sleep(10);
    }
    expect(await booked(NEW)).toBe(1);
    await meanwhile();
  });
  await running;
}

/** The same with the sandbox's row held, for a pass that asks for no org lock: it has placed the sandbox by then. */
async function heldAtTheRow(id: string, pass: () => Promise<unknown>, meanwhile: (tx: any) => Promise<unknown>) {
  let running: Promise<unknown> = Promise.resolve();
  await pg.begin(async (tx) => {
    const [me] = await tx`SELECT pg_backend_pid() AS pid FROM sandboxes WHERE id = ${id} FOR UPDATE`;
    running = pass();
    for (let i = 0; !(await pg`SELECT 1 FROM pg_stat_activity WHERE ${me!.pid} = ANY(pg_blocking_pids(pid))`).length; i++) {
      if (i > 200) throw new Error('the pass never waited for the row');
      await Bun.sleep(10);
    }
    expect(await booked(NEW)).toBe(1);
    await meanwhile(tx);
  });
  await running;
}

async function clear() {
  await pg`DELETE FROM host_commands WHERE host_id IN (${OLD}, ${NEW})`;
  await pg`DELETE FROM host_events WHERE host_id IN (${OLD}, ${NEW})`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER}))`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER})`;
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: true, internal: 'true' })} WHERE id IN (${ORG}, ${OTHER})`;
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
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id IN (${ORG}, ${OTHER})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${OLD}, ${NEW})`;
  for (const o of [ORG, OTHER]) await cleanupOrg(pg, o).catch(() => {});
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
    expect(await limitEvents(id)).toEqual(['gpu_org_limit']);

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
  const rows = await Promise.all(ids.map(rowOf));
  expect(rows.map((r) => r.state).sort()).toEqual(['failed-start', 'restoring']);
  expect(rows.find((r) => r.state === 'failed-start').error_message).toContain('GPU limit (1 of 1 in use');
  expect(await booked(NEW)).toBe(1);
});

for (const { what, pass, make } of passes.slice(0, 3)) {
  dbTest(`${what}: the last GPU taken after the pass's own check, it ends in that pass and stays ended`, async () => {
    const others = [await gpuBox('running', { host_id: NEW })];
    const id = await make();
    await heldAtTheLock(pass, async () => { others.push(await gpuBox('running', { host_id: NEW })); });
    const ended = await rowOf(id);
    expect([ended.state, await booked(NEW)]).toEqual(['failed-start', 0]);
    expect(ended.error_message).toContain('this organization is at its GPU limit (2 of 2 in use, this sandbox needs 1)');
    expect(await limitEvents(id)).toEqual(['gpu_org_limit']);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id IN ${pg(others)}`;
    for (const p of passes) await p.pass();
    expect(await rowOf(id)).toEqual(ended);
  });

  dbTest(`${what}: moved by something else after the pass read it, it is left alone and its booking given back`, async () => {
    const id = await make();
    await heldAtTheLock(pass, () => pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`);
    expect(await rowOf(id)).toMatchObject({ state: 'stopped', host_id: OLD });
    expect(await booked(NEW)).toBe(0);
  });
}

for (const { what, pass, make } of passes.slice(0, 3)) {
  dbTest(`${what}: ended at the limit by another pass meanwhile, it stays ended, a GPU free or not`, async () => {
    const id = await make();
    let ended: any;
    // The other pass's verdict, and the GPUs that came free after it.
    await heldAtTheLock(pass, async () => {
      await pg`UPDATE sandboxes SET error_message = error_message || '; ended at the limit',
                 metadata = COALESCE(metadata, '{}') || jsonb_build_object('gpuLimitEndedFor', COALESCE(extract(epoch from lifecycle_claimed_at)::text, '') || '/' || extract(epoch from stopped_at)::text) WHERE id = ${id}`;
      ended = await rowOf(id);
    });
    expect(await rowOf(id)).toEqual(ended);
    // Its mark alone is enough, the row otherwise as it was read.
    const same = await make();
    await heldAtTheLock(pass, async () => {
      await pg`UPDATE sandboxes SET metadata = COALESCE(metadata, '{}') || jsonb_build_object('gpuLimitEndedFor', COALESCE(extract(epoch from lifecycle_claimed_at)::text, '') || '/' || extract(epoch from stopped_at)::text) WHERE id = ${same}`;
    });
    expect([(await rowOf(same)).state, await booked(NEW)]).toEqual(['failed-start', 0]);
    expect((await pg`SELECT 1 FROM host_commands WHERE sandbox_id IN (${id}, ${same}) AND status = 'pending'`).length).toBe(0);
  });

  for (const [how, again] of [
    ['by another start, its stopped_at and error the same', (id: string) => pg`UPDATE sandboxes SET lifecycle_claimed_at = now(), backup_s3_key = CASE WHEN backup_s3_key IS NULL THEN NULL ELSE 'b/new' END WHERE id = ${id}`],
    ['a microsecond later', (id: string) => pg`UPDATE sandboxes SET stopped_at = stopped_at + interval '1 microsecond' WHERE id = ${id}`],
    ['with another error', (id: string) => pg`UPDATE sandboxes SET error_message = 'out of disk' WHERE id = ${id}`],
    ['on another host', (id: string) => pg`UPDATE sandboxes SET host_id = ${NEW} WHERE id = ${id}`],
    ['and is deleted', (id: string) => pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`],
  ] as const) {
    dbTest(`${what}: failed again ${how}, the plan for the old failure is dropped, within the limit and past it`, async () => {
      for (const full of [false, true]) {
        const id = await make();
        let failed: any;
        await heldAtTheLock(pass, async () => {
          if (full) { await gpuBox('running', { host_id: NEW }); await gpuBox('running', { host_id: NEW }); }
          await again(id);
          failed = await rowOf(id);
        });
        expect([await rowOf(id), await booked(NEW)]).toEqual([failed, 0]);
        await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
      }
    });
  }
}

for (const { what, pass, make, back } of passes.slice(0, 3)) {
  dbTest(`${what}: ended at the limit, then failed the same way after another start, it is recovered again`, async () => {
    const others = [await gpuBox('running', { host_id: NEW }), await gpuBox('running', { host_id: NEW })];
    const id = await make();
    const { error_message: error } = await rowOf(id);
    await pass();
    expect(await limitEvents(id)).toEqual(['gpu_org_limit']);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id IN ${pg(others)}`;
    await pg`UPDATE sandboxes SET lifecycle_claimed_at = now(), error_message = ${error} WHERE id = ${id}`;
    await pass();
    expect((await rowOf(id)).state).toBe(back);
  });
}

for (const [i, waits] of [[0, 'lock'], [1, 'lock'], [4, 'row']] as const) {
  const { what, pass, make } = passes[i]!;
  dbTest(`${what}: its backup goes stale while the pass waits, and is not restored`, async () => {
    const id = await make();
    await pg`UPDATE sandboxes SET last_backup_at = ${new Date(Date.now() - 90 * 60_000 + 1500)} WHERE id = ${id}`;
    await (waits === 'lock' ? heldAtTheLock(pass, () => Bun.sleep(1700)) : heldAtTheRow(id, pass, () => Bun.sleep(1700)));
    expect([(await rowOf(id)).state, await booked(NEW)]).toEqual([i === 4 ? 'running' : 'failed-start', 0]);
    expect((await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${id}`).length).toBe(0);
  });
}

for (const [i, waits, restored] of [[0, 'lock', true], [1, 'lock', false], [4, 'row', true]] as const) {
  const { what, pass, make } = passes[i]!;
  dbTest(`${what}: its backup becomes a one-shot while the pass waits, and is ${restored ? 'restored at any age' : 'left to its owner'}`, async () => {
    const id = await make();
    const oneShot = (ex: any) => ex`UPDATE sandboxes SET backup_interval_min = 0, last_backup_at = ${ago(500)} WHERE id = ${id}`;
    await (waits === 'lock' ? heldAtTheLock(pass, () => oneShot(pg)) : heldAtTheRow(id, pass, oneShot));
    expect([(await rowOf(id)).state, await booked(NEW)]).toEqual(restored ? ['restoring', 1] : ['failed-start', 0]);
  });
}

dbTest('a restore its host failed: another backup lands while the retry is placed, and the next pass restores that one', async () => {
  const { pass, make } = passes[3]!;
  const id = await make();
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ restoreFailedSince: Date.now() })} WHERE id = ${id}`;
  await heldAtTheRow(id, pass, (tx) => tx`UPDATE sandboxes SET backup_s3_key = 'b/new' WHERE id = ${id}`);
  const restores = () => pg`SELECT payload->>'s3Key' AS key FROM host_commands WHERE sandbox_id = ${id} AND status = 'pending'`;
  expect([[...await restores()], await booked(NEW)]).toEqual([[], 0]);
  await pass();
  expect([[...await restores()], await booked(NEW)]).toEqual([[{ key: 'b/new' }], 1]);
});

for (const { what, pass, make } of passes.slice(0, 2)) {
  dbTest(`${what}: its backup replaced, or too old by now, before it is restored: not that one`, async () => {
    const id = await make();
    await heldAtTheLock(pass, () => pg`UPDATE sandboxes SET backup_s3_key = 'b/new' WHERE id = ${id}`);
    expect([(await rowOf(id)).state, await booked(NEW)]).toEqual(['failed-start', 0]);
    await pass();
    expect((await rowOf(id)).state).toBe('restoring');
    expect((await pg`SELECT payload->>'s3Key' AS key FROM host_commands WHERE sandbox_id = ${id}`).map((c) => c.key)).toEqual(['b/new']);
    await pg`UPDATE hosts SET gpu_allocated = 0 WHERE id = ${NEW}`;
    const old = await make();
    await heldAtTheLock(pass, () => pg`UPDATE sandboxes SET last_backup_at = ${ago(91)} WHERE id = ${old}`);
    expect([(await rowOf(old)).state, await booked(NEW)]).toEqual(['failed-start', 0]);
  });
}

dbTest('a restore its host failed: restored again on that host meanwhile, the retry of the old one is dropped', async () => {
  const id = await passes[3]!.make();
  const real = scheduler.schedule;
  const slow = spyOn(scheduler, 'schedule').mockImplementation(async (req) => {
    await pg`UPDATE sandboxes SET lifecycle_claimed_at = now(), backup_s3_key = 'b/new' WHERE id = ${id}`;
    return real(req);
  });
  try { await reconcileRestoringFailures(); } finally { slow.mockRestore(); }
  expect([await rowOf(id), await booked(NEW)]).toMatchObject([{ state: 'restoring', host_id: OLD }, 0]);
});

dbTest('a later failure of an ended sandbox is a new one: within the limit it is recovered', async () => {
  const others = [await gpuBox('running', { host_id: NEW }), await gpuBox('running', { host_id: NEW })];
  const id = await passes[0]!.make();
  await restorePhantomReaped();
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id IN ${pg(others)}`;
  await pg`UPDATE sandboxes SET stopped_at = now() WHERE id = ${id}`;
  await restorePhantomReaped();
  expect((await rowOf(id)).state).toBe('restoring');
});

dbTest('more first boots ended at the limit than a pass reads do not hold back another organization', async () => {
  await gpuBox('running', { host_id: NEW }, 2);
  // Three passes' worth: the next pass reads 50 rows, and the other organization's is one of 151.
  await Promise.all(Array.from({ length: 150 }, () => passes[2]!.make()));
  for (let i = 0; i < 3; i++) await reconcileFailedColdBoots();
  const id = await passes[2]!.make(OTHER);
  await reconcileFailedColdBoots();
  expect((await rowOf(id)).state).toBe('provisioning');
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
