// Sandbox mounts: parsing the create-time `volumes` field, resolving each
// mount to the image it will serve (the head, or a derived sub_path image), the
// VolMount payload hosts receive, and the mount rows' life cycle as commands
// complete and sandboxes stop, start and die (contract sections 2.3, 4.4, 5).

import { and, desc, eq, getTableColumns, inArray, isNotNull, isNull, ne, notInArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db/client';
import { startQuery } from '../db/startQuery';
import { bootImageMountColumns, bootImageMountWhere, type BootImageMount } from './bootImageOpening';
import { inOrder, refusalDetail, refuseWhen } from '../db/pipeline';
import { dbGlobal } from '../db/global';
import { hosts, sandboxes, templates, volumes, volumeCommits, volumeMounts, volumeNodeReplicas, volumeSubimages } from '../db/schema';
import { K, retiredBool, retiredNumber, rootDiskCapGb, volAsyncIndexEnabled, volLimits, volPrewarmEnabled, volRpoEnabled } from '../config';
import { rpoPolicy } from './policy';
import { newMountId, VOLUME_ID_RE, normalizeSubdir, validateGuestMountPath, volumeMountPathsOverlap, VolPathError, apiPath } from './paths';
import { commitById, mergeInputsLive, refOf, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { subPathImageMaxBytes } from './limits';
import { growOnDemand, liveVolumeWhere, resolveRef, resolveVolume, volumeFormat, VOL_FORMAT_CHUNKED } from './service';
import { canMoveMount, guardedMountUpdate, HOST_LOSABLE_STATES, isMountState, type MountState } from './volumeMountState';
import { clearSubCurrent, DRIVE_SYNC_MIN_VOL_V } from './driveSync';
import { createPhaseClock, type PhaseClock } from '../createPhaseClock';
import type { CommitRef } from './format';
import { scopeAllows } from '../scopes';
import { appliedKey, notifyVol, headKey, mountKey, subimageKey, waitUntil } from './events';
import { captureMessage } from '../observability';
import { VOL_V_ASYNC_INDEX, VOL_V_CHUNK_BEHIND, VOL_V_DRIVE_LOG, VOL_V_DRIVE_LOG_SUBDIR, VOL_V_FSYNC, VOL_V_INLINE_META } from './meta';
import { hostVolV } from './fastack';
import { denseRecipesAllowed } from './denseRecipes';
import { volEarlyCleanCommitEnabled } from '../config';
import { boolField } from './validate';
import { directoryMatters, throwIfElsewhere, volumeElsewhere } from './directory';
import { newsToMount, shownJoins, shownSeq } from './staleSql';
import { parseShare, parseShareFallback, requestedShare, shareColumns, type ShareColumns, type ShareFallback, type ShareMode } from './nodeShare';
import { classifyMountFailure, DERIVE_RETRY_S, holdBackoffMs, withHoldCode, type HoldDecision } from './mountHolds';
import { admitSharedfsWriter, hostSharedfsV, isSharedfs, sharedfsBootEntry, sharedfsSpecProblem, SHAREDFS_SHARE_COLUMNS, type VolSharedfsMount } from './sharedfs';
import { heldUnsavedWrites, recordHostLostWrites, type LostMountRow } from './hostLostWrites';
import { mountOwnerError, ownerError } from './ownerError';

type Tx = any;
export type MountRow = typeof volumeMounts.$inferSelect;

/**
 * Mounts per sandbox, any engine. A bound on the request, not on a device: a
 * shared (sharedfs) mount is a FUSE relay over vsock (invm-agent volshare.go)
 * and takes no PCI slot in the guest.
 */
export const MAX_MOUNTS_PER_SANDBOX = 64;

/**
 * Private mounts per sandbox. Each one is a virtio-blk disk on the guest's
 * only PCI segment. Cloud Hypervisor v52 gives a segment 32 device ids
 * (pci/src/bus.rs NUM_DEVICE_IDS); the host bridge, rng, root disk, guestkmod
 * disk, net and vsock take 6 (host-agent startVM; a rig guest listed exactly
 * those 6 functions, 2026-11-20), a scratch disk, balloon or virtio-mem one
 * each, each GPU one more plus a virtio-iommu: 23 left for volumes on a box
 * with all three and no GPU. 8 is not that ceiling: it bounds the per-disk
 * vold device (4 queue threads) and the up to 8 CH queue threads each disk
 * gets. Raise it after measuring those.
 * The org's volMaxMountsPerSandbox may lower it, never raise it (config.ts).
 */
export const MAX_PRIVATE_MOUNTS_PER_SANDBOX = 8;

/** A mount row that runs as a disk in the guest (anything not node-shared). */
export const runsPrivate = (r: { shareEffective?: string | null }): boolean => r.shareEffective !== 'node';

/** The refusal for one private mount too many. `limit: 'mounts'` is the code clients already match. */
export function privateMountRefusal(max: number, why?: string): VolConflict {
  return new VolConflict(403, 'quota_exceeded',
    `a sandbox may have at most ${max} private volume mounts; shared (sharedfs) volume mounts do not count${why ? ` (${why})` : ''}`,
    { limit: 'mounts', max });
}

// ── the create-time `volumes` field ───────────────────────────────────────

/** `ref` (a tag or commit id) pins a read-only mount to that commit instead of the head. */
export type MountSpec = {
  mountPath: string; volume: string; readOnly: boolean; subdir: string; ref?: string; share?: ShareMode; shareFallback?: ShareFallback;
  /** One writer, fenced like a root disk (exclusiveOpt). */
  exclusive?: boolean;
  /** An exclusive mount's volume belongs to the sandbox and is deleted with it. */
  deleteWithSandbox?: boolean;
  /**
   * false: the mount never fails its create or attach (vol/optionalMounts.ts).
   * One that cannot be prepared is held by the control plane, which retries
   * it. Absent = true: the mount is required, as it always was.
   */
  required?: boolean;
};

/**
 * `required` of a map or array entry: true unless it says false. An exclusive
 * mount is the box's one writer (its work volume): it is always required.
 */
function requiredOpt(e: { required?: unknown; exclusive?: unknown }, field: string): Pick<MountSpec, 'required'> {
  const required = boolField(e.required, `${field}.required`, true);
  if (required) return {};
  if (e.exclusive === true) throw new VolPathError(`${field}: an exclusive mount is the volume's one writer; it cannot be required: false`);
  return { required: false };
}

/** A spec the caller marked required: false. */
export const isOptionalSpec = (s: Pick<MountSpec, 'required'>): boolean => s.required === false;

/**
 * `{exclusive, deleteWithSandbox}` for a map entry (docs/internal/ptxp-v2.md,
 * the work volume). An exclusive mount is the volume's one writer: read/write,
 * the whole volume (a sub_path image cannot fast-forward the head), at the
 * head (no ref). delete_with_sandbox
 * is only for an exclusive mount.
 */
function exclusiveOpt(v: any, mountPath: string, readOnly: boolean): Pick<MountSpec, 'exclusive' | 'deleteWithSandbox'> {
  const field = `volumes["${mountPath}"]`;
  const exclusive = boolField(v.exclusive, `${field}.exclusive`);
  const deleteWithSandbox = boolField(v.delete_with_sandbox, `${field}.delete_with_sandbox`);
  if (!exclusive) {
    if (deleteWithSandbox) throw new VolPathError(`${field}.delete_with_sandbox needs exclusive: true`);
    return {};
  }
  if (readOnly) throw new VolPathError(`${field}: an exclusive mount is the volume's one writer; it cannot be read_only`);
  if (v.subdir) throw new VolPathError(`${field}: an exclusive mount takes the whole volume; it cannot have a subdir`);
  if (v.ref) throw new VolPathError(`${field}: an exclusive mount opens at the head; it cannot have a ref`);
  return { exclusive: true, ...(deleteWithSandbox ? { deleteWithSandbox: true } : {}) };
}

/** A pinned mount's ref: read-only only, since a writer always works on the head. */
export function mountRef(raw: unknown, readOnly: boolean, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 128) throw new VolPathError(`${field} must be a tag name or commit id`);
  if (raw.toLowerCase() === 'head') return undefined;
  if (!readOnly) throw new VolPathError(`${field} needs a read-only mount; a read/write mount always opens at the head`);
  return raw;
}

/**
 * Mounting a volume reaches its data, so a scoped key needs a volumes scope
 * as well as the sandboxes one its route is graded on: volumes:read for
 * read-only mounts, volumes:write when any mount is read/write. Unscoped
 * credentials (cookie session, ADMIN_TOKEN) are full access by definition.
 */
export function mountScopeAllowed(auth: { role?: string | null; scopes?: string[] | null }, specs: Array<{ readOnly: boolean }>): boolean {
  if (auth.role === 'admin') return true;
  if (!Array.isArray(auth.scopes)) return true;
  return scopeAllows(auth.scopes, 'volumes', specs.some((m) => !m.readOnly) ? 'write' : 'read');
}

/** Whether preparing a mount may write the volume (create a missing subdir): volumes:write. */
export const mayWriteVolumes = (auth: { role?: string | null; scopes?: string[] | null }): boolean =>
  mountScopeAllowed(auth, [{ readOnly: false }]);

/**
 * `{share, shareFallback}` for what the entry names, else nothing: a spec
 * without them is the spec it always was.
 */
function shareOpt(e: { share?: unknown; share_fallback?: unknown }, field: string): { share?: ShareMode; shareFallback?: ShareFallback } {
  const share = parseShare(e.share, `${field}.share`);
  const shareFallback = parseShareFallback(e.share_fallback, `${field}.share_fallback`);
  return { ...(share ? { share } : {}), ...(shareFallback ? { shareFallback } : {}) };
}

/**
 * Both accepted shapes (contract 4.4): the map `{"/data": {"volume", "read_only",
 * "subdir"}}` and the legacy array `[{"volume_id","mount_path","subpath","mode"}]`.
 * Validates paths, overlap and the total ceiling. The private ceiling needs
 * the volumes: a shared volume never runs private whatever the spec says, and
 * a node request may fall back to private. insertMountRows counts it once the
 * share is decided. One volume may appear more than once.
 */
export function parseSandboxVolumes(raw: unknown): MountSpec[] {
  const specs: MountSpec[] = [];
  if (raw === undefined || raw === null) return specs;
  if (Array.isArray(raw)) {
    for (const e of raw as any[]) {
      if (!e || typeof e !== 'object') throw new VolPathError('each volumes[] entry must be an object');
      const volume = e.volume_id ?? e.volume;
      if (typeof volume !== 'string' || !volume) throw new VolPathError('volumes[].volume_id is required');
      const mode = e.mode ?? 'rw';
      if (mode !== 'rw' && mode !== 'ro') throw new VolPathError('volumes[].mode must be "rw" or "ro"');
      const readOnly = mode === 'ro' || boolField(e.read_only, 'volumes[].read_only');
      if (e.exclusive !== undefined || e.delete_with_sandbox !== undefined) {
        throw new VolPathError('exclusive mounts use the map form: volumes: {"/work": {"volume": "<name>", "exclusive": true}}');
      }
      specs.push({ mountPath: e.mount_path, volume, readOnly, subdir: e.subpath ?? e.subdir ?? '', ref: mountRef(e.ref, readOnly, 'volumes[].ref'), ...shareOpt(e, 'volumes[]'), ...requiredOpt(e, 'volumes[]') });
    }
  } else if (typeof raw === 'object') {
    for (const [mountPath, e] of Object.entries(raw as Record<string, any>)) {
      const v = typeof e === 'string' ? { volume: e } : e;
      if (!v || typeof v !== 'object' || typeof v.volume !== 'string' || !v.volume) throw new VolPathError(`volumes["${mountPath}"].volume is required`);
      const readOnly = boolField(v.read_only, `volumes["${mountPath}"].read_only`);
      specs.push({ mountPath, volume: v.volume, readOnly, subdir: v.subdir ?? '', ref: mountRef(v.ref, readOnly, `volumes["${mountPath}"].ref`), ...shareOpt(v, `volumes["${mountPath}"]`), ...exclusiveOpt(v, mountPath, readOnly), ...requiredOpt(v, `volumes["${mountPath}"]`) });
    }
  } else {
    throw new VolPathError('volumes must be an object keyed by mount path');
  }
  if (specs.length > MAX_MOUNTS_PER_SANDBOX) {
    throw new VolConflict(403, 'quota_exceeded', `a sandbox may have at most ${MAX_MOUNTS_PER_SANDBOX} volume mounts`, { limit: 'total_mounts', max: MAX_MOUNTS_PER_SANDBOX });
  }
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i]!;
    s.mountPath = validateGuestMountPath(s.mountPath);
    s.subdir = normalizeSubdir(s.subdir);
    for (let j = 0; j < i; j++) {
      if (volumeMountPathsOverlap(specs[j]!.mountPath, s.mountPath)) {
        throw new VolPathError(`mount path ${s.mountPath} overlaps ${specs[j]!.mountPath}`);
      }
    }
  }
  return specs;
}

// ── resolving a mount to an image ─────────────────────────────────────────

export type PreparedMount = {
  vol: VolumeRecord; mountPath: string; readOnly: boolean; subPath: string;
  /** The image the device serves: the head, or the derived sub_path image of the head. */
  commit: CommitRef;
  /** The plain volume commit the mount's changes are computed against. */
  baseCommitId: string;
  /** Set for a mount opened at a tag or commit: it stays there for its whole life. */
  pinnedCommitId?: string;
  /** The attach's share request (vol/nodeShare.ts); absent = never asked. */
  share?: ShareMode;
  /** What a node request does when node share cannot serve it; absent = the volume's default. */
  shareFallback?: ShareFallback;
  /** The volume's one writer, fenced like a root disk (MountSpec.exclusive). */
  exclusive?: boolean;
  /** An exclusive mount's volume belongs to the sandbox (rootVolume.ts assertSingleWriter). */
  deleteWithSandbox?: boolean;
  /** A drive mount opened at an earlier head's sub_path image; volume.sync catches it up (driveSubimage). */
  behindHead?: boolean;
  /** The caller marked it required: false (MountSpec.required): its row and its boot entry say so. */
  optional?: boolean;
  /** Writable, and only while the volume is shared (the create's sharedWrites). */
  needsShared?: true;
  /**
   * A shared volume's mount (vol/sharedfs.ts): no commit, no image, no
   * device. `commit` is SHAREDFS_NO_COMMIT and the row gets no commit ids;
   * the host serves it from its client's mount over node share.
   */
  sharedfs?: true;
};

/** The commit a shared volume's PreparedMount carries: none (its row stores null). */
export const SHAREDFS_NO_COMMIT: CommitRef = Object.freeze({ commitId: '', imageSha: '', indexSha: '', sizeBytes: 0 });

/**
 * An optional mount that could not be prepared: the row the control plane
 * holds for it instead (insertMountRows), and the failure that put it there.
 */
export type HeldMount = HoldDecision & {
  spec: MountSpec;
  /** The volume when it resolved; null for volume_not_found and volume_in_other_region, which get no row. */
  vol: VolumeRecord | null;
  /** May the retry create a missing subdir (the caller's volumes:write, as at the create). */
  mayCreateSubdirs: boolean;
  /** The error itself, for a caller that cannot take a hold (prepareMounts). */
  cause: unknown;
};

/** How long an optional mount waits for a departing writer before it is held pending (a required one waits DEPARTING_WAIT_MS). */
export const OPTIONAL_DEPARTING_WAIT_MS = 2_000;

/**
 * A drive mount's sub_path image: how long a new mount waits for the head's
 * before it opens on an earlier head's, how old that earlier one may be, and
 * whether a failed derivation opens on any retained earlier one instead of a
 * 503 (prod 2026-10-31: one stalled S3 block failed every derivation of one
 * folder for 37 min and 75 creates answered 503). volume.sync catches the
 * mount up once the sandbox runs.
 */
export const SUBIMAGE_SETTLE_MS = 500;
export const SUBIMAGE_FALLBACK_MAX_AGE_S = 3600;
export const SUBIMAGE_FAILED_FALLBACK = true;
const subimageSettleMs = (): number => retiredNumber(K.VOL_SUBIMAGE_SETTLE_MS, SUBIMAGE_SETTLE_MS);

/**
 * How long an optional mount waits for its head's sub_path image: the drive
 * settle wait (SUBIMAGE_SETTLE_MS), at most 2 s. Past it the
 * mount opens on an earlier image of the folder (drive volumes) or is held
 * pending; a required mount waits subimageWaitMs (20 s at a create).
 */
export const optionalSubimageWaitMs = (): number => Math.max(0, Math.min(2_000, subimageSettleMs()));

async function subimageOf(volumeId: string, commitId: string, subPath: string, ex: Tx = db): Promise<CommitRef | null> {
  const [row] = await ex.select().from(volumeSubimages).where(and(
    eq(volumeSubimages.volumeId, volumeId), eq(volumeSubimages.commitId, commitId), eq(volumeSubimages.subPath, subPath),
  )).limit(1);
  return row ? { commitId, imageSha: row.imageSha, indexSha: row.indexSha, sizeBytes: Number(row.sizeBytes), subPath } : null;
}

/** Folder images by (volume, commit, sub_path), as subimageOf returns them. */
type SubimageMap = Map<string, CommitRef>;
const subimageKey3 = (volumeId: string, commitId: string, subPath: string) => `${volumeId}\u0000${commitId}\u0000${subPath}`;

/**
 * The folder images a boot of this sandbox can serve its sub_path mounts from:
 * at each volume's head, and at the commit each mount served last (headRefFor's
 * fallback, and a create's prepared commit). One read for every mount, inside
 * bootReads; a miss falls back to subimageOf, so the map only ever saves a read.
 *
 * Two exact primary-key probes per mount (head, then the commit it served
 * last). Written as a join with `commit_id IN (head, mounted)` the IN was a
 * join filter: Postgres probed the key on volume_id (and sub_path) only and
 * walked every folder image the volume ever had. Prod 2026-11-04, a Kortix
 * drive: 6,074 images read to keep one, 4,808 buffers, 48.7 ms, inside every
 * create and start of a box with folder drives; this form, 14 buffers, 1 ms.
 */
export const subimagesOfSandboxQuery = (sandboxId: string) => sql`
    SELECT si.volume_id, si.commit_id, si.sub_path, si.image_sha, si.index_sha, si.size_bytes
      FROM ${volumeMounts} m
      JOIN ${volumes} v ON v.id = m.volume_id
      CROSS JOIN LATERAL (
        SELECT x.volume_id, x.commit_id, x.sub_path, x.image_sha, x.index_sha, x.size_bytes FROM ${volumeSubimages} x
         WHERE x.volume_id = m.volume_id AND x.commit_id = v.head_commit_id AND x.sub_path = m.sub_path
        UNION ALL
        SELECT x.volume_id, x.commit_id, x.sub_path, x.image_sha, x.index_sha, x.size_bytes FROM ${volumeSubimages} x
         WHERE x.volume_id = m.volume_id AND x.commit_id = m.mounted_commit_id AND x.sub_path = m.sub_path
      ) si
     WHERE m.sandbox_id = ${sandboxId} AND m.unmounted_at IS NULL AND m.sub_path <> ''
  `;

type SubimageRow = { volume_id: string; commit_id: string; sub_path: string; image_sha: string; index_sha: string; size_bytes: string | number };
const subimageMap = (rows: SubimageRow[]): SubimageMap => new Map(rows.map((r) => [subimageKey3(r.volume_id, r.commit_id, r.sub_path),
  { commitId: r.commit_id, imageSha: r.image_sha, indexSha: r.index_sha, sizeBytes: Number(r.size_bytes), subPath: r.sub_path }]));

export async function recordSubimage(volumeId: string, commitId: string, subPath: string, r: { imageSha: string; indexSha: string; sizeBytes: number; contentBytes?: number }): Promise<void> {
  const values = { volumeId, commitId, subPath, imageSha: r.imageSha, indexSha: r.indexSha, sizeBytes: Number(r.sizeBytes), contentBytes: Number(r.contentBytes ?? 0) };
  await db.insert(volumeSubimages).values(values).onConflictDoUpdate({
    target: [volumeSubimages.volumeId, volumeSubimages.commitId, volumeSubimages.subPath],
    set: { imageSha: values.imageSha, indexSha: values.indexSha, sizeBytes: values.sizeBytes, contentBytes: values.contentBytes, lastUsedAt: new Date() },
  });
  notifyVol(subimageKey(volumeId));
}

/**
 * The derived image of (commit, subPath), building it on the gateway when it
 * does not exist yet and waiting up to `waitMs`. Null on timeout — the build
 * keeps running and the next call finds it.
 *
 * `follow` (a caller that wants the folder at head, and `commit` was head
 * when it looked): an image of the folder at any later head serves too, and
 * the derivation is coalesced. While another derivation of the same folder
 * is in flight none is enqueued; once it lands, the next one is for the head
 * as it is then (and is derived from the one that landed, as a delta). A
 * head that moves every few seconds then costs one derivation at a time per
 * folder, never one per head move that each chase a head already gone.
 */
export async function ensureSubimage(
  vol: VolumeRecord, commit: CommitRecord, subPath: string, waitMs: number,
  /**
   * `reuseFailureS`: a derivation of this (commit, folder) that failed within
   * this many seconds answers with its failure instead of starting another
   * (an optional mount's prepare and retries: mountHolds.ts DERIVE_RETRY_S).
   */
  /**
   * `atLeastSeq` (with follow): an image at any head from this seq on ends
   * the wait, not only one at or after `commit` (a sync whose mount needs no
   * more than that).
   */
  /**
   * `known`: this (commit, folder)'s image, read a moment ago by the caller
   * (a mount's prepare reads it beside the head). Only a hit is passed; a
   * caller that found none lets this look again, as before.
   */
  opts: { reuseFailureS?: number; follow?: boolean; atLeastSeq?: number; known?: CommitRef | null } = {},
): Promise<CommitRef | null> {
  const hit = opts.known && opts.known.commitId === commit.id && opts.known.subPath === subPath
    ? opts.known : await subimageOf(vol.id, commit.id, subPath);
  if (hit) {
    // Keeps it (and the commit it derives from) retained while it is in use.
    void db.update(volumeSubimages).set({ lastUsedAt: new Date() }).where(and(
      eq(volumeSubimages.volumeId, vol.id), eq(volumeSubimages.commitId, commit.id), eq(volumeSubimages.subPath, subPath),
    )).catch(() => {});
    return hit;
  }
  const follow = opts.follow === true && commit.seq != null;
  const minSeq = Math.min(Number(commit.seq), opts.atLeastSeq ?? Number(commit.seq));
  const later = async () => (follow ? (await subimageInRange(vol.id, subPath, minSeq, null))?.ref ?? null : null);
  const early = await later();
  if (early) return early;
  const { ensureGateway } = await import('./gateway');
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const { wakeHost } = await import('../commandWake');
  const gw = await ensureGateway(vol, false); // the derivation is a host command
  // One derivation per (commit, subPath). Every mount of that folder asks at
  // once after a new head (and each host retries while it is derived), and a
  // look-then-enqueue without the lock let two callers both enqueue. The two
  // builds then wrote different bytes to the same sub/ key, and a host that
  // read the first one's sha got the second one's index.bin. Locked per
  // folder, not per commit: a follower decides on what is in flight for the
  // whole folder.
  const lockKey = `vol-subimage:${vol.id}:${subPath}`;
  const start = (target: CommitRecord) => db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    const existing = await tx.execute(sql`
      SELECT id, status, error_message, result->>'code' AS code, payload->>'maxBytes' AS max_bytes,
             created_at > now() - make_interval(secs => ${Math.max(0, opts.reuseFailureS ?? 0)}) AS recent
        FROM host_commands
       WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${vol.id}
         AND payload->'commit'->>'commitId' = ${target.id} AND payload->>'subPath' = ${subPath}
         AND created_at > now() - interval '1 hour'
       ORDER BY created_at DESC LIMIT 1
    `) as any[];
    // Done but with no image row (the hit above found none): a retention sweep took it, or its result was lost; ask again (a cached image answers at once).
    if (existing[0]?.id && existing[0].status !== 'failed' && existing[0].status !== 'done') return { cmdId: existing[0].id as string, enqueued: false };
    // Refused at everything the volume can hold: the same build refuses the
    // same way, so it answers at once. One refused under a smaller limit (the
    // folder cap, from a control plane before this one) is built again.
    if (existing[0]?.status === 'failed' && existing[0].code === 'sub_path_too_large' && Number(existing[0].max_bytes) >= subPathImageMaxBytes(vol)) {
      throw deriveFailed(existing[0].error_message);
    }
    if (opts.reuseFailureS && existing[0]?.status === 'failed' && existing[0].recent === true) {
      throw deriveFailed(existing[0].error_message);
    }
    if (follow) {
      const busy = await tx.execute(sql`
        SELECT 1 FROM host_commands c JOIN hosts h ON h.id = c.host_id
         WHERE c.op = 'volume.gateway.subimage' AND c.payload->>'volumeId' = ${vol.id} AND c.payload->>'subPath' = ${subPath}
           AND (c.status = 'pending' AND c.created_at > now() - make_interval(secs => ${SUBIMAGE_UNPICKED_S})
             OR c.status = 'in_progress' AND c.picked_at > now() - make_interval(secs => ${SUBIMAGE_IN_FLIGHT_S})
                AND h.last_heartbeat > now() - make_interval(secs => ${SUBIMAGE_HOST_SILENT_S}))
         LIMIT 1
      `) as any[];
      if (busy.length) return { cmdId: null as string | null, enqueued: false };
    }
    const from = await subimageReuseSource(tx, vol.id, target, subPath);
    const id = await enqueueHostCommand({
      hostId: gw.id, sandboxId: null, op: 'volume.gateway.subimage',
      payload: { volumeId: vol.id, orgId: vol.orgId, commit: refOf(target), subPath, maxBytes: subPathImageMaxBytes(vol), ...(from ? { from } : {}) },
    }, tx);
    subimageDerives.enqueued++;
    return { cmdId: id as string | null, enqueued: true };
  });
  let { cmdId, enqueued } = await start(commit);
  if (enqueued) wakeHost(gw.id);
  if (!cmdId) subimageDerives.coalesced++;
  return waitUntil(subimageKey(vol.id), waitMs, async () => {
    const got = await subimageOf(vol.id, commit.id, subPath) ?? await later();
    if (got) return got;
    if (!cmdId) {
      // Coalesced behind another derivation of the folder. Once it is done
      // this one starts, for the head as it is now.
      const [v] = await db.select({ head: volumes.headCommitId }).from(volumes).where(eq(volumes.id, vol.id)).limit(1);
      const now = v?.head && v.head !== commit.id ? await commitById(v.head) : null;
      const target = now && now.seq != null && Number(now.seq) > Number(commit.seq) ? now : commit;
      ({ cmdId, enqueued } = await start(target));
      if (enqueued) wakeHost(gw.id);
      return null;
    }
    const [cmd] = await db.execute(sql`SELECT status, error_message FROM host_commands WHERE id = ${cmdId}`) as any[];
    if (cmd?.status === 'failed') {
      throw deriveFailed(cmd.error_message);
    }
    return null;
  });
}

/**
 * How long an unfinished derivation counts as in flight for coalescing: past
 * it a follower enqueues its own. One the gateway took counts for
 * SUBIMAGE_IN_FLIGHT_S (the slowest whole builds took about 4 minutes; a
 * delta takes well under a second) while its host still heartbeats; one no
 * host took counts for SUBIMAGE_UNPICKED_S (a polling host takes a command
 * within a second or two). A lost one holds the folder no longer than that.
 */
