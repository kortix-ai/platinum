// Host → CP volume endpoints (contract section 6) and the reaction to volume
// host commands completing. The routes in api/hosts.ts authenticate the host
// (hostSelfGuard); everything here enforces AUTHORITY on top of that: a mount
// route requires volume_mounts.host_id = the caller, a gateway route requires
// volumes.gateway_host_id = the caller. Anything else is a 403.

import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { decodeTime } from 'ulid';
import { db } from '../db/client';
import { withRetry } from '../db/retry';
import { hostCommands, hosts, sandboxes, volumes, volumeCommitIntents, volumeCommits, volumeMergeJobs, volumeMounts, volumeSubimages } from '../db/schema';
import { enqueueHostCommand, MERGE_VISIBILITY_MAX_S, VOL_CARRY_REPORT_OPS } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { beginIntent, beginIntentGuarded, commitById, completeMerge, dirtySeqOf, finishIntent, mergeJobState, onMergeCommandFailed, refOf, submitCommit, VolConflict, writeCommitJson } from './commits';
import { COMMIT_ID_RE } from './paths';
import { isImageSize } from './format';
import { capsEvidenceTemplate, endGhostUnflushed, ensureSubimage, HOST_LOST_ERROR, markUnflushedOnDelete, namedMountQuery, onSandboxState, recordGuestCaps, recordSandboxGuestCaps, recordSubimage, reportMount, retryFolderDerivation, syncSubimage, volAckPolicy, type NamedMountRow } from './mounts';

const TEMPLATE_LACKS_VOL = 'template_lacks_volume_support';
import { recordEmptyImage, splitOverwritten } from './service';
import { appliedKey, headKey, mountKey, notifyVol, subimageKey, waitUntil } from './events';
import { DETACH_HALF_DONE, detachHalfDone, detachIsHalfDone, guardedMountUpdate, halfDetached, type MountState } from './volumeMountState';
import { hostReportedMetaFlushed, loadMetaBody, MetaRejected, META_INLINE_MAX_BYTES, META_INLINE_MAX_ENTRIES, META_KINDS, sha256Hex, verifyInlineMeta, type MetaKind } from './meta';
import { blocksFlushed, blocksFlushedUnscoped, onFlushL2Complete, PENDING_BLOCKS_MAX, settleFlushed } from './fastack';
import { clearSubCurrent, scheduleFolderSync, scheduleMountSync } from './driveSync';
import { onShareCommandComplete, shareAttachLandedStatements, SHARE_ATTACH_OP, SHARE_OPS } from './sharedfs';
import { ChunkClaimBody, ChunkRefused, ChunkStoredBody, chunksStored, claimChunks, CLOSED_MOUNT_CATALOG_GRACE_MIN, hostConverting } from './chunks';
import { withVolumeWriteSlot } from './writeSlots';
import { recordFencedDrop } from './fencedDrops';
import { withdrawHostLostWrites } from './hostLostWrites';
import { volS3, commitDir, getObject, statObject } from './s3';

// A host's head long-poll (up to 30 s) is woken in-process by notifyVol the
// moment this CP moves the head; the backstop only covers a write another CP
// made (a blue-green overlap, the other region). At waitUntil's 500 ms default
// every open poll re-ran its DB reads twice a second: prod 2026-10-30, hundreds
// open at once while one volume's row-lock convoy starved the pool.
const HOST_HEAD_BACKSTOP_MS = 2_000;

export type HostReply = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): HostReply => ({ status: 200, body });
const deny = (msg: string): HostReply => ({ status: 403, body: { error: msg, code: 'forbidden' } });
const fencedReply = (why: string, what = 'root disk'): HostReply => ({ status: 409, body: { error: `this ${what} generation is no longer the writer: ${why}`, code: 'mount_fenced' } });

/**
 * A host that lost a mount (the sandbox was started, restored or migrated on
 * another host, and this host is not the one it just left) is told its
 * generation is fenced, not merely forbidden: a 403 keeps vold retrying the
 * commit for good, a fence ends that generation. A data mount's departing
 * host was a writer only until the sandbox moved again; its commits after
 * that, like a root disk's, can never land.
 */
async function denyMount(hostId: string, volumeId: string, mountId: string | null | undefined, msg: string): Promise<HostReply> {
  if (mountId) {
    const [m] = await db.select({ mountPath: volumeMounts.mountPath, hostId: volumeMounts.hostId, exclusive: volumeMounts.exclusive }).from(volumeMounts)
      .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.volumeId, volumeId))).limit(1);
    if (m && m.hostId !== hostId) {
      if (m.mountPath === '/') return fencedReply('the sandbox was started on another host');
      if (m.exclusive) return fencedReply('the sandbox was started on another host', 'exclusive mount');
      return fencedReply('the sandbox moved to another host', 'mount');
    }
  }
  return deny(msg);
}
const fail = (e: unknown): HostReply => {
  if (e instanceof VolConflict) return { status: e.status, body: { error: e.message, code: e.code, ...e.extra } };
  if (e instanceof MetaRejected) return { status: 400, body: { error: e.message, code: 'bad_request' } };
  if (e instanceof z.ZodError) return { status: 400, body: { error: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' } };
  throw e;
};

/**
 * A head move that lost a deadlock (40P01) or a serialization check (40001)
 * runs again here, a few tens of ms later, instead of answering the host 500
 * and waiting for vold's next retry. Each attempt is a whole call: submitCommit
 * and completeMerge start their per-call state fresh, and both answer a commit
 * id they already recorded with its stored outcome.
 */
const SUBMIT_RETRY = { max: 3, baseDelayMs: 25 };

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const IntentBody = z.object({
  volumeId: z.string().min(1).max(64), mountId: z.string().max(64).nullish(), commitId: z.string().regex(/^vc_[0-9A-HJKMNP-TV-Z]{26}$/),
  baseCommitId: z.string().max(64).nullish(),
  // The mount generation the host holds: a root volume's commits are fenced on it.
  generation: z.number().int().positive().nullish(),
});
/** The largest command result a submit may carry (a fast commit's is ~200 bytes). */
const COMMAND_RESULT_MAX = 16 * 1024;
/**
 * A commit's image size. Past 8 PiB (a 10 PiB size class) it is no safe
 * integer, which zod's int() refuses; a whole number of blocks is still exact
 * (format.ts isImageSize), so that is taken too.
 */
const CommitSizeBytes = z.number().refine((n) => (Number.isSafeInteger(n) && n >= 0) || isImageSize(n),
  { message: 'sizeBytes must be a whole number of bytes, past 8 PiB a whole number of blocks' });
const CommitBody = IntentBody.extend({
  intentId: z.string().max(64).nullish(), subPath: z.string().max(4096).optional(),
  // indexSha '' with indexPending: the commit comes without its file index
  // (ptxp-v2 P1, policy.asyncIndex); the host reports it later (hostCommitIndexed).
  imageSha: sha, indexSha: sha.or(z.literal('')), sizeBytes: CommitSizeBytes,
  indexPending: z.boolean().optional(),
  logicalBytes: z.number().int().nonnegative().default(0), fileCount: z.number().int().nonnegative().default(0),
  stats: z.record(z.string(), z.unknown()).default({}),
  // Inline metadata (hosts with vol_v >= VOL_V_INLINE_META): raw bodies,
  // base64. Rehashed and parsed before anything is stored (meta.ts).
  meta: z.array(z.object({
    kind: z.enum(META_KINDS as [MetaKind, ...MetaKind[]]), sha,
    body: z.string().max(Math.ceil(META_INLINE_MAX_BYTES / 3) * 4 + 4),
  })).max(META_INLINE_MAX_ENTRIES).default([]),
  // A fast-acked commit: blocks on this host's NVMe and the L2 node, not in S3 yet.
  pendingBlocks: z.array(sha).max(PENDING_BLOCKS_MAX).default([]),
  l2Node: z.string().max(256).nullish(),
  // pendingNodes[i]: the L2 node pendingBlocks[i] was written to (a multi-node
  // L2 spreads one commit's blocks); l2Node when absent.
  pendingNodes: z.array(z.string().max(256)).max(PENDING_BLOCKS_MAX).optional(),
  // Every change is a copy another mount made (vold IndexResult.ForeignOnly):
  // a side commit needs no merge.
  foreignOnly: z.boolean().optional(),
  // With foreignOnly: no copy, only the mount's own folders' times (vold
  // IndexResult.FoldersOnly); taken onto the head when its base is the head.
  foldersOnly: z.boolean().optional(),
  // The commit's file index is its base's (vold IndexResult.Unchanged): only
  // filesystem metadata moved, and a merge of it would change nothing.
  unchanged: z.boolean().optional(),
  // The volume.commit commands this commit answers, and the result the host
  // would complete them with: finished with the commit when it lands on the
  // head (submitCommit finish), named back in commandsFinished. A control
  // plane without this drops the field, and the host completes them itself.
  // One this control plane cannot take is dropped the same way (commandOf),
  // never a reason to refuse the commit.
  command: z.unknown().optional(),
  // What the mount holds unsaved once this commit lands (vold SaveFigure),
  // written on its row with the commit. Advisory: one that does not parse is
  // dropped, never a reason to refuse the commit.
  saveAfter: z.object({
    dirtyBytes: z.number().int().nonnegative(), seq: z.number().int().positive().max(0xffffffff),
    unsavedSince: z.string().max(64).refine((v) => !Number.isNaN(Date.parse(v))).optional(),
  }).optional().catch(undefined),
});
const CommandBody = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(16),
  result: z.record(z.string(), z.unknown()).refine((r) => JSON.stringify(r).length <= COMMAND_RESULT_MAX, 'command result too large'),
});
/** CommitBody.command, when it is one this control plane takes. */
function commandOf(raw: unknown): z.infer<typeof CommandBody> | undefined {
  if (raw == null) return undefined;
  const c = CommandBody.safeParse(raw);
  return c.success ? c.data : undefined;
}
const ReportBody = z.object({
  // lost: the host restarted and dropped the mount's uncommitted data.
  // failed: the guest could not mount it (code says why, e.g. template_lacks_volume_support).
  state: z.enum(['mounted', 'unflushed', 'unmounted', 'lost', 'failed']), dirtyBytes: z.number().nonnegative().default(0),
  // With code mount_fenced: the 1 MiB blocks dirtyBytes (what the fenced generation dropped) lie in.
  droppedBlocks: z.number().int().nonnegative().optional(),
  lastCommitId: z.string().max(64).nullish(), lastCommitAt: z.string().max(64).nullish(), error: z.string().max(4000).nullish(),
  // What the device serves (sent with "mounted"). A memory resume reopens the
  // generation its snapshot recorded, not the one the start re-pointed.
  generation: z.number().int().positive().optional(), mountedCommitId: z.string().max(64).optional(),
  baseCommitId: z.string().max(64).optional(), deviceId: z.string().max(128).optional(), serial: z.string().max(32).optional(),
  code: z.string().max(64).optional(), guestCaps: z.array(z.string().max(64)).max(64).optional(),
});
const Report = z.object({ path: z.string().max(4096), reason: z.string().max(64) });
const MergeBody = z.object({
  commandId: z.string().min(1).max(64), headCommitId: z.string().min(1).max(64), commitId: z.string().regex(/^vc_[0-9A-HJKMNP-TV-Z]{26}$/),
  imageSha: sha, indexSha: sha, sizeBytes: CommitSizeBytes,
  logicalBytes: z.number().int().nonnegative().default(0), fileCount: z.number().int().nonnegative().default(0),
  jobs: z.array(z.object({ jobId: z.string().min(1).max(64), overwritten: z.array(Report).max(1000).default([]), skipped: z.array(Report).max(1000).default([]) })).min(1).max(64),
  stats: z.record(z.string(), z.unknown()).default({}),
  unchanged: z.boolean().default(false),
});

type Authority = { kind: 'mount'; mount: typeof volumeMounts.$inferSelect; sandboxDeleted: boolean } | { kind: 'gateway' };

/**
 * The caller must own the mount (mountId given) or be the volume's gateway
 * (no mountId). The host a sandbox just left also commits for its mounts:
 * restore-from-backup and migrate re-point every mount at the new host when
 * they place the sandbox, while the old VM still runs there with writes of
 * its own. Its stale reap commits them before the kill; refused, they were
 * lost, and the old generation retried against a 403 for good.
 */
async function authority(hostId: string, volumeId: string, mountId: string | null | undefined): Promise<Authority | null> {
  if (mountId) {
    const [row] = await mountAuthorityQuery(db, volumeId, mountId);
    return mountAuthorityOf(hostId, row);
  }
  const [vol] = await db.select({ gw: volumes.gatewayHostId }).from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  return vol?.gw === hostId ? { kind: 'gateway' } : null;
}

function mountAuthorityQuery(ex: Pick<typeof db, 'select'>, volumeId: string, mountId: string) {
  return ex.select({ m: volumeMounts, sbx: sandboxes.id, deletedAt: sandboxes.deletedAt, sbxHost: sandboxes.hostId, prevHost: sandboxes.prevHostId })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.volumeId, volumeId))).limit(1);
}

function mountAuthorityOf(hostId: string, row: Awaited<ReturnType<typeof mountAuthorityQuery>>[number] | undefined): Authority | null {
  if (!row) return null;
  const owner = row.m.hostId === hostId;
  // A root disk or an exclusive mount has no departing writer: the host the
  // sandbox left is fenced (commits.ts assertRootWriter), never let through.
  // Its own host keeps authority once the row has ended, so that a save it
  // still holds reaches submitCommit, which never merges it (endedSoleWriter).
  const leftHost = !owner && row.m.mountPath !== '/' && !row.m.exclusive && !!row.sbx && row.prevHost === hostId && row.sbxHost !== hostId;
  return owner || leftHost ? { kind: 'mount', mount: row.m, sandboxDeleted: !row.sbx || !!row.deletedAt } : null;
}

