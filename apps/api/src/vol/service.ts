// Volume records: create, open, fork, restore, rename, delete, tags, history,
// and the API projections of all of them (contract sections 2.1, 4.1, 4.2).
//
// A v1 volume is a `volumes` row with type='vol', driver='vold'. Reused old
// columns: id, org_id, name, created_at, deleted_at, deletion_*, and
// storage_config_fingerprint. size_gb carries the tier cap in GiB so the legacy
// NOT NULL holds; max_bytes is the real cap.

import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { retentionDb } from '../retentionDb';
import { regionState, volumes, volumeCommits, volumeMergeJobs, volumeMounts, volumeRetentionMarks, volumeTags } from '../db/schema';
import { K, retiredBool, VOL_EAGER_EMPTY_MAX_GIB, VOL_GROW_MAX_GIB, VOL_SIZE_CLASSES_GIB, volLimits, volStoredBytesFactor } from '../config';
import { maxTags } from './policy';
import { publicRegionForDatacenter } from '../regions';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { COMMIT_ID_RE, VOLUME_ID_RE, TAG_NAME_RULE, newCommitId, newVolumeId, tempVolumeName, volumeNameProblem, validTagName } from './paths';
import { tagsJson, type CommitRef } from './format';
import { volS3, volStorageFingerprint, commitDir, objKey, platformObjKey, trashKey, platformEmptyDir, tagsKey, copyObject, deleteObject, getObject, putObject, withS3Retry, isNotFound, type VolS3 } from './s3';
import { pickGatewayHost } from './gateway';
import { ensureMetaFlushed, readWithMetaFallback } from './meta';
import { growImage, growTarget } from './grow';
import { volumeSizeCap, volumeStoredBudget } from './limits';
import { canonical, neverExpireStoredCeiling, neverExpires, parseRetention, sameRetention, type VolumeRetention } from './retention';
import { appendHead, commitById, indexPending, refOf, VolConflict, writeCommitJson, type CommitRecord, type VolumeRecord } from './commits';
import { headKey, notifyVol } from './events';
import { scheduleDriveSync, scheduleDriveSyncSameTree } from './driveSync';
import { publishVolume, unpublishVolume } from './directory';

type Tx = any;
const GIB = 1024 ** 3;

// The mount state sets live with the mount state machine (volumeMountState.ts).
import { BUSY_MOUNT_STATES, LIVE_MOUNT_STATES } from './volumeMountState';
import { fsTypeOf, type FsType } from './sharedfs';
import type { Attribution } from './validate';
import { PT_REGION } from '../cpRegion';
export { BUSY_MOUNT_STATES, LIVE_MOUNT_STATES };

// ── lookup ────────────────────────────────────────────────────────────────

/** Not a volume cache entry's own volume: those belong to /v1/caches alone (volcache/service.ts). */
export const CACHE_VOLUME_KIND = 'cache';
const notCacheVolume = sql`${volumes.kind} IS DISTINCT FROM ${CACHE_VOLUME_KIND}`;
/**
 * The org's live volume cache entry volumes, as a scalar subquery: what the
 * volume count leaves out of max_volumes. Read through the org's entries
 * (at most ORG_MAX_ENTRIES rows, by index) rather than as a filter on the
 * count itself, which evaluated kind on every one of the org's volumes: prod
 * 2026-11-25, Kortix's 21,964, p50 18.7 -> 22.8 ms per count. An org with no
 * entry reads one empty index range.
 */
export const cacheVolumeCount = (orgId: string) => sql`(SELECT count(*)::int FROM volume_cache_entries ce
  JOIN volumes cv ON cv.id = ce.volume_id AND cv.deleted_at IS NULL WHERE ce.org_id = ${orgId})`;

/** resolveVolume's rule, for a statement that selects from volumes itself (vol/volumeView.ts). */
export function liveVolumeWhere(orgId: string, v: string) {
  return and(
    eq(volumes.orgId, orgId), eq(volumes.driver, 'vold'), isNull(volumes.deletedAt), notCacheVolume,
    VOLUME_ID_RE.test(v) ? eq(volumes.id, v) : sql`lower(${volumes.name}) = lower(${v})`,
  );
}

/**
 * A live v1 volume of `orgId` by id or name (case-insensitive), or null.
 * Never a volume cache entry's own volume (kind 'cache', volcache/service.ts):
 * nothing but a restore reads one, so no mount, write, tag or delete through
 * the volume API can change what the next restore starts from.
 */
export async function resolveVolume(orgId: string, v: string, ex: Tx = db, forUpdate = false): Promise<VolumeRecord | null> {
  let q = ex.select().from(volumes).where(liveVolumeWhere(orgId, v)).limit(1);
  if (forUpdate) q = q.for('update');
  const [row] = await q;
  return row ?? null;
}

/**
 * `head`, a commit id of this volume, or a tag name. Purged commits are gone.
 * A redacted one (vol/redact.ts) is a 410 version_redacted for every read,
 * mount, tag, restore and fork that names it; `redacted: 'tombstone'` returns
 * its row instead (GET /commits/{ref} only).
 */
export async function resolveRef(vol: VolumeRecord, ref: string | undefined | null, ex: Tx = db, opts: { redacted?: 'tombstone' } = {}): Promise<CommitRecord | null> {
  // `head` in any case: a tag may not be spelled like it (validTagName), so
  // `HEAD` can never mean a stale tag in one place and the head in another.
  const r = !ref || ref.toLowerCase() === 'head' ? vol.headCommitId : ref;
  if (!r) return null;
  let id = r;
  if (!COMMIT_ID_RE.test(r)) {
    const [tag] = await ex.select().from(volumeTags).where(and(eq(volumeTags.volumeId, vol.id), eq(volumeTags.name, r))).limit(1);
    if (!tag) return null;
    id = tag.commitId;
  }
  const c = await commitById(id, ex);
  if (!c || c.volumeId !== vol.id) return null;
  if (c.redactedAt) {
    if (opts.redacted === 'tombstone') return c;
    throw versionRedacted(vol, c);
  }
  if (c.purgedAt) return null;
  return c;
}

/** The 410 for a redacted version: it and its files are gone for good. */
export function versionRedacted(vol: Pick<VolumeRecord, 'name'>, c: Pick<CommitRecord, 'id' | 'redactedAt'>): VolConflict {
  return new VolConflict(410, 'version_redacted', `version ${c.id} of volume ${vol.name} was redacted: its files are deleted and it cannot be read, mounted, tagged, restored or forked`,
    { commit_id: c.id, redacted_at: iso(c.redactedAt) });
}

// ── projections ───────────────────────────────────────────────────────────

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export function serializeVolume(v: VolumeRecord, liveMounts = 0) {
  return {
    id: v.id, name: v.name, kind: 'volume', type: fsTypeOf(v), temporary: v.temporary, head_commit_id: v.headCommitId,
    size_limit_bytes: Number(v.maxBytes ?? v.sizeGb * GIB), logical_bytes: Number(v.logicalBytes),
    unique_bytes: Number(v.uniqueBytes), file_count: Number(v.fileCount), region: publicRegionForDatacenter(v.region) ?? v.region,
    sync_mode: (v.syncMode ?? 'git') as SyncMode,
    durability: (v.durability ?? 'async') as 'async' | 'fsync',
    // The volume's own history retention (vol/retention.ts); null: the default policy.
    retention: canonical(v.retention),
    forked_from: v.forkedFromVolumeId ? { volume_id: v.forkedFromVolumeId, commit_id: v.forkedFromCommitId } : null,
    created_at: iso(v.createdAt), updated_at: iso(v.updatedAt ?? v.createdAt), last_commit_at: iso(v.lastCommitAt),
    live_mounts: liveMounts,
  };
}

const SKIP_REASONS = new Set(['delete_lost_to_newer_remote', 'dir_kept_unseen_children', 'conflict_copy_limit']);
/** Split a stored overwritten list back into the API's overwritten and skipped lists. */
export function splitOverwritten(list: Array<{ path: string; reason: string }> | null | undefined) {
  const overwritten: Array<{ path: string; reason: string }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const e of list ?? []) (SKIP_REASONS.has(e.reason) ? skipped : overwritten).push({ path: apiPathOf(e.path), reason: e.reason });
  return { overwritten, skipped };
}
const apiPathOf = (p: string) => (p.startsWith('/') ? p : `/${p}`);

export function serializeCommit(c: CommitRecord, tags: string[] = [], withOverwritten = false) {
  const st = (c.stats ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    id: c.id, volume_id: c.volumeId, seq: c.seq === null ? null : Number(c.seq), on_head: c.onHead, kind: c.kind,
    parent_id: c.parentId, base_id: c.baseId, merged_from: c.mergedFrom ?? [],
    author: { kind: c.authorKind, id: c.authorId ?? c.sandboxId ?? null, mount_id: c.mountId ?? null },
    on_behalf_of: c.onBehalfOf ?? null, message: c.message ?? null,
    created_at: iso(c.createdAt), logical_bytes: Number(c.logicalBytes), file_count: Number(c.fileCount),
    overwritten_count: c.overwrittenCount, tags,
    // A redacted version (vol/redact.ts): its tombstone, with the time.
    redacted_at: iso(c.redactedAt),
    stats: {
      changed_paths: Number(st.changedPaths ?? st.changed_paths ?? 0), deleted_paths: Number(st.deletedPaths ?? st.deleted_paths ?? 0),
      dirty_blocks: Number(st.dirtyBlocks ?? st.dirty_blocks ?? 0), uploaded_blocks: Number(st.uploadedBlocks ?? st.uploaded_blocks ?? 0),
      uploaded_bytes: Number(st.uploadedBytes ?? st.uploaded_bytes ?? 0), duration_ms: Number(st.durationMs ?? st.duration_ms ?? 0),
      // Only on the restore commit that grew the volume (growOnDemand): the image size it grew from.
      ...(st.grown_from_bytes != null ? { grown_from_bytes: Number(st.grown_from_bytes) } : {}),
    },
  };
  if (withOverwritten) {
    const { overwritten, skipped } = splitOverwritten(c.overwritten);
    out.overwritten = overwritten;
    out.skipped = skipped;
  }
  return out;
}

export async function tagsFor(volumeId: string, commitIds: string[], ex: Tx = db): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!commitIds.length) return out;
  const rows = await ex.select().from(volumeTags).where(and(eq(volumeTags.volumeId, volumeId), inArray(volumeTags.commitId, commitIds)));
  for (const r of rows) out.set(r.commitId, [...(out.get(r.commitId) ?? []), r.name]);
  return out;
}

export async function liveMountCounts(volumeIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!volumeIds.length) return out;
  const rows = await db.select({ volumeId: volumeMounts.volumeId, n: sql<number>`count(*)::int` }).from(volumeMounts)
    // A held optional mount (retry_at set) is a request with no device.
    .where(and(inArray(volumeMounts.volumeId, volumeIds), isNull(volumeMounts.unmountedAt), isNull(volumeMounts.retryAt), inArray(volumeMounts.state, [...LIVE_MOUNT_STATES])))
    .groupBy(volumeMounts.volumeId);
  for (const r of rows) out.set(r.volumeId, Number(r.n));
  return out;
}

/** liveMountCounts for the one volume `volumeId` names, as an int expression (vol/volumeView.ts). */
export function liveMountCountSql(volumeId: SQL): SQL {
  return sql`(SELECT count(*)::int FROM volume_mounts m
               WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND m.retry_at IS NULL
                 AND m.state IN (${sql.join(LIVE_MOUNT_STATES.map((st) => sql`${st}`), sql`, `)}))`;
}

/**
 * The first few sandboxes (oldest mount first) that have each volume mounted
 * now, with their names: what the dashboard's list draws as avatars next to
 * the live_mounts count. One query for a page of volumes.
 */
export async function liveMountSandboxes(volumeIds: string[], perVolume = 3): Promise<Map<string, Array<{ id: string; name: string | null }>>> {
  const out = new Map<string, Array<{ id: string; name: string | null }>>();
  if (!volumeIds.length) return out;
  const rows = await db.execute(sql`
    SELECT volume_id, sandbox_id, name FROM (
      SELECT m.volume_id, m.sandbox_id, s.name,
             row_number() OVER (PARTITION BY m.volume_id ORDER BY min(m.created_at)) AS n
        FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
       WHERE m.volume_id IN (${sql.join(volumeIds.map((id) => sql`${id}`), sql`, `)})
         AND m.unmounted_at IS NULL AND m.retry_at IS NULL
         AND m.state IN (${sql.join(LIVE_MOUNT_STATES.map((st) => sql`${st}`), sql`, `)})
       GROUP BY m.volume_id, m.sandbox_id, s.name
    ) t WHERE n <= ${perVolume}
    ORDER BY volume_id, n`) as unknown as Array<{ volume_id: string; sandbox_id: string; name: string | null }>;
  for (const r of rows) {
    const list = out.get(r.volume_id) ?? [];
    list.push({ id: r.sandbox_id, name: r.name ?? null });
    out.set(r.volume_id, list);
  }
  return out;
}

export type MountUser = { id: string; name: string | null; email: string | null; image: string | null; sandboxes: number };
export type MountSummary = { sandboxes: number; read_only: number; user_count: number; users: MountUser[] };

/**
 * Who has each volume mounted now, for the dashboard's Mounts cell: distinct
 * sandboxes, read-only mounts, and the people who created those sandboxes
 * (sandboxes.created_by; an API key's sandbox carries the key's minter),
 * most sandboxes first. A creator who is no longer a member of `orgId` keeps
 * the count but loses name, email and image, as on the members list.
 * Sandboxes with no creator (system tokens) count toward `sandboxes` only.
 * Two queries for a page of volumes.
 */
export async function liveMountSummaries(orgId: string, volumeIds: string[], perVolume = 5): Promise<Map<string, MountSummary>> {
  const out = new Map<string, MountSummary>();
  if (!volumeIds.length) return out;
  const live = sql`m.volume_id IN (${sql.join(volumeIds.map((id) => sql`${id}`), sql`, `)})
         AND m.unmounted_at IS NULL AND m.retry_at IS NULL
         AND m.state IN (${sql.join(LIVE_MOUNT_STATES.map((st) => sql`${st}`), sql`, `)})`;
  const [totals, people] = await Promise.all([
    db.execute(sql`
      SELECT m.volume_id, count(DISTINCT m.sandbox_id)::int AS sandboxes,
             (count(*) FILTER (WHERE m.read_only))::int AS read_only
        FROM volume_mounts m WHERE ${live} GROUP BY m.volume_id`) as unknown as Promise<Array<{ volume_id: string; sandboxes: number; read_only: number }>>,
    db.execute(sql`
      SELECT t.volume_id, t.user_id, t.n, t.users, u.name, u.email, u.image FROM (
        SELECT volume_id, user_id, n,
               row_number() OVER (PARTITION BY volume_id ORDER BY n DESC, user_id) AS rank,
               count(*) OVER (PARTITION BY volume_id) AS users
          FROM (SELECT m.volume_id, s.created_by AS user_id, count(DISTINCT m.sandbox_id)::int AS n
                  FROM volume_mounts m JOIN sandboxes s ON s.id = m.sandbox_id
                 WHERE ${live} AND s.created_by IS NOT NULL
                 GROUP BY m.volume_id, s.created_by) g
      ) t
      LEFT JOIN bauth_member mb ON mb.user_id = t.user_id AND mb.organization_id = ${orgId}
      LEFT JOIN bauth_user u ON u.id = mb.user_id
      WHERE t.rank <= ${perVolume}
      ORDER BY t.volume_id, t.rank`) as unknown as Promise<Array<{ volume_id: string; user_id: string; n: number; users: number; name: string | null; email: string | null; image: string | null }>>,
  ]);
  for (const r of totals) out.set(r.volume_id, { sandboxes: Number(r.sandboxes), read_only: Number(r.read_only), user_count: 0, users: [] });
  for (const r of people) {
    const s = out.get(r.volume_id);
    if (!s) continue;
    s.user_count = Number(r.users);
    s.users.push({ id: r.user_id, name: r.name ?? null, email: r.email ?? null, image: r.image ?? null, sandboxes: Number(r.n) });
  }
  return out;
}

const NO_MOUNTS: MountSummary = { sandboxes: 0, read_only: 0, user_count: 0, users: [] };

// ── empty images (volume.gateway.mkempty) ─────────────────────────────────

const emptyKey = (fingerprint: string, sizeGiB: number) => `vol.empty.${fingerprint}.${sizeGiB}`;

export async function emptyImage(fingerprint: string, sizeGiB: number): Promise<CommitRef | null> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, emptyKey(fingerprint, sizeGiB))).limit(1);
  const v = row?.value as any;
  if (!v?.imageSha || !v?.indexSha) return null;
  return { commitId: '', imageSha: v.imageSha, indexSha: v.indexSha, sizeBytes: sizeGiB * GIB };
}