export const SUBIMAGE_IN_FLIGHT_S = 240;
export const SUBIMAGE_UNPICKED_S = 30;
const SUBIMAGE_HOST_SILENT_S = 90;

/** Derivations enqueued, and head reads that waited on one in flight instead (the /metrics scrape). */
export const subimageDerives = { enqueued: 0, coalesced: 0 };

/**
 * subimageInRange's read. The head commits it may take are the volume's live
 * head commits from minSeq on, which volume_commits_live_head_seq_idx holds
 * by (volume_id, seq): the range is a few index entries. Without it the
 * planner walked volume_commits_retention_idx, keyed by volume_id alone, over
 * every unpurged commit of the volume and filtered seq there: prod 2026-11-03,
 * 24,474 rows (2,717 heap fetches) to find 4, 1.4 s cold and 9-10 s in
 * [db-blockers] under load, on every sub_path mount sync of the busiest
 * volumes. The predicate here must keep implying the index's
 * (on_head, expired_at IS NULL, purged_at IS NULL).
 */
export function subimageInRangeQuery(volumeId: string, subPath: string, minSeq: number, beforeSeq: number | null) {
  const below = beforeSeq == null ? sql.empty() : sql`AND c.seq < ${beforeSeq}`;
  return sql`
    SELECT si.commit_id, si.image_sha, si.index_sha, si.size_bytes, c.seq
      FROM volume_subimages si JOIN volume_commits c ON c.id = si.commit_id
     WHERE si.volume_id = ${volumeId} AND si.sub_path = ${subPath}
       AND c.volume_id = ${volumeId} AND c.on_head AND c.seq >= ${minSeq} ${below}
       AND c.expired_at IS NULL AND c.purged_at IS NULL
     ORDER BY c.seq DESC LIMIT 1
  `;
}

/**
 * The newest derived image of `subPath` at a head commit with
 * minSeq <= seq < beforeSeq (no upper bound when null), still retained, or
 * null. Marked used.
 */
export async function subimageInRange(volumeId: string, subPath: string, minSeq: number, beforeSeq: number | null): Promise<{ ref: CommitRef; seq: number } | null> {
  const [row] = await db.execute(subimageInRangeQuery(volumeId, subPath, minSeq, beforeSeq)) as
    Array<{ commit_id: string; image_sha: string; index_sha: string; size_bytes: number | string; seq: number | string }>;
  if (!row) return null;
  void db.update(volumeSubimages).set({ lastUsedAt: new Date() }).where(and(
    eq(volumeSubimages.volumeId, volumeId), eq(volumeSubimages.commitId, row.commit_id), eq(volumeSubimages.subPath, subPath),
  )).catch(() => {});
  return { ref: { commitId: row.commit_id, imageSha: row.image_sha, indexSha: row.index_sha, sizeBytes: Number(row.size_bytes), subPath }, seq: Number(row.seq) };
}

/** A derivation that failed. 503 'unavailable' for a required mount, as before; held sub_path_derive_failed for an optional one. */
const deriveFailed = (msg: string | null | undefined) =>
  withHoldCode(new VolConflict(503, 'unavailable', `deriving the sub_path image failed: ${ownerError(msg, 'the host could not do it') ?? 'unknown error'}`), 'sub_path_derive_failed');

/** The head's sub_path image is not derived yet. */
const stillDeriving = () =>
  withHoldCode(new VolConflict(503, 'unavailable', 'the sub_path image is still being derived; retry shortly', { retry_after: 2 }), 'sub_path_deriving');

/** How recently a derived image must have been used to be offered for reuse. */
const SUBIMAGE_REUSE_MAX_IDLE = sql`interval '1 day'`;

/**
 * The derived image of `subPath` the gateway may reuse for `commit`: the
 * newest one at an earlier, still retained head commit that was used within
 * the day. When nothing under the folder changed since, the gateway copies
 * its two root objects instead of building (volgw reuseSub), and otherwise
 * builds as before. Marked used here, in the enqueue's transaction: its row
 * roots the blocks the copy names until the new row is recorded, and
 * dropIdleSubimages only takes rows idle for the whole retention window.
 */
async function subimageReuseSource(tx: Tx, volumeId: string, commit: CommitRecord, subPath: string): Promise<{
  commit: CommitRef; sub: { imageSha: string; indexSha: string; sizeBytes: number; contentBytes: number };
} | null> {
  if (commit.seq == null || commit.indexSha == null) return null;
  const [row] = await tx.execute(sql`
    SELECT si.commit_id, si.image_sha, si.index_sha, si.size_bytes, si.content_bytes,
           c.image_sha AS c_image_sha, c.index_sha AS c_index_sha, c.size_bytes AS c_size_bytes
      FROM volume_subimages si JOIN volume_commits c ON c.id = si.commit_id
     WHERE si.volume_id = ${volumeId} AND si.sub_path = ${subPath}
       AND si.last_used_at > now() - ${SUBIMAGE_REUSE_MAX_IDLE} AND si.content_bytes > 0
       AND c.volume_id = ${volumeId} AND c.on_head AND c.seq < ${commit.seq}
       AND c.expired_at IS NULL AND c.purged_at IS NULL AND c.index_sha IS NOT NULL
     ORDER BY c.seq DESC LIMIT 1
  `) as Array<{ commit_id: string; image_sha: string; index_sha: string; size_bytes: number | string; content_bytes: number | string;
    c_image_sha: string; c_index_sha: string; c_size_bytes: number | string }>;
  if (!row) return null;
  await tx.update(volumeSubimages).set({ lastUsedAt: new Date() }).where(and(
    eq(volumeSubimages.volumeId, volumeId), eq(volumeSubimages.commitId, row.commit_id), eq(volumeSubimages.subPath, subPath),
  ));
  return {
    commit: refOf({ id: row.commit_id, imageSha: row.c_image_sha, indexSha: row.c_index_sha, sizeBytes: Number(row.c_size_bytes) }),
    sub: { imageSha: row.image_sha, indexSha: row.index_sha, sizeBytes: Number(row.size_bytes), contentBytes: Number(row.content_bytes) },
  };
}


/**
 * Resolve every spec to a volume and an image, before any capacity is booked.
 * A missing subdir chain is created by a gateway mkdirs commit first, but only
 * for a caller that may write the volume (`mayCreateSubdirs`); anyone else,
 * read-only mount or not, gets a 404 and the volume is left untouched.
 */
/**
 * The directory entry of the first volume of a create that is not here but
 * lives in another region, or null. Only that region's hosts can mount it, so
 * it decides where the box goes (vol/directory.ts).
 */
export async function mountsHomeElsewhere(orgId: string, specs: MountSpec[], resolved?: ResolvedVolumes) {
  if (!directoryMatters()) return null;  // no extra lookups on a single-region create
  // Every volume at once, judged in spec order (the first one elsewhere wins,
  // as before): one after another, N mounts were N round trips on the create
  // path (cp-roundtrips create_mounts). The reads are handed to the mounts'
  // prepare through `resolved`, which would otherwise read each volume again.
  const reads = specs.map((s) => {
    const r = resolved?.get(s.volume) ?? resolveVolume(orgId, s.volume);
    r.catch(() => {}); resolved?.set(s.volume, r); return r;
  });
  try {
    for (let i = 0; i < specs.length; i++) {
      if (await reads[i]) continue;
      const e = await volumeElsewhere(orgId, specs[i]!.volume);
      if (e) return { entry: e, asked: specs[i]!.volume };
    }
    return null;
  } finally {
    await Promise.allSettled(reads); // forwarding/refusal cannot leave sibling reads running
  }
}

/** Volume reads one create already made, by the spec's volume name or id: its mounts' prepare starts from them. */
export type ResolvedVolumes = Map<string, ReturnType<typeof resolveVolume>>;

type OpeningSnapshot = NonNullable<Awaited<ReturnType<typeof departingAndVolume>>>;
// Request-local, not a TTL cache. The routing lookup is the opening snapshot
// for explicit-ID head mounts: its departure set and its head are inseparable.
// Keys include org and subdir; the row map itself, as before, must belong
// to one org's one request (the create handler allocates it).
const openingSnapshots = new WeakMap<ResolvedVolumes, Map<string, Promise<OpeningSnapshot | null>>>();
const openingKey = (orgId: string, s: MountSpec) => JSON.stringify([orgId, s.volume, s.subdir ?? '']);

/** Start routing's volume reads, including the coherent opening facts for ID head mounts. */
export function resolveMountVolumes(orgId: string, specs: MountSpec[], resolved?: ResolvedVolumes, affinityIds?: string[]): Array<ReturnType<typeof resolveVolume>> {
  let snapshots = resolved && openingSnapshots.get(resolved);
  if (resolved && !snapshots) { snapshots = new Map(); openingSnapshots.set(resolved, snapshots); }
  return specs.map((s) => {
    let snapshot: Promise<OpeningSnapshot | null> | undefined;
    if (snapshots && VOLUME_ID_RE.test(s.volume) && !s.ref) {
      const key = openingKey(orgId, s);
      snapshot = snapshots.get(key);
      if (!snapshot) {
        snapshot = departingAndVolume(orgId, s.volume, s.subdir ?? '', affinityIds);
        snapshot.catch(() => {});
        snapshots.set(key, snapshot);
      }
    }
    // Names and pinned refs retain the ordinary resolution path. A same-volume
    // sibling may share its row, but never another folder's opening facts.
    const previous = resolved?.get(s.volume);
    const base = previous ?? (snapshot
      // A snapshot failure belongs to prepare (optional mounts may be held),
      // not routing. Fall back to its ordinary volume-only resolution here.
      ? snapshot.then((r) => r?.vol ?? null, () => resolveVolume(orgId, s.volume))
      : resolveVolume(orgId, s.volume));
    const read = previous && snapshot
      ? Promise.all([base, snapshot.catch(() => null)]).then(([vol]) => vol) : base;
    read.catch(() => {});
    resolved?.set(s.volume, read);
    return read;
  });
}

/** Affinity of the complete early opening wave; only exact prepared sets may use it. */
export function openingVolumeAffinity(orgId: string, specs: MountSpec[], resolved: ResolvedVolumes): Promise<VolumeAffinity | null> | null {
  const first = specs[0];
  const read = first && openingSnapshots.get(resolved)?.get(openingKey(orgId, first));
  // A failed opening is authoritative only for that mount's preparation.
  // An optional sibling may be held while another folder of the SAME volume
  // survives, so an exact ID-set match must still fall back on failure here.
  return read ? read.then((r) => r?.affinity ?? null, () => null) : null;
}

/** A spec's share request and fallback policy, only the keys it names. */
const shareFields = (s: MountSpec): Pick<PreparedMount, 'share' | 'shareFallback'> =>
  ({ ...(s.share ? { share: s.share } : {}), ...(s.shareFallback ? { shareFallback: s.shareFallback } : {}) });

/**
 * Who else holds the volume, for a new mount of it: refused while it has an
 * exclusive mount, and an exclusive mount is refused while it has any mount
 * or a merge still queued (its commits only ever fast-forward the head, so a
 * merge landing under it would fence it). Rechecked under the volume's
 * advisory lock in the create and attach transactions (assertSingleWriter).
 */
export async function assertMountableBeside(
  vol: { id: string; name: string }, exclusive: boolean, ex: Tx = db, opts: { refuseRootUse?: boolean } = {},
): Promise<void> {
  const [row] = await ex.execute(sql`SELECT ${liveHoldersSql(sql`${vol.id}`)} AS holders`) as Array<{ holders: LiveHolder[] }>;
  await assertMountableFromLive(vol, exclusive, row?.holders ?? [], ex, opts);
}

/** `sandbox_deleted`: the mount's sandbox is gone or deleted (its row ends with the delete's close). */
type LiveHolder = { exclusive: boolean; sandbox_id: string; mount_path: string; sandbox_deleted?: boolean };

/**
 * SQL, a boolean: the volume_mounts row aliased `m` is exclusive and its
 * sandbox is gone or deleted. SQL text only (no bind parameter), parenthesised
 * so a caller's `::boolean` cast covers all of it.
 */
const exclusiveHolderDeletedSql = (m: 'm' | 'lm') => sql.raw(
  `(${m}.exclusive AND NOT EXISTS (SELECT 1 FROM sandboxes hs WHERE hs.id = ${m}.sandbox_id AND hs.deleted_at IS NULL))`);

/** How long a create told that a deleted sandbox still holds the volume exclusively waits before it asks again. */
export const EXCLUSIVE_RELEASE_RETRY_S = 10;

/**
 * The refusal of a mount next to an exclusive mount. A deleted sandbox's is
 * on its way out: its row ends when its host reports the close (the final
 * save landed or is kept for its host to drain), answers that it holds
 * nothing of it (rootVolume.ts endDeletedSoleMounts), or is lost
 * (endSoleMountsOnLostHosts). The caller is told to retry. A live sandbox's
 * holds until it is deleted.
 */
function exclusiveHolderRefusal(vol: { name: string }, holder: LiveHolder): VolConflict {
  if (holder.sandbox_deleted) {
    return new VolConflict(409, 'volume_in_use',
      `volume ${vol.name} is still mounted exclusively by sandbox ${holder.sandbox_id}, which was deleted; it is released once that sandbox's host has closed it (its last save lands first), or once that host is given up for lost; retry shortly`,
      { sandbox_id: holder.sandbox_id, holder_deleted: true, retry_after: EXCLUSIVE_RELEASE_RETRY_S });
  }
  return new VolConflict(409, 'volume_in_use',
    `volume ${vol.name} is mounted exclusively by sandbox ${holder.sandbox_id}; it has one writer. Delete that sandbox to release it`,
    { sandbox_id: holder.sandbox_id, holder_deleted: false });
}

/**
 * The volume's live root and exclusive mounts: all a shared mount asks of the
 * others (volume_mounts_live_sole_idx holds only those, at most a few). Not
 * every live row: a volume 10,000 sandboxes mount was 10,000 rows, as JSON,
 * in every new mount.
 */
const liveHoldersSql = (volumeId: SQL) => sql<LiveHolder[]>`(SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'exclusive', lm.exclusive, 'sandbox_id', lm.sandbox_id, 'mount_path', lm.mount_path,
      'sandbox_deleted', ${exclusiveHolderDeletedSql('lm')}::boolean)), '[]'::jsonb)
    FROM volume_mounts lm WHERE lm.volume_id = ${volumeId} AND lm.unmounted_at IS NULL AND (lm.mount_path = '/' OR lm.exclusive))`;

// Shared by the ordinary read and the no-wait preparation snapshot. The
// transaction still rechecks this under its single-writer locks.
async function assertMountableFromLive(
  vol: { id: string; name: string }, exclusive: boolean, holders: LiveHolder[], ex: Tx,
  opts: { refuseRootUse?: boolean },
): Promise<void> {
  // A head mount's root-use refusal comes from the same read (it was a query
  // of its own in front of this one: one more round trip per mount).
  if (opts.refuseRootUse && holders.some((r) => r.mount_path === '/')) {
    throw new VolConflict(409, 'root_volume_in_use', `volume ${vol.name} is the root disk of a sandbox; it cannot be mounted elsewhere`);
  }
  const holder = holders.find((r) => r.exclusive === true);
  if (holder) throw exclusiveHolderRefusal(vol, holder);
  if (!exclusive) return;
  // Only an exclusive request asks whether any mount is live, and how many
  // for its refusal: a shared mount's check never counts them.
  const [live] = await ex.execute(sql`
    SELECT count(*)::int AS n FROM volume_mounts WHERE volume_id = ${vol.id} AND unmounted_at IS NULL
  `) as Array<{ n: number }>;
  if (Number(live?.n ?? 0) > 0) {
    const n = Number(live!.n);
    throw new VolConflict(409, 'volume_in_use', `volume ${vol.name} is mounted by ${n} other mount(s); an exclusive mount must be its only mount`, { mounts: n });
  }
  await assertNothingMovesHead(vol, ex);
}

/**
 * An exclusive mount's volume must have nothing that could still move its
 * head: its writer only fast-forwards the head it holds. Checked when it is
 * prepared and again under the create's lock (assertSingleWriter).
 */
export async function assertNothingMovesHead(vol: { id: string; name: string }, ex: Tx = db): Promise<void> {
  // Anything that could still move the head under the new writer: a merge
  // queued or running, or a parked (failed) merge an admin may retry.
  // A parked job whose side, base or given commit is purged cannot land
  // (dispatch parks it again, retry refuses it), so it does not count.
  const jobsQ = startQuery(ex.execute(sql`
    SELECT count(*) FILTER (WHERE j.state IN ('pending', 'running'))::int AS queued,
           count(*) FILTER (WHERE j.state = 'failed' AND j.superseded_at IS NULL AND ${mergeInputsLive(sql`j`)})::int AS parked
      FROM volume_merge_jobs j WHERE j.volume_id = ${vol.id} AND j.state IN ('pending', 'running', 'failed')
  `) as Promise<Array<{ queued: number; parked: number }>>);
  const [jobs] = await jobsQ;
  if (Number(jobs?.queued ?? 0) > 0) {
    throw new VolConflict(409, 'volume_busy', `volume ${vol.name} still has a merge queued; retry once it lands`, { retry_after: 5 });
  }
  if (Number(jobs?.parked ?? 0) > 0) {
    // The tenant cannot reach the admin endpoints; the operator reads this.
    console.warn(`[vol] exclusive mount of ${vol.id} refused: ${jobs!.parked} parked merge job(s); GET /internal/admin/vol/volumes/${vol.id}/merge-queue lists them, `
      + 'POST /internal/admin/vol/merge-jobs/<id>/retry or .../abandon settles each');
    throw new VolConflict(409, 'volume_busy',
      `volume ${vol.name} has ${jobs!.parked} unmerged change(s) waiting on support to be settled; it cannot be mounted exclusively until then`,
      { parked_merge_jobs: Number(jobs!.parked) });
  }
}

/** What prepareMountSet resolved: the mounts it can open, and the optional ones it holds. */
type PreparedSet = { prepared: PreparedMount[]; held: HeldMount[] };

type PrepareOpts = {
    subimageWaitMs: number; mayCreateSubdirs: boolean;
    /**
     * A drive mount may open behind its head (driveSubimage). Only for a new
     * sandbox: it reaching running is what sends the catch-up sync
     * (onSandboxState). A mount attached to a running one has no such moment.
     */
    openBehindHead?: boolean;
    charge?: (phase: string, ms: number) => void;
    /** Volume reads this request already made (mountsHomeElsewhere), used as each mount's first read. */
    resolved?: ResolvedVolumes;
};

/**
 * Every spec resolved to an image, or, for a spec marked required: false
 * that cannot be, a hold (vol/mountHolds.ts). A required spec's failure is
 * thrown as before: the first in spec order. An optional spec never throws,
 * and never makes the request wait out a required one's bounds: it waits at
 * most OPTIONAL_DEPARTING_WAIT_MS for a departing writer and
 * optionalSubimageWaitMs for its sub_path image.
 */
export async function prepareMountSet(orgId: string, specs: MountSpec[], opts: PrepareOpts): Promise<PreparedSet> {
  const now = Date.now();
  const settleBy = now + DEPARTING_WAIT_MS;
  const optionalBy = now + OPTIONAL_DEPARTING_WAIT_MS;
  const optionalOpts = { ...opts, subimageWaitMs: Math.min(opts.subimageWaitMs, optionalSubimageWaitMs()), optional: true };
  // Every spec at once. Each is a chain of database reads, a gateway stat and
  // perhaps a sub_path derivation, and none of it depends on another spec: in
  // turn, a Kortix create's two sub_path mounts of one drive paid both chains
  // end to end (prod 2026-10-29: p_mounts p90 1.8 s, p99 17 s). The first
  // required failure in spec order is the one reported, as before.
  const clocks = specs.map(() => createPhaseClock());
  const settled = await Promise.allSettled(specs.map((s, i) => (isOptionalSpec(s)
    ? prepareOne(orgId, s, optionalBy, optionalOpts, clocks[i]!)
    : prepareOne(orgId, s, settleBy, opts, clocks[i]!))));
  const over = await Promise.all(settled.map((r, i) => (r.status === 'rejected' && !isOptionalSpec(specs[i]!) ? overCapDeriving(orgId, specs[i]!, r.reason) : false)));
  const failed = settled.find((r, i): r is PromiseRejectedResult => r.status === 'rejected' && !isOptionalSpec(specs[i]!) && !over[i]);
  if (failed) throw failed.reason;
  // The [create-timing] clock gets the slowest spec's steps: that chain is
  // the time the create waited.
  if (opts.charge && clocks.length) {
    const total = (c: PhaseClock) => c.phases().reduce((n, [, ms]) => n + ms, 0);
    const slowest = clocks.reduce((a, b) => (total(b) > total(a) ? b : a));
    for (const [name, ms] of slowest.phases()) opts.charge(name, ms);
  }
  const prepared: PreparedMount[] = [];
  const held: HeldMount[] = [];
  for (let i = 0; i < specs.length; i++) {
    const r = settled[i]!;
    if (r.status === 'fulfilled') {
      prepared.push(isOptionalSpec(specs[i]!) ? { ...r.value, optional: true } : r.value);
      continue;
    }
    held.push(await holdFor(orgId, specs[i]!, r.reason, opts.mayCreateSubdirs));
  }
  return { prepared, held };
}

/**
 * A required mount whose sub_path image is not ready after the wait is
 * normally refused 503 and retried by its caller; the build lands and the
 * retry mounts. A folder past the folder cap is the exception: its build can
 * take minutes, and a folder too large for the file API must never be what
 * stops a sandbox starting. It is held like an optional mount and attached
 * when the image lands.
 */
async function overCapDeriving(orgId: string, spec: MountSpec, e: unknown): Promise<boolean> {
  if (!spec.subdir) return false;
  const code = classifyMountFailure(e).code;
  if (code !== 'sub_path_deriving' && code !== 'sub_path_derive_failed') return false;
  try {
    const vol = await resolveVolume(orgId, spec.volume);
    const head = vol?.headCommitId ? await commitById(vol.headCommitId) : null;
    if (!vol || !head) return false;
    const [{ measureFolder }, { subPathMaxBytes }] = await Promise.all([import('./folderUsage'), import('./limits')]);
    const cap = subPathMaxBytes(vol);
    return (await measureFolder(vol, head, spec.subdir, cap)).bytes > cap;
  } catch {
    return false; // Not known to be over: the ordinary refusal stands.
  }
}

/**
 * Every spec resolved to an image; any failure is thrown. For a caller that
 * cannot hold a mount: an optional spec's failure is thrown too.
 */
export async function prepareMounts(orgId: string, specs: MountSpec[], opts: PrepareOpts): Promise<PreparedMount[]> {
  const { prepared, held } = await prepareMountSet(orgId, specs, opts);
  if (held.length) throw held[0]!.cause;
  return prepared;
}

/** The hold for an optional spec whose prepare failed with `e`. */
export async function holdFor(orgId: string, spec: MountSpec, e: unknown, mayCreateSubdirs: boolean): Promise<HeldMount> {
  const decision = classifyMountFailure(e);
  // A failure before the volume resolved, or a volume that no longer does:
  // no row can name it (volume_mounts.volume_id), so the hold is only in
  // the response.
  const vol = decision.code === 'volume_not_found' || decision.code === 'volume_in_other_region'
    ? null : await resolveVolume(orgId, spec.volume).catch(() => null);
  if (!(e instanceof VolConflict) && !(e instanceof VolPathError) && (e as any)?.name !== 'GatewayError') {
    // Not a refusal the mount path makes: logged, so a bug is seen, and held.
    console.warn(`[vol] optional mount ${spec.mountPath} (${spec.volume}) held after an unexpected error: ${(e as Error)?.stack ?? e}`);
  }
  // What decided a deterministic failure, so the retry loop asks again only
  // when it changed (optionalMounts.ts retryHeldMounts).
  const detail = { ...decision.detail, ...(vol?.headCommitId ? { head_commit_id: vol.headCommitId } : {}) };
  return { ...decision, detail, spec, vol: vol ?? null, mayCreateSubdirs, cause: e };
}

export async function prepareOne(
  orgId: string, s: MountSpec, settleBy: number,
  opts: { subimageWaitMs: number; mayCreateSubdirs: boolean; openBehindHead?: boolean; optional?: boolean; resolved?: ResolvedVolumes }, clock: PhaseClock,
): Promise<PreparedMount> {
  const mark = (phase: string) => clock.mark(phase);
  // The create read this volume a moment ago (mountsHomeElsewhere): its row
  // starts the chain, and the departing-writer re-read below refreshes it.
  // With no such read (an attach), a head mount resolves the volume by name
  // or id in the same statement that reads its departing writers
  // (departingAndVolume): one round trip where it was two. A pinned ref reads
  // only the row, as before.
  const fused = !opts.resolved && !s.ref ? await departingAndVolume(orgId, s.volume, s.subdir ?? '') : undefined;
  let vol = fused !== undefined ? fused?.vol ?? null : await (opts.resolved?.get(s.volume) ?? resolveVolume(orgId, s.volume));
  mark('pm_resolve');
  if (!vol) {
    await throwIfElsewhere(orgId, s.volume);
    throw new VolConflict(404, 'volume_not_found', `volume ${s.volume} not found`, { volume: s.volume });
  }
  if (isSharedfs(vol)) {
    // A shared volume is mounted live: no head, no image, no derivation.
    // The subdir is the attachment's subdir on the host's client mount.
    const problem = sharedfsSpecProblem({ ...s, share: s.share ?? null });
    if (problem) throw new VolConflict(400, 'bad_request', problem, { volume: s.volume, mount_path: s.mountPath });
    mark('pm_sharedfs');
    return { vol, mountPath: s.mountPath, readOnly: s.readOnly, subPath: s.subdir, commit: SHAREDFS_NO_COMMIT, baseCommitId: '', sharedfs: true };
  }
  if (s.ref) {
    await assertMountableBeside(vol, false);
    const pinned = await preparePinned(vol, s, opts.subimageWaitMs, opts.optional === true);
    mark('pm_pinned');
    return { ...pinned, ...shareFields(s) };
  }
  // The head is read below: let a writer that is leaving land first, then
  // re-read the volume whether or not there was anything to wait for. A
  // departing writer can land between the read above and the check, which
  // then finds nothing in flight while `vol` still holds the older head.
  //
  // The check and the row are one statement (departingAndVolume): a writer
  // that landed before it is in the row's head, one that had not is waited
  // for and the row is read again after. One round trip where it was two.
  // A routing snapshot already defines when this mount opened. A writer
  // leaving after it was live at that boundary (drive sync/pull brings its
  // later commit in); a writer already leaving is waited for below, with all
  // joined facts discarded. No map/snapshot is retained across requests.
  const opening = opts.resolved && openingSnapshots.get(opts.resolved)?.get(openingKey(orgId, s));
  const seen = opening ? await opening : fused ?? await departingAndVolume(orgId, vol.id, s.subdir ?? '');
  const waited = await waitForDepartingWriters(vol, settleBy - Date.now(), s.subdir, { refuse: true, ...(seen ? { first: seen.departing } : {}) });
  vol = (!waited && seen ? seen.vol : await resolveVolume(orgId, s.volume)) ?? vol;
  mark('pm_departing');
  // A writer of a volume past half full opens on the next size class
  // (service.ts growOnDemand), after any departing writer landed and before
  // the head is read. Almost always a check of the row in hand; a grow moves
  // the head, so the snapshot read with the old one is not used.
  const grown = s.readOnly ? null : await growOnDemand(vol);
  if (grown) { vol = grown; mark('pm_grow'); }
  if (!vol.headCommitId) throw withHoldCode(new VolConflict(503, 'unavailable', `volume ${vol.name} has no head yet`), 'volume_head_missing');
  // The head is the one just read: its commit row goes out with the checks (a
  // read, judged after them). A subdir is stat-ed at that same commit
  // (ensureDir would otherwise read the volume and its head again), and the
  // head is read again only when making the folder moved it (mkdirs).
  const headAt = vol.headCommitId;
  // Only the no-wait path owns this snapshot. Once a departing writer has
  // landed, all dependent facts must be read again against the refreshed head.
  const initial = !waited && !grown && seen ? seen : null;
  const headRead = initial?.head?.id === headAt ? Promise.resolve(initial.head) : commitById(headAt);
  headRead.catch(() => {});
  // The folder's image at that head goes out with it too: in steady state it
  // is there, and the derivation below then starts from the answer instead of
  // asking again (only a hit is used; a miss is asked again as before).
  const subRead = s.subdir
    ? initial?.subimage ? Promise.resolve(initial.subimage) : subimageOf(vol.id, headAt, s.subdir)
    : null;
  subRead?.catch(() => {});
  if (initial) await assertMountableFromLive(vol, s.exclusive === true, initial.live, db, { refuseRootUse: true });
  else await assertMountableBeside(vol, s.exclusive === true, db, { refuseRootUse: true });
  mark('pm_checks');
  if (s.subdir) {
    const { ensureDir } = await import('./files');
    const at = await headRead;
    vol = await ensureDir(vol, s.subdir, { create: opts.mayCreateSubdirs, ...(at ? { head: at } : {}) });
    mark('pm_dir');
  }
  const head = vol.headCommitId === headAt ? await headRead : await commitById(vol.headCommitId!);
  if (!head) throw withHoldCode(new VolConflict(503, 'unavailable', `volume ${vol.name} head is missing`), 'volume_head_missing');
  mark('pm_head');
  let commit: CommitRef = refOf(head);
  let behind = false;
  if (s.subdir) {
    // An optional mount takes no derivation's failure twice in a minute, and
    // never waits past its short bound: it opens on what is there or is held.
    const known = head.id === headAt ? await subRead!.catch(() => null) : null;
    const sub = { ...(opts.optional ? { reuseFailureS: DERIVE_RETRY_S, noLateWait: true } : {}), ...(known ? { known } : {}) };
    const derived = opts.openBehindHead && catchesUp(vol, s)
      ? await driveSubimage(vol, head, s.subdir, opts.subimageWaitMs, sub)
      : await ensureSubimage(vol, head, s.subdir, opts.subimageWaitMs, sub);
    if (!derived) throw stillDeriving();
    commit = derived;
    behind = derived.commitId !== head.id;
    mark('pm_subimage');
  }
  return {
    // A mount opened at an earlier head's image computes its changes against
    // that commit, which is what its device holds.
    vol, mountPath: s.mountPath, readOnly: s.readOnly, subPath: s.subdir, commit, baseCommitId: behind ? commit.commitId : head.id, ...shareFields(s),
    ...(s.exclusive ? { exclusive: true } : {}), ...(s.deleteWithSandbox ? { deleteWithSandbox: true } : {}),
    ...(behind ? { behindHead: true } : {}),
  };
}

