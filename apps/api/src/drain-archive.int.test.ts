// A sandbox that cannot migrate must still be able to LEAVE a dying host.
//
// The evacuation matrix has one row per class of sandbox, and until now one row
// was empty:
//
//   stopped + S3 rootfs&mem refs  → migrate (fetch_snap)      proven, 17/17 on prod
//   running                       → drain force-stop, then ↑  proven on prod
//   archived                      → already in S3, starts anywhere
//   stopped + NO usable snapshot  → *** nothing ***
//
// That last class is real: a warm-fork / CoW VM stopped before it diverged has a
// stop-snap containing a 181-byte stop-meta.json and nothing else, with snap/
// symlinked into the shared stateful template. There is no memory image for
// fetch_snap to restore, and the rsync fallback needs host→host ssh which this
// fleet forbids. The drain pass therefore SKIPPED them, on the reasoning that
// they "ride out a reboot on local disk".
//
// That reasoning holds for a reboot and fails for a death. node-2 was condemned
// on 2026-08-04 after its 5th unplanned reboot since Jul 22; a skipped sandbox
// had been sitting on it for 10 days with its only copy on that disk. It was
// archived by hand — nothing in the system would have done it.
//
// Archive IS the mechanism for this class (rootfs → S3, then startable on any
// host). These tests pin the SELECTION, which is the part that must not be
// wrong: archiving something that could have migrated would needlessly cold-
// store a user's sandbox, and missing something unmovable leaves it stranded.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const HOST = 'host_drainarch_test';

// Verbatim from reconcileDrainingHosts(): the sandboxes drain must ARCHIVE
// because they can never be migrated.
const unmovableSql = (p: any, hostId: string, limit: number) => p`
  SELECT id FROM sandboxes
   WHERE host_id = ${hostId} AND state = 'stopped' AND deleted_at IS NULL
     AND (metadata->>'pool') IS NULL AND org_id <> 'org_pool_warm_internal'
     AND (snap_refs_rootfs_key IS NULL OR snap_refs_mem_key IS NULL)
     AND archive_s3_key IS NULL
   LIMIT ${limit}`;

// …and the pre-existing query for the ones it MIGRATES. Together these two must
// partition the stopped population: no sandbox in both, none in neither.
const movableSql = (p: any, hostId: string) => p`
  SELECT id FROM sandboxes
   WHERE host_id = ${hostId} AND state = 'stopped' AND deleted_at IS NULL
     AND (metadata->>'pool') IS NULL AND org_id <> 'org_pool_warm_internal'
     AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL`;