/** A submit its authority check refused, from inside the submit's transaction. */
class SubmitRefused extends Error {
  constructor(readonly reply: HostReply | null) { super('submit refused'); }
}

/**
 * What became of a failed merge job marked superseded, for the host that
 * follows it. superseded_at is set for two different things:
 *  - a resubmission: the mount committed the same changes again on the
 *    failed commit's base (commits.ts, contract section 18). The host is
 *    told the commit (and its job, '' when it landed at once) that carries
 *    them, and follows that: a resubmission whose answer it lost is still
 *    on the host's list as the failed job, and dropping it there would
 *    leave the new job, if it too parks, with nobody to resubmit it.
 *  - a give-up: an operator abandoned it (abandonFailedMergeJob), the
 *    fast-acked blocks it needed were lost (fastack.ts), or its volume was
 *    deleted (gc.ts). Never retried: jobGivenUp, and the host drops it.
 * Anything else is answered as a plain failed job (the host resubmits it).
 */
async function supersededJobAnswer(job: typeof volumeMergeJobs.$inferSelect, side: { id: string; mountId: string | null; baseId: string | null } | null): Promise<Record<string, unknown>> {
  if (side?.mountId && side.baseId) {
    // Commit ids are ULIDs: the resubmission was made after the side commit.
    const [next] = await db.execute(sql`
      SELECT c.id, c.image_sha, j.id AS job_id FROM volume_commits c
        LEFT JOIN volume_merge_jobs j ON j.side_commit_id = c.id
       WHERE c.volume_id = ${job.volumeId} AND c.mount_id = ${side.mountId} AND c.base_id = ${side.baseId} AND c.id > ${side.id}
       ORDER BY c.id ASC LIMIT 1`) as any[];
    if (next) return { jobSupersededBy: { jobId: next.job_id ?? '', commitId: next.id, imageSha: next.image_sha ?? '' } };
  }
  const err = job.error ?? '';
  if (err.includes('; abandoned: ') || err.startsWith('fast-acked blocks lost')) return { jobGivenUp: true };
  const [vol] = await db.select({ deletedAt: volumes.deletedAt }).from(volumes).where(eq(volumes.id, job.volumeId)).limit(1);
  if (!vol || vol.deletedAt) return { jobGivenUp: true };
  return {};
}

export async function hostBeginIntent(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = IntentBody.parse(raw);
    // The usual case, a mount's own host: one round trip. Anything it cannot
    // vouch for (a stranger, a fenced generation, a deleted volume, the host a
    // sandbox just left) falls through to the checks below, which say why.
    if (b.mountId) {
      const r = await beginIntentGuarded({ volumeId: b.volumeId, hostId, mountId: b.mountId, commitId: b.commitId, baseCommitId: b.baseCommitId, generation: b.generation });
      if (r) return ok({ intentId: r.intentId, leaseExpiresAt: r.leaseExpiresAt.toISOString() });
    }
    const auth = await authority(hostId, b.volumeId, b.mountId);
    if (!auth) return denyMount(hostId, b.volumeId, b.mountId, 'this host does not own that mount or volume');
    const [vol] = await db.select({ orgId: volumes.orgId, deletedAt: volumes.deletedAt }).from(volumes).where(eq(volumes.id, b.volumeId)).limit(1);
    // A deleted volume takes no commit, and an open intent on it would hold
    // back the org's block sweep for as long as the host keeps retrying.
    if (!vol || vol.deletedAt) return { status: 404, body: { error: 'volume was deleted', code: 'volume_not_found' } };
    if (auth.kind === 'mount' && (auth.mount.mountPath === '/' || auth.mount.exclusive) && (b.generation == null || Number(b.generation) !== Number(auth.mount.generation))) {
      const what = auth.mount.mountPath === '/' ? 'root disk' : 'exclusive mount';
      return { status: 409, body: { error: `this ${what} generation is no longer the writer: generation ${b.generation ?? 'unknown'} is not ${auth.mount.generation}`, code: 'mount_fenced' } };
    }
    const r = await beginIntent({ volumeId: b.volumeId, orgId: vol!.orgId, hostId, mountId: b.mountId ?? null, commitId: b.commitId, baseCommitId: b.baseCommitId ?? null });
    return ok({ intentId: r.intentId, leaseExpiresAt: r.leaseExpiresAt.toISOString() });
  } catch (e) { return fail(e); }
}

export async function hostReleaseIntent(hostId: string, intentId: string): Promise<HostReply> {
  const [row] = await db.select({ hostId: volumeCommitIntents.hostId }).from(volumeCommitIntents).where(eq(volumeCommitIntents.id, intentId)).limit(1);
  if (!row) return { status: 404, body: { error: 'intent not found', code: 'not_found' } };
  if (row.hostId !== hostId) return deny('this host does not hold that intent');
  await finishIntent(intentId, 'released');
  return ok({});
}

/**
 * image.json and index.bin of a commit sent without inline metadata are in S3
 * before it is recorded. Checked here, where a gap is still cheap to repair:
 * a mount that retried one frozen commit id for weeks can find them reaped or
 * lost, and its stored-index memory would not put them again.
 *
 * Asked only of a commit id old enough to have been reaped: ids are ULIDs
 * carrying the time the host minted them, and the reaper touches files only
 * after COMMIT_FILES_QUIET_DAYS without a write, so a younger id skips the
 * check (every healthy save). Not asked of a commit that changes nothing (its
 * image is its base's, or its sub_path base's derived image) or that sends no
 * index yet. Only a definite absence counts as missing: a storage error here
 * is logged and the file taken as present (the commit is not worse off than
 * before the check).
 */
const COMMIT_CHECK_AFTER_DAYS = 6;
/** Whether missingCommitFiles looks in storage for this submit at all. */
function commitFilesCheckDue(b: z.infer<typeof CommitBody>, inline: boolean): boolean {
  if (!volS3() || inline || b.unchanged) return false;
  let mintedMs = NaN;
  try { mintedMs = decodeTime(b.commitId.slice(3)); } catch { /* not a ULID: checked */ }
  return !(Date.now() - mintedMs < COMMIT_CHECK_AFTER_DAYS * 86_400_000);
}

async function missingCommitFiles(b: z.infer<typeof CommitBody>, noIndex: boolean, inline: boolean, subPath: string): Promise<string[]> {
  if (!commitFilesCheckDue(b, inline)) return [];
  const s3 = volS3()!;
  const [[vol], landed, base, sub] = await Promise.all([
    db.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, b.volumeId)).limit(1),
    commitById(b.commitId),
    b.baseCommitId ? commitById(b.baseCommitId) : Promise.resolve(null),
    b.baseCommitId && subPath
      ? db.select({ imageSha: volumeSubimages.imageSha }).from(volumeSubimages)
        .where(and(eq(volumeSubimages.volumeId, b.volumeId), eq(volumeSubimages.commitId, b.baseCommitId), eq(volumeSubimages.subPath, subPath))).limit(1)
      : Promise.resolve([] as Array<{ imageSha: string }>),
  ]);
  if (!vol || landed) return [];
  if (base && base.imageSha === b.imageSha) return [];
  if (sub[0] && sub[0].imageSha === b.imageSha) return [];
  const dir = commitDir(s3.cfg, vol.orgId, b.volumeId, b.commitId);
  const names = noIndex ? ['image.json'] : ['image.json', 'index.bin'];
  const found = await Promise.all(names.map(async (n) => {
    try { return await statObject(s3, `${dir}${n}`); }
    catch (e: any) {
      console.warn(`[vol] commit ${b.commitId}: cannot tell whether ${n} is stored (${e?.message ?? e}); taken as present`);
      return { mtimeMs: 0, size: 0 };
    }
  }));
  return names.filter((_, i) => !found[i]);
}

export async function hostSubmitCommit(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = CommitBody.parse(raw);
    // An empty indexSha is only ever "the index follows", and only from a
    // sandbox's mount: the gateway always indexes (merges
    // read it). submitCommit then holds it to the single writer's fast-forward.
    const noIndex = b.indexSha === '';
    if (noIndex && (!b.indexPending || !b.mountId)) {
      return { status: 409, body: { error: 'this commit must carry its file index', code: 'index_required' } };
    }
    // The gateway's authority is a read of its own. A mount's goes out as the
    // first statement of the submit's first batch (submitCommit authorize):
    // one round trip less on every save.
    const gateway = b.mountId ? null : await authority(hostId, b.volumeId, null);
    if (!b.mountId && !gateway) return denyMount(hostId, b.volumeId, b.mountId, 'this host does not own that mount or volume');
    if (noIndex && gateway) {
      return { status: 409, body: { error: 'this commit must carry its file index', code: 'index_required' } };
    }
    const meta = verifyInlineMeta(b.meta, b);
    const from = (auth: Authority) => ({
      sandboxId: auth.kind === 'mount' ? auth.mount.sandboxId : null,
      subPath: auth.kind === 'mount' ? auth.mount.subPath : (b.subPath ?? ''),
      authorKind: auth.kind === 'mount' ? 'sandbox' as const : 'system' as const,
      authorId: auth.kind === 'mount' ? auth.mount.sandboxId : null,
      sideKind: auth.kind === 'mount' && auth.sandboxDeleted ? 'orphan' as const : 'side' as const,
      foreignOnly: b.foreignOnly === true && auth.kind === 'mount' && !auth.sandboxDeleted,
      foldersOnly: b.foldersOnly === true,
      unchanged: b.unchanged === true && auth.kind === 'mount',
    });
    // A late retry of an old commit checks its files are still stored, and
    // that check needs the mount's sub_path: such a submit reads its
    // authority up front, as before. Every other submit reads it inside the
    // head CAS's first batch.
    let known = gateway;
    if (b.mountId && commitFilesCheckDue(b, meta.length > 0)) {
      known = await authority(hostId, b.volumeId, b.mountId);
      if (!known) return denyMount(hostId, b.volumeId, b.mountId, 'this host does not own that mount or volume');
      if (known.kind === 'mount' && known.mount.readOnly) return { status: 409, body: { error: 'the mount is read-only', code: 'read_only_mount' } };
    }
    const missing = await missingCommitFiles(b, noIndex, meta.length > 0, known ? from(known).subPath : '');
    if (missing.length) {
      // The host's try stored these (or believed an earlier try had), and they
      // are gone: a commit recorded without them has no image to mount and
      // stalls the org's block sweep. Retryable, so the host puts them again.
      return { status: 503, body: { error: `commit files not in storage (${missing.join(', ')}); the commit is retried`, code: 'commit_files_missing', retryable: true, retry_after: 5 } };
    }
    const mountId = b.mountId;
    // Per-volume slots like the /v1 file writers' (writeSlots.ts): a submit
    // ends on the volume row lock, and past the cap it waits here, in memory,
    // instead of holding a pooled connection in the lock queue. Prod
    // 2026-10-30: host submits sat 30 s in that queue and came back 503.
    // A pool of their own (`host:` key): a /v1 writer holds its slot across a
    // gateway call, so a host submit must never queue behind one.
    let r: Awaited<ReturnType<typeof submitCommit>>;
    try {
      r = await withVolumeWriteSlot(`host:${b.volumeId}`, () => withRetry(() => submitCommit({
        volumeId: b.volumeId, commitId: b.commitId, baseCommitId: b.baseCommitId ?? null, intentId: b.intentId ?? null,
        mountId: mountId ?? null,
        imageSha: b.imageSha, indexSha: noIndex ? null : b.indexSha, sizeBytes: b.sizeBytes, logicalBytes: b.logicalBytes, fileCount: b.fileCount, stats: b.stats,
        authorKind: 'system', ...(known ? from(known) : {}),
        authorize: mountId && !known ? {
          read: (tx) => mountAuthorityQuery(tx, b.volumeId, mountId),
          decide: ([row]) => {
            const auth = mountAuthorityOf(hostId, row);
            if (!auth) throw new SubmitRefused(null);
            if (auth.kind === 'mount' && auth.mount.readOnly) throw new SubmitRefused({ status: 409, body: { error: 'the mount is read-only', code: 'read_only_mount' } });
            return from(auth);
          },
        } : undefined,
        hostFlags: mountId && !known ? { foreignOnly: b.foreignOnly === true, foldersOnly: b.foldersOnly === true, unchanged: b.unchanged === true } : undefined,
        meta, pendingBlocks: b.pendingBlocks, l2Node: b.l2Node ?? null, hostId,
        pendingNodes: b.pendingNodes?.length === b.pendingBlocks.length ? b.pendingNodes : undefined,
        generation: b.generation ?? null, finish: mountId ? commandOf(b.command) : undefined,
        saveAfter: mountId && b.saveAfter
          ? { dirtyBytes: b.saveAfter.dirtyBytes, seq: b.saveAfter.seq, unsavedSince: b.saveAfter.unsavedSince ? new Date(b.saveAfter.unsavedSince).toISOString() : null }
          : undefined,
      }), SUBMIT_RETRY));
    } catch (e) {
      if (e instanceof SubmitRefused) return e.reply ?? await denyMount(hostId, b.volumeId, mountId, 'this host does not own that mount or volume');
      throw e;
    }
    const body: Record<string, unknown> = { outcome: r.outcome, headCommitId: r.headCommitId };
    if (r.seq !== undefined) body.seq = r.seq;
    if (r.mergeJobId) body.mergeJobId = r.mergeJobId;
    if (r.commandsFinished?.length) body.commandsFinished = r.commandsFinished;
    // reports: this control plane takes POST /vol/reports (hostReports).
    if (mountId) body.ackPolicy = { ...volAckPolicy(), reports: true };
    return ok(body);
  } catch (e) { return fail(e); }
}