/**
 * A mount that may open behind its head, at an earlier head's sub_path image:
 * a drive volume's mount, unless it is the volume's one writer (an exclusive
 * mount opens at head and is never synced into).
 *
 * A share "node" request was left out until 2026-11-01, because a node
 * attachment shows its replica, not a device, and volume.sync does not sync
 * it. That made it the one drive mount a failed derivation still failed:
 * prod 2026-11-01, every create of one project with a node mount of one
 * folder answered 503. It is safe to include. The image only matters if the
 * request runs private (a fallback decided in insertMountRows or at a later
 * boot); then the row is a private drive mount, and volume.sync selects
 * mounts by share_effective, not share_requested (driveSync.ts enqueueStale),
 * so it is caught up like any other. Served from its replica, the row's
 * older base only keeps that commit retained a little longer (gc.ts pins).
 */
function catchesUp(vol: VolumeRecord, s: MountSpec): boolean {
  return vol.syncMode === 'drive' && s.exclusive !== true;
}

/**
 * Drive mounts that opened at an earlier head's sub_path image because the
 * head's own was still being derived, those that waited for it because no
 * earlier image was there, and those that waited in vain and opened on an
 * earlier image of any age (the /metrics scrape).
 */
export const driveSubimageFallbacks = { behind: 0, waited: 0, stale: 0 };

/**
 * The sub_path image a drive mount opens on. The head's, when it is there or
 * is derived within SUBIMAGE_SETTLE_MS. Otherwise the newest image of the
 * folder already derived at an earlier head, no older than
 * SUBIMAGE_FALLBACK_MAX_AGE_S: the sandbox boots on it, and once it runs
 * volume.sync writes the head's changes into the mount file by file
 * (onSandboxState -> scheduleSandboxSync), as for a box resumed on the version
 * it stopped at. The head's derivation keeps running for that sync.
 *
 * Derivation rebuilds the whole subtree, so on a big shared drive whose head
 * moves every minute or two it took 35-55 s (prod 2026-10-29: 633 of 1,118 on
 * one volume). The create waited for it up to subimageWaitMs (20 s) per mount,
 * one mount after another, and past that failed with "still being derived".
 * Only when no earlier image exists does the mount wait as before.
 *
 * And when that wait ends without the head's image, because its derivation
 * failed or outlasted it, the mount opens on the newest retained image of the
 * folder from any earlier head (SUBIMAGE_FAILED_FALLBACK), however old:
 * a box that boots behind and is caught up beats a create that answers 503.
 * Prod 2026-10-31: one S3 block stalled every derivation of one folder for
 * 37 minutes, and 75 creates answered 503 after their 20 s wait, while the
 * folder's images from earlier heads sat unused because they were over an hour
 * old.
 */
async function driveSubimage(
  vol: VolumeRecord, head: CommitRecord, subPath: string, waitMs: number,
  /**
   * `noLateWait` (an optional mount): no second wait for the head's image.
   * After the settle wait it opens on an earlier image, of any age when
   * SUBIMAGE_FAILED_FALLBACK allows, or the caller holds it.
   */
  opts: { reuseFailureS?: number; noLateWait?: boolean; known?: CommitRef | null } = {},
): Promise<CommitRef | null> {
  // A derivation that FAILED answers 503 from inside the wait. It is handled
  // like one that did not finish in time; the 503 surfaces only when there is
  // nothing earlier to open on.
  let failed: unknown = null;
  const attempt = async (ms: number): Promise<CommitRef | null> => {
    try {
      return await ensureSubimage(vol, head, subPath, ms, { reuseFailureS: opts.reuseFailureS, known: opts.known });
    } catch (e) {
      if (!(e instanceof VolConflict && e.status === 503)) throw e;
      failed = e;
      return null;
    }
  };
  const settleMs = Math.min(waitMs, subimageSettleMs());
  const quick = await attempt(settleMs);
  if (quick) return quick;
  if (waitMs <= settleMs && !opts.noLateWait) {
    if (failed) throw failed;
    return null;
  }
  const older = await newestEarlierSubimage(vol.id, subPath, head.seq, retiredNumber(K.VOL_SUBIMAGE_FALLBACK_MAX_AGE_S, SUBIMAGE_FALLBACK_MAX_AGE_S));
  if (older) {
    driveSubimageFallbacks.behind++;
    return older;
  }
  if (!opts.noLateWait) {
    driveSubimageFallbacks.waited++;
    // Enqueued by the first call (or enqueued again, if that one failed): this
    // one waits for it.
    failed = null;
    const late = await attempt(waitMs - settleMs);
    if (late) return late;
  }
  if (retiredBool(K.VOL_SUBIMAGE_FAILED_FALLBACK, SUBIMAGE_FAILED_FALLBACK)) {
    const stale = await newestEarlierSubimage(vol.id, subPath, head.seq, Number.POSITIVE_INFINITY);
    if (stale) {
      driveSubimageFallbacks.stale++;
      console.warn(`[vol] ${vol.id} ${subPath}: the head's sub_path image ${failed ? 'failed to derive' : `was not derived in ${waitMs} ms`}; `
        + `the mount opens on commit ${stale.commitId}'s and volume.sync catches it up`);
      return stale;
    }
  }
  if (failed) throw failed;
  return null;
}

/**
 * The newest derived image of `subPath` at a head commit before `beforeSeq`
 * that is still retained and at most `maxAgeS` old, or null. 0 = none,
 * Infinity = any age.
 */
export async function newestEarlierSubimage(volumeId: string, subPath: string, beforeSeq: number | null, maxAgeS: number): Promise<CommitRef | null> {
  if (!(maxAgeS > 0) || beforeSeq == null) return null;
  const young = Number.isFinite(maxAgeS) ? sql`AND c.created_at > now() - make_interval(secs => ${maxAgeS})` : sql.empty();
  const [row] = await db.execute(sql`
    SELECT si.commit_id, si.image_sha, si.index_sha, si.size_bytes
      FROM volume_subimages si JOIN volume_commits c ON c.id = si.commit_id
     WHERE si.volume_id = ${volumeId} AND si.sub_path = ${subPath}
       AND c.volume_id = ${volumeId} AND c.on_head AND c.seq < ${beforeSeq}
       AND c.expired_at IS NULL AND c.purged_at IS NULL
       ${young}
     ORDER BY c.seq DESC LIMIT 1
  `) as Array<{ commit_id: string; image_sha: string; index_sha: string; size_bytes: number | string }>;
  if (!row) return null;
  // In use again: retention keeps it, and the commit it derives from, while
  // it is (vol/gc.ts dropIdleSubimages), as for the head's own image.
  void db.update(volumeSubimages).set({ lastUsedAt: new Date() }).where(and(
    eq(volumeSubimages.volumeId, volumeId), eq(volumeSubimages.commitId, row.commit_id), eq(volumeSubimages.subPath, subPath),
  )).catch(() => {});
  return { commitId: row.commit_id, imageSha: row.image_sha, indexSha: row.index_sha, sizeBytes: Number(row.size_bytes), subPath };
}

/**
 * The sub_path image a drive sync applies to a mount that shows `from` (the
 * commit its last image is: its own side commit, or the head it last caught
 * up to). Never a wait on a derivation past a few seconds:
 *
 *  - the head's image, or a later head's, when it is there (or lands within
 *    SUBIMAGE_SETTLE_MS);
 *  - else the newest image of the folder already derived at an earlier head
 *    that contains `from` (at or after the head that took the mount's
 *    commit). The mount catches up to it, every file whole from that one
 *    head, and the head's own image is a later sync: its derivation landing
 *    sends one (hostApi.ts, scheduleFolderSync);
 *  - else, with no such image yet, the first one that lands within
 *    SYNC_SUBIMAGE_WAIT_MS;
 *  - else null: nothing newer than the mount to apply yet. The derivation
 *    landing sends the sync, so the host does not retry on its own.
 *
 * An image before `from` is never served: diffed against the mount's own
 * newer files it would read as removing them.
 *
 * It replaces a 503 "still being derived" the host retried for 15 s and
 * then deferred, sync after sync, while every head move started another
 * full derivation: prod 2026-11-03, sub_path mounts behind for 8-83 minutes.
 */
export async function syncSubimage(vol: VolumeRecord, head: CommitRecord, subPath: string, from: string, waitMs: number):
  Promise<{ ref: CommitRef; seq: number | null; behind: boolean } | null> {
  if (head.seq == null) return null;
  const [f] = await db.execute(sql`
    SELECT c.seq, c.on_head,
           (SELECT r.seq FROM volume_merge_jobs j JOIN volume_commits r ON r.id = j.result_commit_id
             WHERE j.side_commit_id = c.id AND j.state = 'done' AND r.on_head) AS merged_seq
      FROM volume_commits c WHERE c.id = ${from} AND c.volume_id = ${vol.id}
  `) as Array<{ seq: number | string | null; on_head: boolean; merged_seq: number | string | null }>;
  const floorRaw = f ? (f.on_head && f.seq != null ? f.seq : f.merged_seq) : null;
  // The first head whose image the mount may take: the one that took its
  // commit, or the one after the head it shows.
  const floor = floorRaw == null ? null : Number(floorRaw) + (f!.on_head && f!.seq != null ? 1 : 0);
  // An image the mount could take now: at or after the floor, and not what
  // it already shows.
  const usable = async () => {
    if (floor == null) return null;
    const x = await subimageInRange(vol.id, subPath, floor, null);
    return x && x.ref.commitId !== from ? x : null;
  };
  const now = await usable();
  // With one, the head's own image gets a short settle and the earlier one
  // serves meanwhile. Without one (the usual case for a mount that writes:
  // its sync commits first, and the head that took that commit is the only
  // one it may take), the derivation of the folder in flight is waited for,
  // a few seconds at most: a delta lands well within it. Answered "deriving"
  // at once, a writer never took another writer's changes: each sync
  // committed again, moved head again, and the next derivation was for a
  // head the sync after it had already passed.
  const wait = now || floor == null ? Math.max(0, Math.min(waitMs, subimageSettleMs())) : SYNC_SUBIMAGE_WAIT_MS;
  let got: CommitRef | null = null;
  try {
    got = await ensureSubimage(vol, head, subPath, wait, { follow: true, ...(floor != null && !now ? { atLeastSeq: floor } : {}) });
  } catch (e) {
    // A failed derivation, or no gateway to run one, is one that did not
    // finish: the earlier image serves meanwhile, and the next read asks again.
    if ((e as { status?: number })?.status !== 503) throw e;
  }
  if (got && got.commitId !== from) {
    const seq = got.commitId === head.id ? Number(head.seq) : Number((await commitById(got.commitId))?.seq ?? NaN);
    // A later image than the floor allows is every bit as good; an earlier one never serves.
    if (got.commitId === head.id || seq >= (floor ?? Number(head.seq))) {
      const behind = Number.isFinite(seq) && seq < Number(head.seq);
      if (behind) syncSubimageServed.behind++;
      return { ref: got, seq: Number.isFinite(seq) ? seq : null, behind };
    }
  }
  const older = now ?? await usable();
  if (!older) return null;
  const behind = older.seq < Number(head.seq);
  if (behind) syncSubimageServed.behind++;
  return { ...older, behind };
}

/**
 * A derivation of a drive folder failed: the head's is asked for again at
 * once, the first time in a minute, and its landing sends the folder's syncs
 * (hostApi.ts). Past that, a sync's head read (the next head move, or the
 * minute reconcile) asks again, so a failure that repeats is retried at the
 * pace syncs come, never in a loop of its own. Never throws.
 */
export async function retryFolderDerivation(volumeId: string, subPath: string): Promise<void> {
  try {
    const [n] = await db.execute(sql`
      SELECT count(*)::int AS n FROM host_commands
       WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volumeId} AND payload->>'subPath' = ${subPath}
         AND status = 'failed' AND created_at > now() - interval '1 minute'
    `) as Array<{ n: number }>;
    if ((n?.n ?? 0) > 1) return;
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
    if (!vol?.headCommitId || vol.syncMode !== 'drive' || vol.deletedAt) return;
    const live = await db.execute(sql`SELECT 1 FROM volume_mounts WHERE volume_id = ${volumeId} AND sub_path = ${subPath} AND unmounted_at IS NULL LIMIT 1`) as any[];
    if (!live.length) return;
    const head = await commitById(vol.headCommitId);
    if (head) await ensureSubimage(vol as VolumeRecord, head, subPath, 0, { follow: true });
  } catch (e: any) {
    console.warn(`[vol] derive ${volumeId} /${subPath} again: ${e?.message ?? e}`);
  }
}

/**
 * How long a sync's head read waits for the folder's derivation when the
 * mount has nothing earlier to take. The mount's commits are held meanwhile
 * (vol_sync.go), so it stays short; a delta derivation takes well under a
 * second, a host's poll another second or two.
 */
const SYNC_SUBIMAGE_WAIT_MS = 3_000;

/** Syncs that caught a mount up to an earlier head's image while the head's was derived (the /metrics scrape). */
export const syncSubimageServed = { behind: 0 };

/**
 * A read-only mount at a tag or commit. Nothing writes through it, so there is
 * no departing writer to wait for. It shows its commit and nothing else: it
 * is never a view (volMountPayload), and volume.sync and the drive log pass
 * it over (driveSync.ts enqueueStale, driveLog.ts). A drive volume takes one
 * like any other: every new volume is drive, and refusing would take
 * mounting history away. A restart re-reads its row (pinnedRefFor), not this.
 */
async function preparePinned(vol: VolumeRecord, s: MountSpec, subimageWaitMs: number, optional = false): Promise<PreparedMount> {
  const c = await resolveRef(vol, s.ref);
  if (!c) throw new VolConflict(404, 'ref_not_found', `${s.ref} is not a tag or commit of volume ${vol.name}`, { volume: vol.name, ref: s.ref });
  if (c.subPath) throw new VolConflict(409, 'conflict', `commit ${c.id} holds only a sub_path mount's subdirectory; mount a tag or a commit of the whole volume`);
  // A commit retention let go is refused, not revived: mounting it would take
  // it back out of retention (and storage billing) before any mount exists,
  // and the sweep may already have reclaimed its blocks. A tag or a restore
  // claims its data back first and keeps it on purpose.
  if (c.expiredAt) {
    throw new VolConflict(409, 'ref_expired', `commit ${c.id} has expired under volume ${vol.name}'s retention; tag or restore it to mount it again`, { volume: vol.name, ref: s.ref });
  }
  let commit: CommitRef = refOf(c);
  if (s.subdir) {
    const derived = await ensureSubimage(vol, c, s.subdir, subimageWaitMs, optional ? { reuseFailureS: DERIVE_RETRY_S } : {});
    if (!derived) throw stillDeriving();
    commit = derived;
  }
  return { vol, mountPath: s.mountPath, readOnly: true, subPath: s.subdir, commit, baseCommitId: c.id, pinnedCommitId: c.id };
}

/** How long a new mount waits for a departing writer's last commit to reach the head. */
export const DEPARTING_WAIT_MS = 15_000;
/** A closing replica older than this is stuck, not in flight: waiting on it would only slow every mount. */
const DEPARTING_MAX_AGE_S = 120;
/**
 * A host silent this long is no longer saving anything: the reconciler marks
 * it lost at the same line (reconciler.ts SILENT_HOST), and its mounts are
 * then settled by markHostMountsLost and the vol_unflushed page, not by a
 * mount waiting on them.
 */
const SAVING_HOST_SILENT_S = 300;
/**
 * Mounts that waited for a departing writer, those that went ahead at the
 * bound with one still outstanding, those refused because the writer's last
 * data was still being saved, and those that went ahead past a writer whose
 * save failed for good (the /metrics scrape).
 */
export const departingWaits = { waited: 0, timedOut: 0, refused: 0, stuck: 0 };

/**
 * Read/write writers leaving this volume whose last data is not on the head
 * yet: a mount of a sandbox that was deleted or is stopping, a mount being
 * detached or retrying a failed final commit, and a queued merge of a side
 * commit whose mount is no longer live. A DELETE returns before its final
 * commit lands, so a mount opened in that window would start at the head from
 * before it and never see those writes. A merge from a live mount is not
 * departing: a busy shared volume must never hold a mount up.
 */
export async function departingWriters(volumeId: string): Promise<{ mounts: number; merges: number }> {
  const d = await departingWriterIds(volumeId);
  return { mounts: d.mounts.length, merges: d.merges.length };
}

/**
 * The departing mounts and merge jobs of
 * departingWriters, by id, and apart from them the departing mounts whose
 * save failed for good (SAVE_STUCK), which no wait lands.
 */
type Departing = { mounts: string[]; merges: string[]; stuck?: string[] };

/**
 * Mount errors no retry fixes on its own (vold noteFailure): a tree too large
 * to index (the error's leading token, commit.go treeTooLargeMsg) and a single
 * mutation larger than the scratch image (volimg.ErrScratchFull). A head mount
 * goes ahead past such a writer, logged and counted: refused, it would wait
 * until an operator fenced the writer's whole host.
 */
const SAVE_STUCK = ['tree_too_large', 'scratch image over budget'] as const;

/**
 * departingWriters by id, narrowed for one new mount:
 * - `subdir`: only writers whose data can land in that folder: whole-volume
 *   writers, and subdir writers at, above or below it. A child leaving
 *   children/a/ changes nothing a mount of children/b/ will ever read.
 * - `among`: only these, so a wait follows the departures it started with.
 */
export async function departingWriterIds(volumeId: string, opts: { subdir?: string; among?: Departing } = {}): Promise<Departing> {
  const c = departingColumns(volumeId, opts);
  const [r] = await db.execute(sql`SELECT ${c.mounts} AS mounts, ${c.stuck} AS stuck, ${c.merges} AS merges`) as any[];
  return departingOf(r);
}

/** departingWriterIds' three answers from one row (its own read, or departingAndVolume's). */
function departingOf(r: any): Departing {
  return {
    mounts: (r?.mounts ?? []) as string[],
    merges: (r?.merges ?? []) as string[], stuck: (r?.stuck ?? []) as string[],
  };
}

/** departingWriterIds' three scalar subqueries, each an id array. */
function departingColumns(volumeId: string | SQL, opts: { subdir?: string; among?: Departing } = {}): { mounts: SQL; stuck: SQL; merges: SQL } {
  const sub = opts.subdir ?? '';
  const overlaps = (col: ReturnType<typeof sql.raw>) => sql`(${sub}::text = '' OR ${col} = '' OR ${col} = ${sub}::text
    OR starts_with(${col}, ${sub}::text || '/') OR starts_with(${sub}::text, ${col} || '/'))`;
  // One text parameter: drizzle spreads a JS array into a row constructor,
  // which ANY() cannot take and an empty list turns into a syntax error.
  const ids = (xs: string[]) => sql`string_to_array(${xs.join(',')}::text, ',')`;
  const amongMounts = opts.among ? sql`AND m.id = ANY(${ids(opts.among.mounts)})` : sql``;
  // A departing mount whose final commit lands off the head turns into a
  // merge job of its side commit while the wait runs: the same departure.
  const amongMerges = opts.among
    ? sql`AND (j.id = ANY(${ids(opts.among.merges)}) OR c.mount_id = ANY(${ids(opts.among.mounts)}))` : sql``;
  // A departing mount and a departed writer's merge are waited on for as long
  // as they take: a final commit of millions of files runs for minutes, and a
  // mount that stopped waiting at a fixed age opened at the head from before
  // it (rig 2026-10-28: 418,935 of 3.2M files). What ends the wait is the
  // writer landing, or its host going silent (SAVING_HOST_SILENT_S), never
  // the clock alone. A merge job's own retries are bounded: it lands or parks.
  //
  // A mount still open on a deleted, stopping or archiving sandbox is saving
  // only while that teardown's host command is live (the visibility window
  // the reaper uses); past it, a wedged stop holds nothing up, and a deleted
  // sandbox's mount counts for DEPARTING_MAX_AGE_S as before. A mount whose
  // save failed for good (SAVE_STUCK) is listed apart: waiting cannot land it.
  // A held optional mount (retry_at set) has no device: it writes nothing.
  const departing = sql`m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND m.read_only = false
          AND m.share_effective IS DISTINCT FROM 'node' AND m.retry_at IS NULL
          AND ${overlaps(sql.raw('m.sub_path'))} ${amongMounts}
          AND h.state NOT IN ('lost', 'gone')
          AND h.last_heartbeat > now() - make_interval(secs => ${SAVING_HOST_SILENT_S})
          AND (m.state IN ('unmounting', 'unflushed')
            OR (m.state IN ('pending', 'mounted', 'pulling')
              AND (s.deleted_at IS NOT NULL OR s.state IN ('stopping', 'archiving'))
              AND (s.deleted_at > now() - make_interval(secs => ${DEPARTING_MAX_AGE_S})
                OR EXISTS (SELECT 1 FROM host_commands hc
                  WHERE hc.sandbox_id = m.sandbox_id AND hc.host_id = m.host_id
                    AND hc.op IN ('sandbox.delete', 'sandbox.stop', 'sandbox.archive')
                    AND hc.status IN ('pending', 'in_progress')
                    AND COALESCE(hc.picked_at, hc.created_at) > now() - make_interval(secs => hc.visibility_timeout_s)))))`;
  const stuck = sql`(m.error LIKE ${SAVE_STUCK[0] + '%'} OR m.error LIKE ${'%' + SAVE_STUCK[1] + '%'})`;
  // Only the volume's live writers can be departing ones: the mount-only
  // half of `departing`, read first and once (MATERIALIZED), from
  // volume_mounts_live_writer_idx (migrations/2026-11-13-volume-mounts-live-writer-index.sql),
  // then joined to their sandboxes and hosts. In one plan with those joins
  // the planner walked every host's live mounts, or every live mount of the
  // volume: its readers too, 20,000 rows for a volume 10,000 sandboxes read.
  // `departing` still applies in full to what it reads.
  const fromWriters = (keep: SQL) => sql`(WITH m AS MATERIALIZED (
        SELECT m.id, m.volume_id, m.sandbox_id, m.host_id, m.state, m.sub_path, m.error, m.unmounted_at, m.read_only,
               m.share_effective, m.retry_at
          FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL
           AND m.read_only = false AND m.share_effective IS DISTINCT FROM 'node' AND m.retry_at IS NULL)
      SELECT COALESCE(array_agg(m.id), '{}') FROM m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
         JOIN hosts h ON h.id = m.host_id
        WHERE ${departing} AND ${keep})`;
  return {
    mounts: fromWriters(sql`NOT COALESCE(${stuck}, false)`),
    stuck: fromWriters(sql`COALESCE(${stuck}, false)`),
    merges: sql`(SELECT COALESCE(array_agg(j.id), '{}') FROM volume_merge_jobs j
         JOIN volume_commits c ON c.id = j.side_commit_id
         LEFT JOIN volume_mounts m ON m.id = c.mount_id
         LEFT JOIN sandboxes s ON s.id = m.sandbox_id
        WHERE j.volume_id = ${volumeId} AND j.state IN ('pending', 'running') AND c.mount_id IS NOT NULL
          AND ${overlaps(sql.raw('j.sub_path'))} ${amongMerges}
          AND NOT COALESCE(m.unmounted_at IS NULL AND m.state IN ('pending', 'mounted', 'pulling')
            AND s.deleted_at IS NULL AND s.state NOT IN ('stopping', 'archiving'), false))`,
  };
}

/**
 * The writers leaving a volume and the volume's row, in ONE statement: one
 * snapshot. A writer that landed before it shows in the row's head; one that
 * had not is listed as departing, and the caller waits and reads the row
 * again. prepareOne read the two one after the other, the row only so that it
 * came after the check: two round trips in every create with a mount (prod
 * 2026-11-03, pm_departing p50 51 ms on the CI runners', 53 ms on Kortix's).
 * The row is the live one of this org with this id or name (resolveVolume's
 * filter, liveVolumeWhere); null when there is none.
 */
