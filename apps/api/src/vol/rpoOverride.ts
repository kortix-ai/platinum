/**
 * A mount's bounded RPO, overridden by an operator, live (docs/internal/vol-rpo.md).
 *
 * WHY. On 2026-11-05 main2's /work saves were index-bound and the bounded RPO
 * held its writes to the drain; relaxing that for one box meant restarting it,
 * because a mount's policy only changes when the mount opens. An override is
 * now one row (volume_mounts.rpo_target_override_s) the control plane sends on
 * every open (mounts.ts rpoOverrideOf), and one host command (volume.rpo) that
 * the mount's host applies at once (vold Mount.SetRpoTarget): no restart.
 *
 * Values: seconds (5..86400), -1 off, null the configured target again.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { volRpoEnabled } from '../config';
import { rpoPolicy } from './policy';

export const VOL_RPO_OP = 'volume.rpo';
export const RPO_OVERRIDE_MIN_S = 5;
export const RPO_OVERRIDE_MAX_S = 86_400;

/** Whether v is a valid override: seconds in range, -1 (off) or null (clear). */
export function validRpoOverride(v: unknown): v is number | null {
  return v === null || v === -1 || (Number.isInteger(v) && (v as number) >= RPO_OVERRIDE_MIN_S && (v as number) <= RPO_OVERRIDE_MAX_S);
}

/**
 * The target the host applies for a mount with this override: the override,
 * else what mountPolicy gives a mount of the org (the configured target, or
 * -1 where the org's RPO is off).
 */
export function effectiveRpoTarget(orgId: string, override: number | null): number {
  if (override !== null) return override;
  return volRpoEnabled(orgId) ? rpoPolicy().targetS : -1;
}

export type RpoOverrideResult =
  | { ok: true; mountId: string; override: number | null; target: number; hostId: string | null; commandId: string | null }
  | { ok: false; code: 'not_found' | 'read_only'; error: string };

/**
 * Sets (or clears, null) a live mount's override, and sends it to its host.
 * The row is written first: a host that misses the command (down, older)
 * still gets the override at the mount's next open.
 */
export async function setMountRpoOverride(mountId: string, override: number | null): Promise<RpoOverrideResult> {
  const [m] = await db.select({ id: volumeMounts.id, orgId: volumeMounts.orgId, sandboxId: volumeMounts.sandboxId, hostId: volumeMounts.hostId, readOnly: volumeMounts.readOnly })
    .from(volumeMounts).where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt))).limit(1);
  if (!m) return { ok: false, code: 'not_found', error: 'no live mount with this id' };
  if (m.readOnly) return { ok: false, code: 'read_only', error: 'a read-only mount writes nothing: it has no RPO' };
  await db.update(volumeMounts).set({ rpoTargetOverrideS: override }).where(eq(volumeMounts.id, mountId));
  const target = effectiveRpoTarget(m.orgId, override);
  let commandId: string | null = null;
  if (m.hostId) {
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    commandId = await enqueueHostCommand({ hostId: m.hostId, sandboxId: m.sandboxId, op: VOL_RPO_OP,
      payload: { sandboxId: m.sandboxId, mountId, rpoTargetS: target } } as any);
  }
  return { ok: true, mountId, override, target, hostId: m.hostId, commandId };
}
