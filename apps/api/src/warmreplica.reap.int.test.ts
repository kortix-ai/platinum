// A warm replica outlived the thing it was a replica OF, and it was most of the disk.
//
// sandbox.warm_chunks materialises a sandbox's rootfs + guest RAM image into
// vms/<id>/ on a host that does NOT own it, so a cross-host resume is a local
// reflink instead of a ~190 s S3 fetch. The row it writes into sandbox_replicas
// is what tells the heartbeat reaper "this jaildir is in use".
//
// That clause carried NO state filter, and nothing ever deleted the row — not
// archive, not delete, not the tombstone sweep. The only DELETE against the
// table in the whole repo was in a test. So the row, and the multi-GB directory
// it protected, survived forever.
//
// MEASURED on prod 2026-08-17, and it is most of the disk:
//
//   .124: 1016 stop-snap memory images = 3236 GiB allocated
//         857 of them (3.0 TiB) belong to sandboxes the host does NOT own
//         347 archived (1260 GiB) + 24 deleted (129 GiB); 347/347 and 24/24
//         of those had a sandbox_replicas row on .124
//   fleet: 1137 replica rows for archived sandboxes, 68 for deleted,
//          pinning ~3.9 TiB against 5.4 TiB of headroom to the 85% valve
//
// The owning-host clause has excluded archived-with-S3 since 2026-07-25. This
// one never did, and it is the SAME directory — the classic shape: a guard
// applied on one path and not the identical one beside it.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', ownerHost = '', replicaHost = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  ownerHost = await makeHost(pg, { state: 'ready' });
  replicaHost = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_replicas WHERE host_id IN (${ownerHost}, ${replicaHost})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id IN (${ownerHost}, ${replicaHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A sandbox owned by ownerHost, with a warm replica registered on replicaHost. */
async function warmed(o: { state: string; s3Key?: string | null; deleted?: boolean }): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: ownerHost }, { state: o.state });
  await pg!`UPDATE sandboxes
               SET state = ${o.state},
                   archive_s3_key = ${o.s3Key ?? null},
                   deleted_at = ${o.deleted ? pg!`now()` : null}
             WHERE id = ${id}`;
  await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
            VALUES (${id}, ${replicaHost}, 1)
            ON CONFLICT DO NOTHING`;
  return id;
}

/** The reap decision for replicaHost, exactly as the heartbeat computes it. */
async function reapedOnReplicaHost(ids: string[]): Promise<Set<string>> {
  const { keepableJailDirs } = await import('./api/hosts');
  const keep = await keepableJailDirs(ids, replicaHost);
  return new Set(ids.filter((d) => !keep.has(d)));
}

dbTest('an ARCHIVED sandbox no longer pins its warm copy on another host', async () => {
  // The 1260 GiB case on .124. Its master is in S3, /start re-fetches it —
  // exactly what an archived box does anyway.
  const id = await warmed({ state: 'archived', s3Key: 'prod/archives/x.tar.zst' });
  expect(await reapedOnReplicaHost([id])).toContain(id);
});

dbTest('a DELETED sandbox no longer pins its warm copy', async () => {
  // 129 GiB on .124. Nothing will ever resume it.
  const id = await warmed({ state: 'stopped', deleted: true });
  expect(await reapedOnReplicaHost([id])).toContain(id);
});

dbTest('a STOPPED sandbox still keeps its warm copy — this is the fast path, not a leak', async () => {
  // The other side, and the one that makes this a fix rather than a purge.
  // 1354 replica rows fleet-wide are stopped sandboxes; reaping those would
  // silently turn every cross-host resume back into a ~190 s cold S3 fetch.
  const id = await warmed({ state: 'stopped' });
  expect(await reapedOnReplicaHost([id])).not.toContain(id);
});

dbTest('a LOCAL-ONLY archive (no S3 key) keeps its warm copy', async () => {
  // Gated on archive_s3_key existing, mirroring the owning-host clause. Without
  // a master in S3 the local copy is the only copy and reaping it is data loss.
  const id = await warmed({ state: 'archived', s3Key: null });
  expect(await reapedOnReplicaHost([id])).not.toContain(id);
});

dbTest('a RUNNING sandbox keeps its warm copy', async () => {
  const id = await warmed({ state: 'running' });
  expect(await reapedOnReplicaHost([id])).not.toContain(id);
});

dbTest('the reconciler releases orphaned replica claims, and only those', async () => {
  // The row itself, not just the reap decision. Two reasons the reap fix does
  // not cover: the table grows without bound, and a row claiming a warm copy
  // that has just been reaped is a LIE the cross-host resume picker reads — it
  // would route to a host with no local copy and fall back to the cold path.
  const arch = await warmed({ state: 'archived', s3Key: 'prod/archives/y.tar.zst' });
  const del = await warmed({ state: 'stopped', deleted: true });
  const keep = await warmed({ state: 'stopped' });
  const local = await warmed({ state: 'archived', s3Key: null });

  const { reconcileOrphanedReplicas } = await import('./reconciler');
  await reconcileOrphanedReplicas();

  const left = new Set((await pg!`SELECT sandbox_id FROM sandbox_replicas
                                   WHERE sandbox_id IN (${arch}, ${del}, ${keep}, ${local})`)
    .map((r: any) => r.sandbox_id));
  expect(left.has(arch), 'archived-with-S3 claim must be released').toBe(false);
  expect(left.has(del), 'deleted claim must be released').toBe(false);
  expect(left.has(keep), 'a stopped sandbox keeps its warm copy').toBe(true);
  expect(left.has(local), 'a local-only archive keeps its warm copy').toBe(true);
});

// ── 2026-08-26: the SUPERSEDED-generation half ──────────────────────────────
//
// The clause above releases a claim when the SANDBOX is gone. It said nothing
// about a claim on a live sandbox at a generation that no longer exists, and
// hosts.ts's snap-refs publish explicitly deferred that: "prior sandbox_replicas
// rows for THIS sandbox at the prior snap_version remain but are filtered out by
// the /resume scheduler's current-version join... safe reclamation needs its own
// fenced lifecycle PR. This is why replica creation defaults to disabled below."
//
// Measured on prod 2026-08-26: ALL 21 surviving replica rows were stale, holding
// 318 GB of peer-cached jaildirs (145G ams-1 / 162G ams-2 / 11G ams-3). Six sat
// on the box's OWN host — the rebalancer migrates a stopped box onto a host that
// already warm-cached it and the redundant row is never cleaned up.
//
// The fence the deferred PR needed: staleness is MONOTONIC. snap_version only
// moves forward (publish and `cleared` both do snap_version + 1) and the only
// consumer selects on equality, so a strictly-lower row can never be chosen
// again. There is no selection-vs-reaping race left to lose.

/** A sandbox at `current`, with a replica claim registered at `replica`. */
async function warmedAtVersion(current: number, replica: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: ownerHost }, { state: 'stopped' });
  await pg!`UPDATE sandboxes SET state = 'stopped', deleted_at = NULL,
                                 snap_version = ${current} WHERE id = ${id}`;
  await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
            VALUES (${id}, ${replicaHost}, ${replica})
            ON CONFLICT (sandbox_id, host_id) DO UPDATE SET snap_version = ${replica}`;
  return id;
}

