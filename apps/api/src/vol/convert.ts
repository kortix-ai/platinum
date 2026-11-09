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
// up to MAX_ROUNDS rounds.
//
// What holds a volume back is a writer, not a mount row (writers()). A row
// parked by a stop or archive, or lost with its host, has no device and no
// format of its own: the next start builds the mount's policy from vol_format
// as it is then (mounts.ts bootMounts, optionalMounts.ts, nodeReplicas.ts),
// and a generation a stop kept takes it too when the start reattaches it
// (vold reopenLocked for a closed one, Mount.SetFormat for an open one).
// So a volume whose rows are all parked or lost converts and flips while its
// sandboxes stay down, and nothing about them changes but the format their
// next start mounts. A start never waits on a conversion: one that attaches
// a writer before the flip makes the flip refuse (volume_mounted, retried
// later); one whose read of vol_format raced the flip's commit mounts format
// 1 on a format 2 volume, which reads and writes correctly (whole blocks, as
// a fork of a format 1 volume) until its next mount.
//
// A writer in a running sandbox commits every few seconds, so its head never
// stands still for a round. Such a volume converts live: when every writer
// holding it is one the flip can move (liveWriter: mounted, a data mount, not
// exclusive, on a host that runs volume.format), the flip takes the verified
// commit even though the head has moved past it, and sends each of those
// mounts volume.format in the same transaction (vold Mount.SetFormat, at its
// next commit boundary; the guest is not paused). What they committed between
// the converted commit and the move is whole blocks on a format 2 row, read
// like a gateway merge's; finishConversion converts them once the mounts have
// moved (vol/convertLive.ts drives the steps). Any other writer (a lost row
// under a running sandbox, one between states, a root disk or exclusive
// mount, an older host) keeps the volume format 1. The flip is one way: a
// moved mount writes recipes a format 1 row's sweep would not keep.
//
// A root disk cannot move live (its format 2 policy differs in more than the
// format), so it converts in two parts around a stop its sandbox makes anyway.
// While it runs, no-flip passes (preconvertRoot) keep a recent commit verified:
// each reads an immutable commit and converts only the blocks the last verified
// commit does not name (ConvertReq.Base), so every block of the newest verified
// commit has been read back from its recipe by one pass of the chain. Then the
// sandbox's next start holds briefly (convertRootAtStart): the delta from that
// commit to the stopped head is converted and verified, and the ordinary flip
// makes the volume format 2 before the start mounts it. Anything slow or
// failing gives up inside HOLD_MS and the start goes on with format 1.

import { and, desc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeCommits, volumes } from '../db/schema';
import { enqueueHostCommandUnless } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { myDatacenters } from '../regions';
import { auditRaw } from '../audit';
import { refOf, type VolumeRecord } from './commits';
import { resolveRef, volumeFormat } from './service';
import type { CommitRef } from './format';
import { ROOT_MOUNT_PATH } from './rootVolume';
import { LIVE_MOUNT_STATES } from './volumeMountState';

export const VOL_CONVERT_OP = 'volume.gateway.convert';
export const VOL_CONVERT_V = 1;
/** volConvertV of a host that converts against a base commit (ConvertReq.Base). */
export const VOL_CONVERT_BASE_V = 3;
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
  /**
   * A flipped volume's head, after its live writers moved: converts the
   * whole blocks they committed before the move. Flips nothing.
   */
  finish?: boolean;
  /** A pass over a running root disk: converts the newest durable commit and flips nothing. */
  noFlip?: boolean;
  /** Convert only what this verified commit does not name (no-flip reruns, the start's delta). */
  base?: CommitRef;
  /** The delta of a held start: refused past maxDeltaBlocks, and a head that moved ends it. */
  atStart?: boolean;
  maxDeltaBlocks?: number;
};

export type ConvertRefusal = { error: string; code: string; status: 404 | 409 | 503 };
export type ConvertStarted =
  | { ok: true; state: 'converted'; volFormat: number }
  | { ok: true; state: 'flipped'; volFormat: number; commitId: string }
  | { ok: true; state: 'queued' | 'running'; commandId: string; hostId: string; commitId: string }
  | { ok: false; refusal: ConvertRefusal };

const refuse = (status: ConvertRefusal['status'], code: string, error: string): ConvertStarted => ({ ok: false, refusal: { status, code, error } });

/**
 * A mount row with a writer: attached to a running guest or being attached,
 * detached or saved (LIVE_MOUNT_STATES), or lost while its sandbox runs (a
 * host that stopped answering may come back still serving the VM, and the
 * row is revived to mounted: hostApi.ts hostVolSave). A row parked by a stop
 * or lost under a stopped sandbox has none; a read-only one commits nothing.
 */
