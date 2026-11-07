// Format 1 to format 2 conversion of one volume (hosts/host-agent/internal/
// volgw/convert.go has the host side).
//
// A format 1 volume keeps each block whole under blocks/<sha>; format 2 keeps
// it as a recipe over deduplicated chunks. The commits themselves (image,
// maps, index) are identical, so converting a volume is two steps that never
// touch a commit:
//
//   1. volume.gateway.convert: a host writes recipes and packs for every block
//      of the head image and verifies each by reading it back from the recipe
//      alone, byte for byte against the whole copy.
//   2. This module flips volumes.vol_format from 1 to 2, in one statement,
//      only on that verified answer and only while the head is still the
//      commit that was converted and no mount holds the volume.
//
// The whole blocks are never deleted here. They stay reached by the commits
// that name them and leave only through the sweep, once no retained commit
// reaches them, after its 48 h trash floor.
//
// Idempotent and resumable: asking again for a converted volume says so; for
// one with a conversion running joins it; for one whose conversion finished
// verified but was never flipped (a head that moved, a control plane that
// restarted) flips or converts what changed. The host keeps the blocks it
// stored, so a conversion that died restarts from there.
//
// Writes that land during a conversion move the head, which the flip refuses
// (head_moved); the next round converts only the blocks the new head changed,
// up to MAX_ROUNDS rounds. A volume under constant writes is not a candidate:
// a mounted volume is refused up front.
//
// Root disks are refused unless allow_root: converting one needs its box
// stopped, and is a decision of its own. Every new volume, root disks and
// forks of a format 1 volume included, is made format 2 (vol/service.ts
// NEW_VOLUME_FORMAT); only volumes made before that are format 1.

import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { enqueueHostCommandUnless } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { myDatacenters } from '../regions';
import { auditRaw } from '../audit';
import { refOf, type VolumeRecord } from './commits';
import { resolveRef, volumeFormat } from './service';
import type { CommitRef } from './format';
import { ROOT_MOUNT_PATH } from './rootVolume';

export const VOL_CONVERT_OP = 'volume.gateway.convert';
export const VOL_CONVERT_V = 1;
/** Rounds of convert-then-flip a volume written meanwhile gets. */
export const MAX_ROUNDS = 3;

export type ConvertOpts = {
  hostId?: string | null;
  /** Only verify the recipes that exist; flips nothing. */
  verifyOnly?: boolean;
  allowRoot?: boolean;
  batchBlocks?: number;
  parallel?: number;
  /** Round of convert-then-flip (1 for an admin request). */
  round?: number;
};

export type ConvertRefusal = { error: string; code: string; status: 404 | 409 | 503 };
export type ConvertStarted =
  | { ok: true; state: 'converted'; volFormat: number }
  | { ok: true; state: 'flipped'; volFormat: number; commitId: string }
  | { ok: true; state: 'queued' | 'running'; commandId: string; hostId: string; commitId: string }
  | { ok: false; refusal: ConvertRefusal };

const refuse = (status: ConvertRefusal['status'], code: string, error: string): ConvertStarted => ({ ok: false, refusal: { status, code, error } });

/** Live mounts or node replicas of a volume: a conversion's flip waits for none. */
async function holders(volumeId: string): Promise<number> {
  const [r] = await db.execute(sql`
    SELECT (SELECT count(*) FROM volume_mounts WHERE volume_id = ${volumeId} AND unmounted_at IS NULL)
         + (SELECT count(*) FROM volume_node_replicas WHERE volume_id = ${volumeId} AND closed_at IS NULL) AS n
  `) as Array<{ n: number | string }>;
  return Number(r?.n ?? 0);
}

/**
 * A host that can run the conversion for a volume: ready, beating, not
 * cordoned, on the volume's object store, reading and writing chunked blocks
 * and advertising volConvertV. The volume's own gateway host first.
 */
