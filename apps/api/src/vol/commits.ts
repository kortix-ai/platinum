// The commit chain: intents, the head compare-and-set, the merge actor's
// dispatch and hand-off, and the commit.json mirror in S3 (contract sections 6
// and 8.3).
//
// The head only ever moves inside a transaction that holds the volume row lock,
// so every writer — a mount commit from vold, a gateway mutation, a merge, a
// restore — is serialized per volume by Postgres and nothing else.

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes, volumeCommits, volumeCommitIntents, volumeMergeJobs, volumeMounts } from '../db/schema';
import { cfgNumber, K } from '../config';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { newCommitId, newIntentId, newMergeJobId } from './paths';
import { commitJson, type CommitRef, type CommitRow } from './format';
import { volS3, commitDir, putObject } from './s3';
import { headKey, notifyVol, mountKey } from './events';
import { ensureGateway, GatewayError } from './gateway';

export const MERGE_BATCH_MAX = 64;
export const OVERWRITTEN_CAP = 1000;
/** A job whose merge command failed this many times is parked as failed. */
export const MERGE_MAX_ATTEMPTS = 5;

type Tx = any;
export type CommitRecord = typeof volumeCommits.$inferSelect;
export type VolumeRecord = typeof volumes.$inferSelect;

export class VolConflict extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'VolConflict';
  }
}

export const refOf = (c: Pick<CommitRecord, 'id' | 'imageSha' | 'indexSha' | 'sizeBytes'>): CommitRef =>
  ({ commitId: c.id, imageSha: c.imageSha, indexSha: c.indexSha, sizeBytes: Number(c.sizeBytes) });

export async function commitById(id: string, ex: Tx = db): Promise<CommitRecord | null> {
  const [row] = await ex.select().from(volumeCommits).where(eq(volumeCommits.id, id)).limit(1);
  return row ?? null;
}

// ── intents ───────────────────────────────────────────────────────────────

export function intentLeaseMs(): number {
  return Math.max(300, cfgNumber(K.VOL_INTENT_LEASE_S) || 7200) * 1000;
}

/**
 * Open (or renew) the intent for `commitId`. Idempotent on the commit id: a
 * host re-POSTing the same commit renews the lease instead of opening a second
 * intent, which is also how a long upload keeps its lease alive.
 */
export async function beginIntent(args: {
  volumeId: string; orgId: string; hostId: string; mountId?: string | null; commitId: string; baseCommitId?: string | null;
}, ex: Tx = db): Promise<{ intentId: string; leaseExpiresAt: Date }> {
  const leaseExpiresAt = new Date(Date.now() + intentLeaseMs());
  const [existing] = await ex.select().from(volumeCommitIntents)
    .where(and(eq(volumeCommitIntents.commitId, args.commitId), eq(volumeCommitIntents.volumeId, args.volumeId))).limit(1);
  if (existing) {
    if (existing.state === 'active') {
      await ex.update(volumeCommitIntents).set({ leaseExpiresAt }).where(eq(volumeCommitIntents.id, existing.id));
      return { intentId: existing.id, leaseExpiresAt };
    }
    return { intentId: existing.id, leaseExpiresAt: existing.leaseExpiresAt };
  }
  const id = newIntentId();
  await ex.insert(volumeCommitIntents).values({
    id, volumeId: args.volumeId, orgId: args.orgId, hostId: args.hostId, mountId: args.mountId ?? null,
    commitId: args.commitId, baseCommitId: args.baseCommitId ?? null, leaseExpiresAt,
  });
  return { intentId: id, leaseExpiresAt };
}

export async function finishIntent(intentId: string, state: 'done' | 'released', ex: Tx = db): Promise<void> {
  await ex.update(volumeCommitIntents).set({ state, finishedAt: new Date() })
    .where(and(eq(volumeCommitIntents.id, intentId), eq(volumeCommitIntents.state, 'active')));
}