const writer = (m: string) => `(${m}.unmounted_at IS NULL AND NOT ${m}.read_only AND (${m}.state IN (${LIVE_MOUNT_STATES.map((x) => `'${x}'`).join(', ')})
  OR (${m}.state = 'lost' AND EXISTS (SELECT 1 FROM sandboxes ws WHERE ws.id = ${m}.sandbox_id AND ws.state = 'running' AND ws.deleted_at IS NULL))))`;

/** SQL counting what holds the flip of volume `vol` (a column) back: writers and open node replicas. */
export const writersSql = (vol: string) => sql.raw(`((SELECT count(*) FROM volume_mounts wm WHERE wm.volume_id = ${vol} AND ${writer('wm')})
    + (SELECT count(*) FROM volume_node_replicas wr WHERE wr.volume_id = ${vol} AND wr.closed_at IS NULL))`);

export const VOL_FORMAT_OP = 'volume.format';
/** volConvertV of a host that also runs volume.format. */
export const VOL_FORMAT_V = 2;

/**
 * A writer the flip moves to format 2 live instead of waiting for: attached
 * (mounted), a data mount (not a root disk, not exclusive), on a host that
 * runs volume.format.
 */
const liveWriter = (m: string) => `(${writer(m)} AND ${m}.state = 'mounted' AND ${m}.mount_path <> '${ROOT_MOUNT_PATH}' AND NOT ${m}.exclusive
  AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ${m}.host_id AND COALESCE((h.metadata->>'volConvertV')::int, 0) >= ${VOL_FORMAT_V}))`;
const liveWriterSql = (m: string) => sql.raw(liveWriter(m));

/** SQL counting what holds the flip of volume `vol` back when live writers are moved: other writers and node replicas. */
const blockingSql = (vol: string) => sql.raw(`((SELECT count(*) FROM volume_mounts wm WHERE wm.volume_id = ${vol} AND ${writer('wm')} AND NOT ${liveWriter('wm')})
    + (SELECT count(*) FROM volume_node_replicas wr WHERE wr.volume_id = ${vol} AND wr.closed_at IS NULL))`);

/** What holds one volume: writers the flip waits for (blocking: writersSql less the live ones), and live writers it moves. */
async function writers(volumeId: string): Promise<{ blocking: number; live: number }> {
  const [r] = await db.execute(sql`SELECT ${blockingSql('v.id')} AS blocking,
      (SELECT count(*) FROM volume_mounts m WHERE m.volume_id = v.id AND ${liveWriterSql('m')}) AS live
    FROM volumes v WHERE v.id = ${volumeId}`) as Array<{ blocking: number | string; live: number | string }>;
  return { blocking: Number(r?.blocking ?? 0), live: Number(r?.live ?? 0) };
}

/**
 * Sends volume.format to each live writer of a format 2 volume that has
 * neither one pending nor one done for its generation. In the flip's
 * transaction when `tx` is given (its caller wakes the hosts); idempotent on
 * the host. Returns the hosts asked.
 */
export async function moveLiveWriters(volumeId: string, tx?: any): Promise<string[]> {
  const run = async (t: any) => {
    const rows = await t.execute(sql`
      SELECT m.id, m.sandbox_id, m.host_id, m.generation FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
       WHERE m.volume_id = ${volumeId} AND ${liveWriterSql('m')} AND COALESCE(v.vol_format, 1) >= 2
    `) as Array<{ id: string; sandbox_id: string; host_id: string; generation: number }>;
    const hosts = new Set<string>();
    for (const m of rows) {
      const enq = await enqueueHostCommandUnless({ hostId: m.host_id, sandboxId: m.sandbox_id, op: VOL_FORMAT_OP,
        payload: { volumeId, sandboxId: m.sandbox_id, mountId: m.id, generation: Number(m.generation), format: 2 } } as any, t,
        sql`SELECT id FROM host_commands WHERE op = ${VOL_FORMAT_OP} AND host_id = ${m.host_id} AND payload->>'mountId' = ${m.id}
             AND (status IN ('pending', 'in_progress') OR (status = 'done' AND (payload->>'generation')::int = ${Number(m.generation)}))
           ORDER BY created_at DESC LIMIT 1`);
      if (!enq.joined) hosts.add(m.host_id);
    }
    return [...hosts];
  };
  const hosts: string[] = tx ? await run(tx) : await db.transaction(run);
  if (!tx) for (const h of hosts) wakeHost(h);
  return hosts;
}

/**
 * Where a volume's live writers stand: `live` writers now, `moved` of them
 * with a done volume.format for the generation they run (a start racing the
 * flip opens a new generation, possibly still format 1: it counts as not
 * moved until moveLiveWriters reaches it), and the commands pending or
 * failed for those generations.
 */
