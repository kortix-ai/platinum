/**
 * An operator discards a mount generation that can not save its writes.
 *
 * WHY. A mount whose commit can never land (its host disk filled up under a
 * 10 PiB class volume's epoch files, or its state could not be loaded after a
 * restart) keeps its writes on its host and retries for as long as the host
 * keeps them: the row stays unflushed or lost, the sandbox's next start waits
 * for it, and nothing an API caller can do ends it. This is the explicit way
 * out: the host deletes the generation's local state (vold Daemon.Discard,
 * host command volume.discard), and the row ends as a lost mount does (a live
 * sandbox's next start remounts the volume at its head; a deleted sandbox's
 * row ends). Every write since the mount's last landed commit is gone for
 * good; the caller must say so (confirm_data_loss) and give a reason, and the
 * request is audited with what it drops.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts } from '../db/schema';

export const VOL_DISCARD_OP = 'volume.discard';
/** The row states a discard takes: a mount holding writes no commit can save, or one its host lost. */
export const DISCARDABLE_STATES = ['unflushed', 'lost'] as const;

type Row = typeof volumeMounts.$inferSelect;

export type DiscardRefusal = { ok: false; status: 404 | 409; code: string; error: string };
export type DiscardQueued = { ok: true; mount: Row; commandId: string; dataLost: string };

/** What a discard of this row drops, in words, for the caller and the audit row. */
export function dataLostOf(m: Pick<Row, 'id' | 'generation' | 'hostId' | 'dirtyBytes' | 'lastCommitId' | 'baseCommitId'>): string {
  const since = m.lastCommitId ?? m.baseCommitId ?? 'the mount\'s base';
  const bytes = Number(m.dirtyBytes ?? 0);
  return `every write mount ${m.id} generation ${m.generation} made since commit ${since} (${bytes} bytes last reported, possibly more) ` +
    `is deleted from host ${m.hostId} and can not be recovered; the volume keeps its head`;
}

/**
 * Sends one live row's generation to its host to be discarded. Refused for a
 * row in any other state (an attached mount is detached without a commit
 * instead), and for one with no host to hold its state.
 */
export async function discardMount(mountId: string, reason: string): Promise<DiscardRefusal | DiscardQueued> {
  const [m] = await db.select().from(volumeMounts).where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt))).limit(1);
  if (!m) return { ok: false, status: 404, code: 'not_found', error: 'no live mount with this id' };
  if (!(DISCARDABLE_STATES as readonly string[]).includes(m.state)) {
    return { ok: false, status: 409, code: 'not_discardable', error: `the mount is ${m.state}: only an unflushed or lost mount is discarded (detach an attached one without a commit)` };
  }
  if (!m.hostId) return { ok: false, status: 409, code: 'no_host', error: 'the mount names no host to hold its state' };
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const commandId = await enqueueHostCommand({ hostId: m.hostId, sandboxId: m.sandboxId, op: VOL_DISCARD_OP,
    payload: { sandboxId: m.sandboxId, mountId: m.id, volumeId: m.volumeId, generation: Number(m.generation), reason } } as any);
  return { ok: true, mount: m, commandId, dataLost: dataLostOf(m) };
}

/**
 * A volume.discard that ran: the host dropped the generation (or never had
 * it), so the row ends as a lost mount does, through the host report path
 * (reportMount), fenced to the host and generation the command named. A
 * failed one leaves the row as it was.
 */
export async function onDiscardComplete(cmd: { hostId: string }, status: string, p: { mountId?: string; generation?: number; reason?: string }, r: Record<string, unknown>): Promise<void> {
  if (status !== 'done' || !p.mountId || !p.generation) return;
  const { reportMount } = await import('./mounts');
  const dropped = Number(r.droppedBytes ?? 0);
  await reportMount(cmd.hostId, p.mountId, {
    state: 'lost', generation: Number(p.generation), code: 'discarded', dirtyBytes: 0,
    error: `discarded by an operator (${String(p.reason ?? '').slice(0, 200)}): ${dropped} unsaved bytes since commit ${String(r.lastCommitId ?? 'unknown')} were deleted on its host`
      + (r.found === false ? ' (the host held nothing of this generation)' : ''),
  });
}