// ── the head compare-and-set ──────────────────────────────────────────────

export type SubmitArgs = {
  volumeId: string;
  commitId: string;
  baseCommitId: string | null;
  intentId?: string | null;
  mountId?: string | null;
  sandboxId?: string | null;
  subPath?: string;
  imageSha: string; indexSha: string; sizeBytes: number;
  logicalBytes: number; fileCount: number;
  stats?: Record<string, unknown>;
  authorKind: 'sandbox' | 'api_key' | 'user' | 'system';
  authorId?: string | null;
  /** Kind recorded when the commit lands on the head directly. */
  headKind?: 'fast' | 'api' | 'import';
  /** Kind recorded when it has to be merged. */
  sideKind?: 'side' | 'orphan';
};

export type SubmitResult = { outcome: 'fast' | 'queued' | 'noop'; headCommitId: string; seq?: number; mergeJobId?: string; commitId: string };

/**
 * Contract section 6, in one transaction:
 *   1. lock the volume;
 *   2. a commit id already recorded returns its stored disposition (idempotent);
 *   3. an image identical to the base's is a noop;
 *   4. base == head, no merge queued, whole-volume mount: append to the head;
 *   5. otherwise record a side commit and queue a merge job.
 * Then the intent is marked done and the mount's base advances. commit.json is
 * written after the transaction and the merge actor is dispatched on `queued`.
 */
export async function submitCommit(args: SubmitArgs): Promise<SubmitResult> {
  const subPath = args.subPath ?? '';
  let written: CommitRecord | null = null;
  const result: SubmitResult = await db.transaction(async (tx: Tx) => {
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, args.volumeId)).limit(1).for('update');
    if (!vol || vol.driver !== 'vold') throw new VolConflict(404, 'volume_not_found', 'volume not found');

    const prior = await commitById(args.commitId, tx);
    if (prior) {
      if (prior.volumeId !== vol.id) throw new VolConflict(409, 'conflict', 'commit id belongs to another volume');
      if (prior.onHead) return { outcome: 'fast', headCommitId: vol.headCommitId!, seq: Number(prior.seq), commitId: prior.id };
      const [job] = await tx.select().from(volumeMergeJobs).where(eq(volumeMergeJobs.sideCommitId, prior.id)).limit(1);
      return { outcome: 'queued', headCommitId: vol.headCommitId!, mergeJobId: job?.id, commitId: prior.id };
    }
    if (vol.deletedAt) throw new VolConflict(404, 'volume_not_found', 'volume was deleted');

    const base = args.baseCommitId ? await commitById(args.baseCommitId, tx) : null;
    if (args.baseCommitId && (!base || base.volumeId !== vol.id)) {
      throw new VolConflict(409, 'conflict', `base commit ${args.baseCommitId} is not a commit of this volume`);
    }
    // A sub_path writer's image is the derived image, never equal to the full
    // base image; the gateway reports "nothing changed" by returning the base.
    if (base && args.imageSha === base.imageSha && args.indexSha === base.indexSha && subPath === '') {
      if (args.intentId) await finishIntent(args.intentId, 'done', tx);
      return { outcome: 'noop', headCommitId: vol.headCommitId!, commitId: base.id };
    }

    const [busy] = await tx.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, vol.id), inArray(volumeMergeJobs.state, ['pending', 'running']))).limit(1);
    const now = new Date();
    const common = {
      id: args.commitId, volumeId: vol.id, orgId: vol.orgId, baseId: args.baseCommitId,
      authorKind: args.authorKind, authorId: args.authorId ?? null, sandboxId: args.sandboxId ?? null, mountId: args.mountId ?? null,
      imageSha: args.imageSha, indexSha: args.indexSha, sizeBytes: args.sizeBytes,
      logicalBytes: args.logicalBytes, fileCount: args.fileCount, stats: args.stats ?? {}, createdAt: now,
    };
    let out: SubmitResult;
    if (vol.headCommitId === args.baseCommitId && !busy && subPath === '') {
      const seq = Number(vol.commitSeq) + 1;
      [written] = await tx.insert(volumeCommits).values({
        ...common, seq, onHead: true, kind: args.headKind ?? 'fast', parentId: vol.headCommitId,
      }).returning();
      await tx.update(volumes).set({
        headCommitId: args.commitId, commitSeq: seq, logicalBytes: args.logicalBytes, fileCount: args.fileCount,
        lastCommitAt: now, updatedAt: now,
      }).where(eq(volumes.id, vol.id));
      out = { outcome: 'fast', headCommitId: args.commitId, seq, commitId: args.commitId };
    } else {
      [written] = await tx.insert(volumeCommits).values({
        ...common, seq: null, onHead: false, kind: args.sideKind ?? 'side', parentId: null,
      }).returning();
      const jobId = newMergeJobId();
      await tx.insert(volumeMergeJobs).values({ id: jobId, volumeId: vol.id, sideCommitId: args.commitId, subPath });
      out = { outcome: 'queued', headCommitId: vol.headCommitId!, mergeJobId: jobId, commitId: args.commitId };
    }
    if (args.intentId) await finishIntent(args.intentId, 'done', tx);
    if (args.mountId) {
      await tx.update(volumeMounts).set({ baseCommitId: args.commitId, lastCommitId: args.commitId, lastCommitAt: now, updatedAt: now })
        .where(and(eq(volumeMounts.id, args.mountId), eq(volumeMounts.volumeId, vol.id)));
    }
    return out;
  });
  if (written) void writeCommitJson(written);
  notifyVol(headKey(args.volumeId));
  if (args.mountId) notifyVol(mountKey(args.mountId));
  if (result.outcome === 'queued') void dispatchMerge(args.volumeId).catch((e) => console.warn(`[vol] merge dispatch ${args.volumeId}: ${e?.message ?? e}`));
  return result;
}