export async function liveWriterMoves(volumeId: string): Promise<{ live: number; moved: number; pending: number; failed: number }> {
  const at = (st: string) => `EXISTS (SELECT 1 FROM host_commands h WHERE h.op = '${VOL_FORMAT_OP}' AND h.payload->>'volumeId' = m.volume_id AND h.payload->>'mountId' = m.id
      AND (h.payload->>'generation')::int = m.generation AND h.status IN (${st}))`;
  const [r] = await db.execute(sql`
    SELECT count(*) AS live,
           count(*) FILTER (WHERE ${sql.raw(at("'done'"))}) AS moved,
           count(*) FILTER (WHERE ${sql.raw(at("'pending', 'in_progress'"))}) AS pending,
           count(*) FILTER (WHERE NOT ${sql.raw(at("'done', 'pending', 'in_progress'"))} AND ${sql.raw(at("'failed', 'cancelled', 'timed_out'"))}) AS failed
      FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${liveWriterSql('m')}
  `) as Array<Record<string, number | string>>;
  return { live: Number(r?.live ?? 0), moved: Number(r?.moved ?? 0), pending: Number(r?.pending ?? 0), failed: Number(r?.failed ?? 0) };
}

/**
 * A host that can run the conversion for a volume: ready, beating, not
 * cordoned, on the volume's object store, reading and writing chunked blocks
 * and advertising volConvertV. The volume's own gateway host first.
 */
export async function pickConvertHost(vol: Pick<VolumeRecord, 'storageConfigFingerprint' | 'gatewayHostId'>, only: string | null = null, minConvertV = VOL_CONVERT_V): Promise<string | null> {
  const dcs = myDatacenters();
  const rows = await db.execute(sql`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready' AND h.vol_v >= 1 AND h.last_heartbeat > now() - interval '60 seconds'
       AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
       AND h.vol_config_fingerprint IS NOT NULL
       AND ${vol.storageConfigFingerprint ? sql`h.vol_config_fingerprint = ${vol.storageConfigFingerprint}` : sql`true`}
       AND COALESCE((h.metadata->>'volChunkV')::int, 0) >= 1
       AND COALESCE((h.metadata->>'volConvertV')::int, 0) >= ${minConvertV}
       AND ${only ? sql`h.id = ${only}` : sql`true`}
       AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
     ORDER BY (h.id = ${vol.gatewayHostId ?? ''}) DESC, random() LIMIT 1
  `) as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * Flip a volume to format 2: one statement, which only takes effect while the
 * volume is still format 1, no writer or node replica but live writers holds
 * it (writers()), its head is `commitId` and durable or live writers hold it
 * (their head never stands still; see the header), and no conversion of that
 * commit was aborted (abortConversion). The live writers are sent
 * volume.format in the same transaction. Returns why it did not flip.
 */
export async function flipVolumeFormat(volumeId: string, commitId: string): Promise<'flipped' | 'converted' | 'head_moved' | 'volume_mounted' | 'gone'> {
  // Under the volume's mount lock, exclusive (rootVolume.ts assertSingleWriter,
  // createMounts.ts take it shared or exclusive with the mount rows): a
  // mount being created is either committed and seen below, or waits for the
  // flip and mounts format 2. Without it a mount whose transaction had not
  // committed was invisible to the NOT EXISTS, and went on reading and
  // writing the volume as format 1 after the flip. A start's re-point of a
  // parked row does not take it: see the header for that race.
  // The converted commit must be this volume's: a live flip does not check
  // the head against it.
  const flipped = await db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${volumeId}`}))`);
    const rows = await tx.execute(sql`
    UPDATE volumes SET vol_format = 2, updated_at = now()
     WHERE id = ${volumeId} AND deleted_at IS NULL AND COALESCE(vol_format, 1) = 1
       AND EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = ${commitId} AND c.volume_id = volumes.id)
       AND ((head_commit_id = ${commitId} AND durable_seq >= commit_seq)
            OR EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = volumes.id AND ${liveWriterSql('m')}))
       AND ${blockingSql('volumes.id')} = 0
       AND NOT EXISTS (SELECT 1 FROM host_commands hc WHERE hc.op = ${VOL_CONVERT_OP} AND hc.payload->>'volumeId' = volumes.id
             AND hc.payload->'commit'->>'commitId' = ${commitId} AND COALESCE((hc.payload->>'aborted')::boolean, false))
    RETURNING id
  `) as Array<{ id: string }>;
    return rows[0] ? { hosts: await moveLiveWriters(volumeId, tx) } : null;
  });
  if (flipped) {
    for (const h of flipped.hosts) wakeHost(h);
    if (flipped.hosts.length) console.log(`[vol] volume ${volumeId} flipped under live writers; ${VOL_FORMAT_OP} sent to ${flipped.hosts.join(', ')}`);
    return 'flipped';
  }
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

