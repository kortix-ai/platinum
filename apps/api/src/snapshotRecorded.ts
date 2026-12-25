// THE SNAPSHOTS ROW A COMPLETION COMMITTED, FOR THE POST /:id/snapshot WAITING ON IT IN THIS PROCESS.
//
// A done sandbox.snapshot's completion (api/hosts.ts: the ordinary path and the one-trip one) writes the
// snapshot's row in the very commit that makes its command done, and that commit is what wakes the route's
// waitForCommand. The route then INSERTed the same row again (ON CONFLICT DO NOTHING) before it answered:
// a round trip that wrote nothing, and one that could bring back a row a client had already deleted from the
// list. A route waiting here says so first (expectSnapshotRecord); a completion in this process notes the
// row once its commit has landed (noteSnapshotRecorded); the route takes that note (takeSnapshotRecorded)
// and skips its insert. A completion another process handled leaves no note: the route inserts as before.
//
// Only commands a route is waiting on are kept, so nothing builds up when no route asks. A route takes its
// entry whatever its wait did; one lost anyway (a crash of its request) expires, and every new entry first drops
// the expired ones from the head of the map (its age order). Bounded as well.

export const SNAPSHOT_RECORD_TTL_MS = 10 * 60_000;
export const SNAPSHOT_RECORD_MAX = 10_000;

// commandId -> when the route stops caring; `recorded` is set by the completion.
const waiting = new Map<string, { until: number; recorded: boolean }>();

/** A route in this process is about to wait for `commandId` (a sandbox.snapshot it enqueued). */
export function expectSnapshotRecord(commandId: string, now = Date.now()): void {
  waiting.delete(commandId);
  for (const [key, w] of waiting) {
    if (now <= w.until) break;
    waiting.delete(key);
  }
  waiting.set(commandId, { until: now + SNAPSHOT_RECORD_TTL_MS, recorded: false });
  while (waiting.size > SNAPSHOT_RECORD_MAX) {
    const oldest = waiting.keys().next().value;
    if (oldest === undefined) break;
    waiting.delete(oldest);
  }
}

/** The completion of `commandId` committed its snapshots row with the done. Call after that COMMIT. */
export function noteSnapshotRecorded(commandId: string, now = Date.now()): void {
  const w = waiting.get(commandId);
  if (!w) return;
  if (now > w.until) { waiting.delete(commandId); return; }
  w.recorded = true;
}

/** Whether this process's completion of `commandId` committed the row; forgets the command either way. */
export function takeSnapshotRecorded(commandId: string): boolean {
  const w = waiting.get(commandId);
  waiting.delete(commandId);
  return w?.recorded === true;
}

/** Test seams. */
export function __snapshotRecordCount(): number { return waiting.size; }
export function __resetSnapshotRecords(): void { waiting.clear(); }