/**
 * Put a new commit on the head directly: init, restore and fork commits, which
 * are byte copies of an existing image and never need a merge. The caller holds
 * the volume row lock in `tx`.
 */
export async function appendHead(tx: Tx, vol: VolumeRecord, c: {
  id: string; kind: 'init' | 'restore' | 'fork'; ref: CommitRef; logicalBytes: number; fileCount: number;
  authorKind: SubmitArgs['authorKind']; authorId: string | null; baseId?: string | null; stats?: Record<string, unknown>;
}): Promise<CommitRecord> {
  const now = new Date();
  const seq = Number(vol.commitSeq) + 1;
  const [row] = await tx.insert(volumeCommits).values({
    id: c.id, volumeId: vol.id, orgId: vol.orgId, seq, onHead: true, kind: c.kind, parentId: vol.headCommitId,
    baseId: c.baseId ?? vol.headCommitId, authorKind: c.authorKind, authorId: c.authorId,
    imageSha: c.ref.imageSha, indexSha: c.ref.indexSha, sizeBytes: c.ref.sizeBytes,
    logicalBytes: c.logicalBytes, fileCount: c.fileCount, stats: c.stats ?? {}, createdAt: now,
  }).returning();
  await tx.update(volumes).set({
    headCommitId: c.id, commitSeq: seq, logicalBytes: c.logicalBytes, fileCount: c.fileCount, lastCommitAt: now, updatedAt: now,
  }).where(eq(volumes.id, vol.id));
  return row;
}

// ── commit.json mirror ────────────────────────────────────────────────────

/** Write commit.json and flip s3_written. Failures are left for the reconciler loop. */
export async function writeCommitJson(c: CommitRecord): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  try {
    await putObject(s3, `${commitDir(s3.cfg, c.orgId, c.volumeId, c.id)}commit.json`, commitJson(c as unknown as CommitRow), 'application/json');
    await db.update(volumeCommits).set({ s3Written: true }).where(eq(volumeCommits.id, c.id));
    return true;
  } catch (e: any) {
    console.warn(`[vol] commit.json ${c.id}: ${e?.message ?? e} (the reconciler retries)`);
    return false;
  }
}

