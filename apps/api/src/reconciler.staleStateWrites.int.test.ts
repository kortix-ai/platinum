// A reconciler pass that read a sandbox's state must write only while the row
// is still in that state. Three passes did not:
//
//   reconcileLostHostSandboxes, no backup: SELECT the live rows on a lost host,
//     then `UPDATE ... SET state='failed-start' WHERE id = $1`. A DELETE (or a
//     recovery) in between is overwritten: a tombstone comes back as a
//     failed-start, and its capacity is released twice.
//   reconcileRestoringFailures, attempts exhausted: the same shape for
//     'restoring' rows.
//   enforceAutoDelete: 'archived' was checked in the CTE only. Under READ
//     COMMITTED the UPDATE re-evaluates just its own WHERE (`s.id = e.id`) after
//     waiting on a row lock, so a row a /start moved to 'unarchiving' meanwhile
//     was tombstoned anyway. claimDueBackups already re-checks for this.
//
// The first two are driven by landing the DELETE between the pass's SELECT and
// its UPDATE (a spy on db.execute); the third by holding the /start's row lock
// open while the sweep runs.

import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { dbControl as db } from './db/client';  // the reconciler's pool
import { enforceAutoDelete, reconcileLostHostSandboxes, reconcileRestoringFailures } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

async function host(state = 'ready', heartbeatAgo = '0 seconds'): Promise<string> {
  const id = await makeHost(pg!, { state: state as any });
  hostIds.push(id);
  await pg!`UPDATE hosts SET state = ${state}, region = 'test-dc', cpu_total = 64, ram_total_mb = 262144,
                    disk_total_gb = 2000, cpu_allocated = 1, ram_allocated_mb = 512, disk_allocated_gb = 2,
                    last_heartbeat = now() - ${heartbeatAgo}::interval
             WHERE id = ${id}`;
  return id;
}

async function box(hostId: string, state: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET state = ${state}, cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc' WHERE id = ${id}`;
  return id;
}

/** Run `fn`; right after its first db.execute returns, a DELETE of `id` commits. */
async function deleteAfterFirstRead(id: string, fn: () => Promise<unknown>) {
  const execute = db.execute.bind(db) as any;
  const spy = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    spy.mockRestore();
    const rows = await execute(q);
    await pg!`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${id}`;
    return rows;
  }) as any);
  try { await fn(); } finally { spy.mockRestore(); }
}

const row = async (id: string) =>
  (await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;
const alloc = async (id: string) =>
  Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${id}`)[0].cpu_allocated);

describe('a reconciler write re-checks the state it read', () => {
  dbTest('host loss, no backup: a DELETE after the read keeps its tombstone', async () => {
    const lost = await host('lost', '1 hour');
    const id = await box(lost, 'running');
    await deleteAfterFirstRead(id, () => reconcileLostHostSandboxes(id));
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
    // Nothing was flipped, so nothing is released: DELETE owns the capacity.
    expect(await alloc(lost)).toBe(1);
  });

  dbTest('host loss, no backup: an undisturbed row still goes failed-start', async () => {
    const lost = await host('lost', '1 hour');
    const id = await box(lost, 'running');
    await reconcileLostHostSandboxes(id);
    expect(await row(id)).toMatchObject({ state: 'failed-start', deleted_at: null });
    expect(await alloc(lost)).toBe(0);
  });

  dbTest('host loss with a backup: a sandbox that mounts a volume exclusively goes failed-start, never back to the backup', async () => {
    const lost = await host('lost', '1 hour');
    const id = await box(lost, 'running');
    await pg!`UPDATE sandboxes SET backup_s3_key = 'backups/x.tar', last_backup_at = now(), backup_interval_min = 0 WHERE id = ${id}`;
    const vol = `vol_excl_${id.slice(-12)}`;
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
              VALUES (${vol}, ${ORG}, ${vol}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 0)`;
    await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, exclusive)
              VALUES (${`vm_${id.slice(-20)}`}, ${vol}, ${ORG}, ${id}, ${lost}, '/workspace', 1, 'mounted', true)`;
    try {
      await reconcileLostHostSandboxes(id);
      expect(await row(id)).toMatchObject({ state: 'failed-start', deleted_at: null });
      const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.restore_from_backup'`;
      expect(n).toBe(0);
    } finally {
      await pg!`DELETE FROM volume_mounts WHERE volume_id = ${vol}`;
      await pg!`DELETE FROM volumes WHERE id = ${vol}`;
    }
  });

  dbTest('restore exhausted: a DELETE after the read keeps its tombstone', async () => {
    const h = await host();
    const id = await box(h, 'restoring');
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('restoreFailedHosts', jsonb_build_array('host_a', 'host_b'))
               WHERE id = ${id}`;
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.restore_from_backup', status: 'failed', errorMessage: 'boom' });
    await deleteAfterFirstRead(id, () => reconcileRestoringFailures());
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
    expect(await alloc(h)).toBe(1);
  });

  dbTest('auto-delete: an archived row a /start claimed meanwhile is not tombstoned', async () => {
    const h = await host();
    const id = await box(h, 'archived');
    await pg!`UPDATE sandboxes SET auto_delete_days = 1, stopped_at = now() - interval '3 days' WHERE id = ${id}`;
    // The /start's claim, holding its row lock while the sweep's CTE reads 'archived'.
    const claim = pg!.begin(async (tx) => {
      await tx`UPDATE sandboxes SET state = 'unarchiving', lifecycle_claimed_at = now() WHERE id = ${id}`;
      await Bun.sleep(500);
    });
    await Bun.sleep(100);
    await enforceAutoDelete();
    await claim;
    expect(await row(id)).toMatchObject({ state: 'unarchiving', deleted_at: null });
  });
});
