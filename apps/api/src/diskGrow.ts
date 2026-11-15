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
//
// A root-volume sandbox (vol/rootVolume.ts) grows the same way, with one
// difference: its disk is a ublk device, which cannot change size while it
// runs on the hosts' kernel 6.8, so it boots on a device as big as it may
// ever grow (vol/mounts.ts rootDeviceBytes; the extra space is holes) and a
// grow is only the guest's online ext4 grow, to exactly disk_gb (host-agent
// disk_grow.go growRootDisk). One that booted on a smaller device answers
// GROW_LATER: disk_gb keeps the new size and the grow lands when the box
// next starts. Its disk is billed by the bytes it stores, not by disk_gb,
// and it autogrows by default (limits.root_disk_autogrow) up to its plan's
// root disk cap (rootDiskCapGb). Any sandbox can set its own autogrow limit
// (metadata.diskAutogrow.maxGb, /resize disk_autogrow_max_gb; 0 = off).

import { sql, type SQL } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { sandboxes } from './db/schema';
import { reserveCapacity, releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { finalizeInterval, noteDeferredSettlement } from './billingFinalize';
import { cfgBool, cfgNumber, diskAutogrowMaxGb, K, orgPoolLimits } from './config';
import { creditGateBlockReason } from './billingGate';
import { recordHostEvent } from './hostEvents';
import { regionScope } from './regionSql';

/** Starts every host refusal that must not be retried (host-agent disk_grow.go growDiskUnsupported). */
export const GROW_UNSUPPORTED = 'grow_disk unsupported: ';
/** Starts a refusal that holds until the box starts again (host-agent disk_grow.go growDiskLater). */
export const GROW_LATER = 'grow_disk later: ';
/** What a host agent from before root-disk grows answers for one. It too lands after a start (on a rolled host). */
const OLD_AGENT_ROOT_REFUSAL = GROW_UNSUPPORTED + 'the root disk is a volume';
/** The register-metadata key a host advertises root-disk grows with (host-agent main.go). */
export const ROOT_DISK_GROW_CAP_KEY = 'rootDiskGrowV';

/** Whether a host's agent grows a root-volume sandbox's disk live. */
export function hostGrowsRootDisks(hostMetadata: unknown): boolean {
  return Number((hostMetadata as any)?.[ROOT_DISK_GROW_CAP_KEY] ?? 0) >= 1;
}

/** Whether a grow_disk failure means "after the next start" rather than "never". */
export function growWaitsForStart(errorMessage: string | undefined | null): boolean {
  return !!errorMessage && (errorMessage.startsWith(GROW_LATER) || errorMessage.startsWith(OLD_AGENT_ROOT_REFUSAL));
}

/** The size a sandbox's disk may autogrow to (config.ts diskAutogrowMaxGb). */
export const autogrowMaxGb = diskAutogrowMaxGb;

const GIB = 2 ** 30;
/** Auto-grow fires at this share of the guest's own disk used. */
export const AUTOGROW_AT_PCT = 90;
/** Minutes between grows of one box: the heartbeat needs a turn to report the new size. */
const GROW_COOLDOWN_MIN = 5;
/** Sends of one grow, answered by a host that acted on them, before it is undone. */
const GROW_MAX_TRIES = 3;
/**
 * Deferred answers ({"deferred":"busy"}: a stop, backup or snapshot owns the VM, or the root
 * volume's commit is still merging) one grow may get back without spending a try. Past this
 * (36 x GROW_COOLDOWN_MIN = 3 h busy) they count, and the grow is undone after GROW_MAX_TRIES.
 */
const GROW_MAX_DEFERRALS = 36;
/** Starts the reason undoGrow records for a grow that never landed. */
export const GROW_NOT_LANDED = 'the grow did not land';
/** Hours before the reconciler grows again a box whose grow did not land. */
const GROW_NOT_LANDED_RETRY_H = 24;

/**
 * Why a live grow of this box is refused, or null when it may be asked. A grow that did not
 * land says nothing about the box: prod 2026-11-13, a PTXP machine's three sends were all
 * answered {"deferred":"busy"} (its root volume's commit was merging), the reconciler counted
 * each as a try, and the box could never grow again, by hand or by itself, at 96% full.
 * So that reason is never a refusal; a real one (the guest cannot grow its filesystem) is.
 */
export function liveGrowRefusal(metadata: unknown): string | null {
  const u = (metadata as any)?.diskGrow?.unsupported;
  if (u == null || u === '') return null;
  return String(u).startsWith(GROW_NOT_LANDED) ? null : String(u);
}

/** The size an auto-grow moves a disk to: +50%, at least +10 GB, never past maxGb. */
export function autoGrowTargetGb(diskGb: number, maxGb: number): number | null {
  if (!(maxGb > diskGb)) return null;
  return Math.min(maxGb, Math.max(diskGb + 10, Math.ceil(diskGb * 1.5)));
}

/**
 * The size an auto-grow starts from: disk_gb, or the filesystem the guest
 * reports when that is bigger. A box booted from an existing root volume
 * (a fork, a saved machine) can carry a filesystem an earlier box grew past
 * the disk_gb this box asked for; growing to +50% of disk_gb would then be a
 * no-op the host answers "already there", one cooldown at a time.
 */
export function autoGrowBaseGb(diskGb: number, fsTotalBytes: number | null | undefined): number {
  const fsGb = fsTotalBytes != null && fsTotalBytes > 0 ? Math.floor(fsTotalBytes / GIB) : 0;
  return Math.max(diskGb, fsGb);
}

/**
 * How full a guest's disk is, in percent: from the bytes it reports (total
 * minus available, what ENOSPC is measured against), or its own usedPct,
 * whichever says fuller. The two agree for a current guest agent; the bytes
 * are the truth whenever they do not, and a row with only usedPct (an agent
 * that sent no bytes) still counts.
 */
export function guestDiskUsedPct(vmDisk: unknown): number | null {
  const d = vmDisk as { totalBytes?: unknown; availBytes?: unknown; usedPct?: unknown } | null | undefined;
  if (!d) return null;
  const total = Number(d.totalBytes), avail = Number(d.availBytes);
  const fromBytes = d.totalBytes != null && d.availBytes != null && total > 0 && avail >= 0
    ? Math.floor(((total - avail) * 100) / total) : null;
  const reported = d.usedPct != null && Number.isFinite(Number(d.usedPct)) ? Number(d.usedPct) : null;
  if (fromBytes == null) return reported;
  return reported == null ? fromBytes : Math.max(fromBytes, reported);
}

/** guestDiskUsedPct in SQL, for a sandboxes row's metadata column (NULL when it has no sample). */
export function guestDiskUsedPctSql(metadata: SQL): SQL {
  return sql`GREATEST((${metadata}->'vmDisk'->>'usedPct')::int,
    CASE WHEN (${metadata}->'vmDisk'->>'totalBytes')::bigint > 0 AND (${metadata}->'vmDisk'->>'availBytes')::bigint >= 0
         THEN floor(((${metadata}->'vmDisk'->>'totalBytes')::bigint - (${metadata}->'vmDisk'->>'availBytes')::bigint) * 100.0
                    / (${metadata}->'vmDisk'->>'totalBytes')::bigint)::int END)`;
}

/** Whether the guest still reports a filesystem well short of the disk it is billed for. */
export function growNotLanded(diskGb: number, fsTotalBytes: number | null | undefined): boolean {
  return fsTotalBytes != null && fsTotalBytes > 0 && fsTotalBytes < diskGb * GIB * 0.9;
}

export type GrowSbx = {
  id: string; orgId: string; hostId: string;
  cpu: number; ramMb: number; diskGb: number; createdBy: string | null;
};
export type GrowResult = { ok: true; commandId?: string } | { ok: false; code: 'capacity' | 'operation_in_progress'; message: string };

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
  const commandId = await sendGrow(sbx.hostId, sbx.id, newDiskGb)
    .catch((e: any) => { console.warn(`[disk-grow] ${sbx.id} enqueue failed, the reconciler re-sends: ${e?.message ?? e}`); return undefined; });
  return { ok: true, ...(typeof commandId === 'string' ? { commandId } : {}) };
}

