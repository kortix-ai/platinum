// A fresh, platform-off private mount plan. This is not a cached boot snapshot:
// SQL validates every input behind the writer locks before the terminal COMMIT.
// A refused plan rolls the WHOLE attempt back; the route then uses the ordinary
// optional savepoint/probe path once. Never recover a child after sending COMMIT.
import { sql } from 'drizzle-orm';
import { volumeMounts } from '../db/schema';
import { inOrder } from '../db/pipeline';
import { volLimits } from '../config';
import { freshMountRow, volMountPayload, type MountRow, type PreparedMount } from './mounts';
import { platformOffShareColumns } from './nodeShare';
import { VOL_V_INLINE_META, VOL_V_CHUNK_BEHIND } from './meta';

export function terminalCreateMountPlan(sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[]) {
  if (!prepared.length || prepared.length > volLimits(orgId).volMaxMountsPerSandbox) return null;
  const rows: ReturnType<typeof freshMountRow>[] = [];
  for (const p of prepared) {
    const share = platformOffShareColumns(orgId, p.share);
    if (!share || !p.optional || p.shareFallback === 'refuse' || p.exclusive || p.mountPath === '/'
      || p.vol.deleteWithSandbox !== false || p.pinnedCommitId) return null;
    rows.push(freshMountRow(p, sandboxId, orgId, hostId, share));
  }
  // All policy thresholds currently end at CHUNK_BEHIND. SQL clamps later
  // capabilities to that threshold; none of the policy arithmetic uses vol_v.
  const variants: Record<string, unknown> = {};
  for (let v = VOL_V_INLINE_META; v <= VOL_V_CHUNK_BEHIND; v++) {
    variants[v] = rows.map((r, i) => ({ r, p: prepared[i]! }))
      .sort((a, b) => a.r.mountPath < b.r.mountPath ? -1 : a.r.mountPath > b.r.mountPath ? 1 : 0)
      .map(({ r, p }) => volMountPayload(r as MountRow, p.commit, v,
        p.vol.volFormat ?? 1, p.vol.durability));
  }
  // Do not serialize hostId: on terminal placement it is a SQL expression.
  // syncMode and fork no longer shape the payload; they stay in the checks
  // because sandbox_spawn_validate_mount_plan (migration 0190) compares them.
  const checks = rows.map((r, i) => {
    const p = prepared[i]!;
    return { id: r.id, volumeId: r.volumeId, mountPath: r.mountPath, subPath: r.subPath, readOnly: r.readOnly,
      baseCommitId: r.baseCommitId, mountedCommitId: r.mountedCommitId, shareFallbackReason: r.shareFallbackReason,
      syncMode: p.vol.syncMode, volFormat: p.vol.volFormat ?? 1, durability: p.vol.durability ?? 'async',
      fork: !!p.vol.forkedFromVolumeId, commit: p.commit };
  });
  return { sandboxId, orgId, rows, checks, variants };
}
export type TerminalCreateMountPlan = NonNullable<ReturnType<typeof terminalCreateMountPlan>>;

/** Synchronously queued behind the parent rows. Joins every reply, including
 * a failed INSERT and aborted checks, before the connection may be retried. */
export function writeTerminalCreateMounts(tx: any, plan: TerminalCreateMountPlan): Promise<void> {
  const ids = [...new Set(plan.rows.map(r => r.volumeId))].sort();
  const sent = inOrder(tx, [
    sql`SELECT set_config('pt.mount_prior_timeout', current_setting('lock_timeout'), true),
               set_config('lock_timeout', '2000ms', true)`,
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