export async function recordEmptyImage(fingerprint: string, sizeGiB: number, imageSha: string, indexSha: string, hostId: string): Promise<void> {
  const value = { imageSha, indexSha, hostId, at: new Date().toISOString() };
  await db.insert(regionState).values({ key: emptyKey(fingerprint, sizeGiB), value, updatedBy: hostId })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostId, updatedAt: new Date() } });
}

/**
 * Make sure a canonical empty image exists (or is being built) for this size
 * class on this object store. One mkempty per (fingerprint, size) in flight.
 */
export async function ensureEmptyImage(fingerprint: string, sizeGiB: number, hostId: string): Promise<void> {
  const inflight = await db.execute(sql`
    SELECT 1 FROM host_commands c JOIN hosts h ON h.id = c.host_id
     WHERE c.op = 'volume.gateway.mkempty' AND c.status IN ('pending', 'in_progress')
       AND (c.payload->>'sizeGiB')::int = ${sizeGiB} AND h.vol_config_fingerprint = ${fingerprint}
     LIMIT 1
  `) as any[];
  if (inflight.length) return;
  await enqueueHostCommand({ hostId, sandboxId: null, op: 'volume.gateway.mkempty', payload: { sizeGiB } });
}

// ── create / open / fork / restore ────────────────────────────────────────

function requireS3(): VolS3 {
  const s3 = volS3();
  if (!s3) throw new VolConflict(503, 'unavailable', 'object storage is not configured on this control plane');
  return s3;
}

/**
 * Byte-copy a commit's image.json and index.bin into a new commit dir, in
 * parallel. `withIndex` false: the commit's index has not landed (ptxp-v2
 * P1, index_sha NULL); the copy is the image alone and its own index is
 * built by the next commit of whoever mounts it (a full one).
 */
export async function copyCommitFiles(s3: VolS3, srcDir: string, dstDir: string, withIndex = true, withTrace = false): Promise<void> {
  await Promise.all([
    copyObject(s3, `${srcDir}image.json`, `${dstDir}image.json`),
    withIndex ? copyObject(s3, `${srcDir}index.bin`, `${dstDir}index.bin`) : Promise.resolve(),
    withTrace ? copyBootTrace(s3, srcDir, dstDir) : Promise.resolve(),
  ]);
}

/** The host's boot trace of a commit (vold/boottrace.go): the blocks a mount of it read first, which the
 *  next mount prefetches. Only a hint: most commits have none, and a copy that fails costs a cold start. */
export const BOOT_TRACE_FILE = 'boottrace.bin';
async function copyBootTrace(s3: VolS3, srcDir: string, dstDir: string): Promise<void> {
  await copyObject(s3, `${srcDir}${BOOT_TRACE_FILE}`, `${dstDir}${BOOT_TRACE_FILE}`).catch((e) => {
    if (!isNotFound(e)) console.warn(`[vol] boot trace copy ${srcDir} -> ${dstDir}: ${e?.message ?? e}`);
  });
}

/**
 * A commit's files under dstDir with its image grown to toBytes (vol/grow.ts),
 * or null when the image is already at least that big (nothing is written).
 * Growing only appends blocks, so the source's index and boot trace still
 * describe the grown image and are copied as they are.
 */
async function growCommitFiles(s3: VolS3, orgId: string, at: CommitRecord, srcDir: string, dstDir: string, toBytes: number): Promise<{ imageSha: string; sizeBytes: number } | null> {
  const grown = await growImage({
    image: () => readWithMetaFallback(s3, `${srcDir}image.json`, orgId, 'image', at.imageSha, at.id),
    // Where a mount reads it (volimg getObject): the org, its trash, then
    // _platform. A root volume's or an empty image's segments a commit never
    // rewrote are the seed's, under _platform only.
    segment: async (sha) => await readWithMetaFallback(s3, objKey(s3.cfg, orgId, 'maps', sha), orgId, 'maps', sha)
      ?? await getObject(s3, trashKey(s3.cfg, orgId, 'maps', sha))
      ?? await getObject(s3, platformObjKey(s3.cfg, 'maps', sha)),
    putSegment: (sha, body) => withS3Retry(() => putObject(s3, objKey(s3.cfg, orgId, 'maps', sha), body)),
    putImage: (body) => withS3Retry(() => putObject(s3, `${dstDir}image.json`, body)),
  }, at.imageSha, toBytes);
  if (grown) await Promise.all([indexPending(at) ? Promise.resolve() : copyObject(s3, `${srcDir}index.bin`, `${dstDir}index.bin`), copyBootTrace(s3, srcDir, dstDir)]);
  return grown;
}

/**
 * The volume-count limit, under the per-org advisory lock (contract section 12).
 * `lock` false: the same check without the lock, outside any transaction, so
 * a create that is going to be refused is refused before it copies anything;
 * the locked check in the insert's transaction stays the authority.
 */
export async function assertCountQuota(tx: Tx, orgId: string, opts: { lock?: boolean } = {}): Promise<void> {
  const max = volLimits(orgId).volMaxCount;
  if (opts.lock !== false) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`volcount:${orgId}`}))`);
  if (max === null) return;
  const [{ n }] = await tx.execute(sql`
    SELECT (SELECT count(*) FROM volumes WHERE org_id = ${orgId} AND driver = 'vold' AND deleted_at IS NULL
               AND mount_path IS DISTINCT FROM '/')::int - ${cacheVolumeCount(orgId)} AS n
  `) as any[];
  if (Number(n) >= max) throw new VolConflict(403, 'quota_exceeded', `organization has reached its ${max} volume limit`, { limit: 'volumes', max, used: Number(n), requested: 1 });
}

function uniqueViolation(e: any): boolean {
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** userId: the member the caller resolves to (an API key's owner too), who a
 *  volume this author creates is attributed to for per-member spend. */
/**
 * Who writes a commit: the authenticated caller (kind, id). A files-API
 * write, upload or restore may add who it was written for and why
 * (Attribution, vol/validate.ts): recorded beside kind and id, never in their
 * place.
 */
export type Author = { kind: 'api_key' | 'user' | 'system' | 'sandbox'; id: string | null; userId?: string | null } & Partial<Attribution>;

/**
 * Create a volume: a row plus an `init` commit whose image and index are byte
 * copies of the platform's empty image for the org's tier size. Metadata only
 * — no block is written. 503 until that empty image exists on the chosen
 * object store (the first create on a fresh deployment kicks off its build).
 */
export type SyncMode = 'drive' | 'git';
/**
 * The sync mode every new block volume, and every fork of a data volume, is
 * made in: every mount follows the head, saves on its own, keeps both
 * versions of a file two writers changed (conflict copies), and every save is
 * a commit (history, tags, restore and fork read them). A request's sync_mode
 * is accepted and ignored. Volumes made in 'git' before keep it and sync as
 * before until the converter moves them (vol/convertSyncMode.ts); the column
 * is that marker. A root disk is the exception: it is one writer, never
 * synced into (rootVolume.ts).
 */
export const SYNC_MODE: SyncMode = 'drive';

/** Volume format 1 stores each block whole; format 2 as a recipe of chunks (vol/chunks.ts). */
export const VOL_FORMAT_CHUNKED = 2;
/** A volume's storage format (a NULL vol_format predates the column: 1). */
export function volumeFormat(v: { volFormat?: number | null }): number {
  return Number(v.volFormat ?? 1) >= VOL_FORMAT_CHUNKED ? VOL_FORMAT_CHUNKED : 1;
}

/**
 * The format of every new volume: a data volume, a temporary one, a root disk
 * and a fork, whatever its source's format. Format 1 is still read and
 * written where it exists (vol/convert.ts turns a format 1 volume into format
 * 2), but no volume is made in it any more.
 */
export const NEW_VOLUME_FORMAT = VOL_FORMAT_CHUNKED;

/** Refuses to make a volume in a retired format (anything but NEW_VOLUME_FORMAT). */
export function assertNewVolumeFormat(format: number): number {
  if (format !== NEW_VOLUME_FORMAT) {
    throw new VolConflict(409, 'volume_format_retired', `volume format ${format} is retired: new volumes are format ${NEW_VOLUME_FORMAT}`, { format });
  }
  return format;
}

export async function createVolume(orgId: string, opts: {
  name?: string | null; temporary?: boolean; author: Author;
  /** The volume's type (vol/sharedfs.ts); absent = block. Fixed for the volume's life. */
  fsType?: FsType;
  /** Created to take over a legacy volume's data: its billing ends the instant this one's starts (see handoffLegacyBilling). */
  legacyHandoff?: LegacyHandoff;
  /**
   * The size class (GiB) to make it at, for a caller that knows how much its
   * first mount will write (a runner cache's size_gb, runners/apiCaches.ts).
   * Absent = the org's new-volume class. Never past the org's per-volume limit.
   */
  sizeGiB?: number;
  /** The volume's own history retention (vol/retention.ts parseRetention); absent or null: the default policy. Block only. */
  retention?: VolumeRetention | null;
}): Promise<VolumeRecord> {
  const t0 = Date.now();
  const temporary = opts.temporary === true;
  const name = temporary ? tempVolumeName() : opts.name;
  const nameProblem = temporary ? null : volumeNameProblem(name);
  if (nameProblem) throw new VolConflict(400, 'bad_request', nameProblem);
  if (opts.fsType === 'sharedfs') {
    // Its history is the metadata service's, kept on the default policy (vol/sharedfsHistory.ts).
    if (opts.retention) throw new VolConflict(400, 'bad_request', 'retention applies to Disks only: a Drive keeps its history on the default policy');
    return createSharedfsVolume(orgId, name!, temporary, opts.author, t0);
  }
  // Made at the org's new-volume class, not its ceiling: it grows on demand
  // (growOnDemand), and a mount's host costs scale with the image size. A
  // caller's own class (opts.sizeGiB) is one the org may have.
  const ceilingGiB = volLimits(orgId).volMaxGiB;
  const sizeGiB = opts.sizeGiB ?? volLimits(orgId).volNewGiB;
  if (opts.sizeGiB !== undefined && (!(VOL_SIZE_CLASSES_GIB as readonly number[]).includes(sizeGiB) || sizeGiB > ceilingGiB)) {
    throw new VolConflict(400, 'bad_request', `a volume is made at a size class within the organization's limit (${ceilingGiB} GiB), not ${sizeGiB} GiB`);
  }
  const { s3, format, gw, empty } = await emptyStart(sizeGiB);
  // Refusals that need no object storage come before any of it: a create
  // over the count limit or onto a taken name copied the empty image under a
  // volume id no row ever named, and nothing collects those.
  await assertCountQuota(db, orgId, { lock: false });
  if (!temporary) await assertNameFree(orgId, name!);
  const id = newVolumeId();
  const commitId = newCommitId();
  await copyCommitFiles(s3, platformEmptyDir(s3.cfg, sizeGiB), commitDir(s3.cfg, orgId, id, commitId));
  let init: CommitRecord | null = null;
  let row: VolumeRecord;
  try {
    row = await db.transaction(async (tx: Tx) => {
      await assertCountQuota(tx, orgId);
      // Before the insert: the new row's billing interval starts at the
      // instant pinned here, the one the legacy row's ends at.
      if (opts.legacyHandoff) opts.legacyHandoff.done = { at: await handoffLegacyBilling(tx, opts.legacyHandoff.legacyId, orgId, opts.legacyHandoff.at ?? null) };
      const now = new Date();
      const [v] = await tx.insert(volumes).values({
        id, orgId, name: name!, type: 'vol', driver: 'vold', kind: 'volume', state: 'available',
        sizeGb: sizeGiB, maxBytes: sizeGiB * GIB, backingType: 'local_nvme', mountPath: null, syncMode: SYNC_MODE,
        storageConfigFingerprint: gw.fingerprint, region: gw.region, gatewayHostId: gw.id,
        temporary, tempHeartbeatAt: temporary ? now : null, volFormat: format, createdBy: opts.author.userId ?? null, updatedAt: now,
        createMs: Date.now() - t0, retention: canonical(opts.retention),
      }).returning();
      init = await appendHead(tx, v, {
        id: commitId, kind: 'init', ref: { ...empty, commitId }, logicalBytes: 0, fileCount: 0,
        authorKind: opts.author.kind, authorId: opts.author.id, baseId: null,
      });
      const [fresh] = await tx.select().from(volumes).where(eq(volumes.id, id)).limit(1);
      return fresh;
    });
  } catch (e) {
    // Refused inside the transaction, past the early checks (a concurrent
    // create took the last slot or the name), so it rolled back: the copied
    // files are this create's alone and nothing else would remove them.
    if (e instanceof VolConflict || uniqueViolation(e)) await discardPreparedRestore({ id, orgId }, commitId);
    if (uniqueViolation(e)) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name });
    throw e;
  }
  if (init) void writeCommitJson(init);
  void publishVolume(row);
  return row;
}

/**
 * Where a block volume's first commit comes from: this control plane's
 * object store, the volume format, a gateway host on that store, and the
 * store's canonical empty image of `sizeGiB`. 503 while a piece is missing.
 * The empty-image receipt belongs to the host's object store, but the CP
 * performs the copy. Both must name the SAME store and namespace; accepting
 * any healthy host turned namespace drift into a CopyObject 500. A format 2
 * volume's gateway must read chunked blocks: with none, the caller waits for
 * one (503) rather than make a format 1 volume.
 */
async function emptyStart(sizeGiB: number) {
  const s3 = requireS3();
  const format = assertNewVolumeFormat(NEW_VOLUME_FORMAT);
  // Only commands go to this host here (the empty image); a file call later moves the gateway if it cannot be dialled.
  const gw = await pickGatewayHost(volStorageFingerprint(s3.cfg), null, undefined, 1, false);
  if (!gw) throw new VolConflict(503, 'unavailable', 'no volume-capable host matches this control plane\'s object storage configuration; retry shortly', { retry_after: 5 });
  const empty = await emptyImage(gw.fingerprint, sizeGiB);
  if (!empty) {
    await ensureEmptyImage(gw.fingerprint, sizeGiB, gw.id).catch((e) => console.warn(`[vol] mkempty enqueue: ${e?.message ?? e}`));
    throw new VolConflict(503, 'unavailable', 'volume storage is being initialized; retry shortly', { retry_after: 5 });
  }
  return { s3, format, gw, empty };
}

/**
 * Give a volume created as a shared volume a block history to convert into
 * (vol/driveToShared.ts rollbackDrive): its first commit, an empty image of
 * `sizeGiB` (as createVolume makes one), and the gateway fields a block
 * volume's file API needs. The volume stays shared: fs_type, size_gb and
 * max_bytes are the conversion's flip to change. A volume that already has
 * a head (an earlier run made it) is answered as it is.
 */
export async function addBlockHead(vol: VolumeRecord, sizeGiB: number, author: Author): Promise<VolumeRecord> {
  if (vol.headCommitId) return vol;
  const { s3, format, gw, empty } = await emptyStart(sizeGiB);
  const commitId = newCommitId();
  await copyCommitFiles(s3, platformEmptyDir(s3.cfg, sizeGiB), commitDir(s3.cfg, vol.orgId, vol.id, commitId));
  let init: CommitRecord | null = null;
  try {
    await db.transaction(async (tx: Tx) => {
      const [locked] = await tx.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1).for('update');
      if (!locked || locked.deletedAt) throw new VolConflict(404, 'volume_not_found', 'volume not found');
      if (locked.headCommitId) return; // another run made it meanwhile
      await tx.update(volumes).set({
        storageConfigFingerprint: gw.fingerprint, gatewayHostId: gw.id, volFormat: format, region: locked.region ?? gw.region,
      }).where(eq(volumes.id, vol.id));
      init = await appendHead(tx, locked, {
        id: commitId, kind: 'init', ref: { ...empty, commitId }, logicalBytes: 0, fileCount: 0,
        authorKind: author.kind, authorId: author.id, baseId: null,
      });
    });
  } catch (e) {
    await discardPreparedRestore(vol, commitId);
    throw e;
  }
  if (init) void writeCommitJson(init);
  else await discardPreparedRestore(vol, commitId);
  const [fresh] = await db.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1);
  return fresh!;
}

/**
 * A shared volume (vol/sharedfs.ts): only the row. Its namespace lives in the
 * metadata service, which makes it on the first mount; there is no image,
 * no commit and no gateway.
 *
 * Its history (commits, tags, restore, fork) is the metadata service's
 * snapshots (vol/sharedfsHistory.ts). TODO(sharedfs): sync and metering are
 * block-volume paths; each refuses or skips a sharedfs volume until it has a
 * shared-volume counterpart. Deleting one drops its metadata in the
 * background (vol/sharedfsDrop.ts), after which the chunk collector frees
 * the chunks no other volume names.
 */
/**
 * forkedFrom: the row of a fork being made. It starts out deleted
 * (FORK_CREATING), so nothing lists, mounts or bills it before its files are
 * there, and a control plane that stops half way leaves a row the reapers
 * drop at the metadata service like any deleted volume (sharedfsDrop.ts).
 * sfsFork makes it live once the fork exists.
 */
