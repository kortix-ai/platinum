// WHICH USER SNAPSHOT THIS CONTROL PLANE SENT, AND WHAT ITS ROW WILL SAY.
//
// A host's completion of a sandbox.snapshot names its command and nothing else: no sandbox, no snapshot id,
// no org. The ordinary completion (api/hosts.ts) reads the command first to learn them, then signs and
// inserts the snapshots row in a transaction of its own: 4 round trips before the waiting
// POST /v1/sandboxes/:id/snapshot hears. POST /:id/snapshot knows all of it when it enqueues, so for an org
// with hosts.complete_pipelined_snapshot it notes it here, keyed by the command, and that command's
// completion (only it, and only once) may commit in ONE round trip (completeSnapshotInOneTrip).
//
// A hint, never an authority: the one-trip statement finalizes the command only when the command row itself
// says the same (this host, op sandbox.snapshot, the sandbox, the snapshot id, its kind and durability), and
// anything that does not hold rolls back to the ordinary path. Entries live SNAPSHOT_HINT_TTL_MS (the route
// waits 180 s, the command's visibility timeout is minutes): a note whose report went to another control
// plane is never taken, so every note first drops the expired ones from the head of the map (its age order);
// past SNAPSHOT_HINT_MAX the oldest go first.

export const SNAPSHOT_HINT_TTL_MS = 30 * 60_000;
export const SNAPSHOT_HINT_MAX = 100_000;

export type SnapshotCaptureHint = {
  sandboxId: string;
  snapshotId: string;
  hostId: string;
  orgId: string;
  /** payload.snapshotKind: 'user' for POST /:id/snapshot (its row is metered), null for a fork's own. */
  kind: 'user' | null;
  /** payload.durable as POST decided it (snapshotsDurable.ts). */
  durable: boolean;
};

const hints = new Map<string, SnapshotCaptureHint & { at: number }>();

/** The sandbox.snapshot `commandId` was just enqueued with these facts, for an org with the setting. */
export function noteSnapshotCapture(commandId: string | null | undefined, h: SnapshotCaptureHint, now = Date.now()): void {
  if (!commandId || !h.sandboxId || !h.snapshotId || !h.hostId || !h.orgId) return;
  hints.delete(commandId); // re-inserted last: the Map's order is the age order
  for (const [key, old] of hints) {
    if (now - old.at <= SNAPSHOT_HINT_TTL_MS) break;
    hints.delete(key);
  }
  hints.set(commandId, { ...h, at: now });
  while (hints.size > SNAPSHOT_HINT_MAX) {
    const oldest = hints.keys().next().value;
    if (oldest === undefined) break;
    hints.delete(oldest);
  }
}

/** The completion of `commandId`: its hint, removed (it is tried once). Undefined when none, or expired. */
export function takeSnapshotCapture(commandId: string, now = Date.now()): SnapshotCaptureHint | undefined {
  const h = hints.get(commandId);
  if (!h) return undefined;
  hints.delete(commandId);
  if (now - h.at > SNAPSHOT_HINT_TTL_MS) return undefined;
  const { at: _at, ...hint } = h;
  return hint;
}

/** Test seams. */
export function __snapshotHintCount(): number { return hints.size; }
export function __resetSnapshotHints(): void { hints.clear(); }