/** Retry commit.json for rows whose write did not land. Also rewrites after a merge set `overwritten_count`. */
export async function flushPendingCommitJson(limit = 200): Promise<number> {
  const rows = await db.select().from(volumeCommits)
    .where(and(eq(volumeCommits.s3Written, false), sql`${volumeCommits.createdAt} < now() - interval '10 seconds'`))
    .orderBy(asc(volumeCommits.createdAt)).limit(limit);
  let n = 0;
  for (const r of rows) if (await writeCommitJson(r)) n++;
  return n;
}

// ── merge actor ───────────────────────────────────────────────────────────

type JobAuthor = { kind: string; id: string | null; mountId?: string | null };

/**
 * Dispatch the next batch of pending merge jobs for a volume, at most one batch
 * in flight. The batch folds 1..64 side commits, FIFO by seq, into one merged
 * commit on the volume's gateway host. A no-op while a batch is running; the
 * hand-off (or the command's failure) dispatches the next one.
 */
export async function dispatchMerge(volumeId: string): Promise<string | null> {
  const [volPeek] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  if (!volPeek || volPeek.driver !== 'vold') return null;
  let gw: { id: string };
  try { gw = await ensureGateway(volPeek); }
  catch (e) {
    if (e instanceof GatewayError) return null; // no gateway right now; the reaper loop retries
    throw e;
  }
  let hostToWake: string | null = null;
  const commandId = await db.transaction(async (tx: Tx) => {
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('update');
    if (!vol || !vol.headCommitId) return null;
    const running = await tx.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'running'))).limit(1);
    if (running.length) return null;
    const jobs = await tx.select().from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'pending')))
      .orderBy(asc(volumeMergeJobs.seq)).limit(MERGE_BATCH_MAX);
    if (!jobs.length) return null;
    const head = await commitById(vol.headCommitId, tx);
    if (!head) throw new Error(`volume ${volumeId} head ${vol.headCommitId} has no commit row`);
    const sideIds = jobs.map((j: any) => j.sideCommitId);
    const sides = await tx.select().from(volumeCommits).where(inArray(volumeCommits.id, sideIds));
    const byId = new Map<string, CommitRecord>(sides.map((s: CommitRecord) => [s.id, s]));
    const baseIds = [...new Set(sides.map((s: CommitRecord) => s.baseId).filter(Boolean))] as string[];
    const bases = baseIds.length ? await tx.select().from(volumeCommits).where(inArray(volumeCommits.id, baseIds)) : [];
    const baseById = new Map<string, CommitRecord>(bases.map((b: CommitRecord) => [b.id, b]));
    const payloadJobs: any[] = [];
    for (const j of jobs) {
      const side = byId.get(j.sideCommitId);
      const base = side?.baseId ? baseById.get(side.baseId) : undefined;
      if (!side || !base) {
        // A side commit without a resolvable base cannot be diffed. Park it
        // rather than wedge the FIFO behind it.
        await tx.update(volumeMergeJobs).set({ state: 'failed', error: 'side commit or its base is missing', finishedAt: new Date() })
          .where(eq(volumeMergeJobs.id, j.id));
        continue;
      }
      const author: JobAuthor = { kind: side.authorKind, id: side.authorId ?? side.sandboxId, mountId: side.mountId };
      payloadJobs.push({ jobId: j.id, side: refOf(side), base: refOf(base), subPath: j.subPath, author });
    }
    if (!payloadJobs.length) return null;
    const newId = newCommitId();
    const cmd = await enqueueHostCommand({
      hostId: gw.id, sandboxId: null, op: 'volume.gateway.merge',
      payload: { volumeId, orgId: vol.orgId, head: refOf(head), newCommitId: newId, jobs: payloadJobs },
    }, tx);
    await tx.update(volumeMergeJobs).set({ state: 'running', commandId: cmd, attempts: sql`${volumeMergeJobs.attempts} + 1` })
      .where(inArray(volumeMergeJobs.id, payloadJobs.map((j) => j.jobId)));
    hostToWake = gw.id;
    return cmd;
  });
  if (hostToWake) wakeHost(hostToWake);
  return commandId;
}