export async function createSharedfsVolume(orgId: string, name: string, temporary: boolean, author: Author, t0: number,
  forkedFrom?: { volumeId: string; stamp: string; mappedKeys?: string[] }): Promise<VolumeRecord> {
  const sizeGiB = volLimits(orgId).volMaxGiB;
  // Independent reads, in flight together (one round trip, not three); each
  // is still decided in the order below. The quota's room reads the org's
  // stored bytes, which the new, empty volume does not change.
  const countP = assertCountQuota(db, orgId, { lock: false });
  const nameP = temporary ? Promise.resolve() : assertNameFree(orgId, name);
  const meterP = import('./sharedfsMeter');
  const quotaP = meterP.then((m) => m.newSharedfsQuota(orgId, { maxBytes: sizeGiB * GIB, sizeGb: sizeGiB }));
  countP.catch(() => {}); nameP.catch(() => {}); quotaP.catch(() => {});
  await countP;
  await nameP;
  const id = newVolumeId();
  try {
    const row = await db.transaction(async (tx: Tx) => {
      await assertCountQuota(tx, orgId);
      const now = new Date();
      const [v] = await tx.insert(volumes).values({
        id, orgId, name, type: 'vol', driver: 'vold', kind: 'volume', fsType: 'sharedfs', state: 'available',
        sizeGb: sizeGiB, maxBytes: sizeGiB * GIB, backingType: 'local_nvme', mountPath: null, syncMode: SYNC_MODE,
        region: PT_REGION || null, temporary, tempHeartbeatAt: temporary ? now : null,
        createdBy: author.userId ?? null, updatedAt: now, createMs: Date.now() - t0,
        // A fork inherits the encoding of its files, never bucket access policy.
        ...(forkedFrom?.mappedKeys?.length ? { s3Config: { mapped_keys: forkedFrom.mappedKeys } } : {}),
        ...(forkedFrom ? {
          forkedFromVolumeId: forkedFrom.volumeId, forkedFromCommitId: forkedFrom.stamp || null,
          deletedAt: now, deletionStartedAt: now, deletionError: FORK_CREATING,
        } : {}),
      }).returning();
      return v as VolumeRecord;
    });
    if (!forkedFrom) void publishVolume(row);
    // the org and the quota before the first mount, or its mounts write
    // unbounded until the next metering pass
    await meterP
      .then(async (m) => m.registerSharedfsOrg(row.id, orgId, forkedFrom ? undefined : await quotaP))
      .catch((e: any) => console.warn(`[sharedfs] quota of ${row.id} not set at create: ${e?.message ?? e}`));
    return row;
  } catch (e) {
    if (uniqueViolation(e)) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name });
    throw e;
  }
}

/** deletion_error of a fork's row until the fork exists (createSharedfsVolume). */
export const FORK_CREATING = 'creating: ';

/**
 * Make a fork's row live: its files exist at the metadata service. Its size
 * and quota are those of the point it was made at, before any mount can
 * write. 409/403 when its name or the org's last volume was taken meanwhile.
 */
export async function publishSharedfsFork(row: VolumeRecord, f: { stamp: string; files?: number; bytes?: number }): Promise<VolumeRecord> {
  const logicalBytes = Math.max(0, Number(f.bytes ?? 0)), fileCount = Math.max(0, Number(f.files ?? 0));
  const meter = await import('./sharedfsMeter');
  await meter.registerSharedfsOrg(row.id, row.orgId, await meter.newSharedfsQuota(row.orgId, { maxBytes: row.maxBytes, sizeGb: row.sizeGb, logicalBytes }));
  try {
    const live = await db.transaction(async (tx: Tx) => {
      await assertCountQuota(tx, row.orgId);
      const [v] = await tx.update(volumes).set({
        deletedAt: null, deletionStartedAt: null, deletionError: null, updatedAt: new Date(),
        forkedFromCommitId: f.stamp, logicalBytes, fileCount,
      }).where(and(eq(volumes.id, row.id), eq(volumes.deletionError, FORK_CREATING))).returning();
      // the reapers took it for abandoned and are dropping it
      if (!v) throw new VolConflict(503, 'unavailable', 'the branch took too long to create; try again');
      return v as VolumeRecord;
    });
    void publishVolume(live);
    return live;
  } catch (e) {
    if (uniqueViolation(e)) throw new VolConflict(409, 'volume_exists', `a volume named ${row.name} already exists`, { name: row.name });
    throw e;
  }
}

/** 409 volume_exists when a live volume of the org already has this name (case-insensitive, as the unique index). */
export async function assertNameFree(orgId: string, name: string): Promise<void> {
  const [taken] = await db.select({ id: volumes.id }).from(volumes)
    .where(and(eq(volumes.orgId, orgId), sql`lower(${volumes.name}) = lower(${name})`, isNull(volumes.deletedAt), eq(volumes.driver, 'vold'))).limit(1);
  if (taken) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name });
}

/** A new volume whose head is a byte copy of `at` in `src`: blocks are shared, nothing is uploaded. */
/**
 * opts.cache: the fork is a volume cache entry's own volume (kind 'cache',
 * volcache/service.ts): hidden from the volume API, outside max_volumes (the
 * org's cache budget bounds it), and never grown (no sandbox mounts it; a
 * restore's fork of it grows as any fork does).
 */
export async function forkVolume(src: VolumeRecord, at: CommitRecord, name: string, author: Author, opts: { root?: boolean; cache?: boolean; sizeGiB?: number } = {}): Promise<VolumeRecord> {
  const t0 = Date.now();
  const nameProblem = volumeNameProblem(name);
  if (nameProblem) throw new VolConflict(400, 'bad_request', nameProblem);
  const s3 = requireS3();
  // Refusals that need no object storage come before any of it: a fork over
  // the count limit or onto a taken name copied the source's files under a
  // volume id no row ever named, and nothing collects those.
  const counted = !opts.root && !opts.cache;
  if (counted) await assertCountQuota(db, src.orgId, { lock: false });
  await assertNameFree(src.orgId, name);
  const id = newVolumeId();
  const commitId = newCommitId();
  // A just-made commit's image.json and index.bin may still be held in
  // Postgres (inline metadata): put them in S3 before copying them.
  await ensureMetaFlushed(at);
  const srcDir = commitDir(s3.cfg, src.orgId, src.id, at.id);
  const dstDir = commitDir(s3.cfg, src.orgId, id, commitId);
  // At least the size a new volume of the org is made at (vol/grow.ts), never
  // its ceiling: from there it grows on demand like any volume
  // (growOnDemand), so a fork of a volume that holds little stays cheap to
  // mount. At most VOL_EAGER_EMPTY_MAX_GIB: an ext4 made at 100 GiB or less
  // does not stretch to the classes an override reaches past VOL_GROW_MAX_GIB
  // (past about 64 TiB its inode count overflows); a larger class is reached
  // by a create at that class, whose empty image is made for it. A root disk
  // keeps its sandbox's size: that is /resize's to change. A caller's own
  // class (opts.sizeGiB, a runner cache's size_gb) can take it further, as
  // far as a volume grows on demand (VOL_GROW_MAX_GIB) within the org's limit.
  const eager = Math.min(volLimits(src.orgId).volNewGiB, VOL_EAGER_EMPTY_MAX_GIB);
  const asked = opts.sizeGiB ? Math.min(opts.sizeGiB, volLimits(src.orgId).volMaxGiB, VOL_GROW_MAX_GIB) : 0;
  const growTo = opts.root || opts.cache || !retiredBool(K.VOL_FORK_GROW, true) ? 0 : Math.max(eager, asked) * GIB;
  const grown = growTo > Number(at.sizeBytes) ? await growCommitFiles(s3, src.orgId, at, srcDir, dstDir, growTo) : null;
  if (!grown) await copyCommitFiles(s3, srcDir, dstDir, !indexPending(at), true);
  const ref = { ...refOf(at), ...(grown ?? {}) };
  let head: CommitRecord | null = null;
  let row: VolumeRecord;
  try {
    row = await db.transaction(async (tx: Tx) => {
      // The source version, read again: a redaction may have landed while its
      // files were copied (assertVersionUnchanged).
      await assertVersionUnchanged(tx, src, at);
      // The root disk of a forked sandbox belongs to that sandbox (rootVolume.ts): not counted.
      if (counted) await assertCountQuota(tx, src.orgId);
      const now = new Date();
      const gib = Math.ceil(ref.sizeBytes / GIB);
      const [v] = await tx.insert(volumes).values({
        id, orgId: src.orgId, name, type: 'vol', driver: 'vold', kind: opts.cache ? CACHE_VOLUME_KIND : 'volume', state: 'available',
        sizeGb: gib, maxBytes: ref.sizeBytes, backingType: 'local_nvme', mountPath: opts.root ? '/' : null,
        // A data volume's fork is SYNC_MODE; a root disk keeps its source's
        // (it is never synced into).
        syncMode: opts.root ? (src.syncMode ?? 'git') : SYNC_MODE,
        ...(src.s3Config?.mapped_keys?.length ? { s3Config: { mapped_keys: src.s3Config.mapped_keys } } : {}),
        storageConfigFingerprint: src.storageConfigFingerprint, region: src.region, gatewayHostId: src.gatewayHostId,
        // Format 2 whatever the source's format. The head shares the
        // source's blocks: recipes, or a format 1 source's whole blocks,
        // which have no recipe. A format 2 read looks for the recipe first
        // and, finding none, reads blocks/<sha> (volimg/store.go S3Store.Get),
        // so a cold read of such a block costs one extra request; what the
        // fork writes from then on is chunked. The sweep keeps a chunked
        // volume's whole blocks live (vol/sweep.ts). Inheriting the
        // source's format kept every fork of a format 1 volume, and every
        // fork of that fork, in format 1.
        forkedFromVolumeId: src.id, forkedFromCommitId: at.id, volFormat: assertNewVolumeFormat(NEW_VOLUME_FORMAT), createdBy: author.userId ?? null, updatedAt: now,
        createMs: Date.now() - t0,
      }).returning();
      head = await appendHead(tx, v, {
        id: commitId, kind: 'fork', ref: { ...ref, commitId }, logicalBytes: Number(at.logicalBytes), fileCount: Number(at.fileCount),
        authorKind: author.kind, authorId: author.id, baseId: at.id,
      });
      await (await import('./fastack')).copyPendingToFork(tx, src.id, at, { volumeId: id, commitId });
      const [fresh] = await tx.select().from(volumes).where(eq(volumes.id, id)).limit(1);
      return fresh;
    });
  } catch (e) {
    // Refused inside the transaction, past the early checks (a concurrent
    // create took the last slot or the name), so it rolled back: the copied
    // files are this fork's alone and nothing else would remove them.
    if (e instanceof VolConflict || uniqueViolation(e)) await discardPreparedRestore({ id, orgId: src.orgId }, commitId);
    if (uniqueViolation(e)) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name });
    throw e;
  }
  if (head) void writeCommitJson(head);
  void publishVolume(row);
  return row;
}

/**
 * What keeps a volume's head from moving to a grown image: a writer that
 * could still commit on the current one. A live writable mount or an open
 * node replica (their commits would be merged, which is safe, see
 * submitCommit, but would stay merges until they remount); any exclusive
 * mount, parked ones included (one writer that only fast-forwards the head
 * it holds: a head moved under it fences it for good); a merge queued or
 * running (its hand-off is judged against the head it was dispatched on).
 * A parked shared mount is not: a start re-points it at head.
 */
const growBlocked = (volumeId: string) => sql`
  SELECT EXISTS (SELECT 1 FROM volume_mounts WHERE volume_id = ${volumeId} AND unmounted_at IS NULL
                    AND (exclusive OR (NOT read_only AND state IN (${sql.join(LIVE_MOUNT_STATES.map((s) => sql`${s}`), sql`, `)}))))
      OR EXISTS (SELECT 1 FROM volume_merge_jobs WHERE volume_id = ${volumeId} AND state IN ('pending', 'running')) AS blocked`;

const growing = new Map<string, Promise<VolumeRecord | null>>();

/**
 * Move a volume up one size class when its filesystem is past
 * GROW_AT_FULLNESS (vol/grow.ts growTarget), up to its org's volMaxGiB, so
 * nobody picks a size or hits one while a bigger class is allowed. Called as
 * a writable mount is prepared, before it reads the head: the mount opens on
 * the bigger image and the guest grows its ext4 into it, online (invm-agent
 * growMountedVolume). A mount cannot grow while it runs (a ublk device keeps
 * its size), so this is the one point a volume grows at.
 *
 * The new head is a `restore` commit of the old head on the bigger image:
 * the same files and blocks, the new space holes (nothing is uploaded), and
 * stats.grown_from_bytes says why it is there. It moves the head only while
 * nothing else writes the volume (growBlocked); a volume in use grows at a
 * mount after its writers have left. A volume whose head is not durable yet
 * (fast-acknowledged blocks still on a host) or whose index has not landed
 * waits too: both are settled against the head they were made on.
 *
 * Returns the volume as grown, or null when it stays (most calls: a check of
 * the row in hand, no round trip). Never throws and never shrinks: a failure
 * leaves the volume as it was, and a full one answers ENOSPC in the guest as
 * before.
 */
export async function growOnDemand(vol: VolumeRecord): Promise<VolumeRecord | null> {
  if (vol.mountPath === '/' || vol.deletedAt || !vol.headCommitId) return null;
  const to = growTarget({ sizeBytes: volumeSizeCap(vol), logicalBytes: Number(vol.logicalBytes), fileCount: Number(vol.fileCount) }, volLimits(vol.orgId).volMaxGiB);
  if (!to || Number(vol.durableSeq) < Number(vol.commitSeq)) return null;
  const running = growing.get(vol.id);
  if (running) return running;
  const p = growHead(vol, to).catch((e: any) => {
    console.warn(`[vol] grow ${vol.id} to ${to}: ${e?.message ?? e} (stays at its size)`);
    return null;
  }).finally(() => growing.delete(vol.id));
  growing.set(vol.id, p);
  return p;
}

/**
 * Grow the head's image to `to` bytes now (a size class), as growOnDemand
 * does on a mount: a conversion to block grows the image to what the shared
 * side holds before it writes (vol/driveToShared.ts rollbackDrive). The
 * row's size_gb and max_bytes stay: the volume is still shared, and those
 * are its shared quota until the conversion's flip sets them from the head.
 * null: not grown (already that big, or a redaction got there first).
 */
export async function growHeadTo(vol: VolumeRecord, to: number): Promise<VolumeRecord | null> {
  if (vol.mountPath === '/' || vol.deletedAt || !vol.headCommitId) return null;
  return growHead(vol, to, { keepRowSize: true });
}

