// The volume_mounts.state machine in one place: the states (the column's
// CHECK, volume_mounts_state_ck), the subsets the code asks about, the moves
// any writer may make, and the guarded UPDATE that makes one.
//
// A mount's effective state is more than this column (unmounted_at ends it,
// retry_at holds it, generation and host_id fence it, command_id names the
// detach in flight), so a write that decided from a read must re-check what it
// read in its own WHERE: a start, a stop, a detach or a host report can move
// the row in between, and a write by id alone overwrote them (a report from a
// fenced host rolled a re-pointed row's generation back; a boot re-point undid
// a detach in flight; a late pull completion revived a parked mount).

import { and, eq, inArray, isNull, lte, type SQL } from 'drizzle-orm';
import { hostCommands, volumeMounts } from '../db/schema';

type Tx = any;

/** Every state the column may hold (the CHECK volume_mounts_state_ck). */
export const MOUNT_STATES = ['pending', 'mounted', 'pulling', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'] as const;
export type MountState = (typeof MOUNT_STATES)[number];

/** States in which a mount is attached to a running guest (or about to be), or still saving its last writes. */
export const LIVE_MOUNT_STATES = ['pending', 'mounted', 'pulling', 'unmounting', 'unflushed'] as const satisfies readonly MountState[];
/** Mount states that pin a volume: delete refuses while any row is in one of them. */
export const BUSY_MOUNT_STATES = [...LIVE_MOUNT_STATES, 'parked'] as const satisfies readonly MountState[];
/** Attached to a running guest, which a wait on every mount covers (no detach, no save in flight). */
export const ATTACHED_MOUNT_STATES = ['pending', 'mounted', 'pulling'] as const satisfies readonly MountState[];
/** A device still held by the mount's last host: a second generation must never be opened next to it (root and exclusive mounts). */
export const DEVICE_HELD_STATES = ['mounted', 'pending', 'pulling', 'unmounting'] as const satisfies readonly MountState[];
/**
 * What markHostMountsLost takes to lost: every live row but an unflushed one
 * (its overlays come back with a rebooting host). Not a parked one either: a
 * stopped sandbox's mount has no VM to lose; it is at its last commit, or its
 * overlay waits on that host's disk exactly like an unflushed one, and its
 * next start remounts it either way. Taken to lost, nothing ever brought it
 * back: the host's return revives only the mounts it lists for a running
 * sandbox, so the row stayed lost until the sandbox started or was deleted
 * (prod 2026-11-25: 1,844 open lost rows, nearly all on archived sandboxes
 * whose hosts were back), read as a lost device by the volume's health and as
 * a pin to that host by the next start.
 */
export const HOST_LOSABLE_STATES = LIVE_MOUNT_STATES.filter((s) => s !== 'unflushed') as readonly MountState[];

/**
 * The moves a writer may make. A self-move is a re-point or a refresh of the
 * same state (a pending row re-pointed again, a mounted report of a mounted
 * row). 'unmounted' ends the row; a 'failed' row ends too unless it is a held
 * optional mount, which the retry loop takes back to pending.
 */
export const MOUNT_TRANSITIONS: Readonly<Record<MountState, readonly MountState[]>> = {
  pending: ['pending', 'mounted', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  mounted: ['pending', 'mounted', 'pulling', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  pulling: ['pending', 'mounted', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  unmounting: ['mounted', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  // unflushed -> unmounting: its save landed after all, during its detach.
  unflushed: ['pending', 'mounted', 'unmounting', 'unflushed', 'unmounted', 'parked', 'lost', 'failed'],
  // parked -> unmounting: the detach of a shared-volume attachment a running
  // guest got back from its start (api/volumes.ts parkedShareInGuest).
  parked: ['pending', 'mounted', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  lost: ['pending', 'mounted', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
  failed: ['pending', 'failed', 'parked', 'unmounted'],
  unmounted: [],
};

export const isMountState = (s: unknown): s is MountState => typeof s === 'string' && (MOUNT_STATES as readonly string[]).includes(s);

/** Whether `from` may move to `to` (MOUNT_TRANSITIONS). */
export function canMoveMount(from: MountState, to: MountState): boolean {
  return MOUNT_TRANSITIONS[from].includes(to);
}

/**
 * The detach that a mount names (command_id), null when it names none. While
 * the sandbox runs, a mount that is being detached is that command's alone:
 * as long as it runs, nothing else ends the mount or gives it back, and a
 * second detach waits for it; once it is done, the mount ends; once it has
 * failed, the mount is there again, or the detach is sent anew.
 */
export async function detachOf(ex: Tx, commandId: string | null): Promise<Pick<typeof hostCommands.$inferSelect, 'id' | 'op' | 'status' | 'createdAt' | 'payload'> | null> {
  const [cmd] = await ex.select({ id: hostCommands.id, op: hostCommands.op, status: hostCommands.status, createdAt: hostCommands.createdAt, payload: hostCommands.payload })
    .from(hostCommands).where(eq(hostCommands.id, commandId ?? '')).limit(1);
  return cmd ?? null;
}

/** What a guarded write re-checks besides the from-states: the row as the caller read it. */
export type MountFence = {
  /** The host the row must still be placed on. */
  hostId?: string | null;
  /** The generation the row must still be at. */
  generation?: number | null;
  /** The newest generation the row may be at (a device change answers the generation it moved to: never backwards). */
  generationAtMost?: number | null;
  /** The command the row must still name (an attach or a detach in flight). */
  commandId?: string | null;
  /** The state (or one of the states) the row must still be in, for a write that names no from-states. */
  state?: MountState | readonly MountState[];
};

/** The conditions of `fence`, for a WHERE. */
export function fenceSql(fence: MountFence): SQL[] {
  const where: SQL[] = [];
  if (fence.hostId !== undefined) where.push(fence.hostId === null ? isNull(volumeMounts.hostId) : eq(volumeMounts.hostId, fence.hostId));
  if (fence.generation !== undefined && fence.generation !== null) where.push(eq(volumeMounts.generation, fence.generation));
  if (fence.generationAtMost !== undefined && fence.generationAtMost !== null) where.push(lte(volumeMounts.generation, fence.generationAtMost));
  if (fence.commandId !== undefined) where.push(fence.commandId === null ? isNull(volumeMounts.commandId) : eq(volumeMounts.commandId, fence.commandId));
  if (fence.state !== undefined) where.push(typeof fence.state === 'string' ? eq(volumeMounts.state, fence.state) : inArray(volumeMounts.state, [...fence.state]));
  return where;
}

/**
 * The UPDATE that moves a live mount row only while it is still in one of
 * `from` (and still matches `fence`), returning the rows it moved: none when
 * the row moved on meanwhile, which the caller must treat as "someone else
 * decided". `set.state` (when a literal) must be a move MOUNT_TRANSITIONS
 * allows from each of `from`; a write that leaves the state as it is passes
 * none. Returned unsent (a query builder), so callers can send several at once.
 */
export function guardedMountUpdate(ex: Tx, id: string, from: readonly MountState[], set: Record<string, unknown>, fence: MountFence = {}) {
  if (!from.length) throw new Error('guardedMountUpdate: no from-state');
  const to = set.state;
  if (typeof to === 'string') {
    if (!isMountState(to)) throw new Error(`guardedMountUpdate: ${JSON.stringify(to)} is not a mount state`);
    for (const f of from) if (!canMoveMount(f, to)) throw new Error(`guardedMountUpdate: a mount may not move ${f} -> ${to}`);
  }
  const where: SQL[] = [eq(volumeMounts.id, id), isNull(volumeMounts.unmountedAt), inArray(volumeMounts.state, [...from]), ...fenceSql(fence)];
  return ex.update(volumeMounts).set(set).where(and(...where)).returning();
}