/**
 * The caller wrote this commit: it holds its intent, owns the mount that made
 * it, or is the volume's gateway.
 */
async function commitAuthority(hostId: string, commitId: string) {
  const c = await commitById(commitId);
  if (!c) return { commit: null, ok: false };
  const [intent] = await db.select({ h: volumeCommitIntents.hostId }).from(volumeCommitIntents)
    .where(and(eq(volumeCommitIntents.commitId, commitId), eq(volumeCommitIntents.volumeId, c.volumeId))).limit(1);
  if (intent?.h === hostId) return { commit: c, ok: true };
  if (c.mountId) {
    const [m] = await db.select({ h: volumeMounts.hostId }).from(volumeMounts).where(eq(volumeMounts.id, c.mountId)).limit(1);
    if (m?.h === hostId) return { commit: c, ok: true };
  }
  const [v] = await db.select({ gw: volumes.gatewayHostId }).from(volumes).where(eq(volumes.id, c.volumeId)).limit(1);
  return { commit: c, ok: v?.gw === hostId };
}

/**
 * POST /vol/commits/:id/meta-flushed: the host put the commit's inline
 * metadata in S3. The CP checks every object is there before it drops the
 * Postgres copy; `flushed:false` means it is not (the CP's own flush follows).
 */
export async function hostMetaFlushed(hostId: string, commitId: string): Promise<HostReply> {
  try {
    const commit = await commitById(commitId);
    if (!commit) return { status: 404, body: { error: 'commit not found', code: 'not_found' } };
    if (commit.metaFlushed) return ok({ flushed: true });
    // The report carries no data: the CP HEADs every object in S3 itself
    // before it drops its copy. So any host on the volume's object store may
    // report it; the one that wrote the commit may have lost the mount (moved,
    // detached) by the time its flush lands, and a 403 would leave it retrying.
    const [[h], [v]] = await Promise.all([
      db.select({ fp: hosts.volConfigFingerprint }).from(hosts).where(eq(hosts.id, hostId)).limit(1),
      db.select({ fp: volumes.storageConfigFingerprint }).from(volumes).where(eq(volumes.id, commit.volumeId)).limit(1),
    ]);
    if (!h || (v?.fp && h.fp !== v.fp)) {
      const { ok: allowed } = await commitAuthority(hostId, commitId);
      if (!allowed) return deny('this host is not on the volume\'s object store');
    }
    return ok({ flushed: await hostReportedMetaFlushed({ id: commit.id, volumeId: commit.volumeId, orgId: commit.orgId }) });
  } catch (e) { return fail(e); }
}

const LookupBody = z.object({ volumeId: z.string().min(1).max(64), mountId: z.string().max(64).optional(), verify: z.boolean().optional() });

/**
 * POST /vol/commits/:id/lookup: what the control plane recorded for a commit
 * id ({ commit: ref }), or 404 commit_not_found. A host asks before a retry
 * of a commit an earlier try (or an earlier process) may have landed writes
 * the commit's index.bin, whose key is the commit's alone: a retry by another
 * build indexes the same image into other bytes, and stored over the
 * recorded index it failed every load of the commit (vold lookupLanded).
 * Asked also before a late index is stored, and with verify for a base whose
 * index no longer loads: the commit is repaired first (vol/indexRepair.ts),
 * so a single writer's or a reopened mount's base heals without a merge.
 */
export async function hostLookupCommit(hostId: string, commitId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = LookupBody.parse(raw);
    const notFound: HostReply = { status: 404, body: { error: 'commit not found', code: 'commit_not_found' } };
    const [[h], [v]] = await Promise.all([
      db.select({ fp: hosts.volConfigFingerprint }).from(hosts).where(eq(hosts.id, hostId)).limit(1),
      db.select({ fp: volumes.storageConfigFingerprint }).from(volumes).where(eq(volumes.id, b.volumeId)).limit(1),
    ]);
    if (!v) return notFound;
    // A host on the volume's object store reads its files anyway; any other
    // holds a mount of the volume, is its gateway, or wrote the commit.
    if (!h || !v.fp || h.fp !== v.fp) {
      const held = await authority(hostId, b.volumeId, b.mountId || null).catch(() => null);
      if (!held && !(await commitAuthority(hostId, commitId)).ok) return deny('this host is not on the volume\'s object store');
    }
    let c = await commitById(commitId);
    if (!c || c.volumeId !== b.volumeId) return notFound;
    if (b.verify) {
      const { repairIndexSha } = await import('./indexRepair');
      if (['repaired', 'flushed'].includes(await repairIndexSha(c.id).catch(() => 'skipped'))) c = (await commitById(commitId)) ?? c;
    }
    return ok({ commit: { ...refOf(c), subPath: c.subPath ?? '' } });
  } catch (e) { return fail(e); }
}

const IndexBody = z.object({
  volumeId: z.string().min(1).max(64), indexSha: sha,
  logicalBytes: z.number().int().nonnegative().default(0), fileCount: z.number().int().nonnegative().default(0),
  changedPaths: z.number().int().nonnegative().default(0), deletedPaths: z.number().int().nonnegative().default(0),
});

/**
 * POST /vol/commits/:id/index (ptxp-v2 P1): the file index of a commit
 * accepted without one is in S3 (index.bin and its pages). Only the host
 * that wrote the commit reports it, once: the row takes the sha while it is
 * still NULL, and commit.json is written again. 409 index_settled when it
 * already has one (the host drops its job).
 */
export async function hostCommitIndexed(hostId: string, commitId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = IndexBody.parse(raw);
    const commit = await commitById(commitId);
    if (!commit || commit.volumeId !== b.volumeId) return { status: 404, body: { error: 'commit not found', code: 'commit_not_found' } };
    // The writing host, or any host on the volume's object store: the
    // writer may have lost the mount (a stop, a move) before its index
    // landed, and the reconciler has another host build it (volume.index).
    // The row only takes a sha while it has none, and the sha must name an
    // index.bin in the commit's directory for any reader to load it.
    const [[h], [v]] = await Promise.all([
      db.select({ fp: hosts.volConfigFingerprint }).from(hosts).where(eq(hosts.id, hostId)).limit(1),
      db.select({ fp: volumes.storageConfigFingerprint }).from(volumes).where(eq(volumes.id, commit.volumeId)).limit(1),
    ]);
    if (!h || !v?.fp || h.fp !== v.fp) {
      const { ok: allowed } = await commitAuthority(hostId, commitId);
      if (!allowed) return deny('this host is not on the volume\'s object store');
    }
    if (commit.indexSha != null) {
      return commit.indexSha === b.indexSha ? ok({ indexed: true }) : { status: 409, body: { error: 'the commit already has an index', code: 'index_settled' } };
    }
    // The row takes only the sha of the index.bin the commit's directory
    // holds: the key is the commit's alone, and another build's index of the
    // same commit (a job resumed after a host roll, a second host's
    // volume.index) may have been stored over the reported one. A row naming
    // bytes that are not there failed every load of the commit for good.
    const s3 = volS3();
    if (s3) {
      const stored = await getObject(s3, `${commitDir(s3.cfg, commit.orgId, commit.volumeId, commit.id)}index.bin`);
      if (!stored || sha256Hex(stored) !== b.indexSha) {
        return { status: 409, body: { error: 'the commit\'s stored index.bin is not the reported index', code: 'index_not_stored' } };
      }
    }
    const stats = { ...(commit.stats as Record<string, unknown> ?? {}), changed_paths: b.changedPaths, deleted_paths: b.deletedPaths, index_late: true };
    const [row] = await db.update(volumeCommits).set({ indexSha: b.indexSha, logicalBytes: b.logicalBytes, fileCount: b.fileCount, stats })
      .where(and(eq(volumeCommits.id, commitId), isNull(volumeCommits.indexSha))).returning();
    if (!row) {
      // A concurrent report took the row: this one is answered by what it took.
      const now = await commitById(commitId);
      return now?.indexSha === b.indexSha ? ok({ indexed: true }) : { status: 409, body: { error: 'the commit already has an index', code: 'index_settled' } };
    }
    // The head's usage follows its newest indexed commit.
    await db.update(volumes).set({ logicalBytes: b.logicalBytes, fileCount: b.fileCount })
      .where(and(eq(volumes.id, row.volumeId), eq(volumes.headCommitId, row.id)));
    void writeCommitJson(row);
    return ok({ indexed: true });
  } catch (e) { return fail(e); }
}

/** The heartbeat schema's volSave cap (api/hosts.ts): hostVolSave reads it all. */
export const VOL_SAVE_MAX = 10_000;

/**
 * How long an unflushed row must be missing from its host's complete volSave
 * (and untouched by any report) before hostVolSave ends it as a ghost
 * (endGhostUnflushed). Well past a report's retries (the daemon's last ones
 * run about ten minutes), and short against a volume whose every new writer
 * the row refuses.
 */
const GHOST_UNFLUSHED_GRACE_MS = 10 * 60_000;

/**
 * When this process first saw each unflushed row missing from its host's
 * complete list, per host. A beat that is not complete forgets the host: the
 * absence must be seen without a gap. Per process, so a restart (or a beat
 * that lands on the other control plane) only ever delays the end.
 */
const ghostMissingSince = new Map<string, Map<string, number>>();

/**
 * The heartbeat's volSave: every writable mount's dirty bytes, frozen epochs
 * a commit is still uploading included, written onto the mount row while
 * this host holds that generation. It is what GET .../volumes/:mount shows
 * as unsaved: mount reports come only at attach, failure and landing, so a
 * commit uploading tens of GB read as dirty 0 until it landed or failed.
 * Single-writer mounts under the work RPO (ptxp-v2 P1) also carry the age of
 * their oldest unsaved write; a mount the host lists with no unsavedSince
 * has every write saved.
 *
 * complete: the host lists every mount it holds (volSaveAll). A live row of
 * this host it no longer lists then has nothing unsaved here. An unflushed
 * one is ended by its own report; only one missing from every complete list
 * for ghostGraceMs, with no report in that time, is ended by the absence
 * (endGhostUnflushed): the report that should have ended it was lost.
 * Absence counts only when every entry names its mount and the list fits
 * VOL_SAVE_MAX: a mount past the cap, or an entry that does not parse, is
 * not missing, so it keeps its figures.
 */