async function growHead(vol: VolumeRecord, to: number, opts: { keepRowSize?: boolean } = {}): Promise<VolumeRecord | null> {
  const [pre] = await db.execute(growBlocked(vol.id)) as Array<{ blocked: boolean }>;
  if (pre?.blocked) return null;
  const head = await commitById(vol.headCommitId!);
  if (!head || head.purgedAt || indexPending(head) || Number(head.sizeBytes) >= to) return null;
  const s3 = requireS3();
  await ensureMetaFlushed(head);
  const commitId = newCommitId();
  const grown = await growCommitFiles(s3, vol.orgId, head, commitDir(s3.cfg, vol.orgId, vol.id, head.id), commitDir(s3.cfg, vol.orgId, vol.id, commitId), to);
  if (!grown) return null;
  let row: CommitRecord | null = null;
  try {
    row = await db.transaction(async (tx: Tx) => {
      // The lock every mount create of this volume takes (createMounts.ts),
      // tried, not waited for: a create in flight wins, and the next mount
      // asks again.
      const [{ ok }] = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`rootvol:${vol.id}`})) AS ok`) as Array<{ ok: boolean }>;
      if (!ok) return null;
      const [locked] = await tx.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.headCommitId !== head.id || Number(locked.durableSeq) < Number(locked.commitSeq)) return null;
      // The head's image was grown above, before any lock: a redaction that
      // scrubbed the head since would get its bytes back in the new head.
      // Read again under the volume lock (volume, then version: the
      // redaction's order), as a restore and a fork do (409 version_changed:
      // the volume stays at its size, and the next mount grows it).
      await assertVersionUnchanged(tx, locked, head);
      const [now] = await tx.execute(growBlocked(vol.id)) as Array<{ blocked: boolean }>;
      if (now?.blocked) return null;
      const c = await appendHead(tx, locked, {
        id: commitId, kind: 'restore', ref: { ...refOf(head), ...grown, commitId }, logicalBytes: Number(head.logicalBytes), fileCount: Number(head.fileCount),
        authorKind: 'system', authorId: null, baseId: head.id, stats: { grown_from_bytes: Number(head.sizeBytes) },
      });
      if (!opts.keepRowSize) await tx.update(volumes).set({ sizeGb: Math.ceil(grown.sizeBytes / GIB), maxBytes: grown.sizeBytes }).where(eq(volumes.id, vol.id));
      return c;
    });
  } catch (e) {
    await discardPreparedRestore(vol, commitId);
    throw e;
  }
  if (!row) {
    await discardPreparedRestore(vol, commitId);
    return null;
  }
  const c = row as CommitRecord;
  console.log(`[vol] grew ${vol.id} from ${Number(head.sizeBytes)} to ${grown.sizeBytes} bytes at ${c.id}`);
  void writeCommitJson(c);
  notifyVol(headKey(vol.id));
  // The same files: a read-only view of the old head is current, not behind.
  void scheduleDriveSyncSameTree(vol.id, head.id, c.id);
  const [fresh] = await db.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1);
  return fresh ?? null;
}

/** A new head (kind `restore`) whose image is a byte copy of `to`. Pending merges land on top of it. */
export async function restoreVolume(vol: VolumeRecord, to: CommitRecord, author: Author): Promise<CommitRecord> {
  const commitId = await prepareRestore(vol, to);
  const row = await db.transaction(async (tx: Tx) => {
    const [locked] = await tx.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1).for('update');
    if (!locked || locked.deletedAt) throw new VolConflict(404, 'volume_not_found', 'volume not found');
    return appendRestore(tx, locked, to, commitId, author);
  }).catch(async (e: unknown) => {
    // Refused inside the transaction: the copied files are this restore's alone.
    if (e instanceof VolConflict) await discardPreparedRestore(vol, commitId);
    throw e;
  });
  restored(row);
  return row;
}

/**
 * A restore's S3 half: the restore commit's files, copied from `to` under a
 * new commit id, before any lock is taken (S3 is slow and can be down). The
 * id is the restore's until appendRestore lands it; one never appended
 * leaves unreferenced files only.
 */
export async function prepareRestore(vol: VolumeRecord, to: CommitRecord): Promise<string> {
  const s3 = requireS3();
  const commitId = newCommitId();
  await ensureMetaFlushed(to);
  await copyCommitFiles(s3, commitDir(s3.cfg, vol.orgId, vol.id, to.id), commitDir(s3.cfg, vol.orgId, vol.id, commitId), !indexPending(to), true);
  return commitId;
}

/**
 * The files of a prepared restore (or a fork) whose transaction is known to
 * have rolled back (its own work threw, so no COMMIT was sent), removed best
 * effort. The
 * caller never calls it for an error that may have hit the COMMIT itself; the
 * row check is a second guard only.
 */
export async function discardPreparedRestore(vol: Pick<VolumeRecord, 'id' | 'orgId'>, commitId: string): Promise<void> {
  try {
    const [row] = await db.select({ id: volumeCommits.id }).from(volumeCommits).where(eq(volumeCommits.id, commitId)).limit(1);
    if (row) return;
    const s3 = requireS3();
    const dir = commitDir(s3.cfg, vol.orgId, vol.id, commitId);
    await Promise.all(['image.json', 'index.bin', BOOT_TRACE_FILE].map((f) => deleteObject(s3, `${dir}${f}`).catch(() => {})));
  } catch (e: any) {
    console.warn(`[vol] discard prepared restore ${vol.id}/${commitId}: ${e?.message ?? e}`);
  }
}

/**
 * A version a restore, a fork or a grow copied before its transaction, read
 * again FOR SHARE inside it: 410 when it was redacted since, 404 when it was
 * purged, 409 version_changed (retryable) when a redaction gave it a new
 * image since it was read (the copied files are the old image). A
 * redaction's final transaction locks the same row FOR UPDATE, so the two
 * never interleave.
 */
export async function assertVersionUnchanged(tx: Tx, vol: Pick<VolumeRecord, 'name'>, c: CommitRecord): Promise<void> {
  const [now] = await tx.select({ id: volumeCommits.id, redactedAt: volumeCommits.redactedAt, purgedAt: volumeCommits.purgedAt, imageSha: volumeCommits.imageSha })
    .from(volumeCommits).where(eq(volumeCommits.id, c.id)).limit(1).for('share');
  if (now?.redactedAt) throw versionRedacted(vol, now);
  if (!now || now.purgedAt) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit ${JSON.stringify(c.id)}`, { ref: c.id });
  if (now.imageSha !== c.imageSha) {
    throw new VolConflict(409, 'version_changed', `version ${c.id} was rewritten while this request copied it (a redaction scrubbed it); retry`, { commit_id: c.id, retryable: true, retry_after: 1 });
  }
}

/** A restore's head move, in the caller's transaction, on the volume row it locked FOR UPDATE. */
export async function appendRestore(tx: Tx, locked: VolumeRecord, to: CommitRecord, commitId: string, author: Author, opts: { rewind?: boolean } = {}): Promise<CommitRecord> {
  // A fast-ack loss's rewind (fastack.ts claimAndRewind) is not refused by a
  // live writer: the head it would keep names a block in no store, and the
  // same transaction marks that writer's mounts lost.
  if (!opts.rewind) await (await import('./rootVolume')).assertRootRestorable(tx, locked.id);
  // `to` was resolved, and its files copied, before the volume was locked: a
  // redaction (vol/redact.ts) or a purge may have landed since. Read it again
  // FOR SHARE, so a redaction that has not committed yet waits for this one.
  // Not a fast-ack rewind: its lost writer's pending blocks sit on versions
  // every redaction of the volume checks, which block it (redact.ts
  // blockersOf unflushed), so none runs while a rewind can.
  if (!opts.rewind) await assertVersionUnchanged(tx, locked, to);
  return appendHead(tx, locked, {
    id: commitId, kind: 'restore', ref: { ...refOf(to), commitId }, logicalBytes: Number(to.logicalBytes), fileCount: Number(to.fileCount),
    authorKind: author.kind, authorId: author.id, baseId: to.id, onBehalfOf: author.onBehalfOf ?? null, message: author.message ?? null,
  });
}

/** What follows a restore once its transaction committed. */
export function restored(row: CommitRecord): void {
  void writeCommitJson(row);
  notifyVol(headKey(row.volumeId));
  void scheduleDriveSync(row.volumeId);
}

/**
 * PATCH: a rename, a durability change and a retention change as one
 * update. Every field is validated before anything is written, so a request
 * that is refused (a bad or taken name, a temporary volume, a bad retention)
 * changes nothing, not half of itself. sync_mode is not a setting (SYNC_MODE):
 * the route accepts and ignores it, and a volume made in 'git' moves to drive
 * only through the converter (vol/convertSyncMode.ts), which checks it is safe to.
 *
 * A retention change is never refused for what it drops: from never_expire to
 * a window (or the default), the next retention run expires the history
 * outside the new rule. The same transaction drops the volume's retention
 * mark (vol/gc.ts nextRetentionVisit), so that next run reads it.
 */
export async function updateVolume(vol: VolumeRecord, patch: { name?: unknown; durability?: unknown; retention?: unknown }): Promise<{ row: VolumeRecord; renamed: boolean; durabilityChanged?: boolean; retentionChanged?: boolean }> {
  const retention = parseRetention(patch.retention);
  // null (the default) is accepted on a shared volume: it is what one has. No shared volume
  // carries a setting: create and PATCH refuse one, and the drive-to-shared move skips a
  // volume that has one (vol/driveToShared.ts driveBlocker).
  if (retention && fsTypeOf(vol) === 'sharedfs') {
    throw new VolConflict(400, 'bad_request', 'retention applies to Disks only: a Drive keeps its history on the default policy');
  }
  const retentionChanged = retention !== undefined && !sameRetention(retention, vol.retention);
  // What an acknowledged fsync survives (milestone A). It applies from each
  // mount's next start: a running mount keeps the level it opened with.
  let durability: 'async' | 'fsync' | undefined;
  if (patch.durability !== undefined) {
    if (patch.durability !== 'async' && patch.durability !== 'fsync') throw new VolConflict(400, 'bad_request', 'durability must be "async" or "fsync"');
    durability = patch.durability;
  }
  const durabilityChanged = durability !== undefined && durability !== (vol.durability ?? 'async');
  let name: string | undefined;
  if (patch.name !== undefined && patch.name !== vol.name) {
    if (vol.temporary) throw new VolConflict(400, 'bad_request', 'a temporary volume cannot be renamed');
    const nameProblem = volumeNameProblem(patch.name);
    if (nameProblem) throw new VolConflict(400, 'bad_request', nameProblem);
    name = patch.name as string;
  }
  if (name === undefined && !durabilityChanged && !retentionChanged) return { row: vol, renamed: false, durabilityChanged: false, retentionChanged: false };
  try {
    const row = await db.transaction(async (tx: Tx) => {
      const [r] = await tx.update(volumes).set({
        ...(name !== undefined ? { name } : {}), ...(durabilityChanged ? { durability } : {}),
        ...(retentionChanged ? { retention: canonical(retention) } : {}), updatedAt: new Date(),
        // A setting only on a block volume, also against a drive-to-shared move that
        // flipped it after this request read it (vol/driveToShared.ts).
      }).where(and(eq(volumes.id, vol.id), isNull(volumes.deletedAt), retentionChanged && retention ? eq(volumes.fsType, 'block') : undefined)).returning();
      if (!r && retentionChanged && retention) {
        const [live] = await tx.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.id, vol.id), isNull(volumes.deletedAt))).limit(1);
        if (live) throw new VolConflict(400, 'bad_request', 'retention applies to Disks only: a Drive keeps its history on the default policy');
      }
      if (!r) throw new VolConflict(404, 'volume_not_found', 'volume not found');
      if (retentionChanged) await tx.delete(volumeRetentionMarks).where(eq(volumeRetentionMarks.volumeId, vol.id));
      return r as VolumeRecord;
    });
    if (name !== undefined) void publishVolume(row);
    return { row, renamed: name !== undefined, durabilityChanged, retentionChanged };
  } catch (e) {
    if (uniqueViolation(e)) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name });
    throw e;
  }
}

/**
 * Why an owned volume (delete_with_sandbox) must NOT be reaped after all,
 * re-read under its lock; null when it still belongs to a sandbox that is
 * gone. Kept when: it is no longer owned (a later mount released it); its
 * owner still exists; or any other sandbox mounted it since its owner did
 * (a mount from before the release existed, or one that raced it). An
 * orphan nobody was handed (attached_to unset) is reaped only if no
 * sandbox ever mounted it.
 */
async function ownershipLapsed(tx: Tx, v: VolumeRecord): Promise<string | null> {
  if (!v.deleteWithSandbox) return 'no longer owned by a sandbox';
  if (v.attachedTo) {
    const [owner] = await tx.execute(sql`SELECT deleted_at FROM sandboxes WHERE id = ${v.attachedTo}`) as Array<{ deleted_at: Date | null }>;
    if (owner && !owner.deleted_at) return `its sandbox ${v.attachedTo} still exists`;
    const [other] = await tx.execute(sql`
      SELECT m.sandbox_id FROM volume_mounts m
       WHERE m.volume_id = ${v.id} AND m.sandbox_id <> ${v.attachedTo}
         AND m.created_at >= COALESCE((SELECT min(o.created_at) FROM volume_mounts o WHERE o.volume_id = ${v.id} AND o.sandbox_id = ${v.attachedTo}), '-infinity'::timestamptz)
       LIMIT 1`) as Array<{ sandbox_id: string }>;
    return other ? `sandbox ${other.sandbox_id} mounted it after its owner did` : null;
  }
  const [any] = await tx.execute(sql`SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${v.id} LIMIT 1`) as Array<{ sandbox_id: string }>;
  return any ? `sandbox ${any.sandbox_id} mounted it and it was never handed to one` : null;
}

/** Soft delete. Refused while any mount pins the volume; blocks are reclaimed by the sweep after 48 h. */
export type DeleteResult = { ok: true } | { busy: Array<typeof volumeMounts.$inferSelect> } | { kept: string };

export async function deleteVolume(vol: VolumeRecord, opts: { ownerReap?: boolean } = {}): Promise<DeleteResult> {
  const r = await deleteVolumeRow(vol, opts);
  if ('ok' in r) {
    void unpublishVolume(vol.id);
    // its metadata, then its chunks: after the response (vol/sharedfsDrop.ts)
    if (fsTypeOf(vol) === 'sharedfs') void import('./sharedfsDrop').then((m) => m.kickSharedfsDrop(vol.id));
    // A connected bucket's records, in batches after the response (a deleted
    // volume's row is never hard-deleted, so nothing cascades them).
    void import('./source/service').then((m) => m.purgeVolumeSourceRecords(vol.id)).catch(() => {});
  }
  return r;
}

async function deleteVolumeRow(vol: VolumeRecord, opts: { ownerReap?: boolean }): Promise<DeleteResult> {
  return db.transaction(async (tx: Tx) => {
    // Every delete takes the lock a create or attach takes to mount the
    // volume, first. prepareMounts reads the volume outside their
    // transactions, so without it a delete could land between that read and
    // the mount row's insert: a sandbox writing into a deleted volume, its
    // commits refused forever. Under the lock, a mount committed first is
    // seen below (busy), and a mount after it finds the volume deleted
    // (rootVolume.ts assertVolumeLive). The reaper of an owned
    // (delete_with_sandbox) volume relies on the same order: a mount that
    // releases the ownership is either seen below or waits for the delete.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${vol.id}`}))`);
    // NO KEY UPDATE, not UPDATE: the create inserts its mount row (whose
    // foreign key holds KEY SHARE on this row) before it takes the lock
    // above, and FOR UPDATE would wait on that while the create waits on us.
    const [locked] = await tx.select().from(volumes).where(eq(volumes.id, vol.id)).limit(1).for('no key update');
    if (!locked || locked.deletedAt) return { ok: true } as const;
    if (opts.ownerReap && locked.mountPath !== '/') {
      const kept = await ownershipLapsed(tx, locked);
      if (kept) return { kept };
    }
    if (!opts.ownerReap) {
      // A sandbox boots from it: deleting it would leave that sandbox with no
      // disk to start. The sandbox's delete takes a volume it owns with it.
      const [root] = await tx.select({ sandboxId: volumeMounts.sandboxId }).from(volumeMounts)
        .where(and(eq(volumeMounts.volumeId, vol.id), eq(volumeMounts.mountPath, '/'), isNull(volumeMounts.unmountedAt))).limit(1);
      if (root) {
        throw new VolConflict(409, 'root_volume_in_use', `volume ${locked.name} is the root disk of sandbox ${root.sandboxId}; delete the sandbox instead`, { sandbox_id: root.sandboxId });
      }
      // Mounted exclusively (the work volume): a stopped sandbox's next start
      // needs it as much as its root disk.
      const [excl] = await tx.select({ sandboxId: volumeMounts.sandboxId }).from(volumeMounts)
        .where(and(eq(volumeMounts.volumeId, vol.id), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt))).limit(1);
      if (excl) {
        throw new VolConflict(409, 'volume_in_use', `volume ${locked.name} is mounted exclusively by sandbox ${excl.sandboxId}; delete the sandbox instead`, { sandbox_id: excl.sandboxId });
      }
    }
    // A lost mount that was never ended pins the volume like a parked one:
    // the sandbox's next start remounts it, and a host declared lost
    // (markHostMountsLost) may come back with the VM still writing into it.
    // Deleted under it, that VM's commits were refused for good. Detaching
    // it, or deleting its sandbox, ends the row.
    // A held optional mount (retry_at set) holds no data: it never keeps a
    // volume from being deleted; its retry then ends it volume_not_found.
    const busy = await tx.select().from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.retryAt), or(
        inArray(volumeMounts.state, [...BUSY_MOUNT_STATES]),
        and(eq(volumeMounts.state, 'lost'), isNull(volumeMounts.unmountedAt)),
      )));
    if (busy.length) return { busy };
    const now = new Date();
    // DESTROY(volume-delete)
    // A shared volume's metadata is dropped after this returns
    // (vol/sharedfsDrop.ts); deletion_completed_at marks it done.
    await tx.update(volumes).set({ deletedAt: now, state: 'deleted', updatedAt: now,
      ...(fsTypeOf(locked) === 'sharedfs' ? { deletionStartedAt: now } : {}) }).where(eq(volumes.id, vol.id));
    // A connected bucket goes with it: its keys are forgotten now, not when
    // the row is purged, and a run still going stops at its next progress
    // write. Its records are deleted in batches after this commits
    // (source/service.ts purgeVolumeSourceRecords; the leader's sweep if not).
    await tx.execute(sql`UPDATE volume_sources SET disconnected_at = now(), keys_enc = NULL, pending_batch = NULL
                          WHERE volume_id = ${vol.id} AND disconnected_at IS NULL`);
    await tx.execute(sql`UPDATE volume_source_runs SET state = 'failed', finished_at = now(),
                                error = '{"code": "volume_deleted", "message": "the volume was deleted"}'::jsonb
                          WHERE volume_id = ${vol.id} AND state IN ('queued', 'running')`);
    return { ok: true } as const;
  });
}