export async function pickConvertHost(vol: Pick<VolumeRecord, 'storageConfigFingerprint' | 'gatewayHostId'>, only: string | null = null): Promise<string | null> {
  const dcs = myDatacenters();
  const rows = await db.execute(sql`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready' AND h.vol_v >= 1 AND h.last_heartbeat > now() - interval '60 seconds'
       AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
       AND h.vol_config_fingerprint IS NOT NULL
       AND ${vol.storageConfigFingerprint ? sql`h.vol_config_fingerprint = ${vol.storageConfigFingerprint}` : sql`true`}
       AND COALESCE((h.metadata->>'volChunkV')::int, 0) >= 1
       AND COALESCE((h.metadata->>'volConvertV')::int, 0) >= ${VOL_CONVERT_V}
       AND ${only ? sql`h.id = ${only}` : sql`true`}
       AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
     ORDER BY (h.id = ${vol.gatewayHostId ?? ''}) DESC, random() LIMIT 1
  `) as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * Flip a volume to format 2: one statement, which only takes effect while the
 * volume is still format 1, its head is `commitId` and durable, and nothing
 * holds it. Returns why it did not.
 */
export async function flipVolumeFormat(volumeId: string, commitId: string): Promise<'flipped' | 'converted' | 'head_moved' | 'volume_mounted' | 'gone'> {
  // Under the volume's mount lock, exclusive (rootVolume.ts assertSingleWriter,
  // createMounts.ts take it shared or exclusive with the mount rows): a
  // mount being created is either committed and seen below, or waits for the
  // flip and mounts format 2. Without it a mount whose transaction had not
  // committed was invisible to the NOT EXISTS, and went on reading and
  // writing the volume as format 1 after the flip.
  const rows = await db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${volumeId}`}))`);
    return tx.execute(sql`
    UPDATE volumes SET vol_format = 2, updated_at = now()
     WHERE id = ${volumeId} AND deleted_at IS NULL AND COALESCE(vol_format, 1) = 1
       AND head_commit_id = ${commitId} AND durable_seq >= commit_seq
       AND NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = volumes.id AND m.unmounted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM volume_node_replicas r WHERE r.volume_id = volumes.id AND r.closed_at IS NULL)
    RETURNING id
  `);
  }) as Array<{ id: string }>;
  if (rows[0]) return 'flipped';
  const [v] = await db.execute(sql`SELECT vol_format, head_commit_id, deleted_at FROM volumes WHERE id = ${volumeId}`) as Array<{ vol_format: number | null; head_commit_id: string | null; deleted_at: unknown }>;
  if (!v || v.deleted_at) return 'gone';
  if (Number(v.vol_format ?? 1) >= 2) return 'converted';
  if (v.head_commit_id !== commitId) return 'head_moved';
  return 'volume_mounted';
}

type ConvertResult = {
  imageSha?: string; commitId?: string; verified?: boolean; blocks?: number; distinct?: number; skipped?: number; converted?: number;
  failed?: number; logicalBytes?: number; uploadedBytes?: number; convertMBps?: number; convertMs?: number; verifyMs?: number; elapsedMs?: number;
  newChunks?: number; dedupChunks?: number; rawBlocks?: number; wholeCompared?: number;
};

/** The newest finished conversion of this commit that verified, if any: a flip that never happened can be made now. */
async function verifiedConversion(volumeId: string, imageSha: string): Promise<boolean> {
  const [r] = await db.execute(sql`
    SELECT 1 AS ok FROM host_commands
     WHERE op = ${VOL_CONVERT_OP} AND status = 'done' AND payload->>'volumeId' = ${volumeId}
       AND payload->'commit'->>'imageSha' = ${imageSha} AND COALESCE((payload->>'verifyOnly')::boolean, false) = false
       AND result->>'verified' = 'true' AND result->>'imageSha' = ${imageSha}
       AND finished_at > now() - interval '6 hours'
     LIMIT 1
  `) as Array<{ ok: number }>;
  return !!r;
}

