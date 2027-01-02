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

import { and, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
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
 * Why markHostMountsLost marked a row lost. Only such a row (or one marked
 * before it said so, error null) comes back to mounted when its host lists
 * it again with the sandbox still running there (hostVolSave): every other
 * lost row (its host restarted, its replica or fast-acked data was lost)
 * names what was lost, and stays lost.
 */
export const HOST_LOST_ERROR = 'its host stopped answering; the mount is lost unless the host comes back with it';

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
  // lost -> unmounting: a half done detach goes on once its host is back.
  lost: ['pending', 'mounted', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'],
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
export async function detachOf(ex: Tx, commandId: string | null): Promise<Pick<typeof hostCommands.$inferSelect, 'id' | 'op' | 'status' | 'createdAt' | 'payload' | 'result'> | null> {
  const [cmd] = await ex.select({ id: hostCommands.id, op: hostCommands.op, status: hostCommands.status, createdAt: hostCommands.createdAt, payload: hostCommands.payload, result: hostCommands.result })
    .from(hostCommands).where(eq(hostCommands.id, commandId ?? '')).limit(1);
  return cmd ?? null;
}

/**
 * A detach is half done once the guest has unmounted the volume and the rest is
 * its host's alone: the disk is not out of the VM yet (a guest that stands still
 * does not let go of one), or the last save failed. The host says so in the
 * result of its volume.unmount, and each resend carries it on in its payload:
 * what the host answers next ("the guest did not answer, nothing changed") does
 * not know of it. Such a mount serves nothing, and only its host knows whether
 * all of it is saved. So it is sent again until that host answers that the disk
 * is closed: saved, and the mount ends, or not, and it is unflushed. Nothing
 * else ends it, parks it or mounts it again: not a stop of the sandbox, which
 * only ends what the detach waited for, nor a start, a delete or a move, nor
 * what the host reports meanwhile of a mount that is still open. Lost with its
 * host, it waits for that one to come back, or until the host is given up
 * (mounts.ts endSoleMountsOnLostHosts).
 */
export function detachHalfDone(cmd: { op: string; payload: unknown; result: unknown }): boolean {
  const r = cmd.result as any;
  return cmd.op === 'volume.unmount' && (r?.unmounted === true || r?.code === 'commit_failed' || (cmd.payload as any)?.unmounted === true);
}
export const DETACH_HALF_DONE = 'the volume is unmounted in the sandbox, but its host has not released the disk yet; the detach is retried by itself';
/** The same in SQL, of the detach that the mount row `m` (its name in the query) was last sent: one look by its key, whatever the plan around it. */
export const detachIsHalfDone = (m = 'm') => sql.raw(`COALESCE((SELECT d.op = 'volume.unmount'
    AND ('true' IN (d.payload->>'unmounted', d.result->>'unmounted') OR d.result->>'code' = 'commit_failed')
  FROM host_commands d WHERE d.id = ${m}.command_id), false)`);
/** The row `m` waits for its host's answer to such a detach. */
export const halfDetached = (m = 'm') => sql`((${sql.raw(m)}.state = 'unmounting' OR ${sql.raw(m)}.state = 'lost' AND ${sql.raw(m)}.error = ${HOST_LOST_ERROR})
  AND ${detachIsHalfDone(m)})`;

/**
 * The detach that a mount still waits for, null when there is none: the one it
 * was sent last while it is unmounting; one that is half done on a host that
 * stopped answering; and one that its host still works on when the stop of its
 * sandbox has parked the mount, as only that host knows which of the two saved
 * it. One that never ran, or failed, has no say in a parked mount any more.
 */
export async function detachAwaited(ex: Tx, m: { state: string; error: string | null; commandId: string | null }): ReturnType<typeof detachOf> {
  if (!['unmounting', 'parked', 'lost'].includes(m.state)) return null;
  const cmd = await detachOf(ex, m.commandId);
  if (!cmd || m.state === 'unmounting') return cmd;
  const waits = m.state === 'parked' ? cmd.op === 'volume.unmount' && cmd.status === 'in_progress' : m.error === HOST_LOST_ERROR && detachHalfDone(cmd);
  return waits ? cmd : null;
}

/** What a guarded write re-checks besides the from-states: the row as the caller read it. */
type MountFence = {
  /** The host the row must still be placed on. */
  hostId?: string | null;
  /** The generation the row must still be at. */
  generation?: number | null;
  /** The newest generation the row may be at (a device change answers the generation it moved to: never backwards). */
  generationAtMost?: number | null;
  /** The command the row must still name (a detach in flight). */
  commandId?: string | null;
};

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
  const where: SQL[] = [eq(volumeMounts.id, id), isNull(volumeMounts.unmountedAt), inArray(volumeMounts.state, [...from])];
  if (fence.hostId !== undefined) where.push(fence.hostId === null ? isNull(volumeMounts.hostId) : eq(volumeMounts.hostId, fence.hostId));
  if (fence.generation !== undefined && fence.generation !== null) where.push(eq(volumeMounts.generation, fence.generation));
  if (fence.generationAtMost !== undefined && fence.generationAtMost !== null) where.push(lte(volumeMounts.generation, fence.generationAtMost));
  if (fence.commandId !== undefined) where.push(fence.commandId === null ? isNull(volumeMounts.commandId) : eq(volumeMounts.commandId, fence.commandId));
  return ex.update(volumeMounts).set(set).where(and(...where)).returning();
}