// ── list / history / tags ─────────────────────────────────────────────────

export async function listVolumes(orgId: string, opts: { limit: number; before?: string | null; includeTemporary: boolean; q?: string | null; ids?: string[] }) {
  // The cursor is a volume id; anything else used to page past nothing and
  // answer an empty list as if the org had no volumes.
  if (opts.before && !VOLUME_ID_RE.test(opts.before)) throw new VolConflict(400, 'bad_request', 'before must be a volume id (the next_cursor of a previous page)');
  // q: a case-insensitive part of the name, or the start of the id.
  const q = (opts.q ?? '').trim().slice(0, 100);
  const like = q.replace(/[\\%_]/g, (m) => `\\${m}`);
  const rows = await db.select().from(volumes).where(and(
    eq(volumes.orgId, orgId), eq(volumes.driver, 'vold'), isNull(volumes.deletedAt), notCacheVolume,
    opts.includeTemporary ? sql`true` : eq(volumes.temporary, false),
    opts.before ? lt(volumes.id, opts.before) : sql`true`,
    q ? sql`(${volumes.name} ILIKE ${`%${like}%`} OR ${volumes.id} LIKE ${`${like}%`})` : sql`true`,
    // A volume-scoped API key lists only the volumes it names (volumeScope.ts).
    opts.ids ? (opts.ids.length ? inArray(volumes.id, opts.ids) : sql`false`) : sql`true`,
  )).orderBy(desc(volumes.id)).limit(opts.limit + 1);
  const page = rows.slice(0, opts.limit);
  const ids = page.map((r) => r.id);
  const [counts, who, summary] = await Promise.all([liveMountCounts(ids), liveMountSandboxes(ids), liveMountSummaries(orgId, ids)]);
  return {
    // mounted_by: up to three of the sandboxes behind live_mounts, list only.
    // mount_summary: distinct sandboxes, read-only mounts and their creators, list only.
    volumes: page.map((r) => ({
      ...serializeVolume(r, counts.get(r.id) ?? 0), mounted_by: who.get(r.id) ?? [], mount_summary: summary.get(r.id) ?? NO_MOUNTS,
    })),
    next_cursor: rows.length > opts.limit ? page[page.length - 1]!.id : null,
  };
}

export async function history(vol: VolumeRecord, opts: { limit: number; before?: string | null; includeSide: boolean }) {
  // The cursor names a commit of this volume. One that does not exist made
  // the row comparison NULL and the page empty, which read as "no history".
  if (opts.before) {
    const bad = () => new VolConflict(400, 'bad_request', 'before must be a commit id of this volume (the next_cursor of a previous page)', { before: opts.before });
    if (!COMMIT_ID_RE.test(opts.before)) throw bad();
    const [c] = await db.select({ id: volumeCommits.id }).from(volumeCommits)
      .where(and(eq(volumeCommits.id, opts.before), eq(volumeCommits.volumeId, vol.id))).limit(1);
    if (!c) throw bad();
  }
  const rows = await db.select().from(volumeCommits).where(and(
    eq(volumeCommits.volumeId, vol.id),
    opts.includeSide ? sql`true` : eq(volumeCommits.onHead, true),
    // A redacted version stays listed, as its tombstone (redacted_at set).
    or(isNull(volumeCommits.expiredAt), isNotNull(volumeCommits.redactedAt)),
    // Commit ids are minted by writers when a commit starts, so they do not
    // order the chain; (created_at, id) does, and the cursor is the last id seen.
    opts.before
      ? sql`(${volumeCommits.createdAt}, ${volumeCommits.id}) < (SELECT c.created_at, c.id FROM volume_commits c WHERE c.id = ${opts.before})`
      : sql`true`,
  )).orderBy(desc(volumeCommits.createdAt), desc(volumeCommits.id)).limit(opts.limit + 1);
  const page = rows.slice(0, opts.limit);
  const tags = await tagsFor(vol.id, page.map((r) => r.id));
  return {
    commits: page.map((r) => serializeCommit(r, tags.get(r.id) ?? [])),
    next_cursor: rows.length > opts.limit ? page[page.length - 1]!.id : null,
  };
}

export async function rewriteTagsJson(vol: VolumeRecord): Promise<void> {
  const s3 = volS3();
  if (!s3) return;
  const rows = await db.select().from(volumeTags).where(eq(volumeTags.volumeId, vol.id));
  const map: Record<string, string> = {};
  for (const r of rows) map[r.name] = r.commitId;
  await putObject(s3, tagsKey(s3.cfg, vol.orgId, vol.id), tagsJson(map), 'application/json')
    .catch((e) => console.warn(`[vol] tags.json ${vol.id}: ${e?.message ?? e}`));
}

export const serializeTag = (t: typeof volumeTags.$inferSelect) => ({ name: t.name, commit_id: t.commitId, created_at: iso(t.createdAt) });

export async function putTag(vol: VolumeRecord, name: string, commit: CommitRecord) {
  if (!validTagName(name)) throw new VolConflict(400, 'bad_request', TAG_NAME_RULE, { tag: name });
  // Each tag pins its commit's blocks forever, and tags.json is rewritten
  // whole on every change: bounded per volume. Moving an existing tag is free.
  // The count and the insert run under one per-volume lock: checked apart,
  // concurrent new tags each saw room for themselves and the cap was passed.
  const max = maxTags();
  const row = await db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`voltags:${vol.id}`}))`);
    // The version again, FOR SHARE: a redaction's final transaction locks it
    // FOR UPDATE and deletes its tags (vol/redact.ts). One that committed
    // since `commit` was read is seen here (410); one in flight is waited
    // for, or waits for this tag and then deletes it. The tag row's foreign
    // key takes KEY SHARE on the volume row, which the redaction's NO KEY
    // UPDATE lets through: this read is what orders the two.
    const [cur] = await tx.execute(sql`SELECT redacted_at FROM volume_commits WHERE id = ${commit.id} FOR SHARE`) as Array<{ redacted_at: Date | string | null }>;
    if (cur?.redacted_at) throw versionRedacted(vol, { id: commit.id, redactedAt: new Date(cur.redacted_at) });
    const [{ n }] = await tx.execute(sql`
      SELECT count(*)::int AS n FROM volume_tags WHERE volume_id = ${vol.id} AND name <> ${name}
    `) as any[];
    if (Number(n) >= max) throw new VolConflict(403, 'quota_exceeded', `a volume may have at most ${max} tags`, { limit: 'tags', max, used: Number(n), requested: 1 });
    const now = new Date();
    const [r] = await tx.insert(volumeTags).values({ volumeId: vol.id, name, commitId: commit.id, createdAt: now })
      .onConflictDoUpdate({ target: [volumeTags.volumeId, volumeTags.name], set: { commitId: commit.id, createdAt: now } })
      .returning();
    return r;
  });
  // A tag retains its commit; one that had expired but not yet been purged
  // comes back. Only while it is still unpurged: a purge that claimed it
  // since the read deletes its files (gc.ts purgeExpired), and a revived
  // row without them must never exist.
  if (commit.expiredAt) await db.update(volumeCommits).set({ expiredAt: null }).where(and(eq(volumeCommits.id, commit.id), isNull(volumeCommits.purgedAt)));
  await rewriteTagsJson(vol);
  return row;
}

export async function deleteTag(vol: VolumeRecord, name: string): Promise<boolean> {
  const gone = await db.delete(volumeTags).where(and(eq(volumeTags.volumeId, vol.id), eq(volumeTags.name, name))).returning();
  if (gone.length) await rewriteTagsJson(vol);
  return gone.length > 0;
}

export async function listTags(vol: VolumeRecord) {
  const rows = await db.select().from(volumeTags).where(eq(volumeTags.volumeId, vol.id)).orderBy(volumeTags.name);
  return rows.map(serializeTag);
}

/** Enqueue a host command outside any transaction (enqueueHostCommand wakes the host itself). */
export function enqueueNow(hostId: string, op: string, payload: unknown, sandboxId: string | null = null): Promise<string> {
  return enqueueHostCommand({ hostId, sandboxId, op, payload } as any);
}

// ── what restore, fork and tag may point at ───────────────────────────────

/**
 * The commit a restore, fork or tag of `c` really means. A head-chain commit,
 * or a whole-volume side commit (its image is the full volume as that writer
 * saw it), is itself. A sub_path mount's side commit is a DERIVED image
 * holding only that subdirectory at its root: restoring it would replace the
 * whole volume with one re-rooted subdirectory. It resolves to the merge
 * commit that folded it in, and is refused until that merge has happened.
 */
export async function restorableCommit(vol: VolumeRecord, c: CommitRecord): Promise<CommitRecord> {
  if (c.onHead) return c;
  const [job] = await db.select().from(volumeMergeJobs).where(eq(volumeMergeJobs.sideCommitId, c.id)).limit(1);
  // The commit row says so itself; the job row is the fallback for side
  // commits recorded before volume_commits.sub_path existed.
  const subPath = c.subPath || job?.subPath || '';
  if (!subPath) return c;
  if (job?.state === 'done' && job.resultCommitId) {
    const merged = await commitById(job.resultCommitId);
    if (merged && merged.volumeId === vol.id && !merged.purgedAt) return merged;
  }
  throw new VolConflict(409, 'conflict',
    `commit ${c.id} holds only the sub_path mount's subdirectory; restore, fork or tag the merge commit that folded it into the volume instead`,
    { commit_id: c.id, merge_state: job?.state ?? 'unknown' });
}

// ── stored-bytes budget ───────────────────────────────────────────────────

/**
 * Bytes reserved by open file writes and upload plans, and by upload plans
 * that ended without a commit in the last 48 h: their blocks were staged in
 * the org's namespace before any commit existed and stay there until the
 * sweep reclaims them. A plan that did commit is counted by its commit. A
 * plan reserves only the blocks the store lacked when it was planned, and a
 * cancelled or refused one only what it really stored (vol/files.ts).
 */
function pendingReserved(scope: SQL) {
  // Two sums, each over an index that holds only rows it can count (open
  // intents; upload plans not done), instead of one over every intent with
  // bytes the org ever had: finished ones stay for weeks. A row counts once:
  // the second sum skips what the first counted.
  return sql`(SELECT COALESCE(sum(pending_bytes), 0)::bigint FROM volume_commit_intents
              WHERE ${scope} AND state = 'active' AND pending_bytes > 0 AND lease_expires_at > now())
         + (SELECT COALESCE(sum(pending_bytes), 0)::bigint FROM volume_commit_intents
              WHERE ${scope} AND upload_id IS NOT NULL AND state <> 'done' AND pending_bytes > 0
                AND COALESCE(finished_at, lease_expires_at) > now() - interval '48 hours'
                AND NOT (state = 'active' AND lease_expires_at > now()))`;
}

/** One commit's uploaded bytes: raw blocks, before compression and dedup. */
const UPLOADED = sql`COALESCE((c.stats->>'uploadedBytes')::bigint, (c.stats->>'uploaded_bytes')::bigint, 0)`;

/**
 * THE STORED-BYTES MEASURE: the one the bill uses, for every limit.
 *
 * The bill charges a volume's unique_bytes (what the daily block sweep
 * measured: compressed, deduplicated) and bills the growth since that sweep
 * back to when its commits landed, capped at what those commits uploaded
 * (recordSweep). So what a volume will be billed for, as of now, is at most
 * unique_bytes plus every byte its commits uploaded since the sweep: mount
 * commits, file-API writes and upload plans alike. The budgets count exactly
 * that, plus what open writes and uploads have reserved. Between sweeps the
 * growth is the bill's own cap (raw uploads, before dedup and compression),
 * so a limit is stricter than the bill; the next sweep brings both to the
 * same measured number. With the org's volSettleUploads, a commit stored behind its
 * ack counts what it uploaded once that is proven (fastack.ts settledSql). One exception: a volume left unmeasured past
 * STORED_UNMEASURED_MS counts at most its size cap of growth (staleCapped).
 *
 * `growthSinceSweep` is the uploaded-since-sweep sum for the volumes `where`
 * selects. It reads volume_commit_uploads, the per-commit number (UPLOADED, or
 * less once settled) kept by triggers on volume_commits (0166), so the sum is an index-only range
 * per volume; read from volume_commits it was one wide heap page per commit
 * (prod 2026-11-01: ~11.6k pages for one org, 7-30 s, 503 at the 30 s timeout).
 */
const growthSinceSweep = (where: SQL) => sql`(SELECT COALESCE(sum(${staleCapped(sql`g.u`)}), 0)::bigint FROM volumes v
  CROSS JOIN LATERAL (SELECT COALESCE(sum(cu.uploaded_bytes), 0) AS u FROM volume_commit_uploads cu
                       WHERE cu.volume_id = v.id AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)) g
  WHERE ${where})`;

/**
 * A volume the block sweep has not measured for this long (its swept_at, or
 * its creation when never swept) is unmeasured, not growing: the sweep records
 * every volume of an org it measures each day, so this is a sweep that stopped
 * for its org (prod 2026-12-01..15: Kortix's sweep aborted every run on one
 * broken volume, and a ~82 GiB volume's raw uploads since counted 400 GiB, its
 * whole budget, refusing writes). The same 36 h the stale-sweep page uses.
 */
export const STORED_UNMEASURED_MS = 36 * 3_600_000;
/**
 * A volume's growth since its sweep, `u`, as the budgets count it (v is its
 * volumes row): all of it while the volume is measured; past
 * STORED_UNMEASURED_MS, at most its size cap. The raw uploads of days of
 * rewrites stand for nothing the store holds once dedup and the trash are
 * done with them, and without a measurement the estimate would otherwise only
 * grow, until it refuses every write. The bill is not this figure: it bills
 * the next sweep's measured rise (recordSweep), so capping the estimate can
 * only let a write pass, never change what is charged. The stale sweep pages
 * (alert-cron vol_org_unmeasured), so this is the time to repair it, not a
 * new steady state.
 */
const staleCapped = (u: SQL) => sql`CASE WHEN COALESCE(v.swept_at, v.created_at) < now() - make_interval(secs => ${STORED_UNMEASURED_MS / 1000})
    THEN least(${u}, COALESCE(v.max_bytes, v.size_gb::bigint * 1073741824)) ELSE ${u} END`;
/** The volumes the org budget counts: live v1 volumes that are not a root disk (volume_org_usage's rows). */
const orgCounted = (orgId: string) => sql`v.org_id = ${orgId} AND v.driver = 'vold' AND v.deleted_at IS NULL AND v.mount_path IS DISTINCT FROM '/'`;

/**
 * THE ORG'S GROWTH SINCE ITS SWEEPS, WITHOUT PROBING EVERY VOLUME.
 *
 * growthSinceSweep over an org probes the uploads index once per counted
 * volume. Prod 2026-11-04: Kortix had 2,326 counted volumes and ~87k uploads
 * since its sweep; the read was 80 ms warm and ~1 s cold (1,998 disk reads),
 * and it ran in every one of the org's volume writes (a create's new folder
 * spent ~1 s of `prep` in it) and in every GET /v1/volumes/limits (1-9 s).
 *
 * A snapshot reads that sum exactly, once, for the uploads made at or before
 * its cutoff (GROWTH_SLACK_S before the read). An upload after the cutoff is
 * read live through volume_commit_uploads_created_idx: a few thousand recent
 * rows fleet-wide. The two parts never overlap.
 *
 * The result is never below the exact sum:
 * - A commit's created_at is its submit's own clock (vol/commits.ts `now`), and
 *   the transaction that writes it ends seconds later, never 5 minutes. So no
 *   upload at or before the cutoff can commit after the snapshot was read.
 * - swept_at only moves forward, and a volume only leaves the counted set
 *   (deleted, or made a sandbox's root disk; nothing undeletes a volume or
 *   turns a root disk back into one). Both shrink the exact sum and leave the
 *   snapshot as it was, which can only count more.
 * - A volume created after the snapshot has every upload after its cutoff.
 * - The org's swept bytes (volume_org_usage) are read as they are now. A
 *   volume swept since the snapshot counts its new measure plus the growth the
 *   snapshot still holds, and a deleted one leaves only that growth: more than
 *   the exact sum, never less. An answer someone reads as the number (GET
 *   /v1/volumes/limits) does not take that surplus: it uses a snapshot only
 *   while the swept bytes are what they were when it was read.
 *
 * A bound can only PASS a budget check (vol/service.ts assertStoredBudget):
 * a write the bound does not fit goes to the exact read, as before, so no
 * write is ever refused on the bound. So the budget check takes a snapshot
 * whose swept bytes have moved, and an older one (GROWTH_BUDGET_MAX_AGE_MS):
 * its exact read runs under the org's budget lock, and every write and upload
 * plan of the org queues behind it. Prod 2026-12-30 (#5633): 45,988 counted
 * volumes, 11 s for that read, and any delete of a measured volume, or half an
 * hour without a write on the node, sent the next one to it: one-file uploads
 * took 10-26 s.
 */