/**
 * The commit of the newest finished conversion of this volume that verified,
 * if any: a flip that never happened can be made now (flipVolumeFormat says
 * whether that commit still can be).
 */
async function verifiedConversion(volumeId: string): Promise<string | null> {
  const [r] = await db.execute(sql`
    SELECT payload->'commit'->>'commitId' AS commit_id FROM host_commands
     WHERE op = ${VOL_CONVERT_OP} AND status = 'done' AND payload->>'volumeId' = ${volumeId}
       AND COALESCE((payload->>'verifyOnly')::boolean, false) = false AND COALESCE((payload->>'finish')::boolean, false) = false
       AND COALESCE((payload->>'noFlip')::boolean, false) = false
       AND COALESCE((payload->>'aborted')::boolean, false) = false
       AND result->>'verified' = 'true' AND result->>'imageSha' = payload->'commit'->>'imageSha'
       AND finished_at > now() - interval '6 hours'
     ORDER BY finished_at DESC LIMIT 1
  `) as Array<{ commit_id: string | null }>;
  return r?.commit_id ?? null;
}

/**
 * Convert a volume, or say what it is doing. Never throws on a refusal: the
 * caller maps the refusal to a response.
 */
export async function startConversion(vol: VolumeRecord, opts: ConvertOpts = {}): Promise<ConvertStarted> {
  const [cur] = await db.execute(sql`SELECT vol_format, head_commit_id, durable_seq, commit_seq, deleted_at FROM volumes WHERE id = ${vol.id}`) as Array<any>;
  if (!cur || cur.deleted_at) return refuse(404, 'not_found', 'volume not found');
  const format = volumeFormat({ volFormat: cur.vol_format });
  if (format >= 2 && !opts.finish) return { ok: true, state: 'converted', volFormat: format };
  if (format < 2 && opts.finish) return refuse(409, 'not_flipped', 'finish is for a volume flipped to format 2');
  if (vol.mountPath === ROOT_MOUNT_PATH && !opts.allowRoot) {
    return refuse(409, 'root_disk_not_supported', 'a root disk stays format 1; pass allow_root to convert it anyway');
  }
  if (!cur.head_commit_id) return refuse(409, 'no_head', 'the volume has no head commit');
  // A no-flip pass converts what is durable: a live writer's head is ahead of
  // object storage for a moment after every commit.
  const head = opts.noFlip
    ? await newestDurableCommit(vol, Number(cur.durable_seq))
    : await resolveRef({ ...vol, headCommitId: cur.head_commit_id } as VolumeRecord, 'head');
  if (!head) return refuse(409, 'no_head', 'the volume has no head commit');
  if (!head.imageSha || !(Number(head.sizeBytes) > 0)) return refuse(409, 'no_image', 'the head commit has no image');
  if (!opts.verifyOnly && !opts.finish && !opts.noFlip && (await writers(vol.id)).blocking > 0) {
    return refuse(409, 'volume_mounted', 'a writer the flip cannot move live holds the volume (a sandbox between states, a lost mount of a running sandbox, a root disk or exclusive mount, a host without volume.format) or a node replica; retry once it has stopped');
  }
  // A conversion that finished verified but was never flipped (the control
  // plane restarted between the host's answer and the flip): flip it now, if
  // its commit is still the head, or live writers hold the volume.
  const verified = !opts.verifyOnly && !opts.finish && !opts.noFlip && !opts.atStart ? await verifiedConversion(vol.id) : null;
  if (verified) {
    const out = await flipVolumeFormat(vol.id, verified);
    if (out === 'flipped' || out === 'converted') {
      if (out === 'flipped') await audit(vol, 'ok', { commit_id: verified, resumed: true });
      return { ok: true, state: 'flipped', volFormat: 2, commitId: verified };
    }
  }
  if (!opts.noFlip && Number(cur.durable_seq) < Number(cur.commit_seq)) return refuse(409, 'head_not_durable', 'the head commit has blocks that are not in object storage yet; retry shortly');
  const ref: CommitRef = refOf(head);
  if (await abortedRunning(vol.id)) return refuse(409, 'conversion_aborting', 'an aborted conversion of the volume is still running on its host; retry once it has ended');
  const hostId = await pickConvertHost(vol, opts.hostId ?? null, opts.noFlip || opts.base || opts.atStart ? VOL_CONVERT_BASE_V : VOL_CONVERT_V);
  if (!hostId) return refuse(503, 'unavailable', opts.hostId ? 'that host cannot run volume.gateway.convert (volConvertV, volChunkV)' : 'no host that can run volume.gateway.convert is available');
  const payload = {
    orgId: vol.orgId, volumeId: vol.id, commit: ref, round: opts.round ?? 1,
    ...(opts.verifyOnly ? { verifyOnly: true } : {}),
    ...(opts.batchBlocks ? { batchBlocks: opts.batchBlocks } : {}),
    ...(opts.parallel ? { parallel: opts.parallel } : {}),
    ...(opts.allowRoot ? { allowRoot: true } : {}),
    // The finish leaves a recipe a moved mount stored as it is (and
    // verifies it): it never writes over a live writer's recipe.
    ...(opts.finish ? { finish: true, skipStored: true } : {}),
    ...(opts.noFlip ? { noFlip: true } : {}),
    ...(opts.atStart ? { atStart: true } : {}),
    ...(opts.base ? { base: opts.base } : {}),
    ...(opts.maxDeltaBlocks ? { maxDeltaBlocks: opts.maxDeltaBlocks } : {}),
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

/** The newest commit on the head whose blocks are all in object storage. */
async function newestDurableCommit(vol: VolumeRecord, durableSeq: number) {
  const [c] = await db.select().from(volumeCommits)
    .where(and(eq(volumeCommits.volumeId, vol.id), lte(volumeCommits.seq, durableSeq), eq(volumeCommits.onHead, true), isNotNull(volumeCommits.imageSha)))
    .orderBy(desc(volumeCommits.seq)).limit(1);
  return c ?? null;
}

/** Whether an aborted conversion of the volume is still open (abortConversion): no other may start until it ends. */
async function abortedRunning(volumeId: string): Promise<boolean> {
  const [r] = await db.execute(sql`
    SELECT 1 AS x FROM host_commands WHERE op = ${VOL_CONVERT_OP} AND payload->>'volumeId' = ${volumeId}
       AND status IN ('pending', 'in_progress') AND COALESCE((payload->>'aborted')::boolean, false) LIMIT 1
  `) as Array<{ x: number }>;
  return !!r;
}

/**
 * Stops a volume's conversion from being flipped. A command no host has
 * picked yet is ended at once (failed, result.aborted). One a host runs is
 * marked aborted and left to finish: the host has no way to be stopped
 * mid-run, so it stays open and counted (the bulk runner's load, the join of
 * a second request, abortedRunning), and its answer, verified or not, flips
 * nothing (onConvertCommandComplete, verifiedConversion). The volume stays
 * format 1. A flipped volume is not taken back (see the header).
 */
export async function abortConversion(volumeId: string, why = 'aborted by an operator'): Promise<{ cancelled: number; volFormat: number | null }> {
  const rows = await db.execute(sql`
    UPDATE host_commands
       SET payload = payload || '{"aborted": true}'::jsonb,
           status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END,
           finished_at = CASE WHEN status = 'pending' THEN now() ELSE finished_at END,
           error_message = CASE WHEN status = 'pending' THEN ${`aborted: ${why}`} ELSE error_message END,
           result = CASE WHEN status = 'pending' THEN '{"aborted": true}'::jsonb ELSE result END
     WHERE op = ${VOL_CONVERT_OP} AND payload->>'volumeId' = ${volumeId} AND status IN ('pending', 'in_progress') AND finished_at IS NULL
    RETURNING id
  `) as Array<{ id: string }>;
  const [v] = await db.execute(sql`SELECT org_id, vol_format FROM volumes WHERE id = ${volumeId}`) as Array<{ org_id: string; vol_format: number | null }>;
  if (v && rows.length) await audit({ id: volumeId, orgId: v.org_id }, 'error', { aborted: true, commands: rows.map((r) => r.id), why });
  return { cancelled: rows.length, volFormat: v ? Number(v.vol_format ?? 1) : null };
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
  const p = (cmd.payload ?? {}) as { orgId?: string; volumeId?: string; commit?: CommitRef; round?: number; verifyOnly?: boolean; allowRoot?: boolean; batchBlocks?: number; parallel?: number; aborted?: boolean; finish?: boolean; noFlip?: boolean; atStart?: boolean };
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
  if (p.aborted) {
    await audit(vol, 'error', { ...stats, aborted: true, verified: r.verified === true });
    return;
  }
  if (p.verifyOnly || p.finish) {
    await audit(vol, r.verified === true ? 'ok' : 'error', { ...stats, ...(p.finish ? { finish: true } : { verify_only: true }), verified: r.verified === true, failed: r.failed });
    return;
  }
  if (r.verified !== true || r.imageSha !== p.commit.imageSha) {
    console.warn(`[vol] conversion of ${p.volumeId} did not verify (${r.failed ?? '?'} blocks failed); volume stays format 1`);
    await audit(vol, 'error', { ...stats, verified: false, failed: r.failed });
    return;
  }
  if (p.noFlip) {
    // The next start of the sandbox reads this hint with the row it loads
    // anyway, so a start with nothing to convert pays nothing.
    // After PRECONVERT_MAX_MISSES holds that cost time and converted nothing
    // it stops asking: a volume that keeps missing must not tax every start.
    const hinted = await db.execute(sql`UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${ROOT_PRECONVERT_KEY}::text, ${JSON.stringify({ volumeId: p.volumeId, commitId: p.commit.commitId, at: new Date().toISOString() })}::jsonb)
       WHERE id = (SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${p.volumeId} AND mount_path = ${ROOT_MOUNT_PATH} AND unmounted_at IS NULL LIMIT 1)
         AND COALESCE((metadata->>${ROOT_PRECONVERT_MISSES_KEY})::int, 0) < ${PRECONVERT_MAX_MISSES} RETURNING id`) as Array<{ id: string }>;
    if (!hinted.length) console.warn(`[vol] no-flip pass of ${p.volumeId} verified; no start hold asked for (no root mount, or ${PRECONVERT_MAX_MISSES} holds missed: rerun --preconvert-root to try again)`);
    await audit(vol, 'ok', { ...stats, no_flip: true, verified: true });
    return;
  }
  const out = await flipVolumeFormat(p.volumeId, p.commit.commitId);
  await audit(vol, out === 'flipped' || out === 'converted' ? 'ok' : 'error', { ...stats, verified: true, flip: out });
  if (out === 'flipped') console.log(`[vol] volume ${p.volumeId} is format 2 (${r.distinct} blocks verified, ${Math.round((r.convertMBps ?? 0))} MiB/s)`);
  if (out === 'head_moved' && !p.atStart && (p.round ?? 1) < MAX_ROUNDS) {
    // Written to while it converted: the blocks the new head changed.
    const [v] = await db.select().from(volumes).where(eq(volumes.id, p.volumeId)).limit(1);
    if (!v) return;
    const next = await startConversion(v, {
      hostId: cmd.hostId, round: (p.round ?? 1) + 1, allowRoot: p.allowRoot, batchBlocks: p.batchBlocks, parallel: p.parallel,
    });
    if (!next.ok) console.warn(`[vol] conversion of ${p.volumeId}: round ${(p.round ?? 1) + 1} not started: ${next.refusal.code}`);
  }
}

/**
 * The last step of a live conversion: once a flipped volume's live writers
 * have moved to format 2, convert its head, which turns the whole blocks they
 * committed before the move into recipes (the host skips what earlier rounds
 * stored, and leaves a recipe a moved mount stored as it is). Correct to
 * skip or to fail: a whole block reads on a format 2 row.
 */
export async function finishConversion(vol: VolumeRecord, opts: Pick<ConvertOpts, 'hostId' | 'batchBlocks' | 'parallel'> = {}): Promise<ConvertStarted> {
  return startConversion(vol, { ...opts, finish: true });
}

/** `sandboxes.metadata` key: a verified no-flip pass exists, so the next start is worth holding. Never trusted beyond that. */
export const ROOT_PRECONVERT_KEY = 'rootPreconvert';
/**
 * The longest a start waits for the delta. Under Bun's request idle timeout
 * (SERVER_IDLE_TIMEOUT_S, 60 s: past it a held POST /start loses its connection
 * while the start goes on), and under the reconciler's START_CLAIM_GRACE_MS
 * (90 s), which the hold's end re-stamps.
 */
export const HOLD_MS = 45_000;
const SETTLE_MS = 15_000;
const JOIN_PASS_MS = 10_000;
/** Batches of a held start's delta at once: its blocks are scattered, one or two per 1 GiB window. */
const HOLD_PARALLEL = 8;
/** Holds that cost real time and did not convert, in a row, before passes stop asking for another. */
export const PRECONVERT_MAX_MISSES = 3;
/** `sandboxes.metadata` key: those holds so far. A new `--preconvert-root` run clears it. */
export const ROOT_PRECONVERT_MISSES_KEY = 'rootPreconvertMisses';
/** How long a held start's whole request may run: the answer must beat Bun's 60 s idle timeout. */
const HELD_REQUEST_MS = 55_000;
/** What is left of a held request's time for its own wait after the hold. */
export const heldWaitMs = (since: number, now = Date.now()): number => Math.max(0, HELD_REQUEST_MS - (now - since));
/** The largest delta a held start converts, in 1 MiB blocks: about 25 s at 60 MiB/s. A root disk 15 min behind is a few hundred. */
export const HOLD_MAX_DELTA_BLOCKS = 1536;
/** A verified pass this old no longer stands for the volume: the sweep keeps its packs for PRECONVERT_KEEP_DAYS. */
export const PRECONVERT_BASE_MAX_DAYS = 7;
export const PRECONVERT_KEEP_DAYS = 14;

/** A host_commands row (alias `h`) whose conversion finished, verified the commit it was given, and was not aborted. */
const acceptedPass = (h: string) => sql.raw(`(${h}.status = 'done' AND COALESCE((${h}.payload->>'aborted')::boolean, false) = false
  AND ${h}.result->>'verified' = 'true' AND ${h}.result->>'imageSha' = ${h}.payload->'commit'->>'imageSha')`);

/** What a pass's command row must say for its work to count (the loop's view of acceptedPass). */
export const passAccepted = (c: { status?: string; result?: any; aborted?: unknown } | undefined): boolean =>
  c?.status === 'done' && c.result?.verified === true && c.aborted !== true && c.aborted !== 'true';

/**
 * The commit of the newest accepted no-flip pass of the volume, if recent
 * enough: every block it names has been read back from its recipe. A later
 * conversion with no base rewrites the recipes of blocks that commit names;
 * unless it was accepted (and so is the newer answer) those recipes were
 * never verified, so the older commit stands for nothing any more and the
 * next pass starts over.
 */
export async function preconvertedBase(volumeId: string): Promise<CommitRef | null> {
  const [r] = await db.execute(sql`
    SELECT n.payload->'commit' AS commit FROM host_commands n
     WHERE n.payload->>'volumeId' = ${volumeId} AND n.op = ${VOL_CONVERT_OP} AND n.created_at > now() - make_interval(days => ${PRECONVERT_BASE_MAX_DAYS})
       AND COALESCE((n.payload->>'noFlip')::boolean, false) AND ${acceptedPass('n')}
       AND NOT EXISTS (SELECT 1 FROM host_commands x
             WHERE x.payload->>'volumeId' = ${volumeId} AND x.op = ${VOL_CONVERT_OP} AND x.created_at > n.created_at
               AND x.payload->'base' IS NULL AND COALESCE((x.payload->>'verifyOnly')::boolean, false) = false AND NOT ${acceptedPass('x')})
     ORDER BY n.created_at DESC LIMIT 1
  `) as Array<{ commit: CommitRef }>;
  return r?.commit ?? null;
}

/** One no-flip pass of a root disk: the blocks the last verified commit does not name, or everything if there is none. */
export async function preconvertRoot(vol: VolumeRecord, opts: Pick<ConvertOpts, 'hostId' | 'batchBlocks' | 'parallel'> & { full?: boolean } = {}): Promise<ConvertStarted> {
  if (vol.mountPath !== ROOT_MOUNT_PATH) return refuse(409, 'not_root', 'a no-flip pass is for a root disk');
  const base = opts.full ? null : await preconvertedBase(vol.id);
  return startConversion(vol, { hostId: opts.hostId, batchBlocks: opts.batchBlocks, parallel: opts.parallel, allowRoot: true, noFlip: true, ...(base ? { base } : {}) });
}

export type HoldOutcome = 'flipped' | 'format1' | 'not_root' | 'not_settled' | 'pass_running' | 'no_base' | 'no_host' | 'refused' | 'too_large' | 'failed' | 'timeout' | 'error';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const openConvert = async (volumeId: string) => (await db.execute(sql`
  SELECT id FROM host_commands WHERE payload->>'volumeId' = ${volumeId} AND op = ${VOL_CONVERT_OP} AND status IN ('pending', 'in_progress') LIMIT 1`) as Array<{ id: string }>)[0]?.id ?? null;

async function holdRun(vol: VolumeRecord, deadline: number): Promise<HoldOutcome> {
  // Nothing to convert against: no wait, and nothing of the volume's touched.
  if (!(await preconvertedBase(vol.id))) return 'no_base';
  // The stop's last commit lands a moment after the stop answers.
  const settleBy = Math.min(deadline, Date.now() + SETTLE_MS);
  for (;;) {
    const [v] = await db.execute(sql`SELECT COALESCE(v.vol_format, 1) AS f, v.durable_seq, v.commit_seq, ${writersSql('v.id')} AS w FROM volumes v WHERE v.id = ${vol.id} AND v.deleted_at IS NULL`) as Array<{ f: number; durable_seq: number; commit_seq: number; w: number }>;
    if (!v) return 'format1';
    if (Number(v.f) >= 2) return 'flipped';
    if (Number(v.w) === 0 && Number(v.durable_seq) >= Number(v.commit_seq)) break;
    if (Date.now() >= settleBy) return 'not_settled';
    await sleep(250);
  }
  // A pass still running: only one conversion of a volume at a time.
  const joinBy = Math.min(deadline, Date.now() + JOIN_PASS_MS);
  while (await openConvert(vol.id)) {
    if (Date.now() >= joinBy) { await abortConversion(vol.id, 'a start held for the delta found a pass still running'); return 'pass_running'; }
    await sleep(250);
  }
  const base = await preconvertedBase(vol.id);
  if (!base) return 'no_base';
  const started = await startConversion(vol, { allowRoot: true, atStart: true, base, maxDeltaBlocks: HOLD_MAX_DELTA_BLOCKS, parallel: HOLD_PARALLEL });
  if (!started.ok) return started.refusal.code === 'unavailable' ? 'no_host' : 'refused';
  if (started.state === 'converted' || started.state === 'flipped') return 'flipped';
  for (;;) {
    const [c] = await db.execute(sql`SELECT status, error_message FROM host_commands WHERE id = ${started.commandId}`) as Array<{ status: string; error_message: string | null }>;
    const [v] = await db.execute(sql`SELECT COALESCE(vol_format, 1) AS f FROM volumes WHERE id = ${vol.id}`) as Array<{ f: number }>;
    if (Number(v?.f ?? 1) >= 2) return 'flipped';
    if (c && !['pending', 'in_progress'].includes(c.status)) {
      // Done, with the flip running in the host's completion: a beat to land.
      if (c.status === 'done') { await sleep(500); const [w] = await db.execute(sql`SELECT COALESCE(vol_format, 1) AS f FROM volumes WHERE id = ${vol.id}`) as Array<{ f: number }>; return Number(w?.f ?? 1) >= 2 ? 'flipped' : 'format1'; }
      return (c.error_message ?? '').includes('delta_too_large') ? 'too_large' : 'failed';
    }
    if (Date.now() >= deadline) { await abortConversion(vol.id, 'the start hold ended'); return 'timeout'; }
    await sleep(250);
  }
}

/**
 * Holds a start of a root-disk sandbox with a verified no-flip pass for at
 * most HOLD_MS, to convert the delta to the stopped head and flip the volume
 * first. Never throws and never fails the start: whatever happens, the start
 * goes on, on the format the row says when this returns. One attempt per
 * pass: the hint is cleared, and the next pass writes it again.
 */
export async function convertRootAtStart(sandboxId: string, orgId: string, volumeId: string, holdMs = HOLD_MS): Promise<HoldOutcome> {
  const t0 = Date.now();
  let out: HoldOutcome = 'error';
  try {
    const { resolveVolume } = await import('./service');
    const vol = await resolveVolume(orgId, volumeId);
    // The hint is only a hint: it must name this sandbox's own root disk.
    const [own] = await db.execute(sql`SELECT 1 AS x FROM volume_mounts WHERE sandbox_id = ${sandboxId} AND volume_id = ${volumeId} AND mount_path = ${ROOT_MOUNT_PATH} AND unmounted_at IS NULL LIMIT 1`) as Array<{ x: number }>;
    out = !vol || !own ? 'not_root' : await Promise.race([holdRun(vol, t0 + holdMs), sleep(holdMs + 2000).then((): HoldOutcome => 'timeout')]);
    if (out === 'timeout') await Promise.race([abortConversion(volumeId, 'the start hold ended'), sleep(1000)]);
  } catch (e: any) {
    console.warn(`[vol] start hold of ${sandboxId}: ${e?.message ?? e}`);
  }
  // A hold that cost real time and converted nothing counts against the next.
  const missed = !['flipped', 'format1', 'no_base', 'not_root'].includes(out) && Date.now() - t0 >= 5000;
  await Promise.race([db.execute(sql`UPDATE sandboxes
      SET metadata = (COALESCE(metadata, '{}'::jsonb) - ${ROOT_PRECONVERT_KEY}::text - ${ROOT_PRECONVERT_MISSES_KEY}::text)
            || CASE WHEN ${missed} THEN jsonb_build_object(${ROOT_PRECONVERT_MISSES_KEY}::text, COALESCE((metadata->>${ROOT_PRECONVERT_MISSES_KEY})::int, 0) + 1)
                    WHEN ${out === 'flipped'} THEN '{}'::jsonb
                    ELSE COALESCE(jsonb_build_object(${ROOT_PRECONVERT_MISSES_KEY}::text, (metadata->>${ROOT_PRECONVERT_MISSES_KEY})::int), '{}'::jsonb) END,
          lifecycle_claimed_at = now()
    WHERE id = ${sandboxId} AND state IN ('starting', 'resuming', 'unarchiving')`).catch((e: any) => console.warn(`[vol] start hold of ${sandboxId}: ${e?.message ?? e}`)), sleep(1000)]);
  console.log(`[vol] start hold of ${sandboxId} (${volumeId}): ${out} in ${Date.now() - t0} ms`);
  return out;
}