async function departingAndVolume(orgId: string, volume: string, subdir: string, affinityIds?: string[]): Promise<{
  departing: Departing; vol: VolumeRecord; head: CommitRecord | null; subimage: CommitRef | null; live: LiveHolder[]; affinity: VolumeAffinity | null;
} | null> {
  // `volume` is an id or a name (resolveVolume's rule): the subqueries name
  // the row this statement found, not a parameter, so a name resolves in the
  // same round trip.
  const volumeId = sql`${volumes.id}`;
  const c = departingColumns(volumeId, { subdir });
  const [r] = await db.select({
    ...getTableColumns(volumes),
    departingMounts$: sql<string[]>`${c.mounts}`, departingStuck$: sql<string[]>`${c.stuck}`,
    departingMerges$: sql<string[]>`${c.merges}`,
    // PK joins only: no scan through a volume's historical commits or images.
    // Nested table selections retain Drizzle's timestamp/bigint decoders.
    affinity$: affinityIds ? affinitySnapshot(orgId, affinityIds) : sql<VolumeAffinity | null>`NULL::jsonb`,
    head$: getTableColumns(volumeCommits),
    subimage$: getTableColumns(volumeSubimages),
    live$: liveHoldersSql(volumeId),
  }).from(volumes)
    .leftJoin(volumeCommits, eq(volumeCommits.id, volumes.headCommitId))
    .leftJoin(volumeSubimages, and(
      eq(volumeSubimages.volumeId, volumes.id), eq(volumeSubimages.commitId, volumes.headCommitId),
      eq(volumeSubimages.subPath, subdir), sql`${subdir} <> ''`,
    )).where(liveVolumeWhere(orgId, volume)).limit(1);
  if (!r) return null;
  const { departingMounts$, departingStuck$, departingMerges$, head$, subimage$, live$, affinity$, ...vol } = r;
  return {
    departing: departingOf({ mounts: departingMounts$, stuck: departingStuck$, merges: departingMerges$ }),
    vol: vol as VolumeRecord,
    head: head$,
    subimage: subimage$ ? { commitId: subimage$.commitId, imageSha: subimage$.imageSha,
      indexSha: subimage$.indexSha, sizeBytes: Number(subimage$.sizeBytes), subPath: subdir } : null,
    live: live$, affinity: affinity$,
  };
}

/**
 * Wait, at most `timeoutMs`, until the writers that were leaving `vol` when
 * this mount asked have landed (departingWriters). True when it waited at
 * all, so the caller re-reads the head.
 *
 * At the bound, `refuse` (a head mount a client asked for, prepareMounts)
 * throws volumeFlushing while a departing mount or a departed writer's merge
 * is still outstanding: opened now, the mount would start at the head from
 * before those writes, and its own commits would move the head past them so
 * they land only as an orphan for a merge to apply. The client retries. A
 * closing replica, and every departure for a caller without `refuse` (a
 * replica conversion no client is waiting on), goes ahead at the head as it
 * stands, logged and counted.
 *
 * Only the departures in flight at the start are waited on. One that begins
 * later belongs to a writer that was live while this mount opened, which
 * drive sync or a pull brings in like any other writer's commit. Waiting for
 * the set to be empty instead never ended on a volume whose children come and
 * go: prod E2E 2026-10-17, 40 children on one volume, attaches rode the 15 s
 * bound (p90 11 s, max 17 s). `subdir` narrows the set to writers that can
 * change that folder.
 */
export async function waitForDepartingWriters(vol: { id: string; name: string }, timeoutMs: number, subdir = '', opts: { refuse?: boolean; first?: Departing } = {}): Promise<boolean> {
  const first = opts.first ?? await departingWriterIds(vol.id, { subdir });
  if (first.stuck?.length) {
    departingWaits.stuck++;
    console.warn(`[vol] mount of ${vol.name} (${vol.id}) goes ahead past ${first.stuck.length} departing mount(s) whose save failed for good: ${first.stuck.join(',')}`);
  }
  if (!first.mounts.length && !first.merges.length) return false;
  departingWaits.waited++;
  const started = Date.now();
  let last = first;
  const done = await waitUntil(headKey(vol.id), Math.max(0, timeoutMs), async () => {
    last = await departingWriterIds(vol.id, { subdir, among: last });
    return !last.mounts.length && !last.merges.length ? true : null;
  }, 250);
  if (!done) {
    if (opts.refuse) {
      const refusal = await volumeFlushing(vol, last);
      if (refusal) {
        departingWaits.refused++;
        throw refusal;
      }
    }
    departingWaits.timedOut++;
    console.warn(`[vol] mount of ${vol.name} (${vol.id}) goes ahead after ${Date.now() - started} ms with ${last.mounts.length} departing mount(s) and ${last.merges.length} merge(s) still outstanding`);
  }
  return true;
}

/**
 * The refusal of a head mount while another sandbox's last writes to the
 * volume are still being saved: departing mounts (not closing replicas) and
 * departed writers' merges among `left`. Null when only replicas are left.
 */
async function volumeFlushing(vol: { id: string; name: string }, left: Departing): Promise<VolConflict | null> {
  const ids = (xs: string[]) => sql`string_to_array(${xs.join(',')}::text, ',')`;
  const mounts = left.mounts.length ? await db.execute(sql`
    SELECT id, sandbox_id, host_id, COALESCE(dirty_bytes, 0)::bigint AS dirty_bytes FROM volume_mounts
     WHERE id = ANY(${ids(left.mounts)}) ORDER BY id
  `) as Array<{ id: string; sandbox_id: string; host_id: string | null; dirty_bytes: string | number }> : [];
  if (!mounts.length && !left.merges.length) return null;
  const dirty = mounts.reduce((n, m) => n + Number(m.dirty_bytes ?? 0), 0);
  const first = mounts[0];
  const what = first
    ? `the last writes of sandbox ${first.sandbox_id} (mount ${first.id}${dirty ? `, ${dirty} bytes` : ''}) are still being saved on host ${first.host_id ?? 'unknown'}`
      + (mounts.length > 1 ? ` along with ${mounts.length - 1} other departing mount(s)` : '')
    : `the last writes of a departed sandbox are still merging into its head (${left.merges.length} merge job(s))`;
  return new VolConflict(409, 'volume_flushing', `volume ${vol.name}: ${what}; retry shortly`, {
    retry_after: 5, volume: vol.name, mount_ids: mounts.map((m) => m.id), host_ids: [...new Set(mounts.map((m) => m.host_id).filter(Boolean))],
    dirty_bytes: dirty, merge_job_ids: left.merges,
  });
}

/**
 * What a host needs to mount a set of volumes (scheduler.ts volGate).
 * minSharedfsV: a required mount of a shared volume needs a host whose
 * heartbeat sharedfsV is at least this (vol/sharedfs.ts hostSharedfsV).
 */
type VolNeeds = { minVolV: number; volFingerprint: string | null; minVolChunkV?: number; minSharedfsV?: number };

/** The sharedfsV a host needs to serve a required shared-volume mount. */
export const SHAREDFS_HOST_V = 1;

/** A host that reads format 2 (chunked) blocks advertises volChunkV >= this. */
export const VOL_CHUNK_READ_V = 1;

/** The volChunkV a host needs to mount volumes of these formats; 0 for none. */
function minChunkVFor(formats: number[]): number {
  return formats.some((f) => f >= VOL_FORMAT_CHUNKED) ? VOL_CHUNK_READ_V : 0;
}

/** The heartbeat's volChunkV of a host row (hosts.metadata), 0 when absent. */
export function hostChunkV(host: { metadata?: unknown } | null | undefined): number {
  const v = Number((host?.metadata as Record<string, unknown> | null | undefined)?.volChunkV ?? 0);
  return Number.isFinite(v) ? v : 0;
}

/**
 * Hosts a sandbox with these mounts may land on: vol_v >= 1 and the volumes'
 * object store, and one that reads chunked blocks when any is format 2.
 */
export function mountPlacement(prepared: Array<{ vol: VolumeRecord; behindHead?: boolean; sharedfs?: true; optional?: boolean }>): VolNeeds {
  if (!prepared.length) return { minVolV: 0, volFingerprint: null };
  // A required shared-volume mount boots only on a host running the client
  // (sharedfsBootEntry); an optional one is skipped elsewhere, never refused.
  const sfs = prepared.some((p) => (p.sharedfs || isSharedfs(p.vol)) && !p.optional);
  // A shared volume keeps its bytes in metad's store, not a host's object
  // store: it has no fingerprint and mounts beside a block volume of any.
  const fps = new Set(prepared.filter((p) => !(p.sharedfs || isSharedfs(p.vol))).map((p) => p.vol.storageConfigFingerprint ?? ''));
  if (fps.size > 1) throw new VolConflict(409, 'conflict', 'the requested volumes live on different object stores and cannot be mounted together');
  const fp = [...fps][0] || null;
  const minChunkV = minChunkVFor(prepared.map((p) => volumeFormat(p.vol)));
  // A mount that opens behind its head needs a host that runs volume.sync,
  // or it would stay behind.
  const minVolV = prepared.some((p) => p.behindHead) ? DRIVE_SYNC_MIN_VOL_V : 1;
  return { minVolV, volFingerprint: fp, ...(minChunkV ? { minVolChunkV: minChunkV } : {}), ...(sfs ? { minSharedfsV: SHAREDFS_HOST_V } : {}) };
}

/**
 * Where a sandbox with these mounts should land: the host that most recently
 * mounted any of the volumes (its block cache likely still holds them). The
 * scheduler ranks it first among the hosts that pass every hard constraint;
 * one that is full, cordoned or elsewhere just loses the preference.
 */
type VolumeAffinity = { preferHostIds: string[] };

// volumeAffinityHosts in the opening statement's snapshot. Filter the
// requested IDs by tenant/live driver before any placement facts are read.
function affinitySnapshot(orgId: string, ids: string[]): SQL<VolumeAffinity> {
  return sql<VolumeAffinity>`(WITH eligible AS (
    SELECT id FROM volumes WHERE org_id = ${orgId} AND driver = 'vold' AND deleted_at IS NULL
      AND fs_type <> 'sharedfs' -- served from any host: no locality (volumeAffinityHosts)
      AND id = ANY(string_to_array(${ids.join(',')}::text, ','))
  ) SELECT jsonb_build_object(
    'preferHostIds', COALESCE((SELECT jsonb_build_array(m.host_id) FROM volume_mounts m
        WHERE m.volume_id IN (SELECT id FROM eligible) AND m.host_id IS NOT NULL
        ORDER BY m.updated_at DESC LIMIT 1), '[]'::jsonb)))`;
}

export async function volumeAffinityHosts(prepared: Array<{ vol: { id: string; fsType?: string | null }; sharedfs?: true }>, ex: Tx = db): Promise<VolumeAffinity> {
  // A shared volume is served from any host that runs the client: it has no
  // home and no warm blocks, so it adds no preference. Known shared ones are
  // dropped here; ids passed bare are dropped by the read below (blockIds),
  // which only ever sees block volumes.
  const known = prepared.filter((p) => !p.sharedfs && !isSharedfs(p.vol));
  if (!known.length) return { preferHostIds: [] };
  const ids = [...new Set(known.map((p) => p.vol.id))];
  const blockIds = ex.select({ id: volumes.id }).from(volumes).where(and(inArray(volumes.id, ids), ne(volumes.fsType, 'sharedfs')));
  const [row] = await ex.select({ hostId: volumeMounts.hostId }).from(volumeMounts)
    .where(and(inArray(volumeMounts.volumeId, blockIds), isNotNull(volumeMounts.hostId)))
    .orderBy(desc(volumeMounts.updatedAt)).limit(1);
  return { preferHostIds: row?.hostId ? [row.hostId] : [] };
}

/** The first preferred host of volumeAffinityHosts, or null. */
export async function volumeAffinityHost(prepared: Array<{ vol: { id: string } }>): Promise<string | null> {
  return (await volumeAffinityHosts(prepared)).preferHostIds[0] ?? null;
}

/** The same requirement for an existing sandbox, from its live mount rows. */
export async function sandboxMountPlacement(sandboxId: string, ex: Tx = db): Promise<VolNeeds> {
  const rows = await ex.select({ fp: volumes.storageConfigFingerprint, format: volumes.volFormat,
    sfs: sql<boolean>`(${volumes.fsType} = 'sharedfs' AND ${volumeMounts.required})` }).from(volumeMounts)
    .innerJoin(volumes, eq(volumes.id, volumeMounts.volumeId))
    .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt))).limit(MAX_MOUNTS_PER_SANDBOX);
  return mountPlacementForRows(rows);
}

/** Shared by the ordinary read and the ordered resident START batch. */
/** `sfs`: a required mount of a shared volume among the volume's rows. */
export function mountPlacementForRows(rows: Array<{ fp: string | null; format: number | null; sfs?: boolean | null }>): VolNeeds {
  if (!rows.length) return { minVolV: 0, volFingerprint: null };
  const minChunkV = minChunkVFor(rows.map((r: { format: number | null }) => volumeFormat({ volFormat: r.format })));
  const sfs = rows.some((r) => r.sfs === true);
  return { minVolV: 1, volFingerprint: rows[0]!.fp ?? null, ...(minChunkV ? { minVolChunkV: minChunkV } : {}), ...(sfs ? { minSharedfsV: SHAREDFS_HOST_V } : {}) };
}

/** Does an already-chosen host satisfy a sandbox's mount requirement? */
export function hostMeetsVol(host: { volV?: number | null; volConfigFingerprint?: string | null; metadata?: unknown } | null | undefined, needs: VolNeeds): boolean {
  if ((needs.minSharedfsV ?? 0) > 0 && hostSharedfsV(host) < needs.minSharedfsV!) return false;
  if (needs.minVolV <= 0) return true;
  if ((needs.minVolChunkV ?? 0) > 0 && hostChunkV(host) < needs.minVolChunkV!) return false;
  return !!host && Number(host.volV ?? 0) >= needs.minVolV && (!needs.volFingerprint || host.volConfigFingerprint === needs.volFingerprint);
}

/**
 * Insert the rows for a create; the sandbox.create enqueue that follows reads
 * them back. `held` are the optional mounts prepareMountSet could not
 * prepare: each gets a held row (no device, the retry loop attaches it), and
 * so does an optional mount whose share request refuses here. A hold whose
 * volume did not resolve gets no row (volume_mounts.volume_id): the caller
 * answers it from the hold itself (serializeUnresolvedHold).
 */
/**
 * When a mount's row is written, not when its transaction began: that one may
 * have hung while another sandbox had the volume to itself and was lost, and
 * that one's last save must see this mount (commits.ts keptLateSave). One time
 * for all rows of a statement, so the path still orders a create's mounts.
 */
export const WRITTEN_AT = sql`statement_timestamp()`;

/** The fresh row shape, shared by ordinary insertion and terminal plan validation. */
export function freshMountRow(p: PreparedMount, sandboxId: string, orgId: string, hostId: string, share: Partial<ShareColumns> = {}) {
  return {
    id: newMountId(), volumeId: p.vol.id, orgId, sandboxId, hostId, mountPath: p.mountPath, subPath: p.subPath,
    readOnly: p.readOnly, generation: 1, baseCommitId: p.sharedfs ? null : p.baseCommitId, mountedCommitId: p.sharedfs ? null : p.commit.commitId, state: 'pending',
    pinnedCommitId: p.pinnedCommitId ?? null, exclusive: p.exclusive === true,
    ...(p.optional ? { required: false } : {}), ...(p.needsShared ? { needsShared: true } : {}), ...share,
    createdAt: WRITTEN_AT,
  };
}

/**
 * The images a new full-volume mount's host is given (`prepared` read them
 * before the transaction that inserts the row). A redaction (vol/redact.ts)
 * may have given one of those versions a scrubbed image since: the host
 * would then serve the old image, residue included, and commit on it. The
 * rows are read again FOR SHARE in the inserting transaction, by every path
 * that writes a mount row with a version: insertMountRows (its plain path),
 * a create's assertSingleWriter (rootVolume.ts), a terminal create
 * (terminalCreateMounts.ts), an attach (api/volumes.ts), a held mount's
 * retry (optionalMounts.ts) and a drive conversion's block reattach
 * (driveToShared.ts attachTx). The redaction's final transaction locks them FOR
 * UPDATE before it reads the mounts, so a mount row is either seen there (a
 * blocker) or inserted after the redaction committed, where this check
 * refuses a stale image with 409 base_changed (retryable). Each path reads
 * them after any volume row lock of its own that conflicts with the
 * redaction's NO KEY UPDATE, never before, or the two deadlock. A folder
 * (sub_path) mount serves a derived image and commits folder versions, whose
 * merge copies files, never free units.
 */
export function mountedImages(prepared: Array<Pick<PreparedMount, 'commit' | 'subPath' | 'sharedfs'>>): Array<{ commitId: string; imageSha: string }> {
  return prepared.filter((p) => !p.sharedfs && !p.subPath && p.commit?.commitId).map((p) => ({ commitId: p.commit.commitId, imageSha: p.commit.imageSha }));
}

/** The FOR SHARE read of mountedImagesCheck, to pipeline with the inserts; null when there is none. */
export function mountedImagesSql(refs: Array<{ commitId: string }>): SQL | null {
  if (!refs.length) return null;
  const ids = [...new Set(refs.map((r) => r.commitId))].sort();
  return sql`SELECT id, image_sha FROM volume_commits WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) ORDER BY id FOR SHARE`;
}

/** Refuse a mount whose version got another image since it was prepared. */
export function mountedImagesCheck(refs: Array<{ commitId: string; imageSha: string }>, rows: Array<{ id: string; image_sha: string }>): void {
  const now = new Map(rows.map((r) => [r.id, r.image_sha]));
  const stale = refs.find((r) => now.has(r.commitId) && now.get(r.commitId) !== r.imageSha);
  if (stale) {
    throw new VolConflict(409, 'base_changed', `version ${stale.commitId} got a new image while this mount was prepared (a redaction scrubbed it); retry`, { commit_id: stale.commitId, retryable: true, retry_after: 1 });
  }
}

/**
 * mountedImagesCheck's read, for a transaction that sends it in one batch
 * with its writes and COMMIT behind it (db/pipeline.ts): `queries` (none when
 * there is nothing to read), then `check` with their answers in the same
 * order, which throws what assertMountedImagesCurrent would. refuseInSql: the
 * read also fails its statement on a stale image (refuseWhen), so the COMMIT
 * behind it rolls back.
 */
export function mountedImagesChecks(refs: Array<{ commitId: string; imageSha: string }>, opts: { refuseInSql?: boolean } = {}): { queries: SQL[]; check(rows: unknown[][], failed?: unknown): void } {
  const plain = mountedImagesSql(refs);
  if (!plain) return { queries: [], check() {} };
  if (!opts.refuseInSql) return { queries: [plain], check: (rows) => mountedImagesCheck(refs, (rows[0] ?? []) as Array<{ id: string; image_sha: string }>) };
  const want = new Map(refs.map((r) => [r.commitId, r.imageSha]));
  const pairs = sql.join([...want].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, sha]) => sql`(${id}::text, ${sha ?? null}::text)`), sql`, `);
  return {
    queries: [sql`
      SELECT c.id, c.image_sha, ${refuseWhen(sql`c.image_sha IS DISTINCT FROM w.sha`, sql`c.id`)} AS refused
        FROM volume_commits c JOIN (VALUES ${pairs}) AS w(id, sha) ON w.id = c.id
       ORDER BY c.id FOR SHARE OF c`],
    check(rows, failed) {
      if (rows.length < 1) {
        // The read refused by failing (refuseInSql); any other failure is not judged.
        const id = refusalDetail(failed);
        if (id !== null && want.has(id)) mountedImagesCheck(refs, [{ id, image_sha: `${want.get(id)}\u0000stale` }]);
        return;
      }
      mountedImagesCheck(refs, rows[0] as Array<{ id: string; image_sha: string }>);
    },
  };
}

export async function assertMountedImagesCurrent(tx: Tx, refs: Array<{ commitId: string; imageSha: string }>): Promise<void> {
  const q = mountedImagesSql(refs);
  if (q) mountedImagesCheck(refs, await tx.execute(q) as Array<{ id: string; image_sha: string }>);
}

export const notShared = (volume: string): VolConflict =>
  new VolConflict(409, 'volume_not_shared', `volume ${volume} is not a shared volume, and this mount writes to it`, { volume });

/**
 * Refuse a needs_shared mount of a volume that was moved to block since it was
 * prepared. The lock the row's foreign key takes anyway, taken first: a move
 * (vol/driveToShared.ts, FOR UPDATE) is either seen here or finds the row.
 */
async function assertStillShared(tx: Tx, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await tx.execute(sql`SELECT id, fs_type FROM volumes WHERE id IN (${sql.join([...new Set(ids)].sort().map((id) => sql`${id}`), sql`, `)}) ORDER BY id FOR KEY SHARE`) as Array<{ id: string; fs_type: string }>;
  const block = rows.find((r) => r.fs_type !== 'sharedfs');
  if (block) throw notShared(block.id);
}

export async function insertMountRows(
  tx: Tx, sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[], templateId?: string | null, held: HeldMount[] = [],
  // Create only: called once after all INSERTs are queued, even for empty input.
  // Must use this transaction, without committing or opening another scope.
  // Its work runs behind the INSERTs; all results are joined before returning,
  // with INSERT failures preferred in statement order over a callback failure.
  afterInsertQueued?: () => Promise<void>,
  // Timing only: called when the INSERTs' replies are in, before the checks behind them.
  onInserted?: () => void,
): Promise<MountRow[]> {
  if (!prepared.length && !held.length && !afterInsertQueued) return [];
  await assertStillShared(tx, prepared.filter((p) => p.needsShared).map((p) => p.vol.id));
  const holds = [...held];
  const values = [];
  for (const p of prepared) {
    if (p.sharedfs) {
      // Served from the host's shared-volume client over node share; the
      // writer cap is taken here, in the create's transaction (vol/sharedfs.ts).
      await admitSharedfsWriter(tx, p.vol.id, p.readOnly);
      values.push(freshMountRow(p, sandboxId, orgId, hostId, { ...SHAREDFS_SHARE_COLUMNS }));
      continue;
    }
    values.push(freshMountRow(p, sandboxId, orgId, hostId, shareColumns(p.share)));
  }
  // Every block mount is private, a "node" request included. Mounts that
  // asked to be private past the cap are the caller's error (403, the create
  // rolls back). A "node" request never fails the create: past the cap it is
  // inserted parked, and a later start mounts it where there is room.
  const max = volLimits(orgId).volMaxMountsPerSandbox;
  const askedPrivate = values.filter((v) => runsPrivate(v) && v.shareRequested !== 'node').length;
  if (askedPrivate > max) throw privateMountRefusal(max);
  let room = max - askedPrivate;
  for (const v of values) {
    if (!runsPrivate(v) || v.shareRequested !== 'node') continue;
    if (room > 0) { room--; continue; }
    Object.assign(v, { state: 'parked', error: `no room: the sandbox already has ${max} private mounts` });
  }
  const withRow = holds.filter((h) => h.vol);
  if (afterInsertQueued) {
    // Do NOT Promise.all lazy drizzle builders with tx.execute checks: they
    // reach postgres.js through different microtasks and can overtake each
    // other. Queue the INSERTs synchronously before invoking the checks, so
    // they see this pass's rows and the original FK/lock order is preserved.
    // The create's checks (createMounts.ts: rootVolume.ts assertSingleWriter)
    // read the mounted images again behind the volume row locks they take;
    // read here, ahead of them, a version held FOR SHARE while the create
    // waits for its volume row deadlocks with a redaction (mountedImages).
    const inserts = inOrder(tx, [
      ...(values.length ? [tx.insert(volumeMounts).values(values).returning()] : []),
      ...(withRow.length ? [tx.insert(volumeMounts).values(withRow.map((h) => heldRowValues(h, sandboxId, orgId, hostId))).returning()] : []),
    ]);
    // Attach handlers BEFORE invoking the callback, which can throw even
    // though its typed result is a promise. Never leave an INSERT unobserved.
    const inserted = Promise.allSettled(inserts);
    if (onInserted) void inserted.then(onInserted);
    let checked: Promise<void>;
    try { checked = Promise.resolve(afterInsertQueued()); }
    catch (e) { checked = Promise.reject(e); }
    const [results, check] = await Promise.all([inserted, Promise.allSettled([checked])]);
    for (const r of results) if (r.status === 'rejected') throw r.reason;
    if (check[0]!.status === 'rejected') throw check[0]!.reason;
    return results.flatMap((r) => (r as PromiseFulfilledResult<MountRow[]>).value);
  }
  // No volume row lock of its own here (the rows' foreign key takes KEY
  // SHARE, which a redaction's NO KEY UPDATE lets through): the images first.
  await assertMountedImagesCurrent(tx, mountedImages(prepared));
  const rows: MountRow[] = values.length ? await tx.insert(volumeMounts).values(values).returning() : [];
  if (withRow.length) rows.push(...await tx.insert(volumeMounts).values(withRow.map((h) => heldRowValues(h, sandboxId, orgId, hostId))).returning());
  return rows;
}

/** The spec a prepared mount came from, for a hold made after its prepare. */
export function specOfPrepared(p: PreparedMount): MountSpec {
  return {
    mountPath: p.mountPath, volume: p.vol.id, readOnly: p.readOnly, subdir: p.subPath, required: false,
    ...(p.pinnedCommitId ? { ref: p.pinnedCommitId } : {}),
    ...(p.share ? { share: p.share } : {}), ...(p.shareFallback ? { shareFallback: p.shareFallback } : {}),
  };
}

/**
 * What a held row keeps of its request that no column holds, so the retry
 * loop prepares exactly what the caller asked for (optionalMounts.ts).
 */
export type HeldRequest = { ref?: string; share_fallback?: ShareFallback; create_subdirs?: boolean };

/** volume_mounts values for a held optional mount (HeldMount with a volume). */
export function heldRowValues(h: HeldMount, sandboxId: string, orgId: string, hostId: string | null) {
  const request: HeldRequest = {
    ...(h.spec.ref ? { ref: h.spec.ref } : {}), ...(h.spec.shareFallback ? { share_fallback: h.spec.shareFallback } : {}),
    ...(h.mayCreateSubdirs ? { create_subdirs: true } : {}),
  };
  return {
    id: newMountId(), volumeId: h.vol!.id, orgId, sandboxId, hostId, mountPath: h.spec.mountPath, subPath: h.spec.subdir,
    readOnly: h.spec.readOnly, generation: 1, baseCommitId: null, mountedCommitId: null, pinnedCommitId: null, exclusive: false,
    state: h.state, shareRequested: h.spec.share ?? null, shareEffective: null, shareFallbackReason: null, replicaId: null,
    required: h.spec.required === false ? false : true, errorCode: h.code, error: h.error, errorDetail: { ...h.detail, request },
    // A failed hold is looked at again only when its head or cap changed;
    // a pending one after the first backoff step.
    retryAt: new Date(Date.now() + (h.state === 'pending' ? holdBackoffMs(0) : 0)), attempts: 0,
    createdAt: WRITTEN_AT,
  };
}

/** A mount the control plane holds: no host has a device for it, the retry loop owns it. */
export const isHeld = (m: Pick<MountRow, 'retryAt'>): boolean => m.retryAt != null;

// ── the VolMount payload ──────────────────────────────────────────────────