const replicaRowsLeft = async (ids: string[]): Promise<Set<string>> =>
  new Set((await pg!`SELECT sandbox_id FROM sandbox_replicas WHERE sandbox_id = ANY(${ids})`)
    .map((r: any) => r.sandbox_id));

dbTest('a SUPERSEDED-generation claim on a live sandbox is released', async () => {
  // The 318 GB case. The box is alive and stopped, so the sandbox-gone clause
  // never fires — but the resume scheduler joins on snap_version equality, so
  // this row has been unselectable since the moment the version moved.
  const stale = await warmedAtVersion(7, 3);
  const { reconcileOrphanedReplicas } = await import('./reconciler');
  await reconcileOrphanedReplicas();
  expect(await replicaRowsLeft([stale])).not.toContain(stale);
});

dbTest('a CURRENT-generation claim on a stopped sandbox is kept — this is the fast path', async () => {
  // The other side, and what keeps this a fix rather than a purge: reaping a
  // current claim turns the next cross-host resume back into a ~190 s S3 fetch.
  const live = await warmedAtVersion(7, 7);
  const { reconcileOrphanedReplicas } = await import('./reconciler');
  await reconcileOrphanedReplicas();
  expect(await replicaRowsLeft([live])).toContain(live);
});

dbTest('a claim AHEAD of its sandbox is kept, not reclaimed', async () => {
  // snap_version going backwards is a bug to investigate, not disk to reclaim.
  // Strictly `<`, never `<>` — this is the test that pins the difference.
  const ahead = await warmedAtVersion(3, 9);
  const { reconcileOrphanedReplicas } = await import('./reconciler');
  await reconcileOrphanedReplicas();
  expect(await replicaRowsLeft([ahead])).toContain(ahead);
});

