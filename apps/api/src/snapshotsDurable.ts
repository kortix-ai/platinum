// Durable snapshots: a user snapshot that outlives its sandbox.
//
// A user snapshot (POST /v1/sandboxes/:id/snapshot) is a disk image on the host
// that took it: snapshots/<sandbox>/<snapshot>/ (host-agent snapshot.go). Until
// now it lived exactly as long as its sandbox. Deleting the sandbox removed the
// dir (host sandbox.delete), stopped its storage bill (snapshotMetering.ts ends at
// the sandbox's deleted_at) and announced it removed (snapshotWebhooks.ts), and
// nothing could boot it again: clone and restore both refuse a deleted sandbox.
// "Snapshot, throw the machine away, start new machines from the snapshot
// later" was impossible.
//
// For an org with durableSnapshots (config.ts durableSnapshotsEnabled), on a
// host whose agent keeps durable snapshots (it says so in its heartbeat,
// hosts.metadata.durableSnapshotsV; an older agent would delete the dir):
//   - the snapshot row is `durable` and records the host whose disk holds it
//     (host_id), decided once when the snapshot is requested;
//   - the host records it in the snapshot's snap-meta.json, and its
//     sandbox.delete keeps such dirs; the orphan sweep already keeps any dir a
//     snapshots row points at (hosts.ts reapSnapshots), and the soft-delete
//     purge never removes a sandbox row that anchors one (reconciler.ts);
//   - the storage bill and the org's snapshot count run until the snapshot
//     itself is deleted;
//   - POST /v1/sandboxes/from-snapshot boots new sandboxes from it, on its host;
//   - GET / DELETE /v1/sandboxes/snapshots/:snapshotId find and remove it by id.
//
// A deleted org's durable snapshots stay like the rest of its data: the
// reconciler only stops a deleted org's sandboxes and never deletes tenant data
// (reapTombstonedOrgs). An operator's purge of the org's storage removes them.
//
// Not durable across the loss of its host: the disk on that host is the only
// copy, as it always was for snapshots. Uploading it to object storage (the
// north star; the CAS uploader the stop snapshots use) is the next step.
import { sql } from 'drizzle-orm';

/** The columns both inserts of a user snapshot row write (sandboxes.ts POST /:id/snapshot, hosts.ts completion). */
export function snapshotPlacementFields(hostId: string | null | undefined, durable: boolean): { hostId: string | null; durable: boolean } {
  return { hostId: hostId ?? null, durable };
}

type Executor = { execute: (q: any) => Promise<any> };

/**
 * Whether the host's agent keeps durable snapshots (its heartbeat's
 * durableSnapshotsV, stored in hosts.metadata and retracted by an agent rolled
 * back past it). A snapshot on any other host is taken as before: not durable.
 */
export async function hostKeepsDurableSnapshots(ex: Executor, hostId: string): Promise<boolean> {
  const rows = await ex.execute(sql`
    SELECT COALESCE((metadata->>'durableSnapshotsV')::int, 0) >= 1 AS ok FROM hosts WHERE id = ${hostId}`) as any;
  const r = Array.isArray(rows) ? rows[0] : rows?.rows?.[0];
  return r?.ok === true;
}