/**
 * Convert a volume, or say what it is doing. Never throws on a refusal: the
 * caller maps the refusal to a response.
 */
export async function startConversion(vol: VolumeRecord, opts: ConvertOpts = {}): Promise<ConvertStarted> {
  const [cur] = await db.execute(sql`SELECT vol_format, head_commit_id, durable_seq, commit_seq, deleted_at FROM volumes WHERE id = ${vol.id}`) as Array<any>;
  if (!cur || cur.deleted_at) return refuse(404, 'not_found', 'volume not found');
  const format = volumeFormat({ volFormat: cur.vol_format });
  if (format >= 2) return { ok: true, state: 'converted', volFormat: format };
  if (vol.mountPath === ROOT_MOUNT_PATH && !opts.allowRoot) {
    return refuse(409, 'root_disk_not_supported', 'a root disk stays format 1; pass allow_root to convert it anyway');
  }
  if (!cur.head_commit_id) return refuse(409, 'no_head', 'the volume has no head commit');
  const head = await resolveRef({ ...vol, headCommitId: cur.head_commit_id } as VolumeRecord, 'head');
  if (!head) return refuse(409, 'no_head', 'the volume has no head commit');
  if (!head.imageSha || !(Number(head.sizeBytes) > 0)) return refuse(409, 'no_image', 'the head commit has no image');
  if (Number(cur.durable_seq) < Number(cur.commit_seq)) return refuse(409, 'head_not_durable', 'the head commit has blocks that are not in object storage yet; retry shortly');
  if (!opts.verifyOnly && (await holders(vol.id)) > 0) return refuse(409, 'volume_mounted', 'a mount or node replica holds the volume; stop it first');
  const ref: CommitRef = refOf(head);
  // A conversion that finished verified for this very head but was never
  // flipped (the control plane restarted between the host's answer and the
  // flip): flip it now.
  if (!opts.verifyOnly && (await verifiedConversion(vol.id, ref.imageSha))) {
    const out = await flipVolumeFormat(vol.id, head.id);
    if (out === 'flipped' || out === 'converted') {
      if (out === 'flipped') await audit(vol, 'ok', { commit_id: head.id, resumed: true });
      return { ok: true, state: 'flipped', volFormat: 2, commitId: head.id };
    }
  }
  const hostId = await pickConvertHost(vol, opts.hostId ?? null);
  if (!hostId) return refuse(503, 'unavailable', opts.hostId ? 'that host cannot run volume.gateway.convert (volConvertV, volChunkV)' : 'no host that can run volume.gateway.convert is available');
  const payload = {
    orgId: vol.orgId, volumeId: vol.id, commit: ref, round: opts.round ?? 1,
    ...(opts.verifyOnly ? { verifyOnly: true } : {}),
    ...(opts.batchBlocks ? { batchBlocks: opts.batchBlocks } : {}),
    ...(opts.parallel ? { parallel: opts.parallel } : {}),
    ...(opts.allowRoot ? { allowRoot: true } : {}),
  };
  const enq = await db.transaction(async (tx: any) =>
    enqueueHostCommandUnless({ hostId, sandboxId: null, op: VOL_CONVERT_OP, payload } as any, tx,
      sql`SELECT id FROM host_commands
           WHERE op = ${VOL_CONVERT_OP} AND status IN ('pending', 'in_progress') AND payload->>'volumeId' = ${vol.id}
           ORDER BY created_at DESC LIMIT 1`));
  if (!enq.joined) wakeHost(hostId);
  const [c] = await db.execute(sql`SELECT host_id, status, payload FROM host_commands WHERE id = ${enq.id}`) as Array<any>;
  return { ok: true, state: enq.joined || c?.status === 'in_progress' ? 'running' : 'queued', commandId: enq.id, hostId: c?.host_id ?? hostId, commitId: c?.payload?.commit?.commitId ?? head.id };
}