export async function hostVolSave(hostId: string, raw: unknown[], complete = false,
  opts: { ghostGraceMs?: number } = {}): Promise<number> {
  const rows: Array<{ id: string; gen: number; dirty: number; since: string | null; last: string | null; bp: boolean; seq: number | null }> = [];
  // The mounts the host names, whether or not the rest of the entry parses,
  // and whether it named every one: only then does absence mean anything.
  const listed: string[] = [];
  let whole = raw.length <= VOL_SAVE_MAX;
  for (const e of raw.slice(0, VOL_SAVE_MAX)) {
    const r = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    if (typeof r.mountId !== 'string' || r.mountId.length > 64) { whole = false; continue; }
    listed.push(r.mountId);
    const gen = typeof r.generation === 'number' && Number.isInteger(r.generation) && r.generation > 0 ? r.generation : null;
    if (gen == null) continue;
    const ts = (v: unknown) => (typeof v === 'string' && v.length <= 64 && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
    rows.push({ id: r.mountId, gen, dirty: typeof r.dirtyBytes === 'number' && r.dirtyBytes >= 0 ? Math.floor(r.dirtyBytes) : 0,
      since: ts(r.unsavedSince), last: ts(r.lastCommitAt), bp: r.backpressure === true,
      seq: typeof r.saveSeq === 'number' && Number.isInteger(r.saveSeq) && r.saveSeq > 0 && r.saveSeq <= 0xffffffff ? r.saveSeq : null });
  }
  // Every UPDATE below locks its rows first, in id order, and skips a row
  // another transaction holds: the host lists its mounts in no set order,
  // and two beats overlapping on a slow database (or one on each CP) took
  // the same rows in different orders and deadlocked, while holding mount
  // rows a commit's last write waits on. The figures are advisory and every
  // beat sends them again, so a row skipped now is refreshed on the next.
  // A single-writer mount this host no longer lists (closed, moved, or the
  // flag turned off) has no unsaved age to show: never a stale one. It reads
  // the host's flagged rows through volume_mounts_unsaved_host_idx
  // (migrations/2026-11-25-volume-mounts-unsaved-host-index.sql), not the table.
  if (whole) {
    await db.execute(sql`
      WITH l AS MATERIALIZED (
        SELECT id FROM volume_mounts
         WHERE host_id = ${hostId} AND (unsaved_since IS NOT NULL OR backpressure)
           AND id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(listed)}::jsonb))
         ORDER BY id FOR NO KEY UPDATE SKIP LOCKED)
      UPDATE volume_mounts m SET unsaved_since = NULL, backpressure = false FROM l WHERE m.id = l.id`);
  }
  if (complete && whole) {
    await db.execute(clearUnlistedDirtySql(hostId, listed));
    await endGhosts(hostId, listed, opts.ghostGraceMs ?? GHOST_UNFLUSHED_GRACE_MS);
  } else {
    ghostMissingSince.delete(hostId);
  }
  if (!rows.length) return 0;
  // A mount marked lost with its host (markHostMountsLost) that the host
  // lists again at the same generation, its sandbox still running there: the
  // host came back with the VM serving it. Left lost, drive sync never moved
  // it on (it syncs only mounted rows), so every later commit merged against
  // a given weeks old, which retention had purged: each one parked, and its
  // host gave it up. Only rows lost for that reason: any other lost row names
  // the data that went with it. Nor one whose detach is half done: its guest
  // has unmounted it, and the detach goes on (resendHalfDoneDetaches).
  const revived = await db.execute(sql`
    WITH x AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows.map((r) => ({ id: r.id, gen: r.gen })))}::jsonb) AS x(id text, gen int)),
    l AS MATERIALIZED (
      SELECT m.id FROM volume_mounts m JOIN x ON x.id = m.id
        JOIN sandboxes s ON s.id = m.sandbox_id AND s.host_id = ${hostId} AND s.state = 'running' AND s.deleted_at IS NULL
       WHERE m.host_id = ${hostId} AND m.generation = x.gen AND m.unmounted_at IS NULL AND m.state = 'lost'
         AND m.replica_id IS NULL AND (m.error IS NULL OR m.error = ${HOST_LOST_ERROR})
         AND NOT ${detachIsHalfDone()}
       ORDER BY m.id FOR NO KEY UPDATE OF m SKIP LOCKED)
    UPDATE volume_mounts m SET state = 'mounted', error = NULL, updated_at = now()
      FROM l WHERE m.id = l.id AND m.state = 'lost' AND m.unmounted_at IS NULL
    RETURNING m.id, m.generation`) as unknown as Array<{ id: string; generation: number }>;
  // What these generations held was not lost after all (hostLostWrites.ts).
  if (revived.length) await withdrawHostLostWrites(hostId, revived.map((r) => ({ id: r.id, generation: Number(r.generation) })));
  for (const r of revived) {
    console.warn(`[vol] mount ${r.id} on host ${hostId} was marked lost with its host, which still serves it; mounted again`);
    notifyVol(mountKey(r.id));
    void scheduleMountSync(r.id).catch((e) => console.warn(`[vol] sync of revived mount ${r.id}: ${e?.message ?? e}`));
  }
  // A beat dated by its save sequence never takes the row's figures back
  // past a later one: a commit writes what it leaves unsaved as it lands
  // (submitCommit saveAfter), and a beat sampled before that, still counting
  // the bytes it saved, arrives after it. An undated beat (an older host)
  // applies as before.
  const fresh = sql`(x.seq IS NULL OR m.dirty_seq IS NULL OR ${dirtySeqOf(sql`x.gen`, sql`x.seq`)} >= m.dirty_seq)`;
  const res = await db.execute(sql`
    WITH x AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS x(id text, gen int, dirty bigint, since timestamptz, last timestamptz, bp boolean, seq bigint)),
    l AS MATERIALIZED (
      SELECT m.id FROM volume_mounts m JOIN x ON x.id = m.id
       WHERE m.host_id = ${hostId} AND m.generation = x.gen AND m.unmounted_at IS NULL
         AND (m.dirty_bytes IS DISTINCT FROM x.dirty OR m.unsaved_since IS DISTINCT FROM x.since OR m.backpressure IS DISTINCT FROM x.bp
              OR x.last > m.last_commit_at OR (m.last_commit_at IS NULL AND x.last IS NOT NULL))
       ORDER BY m.id FOR NO KEY UPDATE OF m SKIP LOCKED)
    UPDATE volume_mounts m SET
      dirty_bytes = CASE WHEN ${fresh} THEN x.dirty ELSE m.dirty_bytes END,
      unsaved_since = CASE WHEN ${fresh} THEN x.since ELSE m.unsaved_since END,
      dirty_seq = CASE WHEN x.seq IS NOT NULL AND ${fresh} THEN ${dirtySeqOf(sql`x.gen`, sql`x.seq`)} ELSE m.dirty_seq END,
      backpressure = x.bp,
      last_commit_at = GREATEST(m.last_commit_at, x.last)
    FROM x, l
    WHERE m.id = x.id AND m.id = l.id AND m.generation = x.gen`);
  return Number((res as any)?.count ?? (res as any)?.rowCount ?? 0);
}

/**
 * A complete volSave's dirty-bytes half: the live rows of this host with dirty
 * bytes that it no longer lists have nothing unsaved here. It reads them along
 * volume_mounts_dirty_host_idx (migrations/2026-12-10-volume-mounts-dirty-host-index.sql),
 * a handful of rows fleet-wide, so keep its predicate (unmounted_at IS NULL AND
 * dirty_bytes > 0) in step. Before it, every complete beat read every live
 * mount of its host from the heap (prod EU 2026-12-10: 3,070 rows, 1,710
 * buffers for one host, to find 1 of the fleet's 2 dirty rows; 1-3 s in
 * IO/AioIoCompletion when those pages were cold).
 */
export const clearUnlistedDirtySql = (hostId: string, listed: string[]) => sql`
      WITH l AS MATERIALIZED (
        SELECT id FROM volume_mounts
         WHERE host_id = ${hostId} AND unmounted_at IS NULL AND dirty_bytes > 0 AND state <> 'unflushed'
           AND id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(listed)}::jsonb))
         ORDER BY id FOR NO KEY UPDATE SKIP LOCKED)
      UPDATE volume_mounts m SET dirty_bytes = 0 FROM l WHERE m.id = l.id`;

/**
 * The ghost half of a complete volSave: the unflushed rows of this host it
 * does not list. Each is timed from the first complete beat that missed it;
 * one missed for graceMs that no report touched for as long is ended. Only
 * the private read/write mounts the list covers: a shared-volume attachment
 * has no overlay of its own.
 */
async function endGhosts(hostId: string, listed: string[], graceMs: number): Promise<void> {
  const missing = await db.execute(sql`
    SELECT id FROM volume_mounts
     WHERE host_id = ${hostId} AND unmounted_at IS NULL AND state = 'unflushed'
       AND read_only = false AND replica_id IS NULL AND share_effective IS DISTINCT FROM 'node'
       AND id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(listed)}::jsonb))`) as unknown as Array<{ id: string }>;
  const now = Date.now();
  const before = ghostMissingSince.get(hostId);
  const since = new Map<string, number>();
  for (const r of missing) since.set(r.id, before?.get(r.id) ?? now);
  if (since.size) ghostMissingSince.set(hostId, since);
  else ghostMissingSince.delete(hostId);
  const cutoff = new Date(now - graceMs);
  for (const [id, t] of since) {
    if (now - t < graceMs) continue;
    try {
      if (await endGhostUnflushed(hostId, id, cutoff)) since.delete(id);
    } catch (e: any) {
      console.warn(`[vol] end unflushed mount ${id} its host ${hostId} no longer holds: ${e?.message ?? e}`);
    }
  }
}

/** Hosts with a volSave running in this process: a beat never starts a second one. */
const volSaveRunning = new Set<string>();

/**
 * The heartbeat's volSave, off the beat's critical path: at most one at a time
 * per host here, so beats arriving faster than the database answers do not
 * pile up writes to the same rows. A beat that finds one running sends its
 * figures again on the next beat; null means this one was skipped.
 */
export function startHostVolSave(hostId: string, raw: unknown[], complete = false): Promise<number> | null {
  if (volSaveRunning.has(hostId)) return null;
  volSaveRunning.add(hostId);
  return hostVolSave(hostId, raw, complete)
    .catch((e) => { console.warn(`[vol] volSave ${hostId}: ${e?.message ?? e}`); return 0; })
    .finally(() => { volSaveRunning.delete(hostId); });
}

const BlocksFlushedBody = z.object({ shas: z.array(sha).min(1).max(PENDING_BLOCKS_MAX), commitId: z.string().max(64).nullish(),
  // What storing all of the commit's pending blocks uploaded (vold FlushedReport.StoredBytes). One that does not parse
  // is dropped, never a reason to refuse the report.
  storedBytes: z.number().int().nonnegative().optional().catch(undefined) });

/** POST /vol/blocks/flushed: fast-acked blocks this host wrote are in S3 now. Only its own rows go. */
export async function hostBlocksFlushed(hostId: string, raw: unknown, settle?: Set<string>): Promise<HostReply> {
  try {
    const b = BlocksFlushedBody.parse(raw);
    // A report that names no commit does not say which org's copy it stored:
    // only the rows whose org's copy is in S3 go (blocksFlushedUnscoped).
    return ok({ deleted: b.commitId ? await blocksFlushed(hostId, b.shas, b.commitId, null, undefined, settle, b.storedBytes) : await blocksFlushedUnscoped(hostId, b.shas, undefined, settle) });
  } catch (e) { return fail(e); }
}

/** Most items of each kind one batched report carries (the host's reporter sends at most this many). */
export const VOL_REPORT_ITEMS_MAX = 256;
/** Most block shas one batched report carries over all its flushed items. */
const VOL_REPORT_SHAS_MAX = 20_000;
/** Items of one report run at once: each is a statement or two, or a few S3 reads. */
const VOL_REPORT_PARALLEL = 8;

const ReportsBody = z.object({
  flushed: z.array(z.unknown()).max(VOL_REPORT_ITEMS_MAX).default([]),
  metaFlushed: z.array(z.object({ commitId: z.string().min(1).max(64) }).passthrough()).max(VOL_REPORT_ITEMS_MAX).default([]),
  stored: z.array(z.unknown()).max(VOL_REPORT_ITEMS_MAX).default([]),
});

/** One item's answer in a batched report: its route's status and body. */
type ItemReply = { status: number } & Record<string, unknown>;

/**
 * POST /vol/reports: the reports a host has queued since its last one, of
 * every commit and upload on it, in one request (hosts at vol_v 17, once a
 * commit answer said the control plane takes them, ackPolicy.reports):
 *
 *   flushed      [{commitId?, shas}]  as POST /vol/blocks/flushed
 *   metaFlushed  [{commitId}]         as POST /vol/commits/:id/meta-flushed
 *   stored       [{volumeId, upload, refs}]  as POST /vol/chunks/stored
 *
 * None of them is on a commit's acknowledgement path, and each item is
 * answered as its own route would answer it ({status, ...body}, in order), so
 * one refused or failed item never fails the others. Every guarantee is the
 * route's: a flushed item clears only this host's rows, a meta-flushed one
 * drops the Postgres copy only after the CP reads every object in S3, a
 * stored item is checked against the volume's authority. The old routes stay
 * for hosts below 17.
 */
export async function hostReports(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = ReportsBody.parse(raw);
    const shas = b.flushed.reduce((n: number, f: any) => n + (Array.isArray(f?.shas) ? f.shas.length : 0), 0);
    if (shas > VOL_REPORT_SHAS_MAX) return { status: 400, body: { error: `at most ${VOL_REPORT_SHAS_MAX} flushed blocks per report`, code: 'bad_request' } };
    // The flushed items' volumes are settled once, after all of them
    // (durable_seq, the merge waiting on them), not once per item.
    const settle = new Set<string>();
    const tasks: Array<() => Promise<HostReply>> = [
      ...b.flushed.map((f) => () => hostBlocksFlushed(hostId, f, settle)),
      ...b.metaFlushed.map((m) => () => hostMetaFlushed(hostId, m.commitId)),
      ...b.stored.map((s) => () => hostChunksStored(hostId, s)),
    ];
    const out: ItemReply[] = new Array(tasks.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < tasks.length; i = next++) {
        try {
          const r = await tasks[i]!();
          out[i] = { status: r.status, ...r.body };
        } catch (e: any) {
          // An item the database or S3 failed: the host sends it again, the
          // others keep their answers.
          console.warn(`[vol] host ${hostId} report item: ${e?.message ?? e}`);
          out[i] = { status: 503, error: 'the report could not be recorded; send it again', code: 'unavailable', retryable: true };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(VOL_REPORT_PARALLEL, tasks.length) }, worker));
    const nf = b.flushed.length, nm = b.metaFlushed.length;
    // As on the route: the rows are cleared whatever this does, and a
    // durable_seq it failed to move moves with the volume's next report or
    // head move (durableSeqOnAdvance).
    try { await settleFlushed(settle); } catch (e: any) {
      console.warn(`[vol] host ${hostId} report: settling ${[...settle].join(',')}: ${e?.message ?? e}`);
    }
    return ok({ flushed: out.slice(0, nf), metaFlushed: out.slice(nf, nf + nm), stored: out.slice(nf + nm) });
  } catch (e) { return fail(e); }
}

type MetaReply = { status: number; body: Record<string, unknown> } | { status: 200; bytes: Uint8Array };

/**
 * GET /vol/meta/:kind/:sha?volumeId=: a metadata body still held in Postgres,
 * for a reader whose S3 GET missed. The caller must mount the volume or be
 * its gateway; the body is looked up in that volume's org only. 404 when it
 * is not held (flushed meanwhile: read S3 again). The reader verifies the sha.
 */
export async function hostGetMeta(hostId: string, kind: string, shaHex: string, q: { volumeId?: string; commitId?: string }): Promise<MetaReply> {
  if (!META_KINDS.includes(kind as MetaKind) || !/^[0-9a-f]{64}$/.test(shaHex) || !q.volumeId) {
    return { status: 400, body: { error: 'kind must be image|index|maps|idx, sha 64 hex, and volumeId is required', code: 'bad_request' } };
  }
  const [vol] = await db.select({ orgId: volumes.orgId, gw: volumes.gatewayHostId }).from(volumes).where(eq(volumes.id, q.volumeId)).limit(1);
  if (!vol) return { status: 404, body: { error: 'volume not found', code: 'volume_not_found' } };
  if (vol.gw !== hostId) {
    const [m] = await db.select({ id: volumeMounts.id }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, q.volumeId), eq(volumeMounts.hostId, hostId), isNull(volumeMounts.unmountedAt))).limit(1);
    if (!m) return deny('this host neither mounts that volume nor is its gateway');
  }
  const body = await loadMetaBody(vol.orgId, kind as MetaKind, shaHex, q.commitId ?? null);
  if (!body) return { status: 404, body: { error: 'not held; read object storage', code: 'not_found' } };
  return { status: 200, bytes: body };
}