export type VolMount = {
  mountId: string; volumeId: string; orgId: string; mountPath: string; readOnly: boolean; subPath: string;
  generation: number; commit: CommitRef; baseCommitId: string; s3Prefix: string;
  policy: VolPolicy;
  /**
   * The previous generation of an fsync-class mount: vold seals its flush
   * chain and lays its acknowledged flushes over head before the guest boots
   * (vold replay.go). Only to hosts at VOL_V_FSYNC.
   */
  replay?: { mountId: string; generation: number; floor?: number };
  /**
   * A generation left unflushed on this host: vold reattaches it, overlays
   * and all. When it is gone (drained and retired before the CP heard), vold
   * opens `fallback` instead, the next generation at head, and the mount
   * report names that generation.
   */
  reopen?: boolean;
  fallback?: VolMount;
  /**
   * A read-only mount of a drive-mode volume: the guest shows it through a
   * read-only view of a writable device, and the host catches it up with
   * head file by file instead of swapping its disk.
   */
  view?: boolean;
  /** The sandbox boots from this volume (vol/rootVolume.ts). */
  root?: boolean;
  /**
   * The caller marked the mount required: false. A host that cannot open or
   * guest-mount it boots the sandbox without it and reports it failed, which
   * holds it for the retry loop (vol/mountHolds.ts). An older host ignores
   * the field and fails the boot, as for a required mount.
   */
  optional?: boolean;
  /**
   * The volume's one writer (an exclusive mount, the PTXP v2 work volume):
   * it opens at head on every boot (the start re-points it), so the host
   * never pulls it, and it commits on a root disk's cadence. An older host
   * ignores the field and pulls it, which at head is a lookup.
   */
  exclusive?: boolean;
  /**
   * A root disk's device size when its image is smaller (rootDeviceBytes):
   * the room its filesystem can grow into live (diskGrow.ts). vold opens the
   * image grown to it with holes; an older vold ignores it.
   */
  deviceBytes?: number;
  /**
   * A read/write mount of a drive-mode volume: the control plane catches it
   * up with head (volume.sync, file by file), so the host never swaps its
   * disk to do that on its own (after a memory resume).
   */
  drive?: boolean;
};

export function s3PrefixFor(orgId: string): string {
  const p = (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, '');
  return `${p ? `${p}/` : ''}vol/${orgId}/`;
}

type VolPolicy = {
  backgroundMs: number; minIntervalMs: number; l2: boolean; fastAck: boolean;
  /** Only to hosts with vol_v >= VOL_V_INLINE_META; older hosts keep today's commit path. */
  inlineMeta?: boolean; writeBehind?: boolean; flushDebounceMs?: number;
  /** This control plane takes a POST vol/commits body sent as Content-Encoding: zstd (vol/commitBody.ts). A host that predates it ignores the field and sends plain. */
  zstdBody?: boolean;
  /** A root disk's cadence commits wait while the guest writes hard (vold deferCommit). */
  syncBudgetMs?: number; maxDeferMs?: number;
  /** A writable drive mount also appends its closed-file changes to the drive log (vol/driveLog.ts); a sub_path one from VOL_V_DRIVE_LOG_SUBDIR. */
  driveLog?: boolean;
  /** A drive-log mount's flush-commit spacing (vold driveLogFlushGap); absent = the host default. */
  driveLogFlushGapMinMs?: number; driveLogFlushGapMaxMs?: number;
  /**
   * P4 prewarm (vol/prewarm.ts): a mount the host opens fresh pulls its
   * commit's blocks into the host cache in the background, metadata first.
   * Never on a root disk. A host that predates it ignores the field.
   */
  prewarm?: boolean;
  earlyCleanCommit?: boolean;
  /**
   * The volume's storage format, sent for format 2 (vol/chunks.ts): its
   * blocks are mostly recipes, so the host looks for a recipe first when it
   * reads one, and a host that writes them (volChunkV >= VOL_CHUNK_WRITE_V)
   * commits changed blocks as recipes of chunks deduplicated through the
   * chunk catalog. Such a mount is sent writeBehind: false, because the
   * format 1 write-behind stores whole blocks in S3 ahead of the commit,
   * which a chunked volume must not do. With fastAck (the operator flag and
   * the L2) a host that has the L2 and a chunk store acknowledges the commit
   * once its changed blocks are durable on its NVMe and the L2, and the
   * chunk write (claims, packs, recipes) follows behind the ack, bounded per
   * mount and per host; a commit past the bound chunk-writes the rest before
   * the ack. The same host stages the mount's idle dirty blocks on its NVMe
   * and the L2 ahead of the commit (nothing reaches S3 before it), so a
   * large save acknowledges in about the time of its index and head
   * commit. A host without that, or without fastAck, commits the chunk write
   * before the ack. A host that predates the format reads and writes whole blocks,
   * which a format 2 volume holds as well. A git-mode mount that is not a
   * single writer and whose volume is a fork (explicitCommitMount) is sent
   * the format like any other while its host acknowledges a chunked save
   * behind the ack at every size (vol_v >= VOL_V_CHUNK_BEHIND) and fast ack
   * is on; otherwise it is sent no format and commits whole blocks on the
   * fast path, which is how it saves on a host that cannot, or with fast ack
   * off.
   */
  format?: number;
  /**
   * A format 2 mount may cut git packs into recipes above 4096 spans (vol/denseRecipes.ts).
   * Sent only while every host that can mount volumes advertises volRecipeSpansV, since a
   * host without the reader rejects such a recipe. A host that predates it ignores the field.
   */
  denseRecipes?: boolean;
  /**
   * ptxp-v2 P1 (VOL_V_ASYNC_INDEX): a single-writer mount commits without
   * its file index; the host reports it afterwards (hostApi hostCommitIndexed).
   */
  asyncIndex?: boolean;
  /** ptxp-v2 P1 work RPO (VOL_V_ASYNC_INDEX): alert, backpressure, volSave. */
  rpoAlertS?: number; backpressureS?: number; backpressureBytes?: number; reportSave?: boolean;
  /**
   * M0, the bounded RPO (docs/internal/vol-rpo.md): the host's cut deadline,
   * proportional backpressure and alerts all follow it. A host that predates
   * it ignores it and keeps the older limits above.
   */
  rpoTargetS?: number;
  /**
   * What a guest fsync waits for (vold flush level). 'peer' for a single
   * writer of an fsync-class volume on a host at VOL_V_FSYNC; absent means
   * 'commit', today's default.
   */
  durability?: 'commit' | 'node' | 'peer';
};

/**
 * A root disk is written all the time (the journal every 5 s, logs, package
 * caches), and every commit freezes "/" and uploads every 1 MiB block it
 * touched, journal blocks included. Its cadence is slower than a data
 * volume's: a guest fsync is gathered for a second instead of 25 ms, commits
 * are at least rpoPolicy().rootMinIntervalMs apart (5 s: a guest that fsyncs all
 * the time uploads about 1.5 MiB/s instead of 5), and a guest writing hard is
 * not frozen until it eases off (at most 30 s).
 */
export const ROOT_POLICY = { backgroundMs: 10_000, minIntervalMs: 5_000, flushDebounceMs: 1_000, syncBudgetMs: 2_000, maxDeferMs: 30_000 } as const;

/**
 * The operator's off switch for the fast commit path (inline metadata,
 * write-behind, the short debounce), for an incident: PT_VOL_INLINE_META=0 in
 * the CP environment and a restart. Not a product setting.
 */
const INLINE_META_ON = process.env.PT_VOL_INLINE_META !== '0';

/** How long vold lets a guest sync settle before it commits (was 200 ms; minIntervalMs still bounds the rate). */
const VOL_FLUSH_DEBOUNCE_MS = 25;

/**
 * The operator's L2 and fast-ack flags as a mount's commits should follow them.
 * A mount's policy is fixed when it opens, so the commit reply carries these
 * too: a mount opened before a flag changed follows it from its next commit.
 */
export function volAckPolicy(): { l2: boolean; fastAck: boolean } {
  const l2 = retiredBool(K.VOL_L2_ENABLED, false);
  return { l2, fastAck: l2 && retiredBool(K.VOL_FAST_COMMIT_ACK, false) };
}

/**
 * The commit policy for a mount on a host of capability `hostVolV`. The fast
 * commit path (inline metadata, write-behind uploads, the short debounce) is
 * simply how commits work on a host that has it; nothing turns it on or off
 * but the host's own capability. Fast ack stays the one operator flag.
 */
export function mountPolicy(orgId: string, hostVolV = 0, root = false, format = 1, singleWriter = root, explicitCommit = false): VolPolicy {
  const { l2, fastAck } = volAckPolicy();
  const perMinute = Math.max(1, volLimits(orgId).volCommitsPerMinute);
  const minIntervalMs = Math.floor(60_000 / perMinute);
  const rpo = rpoPolicy();
  const policy: VolPolicy = {
    backgroundMs: rpo.backgroundMs,
    minIntervalMs,
    l2,
    fastAck,
    zstdBody: true,
  };
  if (hostVolV >= VOL_V_INLINE_META && INLINE_META_ON) {
    policy.inlineMeta = true;
    policy.writeBehind = true;
    policy.flushDebounceMs = Math.min(VOL_FLUSH_DEBOUNCE_MS, minIntervalMs);
  }
  if (!root && volPrewarmEnabled(orgId)) policy.prewarm = true;
  if (!root && !singleWriter && volEarlyCleanCommitEnabled(orgId)) policy.earlyCleanCommit = true;
  // A root disk of format 2 is told its format like a data volume is.
  // A fork's explicit-commit mount stores whole blocks only where a chunked
  // save would not acknowledge as fast: a host below VOL_V_CHUNK_BEHIND, or
  // fast ack off. Both hold, and it saves chunked behind the ack like any
  // format 2 mount; whole blocks stay the fallback, so the control plane can
  // be deployed ahead of the hosts, and the hosts rolled ahead of the flag.
  const wholeBlocks = explicitCommit && !(hostVolV >= VOL_V_CHUNK_BEHIND && policy.fastAck);
  if (format >= VOL_FORMAT_CHUNKED && !wholeBlocks) {
    policy.format = VOL_FORMAT_CHUNKED;
    // The format 1 write-behind stores whole blocks in S3 ahead of the
    // commit, and a chunked volume's sweep keeps a whole block live beside
    // the recipe the commit writes for it, so a format 2 mount is sent
    // writeBehind: false. Its idle dirty blocks are instead staged on the
    // host's NVMe and the L2, pinned and not in S3 (vold stagebehind.go), and
    // its save follows format 1's fast ack: with the flag on (and the L2) a
    // host that has the L2 and a chunk store acknowledges a commit once its
    // changed blocks (staged ones included) are on its NVMe and the L2, and
    // the chunk write (claims, packs, recipes) goes behind the ack, bounded
    // per mount and per host (vold chunkbehind.go). A commit past the bound
    // chunk-writes the rest before the ack. A host without fastAck, the L2
    // or a chunk store commits the chunk write before the ack.
    policy.writeBehind = false;
    if (!root && denseRecipesAllowed()) policy.denseRecipes = true;
  }
  // A root disk's cadence, and an exclusive mount's (the work volume: a
  // commit every 10 s at most while dirty, at least 5 s apart).
  if (root || singleWriter) {
    policy.backgroundMs = Math.max(policy.backgroundMs, ROOT_POLICY.backgroundMs);
    policy.minIntervalMs = Math.max(policy.minIntervalMs, rpo.rootMinIntervalMs || ROOT_POLICY.minIntervalMs);
    policy.flushDebounceMs = ROOT_POLICY.flushDebounceMs;
    policy.syncBudgetMs = ROOT_POLICY.syncBudgetMs;
    policy.maxDeferMs = ROOT_POLICY.maxDeferMs;
  }
  // ptxp-v2 P1: a single writer (a root disk; an exclusive whole-volume git
  // mount) never merges, so nothing about its save needs the index, and its
  // RPO is enforced. A format 2 single writer is told asyncIndex too: its
  // blocks are cut along the files the index names, so its host still tries
  // the index inline, but a build that fails or runs past a few seconds no
  // longer holds the save (the commit goes without it, cut plainly, and the
  // late index follows), which is all a format 1 single writer's guarantees.
  // A format 2 single writer under the bounded RPO gets it unless the org or
  // the flag says no: without it the inline index has no budget, and a commit
  // whose index runs for minutes holds every newer write past the target
  // (prod 2026-12-06: a 25M-file root disk, 4.8M changed paths, index 64-125 s,
  // writes unsaved up to 2m31s with nothing failing).
  if (singleWriter && hostVolV >= VOL_V_ASYNC_INDEX) {
    const rpoNeedsIt = policy.format === VOL_FORMAT_CHUNKED && volRpoEnabled(orgId);
    if (volAsyncIndexEnabled(orgId, rpoNeedsIt)) policy.asyncIndex = true;
  }
  // M0: every single-writer mount carries the bounded RPO, whatever its
  // format (the cut and the throttle are below the filesystem).
  if (singleWriter && hostVolV >= VOL_V_ASYNC_INDEX && volRpoEnabled(orgId)) {
    policy.reportSave = true;
    policy.rpoTargetS = rpo.targetS;
    policy.rpoAlertS = rpo.alertS;
    policy.backpressureS = rpo.backpressureS;
    policy.backpressureBytes = rpo.backpressureBytes;
  }
  return policy;
}

/**
 * A single-writer mount (ptxp-v2 P1): the root disk, or an exclusive mount
 * (the work volume). Its commits are fast-forwards fenced on its generation
 * (commits.ts checkRootWriter), so it may commit without an index and
 * carries the work RPO. An exclusive mount runs git semantics whatever the
 * volume's sync mode (volMountPayload sends it no drive sync or drive log).
 */
export function singleWriterMount(row: { mountPath: string; readOnly: boolean; subPath: string; exclusive?: boolean | null }, _syncMode?: string | null): boolean {
  if (row.readOnly || row.subPath) return false;
  // An existing data volume used as a root keeps its stored sync mode.
  return row.exclusive === true || row.mountPath === '/';
}

/**
 * A writable whole-volume mount of a forked git-mode volume that is not a
 * single writer (a forked build cache, a sticky disk): its changes move only by an
 * explicit commit, are never merged, and most such copies are thrown away.
 * Its commits want the host's fast ack. A volume that is not a fork (a
 * workspace) is not covered: its commits stay chunked, which is where
 * deduplication pays. On a format 2 volume such a mount is chunked behind the
 * ack like any other once its host is at VOL_V_CHUNK_BEHIND and fast ack is
 * on; until then (mountPolicy) it is sent no `format`, so the host stores its
 * changed blocks whole (inline metadata, write-behind) as it does for format
 * 1, reads the volume's recipes as it reads any block it does not find
 * whole, and the volume stays format 2: GC reaches whole blocks and recipes
 * alike.
 */
export function explicitCommitMount(row: { mountPath: string; readOnly: boolean; subPath: string }, syncMode: string | null | undefined, singleWriter: boolean, fork = false): boolean {
  return fork && syncMode === 'git' && !singleWriter && !row.readOnly && !row.subPath && row.mountPath !== '/';
}

/**
 * Whether a mount runs fsync-class (milestone A): the volume asked for it,
 * the mount is its single writer (a shared mount's head moves by merges, so
 * a replay could not be laid over it), and the host keeps flush chains.
 */
export function fsyncMount(row: Pick<MountRow, 'mountPath' | 'readOnly' | 'subPath' | 'exclusive'>, syncMode: string | null | undefined, durability: string | null | undefined, hostVolV: number): boolean {
  return durability === 'fsync' && hostVolV >= VOL_V_FSYNC && singleWriterMount(row, syncMode);
}

/** How many generations a replay looks back at most (vold replayWalkMax). */
export const REPLAY_WALK_MAX = 32;

/**
 * A start's fsync-class mount replays its lost flushes (vold replay.go): its
 * last host may be gone with flushes acknowledged after the head. Only a row
 * a start just re-pointed (pending, generation+1 at head), on any op: a start
 * boots its root disk and exclusive mounts with sandbox.create
 * (rootVolume.ts repointRootMount), a memory resume re-points with
 * sandbox.start.
 *
 * The generation before is not always the one that holds them: a start that
 * failed before its host opened it leaves it empty (onSandboxState parks it).
 * So vold walks from the generation before down to `floor` and replays the
 * newest chain that holds a flush. The floor is the generation that cut the
 * head commit when this mount cut it (everything older is in the head);
 * otherwise the walk's own bound. After a clean stop the replay lays nothing.
 */
export function withReplay(vm: VolMount, row: Pick<MountRow, 'id' | 'state' | 'generation'>, head?: { mountId: string | null; generation: number | null } | null): VolMount {
  if (vm.policy.durability !== 'peer' || row.state !== 'pending' || row.generation <= 1) return vm;
  const from = row.generation - 1;
  const cutHere = head?.mountId === row.id && head.generation != null && head.generation >= 1 && head.generation <= from;
  const floor = cutHere ? head!.generation! : Math.max(1, from - REPLAY_WALK_MAX + 1);
  vm.replay = { mountId: row.id, generation: from, floor };
  return vm;
}

/**
 * A mount's operator RPO override, when this host takes one: seconds, -1 off
 * (the column rpo_target_override_s). undefined: none, a read-only mount, or a
 * host from before M0.
 */
export function rpoOverrideOf(row: Pick<MountRow, 'readOnly' | 'rpoTargetOverrideS'>, hostVolV: number): number | undefined {
  const v = row.rpoTargetOverrideS;
  if (row.readOnly || v === null || v === undefined || hostVolV < VOL_V_ASYNC_INDEX) return undefined;
  return v;
}

export function volMountPayload(row: MountRow, commit: CommitRef, hostVolV = 0, syncMode?: string | null, format = 1, durability?: string | null, fork = false): VolMount {
  // An exclusive mount is the volume's one writer: no drive sync, no drive
  // log, no read-only view; its commits fast-forward the head (git mode).
  const exclusive = row.exclusive === true;
  const single = singleWriterMount(row, syncMode);
  const policy = mountPolicy(row.orgId, hostVolV, row.mountPath === '/', format, single, explicitCommitMount(row, syncMode, single, fork));
  if (fsyncMount(row, syncMode, durability, hostVolV)) policy.durability = 'peer';
  if (syncMode === 'drive' && !row.readOnly && row.mountPath !== '/' && !exclusive
    && hostVolV >= (row.subPath ? VOL_V_DRIVE_LOG_SUBDIR : VOL_V_DRIVE_LOG)) policy.driveLog = true;
  // M0: a writable shared mount (home: many writers, per-file merges) gets
  // the bound too, without the older hosts' cliff: its saves are reported
  // and alerted, cut crash-consistently at the deadline and throttled in
  // proportion. Read-only views write nothing.
  if (!row.readOnly && policy.rpoTargetS === undefined && hostVolV >= VOL_V_ASYNC_INDEX) {
    if (volRpoEnabled(row.orgId)) {
      const lim = rpoPolicy();
      policy.reportSave = true;
      policy.rpoTargetS = lim.targetS;
      policy.rpoAlertS = lim.alertS;
    } else {
      // The org's off switch: a host from M0 on gives a policy without a
      // target its own default (vold DefaultRpoTargetS), so off is said.
      policy.rpoTargetS = -1;
    }
  }
  // An operator's override for this one mount (admin PUT
  // /internal/admin/vol/mounts/:id/rpo), over the org's and the configured
  // target: the same value the host already applied live (volume.rpo).
  const override = rpoOverrideOf(row, hostVolV);
  if (override !== undefined) policy.rpoTargetS = override;
  // Only a sub_path writer: its commits merge into a subtree no other child's
  // mount is synced for (driveSync markSubCurrent), so committing sooner costs
  // a merge and nothing else. A whole-volume writer's every merge syncs every
  // other whole-volume mount; there more commits cost more than they save
  // (dev, 28 writers: 150/750 ms took subdir p50 3.3 → 2.5 s, whole 4.8 → 5.2 s).
  if (policy.driveLog && row.subPath) {
    const { driveLogFlushGapMinMs: lo, driveLogFlushGapMaxMs: hi } = rpoPolicy();
    if (lo > 0) policy.driveLogFlushGapMinMs = lo;
    if (hi > 0) policy.driveLogFlushGapMaxMs = hi;
  }
  return {
    mountId: row.id, volumeId: row.volumeId, orgId: row.orgId, mountPath: row.mountPath, readOnly: row.readOnly,
    subPath: row.subPath, generation: row.generation, commit, baseCommitId: row.baseCommitId ?? commit.commitId,
    s3Prefix: s3PrefixFor(row.orgId), policy,
    ...(row.readOnly && syncMode === 'drive' && !row.pinnedCommitId ? { view: true } : {}),
    ...(row.mountPath === '/' ? { root: true } : {}),
    ...(row.required === false && row.mountPath !== '/' && !exclusive ? { optional: true } : {}),
    ...(exclusive ? { exclusive: true } : {}),
    // Never a root disk: it is the volume's one writer, never synced or merged.
    ...(!row.readOnly && syncMode === 'drive' && !exclusive && row.mountPath !== '/' ? { drive: true } : {}),
  };
}

/** A mounted volume's sync mode and format (for the payload) and its head (for a re-point). */
type MountVolume = { fork: boolean; syncMode: string; volFormat: number | null; durability?: string; headCommitId: string | null; head: CommitRecord | null; fsType?: string };

/** A row a statement sent as JSON (to_jsonb), mapped the way drizzle maps a select of `table`. */
function rowFromJson<T>(table: Parameters<typeof getTableColumns>[0], j: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    const v = j[(col as { name: string }).name];
    out[key] = v === null || v === undefined ? null : (col as { mapFromDriverValue(x: unknown): unknown }).mapFromDriverValue(v);
  }
  return out as T;
}
const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;

/**
 * Everything a boot op's mount list is built from, in ONE statement: the
 * sandbox's live mount rows, the host's vol capability, each mounted volume
 * with its head commit, the sandbox's disk and org, and its folder images.
 *
 * They were five statements sent together. Inside the spawn transaction a
 * statement its pooled connection has not prepared yet goes out as
 * Parse+Describe and waits a round trip before it is bound, and the next one
 * waits behind it. Request-pool connections live ~4 minutes and a create with
 * a mount is rare on any one of them, so these five were cold on nearly every
 * create: prod 2026-11-04, Kortix creates with one mount spent 173-227 ms in
 * enq_vol against reads of under a millisecond; at a 14 ms round trip, 176 ms
 * cold and 22 ms warm (bootReads.int). One statement is one Parse+Describe.
 */
export async function bootReads(ex: Tx, sandboxId: string, hostId: string, withStartReplay = false, readOnly = false): Promise<{
  heldSnapshot?: string; rows: MountRow[]; volV: number; modes: Map<string, MountVolume>; sbx: { disk_gb: number; org_id: string } | undefined; subimages: SubimageMap;
  startReplay?: { metadata: unknown; secretPolicyV: number | null; hasLiveSecrets: boolean; hasVolMounts: boolean; orgId?: string | null };
}> {
  // The boot lists mounts in a fixed order: by when they were made, then by
  // path. Mounts made in one create share created_at, and their ids are not
  // ordered, so without the path the boot's list (and which mount the host
  // tries first) changed from one boot to the next (optionalMounts.int).
  // The mount rows are locked as they are read: the boot re-points them from
  // what it read here, and a detach, a stop or a host report that moved one
  // in between was overwritten (a detach in flight undone, an unflushed row
  // re-pointed away from the host with its overlay). Inside the boot's
  // transaction they wait for it instead, and it decides on the row they
  // left. The writes re-check the state they read all the same
  // (volMountsForCommand), for a caller that passes no transaction.
  const [r] = await ex.execute(sql`
    SELECT
      (SELECT COALESCE(json_agg(to_jsonb(m) ORDER BY m.created_at, m.mount_path, m.id), '[]'::json)
         FROM (SELECT * FROM ${volumeMounts} lk WHERE lk.sandbox_id = ${sandboxId} AND lk.unmounted_at IS NULL ${readOnly ? sql`` : sql`FOR UPDATE`}) m) AS mounts,
      (SELECT h.vol_v FROM ${hosts} h WHERE h.id = ${hostId}) AS vol_v,
      (SELECT COALESCE(json_agg(json_build_object('id', v.id, 'sync_mode', v.sync_mode, 'vol_format', v.vol_format, 'forked', v.forked_from_volume_id IS NOT NULL, 'durability', v.durability, 'fs_type', v.fs_type,
                                                  'head_commit_id', v.head_commit_id, 'head', CASE WHEN c.id IS NULL THEN NULL ELSE to_jsonb(c) END)), '[]'::json)
         FROM ${volumes} v LEFT JOIN ${volumeCommits} c ON c.id = v.head_commit_id
        WHERE v.id IN (SELECT lm.volume_id FROM ${volumeMounts} lm WHERE lm.sandbox_id = ${sandboxId} AND lm.unmounted_at IS NULL)) AS vols,
      (SELECT json_build_object('disk_gb', s.disk_gb, 'org_id', s.org_id) FROM ${sandboxes} s WHERE s.id = ${sandboxId}) AS sbx,
      (SELECT COALESCE(json_agg(si), '[]'::json) FROM (${subimagesOfSandboxQuery(sandboxId)}) si) AS subimages
      ${withStartReplay ? sql`, (SELECT json_build_object(
        'metadata', s.metadata,
        'secretPolicyV', (SELECT h.secret_policy_v FROM ${hosts} h WHERE h.id = ${hostId}),
        'hasLiveSecrets', EXISTS (SELECT 1 FROM sandbox_secret_bindings b WHERE b.sandbox_id = s.id AND b.revoked_at IS NULL),
        'hasVolMounts', EXISTS (SELECT 1 FROM ${volumeMounts} m WHERE m.sandbox_id = s.id AND m.unmounted_at IS NULL),
        'orgId', s.org_id)
        FROM ${sandboxes} s WHERE s.id = ${sandboxId}) AS start_replay` : sql``}
  `) as Array<Record<string, unknown>>;
  const vols = json<Array<{ id: string; sync_mode: string; vol_format: number | null; forked?: boolean; durability?: string; fs_type?: string; head_commit_id: string | null; head: Record<string, unknown> | null }>>(r?.vols ?? []);
  return {
    ...(readOnly ? { heldSnapshot: JSON.stringify(json<unknown[]>(r?.mounts ?? [])) } : {}),
    ...(withStartReplay ? { startReplay: r?.start_replay ? json<NonNullable<Awaited<ReturnType<typeof bootReads>>['startReplay']>>(r.start_replay) : undefined } : {}),
    rows: json<Array<Record<string, unknown>>>(r?.mounts ?? []).map((m) => rowFromJson<MountRow>(volumeMounts, m)),
    volV: Number(r?.vol_v ?? 0),
    modes: new Map(vols.map((v) => [v.id, {
      fork: v.forked === true, syncMode: v.sync_mode, volFormat: v.vol_format, durability: v.durability ?? 'async', headCommitId: v.head_commit_id, fsType: v.fs_type ?? 'block',
      head: v.head ? rowFromJson<CommitRecord>(volumeCommits, v.head) : null,
    }])),
    sbx: r?.sbx ? json<{ disk_gb: number; org_id: string }>(r.sbx) : undefined,
    subimages: subimageMap(json<SubimageRow[]>(r?.subimages ?? [])),
  };
}


/** A snapshot belongs only to the successful create pass on this transaction. */
export type CreateBootSnapshot = {
  sandboxId: string; hostId: string; data: Awaited<ReturnType<typeof bootReads>>;
  scratch: { sizeGb: number } | null;
};

/** Late START statement result, not a create snapshot or speculative preparation.
 * Outside a transaction its row locks end with the statement; the existing
 * state/generation-guarded re-points remain authoritative. Replay of derived
 * secret rules still does its own fresh read, exactly as on the ordinary path.
 */
export type MountedStartContext = {
  sandboxId: string; hostId: string; data: Awaited<ReturnType<typeof bootReads>>;
};
export async function mountedStartContext(ex: Tx, sandboxId: string, hostId: string, readOnly = false): Promise<MountedStartContext> {
  return { sandboxId, hostId, data: await bootReads(ex, sandboxId, hostId, true, readOnly) };
}

/** Only held mounts have no boot devices/head descriptors. The read-only
 * post-COMMIT tail can carry them without running bootReads or moving scratch.
 * Other shapes must use the ordinary late preparation. */