async function mk(state: string, opts: { rootfs?: boolean; mem?: boolean; archived?: boolean; pool?: boolean } = {}) {
  const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: HOST }, { state });
  await pg!`UPDATE sandboxes
               SET snap_refs_rootfs_key = ${opts.rootfs ? 'vms/x/rootfs.manifest' : null},
                   snap_refs_mem_key    = ${opts.mem ? 'vms/x/memory.manifest' : null},
                   archive_s3_key       = ${opts.archived ? 'archives/x.tar.zst' : null}
             WHERE id = ${id}`;
  if (opts.pool) await pg!`UPDATE sandboxes SET metadata = '{"pool":"warm"}'::jsonb WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any, {});
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.99', 'draining', 8, 16384, 1000, now(), now(), '{"volChunkV":3}'::jsonb)
           ON CONFLICT (id) DO UPDATE SET state = 'draining'`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes  WHERE host_id = ${HOST}`;
  if (orgId) await cleanupOrg(pg as any, orgId);
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('which sandboxes drain archives', () => {
  dbTest('the query executes against the real schema', async () => {
    expect(Array.isArray(await unmovableSql(pg!, HOST, 3))).toBe(true);
  });

  dbTest('selects a sandbox with NO snapshot refs at all', async () => {
    // The real prod shape: sbx_01KZ1BZA3H3A0VXKE5ACT33VVQ, a CoW fork stopped
    // two minutes after creation, stop-snap containing only stop-meta.json.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const orphan = await mk('stopped');
    expect((await unmovableSql(pg!, HOST, 10)).map((r: any) => r.id)).toContain(orphan);
  });

  dbTest('selects a HALF-snapshotted sandbox — rootfs without memory cannot resume', async () => {
    // The subtle one. Both keys are required to restore; a rootfs-only ref
    // would pass a naive "has a snapshot" check and then fail to resume on the
    // target, stranding the sandbox mid-migration on a host being torn down.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const rootfsOnly = await mk('stopped', { rootfs: true });
    const memOnly    = await mk('stopped', { mem: true });
    const ids = (await unmovableSql(pg!, HOST, 10)).map((r: any) => r.id);
    expect(ids).toContain(rootfsOnly);
    expect(ids).toContain(memOnly);
  });

  dbTest('does NOT touch a sandbox that can migrate', async () => {
    // Archiving a migratable sandbox would cold-store it for no reason — the
    // user would find it archived instead of simply moved.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const movable = await mk('stopped', { rootfs: true, mem: true });
    expect((await unmovableSql(pg!, HOST, 10)).map((r: any) => r.id)).not.toContain(movable);
  });

  dbTest('does NOT re-archive something already in S3', async () => {
    // Idempotence. Without the archive_s3_key guard the pass would re-enqueue
    // an archive every cycle for the same box, forever.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const already = await mk('stopped', { archived: true });
    expect((await unmovableSql(pg!, HOST, 10)).map((r: any) => r.id)).not.toContain(already);
  });

  dbTest('does NOT touch running, deleted, pool or builder sandboxes', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const running = await mk('running');
    const pooled  = await mk('stopped', { pool: true });
    const deleted = await mk('stopped');
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${deleted}`;
    const ids = (await unmovableSql(pg!, HOST, 10)).map((r: any) => r.id);
    for (const id of [running, pooled, deleted]) expect(ids).not.toContain(id);
  });

  dbTest('the two drain queries PARTITION the stopped population', async () => {
    // The property that makes the evacuation complete: every stopped sandbox is
    // either migrated or archived. Overlap would have two passes fighting over
    // one box; a gap is a sandbox stranded on a condemned host, which is the
    // bug this whole file exists for.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const all = [
      await mk('stopped'),                                  // no refs
      await mk('stopped', { rootfs: true }),                // half
      await mk('stopped', { mem: true }),                   // half
      await mk('stopped', { rootfs: true, mem: true }),     // movable
      await mk('stopped', { rootfs: true, mem: true }),     // movable
    ];
    const arch = (await unmovableSql(pg!, HOST, 50)).map((r: any) => r.id);
    const move = (await movableSql(pg!, HOST)).map((r: any) => r.id);

    expect(arch.filter((id: string) => move.includes(id))).toEqual([]);   // disjoint
    expect([...arch, ...move].sort()).toEqual([...all].sort());           // exhaustive
  });
});

describe('the archiving claim', () => {
  dbTest('claims stopped → archiving exactly once (concurrency safe)', async () => {
    // Verbatim from the reconciler. The WHERE state='stopped' is what makes a
    // second reconcile cycle, a leader handover, or a racing manual archive a
    // no-op rather than a double-enqueue.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const id = await mk('stopped');
    const claim = () => pg!`UPDATE sandboxes SET state = 'archiving'
                             WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL
                             RETURNING id`;
    expect((await claim()).length).toBe(1);   // first wins
    expect((await claim()).length).toBe(0);   // second is a no-op
  });

  dbTest('a sandbox that was started in the meantime is NOT claimed', async () => {
    // The race that matters: a user resumes their sandbox between the SELECT
    // and the UPDATE. Archiving a running VM would yank it out from under them.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
    const id = await mk('stopped');
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    const claimed = await pg!`UPDATE sandboxes SET state = 'archiving'
                               WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL
                               RETURNING id`;
    expect(claimed.length).toBe(0);
  });

  dbTest("'drain_archive_unmovable' is a writable event kind", async () => {
    const eid = 'he_drainarch_' + Date.now();
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${eid}, ${HOST}, 'drain_archive_unmovable', 'info', 'test', now())`;
    const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${eid}`;
    expect(row.kind).toBe('drain_archive_unmovable');
    expect(row.severity).toBe('info');
  });
});