dbTest('releasing a superseded claim does not strand the OWNING host\'s directory', async () => {
  // Six of the 21 prod rows were on the box's own host. Releasing those must not
  // make the host reap the jaildir it is actively serving: the reap decision is
  // "in neither the owned nor the replica set", so ownership alone keeps it.
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: ownerHost }, { state: 'stopped' });
  await pg!`UPDATE sandboxes SET state = 'stopped', deleted_at = NULL, snap_version = 12 WHERE id = ${id}`;
  await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
            VALUES (${id}, ${ownerHost}, 4)
            ON CONFLICT (sandbox_id, host_id) DO UPDATE SET snap_version = 4`;

  const { reconcileOrphanedReplicas } = await import('./reconciler');
  await reconcileOrphanedReplicas();
  expect(await replicaRowsLeft([id]), 'the redundant self-claim should be released').not.toContain(id);

  const { keepableJailDirs } = await import('./api/hosts');
  const keep = await keepableJailDirs([id], ownerHost);
  expect(keep.has(id), 'the owning host must still keep the directory it serves').toBe(true);
});

// ── source contract ─────────────────────────────────────────────────────────

test('the reap clause filters replica state — not just the owning-host clause', () => {
  // Every behavioural test above would still pass if someone re-added an
  // unfiltered `SELECT sandbox_id FROM sandbox_replicas` as a SECOND union arm.
  // Pin the shape: no unqualified replica select may survive.
  const src = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--') && !l.trim().startsWith('//')).join('\n');
  const i = src.indexOf('FROM sandbox_replicas');
  expect(i, 'the warm-replica keep clause is gone entirely — warm copies would be reaped mid-use').toBeGreaterThan(-1);
  const clause = src.slice(i, i + 400);
  expect(clause, 'the replica clause no longer excludes deleted sandboxes').toContain('s.deleted_at IS NULL');
  expect(clause, 'the replica clause no longer excludes archived-with-S3 sandboxes')
    .toMatch(/NOT \(s\.state = 'archived' AND s\.archive_s3_key IS NOT NULL\)/);
});

test('the orphaned-replica sweep is actually wired into the reconciler loop', () => {
  // It exists and is exported, so every test above passes even if nothing calls
  // it — the #667 shape. Assert the call site.
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  expect(src, 'reconcileOrphanedReplicas is defined but never invoked — the rows would grow forever')
    .toContain('await reconcileOrphanedReplicas();');
});

// ── 2026-08-17: the reclaim took a healthy host out of the fleet ─────────────
//
// Releasing the 1213-strong backlog of orphaned warm-replica claims in one
// reconciler pass handed .121 FOUR HUNDRED AND FIFTY-SIX directories on a
// single heartbeat. The host deletes them INLINE in the heartbeat handler, so
// the handler did not return: .121 went silent 17:20:14 → 17:25:38 ("host
// heartbeat is stale"), the control plane declared it stale, and all 41 of its
// running sandboxes were reassigned. They came back COLD via
// restore_from_backup, with their guest RAM discarded.
//
// The reclaim was right. The RATE was not bounded, and an unbounded batch of
// deletes is indistinguishable from a hung agent.
//
// 324 s / 456 dirs = 0.71 s each. The heartbeat interval is 5 s.

test('the reap batch is bounded — an unbounded one silences the agent', async () => {
  const { reapBatch, REAP_PER_HEARTBEAT } = await import('./api/hosts');
  const many = Array.from({ length: 456 }, (_, i) => `sbx_TEST${i}`);
  const batch = reapBatch(many);
  expect(batch.length, 'a 456-dir batch is ~324 s of inline deletes — five heartbeats of silence')
    .toBe(REAP_PER_HEARTBEAT);
  expect(REAP_PER_HEARTBEAT * 0.71, 'the batch must fit inside one 5 s heartbeat interval').toBeLessThan(5);
});

test('a small reap set passes through untouched', async () => {
  const { reapBatch } = await import('./api/hosts');
  expect(reapBatch(['sbx_A', 'sbx_B'])).toEqual(['sbx_A', 'sbx_B']);
  expect(reapBatch([])).toEqual([]);
});

test('the batch is a stable HEAD slice, so nothing is skipped — only deferred', async () => {
  const { reapBatch, REAP_PER_HEARTBEAT } = await import('./api/hosts');
  const dirs = Array.from({ length: 20 }, (_, i) => `sbx_${i}`);
  expect(reapBatch(dirs)).toEqual(dirs.slice(0, REAP_PER_HEARTBEAT));
  // The host re-reports what it did not delete, so the next beat offers the
  // next head. A random or tail slice would starve whatever sorted last.
  const remaining = dirs.slice(REAP_PER_HEARTBEAT);
  expect(reapBatch(remaining)).toEqual(remaining.slice(0, REAP_PER_HEARTBEAT));
});

test('the heartbeat actually applies the cap — not just exports it', async () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  expect(src, 'reapDisk is assigned without the bound — a backlog would blank a host again')
    .toContain('reapDisk = reapBatch(reapable);');
});