export function residentHeldStartContext(sandboxId: string, ready: import('../sandboxStartClaim').ResidentReady): MountedStartContext | undefined {
  if (!ready.noScratch || ready.hasLiveSecrets || !ready.hasVolMounts) return;
  const raw = json<Array<Record<string, unknown>>>(ready.heldMounts ?? []);
  const rows = raw.map((m) => rowFromJson<MountRow>(volumeMounts, m));
  if (!rows.length || !rows.every((m) => isHeld(m) && m.required === false && m.mountPath !== '/')) return;
  return { sandboxId, hostId: ready.hostId, data: {
    rows, heldSnapshot: JSON.stringify(raw), volV: VOL_V_INLINE_META,
    modes: new Map(), subimages: new Map(), sbx: undefined,
  } };
}

/** A speculative snapshot contains ONLY held optional mounts. No boot descriptor,
 * scratch move, metadata flush or row lock is allowed before capacity admission. */
export function canSpeculateHeldStart(ctx: MountedStartContext): boolean {
  return ctx.data.volV >= VOL_V_INLINE_META && ctx.data.rows.length > 0
    && ctx.data.rows.every(isHeld) && ctx.data.heldSnapshot !== undefined;
}
/** Lock and compare complete live rows (not just state/id). A changed retry,
 * generation, device/share decision, removed or newly attached mount falls back
 * to the ordinary late build. Host downgrade also invalidates the snapshot. */
export function heldStartSnapshotCTE(ctx: MountedStartContext, noWait = false): SQL {
  return sql`held_locked AS MATERIALIZED (
    SELECT to_jsonb(m) AS row FROM ${volumeMounts} m
     WHERE m.sandbox_id = ${ctx.sandboxId} AND m.unmounted_at IS NULL
       AND EXISTS (SELECT 1 FROM held_owner) FOR UPDATE ${noWait ? sql`NOWAIT` : sql``}
  ), held_valid AS MATERIALIZED (
    SELECT COALESCE((SELECT jsonb_agg(row ORDER BY row->>'created_at', row->>'mount_path', row->>'id') FROM held_locked), '[]'::jsonb)
      = ${ctx.data.heldSnapshot!}::jsonb
      AND (SELECT vol_v FROM ${hosts} WHERE id = ${ctx.hostId}) >= ${VOL_V_INLINE_META} AS ok
  )`;
}

/** All-held START rows carry no boot devices. Their ordinary guarded writes may
 * share the final fenced command statement, never an earlier admission read. */
export type HeldStartRepoints = {
  sandboxId: string; hostId: string; at: Date;
  rows: Array<{ id: string; state: string; resetRetry: boolean }>;
};
export function heldStartRepointSQL(plan: HeldStartRepoints, gate: SQL = sql`TRUE`): SQL {
  return sql`UPDATE ${volumeMounts} m
    SET state = CASE WHEN p.reset_retry THEN 'pending' ELSE m.state END,
        host_id = ${plan.hostId},
        retry_at = CASE WHEN p.reset_retry THEN ${plan.at.toISOString()}::timestamptz ELSE m.retry_at END,
        updated_at = ${plan.at.toISOString()}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(plan.rows.map((r) => ({ id: r.id, state: r.state, reset_retry: r.resetRetry })))}::jsonb)
      AS p(id text, state text, reset_retry boolean)
    WHERE m.id = p.id AND m.sandbox_id = ${plan.sandboxId}
      AND m.state = p.state AND m.unmounted_at IS NULL AND ${gate}
    RETURNING m.id`;
}

/** Host capability (heartbeat volV) from which sandbox.restore commits, closes and remounts the sandbox's volumes. */
const VOL_V_RESTORE_MOUNTS = 4;

/**
 * Called by enqueueHostCommand for boot and flush ops. Reads the sandbox's live
 * mounts ONCE and answers both questions: does it have a read/write mount (the
 * visibility allowance), and — for a boot op — the VolMount list, with every
 * row re-pointed at the current head, placed on `hostId`, and set to pending.
 * A create's rows were written moments ago in the same transaction and are
 * passed through untouched.
 */
export async function volMountsForCommand(ex: Tx, sandboxId: string, hostId: string, op: string, boot: boolean, createSnapshot?: CreateBootSnapshot, startContext?: MountedStartContext, deferHeldStart?: (plan: HeldStartRepoints) => void): Promise<{ volMounts: Array<VolMount | VolSharedfsMount> | null; hasRw: boolean }> {
  if (!boot) {
    // One narrow read: the overwhelming majority of sandboxes have no
    // mounts, and for them this is the only query (an index probe).
    const probe = await ex.execute(sql`
      SELECT id AS mount_id, read_only FROM volume_mounts WHERE sandbox_id = ${sandboxId} AND unmounted_at IS NULL
    `) as Array<{ mount_id?: string; read_only?: boolean }>;
    const live = probe.filter((r) => typeof r?.mount_id === 'string');
    return { volMounts: null, hasRw: live.some((r) => r.read_only !== true) };
  }
  // A boot op is asked for only when the sandbox has live mounts
  // (enqueueHostCommand's replay read), so its reads go out together: one
  // round trip instead of four in a row. That includes the folder images of
  // its sub_path mounts, at the head and at the commit each mount served last
  // (subimagesOfSandbox): read per drive, one after another, they were a round
  // trip each inside every start and create of a box with folder drives.
  if (createSnapshot && (op !== 'sandbox.create' || createSnapshot.sandboxId !== sandboxId || createSnapshot.hostId !== hostId)) {
    throw new Error('boot snapshot does not belong to this create');
  }
  if (startContext && (op !== 'sandbox.start' || startContext.sandboxId !== sandboxId || startContext.hostId !== hostId || createSnapshot)) {
    throw new Error('boot context does not belong to this mounted start');
  }
  const { rows, volV, modes, sbx: sbxRow, subimages } = startContext?.data ?? createSnapshot?.data ?? await bootReads(ex, sandboxId, hostId);
  if (!rows.length) return { volMounts: null, hasRw: false };
  const hasRw = rows.some((r) => r.readOnly !== true);
  if (deferHeldStart && startContext && op === 'sandbox.start' && volV >= VOL_V_INLINE_META && rows.every(isHeld)) {
    const writes = rows.filter((r) => (r.state !== 'pending' && r.state !== 'failed') || r.hostId !== hostId)
      .map((r) => ({ id: r.id, state: r.state, resetRetry: r.state !== 'pending' && r.state !== 'failed' }));
    if (writes.length) deferHeldStart({ sandboxId, hostId, at: new Date(), rows: writes });
    return { volMounts: [], hasRw };
  }
  // A sandbox that boots from a volume: its start is a cold boot the root
  // disk's re-point already fenced (rootVolume.ts repointRootMount). Any
  // other sandbox's exclusive mount is judged here, under the rows' locks,
  // before anything below may return without it: a memory image from another
  // time is refused whatever the host's version (rootVolume.ts
  // exclusiveBootRefusal).
  const rootBoot = rows.some((r) => r.mountPath === '/');
  const { exclusiveBootRefusal } = rows.some((r) => r.exclusive) ? await import('./rootVolume') : { exclusiveBootRefusal: null as never };
  // A cold boot's own pending row (a fresh create, or a failed first boot's
  // retry elsewhere: re-pointed at head below, its old generation fenced) is
  // not asked.
  const isTemplateExclusive = (r: MountRow) => r.exclusive && !rootBoot && !(op === 'sandbox.create' && r.state === 'pending');
  for (const r of rows) {
    if (!isTemplateExclusive(r)) continue;
    const refusal = exclusiveBootRefusal(r, modes.get(r.volumeId)?.headCommitId, op, hostId);
    if (refusal) throw refusal;
  }
  // A host from before VOL_V_RESTORE_MOUNTS ignores a restore's mounts:
  // re-pointed here, the rows would wait for a boot that never opens them.
  if (op === 'sandbox.restore' && volV < VOL_V_RESTORE_MOUNTS) return { volMounts: null, hasRw };
  if (volV < VOL_V_INLINE_META) {
    // A host from before inline metadata reads commit metadata from S3 only.
    const { flushVolumeMeta } = await import('./meta');
    for (const v of new Set(rows.map((r) => r.volumeId))) await flushVolumeMeta(v);
  }
  const out: Array<VolMount | VolSharedfsMount> = [];
  let hostMd: Promise<{ metadata?: unknown } | null> | null = null;
  const hostMetadata = (q: Tx, id: string) => (hostMd ??= q.execute(sql`SELECT metadata FROM ${hosts} WHERE id = ${id}`).then((rs: Array<{ metadata?: unknown }>) => rs[0] ?? null));
  // The root disk, then unflushed generations (their writes exist only on
  // this host's overlay), then private rows, then rows that asked for share
  // "node" and shared-volume rows: a block "node" request takes a disk only
  // while one is left (as at create, insertMountRows).
  const rank = (r: MountRow) => (r.mountPath === '/' || r.exclusive ? 0 : r.state === 'unflushed' ? 1 : runsPrivate(r) && r.shareRequested !== 'node' ? 2 : 3);
  // Within a rank, in the order the mounts were made: the rows come in
  // whatever order they were read, so the boot's volMounts (and the guest's
  // device order) varied, and optionalMounts.int flaked on it (2026-11-04).
  const made = (r: MountRow) => new Date(r.createdAt as any).getTime() || 0;
  // Mounts made in one create share created_at, and their ulids are not
  // monotonic within a millisecond: the path breaks that tie (as the read's
  // ORDER BY does), the id only what is left.
  rows.sort((a, b) => rank(a) - rank(b) || made(a) - made(b) || (a.mountPath < b.mountPath ? -1 : a.mountPath > b.mountPath ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const maxPrivate = volLimits(rows[0]?.orgId ?? '').volMaxMountsPerSandbox;
  let privateDisks = 0;
  const repoints: Promise<void>[] = [];
  for (let row of rows) {
    const vinfo = modes.get(row.volumeId);
    const mode = vinfo?.syncMode;
    const format = vinfo ? volumeFormat(vinfo) : 1;
    // A held optional mount has no device and no decided share: the retry
    // loop attaches it once the sandbox runs, through the attach path
    // (optionalMounts.ts). A stop parked it; this boot makes it due now.
    // So is one that failed for good (the guest could not take it): booted
    // with, it would open the volume with no look at who has it since.
    const failedForGood = row.state === 'failed' && !isHeld(row);
    if (isHeld(row) || failedForGood) {
      // Parked by a stop, or lost with a host: pending again, due now. Sent
      // with the other mounts' re-points, not awaited one at a time: a stopped
      // Kortix box's optional drives are all held (prod 2026-11-04: 282 parked
      // optional mounts), and each awaited UPDATE was a round trip of its own
      // in every start's enqueue.
      const held = failedForGood || (row.state !== 'pending' && row.state !== 'failed')
        ? ex.update(volumeMounts).set({ state: 'pending', hostId, retryAt: new Date(), updatedAt: new Date() })
            .where(and(eq(volumeMounts.id, row.id), eq(volumeMounts.state, row.state), isNull(volumeMounts.unmountedAt)))
        : row.hostId !== hostId
          ? guardedMountUpdate(ex, row.id, [row.state as MountState], { hostId, updatedAt: new Date() })
          : null;
      if (held) {
        repoints.push(startQuery(held as unknown as PromiseLike<unknown>).then(() => {}));
        repoints[repoints.length - 1]!.catch(() => {});
      }
      continue;
    }
    // A detach in flight owns the row (its completion ends it): re-pointed
    // here, the detach was undone and the volume booted again.
    if (row.state === 'unmounting') continue;
    if (row.needsShared && vinfo?.fsType !== 'sharedfs') throw notShared(row.volumeId);
    if (row.shareEffective === 'node' && vinfo?.fsType === 'sharedfs') {
      // A shared volume: always a share, from this host's client mount.
      // Placement only picks hosts that report sharedfsV for a required one
      // (mountPlacement minSharedfsV); this is the backstop for a host that
      // stopped reporting it after placement.
      if (hostSharedfsV(await hostMetadata(ex, hostId)) < 1) {
        if (row.required !== false) throw new VolConflict(503, 'sharedfs_unavailable', `host ${hostId} does not run the shared-volume client`, { volume: row.volumeId, retry_after: 5 });
        // Optional: the boot goes on without it, and its row says that no host has it (driveToShared.ts deviceless).
        repoints.push(startQuery(guardedMountUpdate(ex, row.id, [row.state as MountState], { state: 'parked', hostId: null, updatedAt: new Date() },
          { generation: Number(row.generation) }) as PromiseLike<MountRow[]>).then(() => {}));
        repoints[repoints.length - 1]!.catch(() => {});
        continue;
      }
      // Its state stays as it is (a parked row until the host reports it
      // mounted), but a boot on another host (a start re-placed from its
      // stop-snap) moves the row there: the host the row names is the one
      // issued the volume's credential (sharedfsAccess.ts) and the one whose
      // reports of it are taken. Left on the host it was stopped on, the new
      // host's client was refused at every hello and the boot gave up on the
      // mount after 90 s (prod 2026-11-27, two converted drives).
      if (row.hostId !== hostId) {
        repoints.push(startQuery(guardedMountUpdate(ex, row.id, [row.state as MountState], { hostId, updatedAt: new Date() },
          { generation: Number(row.generation) }) as PromiseLike<MountRow[]>).then(() => {}));
        repoints[repoints.length - 1]!.catch(() => {});
      }
      out.push(sharedfsBootEntry(row));
      continue;
    }
    if (row.shareEffective === 'node') {
      // A block row a retired node share left: private from here on, through
      // the private path below.
      const [updated] = await ex.update(volumeMounts).set({ shareEffective: 'private', replicaId: null, updatedAt: new Date() })
        .where(eq(volumeMounts.id, row.id)).returning() as MountRow[];
      if (!updated) continue;
      row = updated;
    }
    // An unflushed overlay lives on the host that has it. Only that host can
    // bring the mount back; anywhere else it stays unflushed until it drains.
    if (row.state === 'unflushed' && row.hostId !== hostId) {
      // Never boot without an exclusive mount's last writes (the start
      // refuses first: rootVolume.ts repointExclusiveMounts).
      if (row.exclusive) throw exclusiveUnsavedElsewhere(row);
      continue;
    }
    // A detach that left the mount unflushed: the user took it off; it only
    // drains now and is never mounted again.
    if (row.state === 'unflushed' && await detachRequested(row, ex)) continue;
    // Every private mount is a disk. One past the cap would fail the VM's
    // boot, so it waits parked (mounted at a later start that has room).
    if (privateDisks >= maxPrivate && row.state !== 'unflushed' && row.mountPath !== '/' && !row.exclusive) {
      await guardedMountUpdate(ex, row.id, [row.state as MountState], {
        state: 'parked', updatedAt: new Date(),
        error: `no room: the sandbox already has ${maxPrivate} private mounts`,
      }, { generation: Number(row.generation) });
      continue;
    }
    if (row.state === 'unflushed') {
      // Same host: reopen THAT generation, overlays and all (vold.Open on an
      // existing closed generation reattaches it). Opening generation+1 at
      // head instead would boot the guest without its own last writes, and
      // the old generation's retry would later merge them over newer edits.
      const ref = await unflushedReopenRef(row, ex);
      if (!ref) {
        console.warn(`[vol] mount ${row.id} is unflushed but none of its commits (${row.baseCommitId}, ${row.mountedCommitId}) resolves; left out of ${op}`);
        continue;
      }
      // Base and image agree: a generation vold has to recreate diffs from
      // exactly what it boots on.
      const [updated] = await guardedMountUpdate(ex, row.id, ['unflushed'], { state: 'pending', baseCommitId: ref.commitId, error: null, updatedAt: new Date() },
        { hostId, generation: Number(row.generation) }) as MountRow[];
      if (!updated) continue; // moved since it was read: no longer this boot's to reopen
      const vm = volMountPayload(updated, ref, volV, mode, format, vinfo?.durability, vinfo?.fork);
      const fb = await headRefFor(updated, ex);
      if (fb) {
        vm.reopen = true;
        vm.fallback = volMountPayload({ ...updated, generation: updated.generation + 1, baseCommitId: fb.base }, fb.ref, volV, mode, format, vinfo?.durability, vinfo?.fork);
      }
      out.push(vm); privateDisks++;
      continue;
    }
    // A sandbox.create also cold-boots a sandbox that already ran: a root-volume
    // start or resume (sandboxes.ts startRootVolumeSandbox) and a failed boot's
    // retry on another host. A fresh create's rows, and the root disk and
    // exclusive mounts such a start re-pointed (rootVolume.ts repointRootMount),
    // are pending on this host and open as written. Any other row (a mount a
    // stop parked, or a failed boot's rows on its last host) is re-pointed at
    // head below, like a start: opened as written it booted the commit of the
    // sandbox's first boot, on its last host's row, behind every save since.
    if (op === 'sandbox.create' && row.state === 'pending' && row.hostId === hostId) {
      // A create's mount opens at the head it was prepared on, almost always
      // still the head read above with the volume: a read per mount here was
      // a round trip each, one after another, inside the create's transaction.
      const c = !row.mountedCommitId ? null
        : vinfo?.head?.id === row.mountedCommitId ? vinfo.head : await commitById(row.mountedCommitId, ex);
      if (!c) continue;
      const ref = row.subPath ? (subimages.get(subimageKey3(row.volumeId, c.id, row.subPath)) ?? await subimageOf(row.volumeId, c.id, row.subPath, ex)) : refOf(c);
      if (ref) { out.push(withReplay(volMountPayload(row, ref, volV, mode, format, vinfo?.durability, vinfo?.fork), row, c)); privateDisks++; }
      continue;
    }
    const at = await headRefFor(row, ex, vinfo, subimages);
    if (!at) {
      // A sub_path mount with no image to boot on (its head's is not built and
      // its last one has aged out): held, not silently left out. The box
      // starts, and the retry loop derives the image and attaches the mount.
      if (row.subPath) {
        repoints.push(startQuery(guardedMountUpdate(ex, row.id, [row.state as MountState], {
          state: 'pending', hostId, retryAt: new Date(), errorCode: 'sub_path_deriving',
          error: 'the sub_path image of this folder is being derived; the mount attaches when it is ready', updatedAt: new Date(),
        }, { generation: Number(row.generation) }) as PromiseLike<MountRow[]>).then(() => {}));
        repoints[repoints.length - 1]!.catch(() => {});
      }
      continue;
    }
    // Each mount's re-point goes out now and is answered with the others': the
    // rows are independent, and the payload keeps the mounts' order (its slot).
    const slot = out.length;
    out.push(null as unknown as VolMount);
    privateDisks++;
    // Caught here only so a throw later in this loop leaves no unhandled
    // rejection behind; Promise.all below still reports the failure.
    // Only the row as read (state and generation): one a detach, stop or
    // report moved since is no longer this boot's to re-point, and is left out.
    repoints.push(startQuery(guardedMountUpdate(ex, row.id, [row.state as MountState], {
      ...keepGivenOnRepoint(), state: 'pending', hostId, generation: sql`${volumeMounts.generation} + 1`, baseCommitId: at.base,
      mountedCommitId: at.ref.commitId, subCurrentCommitId: clearSubCurrent(at.ref.commitId), error: null, updatedAt: new Date(),
    }, { generation: Number(row.generation) }) as PromiseLike<MountRow[]>).then(([updated]) => {
      if (updated) out[slot] = withReplay(volMountPayload(updated, at.ref, volV, mode, format, vinfo?.durability, vinfo?.fork), updated, vinfo?.head);
    }));
    repoints[repoints.length - 1]!.catch(() => {});
  }
  await Promise.all(repoints);
  // A slot whose row moved before its re-point landed has no mount.
  for (let i = out.length - 1; i >= 0; i--) if (!out[i]) out.splice(i, 1);
  await recordOpenedDurability(ex, out, rows);
  const sbx = sbxRow;
  if (sbx) {
    for (const m of out) {
      if (!('root' in m) || !m.root) continue;
      m.deviceBytes = rootDeviceBytes(sbx.org_id, Number(sbx.disk_gb));
      if (m.fallback) m.fallback.deviceBytes = m.deviceBytes;
    }
  }
  return { volMounts: out, hasRw };
}

const GIB = 1024 ** 3;

/** An exclusive mount whose last session's writes are on another host's overlay. */
function exclusiveUnsavedElsewhere(row: { id: string; hostId: string | null; dirtyBytes: number | null }): VolConflict {
  return new VolConflict(409, 'exclusive_volume_flushing',
    `the last session's writes to exclusive mount ${row.id} are still being saved on host ${row.hostId ?? 'unknown'}; retry shortly`,
    { retry_after: 5, mount_id: row.id, host_id: row.hostId, dirty_bytes: Number(row.dirtyBytes ?? 0) });
}

/**
 * The device a root disk boots on: its sandbox's plan cap for a root disk
 * (rootDiskCapGb), or its disk_gb when that is bigger. The filesystem stays
 * at disk_gb and grows live into the rest (diskGrow.ts): a ublk device cannot
 * change size while it runs on the hosts' kernel. The extra space is holes,
 * so it costs no storage, and the device never shrinks below the image.
 */
function rootDeviceBytes(orgId: string, diskGb: number): number {
  return Math.max(rootDiskCapGb(orgId), Number.isFinite(diskGb) ? diskGb : 0) * GIB;
}

/**
 * The SET values that keep what the outgoing generation was given when a
 * re-point moves the row to a new generation at head. The re-point writes
 * mounted/base before any host has the new generation, and a memory resume
 * runs the old one (the snapshot's generation and commit) until its mounted
 * report lands; a commit of that old generation is judged against these
 * (commits.ts givenBase), never against a head it never saw. A row still
 * pending describes a generation no host confirmed: the values kept from
 * before it stay.
 */
export function keepGivenOnRepoint() {
  const keep = (was: SQLWrapper, now: SQLWrapper) => sql`CASE WHEN ${volumeMounts.state} = 'pending' THEN ${was} ELSE ${now} END`;
  return {
    prevGeneration: keep(volumeMounts.prevGeneration, volumeMounts.generation),
    prevMountedCommitId: keep(volumeMounts.prevMountedCommitId, volumeMounts.mountedCommitId),
    prevBaseCommitId: keep(volumeMounts.prevBaseCommitId, volumeMounts.baseCommitId),
    // What the outgoing generation's host was handed (head reads, change-log
    // reads) goes with it: the new generation opens fresh at head, and holds
    // none of the log rows the old one read.
    prevSyncedHeadSeq: keep(volumeMounts.prevSyncedHeadSeq, volumeMounts.syncedHeadSeq),
    prevDriveLogReadSeq: keep(volumeMounts.prevDriveLogReadSeq, volumeMounts.driveLogReadSeq),
    syncedHeadSeq: keep(volumeMounts.syncedHeadSeq, sql`NULL`),
    driveLogReadSeq: keep(volumeMounts.driveLogReadSeq, sql`NULL`),
  };
}

/**
 * What a new generation of this mount opens at: the head (its derived image for
 * a sub_path mount), and the base it diffs against. `known` is the volume and
 * its head as bootReads read them; without it both are read here.
 */
async function headRefFor(row: MountRow, ex: Tx, known?: MountVolume, subimages?: SubimageMap): Promise<{ ref: CommitRef; base: string } | null> {
  if (row.pinnedCommitId) return pinnedRefFor(row, ex);
  const headCommitId = known ? known.headCommitId
    : (await ex.select({ headCommitId: volumes.headCommitId }).from(volumes).where(eq(volumes.id, row.volumeId)).limit(1))[0]?.headCommitId;
  if (!headCommitId) return null;
  const head = known ? known.head : await commitById(headCommitId, ex);
  if (!head) return null;
  if (!row.subPath) return { ref: refOf(head), base: head.id };
  const derived = subimages?.get(subimageKey3(row.volumeId, head.id, row.subPath)) ?? await subimageOf(row.volumeId, head.id, row.subPath, ex);
  if (derived) return { ref: derived, base: head.id };
  // The head's derived image is not built yet: boot on the last one this
  // mount served and let a pull catch up. Deriving it here would put a
  // gateway round trip inside the boot.
  if (!row.mountedCommitId) return null;
  const last = subimages?.get(subimageKey3(row.volumeId, row.mountedCommitId, row.subPath)) ?? await subimageOf(row.volumeId, row.mountedCommitId, row.subPath, ex);
  return last ? { ref: last, base: row.mountedCommitId } : null;
}

/**
 * Build the sub_path images a start's required mounts have nothing to boot on
 * (no image at the head, none at the commit each last served), and wait for
 * them, bounded, so the sandbox is not reported running without its mount: a
 * guest's writes to the empty path would be hidden when it attached. Past the
 * bound the boot holds the mount (state pending, sub_path_deriving) and the
 * retry loop attaches it. Never throws: a start is not refused for an image.
 */
export async function settleBootImages(sandboxId: string, waitMs = 50_000, opening?: readonly BootImageMount[]): Promise<void> {
  // Undefined retains the standalone caller's fresh read. An empty opening is
  // a real answer (no required unpinned folder mounts), not a cache miss.
  const rows = opening ?? await db.select(bootImageMountColumns)
    .from(volumeMounts).where(bootImageMountWhere(sandboxId));
  await Promise.all(rows.map(async (m) => {
    try {
      const vol = await resolveVolume(m.orgId, m.volumeId);
      const head = vol?.headCommitId ? await commitById(vol.headCommitId) : null;
      if (!vol || !head || await subimageOf(vol.id, head.id, m.subPath)) return;
      if (m.mountedCommitId && await subimageOf(vol.id, m.mountedCommitId, m.subPath)) return;
      await ensureSubimage(vol, head, m.subPath, waitMs);
    } catch (e) {
      console.warn(`[vol] start of ${sandboxId}: the image of /${m.subPath} is not ready: ${(e as Error)?.message ?? e}`);
    }
  }));
}

/** A pinned mount's image: its own commit (the derived image for a sub_path mount), never the head. */
export async function pinnedRefFor(row: MountRow, ex: Tx = db): Promise<{ ref: CommitRef; base: string } | null> {
  const c = row.pinnedCommitId ? await commitById(row.pinnedCommitId, ex) : null;
  if (!c || c.volumeId !== row.volumeId || c.purgedAt) return null;
  if (!row.subPath) return { ref: refOf(c), base: c.id };
  const derived = await subimageOf(row.volumeId, c.id, row.subPath, ex);
  return derived ? { ref: derived, base: c.id } : null;
}

/**
 * The image an unflushed generation is reopened at. vold ignores it while it
 * still holds the generation (the overlays come back as they were); it only
 * matters when vold drained and retired that generation before its
 * `unmounted` report reached us (a CP swap, a lost report), and vold then
 * creates the generation afresh from this ref. So it must be the latest state
 * the generation made durable: its base, which every commit it lands (and
 * every pull) moves forward. The commit it originally opened at would boot
 * the guest without its own last session, and its next diffs from that stale
 * view would overwrite newer files on the head.
 */
export async function unflushedReopenRef(row: MountRow, ex: Tx = db): Promise<CommitRef | null> {
  for (const id of [row.baseCommitId, row.lastCommitId, row.mountedCommitId]) {
    if (!id) continue;
    const c = await commitById(id, ex);
    if (!c || c.volumeId !== row.volumeId || c.purgedAt) continue;
    // A sub_path mount's own side commit is already the derived image.
    if (c.subPath) return { ...refOf(c), subPath: c.subPath };
    if (!row.subPath) return refOf(c);
    const derived = await subimageOf(row.volumeId, c.id, row.subPath, ex);
    if (derived) return derived;
    // A sub_path side commit recorded before volume_commits.sub_path: the
    // mount's own commit, so its image is the derived one.
    if (!c.onHead && c.mountId === row.id) return { ...refOf(c), subPath: row.subPath };
  }
  return null;
}

// ── clone and fork ────────────────────────────────────────────────────────

/**
 * A clone or fork restores the source's memory image, and that image holds
 * the guest's in-memory ext4 state (page cache, inodes, journal position) for
 * every mounted volume at the moment of the snapshot. No block device can
 * match it afterwards: the source's own device is live (two guests on one
 * device), and the committed head is some other point in time. Either way
 * the clone's kernel would read a filesystem that disagrees with its caches
 * and could commit the damage back to the shared volume. So a sandbox with
 * live mounts is not cloned from memory; detach first, then clone and attach.
 * Returns the blocking mounts, or [] when there are none.
 */
export async function mountsBlockingMemoryClone(sourceSandboxId: string): Promise<Array<ReturnType<typeof serializeMount>>> {
  // The common case is a source without mounts: one narrow probe, then out.
  const probe = await db.execute(sql`
    SELECT id AS mount_id FROM volume_mounts WHERE sandbox_id = ${sourceSandboxId} AND unmounted_at IS NULL AND retry_at IS NULL LIMIT 1
  `) as Array<{ mount_id?: string }>;
  if (!probe.some((r) => typeof r?.mount_id === 'string')) return [];
  // A held optional mount has no device the memory image could disagree with.
  return (await sandboxMounts(sourceSandboxId)).filter((m) => !(m.required === false && m.retry_at !== null) && m.state !== 'failed');
}

// ── projections and lookups ───────────────────────────────────────────────

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/**
 * The level a write through a mount is acknowledged at. `commit`: a write
 * survives the loss of its host once the commit that carries it is in object
 * storage, not when the guest's fsync returns. `peer`: an acknowledged fsync
 * is also off the host (vold flushdur.go). The control plane never sends
 * `node`. A mount runs `peer` only when volMountPayload sends it
 * (fsyncMount): its volume's durability is `fsync`, it is the volume's single
 * writer (a root disk or an exclusive mount) and its host keeps flush chains.
 * Reads name the level so a caller never assumes more than it has.
 */
type MountDurability = 'commit' | 'node' | 'peer';
/**
 * Why a mount of an `fsync` volume runs `commit`. read_only: it writes
 * nothing. sub_path: a folder mount is never the volume's single writer.
 * shared_mount: a private or node-shared mount, one of possibly many writers
 * whose commits are merged; a start replays the flush chain over the
 * mount's own previous generation, which only a writer whose commits
 * fast-forward the head can lay back (withReplay). no_host / host_too_old:
 * its host is unknown, or below VOL_V_FSYNC. restart_pending: it would get
 * `peer` now, but it was opened before the volume asked for `fsync`; its next
 * start gives it `peer`.
 */
type DurabilityFallback = 'read_only' | 'sub_path' | 'shared_mount' | 'no_host' | 'host_too_old' | 'restart_pending';
type MountDurabilityInputs = { durability?: string | null; syncMode?: string | null; hostVolV?: number | null };

/**
 * The level a mount runs at: what the control plane sent its current
 * generation (opened_durability, stamped by recordOpenedDurability), never
 * the volume's setting, which reaches a running mount only at its next
 * start. With the reason, when its volume asks for `fsync`, that it runs
 * `commit`: the rule volMountPayload applies at a start (fsyncMount), or
 * restart_pending when that rule would give it `peer` now.
 */
function mountDurability(m: Pick<MountRow, 'mountPath' | 'readOnly' | 'subPath' | 'exclusive' | 'shareEffective' | 'hostId' | 'openedDurability'>, v: MountDurabilityInputs): { durability: MountDurability; reason: DurabilityFallback | null } {
  if (m.openedDurability === 'peer') return { durability: 'peer', reason: null };
  if (v.durability !== 'fsync') return { durability: 'commit', reason: null };
  const node = m.shareEffective === 'node';
  if (!node && fsyncMount(m, v.syncMode, v.durability, Number(v.hostVolV ?? 0))) return { durability: 'commit', reason: 'restart_pending' };
  const reason: DurabilityFallback = m.readOnly ? 'read_only' : m.subPath ? 'sub_path'
    : node || !singleWriterMount(m, v.syncMode) ? 'shared_mount' : !m.hostId ? 'no_host' : 'host_too_old';
  return { durability: 'commit', reason };
}

/**
 * Stamps each private mount a boot sends with the level sent to it
 * (volume_mounts.opened_durability), guarded on the generation sent so a row
 * a later boot re-pointed is left to that boot. Only a row whose stamp
 * changes is written: a mount of an `async` volume, which never ran `peer`,
 * costs no statement.
 */
async function recordOpenedDurability(ex: Tx, sent: Array<VolMount | VolSharedfsMount>, rows: ReadonlyArray<Pick<MountRow, 'id' | 'openedDurability'>>): Promise<void> {
  const had = new Map(rows.map((r) => [r.id, r.openedDurability ?? null]));
  const changed: Array<{ id: string; generation: number; level: string | null }> = [];
  for (const vm of sent) {
    if (!vm.mountId) continue;
    const level = 'policy' in vm && vm.policy.durability === 'peer' ? 'peer' : null;
    if ((had.get(vm.mountId) ?? null) !== level) changed.push({ id: vm.mountId, generation: vm.generation, level });
  }
  if (!changed.length) return;
  const values = sql.join(changed.map((c) => sql`(${c.id}::text, ${c.generation}::int, ${c.level}::text)`), sql`, `);
  await ex.execute(sql`UPDATE volume_mounts m SET opened_durability = v.level
    FROM (VALUES ${values}) AS v(id, generation, level)
    WHERE m.id = v.id AND m.generation = v.generation`);
}

/**
 * What a volume's durability gets on its live writable mounts, for the
 * volume's own reads (GET and PATCH /v1/volumes/{v}): `fsync` when every one
 * runs `peer`; `async`, with the first such mount's reason, when any runs
 * `commit`; for an `fsync` volume with none, null with `not_mounted`. It is
 * what the mounts run now: after a change to the setting, the level they
 * were opened with until each restarts.
 */
export async function volumeDurabilityEffective(vol: Pick<VolumeRecord, 'id' | 'durability' | 'syncMode'>, ex: Tx = db): Promise<VolumeDurabilityEffective> {
  const [r] = await ex.execute(sql`SELECT ${durabilityMountsSql(sql`${vol.id}`)} AS m`) as Array<{ m: unknown }>;
  return durabilityEffectiveOf(vol, r?.m);
}

export type VolumeDurabilityEffective = { durability_effective: 'async' | 'fsync' | null; durability_fallback_reason: DurabilityFallback | 'not_mounted' | null };
type DurabilityMount = Pick<MountRow, 'mountPath' | 'readOnly' | 'subPath' | 'exclusive' | 'shareEffective' | 'hostId' | 'openedDurability'> & { hostVolV: number | null };

/**
 * The live writable mounts of the volume `volumeId` names, with what
 * volumeDurabilityEffective reads of each and of its host, as one json array
 * (a column of an outer query may be the id: vol/volumeView.ts).
 */
export function durabilityMountsSql(volumeId: SQL): SQL {
  return sql`(SELECT COALESCE(json_agg(json_build_object(
                 'mountPath', m.mount_path, 'readOnly', m.read_only, 'subPath', m.sub_path, 'exclusive', m.exclusive,
                 'shareEffective', m.share_effective, 'hostId', m.host_id, 'openedDurability', m.opened_durability,
                 'hostVolV', h.vol_v)), '[]'::json)
                FROM volume_mounts m LEFT JOIN hosts h ON h.id = m.host_id
               WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND m.read_only = false)`;
}

/** volumeDurabilityEffective from what durabilityMountsSql read (the json, or its text). */
export function durabilityEffectiveOf(vol: Pick<VolumeRecord, 'durability' | 'syncMode'>, raw: unknown): VolumeDurabilityEffective {
  const rows = (typeof raw === 'string' ? JSON.parse(raw) : raw ?? []) as DurabilityMount[];
  if (!rows.length) {
    return (vol.durability ?? 'async') === 'fsync' ? { durability_effective: null, durability_fallback_reason: 'not_mounted' } : { durability_effective: 'async', durability_fallback_reason: null };
  }
  for (const r of rows) {
    const d = mountDurability(r, { durability: vol.durability, syncMode: vol.syncMode, hostVolV: r.hostVolV });
    if (d.durability !== 'peer') return { durability_effective: 'async', durability_fallback_reason: d.reason };
  }
  return { durability_effective: 'fsync', durability_fallback_reason: null };
}

/**
 * Which of these mounts are stale: the volume's head holds a commit after the
 * one the mount shows that the mount did not write. Its own fast commits and
 * a merge of only its own side commits are not news to it (the platform
 * leaves mounted_commit_id on the attach commit across fast commits, and a
 * merge brings the mount to the merged head in place). What it shows is the
 * latest of mounted_commit_id, sub_current_commit_id (a sub_path mount whose
 * subtree no later change reached) and the head commit its own last commit
 * shows (staleSql.ts ownShownJoin), which keeps the walk short for a busy
 * writer that never moves mounted_commit_id. A mount pinned to a ref, a
 * node-shared mount (it shows the host's live replica) and an ended mount are
 * never stale. A mounted commit the head chain does not hold is not provably
 * current, so it reads as stale.
 *
 * One query looks at the first STALE_PROBE head commits after what each
 * mount shows, which settles nearly every mount; only a mount with that many
 * of its own commits there and no news among them is walked to the head.
 */
export async function staleMountIds(rows: MountRow[], ex: Tx = db): Promise<Set<string>> {
  const probe = await staleProbe(staleCandidates(rows), ex);
  if (probe.open.length) for (const id of await staleWalk(probe.open, ex)) probe.stale.add(id);
  return probe.stale;
}

/** The mounts staleMountIds asks the database about; the rest are never stale. */
function staleCandidates(rows: MountRow[]): string[] {
  return rows.filter((m) => !m.unmountedAt && !m.pinnedCommitId && m.shareEffective !== 'node' && m.mountedCommitId).map((m) => m.id);
}

/** How many head commits after what a mount shows staleProbe looks at. */
const STALE_PROBE = 64;

/**
 * The first STALE_PROBE head commits after what each mount shows: news among
 * them is stale, fewer than that and none is not stale, and a full window of
 * the mount's own commits leaves it open for staleWalk.
 */
async function staleProbe(ids: string[], ex: Tx): Promise<{ stale: Set<string>; open: string[] }> {
  const stale = new Set<string>();
  const open: string[] = [];
  if (!ids.length) return { stale, open };
  const found = await ex.execute(sql`
    SELECT m.id, mc.seq IS NULL AS lost, p.n, p.news FROM volume_mounts m
      JOIN volumes v ON v.id = m.volume_id
      ${shownJoins}
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n, COALESCE(bool_or(w.news), false) AS news FROM (
          SELECT ${newsToMount} AS news FROM volume_commits c
           WHERE c.volume_id = m.volume_id AND c.on_head AND c.seq > ${shownSeq}
           ORDER BY c.seq LIMIT ${sql.raw(String(STALE_PROBE))}) w
      ) p ON true
     WHERE m.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
       AND v.head_commit_id IS DISTINCT FROM m.mounted_commit_id
       AND v.head_commit_id IS DISTINCT FROM m.sub_current_commit_id
  `) as Array<{ id: string; lost: boolean; n: number; news: boolean }>;
  for (const r of found) {
    if (r.lost || r.news) stale.add(r.id);
    else if (Number(r.n) >= STALE_PROBE) open.push(r.id);
  }
  return { stale, open };
}

/** The mounts (left open by staleProbe) with news anywhere after what they show. */
async function staleWalk(ids: string[], ex: Tx): Promise<string[]> {
  const found = await ex.execute(sql`
    SELECT m.id FROM volume_mounts m
      ${shownJoins}
     WHERE m.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
       AND EXISTS (
         SELECT 1 FROM volume_commits c
          WHERE c.volume_id = m.volume_id AND c.on_head AND c.seq > ${shownSeq} AND ${newsToMount})
  `) as Array<{ id: string }>;
  return found.map((r) => r.id);
}

/**
 * staleMountIds for a mount read. Every sandbox and volume read carries it
 * (GET /v1/sandboxes/:id, fork and clone among them). The probe is one
 * bounded statement; the walk a mount left open can run long, so it runs
 * capped at 2 s and must not hold the read, or its pool connection, for the
 * whole statement_timeout. A lookup that fails or runs past the cap reads as
 * not stale, with a warning, instead of failing the read: nothing acts on
 * `stale`, it only tells a caller a pull would bring news.
 */
async function staleForRead(rows: MountRow[]): Promise<Set<string>> {
  const ids = staleCandidates(rows);
  if (!ids.length) return new Set();
  let probe: { stale: Set<string>; open: string[] };
  try {
    probe = await staleProbe(ids, db);
  } catch (e) {
    console.warn(`[vol] stale lookup failed, mounts read as not stale (${ids.length} mount(s), first ${ids[0]}): ${(e as Error)?.message ?? e}`);
    return new Set();
  }
  if (!probe.open.length) return probe.stale;
  try {
    const walked = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      return staleWalk(probe.open, tx);
    });
    for (const id of walked) probe.stale.add(id);
  } catch (e) {
    console.warn(`[vol] stale walk failed, mounts read as not stale (${probe.open.length} mount(s), first ${probe.open[0]}): ${(e as Error)?.message ?? e}`);
  }
  return probe.stale;
}