/**
 * Raise a STOPPED root-volume sandbox's disk: its next start boots on a device
 * that holds the new size, and the reconciler grows the filesystem once the
 * guest reports the old one. Nothing is reserved: a stopped root-volume box
 * holds nothing on a host.
 */
export async function growStoppedRootDisk(sandboxId: string, fromGb: number, toGb: number, extra: { cpu?: number; ramMb?: number } = {}): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET disk_gb = ${toGb},
           cpu = COALESCE(${extra.cpu ?? null}::int, cpu), ram_mb = COALESCE(${extra.ramMb ?? null}::int, ram_mb),
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('diskGrow', jsonb_build_object(
             'from', ${fromGb}::int, 'to', ${toGb}::int, 'by', 'api'::text, 'at', 'epoch'::timestamptz, 'tries', 0))
     WHERE id = ${sandboxId} AND disk_gb = ${fromGb} AND deleted_at IS NULL
       AND state IN ('stopped', 'failed-start', 'archived')
     RETURNING id`) as any[];
  return rows.length > 0;
}

/**
 * A grow its box can take only after its next start: disk_gb keeps the new
 * size, and the reconciler leaves the box alone until it has started again
 * (diskGrow.waitStart is the start it waits past).
 */
async function waitForNextStart(sandboxId: string, diskGb: number, reason: string): Promise<void> {
  const rows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET metadata = metadata || jsonb_build_object('diskGrow', (metadata->'diskGrow')
             || jsonb_build_object('waitStart', COALESCE(started_at::text, ''), 'tries', 0, 'later', ${reason.slice(0, 300)}::text))
     WHERE id = ${sandboxId} AND disk_gb = ${diskGb} AND metadata ? 'diskGrow'
     RETURNING host_id`) as any[];
  if (rows[0]) {
    recordHostEvent({
      hostId: rows[0].host_id, sandboxId, kind: 'vm_disk_grown', severity: 'info',
      message: `disk grows to ${diskGb} GB at the next start`, context: { diskGb, reason },
    });
  }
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
    if (result?.deferred) {
      // The VM was busy and the host did nothing: the reconciler re-sends, and this send gives its
      // try back, so only sends a host acted on count toward GROW_MAX_TRIES (liveGrowRefusal).
      await db.execute(sql`
        UPDATE ${sandboxes}
           SET metadata = metadata || jsonb_build_object('diskGrow', (metadata->'diskGrow') || jsonb_build_object(
                 'tries', GREATEST(COALESCE((metadata->'diskGrow'->>'tries')::int, 1) - 1, 0),
                 'deferred', COALESCE((metadata->'diskGrow'->>'deferred')::int, 0) + 1))
         WHERE id = ${cmd.sandboxId} AND disk_gb = ${diskGb}
           AND (metadata->'diskGrow'->>'to')::int = ${diskGb}
           AND (metadata->'diskGrow'->>'unsupported') IS NULL
           AND COALESCE((metadata->'diskGrow'->>'deferred')::int, 0) < ${GROW_MAX_DEFERRALS}`);
      return;
    }
    recordHostEvent({
      hostId: cmd.hostId, sandboxId: cmd.sandboxId, kind: 'vm_disk_grown', severity: 'info',
      message: `disk grown live to ${diskGb} GB`, context: result ?? {},
    });
    return;
  }
  if (status === 'failed' && growWaitsForStart(errorMessage)) {
    await waitForNextStart(cmd.sandboxId, diskGb, errorMessage!);
    return;
  }
  if (status === 'failed' && errorMessage?.startsWith(GROW_UNSUPPORTED)) {
    await undoGrow(cmd.sandboxId, diskGb, errorMessage.slice(GROW_UNSUPPORTED.length));
  }
}