const GROWTH_SLACK_S = 300;
/** A snapshot this old is read again in the background; one older than GROWTH_MAX_AGE_MS is used by the budget check only. */
const GROWTH_RETAKE_MS = 10 * 60_000;
/**
 * An org's own retake age: GROWTH_RETAKE_MS within ±20%, fixed by its id. Snapshots taken together
 * (a process start, a swap's file load) aged together, and every org's retake then fell in the same
 * minute: prod 2026-11-08 14:53, five of these reads ran at once on the request pool, 6.3-17.6 s each
 * on cold data pages, with 41 new connections opened behind them and 10 user GETs over 1 s.
 */
export function growthRetakeMs(orgId: string): number {
  let h = 2166136261;
  for (let i = 0; i < orgId.length; i++) h = Math.imul(h ^ orgId.charCodeAt(i), 16777619) >>> 0;
  return Math.round(GROWTH_RETAKE_MS * (0.8 + 0.4 * ((h % 1000) / 1000)));
}
/** With the slack, 35 minutes: inside uploadsAfterCutoff's 45-minute window. */
const GROWTH_MAX_AGE_MS = 30 * 60_000;
/**
 * The oldest snapshot the budget check uses. With the slack, 125 minutes: inside GROWTH_BUDGET_WINDOW. The uploads
 * of 125 minutes are ~33,000 rows fleet-wide (prod 2026-12-30: 0.6 s, against 11 s for the largest org's exact read).
 */
const GROWTH_BUDGET_MAX_AGE_MS = 2 * 3_600_000;
type GrowthSnap = { cutoff: string; swept: number; total: number; byVolume: Map<string, number>; at: number };
const growthSnaps = new Map<string, GrowthSnap>();
const growthReads = new Map<string, Promise<GrowthSnap | null>>();
// A snapshot read that failed (statement timeout: prod 2026-11-13, Kortix's sweep frozen since 11-10, the read
// failed 14 times 14:11-19:01, re-run on the next volume call each time) is not asked again for this long.
const GROWTH_FAIL_BACKOFF_MS = 10 * 60_000;
const growthFailedAt = new Map<string, number>();
const growthBackingOff = (orgId: string) => {
  const f = growthFailedAt.get(orgId);
  return f !== undefined && Date.now() - f < GROWTH_FAIL_BACKOFF_MS;
};
/**
 * The reads run one at a time, process-wide. Each holds a request-pool connection for as long as it
 * reads (seconds for an org with thousands of volumes), and nobody waits on one: orgStoredBound
 * never awaits it and answers exactly until it lands. Five at once took five connections from the
 * users' requests; one at a time takes one.
 */
let growthChain: Promise<unknown> = Promise.resolve();

/**
 * The snapshots are kept on disk, so a blue-green swap does not throw them away.
 * The new colour started with none, so every budget check and GET
 * /v1/volumes/limits took the exact read until its own snapshots landed, the
 * writes among them holding the org's budget lock meanwhile. Prod 2026-11-06:
 * limits took 13-22 s at 09:15:31-09:16:03 and up to 20 s at 07:44, right after
 * the swaps of those minutes, with the statements behind them waiting for the
 * 5 s hedge.
 *
 * Nothing about a snapshot depends on the process that read it: its cutoff and
 * its `at` are absolute, its age limit still applies, and orgStoredBound still
 * checks its cutoff, and for all but the budget check its swept bytes, against
 * the database before using it.
 */
const GROWTH_SAVE_MS = 5_000;
let growthLoaded = false;
let growthSaveTimer: ReturnType<typeof setTimeout> | null = null;

/** $STATE_DIRECTORY/vol-growth.json, else nowhere: blue and green share that directory. */
export function growthSnapshotPath(env: Record<string, string | undefined> = process.env): string | null {
  const dir = env.STATE_DIRECTORY?.split(':')[0]?.trim();
  return dir ? `${dir.replace(/\/+$/, '')}/vol-growth.json` : null;
}

/** Once per process, before the first ask. A file that is missing or damaged is a cold start. */
function loadGrowthSnaps(): void {
  if (growthLoaded) return;
  growthLoaded = true;
  const path = growthSnapshotPath();
  if (!path) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    for (const [orgId, s] of Object.entries(saved)) {
      const age = Date.now() - Number(s?.at);
      if (!(age >= 0 && age <= GROWTH_BUDGET_MAX_AGE_MS) || typeof s.cutoff !== 'string' || !Array.isArray(s.byVolume)) continue;
      if (growthSnaps.has(orgId)) continue;
      growthSnaps.set(orgId, {
        cutoff: s.cutoff, swept: Number(s.swept), total: Number(s.total), byVolume: new Map(s.byVolume), at: Number(s.at),
      });
    }
  } catch { /* cold start */ }
}

/** Write the usable snapshots, atomically. Blue and green can both write: the last one wins, and either is valid. */
export async function saveOrgGrowth(): Promise<void> {
  const path = growthSnapshotPath();
  if (!path) return;
  const now = Date.now();
  const out: Record<string, unknown> = {};
  for (const [orgId, s] of growthSnaps) {
    if (now - s.at <= GROWTH_BUDGET_MAX_AGE_MS) out[orgId] = { ...s, byVolume: [...s.byVolume] };
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(out), { mode: 0o600 });
    await rename(tmp, path);
  } catch (e: any) { console.warn(`[vol] stored-bytes snapshots not saved: ${e?.message ?? e}`); }
}

function saveOrgGrowthSoon(): void {
  if (growthSaveTimer || !growthSnapshotPath()) return;
  growthSaveTimer = setTimeout(() => { growthSaveTimer = null; void saveOrgGrowth(); }, GROWTH_SAVE_MS);
  growthSaveTimer.unref?.();
}

/**
 * The org's counted uploads after a snapshot's cutoff, less `except`'s: a
 * range of volume_commit_uploads_created_idx (the recent end), each row's
 * volume checked by its key. Never one probe per volume of the org.
 *
 * `> now() - window` is redundant with the cutoff while the cutoff is
 * younger than the window (orgStoredBound checks that, `fresh`), and it is what
 * lets Postgres see the range is small: as a prepared statement's generic plan
 * the cutoff is a parameter it estimates at a third of the table, and it read
 * the whole table instead (orgStoredBound.int).
 */
const GROWTH_WINDOW = sql`interval '45 minutes'`;
/** The budget check's window: past GROWTH_BUDGET_MAX_AGE_MS plus the slack. */
export const GROWTH_BUDGET_WINDOW = sql`interval '135 minutes'`;
export const uploadsAfterCutoff = (orgId: string, cutoff: string, except: string | null, window: SQL = GROWTH_WINDOW) => sql`(SELECT COALESCE(sum(cu.uploaded_bytes), 0)::bigint
    FROM volume_commit_uploads cu JOIN volumes v ON v.id = cu.volume_id
   WHERE cu.created_at > ${cutoff}::timestamptz AND cu.created_at > now() - ${window}
     AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
     AND ${orgCounted(orgId)} ${except ? sql`AND v.id <> ${except}` : sql``})`;

/** Tests only: forget every snapshot. */
export function resetOrgGrowthForTests(): void {
  growthSnaps.clear(); growthReads.clear(); growthFailedAt.clear(); growthLoaded = false; growthChain = Promise.resolve();
  if (growthSaveTimer) { clearTimeout(growthSaveTimer); growthSaveTimer = null; }
}
/** Tests only: wait for the snapshot reads in flight. */
export async function settleOrgGrowthForTests(): Promise<void> { await Promise.all([...growthReads.values()]); }

const orgSwept = (orgId: string) => sql`(SELECT COALESCE(max(unique_bytes), 0)::bigint FROM volume_org_usage WHERE org_id = ${orgId})`;

/** Read the org's snapshot again; concurrent asks share one read. Null when the read failed. */
function readGrowthSnap(orgId: string): Promise<GrowthSnap | null> {
  const running = growthReads.get(orgId);
  if (running) return running;
  const read = growthChain.then(async () => {
    // On the background client (retentionDb.ts: one connection, never hedged), not the request pool: for an
    // org with many volumes this sums every volume's uploads, 5-6 s of IO/DataFileRead, and on a request
    // connection the statements queued behind it waited for the 5 s hedge (prod 2026-11-09 10:31, 10:35,
    // 10:47: 16 GET /v1/sandboxes/:id at ~5.04 s, the read 'active, IO/DataFileRead, 6.4 s into' each time).
    // Never awaited by a request (orgStoredBound), so a wait behind the hourly audit scan costs nothing.
    const [r] = await retentionDb().execute(sql`
      WITH c AS (SELECT now() - make_interval(secs => ${GROWTH_SLACK_S}) AS cutoff)
      SELECT (SELECT cutoff FROM c)::text AS cutoff, ${orgSwept(orgId)} AS swept,
             COALESCE((SELECT json_object_agg(g.id, g.u) FROM (
               SELECT v.id, x.u FROM volumes v
                CROSS JOIN LATERAL (SELECT COALESCE(sum(cu.uploaded_bytes), 0) AS u FROM volume_commit_uploads cu
                                     WHERE cu.volume_id = v.id AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
                                       AND cu.created_at <= (SELECT cutoff FROM c)) x
               WHERE ${orgCounted(orgId)} AND x.u > 0) g), '{}'::json) AS by_volume
    `) as any[];
    const raw = typeof r.by_volume === 'string' ? JSON.parse(r.by_volume) : (r.by_volume ?? {});
    const byVolume = new Map<string, number>(Object.entries(raw).map(([k, v]) => [k, Number(v)]));
    let total = 0;
    for (const u of byVolume.values()) total += u;
    const snap: GrowthSnap = { cutoff: String(r.cutoff), swept: Number(r.swept ?? 0), total, byVolume, at: Date.now() };
    if (growthSnaps.size >= 10_000 && !growthSnaps.has(orgId)) growthSnaps.clear();
    growthSnaps.set(orgId, snap);
    growthFailedAt.delete(orgId);
    saveOrgGrowthSoon();
    return snap;
  }).catch((e) => { growthFailedAt.set(orgId, Date.now()); console.warn(`[vol] stored-bytes snapshot of ${orgId} failed: ${e?.message ?? e}`); return null; })
    .finally(() => growthReads.delete(orgId));
  growthChain = read;   // never rejects (caught above): the next read starts when this one ends
  growthReads.set(orgId, read);
  return read;
}

/**
 * An upper bound of the org's stored bytes by the bill's measure, less
 * `except`'s growth and reservations (its unique bytes too when it is
 * counted), from the snapshot plus the uploads since its cutoff. Null when no
 * usable snapshot exists: the caller reads exactly.
 *
 * `forBudget`: for a caller that only passes a write on the answer and reads
 * exactly otherwise. It takes a snapshot whose swept bytes have moved, and one
 * up to GROWTH_BUDGET_MAX_AGE_MS old; both are still never below the exact
 * number (see GROWTH_SLACK_S), only further above it.
 */
async function orgStoredBound(orgId: string, except: string | null, ex: Tx, forBudget = false): Promise<number | null> {
  const window = forBudget ? GROWTH_BUDGET_WINDOW : GROWTH_WINDOW;
  loadGrowthSnaps();
  const snap = growthSnaps.get(orgId) ?? null;
  const age = snap ? Date.now() - snap.at : Infinity;
  if (age > growthRetakeMs(orgId) && !growthBackingOff(orgId)) void readGrowthSnap(orgId);
  // Never awaited: assertStoredBudget holds the org's budget lock in a
  // transaction, and a read on another pooled connection could queue behind
  // the org's other writes, each holding a connection while it waits on that
  // lock. Without a snapshot the caller reads exactly, in its own transaction.
  if (!snap || age > (forBudget ? GROWTH_BUDGET_MAX_AGE_MS : GROWTH_MAX_AGE_MS)) return null;
  const [o] = await ex.execute(sql`
    SELECT ${orgSwept(orgId)} AS swept, ${snap.cutoff}::timestamptz > now() - ${window} AS fresh,
           ${except ? sql`COALESCE((SELECT v.unique_bytes FROM volumes v WHERE v.id = ${except} AND ${orgCounted(orgId)}), 0)` : sql`0`}::bigint AS own,
           ${uploadsAfterCutoff(orgId, snap.cutoff, except, window)} AS since,
           ${pendingReserved(except ? sql`org_id = ${orgId} AND volume_id <> ${except}` : sql`org_id = ${orgId}`)} AS p
  `) as any[];
  // A sweep or a delete since the snapshot: it counts growth that is measured
  // or gone now, so it is read again, and only a budget check still uses it.
  // A cutoff older than the window (a CP clock far behind the DB's): the
  // window would drop uploads the snapshot does not hold.
  const swept = Number(o?.swept ?? 0);
  const moved = swept !== snap.swept;
  if ((moved || o?.fresh !== true) && !growthBackingOff(orgId)) void readGrowthSnap(orgId);
  if (o?.fresh !== true || (moved && !forBudget)) return null;
  const growth = snap.total - (except ? snap.byVolume.get(except) ?? 0 : 0) + Number(o?.since ?? 0);
  return swept - Number(o?.own ?? 0) + growth + Number(o?.p ?? 0);
}

/**
 * The org's stored bytes from its growth snapshot: never below the exact
 * number, and null when no usable snapshot exists (nothing is read exactly
 * here; a snapshot read may start in the background). For a caller that only
 * needs to know the org is under some line (storedBudgetAlerts.ts).
 */
export function orgStoredUpperBound(orgId: string, ex: Tx = db): Promise<number | null> {
  return orgStoredBound(orgId, null, ex);
}

/**
 * What a volume holds in object storage by the bill's measure (see above):
 * unique_bytes, plus every byte its commits (a mount's included) uploaded
 * since the last sweep, plus what writes and uploads have reserved.
 */
export async function storedBytesEstimate(vol: VolumeRecord, ex: Tx = db): Promise<number> {
  const [r] = await ex.execute(sql`SELECT ${storedBytesSql(sql`${vol.id}`, sql`${vol.orgId}`)} AS b`) as any[];
  return Number(r?.b ?? 0);
}

/**
 * storedBytesEstimate as one bigint expression of the volume `volumeId`
 * names, for a statement that reads more than this (GET /v1/volumes/{v},
 * vol/volumeView.ts). Either may be a column of an outer query.
 */
export function storedBytesSql(volumeId: SQL, orgId: SQL): SQL {
  return sql`(COALESCE((SELECT v.unique_bytes FROM volumes v WHERE v.id = ${volumeId}), 0)::bigint
             + ${growthSinceSweep(sql`v.id = ${volumeId}`)}
             + ${pendingReserved(sql`org_id = ${orgId} AND volume_id = ${volumeId}`)})`;
}

type SweepPlan = Array<{ id: string; base: string | null; slices: Array<{ bytes: number | string; from_at: string }> | string }>;

/**
 * CTE v: the volumes of `measured` still to record at `swept`. `bases`: only
 * those still at the swept_at each was read at (a run that recorded one since
 * has billed its growth).
 */
const sweepVolumes = (measured: Array<{ id: string; bytes: number; base?: string | null }>, swept: SQL, bases = false) => sql`v AS MATERIALIZED (
      SELECT v.id, v.swept_bytes, v.swept_at, v.deleted_at, v.forked_from_volume_id, x.bytes
        FROM volumes v JOIN jsonb_to_recordset(${JSON.stringify(measured.map((m) => ({ id: m.id, bytes: Math.max(0, Math.trunc(m.bytes)), base: m.base ?? null })))}::jsonb)
                       AS x(id text, bytes bigint, base text) ON x.id = v.id
       WHERE v.driver = 'vold' AND v.fs_type = 'block' AND (v.swept_at IS NULL OR v.swept_at < ${swept})
         ${bases ? sql`AND v.swept_at IS NOT DISTINCT FROM x.base::timestamptz` : sql``})`;

/** Every commit of the volumes in v since their last sweep, up to `swept` (and their delete), landing in `within`. */
const sweepCommits = (swept: SQL, within?: { from: string; to: string }) => sql`
      SELECT c.volume_id, c.created_at, ${UPLOADED}::numeric AS u,
             (SELECT max(e.effective_at) FROM volume_billing_config_epochs e WHERE e.effective_at <= c.created_at) AS epoch_at
        FROM v JOIN volume_commits c ON c.volume_id = v.id
       WHERE c.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz) AND c.created_at <= ${swept}
         AND c.created_at < COALESCE(v.deleted_at, 'infinity'::timestamptz)
         ${within ? sql`AND c.created_at >= ${within.from}::timestamptz AND c.created_at < ${within.to}::timestamptz` : sql``}`;

