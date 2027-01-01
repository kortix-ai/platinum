// snapshot.created and snapshot.removed: their payloads, and the one rule each
// fire site follows.
//
// Both names were in WEBHOOK_EVENTS, so a subscription to them was accepted and
// the dashboard offered them, but nothing fired either one (found 2026-11-17 by
// running docs/webhooks.md against prod). The fire sites:
//
//   snapshot.created  every INSERT INTO snapshots that returned its row:
//                       api/hosts.ts      the host's sandbox.snapshot completion
//                                         (in the finalize transaction, so it
//                                         is the writer almost every time)
//                       api/sandboxes.ts  POST /:id/snapshot and POST /:id/fork,
//                                         each a fallback insert after its wait
//                     All three insert the same id with ON CONFLICT DO NOTHING,
//                     so exactly one of them gets the row back and fires.
//
//   snapshot.removed  reason 'deleted': DELETE /:id/snapshots/:snapId removed
//                       the row (its DELETE returned it), on a live sandbox.
//                     reason 'sandbox_deleted': DELETE /v1/sandboxes/:id, once
//                       per snapshot the sandbox held, beside sandbox.deleted.
//                       The host removes the sandbox's snapshot directory and
//                       the snapshot meter stops at deleted_at
//                       (snapshotMetering.ts), so for the customer the
//                       snapshots end there, although their rows stay with the
//                       tombstone until the purge cascades them 30 (or 90)
//                       days later. A capture still running at the delete
//                       fires it when its row lands (fireSnapshotCreated).
//
// Once per snapshot, so these do NOT fire:
//   - DELETE /:id/snapshots/:snapId on a deleted sandbox: the sandbox delete
//     announced that snapshot already.
//   - The rows' real removal, by FK cascade when a sandbox row is hard-deleted
//     (snapshots.sandbox_id ON DELETE CASCADE; nothing else deletes from
//     snapshots): purgeSoftDeletedSandboxes, 30/90 days after a delete that
//     was announced; the failed-start reaper's never-held-data arm (started_at
//     IS NULL: never ran, so never snapshotted); seedBaker's builder-org rows.
//   - The sandbox deletes that fire no sandbox.deleted either: an archived
//     box's auto_delete_days (reconciler), the dashboard's Clear failed
//     (sweepFailed.ts), the admin purge-org-storage, and the failed-start
//     reaper's retained-with-data arm, which hard-deletes the row and so
//     cascades its snapshots. snapshot.removed follows sandbox.deleted's
//     coverage; extending it there means firing sandbox.deleted there too.
//     (The other tombstones, probation probes, snapshot builders and
//     never-booted creates, hold no customer snapshots.)
//
// Every one fires after its write committed and never blocks the request:
// fireWebhook is fire-and-forget, and so is everything here.

import { and, asc, eq } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, snapshots } from './db/schema';
import { fireWebhook, webhookSubscribed } from './webhookEmitter';

/** The request that took the snapshot: POST /:id/snapshot, or POST /:id/fork. */
export type SnapshotVia = 'api' | 'fork';
export type SnapshotRemovedReason = 'deleted' | 'sandbox_deleted';

/** A sandbox.snapshot command's via, from its payload: only POST /:id/snapshot marks it. */
export function snapshotViaFromPayload(payload: unknown): SnapshotVia {
  return (payload as any)?.snapshotKind === 'user' ? 'api' : 'fork';
}

/**
 * snapshot.created for a snapshots row whose INSERT returned it. Never for an
 * ON CONFLICT DO NOTHING that found the row already there: that is how the
 * host's completion and the route waiting on it fire once between them. Call
 * after the insert committed.
 *
 * The org is the sandbox's, as for every sandbox event, and it is read here:
 * the host's completion has none in hand. The same read says whether the
 * sandbox was deleted while the snapshot ran. DELETE /v1/sandboxes/:id does
 * not wait for a capture in flight (the host defers its sandbox.delete until
 * the capture ends, then removes the snapshot directory), and its
 * sandbox_deleted announcement read the sandbox's snapshots before this row
 * existed. Such a snapshot is gone as it is born, so its snapshot.removed
 * follows here, or a subscriber would hold a snapshot that never ends.
 */
export function fireSnapshotCreated(s: { snapshotId: string; sandboxId: string; sizeBytes: number; via: SnapshotVia; durable?: boolean }): void {
  (async () => {
    const [sbx] = await db.select({ orgId: sandboxes.orgId, deletedAt: sandboxes.deletedAt })
      .from(sandboxes).where(eq(sandboxes.id, s.sandboxId)).limit(1);
    if (!sbx?.orgId) return;
    fireWebhook(sbx.orgId, 'snapshot.created', {
      snapshot_id: s.snapshotId, sandbox_id: s.sandboxId, size_bytes: s.sizeBytes, via: s.via,
    });
    // A durable snapshot is not gone as it is born: the host kept it
    // (snapshotsDurable.ts), and it announces its removal when it is deleted.
    if (sbx.deletedAt && !s.durable) fireSnapshotRemoved(sbx.orgId, s.snapshotId, s.sandboxId, 'sandbox_deleted');
  })().catch(() => {});
}

/** snapshot.removed for one snapshot. The org is its sandbox's. */
export function fireSnapshotRemoved(orgId: string, snapshotId: string, sandboxId: string, reason: SnapshotRemovedReason): void {
  fireWebhook(orgId, 'snapshot.removed', { snapshot_id: snapshotId, sandbox_id: sandboxId, reason });
}

/**
 * DELETE /v1/sandboxes/:id committed: snapshot.removed, reason
 * 'sandbox_deleted', for each snapshot the sandbox held. Reading them costs a
 * statement, so it runs only when one of the org's webhooks would receive the
 * event (from the subscription cache fireWebhook reads anyway); most orgs have
 * none, and a delete then reads nothing more than it did.
 */
export function fireSandboxSnapshotsRemoved(orgId: string, sandboxId: string): void {
  (async () => {
    if (!await webhookSubscribed(orgId, 'snapshot.removed')) return;
    // A durable snapshot outlives its sandbox (snapshotsDurable.ts): it is not
    // removed, and announces its removal when it is deleted itself.
    const rows = await db.select({ id: snapshots.id }).from(snapshots)
      .where(and(eq(snapshots.sandboxId, sandboxId), eq(snapshots.durable, false))).orderBy(asc(snapshots.createdAt));
    for (const r of rows) fireSnapshotRemoved(orgId, r.id, sandboxId, 'sandbox_deleted');
  })().catch(() => {});
}