async function audit(vol: Pick<VolumeRecord, 'id' | 'orgId'>, status: 'ok' | 'error', metadata: Record<string, unknown>): Promise<void> {
  try {
    await auditRaw({ orgId: vol.orgId, apiKeyId: null, action: 'volume.convert', resourceType: 'volume', resourceId: vol.id, actorUserId: null, actorType: 'system', status, metadata });
  } catch (e: any) {
    console.warn(`[vol] convert audit of ${vol.id}: ${e?.message ?? e}`);
  }
}

/**
 * A volume.gateway.convert command finished. On a verified answer for the
 * commit that was converted, flip the volume; if the head moved meanwhile,
 * run another round for the new head (MAX_ROUNDS).
 */
export async function onConvertCommandComplete(cmd: { id: string; hostId: string; payload: unknown }, status: string, result: unknown, errorMessage: string | null): Promise<void> {
  const p = (cmd.payload ?? {}) as { orgId?: string; volumeId?: string; commit?: CommitRef; round?: number; verifyOnly?: boolean; allowRoot?: boolean; batchBlocks?: number; parallel?: number };
  if (!p.volumeId || !p.orgId || !p.commit?.imageSha) return;
  const vol = { id: p.volumeId, orgId: p.orgId };
  const r = (result ?? {}) as ConvertResult;
  const stats = {
    command_id: cmd.id, host_id: cmd.hostId, commit_id: p.commit.commitId, round: p.round ?? 1,
    blocks: r.blocks, distinct: r.distinct, skipped: r.skipped, converted: r.converted, new_chunks: r.newChunks, dedup_chunks: r.dedupChunks,
    raw_blocks: r.rawBlocks, whole_compared: r.wholeCompared, logical_bytes: r.logicalBytes, uploaded_bytes: r.uploadedBytes,
    convert_mbps: r.convertMBps, convert_ms: r.convertMs, verify_ms: r.verifyMs, elapsed_ms: r.elapsedMs,
  };
  if (status !== 'done') {
    console.warn(`[vol] conversion of ${p.volumeId} failed on ${cmd.hostId}: ${errorMessage ?? 'no message'}`);
    await audit(vol, 'error', { ...stats, error: errorMessage ?? 'failed' });
    return;
  }
  if (p.verifyOnly) {
    await audit(vol, r.verified === true ? 'ok' : 'error', { ...stats, verify_only: true, verified: r.verified === true, failed: r.failed });
    return;
  }
  if (r.verified !== true || r.imageSha !== p.commit.imageSha) {
    console.warn(`[vol] conversion of ${p.volumeId} did not verify (${r.failed ?? '?'} blocks failed); volume stays format 1`);
    await audit(vol, 'error', { ...stats, verified: false, failed: r.failed });
    return;
  }
  const out = await flipVolumeFormat(p.volumeId, p.commit.commitId);
  await audit(vol, out === 'flipped' || out === 'converted' ? 'ok' : 'error', { ...stats, verified: true, flip: out });
  if (out === 'flipped') console.log(`[vol] volume ${p.volumeId} is format 2 (${r.distinct} blocks verified, ${Math.round((r.convertMBps ?? 0))} MiB/s)`);
  if (out === 'head_moved' && (p.round ?? 1) < MAX_ROUNDS) {
    // Written to while it converted: the blocks the new head changed.
    const [v] = await db.select().from(volumes).where(eq(volumes.id, p.volumeId)).limit(1);
    if (!v) return;
    const next = await startConversion(v, {
      hostId: cmd.hostId, round: (p.round ?? 1) + 1, allowRoot: p.allowRoot, batchBlocks: p.batchBlocks, parallel: p.parallel,
    });
    if (!next.ok) console.warn(`[vol] conversion of ${p.volumeId}: round ${(p.round ?? 1) + 1} not started: ${next.refusal.code}`);
  }
}
