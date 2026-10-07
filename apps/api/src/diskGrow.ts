// Live growth of a running sandbox's own disk.
//
// A guest that fills its disk fails every write, and the self-heal can only
// sweep /tmp (reconciler §3.55). Prod 2026-10-07: Kortix sessions on 40 GB
// disks sat at 100% for hours, full of their own Docker images and package
// stores, with every self-heal freeing 0 bytes, and /resize could only help a
// stopped box by cold-booting it. The host now grows a running guest's disk in
// place (host-agent disk_grow.go: Cloud Hypervisor resize-disk, then an online
// ext4 grow), so the space arrives without a restart: on request (/resize of a
// running box) or by itself (limits.disk_autogrow_max_gb).
//
// disk_gb stays the one truth: the box is billed and reserved at it, and every
// cold boot grows the disk to it. A grow raises it first (reserve the extra GB
// on the host, settle billing at the old size, record the grow, enqueue
// sandbox.grow_disk), and the reconciler sends the grow again while the guest
// still reports a smaller filesystem, so a host restart or a busy VM only
// delays it. A guest that cannot grow its filesystem online at all goes back
// to its old size and is not asked again, so nobody pays for space they
// cannot use.

import { sql } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { sandboxes } from './db/schema';
import { reserveCapacity, releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { finalizeInterval, noteDeferredSettlement } from './billingFinalize';
import { cfgNumber, K, orgSpecLimits, orgPoolLimits } from './config';
import { creditGateBlockReason } from './billingGate';
import { recordHostEvent } from './hostEvents';
import { regionScope } from './regionSql';
import { isRootSandbox } from './vol/rootVolume';

/** Starts every host refusal that must not be retried (host-agent disk_grow.go growDiskUnsupported). */
export const GROW_UNSUPPORTED = 'grow_disk unsupported: ';

const GIB = 2 ** 30;
/** Auto-grow fires at this share of the guest's own disk used. */
export const AUTOGROW_AT_PCT = 90;
/** Minutes between grows of one box: the heartbeat needs a turn to report the new size. */
const GROW_COOLDOWN_MIN = 5;
/** Sends of one grow before it is undone. */
const GROW_MAX_TRIES = 3;

/** The size an auto-grow moves a disk to: +50%, at least +10 GB, never past maxGb. */
export function autoGrowTargetGb(diskGb: number, maxGb: number): number | null {
  if (!(maxGb > diskGb)) return null;
  return Math.min(maxGb, Math.max(diskGb + 10, Math.ceil(diskGb * 1.5)));
}

/** Whether the guest still reports a filesystem well short of the disk it is billed for. */
export function growNotLanded(diskGb: number, fsTotalBytes: number | null | undefined): boolean {
  return fsTotalBytes != null && fsTotalBytes > 0 && fsTotalBytes < diskGb * GIB * 0.9;
}

export type GrowSbx = {
  id: string; orgId: string; hostId: string;
  cpu: number; ramMb: number; diskGb: number; createdBy: string | null;
};
export type GrowResult = { ok: true } | { ok: false; code: 'capacity' | 'operation_in_progress'; message: string };

/**
 * Raise a RUNNING sandbox's disk to newDiskGb and have its host grow it live.
 * The caller has checked newDiskGb against the org's caps.
 */
export async function growRunningDisk(sbx: GrowSbx, newDiskGb: number, by: 'api' | 'auto'): Promise<GrowResult> {
  const delta = newDiskGb - sbx.diskGb;
  if (delta <= 0) return { ok: true };
  if (!await reserveCapacity(sbx.hostId, { cpu: 0, ramMb: 0, diskGb: delta })) {
    return { ok: false, code: 'capacity', message: `the sandbox's host has no room for ${delta} GB more disk` };
  }
  let grown: any[];
  try {
    // Settle at the old size first, as /resize does: the meter prices an
    // interval from the row as it reads it, so seconds used at the old size
    // would be billed at the new one.
    try {
      const flush = await finalizeInterval({
        spec: { sandboxId: sbx.id, orgId: sbx.orgId, userId: sbx.createdBy,
                cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
        endAt: new Date(), computeUntil: true, terminal: false,
      });
      if (flush.deferred) noteDeferredSettlement(sbx.id, 'disk grow');
    } catch (e: any) {
      console.error(`[billing] disk grow flush FAILED for ${sbx.id} — its old-size seconds will re-price: ${e?.message ?? e}`);
    }
    grown = await db.execute(sql`
      UPDATE ${sandboxes}
         SET disk_gb = ${newDiskGb},
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('diskGrow', jsonb_build_object(
               'from', ${sbx.diskGb}::int, 'to', ${newDiskGb}::int, 'by', ${by}::text, 'at', now(), 'tries', 1))
       WHERE id = ${sbx.id} AND state = 'running' AND deleted_at IS NULL
         AND host_id = ${sbx.hostId} AND disk_gb = ${sbx.diskGb}
       RETURNING id`) as any[];
  } catch (e) {
    await releaseCapacity(sbx.hostId, 0, 0, delta).catch(() => {});
    throw e;
  }
  if (!grown.length) {
    await releaseCapacity(sbx.hostId, 0, 0, delta).catch(() => {});
    return { ok: false, code: 'operation_in_progress', message: 'the sandbox is no longer running at that size' };
  }
  // The row now says newDiskGb; a send that fails here is sent again by autoGrowDisks.
  await sendGrow(sbx.hostId, sbx.id, newDiskGb)
    .catch((e: any) => console.warn(`[disk-grow] ${sbx.id} enqueue failed, the reconciler re-sends: ${e?.message ?? e}`));
  return { ok: true };
}

function sendGrow(hostId: string, sandboxId: string, diskGb: number) {
  return enqueueHostCommand({ hostId, sandboxId, op: 'sandbox.grow_disk', payload: { sandboxId, diskGb } });
}

/**
 * Put a box back to the size it had before its grow, once, and stop growing it.
 * The extra GB go back to the host only while the box still holds its
 * reservation there; a stop already released the box at the grown size.
 */
async function undoGrow(sandboxId: string, diskGb: number, reason: string): Promise<void> {
  const rows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET disk_gb = (metadata->'diskGrow'->>'from')::int,
           metadata = metadata || jsonb_build_object('diskGrow',
             (metadata->'diskGrow') || jsonb_build_object('unsupported', ${reason.slice(0, 300)}::text))
     WHERE id = ${sandboxId} AND disk_gb = ${diskGb}
       AND (metadata->'diskGrow'->>'to')::int = ${diskGb}
       AND (metadata->'diskGrow'->>'unsupported') IS NULL
     RETURNING host_id, state, (metadata->'diskGrow'->>'from')::int AS from_gb`) as any[];
  const r = rows[0];
  if (!r) return;
  if (r.state === 'running' && r.host_id) await releaseCapacity(r.host_id, 0, 0, diskGb - r.from_gb);
  recordHostEvent({
    hostId: r.host_id, sandboxId, kind: 'vm_disk_grown', severity: 'warn',
    message: `disk could not grow live to ${diskGb} GB; back to ${r.from_gb} GB`,
    context: { diskGb, fromGb: r.from_gb, reason },
  });
}

/** sandbox.grow_disk completion (api/hosts.ts /commands/complete). */
export async function settleDiskGrow(
  cmd: { hostId: string; sandboxId: string | null; payload: unknown },
  status: string, errorMessage: string | undefined, result: any,
): Promise<void> {
  const diskGb = Number((cmd.payload as any)?.diskGb);
  if (!cmd.sandboxId || !Number.isFinite(diskGb)) return;
  if (status === 'done') {
    if (result?.deferred) return; // the VM was busy; the reconciler re-sends
    recordHostEvent({
      hostId: cmd.hostId, sandboxId: cmd.sandboxId, kind: 'vm_disk_grown', severity: 'info',
      message: `disk grown live to ${diskGb} GB`, context: result ?? {},
    });
    return;
  }
  if (status === 'failed' && errorMessage?.startsWith(GROW_UNSUPPORTED)) {
    await undoGrow(cmd.sandboxId, diskGb, errorMessage.slice(GROW_UNSUPPORTED.length));
  }
}

/**
 * Reconciler step: grow running disks that are nearly full, and re-send grows
 * that have not landed. Off while limits.disk_autogrow_max_gb is 0, except for
 * re-sending a grow someone asked for.
 */
export async function autoGrowDisks(): Promise<void> {
  const maxGb = cfgNumber(K.DISK_AUTOGROW_MAX_GB);
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.created_by,
           (s.metadata->'vmDisk'->>'usedPct')::int     AS used_pct,
           (s.metadata->'vmDisk'->>'totalBytes')::bigint AS fs_bytes,
           COALESCE((s.metadata->'diskGrow'->>'tries')::int, 0) AS tries,
           (s.metadata->'diskGrow') IS NOT NULL AS grown_before
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.state = 'running' AND s.deleted_at IS NULL
       AND ${regionScope(sql`h.region`)}
       AND (s.metadata->'diskGrow'->>'unsupported') IS NULL
       AND COALESCE((s.metadata->'diskGrow'->>'at')::timestamptz, 'epoch') < now() - make_interval(mins => ${GROW_COOLDOWN_MIN})
       AND (((s.metadata->'diskGrow') IS NOT NULL
             AND (s.metadata->'vmDisk'->>'totalBytes')::bigint < s.disk_gb::bigint * ${GIB}::bigint * 9 / 10)
         OR (${maxGb}::int > 0 AND s.disk_gb < ${maxGb}::int
             AND (s.metadata->'vmDisk'->>'usedPct')::int >= ${AUTOGROW_AT_PCT}))
       AND NOT EXISTS (SELECT 1 FROM host_commands hc
                        WHERE hc.sandbox_id = s.id AND hc.op = 'sandbox.grow_disk'
                          AND hc.status IN ('pending', 'in_progress'))
     LIMIT 50`) as any[];
  for (const r of rows) {
    try {
      if (r.grown_before && growNotLanded(r.disk_gb, Number(r.fs_bytes))) {
        if (r.tries >= GROW_MAX_TRIES) {
          await undoGrow(r.id, r.disk_gb, `the grow did not land after ${r.tries} tries`);
          continue;
        }
        await db.execute(sql`
          UPDATE ${sandboxes}
             SET metadata = metadata || jsonb_build_object('diskGrow', (metadata->'diskGrow')
                   || jsonb_build_object('at', now(), 'tries', ${r.tries + 1}::int))
           WHERE id = ${r.id}`);
        await sendGrow(r.host_id, r.id, r.disk_gb);
        continue;
      }
      if (maxGb <= 0 || await isRootSandbox(r.id)) continue;
      const target = autoGrowTargetGb(r.disk_gb, Math.min(maxGb, orgSpecLimits(r.org_id).maxDiskGb));
      if (target == null) continue;
      if (await creditGateBlockReason(r.org_id)) continue;
      if (await overOrgDiskPool(r.org_id, target - r.disk_gb)) continue;
      const res = await growRunningDisk({
        id: r.id, orgId: r.org_id, hostId: r.host_id, cpu: r.cpu, ramMb: r.ram_mb,
        diskGb: r.disk_gb, createdBy: r.created_by ?? null,
      }, target, 'auto');
      if (res.ok) console.log(`[disk-grow] ${r.id} ${r.used_pct}% used: growing ${r.disk_gb} -> ${target} GB live`);
    } catch (e: any) {
      console.warn(`[disk-grow] ${r.id}: ${e?.message ?? e}`);
    }
  }
}

/** Whether adding addGb would push the org's running disk past its pool (0 = unlimited). */
async function overOrgDiskPool(orgId: string, addGb: number): Promise<boolean> {
  const cap = orgPoolLimits(orgId).maxTotalDiskGb;
  if (cap <= 0) return false;
  const rows = await db.execute(sql`
    SELECT COALESCE(SUM(disk_gb), 0)::int AS used FROM ${sandboxes}
     WHERE org_id = ${orgId} AND deleted_at IS NULL
       AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')`) as any[];
  return (rows[0]?.used ?? 0) + addGb > cap;
}