/**
 * A fork's inherited bytes upload nothing, so the rise they make would bill
 * only from the sweep on. They land when the fork starts paying for them:
 * never while its parent is live (the sweep bills a shared block to the oldest
 * live volume), from the parent's delete (its bill ends there), or from the
 * fork itself when there is no parent row. Like an upload, only weight and a
 * cap: what is billed back is still the measured rise.
 *
 * A fork's 'fork' commit is its first, made with the volume: read as the
 * volume's first commit, not by scanning all of its commits for the kind (a
 * busy volume has tens of thousands).
 */
const sweepForkLanding = (swept: SQL, within?: { from: string; to: string }) => sql`
      SELECT v.id, l.at, c.size_bytes::numeric,
             (SELECT max(e.effective_at) FROM volume_billing_config_epochs e WHERE e.effective_at <= l.at)
        FROM v CROSS JOIN LATERAL (SELECT f.size_bytes, f.created_at, f.kind FROM volume_commits f
                                    WHERE f.volume_id = v.id ORDER BY f.created_at, f.id LIMIT 1) c
        LEFT JOIN volumes p ON p.id = v.forked_from_volume_id
        CROSS JOIN LATERAL (SELECT CASE WHEN p.id IS NULL THEN c.created_at
                                        ELSE greatest(p.deleted_at, c.created_at) END AS at) l
       WHERE c.kind = 'fork'
         AND (p.id IS NULL OR p.deleted_at IS NOT NULL)
         AND l.at > COALESCE(v.swept_at, '-infinity'::timestamptz) AND l.at <= ${swept}
         AND l.at < COALESCE(v.deleted_at, 'infinity'::timestamptz)
         ${within ? sql`AND l.at >= ${within.from}::timestamptz AND l.at < ${within.to}::timestamptz` : sql``}`;

/** Given CTEs v, tot (each volume's total upload weight) and grp (its day-and-price groups): each volume's base and slices. */
const SWEEP_SLICES = sql`
    s AS (
      SELECT g.volume_id AS id,
             -- Rounded down, and the start rounded up: never above the measurement.
             floor(g.u * least(1, greatest(0, v.bytes - v.swept_bytes)::numeric / t.u))::bigint AS bytes,
             date_trunc('milliseconds', to_timestamp((ceil(g.mean_s * 1000) / 1000)::float8) + interval '500 microseconds') AS from_at
        FROM grp g JOIN tot t USING (volume_id) JOIN v ON v.id = g.volume_id)
    SELECT v.id, v.swept_at::text AS base,
           COALESCE(jsonb_agg(jsonb_build_object('bytes', s.bytes, 'from_at', s.from_at::text)) FILTER (WHERE s.bytes > 0), '[]'::jsonb) AS slices
      FROM v LEFT JOIN s ON s.id = v.id
     GROUP BY v.id, v.swept_at`;

/** The commits a windowed catch-up reads a statement: six hours, aligned on UTC midnight, so none spans two days. */
const CATCH_UP_WINDOW_MS = 6 * 3_600_000;

/**
 * Tests only: called before recordSweep reads a catch-up, whole or windowed,
 * with the volumes it reads. A throw stands in for that read failing (a
 * catch-up past statement_timeout cannot be made slow on demand in a test).
 */
let sweepPlanReadHook: ((mode: 'whole' | 'windowed', ids: string[]) => void) | null = null;
export function setSweepPlanReadHookForTests(fn: typeof sweepPlanReadHook): void { sweepPlanReadHook = fn; }

/**
 * recordSweep's plan, reading the commits six hours a statement: for a volume
 * whose catch-up is too long to read in one. Prod 2026-11-18: two forks of one
 * org and one Kortix volume, last recorded 11-05, held 13 days of commits (up
 * to ~17,000 a day, each a heap and TOAST read for its stats). The whole read
 * ran past the 30 s statement_timeout on every try, so swept_at never moved,
 * the backlog only grew, and the 10-minute pending-bill retry spent about 9 of
 * every 10 minutes in 30 s statements on the request pool. One day of the
 * biggest (16,962 commits) read in 7.2 s.
 *
 * The same bill as the whole read: each window returns its rows' exact sums
 * (numeric, as text) by UTC day and price epoch, the last statement adds them
 * up per volume, day and epoch (a slice group) and slices them with
 * recordSweep's own arithmetic, for the volumes still at the swept_at the
 * first statement read (one recorded meanwhile is left out, as the write
 * would leave it).
 */
async function sweepPlanWindowed(measured: Array<{ id: string; bytes: number }>, sweptAt: Date, swept: SQL): Promise<SweepPlan> {
  // Each volume's base, and the UTC day its catch-up starts on (its first commit's when never swept).
  const start = await db.execute(sql`
    WITH ${sweepVolumes(measured, swept)}
    SELECT v.id, v.swept_at::text AS base,
           to_char(COALESCE(v.swept_at, (SELECT min(c.created_at) FROM volume_commits c WHERE c.volume_id = v.id))
                   AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
      FROM v`) as Array<{ id: string; base: string | null; day: string | null }>;
  if (!start.length) return [];
  const bytes = new Map(measured.map((m) => [m.id, m.bytes]));
  type Part = { volume_id: string; day: string; epoch_at: string | null; u_all: string; u_pos: string | null; ut_pos: string | null };
  const parts: Part[] = [];
  for (const vol of start) {
    if (!vol.day) continue;   // no commits: nothing to bill back
    const one = [{ id: vol.id, bytes: bytes.get(vol.id) ?? 0 }];
    for (let w = Date.parse(`${vol.day}T00:00:00Z`); w <= sweptAt.getTime(); w += CATCH_UP_WINDOW_MS) {
      const within = { from: new Date(w).toISOString(), to: new Date(w + CATCH_UP_WINDOW_MS).toISOString() };
      parts.push(...await db.execute(sql`
        WITH ${sweepVolumes(one, swept)},
        up AS (${sweepCommits(swept, within)} UNION ALL ${sweepForkLanding(swept, within)})
        SELECT volume_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, epoch_at::text AS epoch_at,
               sum(u)::text AS u_all, (sum(u) FILTER (WHERE u > 0))::text AS u_pos,
               (sum(u * EXTRACT(EPOCH FROM created_at)) FILTER (WHERE u > 0))::text AS ut_pos
          FROM up GROUP BY 1, 2, 3`) as Part[]);
    }
  }
  const withBase = start.map((v) => ({ id: v.id, bytes: bytes.get(v.id) ?? 0, base: v.base }));
  return await db.execute(sql`
    WITH ${sweepVolumes(withBase, swept, true)},
    g AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(parts)}::jsonb)
                   AS g(volume_id text, day text, epoch_at text, u_all numeric, u_pos numeric, ut_pos numeric)),
    tot AS (SELECT volume_id, sum(u_all) AS u FROM g GROUP BY volume_id HAVING sum(u_all) > 0),
    grp AS (SELECT volume_id, sum(u_pos) AS u, sum(ut_pos) / sum(u_pos) AS mean_s
              FROM g WHERE u_pos IS NOT NULL GROUP BY volume_id, day, epoch_at),
    ${SWEEP_SLICES}`) as SweepPlan;
}

/**
 * Record what a completed block sweep measured, as of its run's clock
 * `sweptAt`, for a page of the org's volumes (live, and deleted within the
 * trash window). Only measured bytes are billed:
 *
 * - A live volume's billed bytes (unique_bytes) become the measurement.
 * - Growth since the last sweep is also billed back to when it landed: the
 *   measured rise, capped at what the commits in between uploaded, is shared
 *   among those commits in proportion to their uploads, and each UTC day and
 *   price epoch's share is one closed interval from the byte-weighted mean
 *   landing time of its commits to now (or the volume's delete). Within one
 *   day and price that is the same byte-time as one interval per commit, and
 *   no slice ever carries more than the measured rise.
 * - A fall bills nothing back; it only lowers the bill from now.
 *
 * Idempotent per run: a volume already recorded at or after `sweptAt` is
 * skipped, and the catch-up and swept_at move in one transaction.
 *
 * The catch-up is worked out first, holding no row: it reads every commit of
 * the page's volumes since their last sweep, which on a busy org takes
 * seconds, and every head mover (submitCommit, merge dispatch and hand-off)
 * locks its volume row. Held for that read, a page of 500 rows stalled the
 * commits of all of them, and one busy volume late in the page kept the rows
 * before it held while it waited, long enough for a commit queued behind it
 * to be cancelled by statement_timeout (57014). The rows are locked only
 * for the write, never one row while waiting on another, and the write takes
 * a volume's catch-up only while its swept_at is still the one the read
 * started from: a run that recorded it meanwhile has billed that growth.
 *
 * Never waits on the meter. A changed unique_bytes makes the volumes trigger
 * (volume_billing_record) take the volume's open billing interval FOR
 * UPDATE, and the meter (sampleVolumeBilling) holds up to 200 open intervals
 * FOR UPDATE for its whole settlement transaction: 30+ s on prod, so the
 * write waited out statement_timeout and the org's sweep never completed
 * (2026-10-29). The write claims the intervals first, SKIP LOCKED; a volume
 * whose interval is held is left as it was (swept_at included) and returned,
 * for the caller to record later at the same `sweptAt`.
 *
 * `windowed`: read the catch-up six hours of commits a statement
 * (sweepPlanWindowed), for a volume whose whole catch-up the database will
 * not read in one.
 */
export async function recordSweep(measured: Array<{ id: string; bytes: number }>, sweptAt: Date,
                                  opts: { windowed?: boolean } = {}): Promise<string[]> {
  if (!measured.length) return [];
  const rows = sql`${JSON.stringify(measured.map((m) => ({ id: m.id, bytes: Math.max(0, Math.trunc(m.bytes)) })))}::jsonb`;
  const swept = sql`${sweptAt.toISOString()}::timestamptz`;
  // Each volume still to record, with the swept_at its catch-up is based on
  // (as text: exact to the microsecond) and its catch-up slices, if any.
  sweepPlanReadHook?.(opts.windowed ? 'windowed' : 'whole', measured.map((m) => m.id));
  const plan = opts.windowed ? await sweepPlanWindowed(measured, sweptAt, swept) : await db.execute(sql`
    WITH ${sweepVolumes(measured, swept)},
    up AS (${sweepCommits(swept)} UNION ALL ${sweepForkLanding(swept)}),
    tot AS (SELECT volume_id, sum(u) AS u FROM up GROUP BY volume_id HAVING sum(u) > 0),
    grp AS (
      SELECT volume_id, sum(u) AS u, sum(u * EXTRACT(EPOCH FROM created_at)) / sum(u) AS mean_s
        FROM up WHERE u > 0
       GROUP BY volume_id, date_trunc('day', created_at AT TIME ZONE 'UTC'), epoch_at),
    ${SWEEP_SLICES}`) as SweepPlan;
  if (!plan.length) return [];
  const bases = sql`${JSON.stringify(plan.map((p) => ({ id: p.id, base: p.base })))}::jsonb`;
  const slices = sql`${JSON.stringify(plan.flatMap((p) => (typeof p.slices === 'string' ? JSON.parse(p.slices) : p.slices)
    .map((x: { bytes: number | string; from_at: string }) => ({ id: p.id, bytes: String(x.bytes), from_at: x.from_at }))))}::jsonb`;
  // Each volume's catch-up and its swept_at move together, so volumes need
  // not move together: the rows free now are written in one transaction
  // (SKIP LOCKED), and each one a head mover holds is written after, alone,
  // waiting on that row and holding no other. Each returns the rows it got,
  // and of those the ones whose open interval the meter holds (not written).
  const write = (ids: string[], skipLocked: boolean): Promise<{ got: string[]; busy: string[] }> => db.transaction(async (tx: Tx) => {
    // One instant for the catch-ups and for the interval the new figure opens
    // (volume_billing_record honours platinum.billing_at, 0114).
    const [{ at }] = await tx.execute(sql`SELECT set_config('platinum.billing_at',
        date_trunc('milliseconds', clock_timestamp())::text, true) AS at`) as any[];
    // In id order, as every multi-volume lock is taken. NO KEY UPDATE, the
    // head movers' lock: an insert of a volume's child row does not wait on it.
    const locked = await tx.execute(sql`SELECT id FROM volumes WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
      ORDER BY id FOR NO KEY UPDATE ${skipLocked ? sql`SKIP LOCKED` : sql``}`) as Array<{ id: string }>;
    const got = locked.map((r) => r.id);
    if (!got.length) return { got, busy: [] };
    // The open intervals the trigger will end, claimed now without waiting.
    // Only volume_billing_record opens or ends one, under the volume row lock
    // held here, so the set read is stable; one it cannot claim is the meter's.
    const inGot = sql.join(got.map((id) => sql`${id}`), sql`, `);
    const open = await tx.execute(sql`SELECT DISTINCT resource_id AS id FROM volume_billing_intervals
      WHERE source_kind = 'volumes' AND resource_id IN (${inGot}) AND ended_at IS NULL`) as Array<{ id: string }>;
    const claimed = new Set((await tx.execute(sql`SELECT resource_id AS id FROM volume_billing_intervals
      WHERE source_kind = 'volumes' AND resource_id IN (${inGot}) AND ended_at IS NULL
      ORDER BY id FOR UPDATE SKIP LOCKED`) as Array<{ id: string }>).map((r) => r.id));
    const busy = open.map((r) => r.id).filter((id) => !claimed.has(id));
    const free = got.filter((id) => !busy.includes(id));
    if (!free.length) return { got, busy };
    // Still recorded where the read left them: nobody billed this growth since.
    const unmoved = sql`v.id IN (${sql.join(free.map((id) => sql`${id}`), sql`, `)}) AND v.driver = 'vold' AND v.fs_type = 'block'
      AND (v.swept_at IS NULL OR v.swept_at < ${swept}) AND v.swept_at IS NOT DISTINCT FROM b.base::timestamptz`;
    await tx.execute(sql`
      INSERT INTO volume_billing_intervals (org_id, resource_id, resource_kind, source_kind, billable_bytes, started_at, ended_at, settled_through)
      SELECT v.org_id, v.id, 'volume', 'volumes', x.bytes, x.from_at, COALESCE(v.deleted_at, ${at}::timestamptz), x.from_at
        FROM jsonb_to_recordset(${slices}) AS x(id text, bytes bigint, from_at timestamptz)
        JOIN jsonb_to_recordset(${bases}) AS b(id text, base text) ON b.id = x.id
        JOIN volumes v ON v.id = x.id
       WHERE ${unmoved} AND x.bytes > 0 AND COALESCE(v.deleted_at, ${at}::timestamptz) > x.from_at
         -- Billing on, as volume_billing_record decides it.
         AND COALESCE((SELECT COALESCE((e.settings->>'flags.bill_volumes')::boolean, false)
                              AND COALESCE(e.settings->>'billing.write_mode', 'events') <> 'disabled'
                         FROM volume_billing_config_epochs e ORDER BY e.id DESC LIMIT 1), false)`);
    // The measurement, and the billed bytes of the volumes still live (a
    // deleted volume's bill ended at its delete).
    await tx.execute(sql`
      UPDATE volumes v SET swept_bytes = x.bytes, swept_at = ${swept},
             unique_bytes = CASE WHEN v.deleted_at IS NULL THEN x.bytes ELSE v.unique_bytes END
        FROM jsonb_to_recordset(${rows}) AS x(id text, bytes bigint)
        JOIN jsonb_to_recordset(${bases}) AS b(id text, base text) ON b.id = x.id
       WHERE v.id = x.id AND ${unmoved}`);
    return { got, busy };
  });
  const ids = plan.map((p) => p.id).sort();
  const first = await write(ids, true);
  const busy = [...first.busy];
  const done = new Set(first.got);
  for (const id of ids) if (!done.has(id)) busy.push(...(await write([id], false)).busy);
  return busy.sort();
}

/**
 * Refuse a file-API write or upload plan that would take a volume past its
 * stored-bytes budget (vol/limits.ts volumeStoredBudget: vol.stored_bytes_factor
 * x its size cap, or a never_expire volume's own budget), or its org
 * past its stored-bytes budget (volLimits().volMaxStoredGiB). Both count by
 * the bill's measure (storedBytesEstimate): history, tags, pending uploads and
 * every commit since the sweep, a mount's included, which is what keeps a
 * small volume from holding terabytes of history.
 *
 * A mount commit counts against both budgets from the moment it is accepted,
 * so it blocks the next write or upload plan of the volume and of the org.
 * It is never refused itself: its bytes are a guest's writes the host has
 * already made, and vold treats a refused intent as a final answer, so a
 * refusal would drop them rather than defer them.
 */