/**
 * The org a host may use the chunk catalog for: the volume's, when the host
 * mounts it or is its gateway (the hosts that
 * commit it). Only format 2 volumes write chunks.
 */
async function chunkAuthority(hostId: string, volumeId: string): Promise<{ orgId: string } | HostReply> {
  // The mount read goes out with the volume's (one round trip, not two): a
  // committing mount's host is the usual caller, and the gateway's answer
  // just does not use it.
  const [[vol], [m]] = await Promise.all([
    db.select({ orgId: volumes.orgId, gw: volumes.gatewayHostId, format: volumes.volFormat, deletedAt: volumes.deletedAt }).from(volumes).where(eq(volumes.id, volumeId)).limit(1),
    // A mount closed within the grace still counts (chunks.ts CLOSED_MOUNT_CATALOG_GRACE_MIN):
    // its host may still be storing the chunks of the save it acked last.
    db.select({ id: volumeMounts.id, open: sql<boolean>`${volumeMounts.unmountedAt} IS NULL` }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, volumeId), eq(volumeMounts.hostId, hostId),
        sql`(${volumeMounts.unmountedAt} IS NULL OR ${volumeMounts.unmountedAt} > now() - interval '1 minute' * ${CLOSED_MOUNT_CATALOG_GRACE_MIN}::int)`))
      .orderBy(sql`${volumeMounts.unmountedAt} IS NULL DESC`).limit(1),
  ]);
  if (!vol) return { status: 404, body: { error: 'volume not found', code: 'volume_not_found' } };
  // A conversion of the volume running on this host writes its recipes
  // through the catalog while the volume is still format 1 (chunks.ts
  // convertingSql): let in, asked only when the answer would be a refusal.
  let converting: boolean | null = null;
  const isConverting = async () => (converting ??= await hostConverting(hostId, volumeId));
  // A closed mount's grace is for a volume that still exists (holdsSql).
  const mounts = !!m && (m.open || !vol.deletedAt);
  if (vol.gw !== hostId) {
    if (!mounts && !(await isConverting())) return deny('this host neither mounts that volume nor is its gateway');
  }
  if (Number(vol.format ?? 1) < 2 && !(await isConverting())) return formatOne;
  rememberVolumeOrg(volumeId, vol.orgId);
  return { orgId: vol.orgId };
}

const formatOne: HostReply = { status: 409, body: { error: 'the volume stores whole blocks (format 1)', code: 'conflict' } };

/**
 * The org of a volume a host has asked the catalog about: a volume's org never
 * changes, so the next call carries its authority check in its own statements
 * (chunks.ts ChunkServes) instead of reading the volume first. A call whose
 * statements find the org is not the one remembered reads it again.
 */
const volumeOrgs = new Map<string, string>();
const VOLUME_ORGS_MAX = 20_000;
function rememberVolumeOrg(volumeId: string, orgId: string): void {
  volumeOrgs.delete(volumeId);
  volumeOrgs.set(volumeId, orgId);
  if (volumeOrgs.size > VOLUME_ORGS_MAX) volumeOrgs.delete(volumeOrgs.keys().next().value!);
}

/** The answer for a host the catalog refused: what chunkAuthority would have said. */
function chunkRefusal(why: 'missing' | 'denied' | 'format'): HostReply {
  if (why === 'missing') return { status: 404, body: { error: 'volume not found', code: 'volume_not_found' } };
  if (why === 'denied') return deny('this host neither mounts that volume nor is its gateway');
  return formatOne;
}

/**
 * A catalog call for a volume whose org is remembered, its authority checked
 * by its own statements: the answer, or null when the call is to go the long
 * way (the org is not known, or is not the one remembered). A call with
 * nothing to look up or record takes the long way: it has no statement to
 * carry the check.
 */
async function servedCall(hostId: string, volumeId: string, busy: boolean, call: (orgId: string) => Promise<HostReply>): Promise<HostReply | null> {
  const orgId = volumeOrgs.get(volumeId);
  if (!orgId || !busy) return null;
  try { return await call(orgId); } catch (e) {
    if (!(e instanceof ChunkRefused)) throw e;
    if (e.why === 'stale') { volumeOrgs.delete(volumeId); return null; }
    return chunkRefusal(e.why);
  }
}

/** POST /vol/chunks/claim: the catalog's answer for a batch of a commit's new chunks (vol/chunks.ts). */
export async function hostClaimChunks(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = ChunkClaimBody.parse(raw);
    const served = await servedCall(hostId, b.volumeId, b.chunks.length + b.gone.length > 0, async (orgId) =>
      ok({ chunks: await claimChunks(orgId, b.upload, b.chunks, b.gone, { serves: { hostId, volumeId: b.volumeId } }) }));
    if (served) return served;
    const auth = await chunkAuthority(hostId, b.volumeId);
    if ('status' in auth) return auth;
    return ok({ chunks: await claimChunks(auth.orgId, b.upload, b.chunks, b.gone) });
  } catch (e) { return fail(e); }
}

/** POST /vol/chunks/stored: where an upload stored a pack's chunks. */
export async function hostChunksStored(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = ChunkStoredBody.parse(raw);
    const served = await servedCall(hostId, b.volumeId, b.refs.length > 0, async (orgId) =>
      ok({ recorded: await chunksStored(orgId, b.upload, b.refs, { serves: { hostId, volumeId: b.volumeId } }) }));
    if (served) return served;
    const auth = await chunkAuthority(hostId, b.volumeId);
    if ('status' in auth) return auth;
    return ok({ recorded: await chunksStored(auth.orgId, b.upload, b.refs) });
  } catch (e) { return fail(e); }
}

/**
 * Whether commit `id` of the volume is on the head at sequence `headSeq`: a
 * head commit at or before it, or a side commit whose merge landed at or
 * before it (the landed seq givenRemovedCopies reads). Ordered by the head
 * sequence, never by commit ids, whose ULID time comes from whichever
 * machine minted them. A commit of no such row (another volume's, or a
 * computed id) is not on it. Primary-key and unique-index lookups only.
 */
export async function commitLandedBy(volumeId: string, id: string, headSeq: number): Promise<boolean> {
  const [r] = await db.execute(sql`
    SELECT CASE WHEN c.on_head THEN c.seq ELSE rc.seq END AS landed
      FROM volume_commits c
      LEFT JOIN volume_merge_jobs j ON j.side_commit_id = c.id AND j.state = 'done' AND NOT c.on_head
      LEFT JOIN volume_commits rc ON rc.id = j.result_commit_id
     WHERE c.volume_id = ${volumeId} AND c.id = ${id}
  `) as Array<{ landed: number | string | null }>;
  return r?.landed != null && Number(r.landed) <= headSeq;
}

/**
 * The head a mount should pull to, as a CommitRef (derived for sub_path
 * mounts). With `afterJob`, first long-polls until that merge job leaves
 * pending and returns its outcome as a HostCommitResult.
 */
/**
 * A merge of this mount's own commits that has not landed on head yet.
 * Scoped to the volume so it rides volume_merge_jobs_volume_pending_idx
 * instead of walking every open merge job in the fleet (it is polled per
 * long-poll tick).
 */
