// Volume prewarm (docs/internal/volume-node-share-plan.md, P4): pull a volume
// commit's blocks into a host's block cache (vold L1) before the reads that
// need them, so a box on a node that has never seen the volume walks and reads
// it at warm-cache speed.
//
// Two triggers, both behind flags.vol_prewarm_enabled (per-org override
// volPrewarm):
//   - policy.prewarm on every mount payload (vol/mounts.ts mountPolicy): the
//     host starts a prewarm the moment it opens a mount fresh, node replicas
//     included. Nothing on the control plane waits or tracks it.
//   - volume.prewarm, a host command this module sends: when a create places a
//     sandbox whose volumes the host is about to open (ahead of the boot), and
//     on demand from POST /internal/admin/vol/prewarm (operators, benchmarks).
// The host joins the two when they race (one fetch per block).
//
// Like template prewarm (templatePrewarm.ts) it is advisory and bounded: only
// hosts that advertise metadata.volPrewarmV >= 1, one command per (host,
// image) per DEDUPE_WINDOW, at most MAX_PENDING_PER_HOST queued per host, and
// a failure never surfaces to a user (buildRetry.ts isBenignCommandFailure).
//
//   volume.prewarm {orgId, volumeId, commit, l2, maxBytes?, drop?}
//               -> {imageSha, blocks, metaBlocks, local, fetched, fetchedBytes,
//                   failed, skipped, dropped?, metaMs, elapsedMs, joined?}

import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts } from '../db/schema';
import { K, retiredBool, retiredNumber, volPrewarmEnabled } from '../config';
import type { CommitRef } from './format';

type Tx = any;

export const VOL_PREWARM_OP = 'volume.prewarm';
export const VOL_PREWARM_V = 1;
const DEDUPE_WINDOW_S = 600;
const MAX_PENDING_PER_HOST = 4;

/** format: the volume's storage format (vol/chunks.ts); a format 2 volume's blocks are read as recipes first. */
export type PrewarmTarget = { hostId: string; orgId: string; volumeId: string; commit: CommitRef; format?: number };

/** Whether the host runs volume.prewarm (heartbeat volPrewarmV). */
export async function hostTakesPrewarm(hostId: string, ex: Tx = db): Promise<boolean> {
  const [h] = await ex.select({ v: sql<number>`COALESCE((${hosts.metadata}->>'volPrewarmV')::int, 0)`, volV: hosts.volV })
    .from(hosts).where(eq(hosts.id, hostId)).limit(1);
  return Number(h?.volV ?? 0) >= 1 && Number(h?.v ?? 0) >= VOL_PREWARM_V;
}

/**
 * The volume.prewarm payload for a target. `l2` follows the mounts' own
 * policy (flags.vol_l2_enabled), so a prewarm reads through and fills the
 * regional cache exactly when a mount would.
 */
/** The most one volume.prewarm pulls into a host block cache; the host also caps it at a quarter of its cache. */
export const PREWARM_MAX_BYTES = 8 * 1024 ** 3;
export function prewarmPayload(t: PrewarmTarget, opts: { drop?: boolean; maxBytes?: number } = {}): Record<string, unknown> {
  const maxBytes = opts.maxBytes ?? retiredNumber(K.VOL_PREWARM_MAX_BYTES, PREWARM_MAX_BYTES);
  return {
    orgId: t.orgId, volumeId: t.volumeId, commit: t.commit, l2: retiredBool(K.VOL_L2_ENABLED, false),
    ...(maxBytes > 0 ? { maxBytes } : {}), ...(opts.drop ? { drop: true } : {}),
    ...((t.format ?? 1) >= 2 ? { format: t.format } : {}),
  };
}

/**
 * Queue a prewarm of `t.commit` on `t.hostId`. Returns the command id, or null
 * when the flag is off for the org, the host does not run prewarms, one for
 * the same image is queued or ran there within the dedupe window, or the host
 * already has MAX_PENDING_PER_HOST queued. `force` (the admin route) skips the
 * flag and the dedupe, never the host capability. Never throws: call it
 * outside a transaction (a failed statement would abort the caller's).
 */
export async function prewarmVolumeOnHost(t: PrewarmTarget, opts: { force?: boolean; drop?: boolean; maxBytes?: number } = {}): Promise<string | null> {
  try {
    if (!t.commit?.imageSha || !(Number(t.commit.sizeBytes) > 0)) return null;
    if (!opts.force && !volPrewarmEnabled(t.orgId)) return null;
    if (!(await hostTakesPrewarm(t.hostId))) return null;
    if (!opts.force) {
      const [row] = await db.execute(sql`
        SELECT count(*) FILTER (WHERE status IN ('pending', 'in_progress'))::int AS pending,
               count(*) FILTER (WHERE payload->>'volumeId' = ${t.volumeId}
                                  AND payload->'commit'->>'imageSha' = ${t.commit.imageSha}
                                  AND (status IN ('pending', 'in_progress')
                                       OR created_at > now() - make_interval(secs => ${DEDUPE_WINDOW_S})))::int AS same
          FROM host_commands
         WHERE host_id = ${t.hostId} AND op = ${VOL_PREWARM_OP}
           AND created_at > now() - interval '1 hour'
      `) as Array<{ pending: number; same: number }>;
      if (row && (Number(row.same) > 0 || Number(row.pending) >= MAX_PENDING_PER_HOST)) return null;
    }
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    const id = await enqueueHostCommand({ hostId: t.hostId, sandboxId: null, op: VOL_PREWARM_OP, payload: prewarmPayload(t, opts) } as any);
    const { wakeHost } = await import('../commandWake');
    wakeHost(t.hostId);
    return id;
  } catch (e: any) {
    console.warn(`[vol] prewarm of ${t.volumeId} on ${t.hostId}: ${e?.message ?? e}`);
    return null;
  }
}

/**
 * A create placed a sandbox with these mounts on `hostId`: prewarm each
 * volume's image there while the box boots. Root disks are left out (a boot
 * reads a sliver of them; the cache is better spent elsewhere).
 */
export async function prewarmForPlacement(hostId: string, orgId: string, mounts: Array<{ vol: { id: string; volFormat?: number | null }; commit: CommitRef; mountPath: string }>): Promise<void> {
  if (!mounts.length || !volPrewarmEnabled(orgId)) return;
  const seen = new Set<string>();
  for (const m of mounts) {
    if (m.mountPath === '/' || seen.has(m.commit.imageSha)) continue;
    seen.add(m.commit.imageSha);
    await prewarmVolumeOnHost({ hostId, orgId, volumeId: m.vol.id, commit: m.commit, format: Number(m.vol.volFormat ?? 1) });
  }
}
