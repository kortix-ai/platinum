// A fresh plain required or platform-off optional private mount plan, not a
// cached boot snapshot: SQL validates inputs behind the writer locks before COMMIT.
// A refused plan rolls the WHOLE attempt back; the route then uses the ordinary
// mount preparation path once. Never recover a child after sending COMMIT.
import { sql } from 'drizzle-orm';
import { volumeMounts } from '../db/schema';
import { inOrder } from '../db/pipeline';
import { volLimits } from '../config';
import { freshMountRow, mountedImages, mountedImagesSql, volMountPayload, type MountRow, type PreparedMount } from './mounts';
import { shareColumns } from './nodeShare';
import { VOL_V_INLINE_META, VOL_V_CHUNK_BEHIND } from './meta';
import { VOL_FORMAT_CHUNKED } from './service';

/** A required plain private mount has no host-dependent share decision and no
 * optional child recovery. Keep every other share form on its existing path. */
export function requiredPrivateMount(p: PreparedMount): boolean {
  return !p.optional && p.share === undefined && p.shareFallback === undefined;
}

export function terminalCreateMountPlan(sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[]) {
  if (!prepared.length || prepared.length > volLimits(orgId).volMaxMountsPerSandbox) return null;
  const rows: ReturnType<typeof freshMountRow>[] = [];
  for (const p of prepared) {
    // The plan covers plain required mounts and optional share "node"
    // requests on block volumes (they run private). Shared volumes never.
    const plain = requiredPrivateMount(p);
    if (p.sharedfs || (!plain && (p.share !== 'node' || !p.optional)) || p.exclusive || p.mountPath === '/'
      || p.vol.deleteWithSandbox !== false || p.pinnedCommitId) return null;
    rows.push(freshMountRow(p, sandboxId, orgId, hostId, shareColumns(p.share)));
  }
  // All policy thresholds currently end at CHUNK_BEHIND. SQL clamps later
  // capabilities to that threshold; none of the policy arithmetic uses vol_v.
  const variants: Record<string, unknown> = {};
  for (let v = VOL_V_INLINE_META; v <= VOL_V_CHUNK_BEHIND; v++) {
    variants[v] = rows.map((r, i) => ({ r, p: prepared[i]! }))
      .sort((a, b) => a.r.mountPath < b.r.mountPath ? -1 : a.r.mountPath > b.r.mountPath ? 1 : 0)
      .map(({ r, p }) => volMountPayload(r as MountRow, p.commit, v, p.vol.syncMode,
        p.vol.durability, !!p.vol.forkedFromVolumeId));
  }
  // Do not serialize hostId: on terminal placement it is a SQL expression.
  const checks = rows.map((r, i) => {
    const p = prepared[i]!;
    return { id: r.id, volumeId: r.volumeId, mountPath: r.mountPath, subPath: r.subPath, readOnly: r.readOnly,
      baseCommitId: r.baseCommitId, mountedCommitId: r.mountedCommitId, required: !p.optional,
      shareFallbackReason: r.shareFallbackReason ?? null,
      // The row must still be format 2 (prepareOne refused any other).
      syncMode: p.vol.syncMode, volFormat: VOL_FORMAT_CHUNKED, durability: p.vol.durability ?? 'async',
      fork: !!p.vol.forkedFromVolumeId, commit: p.commit };
  });
  return { sandboxId, orgId, rows, checks, variants, images: mountedImages(prepared) };
}
export type TerminalCreateMountPlan = NonNullable<ReturnType<typeof terminalCreateMountPlan>>;

/** Synchronously queued behind the parent rows. Joins every reply, including
 * a failed INSERT and aborted checks, before the connection may be retried. */
export function writeTerminalCreateMounts(tx: any, plan: TerminalCreateMountPlan): Promise<void> {
  const ids = [...new Set(plan.rows.map(r => r.volumeId))].sort();
  // The mounted versions read again FOR SHARE (mounts.ts mountedImages: a
  // redaction may have scrubbed one since it was prepared). The lock is what
  // this read is for: a redaction's final transaction that locked the version
  // first is waited for, and one that comes later waits for this create and
  // then sees its row. The comparison is the plan check's: it reads the image
  // sha after this read and refuses a changed one (PTA05 "terminal mount
  // commit bytes changed"). This create takes no volume row lock of its own
  // (the rows' foreign key takes KEY SHARE).
  const imagesQ = mountedImagesSql(plan.images);
  const sent = inOrder(tx, [
    sql`SELECT set_config('pt.mount_prior_timeout', current_setting('lock_timeout'), true),
               set_config('lock_timeout', '2000ms', true)`,
    ...(imagesQ ? [imagesQ] : []),
    // Keep ordinary insertMountRows/assertSingleWriter order: FK locks first,
    // then rootvol shared locks in volume-id order, then live writer checks.
    tx.insert(volumeMounts).values(plan.rows),
    ...ids.map(id => sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`rootvol:${id}`}))`),
    sql`SELECT sandbox_spawn_validate_mount_plan(${plan.sandboxId}, ${plan.orgId}, ${JSON.stringify(plan.checks)}::jsonb)`,
    sql`SELECT set_config('lock_timeout', current_setting('pt.mount_prior_timeout'), true)`,
  ]);
  const first = Promise.all(sent);
  first.catch(() => {});
  return Promise.allSettled(sent).then(() => first).then(() => {});
}