/**
 * Reconciler step: grow running disks that are nearly full, and re-send grows
 * that have not landed. A sandbox autogrows up to autogrowMaxGb (off for most
 * sandboxes unless configured; on for root-volume sandboxes by default). A
 * root-volume sandbox is only asked on a host that grows root disks, and one
 * waiting for its next start (diskGrow.waitStart) is left alone until then.
 */
export async function autoGrowDisks(): Promise<void> {
  const maxGb = cfgNumber(K.DISK_AUTOGROW_MAX_GB);
  const rootOn = cfgBool(K.ROOT_DISK_AUTOGROW);
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.created_by, s.metadata,
           ${guestDiskUsedPctSql(sql`s.metadata`)}     AS used_pct,
           (s.metadata->'vmDisk'->>'totalBytes')::bigint AS fs_bytes,
           COALESCE((s.metadata->'diskGrow'->>'tries')::int, 0) AS tries,
           (s.metadata->'diskGrow') IS NOT NULL AS grown_before,
           r.root, COALESCE((h.metadata->>${ROOT_DISK_GROW_CAP_KEY})::int, 0) AS host_root_v
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
      CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id
                            AND m.mount_path = '/' AND m.unmounted_at IS NULL) AS root) r
     WHERE s.state = 'running' AND s.deleted_at IS NULL
       AND ${regionScope(sql`h.region`)}
       AND ((s.metadata->'diskGrow'->>'unsupported') IS NULL
            -- A grow that did not land is asked again a day later (liveGrowRefusal).
            OR (starts_with(s.metadata->'diskGrow'->>'unsupported', ${GROW_NOT_LANDED})
                AND COALESCE((s.metadata->'diskGrow'->>'at')::timestamptz, 'epoch') < now() - make_interval(hours => ${GROW_NOT_LANDED_RETRY_H})))
       AND COALESCE(s.metadata->'diskGrow'->>'waitStart', '-') IS DISTINCT FROM COALESCE(s.started_at::text, '')
       AND COALESCE((s.metadata->'diskGrow'->>'at')::timestamptz, 'epoch') < now() - make_interval(mins => ${GROW_COOLDOWN_MIN})
       AND (NOT r.root OR COALESCE((h.metadata->>${ROOT_DISK_GROW_CAP_KEY})::int, 0) >= 1)
       AND (((s.metadata->'diskGrow') IS NOT NULL
             AND (s.metadata->'vmDisk'->>'totalBytes')::bigint < s.disk_gb::bigint * ${GIB}::bigint * 9 / 10)
         OR (${guestDiskUsedPctSql(sql`s.metadata`)} >= ${AUTOGROW_AT_PCT}
             AND (${maxGb}::int > 0 OR (r.root AND ${rootOn}::boolean)
                  OR COALESCE((s.metadata->'diskAutogrow'->>'maxGb')::int, 0) > 0)))
       AND NOT EXISTS (SELECT 1 FROM host_commands hc
                        WHERE hc.sandbox_id = s.id AND hc.op = 'sandbox.grow_disk'
                          AND hc.status IN ('pending', 'in_progress'))
     LIMIT 50`) as any[];
  for (const r of rows) {
    try {
      if (r.grown_before && growNotLanded(r.disk_gb, Number(r.fs_bytes))) {
        if (r.tries >= GROW_MAX_TRIES) {
          await undoGrow(r.id, r.disk_gb, `${GROW_NOT_LANDED} after ${r.tries} tries`);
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
      if (!(Number(r.used_pct) >= AUTOGROW_AT_PCT)) continue;
      const target = autoGrowTargetGb(autoGrowBaseGb(r.disk_gb, Number(r.fs_bytes)), autogrowMaxGb(r.org_id, r.metadata, !!r.root));
      if (target == null) continue;
      if (await creditGateBlockReason(r.org_id)) continue;
      // A root-volume disk lives in object storage, not in the org's running pool.
      if (!r.root && await overOrgDiskPool(r.org_id, target - r.disk_gb)) continue;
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