export function serializeMount(m: MountRow, volumeName: string | null, stale = false, vol: MountDurabilityInputs = {}) {
  const dur = mountDurability(m, vol);
  return {
    id: m.id, sandbox_id: m.sandboxId, volume_id: m.volumeId, volume_name: volumeName, mount_path: m.mountPath,
    read_only: m.readOnly, subdir: m.subPath ? apiPath(m.subPath) : '/', state: m.state, generation: m.generation,
    base_commit_id: m.baseCommitId, mounted_commit_id: m.mountedCommitId, pinned_commit_id: m.pinnedCommitId ?? null, last_commit_id: m.lastCommitId,
    last_commit_at: iso(m.lastCommitAt), dirty_bytes: Number(m.dirtyBytes), unflushed: m.state === 'unflushed',
    error: mountOwnerError(m),
    share: requestedShare(m.shareRequested), share_effective: m.shareEffective === 'node' ? 'node' : 'private',
    share_fallback_reason: m.shareFallbackReason ?? null,
    stale, durability: dur.durability, durability_fallback_reason: dur.reason, exclusive: m.exclusive === true,
    ...holdFields(m),
    created_at: iso(m.createdAt),
  };
}

/**
 * The optional-mount fields of a mount (vol/mountHolds.ts). `required`;
 * `code`, the machine code of its last failure (null on a mount that never
 * failed); `retry_at`, when the control plane tries a held mount again (null:
 * not held, or failed until its head or cap changes); `attempts`; `bytes` and
 * `max_bytes` for sub_path_too_large.
 */
function holdFields(m: Pick<MountRow, 'required' | 'errorCode' | 'errorDetail' | 'retryAt' | 'attempts' | 'state'>) {
  const d = (m.errorDetail ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    required: m.required !== false, code: m.errorCode ?? null,
    retry_at: m.retryAt && m.state === 'pending' ? iso(m.retryAt) : null, attempts: Number(m.attempts ?? 0),
    bytes: num(d.bytes), max_bytes: num(d.max_bytes),
  };
}

/**
 * An optional mount whose volume did not resolve (volume_not_found,
 * volume_in_other_region): no row can name it, so the create response lists
 * it apart, in volume_mount_failures (OpenAPI VolumeMountFailure).
 */
export function serializeUnresolvedHold(h: HeldMount) {
  return {
    mount_path: h.spec.mountPath, volume: h.spec.volume, subdir: h.spec.subdir ? apiPath(h.spec.subdir) : '/', read_only: h.spec.readOnly,
    required: false as const, state: 'failed' as const, code: h.code, error: mountOwnerError({ error: h.error, errorCode: h.code }),
  };
}

function mountsWithNamesQuery(ex: Tx, where: any) {
  return ex.select({ m: volumeMounts, name: volumes.name, headCommitId: volumes.headCommitId, durability: volumes.durability, syncMode: volumes.syncMode, hostVolV: hosts.volV })
    .from(volumeMounts).innerJoin(volumes, eq(volumes.id, volumeMounts.volumeId)).leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
    .where(where).orderBy(volumeMounts.createdAt);
}

type NamedMountRow = { m: MountRow; name: string; headCommitId: string | null } & MountDurabilityInputs;

/** Live response rows at the completion's guarded UPDATE snapshot. No separate read flight. */
export function sandboxMountsEventProjection(sandboxId: string): SQL<unknown> {
  return sql`(SELECT coalesce(json_agg(json_build_object(
    'm', to_jsonb(cm), 'name', cv.name, 'headCommitId', cv.head_commit_id,
    'durability', cv.durability, 'syncMode', cv.sync_mode, 'hostVolV', ch.vol_v
  ) ORDER BY cm.created_at), '[]'::json)
    FROM volume_mounts cm JOIN volumes cv ON cv.id = cm.volume_id
    LEFT JOIN hosts ch ON ch.id = cm.host_id
    WHERE cm.sandbox_id = ${sandboxId} AND cm.unmounted_at IS NULL)`;
}

/** JSON bypasses drizzle's nested row mapper; use each column's normal decoder. */
export function sandboxMountsFromEvent(value: unknown): ReturnType<typeof sandboxMounts> {
  const rows = json<Array<Omit<NamedMountRow, 'm'> & { m: Record<string, unknown> }>>(value);
  if (!Array.isArray(rows)) return Promise.reject(new Error('invalid committed mounts projection'));
  return serializeNamedMountRows(rows.map(r => ({ ...r, m: rowFromJson<MountRow>(volumeMounts, r.m) })));
}

/** The shared live projection's rows, including the usual bounded stale lookup. */
export async function serializeNamedMountRows(rows: NamedMountRow[]): Promise<Array<ReturnType<typeof serializeMount>>> {
  // The joined read already proves these mounts current at its snapshot (the
  // same head exclusions staleProbe uses). Do not spend another round trip on
  // fresh attaches. Unknown/different heads still take the bounded probe/walk;
  // this is only the advisory response field, never a write/merge decision.
  const stale = await staleForRead(rows.filter(({ m, headCommitId }) => !headCommitId
    || (headCommitId !== m.mountedCommitId && headCommitId !== m.subCurrentCommitId)).map((r) => r.m));
  return rows.map((r) => serializeMount(r.m, r.name, stale.has(r.m.id), r));
}

/** One mount's mountsWithNames row, unserialized, for a caller's batch (vol/hostApi.ts mountLandedStatements). */
export function namedMountQuery(ex: Tx, mountId: string) {
  return mountsWithNamesQuery(ex, eq(volumeMounts.id, mountId));
}

export type { NamedMountRow };

// The mount row a completion read in its own commit, keyed by the committed
// command row it hands its waiters (notifyCommand): the attach waiting on
// that command answers with it instead of reading it back. Weak: nothing is
// kept once the waiters have the command row.
const landedMounts = new WeakMap<object, NamedMountRow>();

/** Hand `row`, read in the commit that finalized `cmdRow`, to the attach waiting on that command. */
export function handLandedMount(cmdRow: object, row: NamedMountRow): void {
  landedMounts.set(cmdRow, row);
}

/** The attach's response row for mount `mountId`, when the completion that delivered `cmdRow` handed it over. */
export async function landedMountOf(cmdRow: object, mountId: string): Promise<ReturnType<typeof serializeMount> | undefined> {
  const row = landedMounts.get(cmdRow);
  if (!row || row.m.id !== mountId) return undefined;
  return (await serializeNamedMountRows([row]))[0];
}

export async function mountsWithNames(where: any): Promise<Array<ReturnType<typeof serializeMount>>> {
  return serializeNamedMountRows(await mountsWithNamesQuery(db, where));
}

/** The same live joined read as GET, executable after COMMIT on its owned checkout. */
export function sandboxMountsQuery(ex: Tx, sandboxId: string, orgId?: string) {
  return mountsWithNamesQuery(ex, and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
    orgId ? eq(volumeMounts.orgId, orgId) : undefined));
}

/** Live mounts of a sandbox, for the sandbox response's `volume_mounts`. */
export async function sandboxMounts(sandboxId: string, orgId?: string) {
  return serializeNamedMountRows(await sandboxMountsQuery(db, sandboxId, orgId));
}

/** `{mount}` in a URL: a mount id, or an absolute mount path (URL-decoded by the router). */
export async function findSandboxMount(sandboxId: string, mount: string): Promise<MountRow | null> {
  const byId = mount.startsWith('vm_');
  const [row] = await db.select().from(volumeMounts).where(and(
    eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
    byId ? eq(volumeMounts.id, mount) : eq(volumeMounts.mountPath, mount),
  )).limit(1);
  return row ?? null;
}

// ── guest capability ──────────────────────────────────────────────────────

/** The in-VM agent capability that serves vol_mount (contract section 9). */
export const GUEST_VOL_CAP = 'vol1';
/** This VM's image starts its program once the volumes named in PT_APP_AFTER are mounted (invm-agent volwait.go). */
export const GUEST_AWAIT_CAP = 'vol1.await';

/**
 * How long an observation that a template's guest lacks 'vol1' is believed.
 * After it the template is unknown again: the next sandbox with a volume
 * boots, and the host mounts it or fails that boot outright, which records
 * the answer afresh. A false negative (an agent that failed its caps probe
 * for another reason) therefore heals by itself; a positive is kept until a
 * newer observation replaces it.
 */
export const GUEST_CAPS_NEGATIVE_TTL_MS = 60 * 60_000;

/**
 * Can sandboxes of this template mount volumes? true / false from the last
 * trusted observation of its guest's caps, null while unknown (never seen, or
 * a negative that has expired). The in-VM agent is baked into the template's
 * rootfs, so a template built before volumes shipped answers 'unknown op' to
 * vol_mount: its sandbox would run with the volume never mounted and its
 * writes landing on the rootfs.
 */
export function volumeSupportFromCaps(caps: unknown, observedAt?: Date | string | null, now = Date.now()): boolean | null {
  if (!Array.isArray(caps)) return null;
  if (caps.includes(GUEST_VOL_CAP)) return true;
  const at = observedAt ? new Date(observedAt).getTime() : NaN;
  if (!Number.isFinite(at) || now - at > GUEST_CAPS_NEGATIVE_TTL_MS) return null;
  return false;
}

export async function templateVolumeSupport(templateId: string | null | undefined): Promise<boolean | null> {
  if (!templateId) return null;
  const [t] = await db.select({ caps: templates.guestCaps, at: templates.guestCapsAt }).from(templates).where(eq(templates.id, templateId)).limit(1);
  return volumeSupportFromCaps(t?.caps, t?.at);
}

/**
 * Which completed commands say something true about a TEMPLATE's guest.
 * Only a boot of the template's own bytes does: a sandbox's first boot
 * (sandbox.create, whose rootfs is a fresh copy of the template's) or the
 * template's build. Every later boot (start, restore_from_backup,
 * resize_boot) and every hot mount runs the sandbox's own writable rootfs,
 * where a tenant can replace the agent binary; taking those as evidence let
 * one tenant mark a shared template unusable with volumes for every org.
 */
export function capsEvidenceTemplate(cmd: { op: string; sandboxId: string | null; payload: unknown }): { sandboxId: string } | { templateId: string } | null {
  if (cmd.op === 'sandbox.create' && cmd.sandboxId) return { sandboxId: cmd.sandboxId };
  const p = (cmd.payload ?? {}) as Record<string, unknown>;
  if (cmd.op.startsWith('template.build') && typeof p.templateId === 'string' && p.templateId) return { templateId: p.templateId };
  return null;
}

/** Positives are rewritten at most daily, negatives when half their TTL is gone: a create is a hot path. */
const CAPS_REFRESH = { positive: '1 day', negative: `${Math.floor(GUEST_CAPS_NEGATIVE_TTL_MS / 2000)} seconds` } as const;

/** Record a trusted observation of a template's guest caps (newest wins). */
export async function recordGuestCaps(templateId: string, caps: unknown): Promise<void> {
  if (!Array.isArray(caps) || caps.some((c) => typeof c !== 'string') || caps.length > 64) return;
  const clean = [...new Set(caps as string[])].map((c) => c.slice(0, 64)).sort();
  const refresh = clean.includes(GUEST_VOL_CAP) ? CAPS_REFRESH.positive : CAPS_REFRESH.negative;
  await dbGlobal.update(templates).set({ guestCaps: clean, guestCapsAt: new Date() })
    .where(and(eq(templates.id, templateId), sql`(${templates.guestCaps} IS DISTINCT FROM ${JSON.stringify(clean)}::jsonb
      OR ${templates.guestCapsAt} IS NULL OR ${templates.guestCapsAt} < now() - ${refresh}::interval)`));
}

export async function recordSandboxGuestCaps(sandboxId: string, caps: unknown): Promise<void> {
  const [sbx] = await db.select({ templateId: sandboxes.templateId }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (sbx?.templateId) await recordGuestCaps(sbx.templateId, caps);
}

/** Admin: forget what was observed, so the next boot observes it again. */
export async function resetGuestCaps(templateId: string): Promise<boolean> {
  const rows = await dbGlobal.update(templates).set({ guestCaps: null, guestCapsAt: null }).where(eq(templates.id, templateId)).returning({ id: templates.id });
  return rows.length > 0;
}

/** Can this host take a mount of this volume right now? */
export async function hostCanMount(hostId: string, fingerprint: string | null): Promise<boolean> {
  return hostMountsWith(await hostVolFacts(hostId), fingerprint);
}

/** What hostCanMount reads of a host, read once by a caller that also needs its volV. */
type HostVolFacts = { volV: number; fp: string | null; sharedfsV?: number } | null;
export async function hostVolFacts(hostId: string): Promise<HostVolFacts> {
  // Only metadata's sharedfsV, never the whole (large) metadata column.
  const [h] = await db.select({ volV: hosts.volV, fp: hosts.volConfigFingerprint, sharedfsV: sql<string | null>`${hosts.metadata}->>'sharedfsV'` }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  return h ? { volV: Number(h.volV ?? 0), fp: h.fp ?? null, sharedfsV: hostSharedfsV({ metadata: { sharedfsV: h.sharedfsV } }) } : null;
}
/** The host serves shared volumes (heartbeat sharedfsV, as placement's volGate reads it). */
export function hostServesSharedfs(h: HostVolFacts): boolean {
  return !!h && (h.sharedfsV ?? 0) >= SHAREDFS_HOST_V;
}
export function hostMountsWith(h: HostVolFacts, fingerprint: string | null): boolean {
  return !!h && h.volV >= 1 && (!fingerprint || h.fp === fingerprint);
}

// ── life cycle ────────────────────────────────────────────────────────────

/**
 * A sandbox changed state on its host. Stopped/paused/archived: every attached
 * mount parks (its final commit ran on the host; a failed one was reported
 * unflushed and stays so). Deleted: mounts end, except unflushed ones, which
 * the host keeps flushing as orphans and reports unmounted when done.
 * failed-start: pending mounts park so the next start remounts them.
 */
export async function onSandboxState(sandboxId: string, state: string): Promise<void> {
  const now = new Date();
  let changed: Array<{ id: string; volumeId: string }> = [];
  if (state === 'stopped' || state === 'paused' || state === 'archived' || state === 'failed-start') {
    changed = await db.update(volumeMounts).set({ state: 'parked', updatedAt: now })
      .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
        inArray(volumeMounts.state, ['pending', 'mounted', 'pulling', 'unmounting'])))
      .returning({ id: volumeMounts.id, volumeId: volumeMounts.volumeId });
  } else if (state === 'deleted') {
    changed = await db.update(volumeMounts).set({ state: 'unmounted', unmountedAt: now, updatedAt: now })
      .where(and(eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
        notInArray(volumeMounts.state, ['unflushed'])))
      .returning({ id: volumeMounts.id, volumeId: volumeMounts.volumeId });
    reapOwnedNow(changed.map((r) => r.volumeId));
  }
  // A drive mount reports itself mounted while the sandbox is still
  // starting, so that report's catch-up finds no running sandbox and the
  // head moves it missed while stopped waited for the minute reconcile.
  if (state === 'running') await import('./driveSync').then((d) => d.scheduleSandboxSync(sandboxId));
  for (const r of changed) notifyVol(mountKey(r.id));
  // A mount waiting on this writer to leave (waitForDepartingWriters) looks again.
  const left = [...new Set(changed.map((r) => r.volumeId))];
  for (const v of left) notifyVol(headKey(v));
  // A stop still has a memory resume. Only deletion ends these mounts.
  if (state === 'deleted' && left.length) {
    void import('./convertSyncMode').then((c) => c.convertWhenQuiet(left))
      .catch((e: any) => console.warn(`[vol] sync mode on ${sandboxId} ${state}: ${e?.message ?? e}`));
  }
}