export async function assertStoredBudget(vol: VolumeRecord, adding: number, ex: Tx = db): Promise<void> {
  const factor = volStoredBytesFactor();
  const cap = volumeStoredBudget(vol, factor);
  const est = await storedBytesEstimate(vol, ex);
  if (est + Math.max(0, adding) > cap) {
    // A never_expire volume keeps every commit: waiting expires nothing. Its
    // way out is the one that raises the budget: a PATCH of max_stored_bytes
    // when that value is what holds the budget down (withoutMax, the budget
    // without it, is higher) and the budget without it takes this write
    // (a mount commit is never refused, so what is stored can already be past
    // withoutMax), else a retention that expires, or the operator. A PATCH
    // may raise the value only up to the platform limit (parseRetention); one
    // at or past it can only be removed.
    const r = vol.retention;
    const withoutMax = r?.mode === 'never_expire' && r.max_stored_bytes != null ? volumeStoredBudget({ ...vol, retention: { mode: 'never_expire' } }, factor) : cap;
    const patchHelps = withoutMax > cap && est + Math.max(0, adding) <= withoutMax;
    const ceiling = neverExpireStoredCeiling();
    const patch = r?.mode === 'never_expire' && Number(r.max_stored_bytes) < ceiling
      ? `Raise retention.max_stored_bytes (at most ${ceiling}) or remove it with PATCH`
      : 'Remove retention.max_stored_bytes with PATCH';
    const keeps = `volume ${vol.name} keeps every commit (retention never_expire) and stores about ${est} bytes including history and pending uploads; its budget is ${cap}`;
    const why = !neverExpires(r)
      ? `volume ${vol.name} stores about ${est} bytes including history and pending uploads; its budget is ${cap}. Delete tags or wait for retention to expire old commits`
      : patchHelps
        ? `${keeps}, its retention.max_stored_bytes. ${patch} (without it the budget is ${withoutMax})`
        : `${keeps}. Set a window retention (the next retention run expires the commits outside it), or ask the operator (limits.vol_never_expire_stored_bytes)`;
    throw new VolConflict(403, 'quota_exceeded', why, {
      limit: 'stored_bytes', scope: 'volume', max: cap, bytes: est, used: est, requested: Math.max(0, adding),
      ...(neverExpires(r) ? { retention: 'never_expire' } : {}), ...(patchHelps ? { max_without_max_stored_bytes: withoutMax } : {}),
    });
  }
  const storedGiB = volLimits(vol.orgId).volMaxStoredGiB;
  if (storedGiB === null) return;
  const orgCap = storedGiB * GIB;
  // The bound is never below the exact sum, so a write that fits under it fits.
  // One that does not is judged on the exact read below, as it always was.
  const bound = await orgStoredBound(vol.orgId, vol.id, ex, true);
  if (bound !== null && bound + est + Math.max(0, adding) <= orgCap) return;
  const [o] = await ex.execute(sql`
    -- b: the org's counted volumes' unique_bytes, kept by triggers (volume_org_usage),
    -- less this volume's when it is one of them; g: their growth since their sweeps.
    SELECT (SELECT COALESCE(max(unique_bytes), 0)::bigint FROM volume_org_usage WHERE org_id = ${vol.orgId})
             - COALESCE((SELECT v.unique_bytes FROM volumes v WHERE v.id = ${vol.id} AND ${orgCounted(vol.orgId)}), 0) AS b,
           ${growthSinceSweep(sql`${orgCounted(vol.orgId)} AND v.id <> ${vol.id}`)} AS g,
           ${pendingReserved(sql`org_id = ${vol.orgId} AND volume_id <> ${vol.id}`)} AS p
  `) as any[];
  const orgEst = Number(o?.b ?? 0) + Number(o?.g ?? 0) + Number(o?.p ?? 0) + est;
  if (orgEst + Math.max(0, adding) > orgCap) {
    throw new VolConflict(403, 'quota_exceeded', `the organization stores about ${orgEst} bytes in volumes; its budget is ${orgCap}`,
      { limit: 'stored_bytes', scope: 'org', max: orgCap, bytes: orgEst, used: orgEst, requested: Math.max(0, adding) });
  }
}

/**
 * What the org stores in volumes, as its stored-bytes budget counts it, by the
 * bill's measure: its live volumes' unique bytes (the last sweep's, kept by
 * triggers), their growth since that sweep (mount commits included), and
 * every open reservation of writes and upload plans (GET /v1/volumes/limits
 * used_stored_bytes, against max_stored_bytes).
 *
 * `bounded`: answer from the org's growth snapshot (orgStoredBound) when one
 * is usable. Never below the exact number; above it by at most what the
 * volumes the snapshot still counts were swept or deleted out of since (until
 * it is read again, within GROWTH_RETAKE_MS of an ask).
 */
export async function orgStoredBytes(orgId: string, ex: Tx = db, opts: { bounded?: boolean } = {}): Promise<number> {
  if (opts.bounded) {
    const bound = await orgStoredBound(orgId, null, ex);
    if (bound !== null) return bound;
  }
  const [o] = await ex.execute(sql`
    SELECT (SELECT COALESCE(max(unique_bytes), 0)::bigint FROM volume_org_usage WHERE org_id = ${orgId}) AS b,
           ${growthSinceSweep(orgCounted(orgId))} AS g,
           ${pendingReserved(sql`org_id = ${orgId}`)} AS p
  `) as any[];
  return Number(o?.b ?? 0) + Number(o?.g ?? 0) + Number(o?.p ?? 0);
}

/**
 * An exact read a caller may keep for a while (vol/sharedfsMeter.ts orgRoom):
 * the org's counted volumes' growth since their sweeps from uploads at or
 * before `cutoff` (GROWTH_SLACK_S before the read, by the database's clock).
 */
export type OrgStoredMark = { cutoff: string; growth: number };

/**
 * orgStoredBytes, exactly, and the mark of the read: one statement, the same
 * per-volume probes, each summing its uploads twice (all of them, and those at
 * or before the cutoff).
 */
export async function orgStoredExactMarked(orgId: string, ex: Tx = db): Promise<{ bytes: number; mark: OrgStoredMark }> {
  const [o] = await ex.execute(sql`
    WITH c AS (SELECT now() - make_interval(secs => ${GROWTH_SLACK_S}) AS cutoff)
    SELECT (SELECT cutoff FROM c)::text AS cutoff, ${orgSwept(orgId)} AS b, g.u AS g, g.uc AS gc,
           ${pendingReserved(sql`org_id = ${orgId}`)} AS p
      FROM (SELECT COALESCE(sum(x.u), 0)::bigint AS u, COALESCE(sum(x.uc), 0)::bigint AS uc FROM volumes v
             CROSS JOIN LATERAL (SELECT COALESCE(sum(cu.uploaded_bytes), 0) AS u,
                                        COALESCE(sum(cu.uploaded_bytes) FILTER (WHERE cu.created_at <= (SELECT cutoff FROM c)), 0) AS uc
                                   FROM volume_commit_uploads cu
                                  WHERE cu.volume_id = v.id AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)) x
            WHERE ${orgCounted(orgId)}) g
  `) as any[];
  return { bytes: Number(o?.b ?? 0) + Number(o?.g ?? 0) + Number(o?.p ?? 0), mark: { cutoff: String(o.cutoff), growth: Number(o?.gc ?? 0) } };
}

/**
 * The org's stored bytes from a kept read: the swept bytes as they are now,
 * the mark's growth, the uploads after its cutoff (uploadsAfterCutoff), and the
 * open reservations as they are now. Null when the cutoff is older than
 * uploadsAfterCutoff's window.
 *
 * Never below the exact number, for the reasons orgStoredBound's is not (see
 * GROWTH_SLACK_S above): no upload at or before the cutoff commits after the
 * read; swept_at only moves forward, so a volume swept since counts its new
 * unique_bytes plus a growth the mark still holds; a volume deleted or made a
 * root disk since leaves the swept bytes and its growth stays in the mark; a
 * volume made since has every upload after the cutoff. Like the
 * budget check's use of a snapshot, it does not need the swept bytes unchanged:
 * it reads them now.
 */
export async function orgStoredFromMark(orgId: string, mark: OrgStoredMark, ex: Tx = db): Promise<number | null> {
  const [o] = await ex.execute(sql`
    SELECT ${orgSwept(orgId)} AS swept, ${mark.cutoff}::timestamptz > now() - ${GROWTH_WINDOW} AS fresh,
           ${uploadsAfterCutoff(orgId, mark.cutoff, null)} AS since,
           ${pendingReserved(sql`org_id = ${orgId}`)} AS p
  `) as any[];
  if (o?.fresh !== true) return null;
  return Number(o?.swept ?? 0) + mark.growth + Number(o?.since ?? 0) + Number(o?.p ?? 0);
}

/**
 * Check the budget and reserve `adding` bytes in one step: the check and the
 * intent that holds the reservation commit together under a per-org lock, so
 * concurrent writes and plans cannot each pass a check that only one of them
 * fits. Returns the open intent.
 */
export async function reserveStoredBytes(vol: VolumeRecord, adding: number, intent: {
  hostId: string; commitId: string; baseCommitId: string; leaseMs?: number;
  /** The base's image sha as the caller read it (commits.ts beginIntent: 409 base_changed). */
  baseImageSha?: string | null;
}): Promise<{ intentId: string }> {
  const { beginIntent } = await import('./commits');
  return underStoredBudget(vol, adding, intent.commitId, async (tx) => {
    const r = await beginIntent({ volumeId: vol.id, orgId: vol.orgId, ...intent, pendingBytes: adding }, tx);
    return { intentId: r.intentId };
  });
}

/** A budget check at least this slow is logged with its steps. */
const RESERVE_SLOW_MS = 1_000;

/**
 * Run `write` in the transaction that checked `adding` bytes against the
 * budget, under the org's budget lock. A slow one is logged with the time of
 * each step it reached, the last one marked when it threw: a write or an
 * upload plan waits here before its gateway hears of it, and no other line
 * shows that wait (#5633).
 */
export async function underStoredBudget<T>(vol: VolumeRecord, adding: number, commitId: string, write: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: Tx) => {
    const t0 = Date.now();
    const steps: string[] = [];
    const step = async <R>(name: string, run: () => Promise<R>): Promise<R> => {
      const at = Date.now();
      let failed = '(failed)';
      try { const out = await run(); failed = ''; return out; }
      finally { steps.push(`${name}=${Date.now() - at}ms${failed}`); }
    };
    try {
      await step('lock', () => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`volbudget:${vol.orgId}`}))`));
      await step('budget', () => assertStoredBudget(vol, adding, tx));
      return await step('write', () => write(tx));
    } finally {
      const total = Date.now() - t0;
      if (total >= RESERVE_SLOW_MS) console.log(`[perf] vol reserve ${vol.id} ${commitId} ${steps.join(' ')} total=${total}ms`);
    }
  });
}

// ── legacy volumes (the retired engines) ──────────────────────────────────

/**
 * Rows of the retired engines (local disk images, object-FUSE and JuiceFS
 * shared volumes). No v1 route reads or writes them and nothing bills them
 * (0112); they are listed read-only so their owners can see what exists
 * until an operator imports each into a v1 volume
 * (infra/scripts/import-legacy-juicefs-volume.sh) and marks it retired.
 */
export async function listLegacyVolumes(orgId: string) {
  const rows = await db.select().from(volumes).where(and(
    eq(volumes.orgId, orgId), isNull(volumes.deletedAt), sql`${volumes.driver} IS DISTINCT FROM 'vold'`,
  )).orderBy(desc(volumes.createdAt)).limit(500);
  return rows.map(serializeLegacyVolume);
}

export function serializeLegacyVolume(v: VolumeRecord) {
  return {
    id: v.id, name: v.name, legacy: true, read_only: true, engine: v.driver ?? v.type,
    size_limit_bytes: Number(v.sizeGb) * GIB, state: v.state, retired: v.state === 'retired',
    created_at: iso(v.createdAt),
  };
}

/**
 * Mark a legacy row retired (admin, after its data was imported or given up
 * on). Idempotent. Any billing interval it still has ends at `at` (the clock
 * hook; default now), the same instant the audit event records.
 */
export async function retireLegacyVolume(id: string, opts: { at?: Date | null } = {}): Promise<{ row: VolumeRecord; at: Date } | null> {
  return db.transaction(async (tx: Tx) => {
    const [live] = await tx.select({ id: volumes.id }).from(volumes).where(and(
      eq(volumes.id, id), isNull(volumes.deletedAt), sql`${volumes.driver} IS DISTINCT FROM 'vold'`)).limit(1).for('update');
    if (!live) return null;
    const at = await pinBillingInstant(tx, opts.at ?? null);
    const [row] = await tx.update(volumes).set({ state: 'retired', updatedAt: at }).where(eq(volumes.id, id)).returning();
    return { row, at };
  });
}

// ── legacy billing hand-off ───────────────────────────────────────────────
//
// When a legacy volume's data moves into a v1 volume, the bill moves with it
// at ONE instant: the legacy row's open interval (if it has one) ends at T and
// the v1 volume's starts at T. Both happen in one transaction that pins T for
// the billing trigger (platinum.billing_at, migration 0114), so there is no
// gap and no overlap to the millisecond. The link (legacy id, v1 id, T) is
// recorded in the audit metadata by the admin route.

export type LegacyHandoff = { legacyId: string; at?: Date | null; done?: { at: Date } };

/**
 * Pin the instant every billing interval this transaction ends or starts
 * records. `at` is the clock hook (tests, a deliberate past instant); by
 * default it is the database's now, to the millisecond, as the trigger uses.
 */
export async function pinBillingInstant(tx: Tx, at: Date | null): Promise<Date> {
  const [r] = await tx.execute(sql`
    WITH t AS (SELECT date_trunc('milliseconds', COALESCE(${at ? at.toISOString() : null}::timestamptz, clock_timestamp())) AS at)
    SELECT set_config('platinum.billing_at', to_char(t.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), true) AS at FROM t`) as any[];
  return new Date(r.at);
}

/** End a live legacy row's billing at the pinned instant (the caller's transaction starts the v1 side). */
async function handoffLegacyBilling(tx: Tx, legacyId: string, orgId: string, at: Date | null): Promise<Date> {
  const [legacy] = await tx.select().from(volumes).where(and(
    eq(volumes.id, legacyId), isNull(volumes.deletedAt), sql`${volumes.driver} IS DISTINCT FROM 'vold'`)).limit(1).for('update');
  if (!legacy) throw new VolConflict(404, 'volume_not_found', 'no live legacy volume with that id');
  if (legacy.orgId !== orgId) throw new VolConflict(409, 'conflict', 'the legacy volume belongs to another organization');
  const t = await pinBillingInstant(tx, at);
  // Any update runs the trigger; for a legacy row it ends the open interval.
  await tx.update(volumes).set({ updatedAt: t }).where(eq(volumes.id, legacyId));
  return t;
}

/**
 * Import target for a legacy volume (admin; infra/scripts/import-legacy-juicefs-volume.sh).
 * A new v1 volume named `name` in the legacy volume's org, created with the
 * billing hand-off. `adopt` takes over an existing v1 volume of that name
 * instead (a rerun, or a volume made by hand): it has billed since it was
 * created, so the legacy interval ends then (or where it was already
 * settled through, which cannot be unbilled), never later.
 */
export async function importLegacyVolume(legacyId: string, name: string, opts: { adopt?: boolean; at?: Date | null; author: Author }): Promise<{ volume: VolumeRecord; legacy: VolumeRecord; at: Date; created: boolean }> {
  const [legacy] = await db.select().from(volumes).where(and(
    eq(volumes.id, legacyId), isNull(volumes.deletedAt), sql`${volumes.driver} IS DISTINCT FROM 'vold'`)).limit(1);
  if (!legacy) throw new VolConflict(404, 'volume_not_found', 'no live legacy volume with that id');
  const existing = await resolveVolume(legacy.orgId, name);
  if (existing) {
    if (!opts.adopt) throw new VolConflict(409, 'volume_exists', `a volume named ${name} already exists`, { name, volume_id: existing.id });
    const at = await db.transaction(async (tx: Tx) => {
      let t = opts.at ?? null;
      if (!t) {
        const [r] = await tx.execute(sql`
          SELECT GREATEST(${existing.createdAt.toISOString()}::timestamptz, i.started_at, i.settled_through) AS at
            FROM volume_billing_intervals i WHERE i.source_kind = 'volumes' AND i.resource_id = ${legacyId} AND i.ended_at IS NULL`) as any[];
        if (r?.at && new Date(r.at).getTime() < Date.now()) t = new Date(r.at);
      }
      return handoffLegacyBilling(tx, legacyId, legacy.orgId, t);
    });
    return { volume: existing, legacy, at, created: false };
  }
  const handoff: LegacyHandoff = { legacyId, at: opts.at ?? null };
  const volume = await createVolume(legacy.orgId, { name, author: opts.author, legacyHandoff: handoff });
  return { volume, legacy, at: handoff.done!.at, created: true };
}

/** Fleet inventory of legacy rows, for the operator gating the prod roll. */
export async function legacyVolumeInventory() {
  return db.execute(sql`
    SELECT type, driver, state, count(*)::int AS n, count(DISTINCT org_id)::int AS orgs
      FROM volumes WHERE deleted_at IS NULL AND driver IS DISTINCT FROM 'vold'
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  `);
}