export async function mountMergePending(volumeId: string, mountId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 FROM volume_merge_jobs j JOIN volume_commits c ON c.id = j.side_commit_id
     WHERE j.volume_id = ${volumeId} AND j.state IN ('pending', 'running') AND c.mount_id = ${mountId} LIMIT 1
  `) as any[];
  return rows.length > 0;
}

/**
 * The in-guest `pt-vol wait`: has this host's mount applied `commit` yet
 * (vol/handoff.ts)? Answers within waitMs (at most 30 s) either way.
 */
export async function hostMountWait(hostId: string, mountId: string, q: { commit?: string; waitMs?: string }): Promise<HostReply> {
  try {
    const [row] = await db.select({ volumeId: volumeMounts.volumeId }).from(volumeMounts)
      .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId))).limit(1);
    if (!row) return deny('this host does not own that mount');
    if (!q.commit || !COMMIT_ID_RE.test(q.commit)) return { status: 400, body: { error: 'commit must be a commit id', code: 'bad_request' } };
    const waitMs = Math.max(0, Math.min(30_000, Number(q.waitMs ?? 30_000) || 0));
    const { waitApplied } = await import('./handoff');
    const r = await waitApplied(row.volumeId, q.commit, mountId, waitMs);
    return { status: 200, body: { applied: r.applied, headCommitId: r.head_commit_id, mountedCommitId: r.mounts[0]?.mounted_commit_id ?? null } };
  } catch (e) {
    if (e instanceof VolConflict) return { status: e.status, body: { error: e.message, code: e.code } };
    throw e;
  }
}

export async function hostMountHead(hostId: string, mountId: string, q: { afterJob?: string; waitMs?: string; settled?: string; from?: string; fromLanded?: string }): Promise<HostReply> {
  try {
    const waitMs = Math.max(0, Math.min(30_000, Number(q.waitMs ?? 30_000) || 0));
    const deadline = Date.now() + waitMs;
    const [row] = await db.select({ m: volumeMounts, v: volumes }).from(volumeMounts).innerJoin(volumes, eq(volumes.id, volumeMounts.volumeId))
      .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.hostId, hostId))).limit(1);
    if (!row) return deny('this host does not own that mount');
    const out: Record<string, unknown> = {};
    if (q.afterJob) {
      // The job must be this mount's own: another volume's (or another
      // mount's) job result lists paths this host has no business seeing.
      const own = await mergeJobState(q.afterJob);
      if (!own) return { status: 404, body: { error: 'merge job not found', code: 'not_found' } };
      const side = own.job.volumeId === row.v.id ? await commitById(own.job.sideCommitId) : null;
      if (!side || side.mountId !== mountId) return deny('that merge job is not this mount\'s');
      const st = await waitUntil(headKey(row.v.id), waitMs, async () => {
        const s = await mergeJobState(q.afterJob!);
        return s && s.state !== 'pending' ? s : null;
      }, HOST_HEAD_BACKSTOP_MS);
      if (!st) out.jobState = 'pending';
      else {
        out.jobState = st.state;
        // A parked job: vold treats the epoch as not on the head, reports the
        // mount unflushed, and resubmits it (contract section 17).
        if (st.state === 'failed') out.jobError = st.job.error ?? 'merge failed';
        if (st.state === 'failed' && st.job.supersededAt) Object.assign(out, await supersededJobAnswer(st.job, side));
        if (st.state === 'done') {
          const side = await commitById(st.job.sideCommitId);
          const { overwritten, skipped } = splitOverwritten(side?.overwritten);
          out.jobResult = { commitId: st.job.sideCommitId, outcome: 'merged', headCommitId: st.job.resultCommitId, overwritten, skipped,
            overwrittenCount: side?.overwrittenCount ?? 0, durationMs: 0 };
        }
      }
    }
    if (q.settled === '1' || q.settled === 'true') {
      // A drive-mode sync diffs the mount's last commit against head: head
      // has to contain that commit first, or the mount's newest changes read
      // as deleted by head. Wait for the mount's own merges to land.
      // null keeps waiting: waitUntil returns any other value at once, so a
      // bare `false` for "still pending" ended the wait on its first read.
      const settled = await waitUntil(headKey(row.v.id), waitMs, async () => ((await mountMergePending(row.v.id, mountId)) ? null : true), HOST_HEAD_BACKSTOP_MS);
      if (!settled) out.unsettled = true;
    }
    if (row.m.pinnedCommitId) {
      // A pinned mount's "head" is its own commit: a pull (after a resume,
      // say) finds the device already serving it and changes nothing.
      const { pinnedRefFor } = await import('./mounts');
      const pinned = await pinnedRefFor(row.m);
      if (!pinned) return { status: 404, body: { error: 'the pinned commit of this mount is gone', code: 'volume_not_found' } };
      out.head = pinned.ref;
      return ok(out);
    }
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, row.v.id)).limit(1);
    const head = vol?.headCommitId ? await commitById(vol.headCommitId) : null;
    if (!vol || !head) return { status: 404, body: { error: 'volume has no head', code: 'volume_not_found' } };
    let servedSeq = head.seq;
    if (row.m.subPath && q.from && COMMIT_ID_RE.test(q.from) && vol.syncMode === 'drive') {
      // A drive sync of a mount that shows `from` (a host that sends it
      // takes an earlier head's image and a "deriving" answer): never held
      // on the head's derivation (mounts.ts syncSubimage).
      const got = await syncSubimage(vol, head, row.m.subPath, q.from, deadline - Date.now());
      if (!got) {
        out.deriving = true;
        out.headCommitId = head.id;
        return ok(out);
      }
      out.head = got.ref;
      servedSeq = got.seq;
      if (got.behind) {
        out.behind = true;
        out.headCommitId = head.id;
      }
    } else if (row.m.subPath) {
      // A merge-job wait asks for the job's outcome, not the head's files:
      // vold takes a finished job's head commit id from this answer and its
      // image only when one is given (internal/vold/commit.go waitJobs). So
      // answer it now, with no image, instead of holding the caller until the
      // sub_path image is derived. That caller is a mount's last commit, and a
      // restore's reopen of the mount waits behind it (vold quiesce): prod
      // 2026-10-30, Kortix sub_path mounts resumed in 6-70 s while their head
      // derived. Every other read still waits for the derived image.
      const jobFinal = !!q.afterJob && !!out.jobState && out.jobState !== 'pending';
      const jobOutcome = () => {
        out.head = { commitId: head.id, imageSha: '', indexSha: '', sizeBytes: 0, subPath: row.m.subPath };
        return ok(out);
      };
      let derived: Awaited<ReturnType<typeof ensureSubimage>>;
      try {
        derived = await ensureSubimage(vol, head, row.m.subPath, Math.max(1_000, deadline - Date.now()));
      } catch (e) {
        // The same answer when the image CANNOT be derived. Refusing here never
        // tells the host its job landed, so it asks again, for as long as it
        // keeps the job. Prod 2026-11-07: a host had polled one archived box's
        // mount since 2026-11-04 14:33, 0.7 reads a second, each answered 422
        // sub_path_too_large for a folder 0.7 MB over the cap, and each hour
        // one of them started a derivation that was refused the same way. The
        // job had been done for 60 hours.
        if (jobFinal && e instanceof VolConflict) return jobOutcome();
        throw e;
      }
      if (!derived) {
        if (jobFinal) return jobOutcome();
        return { status: 503, body: { error: 'the sub_path image of the head is still being derived', code: 'unavailable', retryable: true, retry_after: 2 } };
      }
      out.head = derived;
    } else {
      out.head = refOf(head);
      if (q.fromLanded === '1' && q.from && COMMIT_ID_RE.test(q.from) && head.seq != null) {
        // A pull whose commit was a noop on base `from`, with this head the
        // same as the one its request carried (host-agent
        // volPullHeadAfterNoop): only a base on this head is behind it. One
        // that is not may hold a save of the mount's that is on no head
        // (its merge given up), and the pull keeps it rather than open a
        // head without it. Asked by pulls only, never by a drive sync.
        out.fromLanded = await commitLandedBy(vol.id, q.from, Number(head.seq));
      }
    }
    // Recorded before the host has it: a drive sync places copies of this
    // head's files, even when it stops part way and mounted_commit_id stays
    // put, so this is how far a removed copy of this mount may reach
    // (commits.ts givenRemovedCopies).
    if (servedSeq != null) {
      await db.update(volumeMounts).set({ syncedHeadSeq: Number(servedSeq) })
        .where(and(eq(volumeMounts.id, mountId), sql`(${volumeMounts.syncedHeadSeq} IS NULL OR ${volumeMounts.syncedHeadSeq} < ${Number(servedSeq)})`));
    }
    return ok(out);
  } catch (e) { return fail(e); }
}

export async function hostReportMount(hostId: string, mountId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = ReportBody.parse(raw);
    // A fenced generation saying what it dropped (vol/fencedDrops.ts): kept
    // for the volume's owner; the row belongs to the generation that took over.
    if (b.code === 'mount_fenced') {
      return (await recordFencedDrop(hostId, mountId, b)) ? ok({}) : deny('this host did not hold that mount generation');
    }
    const found = await reportMount(hostId, mountId, b);
    if (found) return ok({});
    // The host the sandbox left closing the old generation: acknowledged, and
    // not applied, since the row now describes the new host's generation.
    const [m] = await db.select({ volumeId: volumeMounts.volumeId }).from(volumeMounts).where(eq(volumeMounts.id, mountId)).limit(1);
    if (m && b.state !== 'mounted' && (await authority(hostId, m.volumeId, mountId))) return ok({ ignored: true });
    return deny('this host does not own that mount');
  } catch (e) { return fail(e); }
}

type CarriedMountReport = z.infer<typeof ReportBody> & { mountId: string };

/**
 * The mounted reports a boot's completion carries (result.volMounted): a host
 * the enqueue told volReportsInDone sends them there instead of one report
 * round trip each before the completion. Only a done boot that reports its
 * sandbox running carries any; anything malformed is left out.
 */
export function carriedMountReports(op: string | undefined, body: { status: string; result?: unknown; sandboxStateUpdate?: { state: string } | null }): CarriedMountReport[] {
  if (!op || !VOL_CARRY_REPORT_OPS.has(op) || body.status !== 'done' || body.sandboxStateUpdate?.state !== 'running') return [];
  const raw = (body.result as { volMounted?: unknown } | null | undefined)?.volMounted;
  if (!Array.isArray(raw)) return [];
  const out: CarriedMountReport[] = [];
  for (const r of raw.slice(0, 64)) {
    const mountId = (r as { mountId?: unknown } | null)?.mountId;
    if (typeof mountId !== 'string' || !mountId || mountId.length > 64) continue;
    const parsed = ReportBody.safeParse(r);
    if (!parsed.success || parsed.data.state !== 'mounted') continue;
    out.push({ ...parsed.data, mountId });
  }
  return out;
}

/**
 * Applies carried mounted reports as hostReportMount would have, all at once
 * (each touches only its own row), but only to rows still pending: a carried
 * report can arrive late (a completion resent for up to 30 minutes), and a
 * row a stop or a reaper parked since must stay parked. The completion awaits
 * this before it commits the boot's running state.
 */
export async function applyCarriedMountReports(hostId: string, reports: CarriedMountReport[]): Promise<void> {
  await Promise.all(reports.map(async ({ mountId, ...r }) => {
    try {
      await reportMount(hostId, mountId, r, { onlyPending: true });
    } catch (e: any) {
      console.warn(`[vol] carried mounted report of ${mountId} on ${hostId}: ${e?.message ?? e}`);
    }
  }));
}

export async function hostCompleteMerge(hostId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = MergeBody.parse(raw);
    return ok(await withRetry(() => completeMerge(hostId, b), SUBMIT_RETRY));
  } catch (e) { return fail(e); }
}

const ExtendMergeBody = z.object({ seconds: z.number().int().positive().max(MERGE_VISIBILITY_MAX_S) });

/**
 * A running merge that is still making progress asks for `seconds` more from
 * now. Its deadline was a guess from its side commits' size, and a merge onto
 * a large head, or one that compares many files with head, can outrun it while
 * healthy: killed there, it was retried from the start and every new job of
 * the volume began at the same deadline again. The gateway asks only while the
 * merge's reads, writes and applies keep moving, so a stalled one still ends
 * at its deadline (and is retried with more). Never shortens it, and never
 * past MERGE_VISIBILITY_MAX_S from the pick. 409 not_running: the command is no
 * longer this host's running merge (reaped or finished), and the run stops.
 */
export async function hostExtendMerge(hostId: string, commandId: string, raw: unknown): Promise<HostReply> {
  try {
    const b = ExtendMergeBody.parse(raw);
    const rows = await db.execute(sql`
      UPDATE ${hostCommands}
         SET visibility_timeout_s = GREATEST(visibility_timeout_s,
               LEAST(${MERGE_VISIBILITY_MAX_S}::int, CEIL(EXTRACT(EPOCH FROM now() - picked_at))::int + ${b.seconds}::int))
       WHERE id = ${commandId} AND host_id = ${hostId} AND op = 'volume.gateway.merge'
         AND status = 'in_progress' AND picked_at IS NOT NULL
       RETURNING visibility_timeout_s,
         GREATEST(0, FLOOR(EXTRACT(EPOCH FROM picked_at + make_interval(secs => visibility_timeout_s) - now())))::int AS remaining_s`) as unknown as Array<{ visibility_timeout_s: number; remaining_s: number }>;
    const r = rows[0];
    if (!r) return { status: 409, body: { error: `merge command ${commandId} is not running on this host`, code: 'not_running' } };
    console.log(`[vol] merge ${commandId} on ${hostId} extended: deadline ${r.visibility_timeout_s}s after its pick, ${r.remaining_s}s left`);
    return ok({ visibilityTimeoutS: Number(r.visibility_timeout_s), remainingS: Number(r.remaining_s) });
  } catch (e) { return fail(e); }
}

/**
 * The heartbeat's volUnflushed, cleaned for hosts.metadata: at most 256
 * entries of known fields, anything malformed dropped. Unflushed data lives
 * only on that host's disk, so this is what an operator reads before
 * draining or replacing it. `fenced`: the host fenced the mount (its I/O
 * fails, its state lock held for minutes), so its sandbox has a dead disk
 * whatever else the entry says; counted by the vol metrics and alert-cron.
 * `fencedSince`: when this control plane first saw that generation fenced,
 * carried over from `prev` (the host's stored list) while it stays fenced, so
 * a fence that persists is told from one that lifts on its own.
 */
export function volUnflushedList(raw: unknown[], prev?: unknown, now: Date = new Date()): Array<Record<string, unknown>> {
  const since = new Map<string, string>();
  if (Array.isArray(prev)) {
    for (const p of prev) {
      const q = p as Record<string, unknown> | null;
      if (q?.fenced === true && typeof q.fencedSince === 'string' && Number.isFinite(Date.parse(q.fencedSince))) {
        since.set(`${q.mountId}/${q.generation}`, q.fencedSince);
      }
    }
  }
  const out: Array<Record<string, unknown>> = [];
  for (const e of raw) {
    if (out.length >= 256) break;
    if (!e || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    if (typeof r.mountId !== 'string' || r.mountId.length > 64) continue;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    out.push({
      mountId: r.mountId, generation: n(r.generation), sandboxId: typeof r.sandboxId === 'string' ? r.sandboxId.slice(0, 64) : null,
      dirtyBytes: n(r.dirtyBytes), pendingJobs: n(r.pendingJobs), closed: r.closed === true,
      error: typeof r.error === 'string' ? r.error.slice(0, 300) : null,
      ...(r.fenced === true
        ? { fenced: true, fencedSince: since.get(`${r.mountId}/${n(r.generation)}`) ?? now.toISOString() }
        : {}),
    });
  }
  return out;
}

// ── command completion ────────────────────────────────────────────────────

/** Ops that run inside the agent process and cannot outlive it. */
const DIES_WITH_AGENT = ['volume.gateway.merge', 'volume.sync', 'volume.logapply', 'volume.gateway.subimage', 'volume.gateway.convert', 'volume.gateway.redact', 'volume.unmount'];

/**
 * How many times a detach whose agent died under it is sent again. Each one is
 * a whole detach from the top (volCmdUnmount is idempotent: a guest path
 * already unmounted, a disk already removed or a mount the daemon no longer
 * holds all go through), so one is the normal case; the cap only stops a host
 * whose agent dies on every detach from looping. Past it the mount goes back
 * to mounted with the detach's error (gc.ts settleStuckMountCommands), and one
 * that is half done is the reapers' (resendHalfDoneDetaches).
 */
const DETACH_RESUMES_MAX = 3;
/** The host's code for a detach that could not reach its volume daemon and changed nothing (vol_attach.go). */
const DETACH_DAEMON_UNAVAILABLE = 'volume_unavailable';

/**
 * The rows a detach's done completion ends (with the fence that the row still
 * names the detach, on its host): the detach in flight, or a row a stop
 * parked, or a report left unflushed or lost, meanwhile. Never pending or
 * mounted: that is a device a boot opened again, or one a refusal or the
 * stuck-command reaper gave back, and this command did not take it out.
 */
const DETACH_ENDS_FROM: readonly MountState[] = ['unmounting', 'parked', 'unflushed', 'lost'];
/** How long a detach the daemon could not take waits before it is sent again. Overridable for tests only. */
const detachResendDelayMs = () => Number(process.env.PT_DETACH_RESEND_DELAY_MS) || 5_000;
const AGENT_RESTARTED = 'host agent restarted while this was running';

/**
 * A volume command this host still has in_progress that its agent no longer
 * holds (the heartbeat's heldCommands) died with an earlier process. It is
 * failed now rather than at its visibility timeout, and what waits on it goes
 * on at once: a merge's jobs go back to the FIFO and the next batch is sent
 * (an outage, nobody charged), a sync is sent again, a sub_path image is
 * derived again. Requeued only by the minute reaper, a gateway agent killed
 * mid-merge held every commit of the volume, and every sync waiting on one,
 * for up to 90 s (longer when the CP restarted meanwhile: its reaper's first
 * tick is a minute after boot). Fifteen seconds covers a pick the heartbeat
 * has not seen yet.
 */
export async function failVolCommandsOfDeadAgent(hostId: string, held: string[]): Promise<void> {
  // A bare JS array binds as a record, not text[] ("cannot cast type record
  // to text[]"); pass a Postgres array literal.
  const heldLit = `{${held.join(',')}}`;
  let dead: Array<{ id: string; op: string; payload: any }>;
  try {
    dead = await db.execute(sql`
      UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = ${AGENT_RESTARTED}
       WHERE host_id = ${hostId} AND status = 'in_progress' AND picked_at < now() - interval '15 seconds'
         AND op IN (${sql.join(DIES_WITH_AGENT.map((o) => sql`${o}`), sql`, `)})
         AND NOT (id = ANY(${heldLit}::text[]))
      RETURNING id, op, payload
    `) as any[];
  } catch (e: any) {
    console.warn(`[hosts] fail commands of the previous agent on ${hostId}: ${e?.message ?? e}`);
    return;
  }
  await afterVolCommandsDiedWithAgent(hostId, dead);
}

/**
 * What waits on volume commands an earlier agent process held goes on now:
 * a merge's jobs go back to the FIFO and the next batch is sent (an outage,
 * nobody charged), a sync is sent again, a sub_path image is derived again.
 * Shared by the heartbeat's held-command check above and the restarted
 * agent's release-claims (hostCommandReaper.ts releasePreviousAgentClaims),
 * which fails these rows first, before the agent's first poll. Left to the
 * minute merge reaper instead, a merge's jobs stayed running under a failed
 * command and held the volume's FIFO for up to 90 s.
 */
export async function afterVolCommandsDiedWithAgent(hostId: string, dead: Array<{ id: string; op: string; payload: any }>): Promise<void> {
  for (const c of dead) {
    if (!DIES_WITH_AGENT.includes(c.op)) continue;
    const p = (c.payload ?? {}) as any;
    try {
      if (c.op === 'volume.gateway.merge') await onMergeCommandFailed(c.id, AGENT_RESTARTED, { retryable: true, code: 'unavailable' });
      else if (c.op === 'volume.sync' && typeof p.mountId === 'string') await scheduleMountSync(p.mountId);
      else if (c.op === 'volume.gateway.subimage' && typeof p.volumeId === 'string') notifyVol(subimageKey(p.volumeId));
      else if (c.op === 'volume.unmount' && typeof p.mountId === 'string') await resumeDetach(hostId, c.id, p);
    } catch (e: any) {
      console.warn(`[hosts] ${c.op} ${c.id} died with the agent on ${hostId}: ${e?.message ?? e}`);
    }
  }
}

/**
 * A detach the host agent died in the middle of: send it again, to the agent
 * that replaced it, under a new command the mount row names.
 *
 * Rig 2026-11-02 (vvsmall, allen-metal): the agent restarted 2 min into a
 * volume.unmount. The restarted agent gave the claim back failed, the mount
 * stayed 'unmounting' until settleStuckMountCommands put it back to mounted
 * with "the detach did not finish; detach again", and every attach of the same
 * volume at the same path answered 503 "could not be attached; retry" until
 * someone detached it by hand. The vold daemon had reopened the mount, so the
 * device was still in the guest: the only thing missing was the detach.
 *
 * Only while the row still waits on THAT command, on the host it ran on, and
 * its sandbox still runs there: a stop or delete ends its mounts itself, and a
 * newer detach or a late report owns the row. One that is half done goes on
 * whatever became of its sandbox, and whatever the host has reported of the
 * mount since, but that it is gone (volumeMountState.ts).
 */
async function resumeDetach(hostId: string, deadCmdId: string, p: Record<string, unknown>): Promise<void> {
  const mountId = p.mountId as string, half = p.unmounted === true;
  const resumes = Number(p.detachResumes ?? 0);
  if (!Number.isFinite(resumes) || resumes >= DETACH_RESUMES_MAX) {
    console.warn(`[vol] detach of ${mountId} did not finish on ${hostId} ${resumes} time(s); left to the reapers`);
    return;
  }
  const sent = await db.transaction(async (tx: any) => {
    const [m] = await tx.select({ sandboxId: volumeMounts.sandboxId }).from(volumeMounts).where(and(
      eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt), inArray(volumeMounts.state, half ? ['unmounting', 'unflushed', 'lost'] : ['unmounting']),
      or(ne(volumeMounts.state, 'lost'), eq(volumeMounts.error, HOST_LOST_ERROR)),
      eq(volumeMounts.commandId, deadCmdId), eq(volumeMounts.hostId, hostId))).limit(1).for('update');
    if (!m) return null;
    const [sbx] = half ? [m] : await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
      eq(sandboxes.id, m.sandboxId), eq(sandboxes.hostId, hostId), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt))).limit(1);
    if (!sbx) return null;
    const id = await enqueueHostCommand({ hostId, sandboxId: m.sandboxId, op: 'volume.unmount',
      payload: { ...p, detachResumes: resumes + 1 } } as any, tx);
    // One that is half done keeps the time since when (health.ts says how long).
    await tx.update(volumeMounts).set({ commandId: id, ...(half ? { state: 'unmounting', error: DETACH_HALF_DONE } : { updatedAt: new Date() }) })
      .where(eq(volumeMounts.id, mountId));
    return id;
  });
  if (!sent) return;
  wakeHost(hostId);
  notifyVol(mountKey(mountId));
  console.warn(`[vol] detach of ${mountId} did not finish on ${hostId} (${deadCmdId}); sent again as ${sent}`);
}

/**
 * Detaches that are half done (volumeMountState.ts) past their quick resends:
 * one more each, two minutes after the last ended, or an hour after it once
 * the mount has waited for an hour (each one is a row that is kept for a week;
 * a stop and the loss of the host count anew). Also for one whose host was
 * lost and is back, and for a done one: this control plane ended before it
 * took the mount off, and its host finds nothing to do. Run by the reapers
 * every minute, and at once for a sandbox that has stopped or was deleted: its
 * VM was all that the detach waited for.
 */
export async function resendHalfDoneDetaches(sandboxId?: string): Promise<void> {
  const rows = await db.execute(sql`
    SELECT c.id, c.host_id, c.payload FROM volume_mounts m JOIN host_commands c ON c.id = m.command_id JOIN hosts h ON h.id = m.host_id
     WHERE m.unmounted_at IS NULL AND ${halfDetached()} AND h.state NOT IN ('lost', 'gone') AND c.status IN ('done', 'failed')
       AND ${sandboxId ? sql`m.sandbox_id = ${sandboxId}` : sql`COALESCE(c.finished_at, c.created_at)
           < now() - CASE WHEN m.updated_at > now() - interval '1 hour' THEN interval '2 minutes' ELSE interval '1 hour' END`}
  `) as any[];
  for (const c of rows) {
    await resumeDetach(c.host_id, c.id, { ...c.payload, unmounted: true, detachResumes: DETACH_RESUMES_MAX - 1 })
      .catch((e: any) => console.warn(`[vol] resend of detach ${c.id}: ${e?.message ?? e}`));
  }
}

type Cmd ={ id: string; op: string; hostId: string; sandboxId: string | null; payload: unknown };

/**
 * A hot attach the host finished after the mount stopped being wanted: a
 * detach ended the row (its host found nothing to unmount while the attach
 * was still opening), or it is ending on a detach the host already ran. The
 * disk is in the guest all the same, so it comes out again, its writes
 * discarded when the row already ended (the detach answered that nothing was
 * mounted). A host that holds nothing of it answers the unmount at once.
 */
async function unmountUnwantedAttach(cmd: Cmd, mountId: string): Promise<void> {
  const [m] = await unwantedAttachRead(db, mountId);
  await unmountIfUnwanted(cmd, mountId, m);
}

/** What unmountUnwantedAttach decides on: the mount, its sandbox and the command its row names. */
function unwantedAttachRead(h: Pick<typeof db, 'select'>, mountId: string) {
  return h.select({ state: volumeMounts.state, endedAt: volumeMounts.unmountedAt, hostId: volumeMounts.hostId, sandboxId: volumeMounts.sandboxId, commandId: volumeMounts.commandId,
    detach: hostCommands.status, detachPayload: hostCommands.payload, sbxState: sandboxes.state, sbxHost: sandboxes.hostId })
    .from(volumeMounts).leftJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId)).leftJoin(hostCommands, eq(hostCommands.id, volumeMounts.commandId))
    .where(eq(volumeMounts.id, mountId)).limit(1);
}

async function unmountIfUnwanted(cmd: Cmd, mountId: string, m: Awaited<ReturnType<typeof unwantedAttachRead>>[number] | undefined): Promise<void> {
  if (!m || !m.sandboxId || m.sandboxId !== cmd.sandboxId || m.sbxState !== 'running' || m.sbxHost !== cmd.hostId) return;
  const ended = !!m.endedAt;
  if (!ended && !(m.state === 'unmounting' && m.detach === 'done')) return;
  const commit = ended ? false : (m.detachPayload as any)?.commit !== false;
  const id = await enqueueHostCommand({ hostId: cmd.hostId, sandboxId: m.sandboxId, op: 'volume.unmount', payload: { sandboxId: m.sandboxId, mountId, commit } } as any);
  // The row names this unmount now: its completion is the one that ends it
  // (a done completion ends only a row that names its command).
  if (!ended && typeof id === 'string') await guardedMountUpdate(db, mountId, ['unmounting'], { commandId: id, updatedAt: new Date() }, { commandId: m.commandId });
  wakeHost(cmd.hostId);
  console.warn(`[vol] mount ${mountId} attached on host ${cmd.hostId} after it was ${ended ? 'detached' : 'being detached'}; unmounting it`);
}

type Completion = { status: 'done' | 'failed'; result?: any; errorMessage?: string };

/**
 * A done volume.mount's completion is its mount's mounted report: the host
 * no longer sends one first (a round trip on every attach). It applies what
 * that report applied, to the generation this command opened, and only while
 * the row still waits for it (an older host's report already moved it).
 * `finalized`, when given, is the condition that this completion's own
 * finalize wrote the command row (mountLandedStatements).
 */
function mountedByCompletion(h: Pick<typeof db, 'update'>, cmd: Cmd, body: Completion, finalized: SQL | null) {
  const p = (cmd.payload ?? {}) as any;
  const r = (body.result ?? {}) as any;
  const gen = Number(r.generation ?? p.mount?.generation ?? 0);
  const commitId = r.mountedCommitId ?? p.mount?.commit?.commitId;
  return h.update(volumeMounts).set({
    state: 'mounted', deviceId: r.deviceId ?? null, serial: r.serial ?? null, dirtyBytes: 0,
    ...(gen ? { generation: gen } : {}),
    ...(commitId ? { mountedCommitId: commitId, subCurrentCommitId: clearSubCurrent(commitId) } : {}),
    ...(p.mount?.baseCommitId ? { baseCommitId: p.mount.baseCommitId } : {}), error: null, errorCode: null, updatedAt: new Date(),
  }).where(and(eq(volumeMounts.id, p.mount?.mountId), eq(volumeMounts.state, 'pending'), isNull(volumeMounts.unmountedAt),
    ...(gen ? [eq(volumeMounts.generation, gen)] : []), ...(finalized ? [finalized] : []))).returning();
}

async function afterMountedByCompletion(mountId: string, got: typeof volumeMounts.$inferSelect | undefined): Promise<void> {
  if (!got) return;
  notifyVol(appliedKey(got.volumeId));
  // As the report did: a temporary volume stays alive, and a drive
  // mount that opened behind a head that moved meanwhile catches up.
  void db.update(volumes).set({ tempHeartbeatAt: new Date() }).where(and(eq(volumes.id, got.volumeId), eq(volumes.temporary, true)))
    .catch((e: any) => console.warn(`[vol] heartbeat of ${got.volumeId} on mount ${mountId}: ${e?.message ?? e}`));
  void scheduleMountSync(mountId).catch((e: any) => console.warn(`[vol] sync of mount ${mountId}: ${e?.message ?? e}`));
  // A mount the retry loop attached is announced (optionalMounts.ts
  // retryHeld): every optional one, and a required one that waited.
  if (got.required === false || got.attempts) {
    const { emitMountState } = await import('./optionalMounts');
    emitMountState(got.orgId, got.sandboxId, got.id);
  }
}

/**
 * The mount writes a done attach's completion makes, for the completion to
 * send in the same batch as its finalize (api/hosts.ts commands/complete)
 * instead of one round trip each after it: a volume.mount's mounted report
 * and the read of whether a detach got there first (unmountUnwantedAttach),
 * a share attach's mounted state (onShareCommandComplete). Each write runs
 * only if `finalized` holds, the condition that this completion's finalize
 * wrote the command row: a completion that lost to another (a duplicate, a
 * reaper) writes nothing, as before. `after` gets the statements' answers,
 * in order, once the batch committed, and does the rest of what
 * onVolCommandComplete does for that completion; onVolCommandComplete is not
 * called for it. Null for every other completion.
 */
export function mountLandedStatements(h: Pick<typeof db, 'update' | 'select'>, cmd: Cmd | undefined, body: Completion, finalized: SQL):
  { queries: PromiseLike<unknown>[]; after(answers: any[]): Promise<void>; mount(answers: any[]): NamedMountRow | undefined } | null {
  const writes = mountLandedWrites(h, cmd, body, finalized);
  if (!writes) return null;
  // The mount's response row, read behind the writes in the same batch (it
  // sees them): the completion hands it to the attach waiting on this command
  // (handLandedMount), which then answers without reading it back. Only a
  // row left mounted is handed over: one a detach got to first is changed
  // again by `after` (unmountIfUnwanted), and the attach reads that as before.
  const n = writes.queries.length;
  return {
    queries: [...writes.queries, namedMountQuery(h as any, writes.mountId)],
    after: (answers) => writes.after(answers.slice(0, n)),
    mount(answers) {
      const row = (answers[n] as NamedMountRow[] | undefined)?.[0];
      return row && row.m.id === writes.mountId && row.m.state === 'mounted' && !row.m.unmountedAt ? row : undefined;
    },
  };
}

function mountLandedWrites(h: Pick<typeof db, 'update' | 'select'>, cmd: Cmd | undefined, body: Completion, finalized: SQL):
  { mountId: string; queries: PromiseLike<unknown>[]; after(answers: any[]): Promise<void> } | null {
  if (!cmd || body.status !== 'done') return null;
  if (cmd.op === 'volume.mount') {
    const mountId = (cmd.payload as any)?.mount?.mountId;
    if (typeof mountId !== 'string' || !mountId) return null;
    return {
      mountId,
      queries: [mountedByCompletion(h, cmd, body, finalized), unwantedAttachRead(h, mountId)],
      async after([mounted, unwanted]) {
        try {
          await afterMountedByCompletion(mountId, mounted?.[0]);
          await unmountIfUnwanted(cmd, mountId, unwanted?.[0]);
        } catch (e: any) {
          console.warn(`[vol] completion of ${cmd.op} ${cmd.id}: ${e?.message ?? e}`);
        }
        notifyVol(mountKey(mountId));
      },
    };
  }
  if (cmd.op === SHARE_ATTACH_OP) return shareAttachLandedStatements(h, cmd, finalized);
  return null;
}

/**
 * A done volume.sync's report: the head the mount shows now. The completion
 * records it before it finalizes the command (api/hosts.ts), so no reader
 * sees the sync done while the mount still shows the head it synced from.
 * enqueueStale holds a mount back only while its sync is pending or running:
 * a fan-out that read the rows in that gap sent a mount that was current a
 * second sync, which committed, merged and synced it again. Other ops and
 * failed syncs are left to onVolCommandComplete. Never throws.
 */
export async function recordSyncedHead(cmd: Pick<Cmd, 'op' | 'payload'> | undefined, body: Completion): Promise<void> {
  const mountId = (cmd?.payload as { mountId?: unknown } | null)?.mountId;
  const head = body.result?.mountedCommitId;
  if (cmd?.op !== 'volume.sync' || body.status !== 'done' || typeof mountId !== 'string' || typeof head !== 'string' || !head) return;
  try {
    const got = await db.update(volumeMounts).set({ mountedCommitId: head, subCurrentCommitId: clearSubCurrent(head), error: null, updatedAt: new Date() })
      .where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt))).returning({ v: volumeMounts.volumeId });
    if (got[0]) notifyVol(appliedKey(got[0].v));
  } catch (e: any) {
    console.warn(`[vol] synced head ${head} of mount ${mountId}: ${e?.message ?? e}`);
  }
}

/**
 * Everything the CP does when a volume.* command finishes, and the mount
 * transitions a sandbox state change implies. Called after the completion is
 * committed; failures are logged, never surfaced to the host.
 */
export async function onVolCommandComplete(cmd: Cmd | undefined, body: Completion, appliedSandboxState: { sandboxId: string; state: string } | null): Promise<void> {
  try {
    const r = (body.result ?? {}) as any;
    if (cmd?.op === 'sandbox.delete' && cmd.sandboxId && r.volUnflushed) await markUnflushedOnDelete(cmd.hostId, cmd.sandboxId, r.volUnflushed);
    if (appliedSandboxState) await onSandboxState(appliedSandboxState.sandboxId, appliedSandboxState.state);
    // Boot ops report the caps of the guest they booted: that is how the CP
    // learns which templates can mount volumes at all. A refusal for lack of
    // support is itself the observation (no vol1). Only a boot of the
    // template's own bytes counts (capsEvidenceTemplate).
    const caps = Array.isArray(r.guestCaps) ? r.guestCaps : r.code === TEMPLATE_LACKS_VOL ? [] : null;
    const evidence = cmd && caps ? capsEvidenceTemplate(cmd) : null;
    if (evidence && 'sandboxId' in evidence) await recordSandboxGuestCaps(evidence.sandboxId, caps);
    else if (evidence) await recordGuestCaps(evidence.templateId, caps);
    // A create the host refused because its guest cannot mount volumes, or
    // could not mount one of them: the sandbox never runs, so its mounts end
    // here instead of parking and pinning the volumes against delete.
    if (cmd?.op === 'sandbox.create' && cmd.sandboxId && body.status === 'failed' && (r.code === TEMPLATE_LACKS_VOL || r.volumeMountFailed === true)) {
      const ended = await db.update(volumeMounts).set({ state: 'failed', error: r.code === TEMPLATE_LACKS_VOL ? TEMPLATE_LACKS_VOL : String(r.code ?? 'volume_mount_failed'), unmountedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(volumeMounts.sandboxId, cmd.sandboxId), isNull(volumeMounts.unmountedAt), sql`NOT ${halfDetached('volume_mounts')}`)).returning({ id: volumeMounts.id });
      for (const m of ended) notifyVol(mountKey(m.id));
    }
    if (!cmd || !cmd.op.startsWith('volume.')) return;
    if (SHARE_OPS.has(cmd.op)) return await onShareCommandComplete(cmd, body);
    const p = (cmd.payload ?? {}) as any;
    const now = new Date();
    switch (cmd.op) {
      case 'volume.mount': {
        const mountId = p.mount?.mountId;
        if (!mountId) return;
        if (body.status === 'done') {
          const [got] = await mountedByCompletion(db, cmd, body, null);
          await afterMountedByCompletion(mountId, got);
        } else if (!(await (await import('./optionalMounts')).holdAfterHostFailure(mountId, { code: r.code, error: body.errorMessage }))) {
          // A detach in flight owns the row: its own completion ends it.
          await db.update(volumeMounts).set({ state: 'failed', error: body.errorMessage ?? r.code ?? 'mount failed', unmountedAt: now, updatedAt: now })
            .where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt), ne(volumeMounts.state, 'unmounting')));
        }
        if (body.status === 'done') await unmountUnwantedAttach(cmd, mountId);
        notifyVol(mountKey(mountId));
        return;
      }
      case 'volume.unmount': {
        const mountId = p.mountId;
        if (!mountId) return;
        // A save that failed is its host's last word: the host goes on with that by itself.
        const half = r.code !== 'commit_failed' && detachHalfDone({ op: cmd.op, payload: p, result: r });
        if (body.status === 'done') {
          // Only a row this detach still owns (it names the command, on this
          // host) and that no start re-pointed since: a stop may have parked
          // it, or a report left it unflushed or lost, and the device is gone
          // all the same. A row a boot made pending again, or one a busy
          // refusal or the stuck-command reaper gave back to mounted, is a
          // device this command did not take out.
          await guardedMountUpdate(db, mountId, DETACH_ENDS_FROM, { state: 'unmounted', unmountedAt: now, updatedAt: now, dirtyBytes: 0 },
            { hostId: cmd.hostId, commandId: cmd.id });
        } else if (r.code === DETACH_DAEMON_UNAVAILABLE || half) {
          // The host could not reach its volume daemon before it touched the
          // guest or the device (one still coming back after a restart): the
          // mount is attached and unchanged, not unflushed. It stays
          // 'unmounting' on this command and the detach is sent again once the
          // daemon has had a moment, under the same cap as a resend after an
          // agent restart. So does one that is half done, whatever the host
          // says to this try.
          const deadId = cmd.id, payload = { ...p };
          if (half) {
            payload.unmounted = true;
            // Not a lost one: where its host has said so itself it stays lost,
            // and where the host was lost with it, it is sent again as it is.
            await guardedMountUpdate(db, mountId, ['unmounting', 'parked', 'unflushed'], { state: 'unmounting', error: DETACH_HALF_DONE }, { hostId: cmd.hostId, commandId: cmd.id });
          }
          setTimeout(() => {
            resumeDetach(cmd.hostId, deadId, payload).catch((e: any) =>
              console.warn(`[vol] resend of detach ${deadId}: ${e?.message ?? e}`));
          }, detachResendDelayMs()).unref?.();
        } else if (r.code === 'commit_failed') {
          // commandId remembers that a DETACH left it unflushed: once it drains,
          // the mount ends instead of parking (mounts.ts detachRequested).
          await guardedMountUpdate(db, mountId, ['unmounting', 'parked'], { state: 'unflushed', commandId: cmd.id, error: body.errorMessage ?? 'final commit failed', updatedAt: now },
            { hostId: cmd.hostId, commandId: cmd.id });
        } else {
          // Busy or refused: the device is still attached and serving, and
          // the detach is over (commandId no longer names it). Not one sent
          // after it, which the row names by now.
          await guardedMountUpdate(db, mountId, ['unmounting'], { state: 'mounted', commandId: null, error: body.errorMessage ?? r.code ?? null, updatedAt: now },
            { hostId: cmd.hostId, commandId: cmd.id });
        }
        notifyVol(mountKey(mountId));
        return;
      }
      case 'volume.pull': {
        const mountId = p.mountId;
        if (!mountId) return;
        if (body.status === 'done') {
          // Only a pull still in charge ends as mounted: a detach that came in
          // meanwhile (the host runs it next) keeps unmounting, or its refusal
          // finds nothing to settle and a later stop ends the mount instead of
          // parking it. Any other row (a stop parked it, its host was lost, a
          // start re-pointed it) is not this pull's any more: taken to mounted
          // here, a pull answered after a stop revived a parked mount. Only on
          // the host that ran it, and never back to an older generation (it
          // answers the generation it swapped to, or the one it kept).
          const gen = Number(r.generation) || null;
          const device = {
            mountedCommitId: r.mountedCommitId ?? undefined,
            ...(r.mountedCommitId ? { subCurrentCommitId: clearSubCurrent(r.mountedCommitId) } : {}),
            ...(gen ? { generation: gen } : {}),
            deviceId: r.deviceId ?? undefined, serial: r.serial ?? undefined,
            // What the device now serves: the head as of the request, or the
            // mount's own commit when the pull committed and landed fast.
            baseCommitId: r.mountedCommitId ?? p.head?.commitId ?? undefined, error: null, updatedAt: now,
          };
          const replaced = gen ? { generationAtMost: gen } : {};
          const got = [
            ...await guardedMountUpdate(db, mountId, ['pulling'], { ...device, state: 'mounted' }, { hostId: cmd.hostId, ...replaced }),
            ...await guardedMountUpdate(db, mountId, ['unmounting'], device, { hostId: cmd.hostId, ...replaced }),
          ] as Array<{ volumeId: string }>;
          if (got[0]) notifyVol(appliedKey(got[0].volumeId));
        } else {
          await db.update(volumeMounts).set({ state: 'mounted', error: body.errorMessage ?? r.code ?? null, updatedAt: now })
            .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.state, 'pulling')));
        }
        notifyVol(mountKey(mountId));
        return;
      }
      case 'volume.sync': {
        // A drive-mode catch-up. The mount keeps its device and generation;
        // what it now shows is the head it synced to.
        const mountId = p.mountId;
        if (!mountId) return;
        if (body.status === 'done' && r.mountedCommitId) {
          // The head it applied is on the row already (recordSyncedHead). A
          // head that moved after the sync read it was not sent a sync of
          // its own while this one ran (driveSync.ts enqueueStale): one goes
          // now, if the mount is still behind.
          void scheduleMountSync(mountId);
        } else if (body.status === 'done' && r.partial) {
          // Out of budget part way (a big tree): the next one goes on now.
          void scheduleMountSync(mountId);
        } else if (body.status !== 'done') {
          await db.update(volumeMounts).set({ error: body.errorMessage ?? r.code ?? 'sync failed', updatedAt: now })
            .where(and(eq(volumeMounts.id, mountId), isNull(volumeMounts.unmountedAt)));
        }
        notifyVol(mountKey(mountId));
        return;
      }
      case 'volume.logapply':
        // Advisory: the host keeps its own cursor (durable from
        // VOL_V_REPLICA_SYNC on), and volume.sync still catches the mount up
        // with head.
        return;
      case 'volume.gateway.merge':
        // A done merge already handed off through /vol/merges/complete; only
        // the jobs of a failed (or hand-off-less) command need requeueing.
        await onMergeCommandFailed(cmd.id, body.status === 'failed' ? (body.errorMessage ?? 'merge failed') : 'merge finished without a hand-off', body.result);
        return;
      case 'volume.gateway.convert': {
        // The format flip rests on the host's verified result (vol/convert.ts).
        const { onConvertCommandComplete } = await import('./convert');
        await onConvertCommandComplete(cmd, body.status, r, body.errorMessage ?? null);
        return;
      }
      case 'volume.gateway.redact': {
        // A redaction applies the host's answer, or records why it failed (vol/redact.ts).
        const { onRedactCommandComplete } = await import('./redact');
        await onRedactCommandComplete(cmd);
        return;
      }
      case 'volume.gateway.subimage':
        if (body.status === 'done' && r.imageSha && r.indexSha && p.volumeId && p.commit?.commitId) {
          await recordSubimage(p.volumeId, p.commit.commitId, p.subPath ?? '', r);
          // A drive mount of the folder that synced to an earlier image, or
          // was told its head is still being derived, catches up now.
          if (p.subPath) {
            await scheduleFolderSync(p.volumeId, p.subPath);
            // A mount held for this folder's image need not wait out its backoff.
            await db.update(volumeMounts).set({ retryAt: new Date() })
              .where(and(eq(volumeMounts.volumeId, p.volumeId), eq(volumeMounts.subPath, p.subPath), eq(volumeMounts.state, 'pending'), isNotNull(volumeMounts.retryAt), isNull(volumeMounts.unmountedAt)));
          }
        } else if (p.volumeId) {
          notifyVol(`vol-sub:${p.volumeId}`);
          // Failed: asked for again once, so a mount told it was being
          // derived is not left to the minute reconcile.
          if (body.status === 'failed' && p.subPath) {
            await retryFolderDerivation(p.volumeId, p.subPath);
          }
        }
        return;
      case 'volume.flush_l2':
        await onFlushL2Complete(cmd, body.status, r);
        return;
      case 'volume.prewarm':
        // Advisory (vol/prewarm.ts): the result stays on the command row.
        return;
      case 'volume.discard': {
        const { onDiscardComplete } = await import('./discardMount');
        await onDiscardComplete(cmd, body.status, p, r);
        return;
      }
      case 'volume.index':
        // The index lands through POST vol/commits/:id/index; a failure is
        // retried by the reconciler (vol/lateIndex.ts).
        return;
      case 'volume.gateway.mkempty':
        if (body.status === 'done' && r.imageSha && r.indexSha && Number(p.sizeGiB) > 0) {
          const [h] = await db.select({ fp: hosts.volConfigFingerprint }).from(hosts).where(eq(hosts.id, cmd.hostId)).limit(1);
          if (h?.fp) await recordEmptyImage(h.fp, Number(p.sizeGiB), r.imageSha, r.indexSha, cmd.hostId);
        }
        return;
      case 'volume.gateway.mkrootfs':
        if (body.status === 'done' && r.imageSha && r.indexSha && p.key) {
          const [h] = await db.select({ fp: hosts.volConfigFingerprint }).from(hosts).where(eq(hosts.id, cmd.hostId)).limit(1);
          const { recordRootSeed } = await import('./rootVolume');
          if (h?.fp) await recordRootSeed(h.fp, String(p.key), r, cmd.hostId, typeof p.templateId === 'string' ? p.templateId : null);
        }
        return;
      default:
        if (p.volumeId) notifyVol(headKey(p.volumeId));
    }
  } catch (e: any) {
    console.warn(`[vol] completion of ${cmd?.op ?? 'sandbox state'} ${cmd?.id ?? ''}: ${e?.message ?? e}`);
  }
}