/** Sandbox states in which an archive has started or finished: its stop is long done, and no VM runs anywhere. */
const ARCHIVE_SANDBOX_STATES: readonly string[] = ['archiving', 'archived'];
/** Sandbox states with no VM and no start under way: a mount report cannot describe a running guest. */
const VMLESS_SANDBOX_STATES: readonly string[] = ['stopped', ...ARCHIVE_SANDBOX_STATES];

/**
 * The rows of archived sandboxes left in a state that says a device holds
 * them, parked as onSandboxState('archived') would have: an archived box has
 * no VM, and its next start re-points every row it holds (unmounted_at NULL)
 * at head, so a parked row is what an archived box's mount must be (closed,
 * the start would boot without the volume). They came from a stop's park
 * that never ran (its completion's follow-up is best-effort), a late mounted
 * report that revived a parked row, or a lost host that took its parked
 * rows to lost (markHostMountsLost did, before HOST_LOSABLE_STATES left
 * them). Read as live, they blocked a drive's move to a shared volume
 * (driveToShared fence: "mounts not settled") and showed in the volume's
 * health as a lost device (health.ts).
 *
 * Taken: a lost row (its device is gone by definition; the error stays as
 * the record of what was lost), and a device-held row with nothing unsaved
 * (dirty_bytes 0) that is neither a root disk nor an exclusive mount. Left: an
 * unflushed row (its host is still saving it), a held optional mount
 * (retry_at), and a root or exclusive row still marked device-held or
 * unsaved: a second generation must never open next to its device, and the
 * start asks its host first (rootVolume.ts settleStrandedRootMount,
 * settleStrandedExclusiveMounts). Only rows no report touched for
 * ARCHIVED_SETTLE, of a box archived at least that long.
 * The hand migration 2026-11-29-volume-mounts-archived-park.sql runs the same
 * statement once. Returns the rows parked.
 */
export const ARCHIVED_SETTLE = '10 minutes';
export function parkArchivedMountsSql(limit: number): SQL {
  return sql`
    WITH stray AS MATERIALIZED (
      SELECT m.id FROM volume_mounts m JOIN sandboxes s ON s.id = m.sandbox_id
       WHERE m.unmounted_at IS NULL AND s.state = 'archived' AND s.deleted_at IS NULL
         AND COALESCE(s.archived_at, s.stopped_at, 'epoch'::timestamptz) < now() - ${ARCHIVED_SETTLE}::interval
         AND m.updated_at < now() - ${ARCHIVED_SETTLE}::interval
         AND (m.state = 'lost'
           OR ((m.state IN ('mounted', 'pulling', 'unmounting') OR (m.state = 'pending' AND m.retry_at IS NULL))
               AND m.mount_path <> '/' AND NOT m.exclusive AND m.dirty_bytes = 0))
       ORDER BY m.id LIMIT ${limit}
       FOR NO KEY UPDATE OF m SKIP LOCKED)
    UPDATE volume_mounts m SET state = 'parked', updated_at = now()
      FROM stray WHERE m.id = stray.id AND m.unmounted_at IS NULL
    RETURNING m.id, m.volume_id AS "volumeId"`;
}

/** Parks the stray rows of archived sandboxes (parkArchivedMountsSql), in batches. */
export async function parkArchivedSandboxMounts(opts: { batch?: number; maxBatches?: number } = {}): Promise<number> {
  const batch = opts.batch ?? 1000;
  let parked = 0;
  for (let i = 0; i < (opts.maxBatches ?? 20); i++) {
    const rows = await db.execute(parkArchivedMountsSql(batch)) as Array<{ id: string; volumeId: string }>;
    parked += rows.length;
    for (const r of rows) notifyVol(mountKey(r.id));
    for (const v of new Set(rows.map((r) => r.volumeId))) notifyVol(headKey(v));
    if (rows.length < batch) break;
  }
  return parked;
}

/**
 * Delete the volumes among these that belonged to a sandbox now gone and that
 * nothing mounts any more (rootVolume.ts reapRootVolumes, the same checks and
 * the same delete as the minute reaper). In the background: the host's report
 * or completion that ended the mount does not wait on it, and a failure is
 * left to the minute reaper.
 */
function reapOwnedNow(volumeIds: string[]): void {
  const ids = [...new Set(volumeIds)];
  if (!ids.length) return;
  void import('./rootVolume').then((r) => r.reapRootVolumes({ volumeIds: ids }))
    .catch((e) => console.warn(`[rootvol] reap of ${ids.join(',')}: ${e?.message ?? e}`));
}

/**
 * The mounts a sandbox.delete's host closed unflushed (its completion's
 * volUnflushed): their overlays stay and keep committing through the merge
 * path. Marked before onSandboxState ends the sandbox's rows, so the fact
 * rides the completion, which the host resends until it lands, and not only
 * its one-shot mount report: with that report lost, the row ended with a stale
 * dirty_bytes and nothing pinned the base its data still drains against. A row
 * of another host or generation is a mount this close says nothing about.
 */
export async function markUnflushedOnDelete(hostId: string, sandboxId: string, list: unknown): Promise<void> {
  if (!Array.isArray(list)) return;
  const now = new Date();
  for (const u of list.slice(0, 256) as any[]) {
    if (typeof u?.mountId !== 'string' || !Number.isInteger(u?.generation)) continue;
    const got = await db.update(volumeMounts).set({
      state: 'unflushed', dirtyBytes: Math.max(0, Number(u.dirtyBytes) || 0),
      error: typeof u.error === 'string' ? u.error.slice(0, 1000) : 'final commit failed', updatedAt: now,
    }).where(and(eq(volumeMounts.id, u.mountId), eq(volumeMounts.hostId, hostId), eq(volumeMounts.sandboxId, sandboxId),
      eq(volumeMounts.generation, u.generation), isNull(volumeMounts.unmountedAt)))
      .returning({ id: volumeMounts.id });
    if (got[0]) notifyVol(mountKey(got[0].id));
  }
}

/**
 * Did the user detach this mount? A detach names its volume.unmount in the
 * row's commandId (a busy refusal clears it again). When the device later
 * closes (an unflushed overlay drains, or the host finishes a detach whose
 * command the control plane already gave up on) the mount ends: parking it
 * would remount a volume the user detached.
 */
async function detachRequested(m: MountRow, ex: Tx = db): Promise<boolean> {
  if (!m.commandId) return false;
  const [cmd] = await ex.execute(sql`SELECT op FROM host_commands WHERE id = ${m.commandId}`) as any[];
  return cmd?.op === 'volume.unmount';
}

/**
 * Is that detach still under way? Also one its host answered volume_unavailable: it is sent again within
 * seconds (hostApi.ts resumeDetach), or, should nobody be left to send it, not any more after a minute.
 */
async function detachRunning(m: MountRow): Promise<boolean> {
  const cmds = await db.execute(sql`SELECT 1 FROM host_commands WHERE id = ${m.commandId} AND op = 'volume.unmount' AND (status IN ('pending', 'in_progress')
    OR (status = 'failed' AND result->>'code' = 'volume_unavailable' AND finished_at > now() - interval '1 minute'))`) as any[];
  return cmds.length > 0;
}

/**
 * Why markHostMountsLost marked a row lost. Only such a row (or one marked
 * before it said so, error null) comes back to mounted when its host lists
 * it again with the sandbox still running there (hostVolSave): every other
 * lost row (its host restarted, its replica or fast-acked data was lost)
 * names what was lost, and stays lost.
 */
export const HOST_LOST_ERROR = 'its host stopped answering; the mount is lost unless the host comes back with it';

/**
 * Mounts on a host that was declared lost: uncommitted data is gone; the
 * volume is its last commit. Not an unflushed mount: its VM is already down
 * and its overlays were made durable when it closed, so a host that is only
 * rebooting (and silent meanwhile) brings them back and drains them. Marked
 * lost, the row ended while the data still existed and the volume could be
 * deleted under it. If the host never returns the row stays unflushed and
 * vol_unflushed pages; if its overlays did not survive, the host reports the
 * mount lost itself.
 *
 * What a writable mount's last report held unsaved (its dirty bytes and the
 * age of its oldest unsaved write) is recorded before anything overwrites it
 * (hostLostWrites.ts): under the commit durability those writes may have been
 * fsync-acknowledged, and the takeover that follows starts at the last commit.
 */
export async function markHostMountsLost(hostId: string): Promise<number> {
  // One transaction: a record that fails leaves the rows as they were, and
  // the next reaper pass marks them (and records them) again.
  const rows = await db.transaction((tx: any) => takeLostHostMounts(tx, hostId,
    sql`m.state IN (${sql.join(HOST_LOSABLE_STATES.map((s) => sql`${s}`), sql`, `)})`,
    sql`state = 'lost', error = ${HOST_LOST_ERROR}, updated_at = now()`));
  for (const r of rows) notifyVol(mountKey(r.id));
  return rows.length;
}

/** Writes `set` on the open mounts `which` (of `m`) of a lost host, and records what their last report held unsaved. */
async function takeLostHostMounts(tx: any, hostId: string, which: SQL, set: SQL): Promise<LostMountRow[]> {
  const got = await tx.execute(sql`
    WITH prev AS MATERIALIZED (
      SELECT m.id, m.state FROM volume_mounts m
       WHERE m.host_id = ${hostId} AND m.unmounted_at IS NULL AND ${which}
       ORDER BY m.id FOR NO KEY UPDATE)
    UPDATE volume_mounts m SET ${set}
      FROM prev WHERE m.id = prev.id
    RETURNING m.id, m.volume_id AS "volumeId", m.sandbox_id AS "sandboxId", m.mount_path AS "mountPath", m.generation,
              m.read_only AS "readOnly", prev.state AS "prevState", m.opened_durability AS "openedDurability",
              m.dirty_bytes AS "dirtyBytes", m.unsaved_since AS "unsavedSince", m.last_commit_id AS "lastCommitId",
              m.last_commit_at AS "lastCommitAt"`) as any[];
  const lost: LostMountRow[] = got.map((r) => ({
    ...r, generation: Number(r.generation), dirtyBytes: Number(r.dirtyBytes ?? 0), readOnly: r.readOnly === true,
    unsavedSince: r.unsavedSince ? new Date(r.unsavedSince) : null, lastCommitAt: r.lastCommitAt ? new Date(r.lastCommitAt) : null,
  }));
  if (lost.some(heldUnsavedWrites)) {
    const [h] = await tx.execute(sql`SELECT last_heartbeat FROM hosts WHERE id = ${hostId}`) as any[];
    await recordHostLostWrites(hostId, h?.last_heartbeat ? new Date(h.last_heartbeat) : null, lost, tx);
  }
  return lost;
}

/** The error a deleted sandbox's root disk or exclusive mount ends with when its host is lost. */
const ENDED_ON_LOST_HOST = 'its host was lost; what it had not saved by then is gone, and the volume is at its last commit';

/**
 * Ends the root disks and exclusive mounts of deleted sandboxes whose host is
 * lost: silent for longer than `graceMs`, the verdict that moves its sandboxes
 * elsewhere (reconciler.ts, which asks only once it has itself heard that much
 * silence). An unflushed one too, and one whose delete is still queued to that
 * host: nobody waits for the machine any longer, and until the row ends the
 * volume has no writer. Should the host come back, the save it still sends is
 * never merged over a later writer's (commits.ts endedSoleWriter).
 */
export async function endSoleMountsOnLostHosts(graceMs: number, scope: SQL = sql`TRUE`): Promise<number> {
  const lost = sql`h.state IN ('lost', 'gone') AND ${scope}
    AND (h.last_heartbeat IS NULL OR h.last_heartbeat < now() - make_interval(secs => ${graceMs / 1000}))`;
  const sole = sql`(m.mount_path = '/' OR m.exclusive) AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = m.sandbox_id AND s.deleted_at IS NULL)`;
  const found = await db.execute(sql`
    SELECT h.id FROM hosts h
     WHERE ${lost} AND EXISTS (SELECT 1 FROM volume_mounts m WHERE m.host_id = h.id AND m.unmounted_at IS NULL AND ${sole})`) as unknown as Array<{ id: string }>;
  let ended = 0;
  for (const { id } of found) {
    const rows = await db.transaction(async (tx: any) => {
      // The verdict again, with the host's row held: a heartbeat writes that
      // row, so one that came meanwhile is seen here, and the next one waits.
      const [still] = await tx.execute(sql`SELECT 1 FROM hosts h WHERE h.id = ${id} AND ${lost} FOR SHARE`) as any[];
      return still ? takeLostHostMounts(tx, id, sole, sql`state = 'unmounted', unmounted_at = now(), error = ${ENDED_ON_LOST_HOST}, updated_at = now()`) : [];
    });
    for (const r of rows) {
      console.warn(`[vol] mount ${r.id} (${r.mountPath}, volume ${r.volumeId}, deleted sandbox ${r.sandboxId}) ended: host ${id} is lost`);
      notifyVol(mountKey(r.id));
      notifyVol(headKey(r.volumeId));
    }
    ended += rows.length;
  }
  return ended;
}

/**
 * The error an unflushed row its host no longer holds is ended with
 * (endGhostUnflushed): what it held was saved or dropped, and no report
 * said which.
 */
export const GHOST_UNFLUSHED_ERROR = 'its host no longer holds this mount and never reported how it ended; the writes it held may not have been saved';

/**
 * Ends an unflushed row whose host, beating, no longer holds the mount
 * (hostVolSave): its daemon finished or dropped the generation and the report
 * saying so never landed. Prod 2026-10-29: three stops' closes timed out in
 * the host-agent, which reported them unflushed; the daemon then retired the
 * clean mounts with no one left to report it, and the rows refused every new
 * writer of their volume (volume_flushing) for over an hour. It ends as the
 * host's own unmounted report would have: parked while its sandbox lives (the
 * next start remounts at head), unmounted once the sandbox is gone or the
 * mount was detached. Only a row no report touched since cutoff. It reports
 * whether the row was ended.
 */
export async function endGhostUnflushed(hostId: string, mountId: string, cutoff: Date): Promise<boolean> {
  const [row] = await db.select({ m: volumeMounts, sbxDeleted: sql<boolean>`(${sandboxes.id} IS NULL OR ${sandboxes.deletedAt} IS NOT NULL)` })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId), eq(volumeMounts.state, 'unflushed'),
      isNull(volumeMounts.unmountedAt), sql`${volumeMounts.updatedAt} < ${cutoff.toISOString()}::timestamptz`)).limit(1);
  if (!row) return false;
  const now = new Date();
  const state = row.sbxDeleted || (await detachRequested(row.m)) ? 'unmounted' : 'parked';
  const got = await db.update(volumeMounts).set({
    state, error: GHOST_UNFLUSHED_ERROR, dirtyBytes: 0, unsavedSince: null, backpressure: false, updatedAt: now,
    ...(state === 'unmounted' ? { unmountedAt: now } : {}),
  }).where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId), eq(volumeMounts.state, 'unflushed'),
    isNull(volumeMounts.unmountedAt), sql`${volumeMounts.updatedAt} < ${cutoff.toISOString()}::timestamptz`))
    .returning({ id: volumeMounts.id });
  if (!got[0]) return false;
  const was = `dirty ${Number(row.m.dirtyBytes ?? 0)} bytes, error ${JSON.stringify(row.m.error ?? '')}, last reported ${row.m.updatedAt?.toISOString?.() ?? row.m.updatedAt}`;
  console.warn(`[vol] mount ${mountId} (volume ${row.m.volumeId}, sandbox ${row.m.sandboxId}) on host ${hostId} sat unflushed with no report while its host no longer holds it (${was}); ${state}`);
  captureMessage('volume mount ended: unflushed, and its host no longer holds it', 'warning', {
    alertKey: 'vol_mount_ghost_unflushed', mountId, hostId, volumeId: row.m.volumeId, sandboxId: row.m.sandboxId,
    generation: row.m.generation, dirtyBytes: Number(row.m.dirtyBytes ?? 0), error: row.m.error, endedAs: state,
  });
  notifyVol(mountKey(mountId));
  notifyVol(headKey(row.m.volumeId));
  return true;
}

/** The most an unmounted report's dirty bytes can be when only thaw noise is left (two 4 KiB units). */
const CLOSED_NOISE_BYTES = 2 * 4096;

/**
 * Host → CP mount report (contract section 6). `unmounted` ends the mount only
 * when a detach asked for it or the sandbox is gone; a device closed by a stop
 * or pause parks the mount instead, so the next start remounts it at head.
 */
export async function reportMount(hostId: string, mountId: string, r: {
  state: 'mounted' | 'unflushed' | 'unmounted' | 'lost' | 'failed'; dirtyBytes?: number; lastCommitId?: string | null; lastCommitAt?: string | null; error?: string | null;
  generation?: number; mountedCommitId?: string; baseCommitId?: string; deviceId?: string; serial?: string;
  code?: string; guestCaps?: string[];
}, opts: { onlyPending?: boolean } = {}): Promise<boolean> {
  // A start, a detach or a stop that moved the row between the read and the
  // write below makes the write miss (it re-checks what was read): the report
  // is then judged again against the row as it now stands. Written by id
  // alone, an old host's report overwrote a row a start had just re-pointed to
  // another host, and a mounted one rolled its generation (the commit fence of
  // a root or exclusive mount) back to the fenced host's.
  for (let attempt = 0; attempt < 3; attempt++) {
    const applied = await reportMountOnce(hostId, mountId, r, opts);
    if (applied !== 'moved') return applied;
  }
  return true;
}

async function reportMountOnce(hostId: string, mountId: string, r: Parameters<typeof reportMount>[2], opts: { onlyPending?: boolean } = {}): Promise<boolean | 'moved'> {
  const [row] = await db.select({ m: volumeMounts, sbxDeleted: sql<boolean>`(${sandboxes.id} IS NULL OR ${sandboxes.deletedAt} IS NOT NULL)`,
    sbxState: sandboxes.state, temporary: sql<boolean>`coalesce(${volumes.temporary}, false)` })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .leftJoin(volumes, eq(volumes.id, volumeMounts.volumeId))
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId), isNull(volumeMounts.unmountedAt))).limit(1);
  if (!row) return false;
  // A report carried by a boot's completion answers only the row that boot
  // left pending (vol/hostApi.ts applyCarriedMountReports).
  if (opts.onlyPending && row.m.state !== 'pending') return true;
  // An unmounted or unflushed report from an older device generation (the
  // one a pull just replaced, closing behind it) says nothing about the mount
  // as it now stands; taken as current it parked a live mount, and its next
  // commit was refused. A mounted report stays authoritative whatever its
  // generation: a memory resume serves the snapshot's.
  if (r.state !== 'mounted' && r.generation && r.generation < row.m.generation) return true;
  // A mounted report of an older generation is what a memory resume runs
  // (the snapshot's), and only a row still pending, re-pointed by the start
  // that resumed it, waits for that answer. A row its host already confirmed
  // at a newer generation (mounted, or moved on since) is not rolled back by
  // a late or repeated report: for a root or exclusive mount the generation
  // is the commit fence, and the device that serves it would be fenced.
  if (r.state === 'mounted' && r.generation && r.generation < row.m.generation && row.m.state !== 'pending') return true;
  // A closed device that still holds data is not done: its uploads are
  // still running. An older host reported such a mount unmounted after each
  // landing of a close with more epochs queued, and the row ended (live
  // mounts 0, the volume deletable) under them. Thaw noise (a superblock and
  // a journal superblock, nothing any commit takes) is let through: a clean
  // mount from such a host can still count it. That same allowance lets an
  // older host's report end the row while a last epoch of at most that size
  // is still uploading; the current vold never reports it so (it sends 0).
  if (r.state === 'unmounted' && Number(r.dirtyBytes) > CLOSED_NOISE_BYTES) r = { ...r, state: 'unflushed' };
  // An optional mount its host could not attach (a boot that went on without
  // it): held for the retry loop, not ended (vol/optionalMounts.ts).
  if (r.state === 'failed' && row.m.required === false && !row.sbxDeleted) {
    const { holdAfterHostFailure } = await import('./optionalMounts');
    if (await holdAfterHostFailure(mountId, { code: r.code, error: r.error }, { hostId, generation: Number(row.m.generation) })) return true;
  }
  // A mounted report of a parked row whose sandbox is archived (or being
  // archived) left its host before the stop and landed after it: no VM runs
  // the mount. Applied, it revived the row, and an archived box then held a
  // mounted row for good (nothing but its next start moves it).
  if (r.state === 'mounted' && row.m.state === 'parked' && !row.sbxDeleted && ARCHIVE_SANDBOX_STATES.includes(row.sbxState ?? '')) {
    console.warn(`[vol] mount ${mountId} on host ${hostId}: ignored a mounted report of a parked row of ${row.sbxState} sandbox ${row.m.sandboxId}`);
    return true;
  }
  const now = new Date();
  let state: string = r.state;
  if (r.state === 'unmounted' && row.m.state !== 'unmounting' && !row.sbxDeleted && !(await detachRequested(row.m))) state = 'parked';
  // A host that restarted reports the mounts whose uncommitted data went
  // with it: the volume is its last commit (contract 2.3). A gone sandbox
  // ends the row; a live one keeps it for the next start to remount at head.
  if (r.state === 'lost' && row.sbxDeleted) state = 'unmounted';
  // A parked row of a sandbox with no VM stays parked, with the report's
  // error saying what was lost: it is at its last commit and its next start
  // remounts it at head either way. Taken to lost, nothing brought it back
  // before that start (markHostMountsLost leaves parked rows for the same
  // reason, volumeMountState.ts HOST_LOSABLE_STATES).
  else if (r.state === 'lost' && row.m.state === 'parked' && VMLESS_SANDBOX_STATES.includes(row.sbxState ?? '')) state = 'parked';
  // Only the detach that takes a mount out gives it back. A mounted report
  // meanwhile is an earlier save that has landed at last. Taken to mounted,
  // the row showed a volume the guest no longer had, a new mount elsewhere
  // opened without the writes still on their way, and a detach the host then
  // refused stayed on the row, so the next stop ended the mount.
  else if (r.state === 'mounted' && (row.m.state === 'unmounting' || (row.m.state === 'unflushed' && await detachRunning(row.m)))) state = 'unmounting';
  const set: Record<string, unknown> = { state, dirtyBytes: Math.max(0, Number(r.dirtyBytes ?? 0)), updatedAt: now, error: r.error ?? null };
  // Since when it waits, and for what, is the detach's (gc.ts settleStuckMountCommands).
  if (state === 'unmounting' && row.m.state === state) { delete set.updatedAt; delete set.error; }
  // An unflushed report is a failed commit: its data is still on the host.
  // One that says 0 (a host-agent close or stop report that does not carry
  // the figure) keeps what the row knows; the heartbeat's volSave or the
  // landing report brings it down once the data is saved.
  if (r.state === 'unflushed' && !(Number(r.dirtyBytes) > 0)) delete set.dirtyBytes;
  if (r.lastCommitId) set.lastCommitId = r.lastCommitId;
  if (r.lastCommitAt) set.lastCommitAt = new Date(r.lastCommitAt);
  // The host is the authority on what the device serves: after a memory
  // resume it is the snapshot's generation and commit, and the base it
  // commits against must stay pinned for GC.
  if (r.state === 'mounted') {
    if (r.generation) set.generation = r.generation;
    // A memory resume reporting the generation the start stashed: the row
    // describes it again, and so do the marks of what its host was handed
    // (keepGivenOnRepoint moved them aside; reads since are its host's too).
    if (r.generation && r.generation !== Number(row.m.generation) && row.m.prevGeneration != null && r.generation === Number(row.m.prevGeneration)) {
      set.syncedHeadSeq = sql`GREATEST(${volumeMounts.syncedHeadSeq}, ${volumeMounts.prevSyncedHeadSeq})`;
      set.driveLogReadSeq = sql`GREATEST(${volumeMounts.driveLogReadSeq}, ${volumeMounts.prevDriveLogReadSeq})`;
    }
    if (r.mountedCommitId) {
      set.mountedCommitId = r.mountedCommitId;
      set.subCurrentCommitId = clearSubCurrent(r.mountedCommitId);
    }
    if (r.baseCommitId) set.baseCommitId = r.baseCommitId;
    if (r.deviceId) set.deviceId = r.deviceId;
    if (r.serial) set.serial = r.serial;
  }
  if (state === 'unmounted' || state === 'failed') set.unmountedAt = now;
  if (state === 'failed' && !r.error && r.code) set.error = r.code;
  // A mount report never marks the template: it comes from whatever rootfs
  // the sandbox runs now, which its tenant controls. Only a first boot or a
  // build is evidence about the template (capsEvidenceTemplate).
  // A report the machine has no move for (a held optional mount that failed
  // here has no device to report on) says nothing about the row.
  if (!isMountState(row.m.state) || !canMoveMount(row.m.state, state as MountState)) {
    console.warn(`[vol] mount ${mountId} on host ${hostId}: ignored a ${r.state} report of a ${row.m.state} row`);
    return true;
  }
  // Only the row as read: same state, host and generation.
  const moved = await guardedMountUpdate(db, mountId, [row.m.state as MountState], set, { hostId, generation: Number(row.m.generation) });
  if (!moved.length) return 'moved';
  // A live mount report keeps a temporary volume alive, like a heartbeat.
  // Only a temporary one: the write was a round trip on every boot and
  // resume of a sandbox with a volume, for a row it never changed.
  if (row.temporary) await db.update(volumes).set({ tempHeartbeatAt: now }).where(and(eq(volumes.id, row.m.volumeId), eq(volumes.temporary, true)));
  notifyVol(mountKey(mountId));
  if (r.mountedCommitId) notifyVol(appliedKey(row.m.volumeId));
  if (state !== 'mounted') notifyVol(headKey(row.m.volumeId));
  // The last mount of a deleted sandbox's own volume (its root fork) ended:
  // the volume goes now, not at the next reaper pass.
  if (row.sbxDeleted && (state === 'unmounted' || state === 'failed')) reapOwnedNow([row.m.volumeId]);
  // A drive mount that comes up behind head (a memory resume shows the
  // commit it stopped at) catches up now, not at the next head move.
  else void import('./driveSync').then((d) => d.scheduleMountSync(mountId));
  return true;
}