export type MergeCompleteBody = {
  commandId: string; headCommitId: string; commitId: string;
  imageSha: string; indexSha: string; sizeBytes: number; logicalBytes: number; fileCount: number;
  jobs: Array<{ jobId: string; overwritten?: Array<{ path: string; reason: string }>; skipped?: Array<{ path: string; reason: string }> }>;
  stats?: Record<string, unknown>;
};

/**
 * The merge actor's hand-off (contract section 6, "Merge handoff"). The head it
 * merged onto must still be the head: anything else means a fast commit landed
 * while it ran, so its jobs go back to pending and the next batch re-merges
 * onto the new head. Idempotent on the merged commit id.
 */
export async function completeMerge(hostId: string, body: MergeCompleteBody): Promise<{ headCommitId: string; seq: number }> {
  let written: CommitRecord | null = null;
  let volumeId = '';
  const res = await db.transaction(async (tx: Tx) => {
    const jobIds = body.jobs.map((j) => j.jobId);
    if (!jobIds.length) throw new VolConflict(400, 'bad_request', 'merge completion names no jobs');
    const jobs = await tx.select().from(volumeMergeJobs).where(inArray(volumeMergeJobs.id, jobIds));
    if (jobs.length !== jobIds.length) throw new VolConflict(404, 'not_found', 'unknown merge job');
    volumeId = jobs[0].volumeId;
    if (jobs.some((j: any) => j.volumeId !== volumeId)) throw new VolConflict(400, 'bad_request', 'merge jobs span volumes');
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('update');
    if (!vol) throw new VolConflict(404, 'volume_not_found', 'volume not found');
    if (vol.gatewayHostId !== hostId) throw new VolConflict(403, 'forbidden', 'this host is not the volume gateway');

    const prior = await commitById(body.commitId, tx);
    if (prior) {
      if (prior.volumeId !== volumeId || !prior.onHead) throw new VolConflict(409, 'conflict', 'merged commit id already used');
      return { headCommitId: vol.headCommitId!, seq: Number(prior.seq), moved: false };
    }
    if (jobs.some((j: any) => j.commandId !== body.commandId || j.state !== 'running')) {
      throw new VolConflict(409, 'conflict', 'merge jobs are not running under this command');
    }
    if (vol.headCommitId !== body.headCommitId) {
      // Requeue inside this transaction and report the conflict after it
      // commits: a throw here would roll the requeue back with it.
      await tx.update(volumeMergeJobs).set({ state: 'pending', commandId: null }).where(inArray(volumeMergeJobs.id, jobIds));
      return { headCommitId: vol.headCommitId!, seq: Number(vol.commitSeq), moved: true };
    }
    const now = new Date();
    const seq = Number(vol.commitSeq) + 1;
    const ordered = [...jobs].sort((a: any, b: any) => Number(a.seq) - Number(b.seq));
    [written] = await tx.insert(volumeCommits).values({
      id: body.commitId, volumeId, orgId: vol.orgId, seq, onHead: true, kind: 'merge', parentId: vol.headCommitId,
      baseId: vol.headCommitId, mergedFrom: ordered.map((j: any) => j.sideCommitId), authorKind: 'system', authorId: null,
      imageSha: body.imageSha, indexSha: body.indexSha, sizeBytes: body.sizeBytes,
      logicalBytes: body.logicalBytes, fileCount: body.fileCount, stats: body.stats ?? {}, createdAt: now,
    }).returning();
    for (const j of body.jobs) {
      const job = jobs.find((x: any) => x.id === j.jobId)!;
      const overwritten = [...(j.overwritten ?? []), ...(j.skipped ?? [])];
      await tx.update(volumeMergeJobs).set({ state: 'done', resultCommitId: body.commitId, finishedAt: now, error: null })
        .where(eq(volumeMergeJobs.id, j.jobId));
      await tx.update(volumeCommits).set({
        overwritten: overwritten.slice(0, OVERWRITTEN_CAP), overwrittenCount: overwritten.length, s3Written: false,
      }).where(eq(volumeCommits.id, job.sideCommitId));
    }
    await tx.update(volumes).set({
      headCommitId: body.commitId, commitSeq: seq, logicalBytes: body.logicalBytes, fileCount: body.fileCount,
      lastCommitAt: now, updatedAt: now,
    }).where(eq(volumes.id, volumeId));
    return { headCommitId: body.commitId, seq, moved: false };
  });
  if (written) void writeCommitJson(written);
  notifyVol(headKey(volumeId));
  void dispatchMerge(volumeId).catch((e) => console.warn(`[vol] merge dispatch ${volumeId}: ${e?.message ?? e}`));
  if (res.moved) {
    throw new VolConflict(409, 'conflict', 'the head moved while the merge ran; the jobs were requeued', { head_commit_id: res.headCommitId });
  }
  return { headCommitId: res.headCommitId, seq: res.seq };
}

