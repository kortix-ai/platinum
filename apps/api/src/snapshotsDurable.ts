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
// For an org with durableSnapshots (config.ts durableSnapshotsEnabled, decided
// when the snapshot is taken and stored on the row):
//   - the row is `durable`, and records the host whose disk holds it (host_id);
//   - deleting the sandbox keeps the dir: the host delete is told which ids to
//     keep (keepSnapshots), and the orphan sweep already keeps any dir that a
//     snapshots row points at (hosts.ts reapSnapshots);
//   - the storage bill runs until the snapshot itself is deleted;
//   - POST /v1/sandboxes/from-snapshot boots new sandboxes from it, on its host;
//   - DELETE /v1/sandboxes/snapshots/:snapshotId removes it by id alone.
//
// Not durable across the loss of its host: the disk on that host is the only
// copy, as it always was for snapshots. Uploading it to object storage (the
// north star; the CAS uploader the stop snapshots use) is the next step.
import { and, eq } from 'drizzle-orm';
import { snapshots } from './db/schema';

/** The columns both inserts of a user snapshot row write (sandboxes.ts POST /:id/snapshot, hosts.ts completion). */
export function snapshotPlacementFields(hostId: string | null | undefined, durable: boolean): { hostId: string | null; durable: boolean } {
  return { hostId: hostId ?? null, durable };
}

type Reader = { select: (...a: any[]) => any };

/**
 * The ids of a sandbox's durable snapshots: the host's sandbox.delete keeps
 * their dirs. Empty for every sandbox of an org without the setting, so its
 * delete payload is the one it always was.
 */
export async function durableSnapshotIds(ex: Reader, sandboxId: string): Promise<string[]> {
  const rows: { id: string }[] = await ex.select({ id: snapshots.id }).from(snapshots)
    .where(and(eq(snapshots.sandboxId, sandboxId), eq(snapshots.durable, true)));
  return rows.map((r) => r.id);
}