/**
 * A merge command reached a terminal state without a hand-off (the host failed
 * it, or the reaper timed it out). Its still-running jobs go back to pending;
 * a job that has failed MERGE_MAX_ATTEMPTS times is parked as failed so one
 * poisoned side commit cannot wedge the FIFO. Then the next batch goes out.
 */
export async function onMergeCommandFailed(commandId: string, error: string | null): Promise<void> {
  const jobs = await db.select().from(volumeMergeJobs)
    .where(and(eq(volumeMergeJobs.commandId, commandId), eq(volumeMergeJobs.state, 'running')));
  if (!jobs.length) return;
  const now = new Date();
  for (const j of jobs) {
    const give = Number(j.attempts) >= MERGE_MAX_ATTEMPTS;
    await db.update(volumeMergeJobs).set(give
      ? { state: 'failed', error: error ?? 'merge failed', finishedAt: now }
      : { state: 'pending', commandId: null, error: error ?? null })
      .where(and(eq(volumeMergeJobs.id, j.id), eq(volumeMergeJobs.state, 'running')));
  }
  notifyVol(headKey(jobs[0]!.volumeId));
  // Back off before the retry: dispatching at once let a two-second DNS or
  // S3 blip on the gateway burn every attempt and park the jobs as failed.
  // The minute reaper redispatches pending jobs if this process goes away.
  const tries = Math.max(...jobs.map((j: any) => Number(j.attempts)));
  const volumeId = jobs[0]!.volumeId;
  const redispatch = () => dispatchMerge(volumeId).catch((e) => console.warn(`[vol] merge dispatch ${volumeId}: ${e?.message ?? e}`));
  if (tries <= 1) await redispatch();
  else setTimeout(redispatch, Math.min(8_000, 500 * 2 ** (tries - 2))).unref?.();
}

/** Job state for a waiter: `done` with the side commit's outcome, `pending`, or `failed`. */
export async function mergeJobState(jobId: string): Promise<{ state: 'done' | 'pending' | 'failed'; job: typeof volumeMergeJobs.$inferSelect } | null> {
  const [job] = await db.select().from(volumeMergeJobs).where(eq(volumeMergeJobs.id, jobId)).limit(1);
  if (!job) return null;
  const state = job.state === 'done' ? 'done' : job.state === 'failed' ? 'failed' : 'pending';
  return { state, job };
}
