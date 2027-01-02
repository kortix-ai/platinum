// The commit chain: intents, the head compare-and-set, the merge actor's
// dispatch and hand-off, and the commit.json mirror in S3 (contract sections 6
// and 8.3).
//
// The head only ever moves inside a transaction that holds the volume row lock,
// so every writer — a mount commit from vold, a gateway mutation, a merge, a
// restore — is serialized per volume by Postgres and nothing else.

import { and, asc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { pipelinedTransaction } from '../db/pipeline';
import { hostCommands, volumes, volumeCommits, volumeCommitIntents, volumeMergeJobs, volumeMounts, volumeMoveRecovery } from '../db/schema';
import { notifyCommand, notifySandbox } from '../sandboxEvents';
import { K, retiredNumber } from '../config';
import { enqueueHostCommand, mergeVisibilityTimeoutS, MERGE_VISIBILITY_MAX_S } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { newCommitId, newIntentId, newMergeJobId } from './paths';
import { commitJson, type CommitRef, type CommitRow } from './format';
import type { Attribution, OnBehalfOf } from './validate';
import { volS3, commitDir, putObject } from './s3';
import { appliedKey, headKey, notifyVol, mountKey } from './events';
import { markSubCurrent, scheduleDriveSync, scheduleDriveSyncSameTree, scheduleSideCommitsSync } from './driveSync';
import { ensureGateway, GatewayError } from './gateway';
import { classifyMergeFailure, planMergeFailure, selectMergeBatch, MERGE_BATCH_MAX } from './mergeQueue';
import { captureMessage } from '../observability';
import { commitMetaQueries, VOL_V_INLINE_META, type MetaEntry } from './meta';
import { durableSeqOnAdvance, hostReadsL2, hostVolV, mergeWaitUntil, pendingBlockQueries, pendingBlockWaits } from './fastack';

const OVERWRITTEN_CAP = 1000;

type Tx = any;
export type CommitRecord = typeof volumeCommits.$inferSelect;
export type VolumeRecord = typeof volumes.$inferSelect;

import { VolConflict } from './volConflict';
export { VolConflict };

// A commit whose index has not landed (index_sha NULL, ptxp-v2 P1) has the
// ref's indexSha '': a host opens a mount from the image alone, and its next
// commit's index is a full one. Readers of the index (the files API) check
// indexPending first.
export const refOf = (c: Pick<CommitRecord, 'id' | 'imageSha' | 'indexSha' | 'sizeBytes'>): CommitRef =>
  ({ commitId: c.id, imageSha: c.imageSha, indexSha: c.indexSha ?? '', sizeBytes: Number(c.sizeBytes) });

/** The commit was accepted without its file index, which has not landed yet. */
export const indexPending = (c: Pick<CommitRecord, 'indexSha'>): boolean => c.indexSha == null;

export async function commitById(id: string, ex: Tx = db): Promise<CommitRecord | null> {
  const [row] = await ex.select().from(volumeCommits).where(eq(volumeCommits.id, id)).limit(1);
  return row ?? null;
}

// ── intents ───────────────────────────────────────────────────────────────

/** Lease of a commit intent; the block sweep never reclaims an object younger than its org's oldest active intent. */
export const INTENT_LEASE_S = 7200;
export function intentLeaseMs(): number {
  return Math.max(300, retiredNumber(K.VOL_INTENT_LEASE_S, INTENT_LEASE_S) || INTENT_LEASE_S) * 1000;
}

/**
 * Open (or renew) the intent for `commitId`. Idempotent on the commit id: a
 * host re-POSTing the same commit renews the lease instead of opening a second
 * intent, which is also how a long upload keeps its lease alive.
 */
export async function beginIntent(args: {
  volumeId: string; orgId: string; hostId: string; mountId?: string | null; commitId: string; baseCommitId?: string | null;
  /**
   * The base's image sha as the caller read it (a files API write, an upload
   * plan): a base that has another image now is refused with 409
   * base_changed, and no intent opens.
   */
  baseImageSha?: string | null;
  /** Bytes reserved against the stored-bytes budget while the intent is open (file writes and upload plans). */
  pendingBytes?: number;
  /** Lease length; default intentLeaseMs(). An upload plan's lapses with the plan on its gateway. */
  leaseMs?: number;
}, ex: Tx = db): Promise<{ intentId: string; leaseExpiresAt: Date }> {
  // The base row FOR SHARE, in the transaction that opens the intent: a
  // redaction's final transaction (vol/redact.ts) locks it FOR UPDATE before
  // it reads the blockers, so this intent is either seen there or opened
  // after the redaction committed, on the image this read returns. The
  // intent has no FK. Take KEY SHARE explicitly before the base lock:
  // compatible with ordinary head movement, excludes a sync mode flip.
  if (ex === db) return db.transaction((tx: Tx) => beginIntent(args, tx));
  await ex.execute(sql`SELECT id FROM volumes WHERE id = ${args.volumeId} FOR KEY SHARE`);
  if (args.baseCommitId) {
    const [b] = await ex.select({ id: volumeCommits.id, imageSha: volumeCommits.imageSha }).from(volumeCommits)
      .where(eq(volumeCommits.id, args.baseCommitId)).limit(1).for('share');
    if (args.baseImageSha && b && b.imageSha !== args.baseImageSha) {
      throw new VolConflict(409, 'base_changed', `base commit ${b.id} got a new image since it was read (a redaction scrubbed it); retry`,
        { commit_id: b.id, retryable: true, retry_after: 1 });
    }
  }
  const leaseExpiresAt = new Date(Date.now() + (args.leaseMs ?? intentLeaseMs()));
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
    pendingBytes: Math.max(0, Math.floor(args.pendingBytes ?? 0)),
  });
  return { intentId: id, leaseExpiresAt };
}

/**
 * beginIntent for the host that owns `mountId`, in one round trip instead of
 * the four that look up its authority, the volume and an earlier intent
 * before writing: the checks the route makes ride in the statements, which
 * write only when they hold. Null when they do not (or the mount's host is
 * another: a departing host, a stranger, a fenced generation, a deleted
 * volume): the caller then takes the long way, which answers why.
 *  - the mount is on this host, and the volume is not deleted;
 *  - a root disk or an exclusive mount is in the generation the host holds.
 * An intent of the commit that is active is renewed; one that ended is
 * answered as it is; otherwise one opens (the org is the volume's own).
 */
export async function beginIntentGuarded(args: {
  volumeId: string; hostId: string; mountId: string; commitId: string; baseCommitId?: string | null; generation?: number | null;
}): Promise<{ intentId: string; leaseExpiresAt: Date } | null> {
  const lease = new Date(Date.now() + intentLeaseMs());
  const id = newIntentId();
  const served = sql`EXISTS (SELECT 1 FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
      WHERE m.id = ${args.mountId} AND m.volume_id = ${args.volumeId} AND m.host_id = ${args.hostId} AND v.deleted_at IS NULL
        AND ((m.mount_path <> '/' AND NOT m.exclusive) OR m.generation = ${args.generation ?? null}))`;
  const mine = sql`i.commit_id = ${args.commitId} AND i.volume_id = ${args.volumeId}`;
  const [renewed, opened, existing] = await pipelinedTransaction<any[]>(db, (tx) => tx.send([
    sql`UPDATE volume_commit_intents i SET lease_expires_at = ${lease.toISOString()}::timestamptz WHERE ${mine} AND i.state = 'active' AND ${served} RETURNING i.id`,
    sql`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, mount_id, commit_id, base_commit_id, lease_expires_at)
        SELECT ${id}, v.id, v.org_id, ${args.hostId}, ${args.mountId}, ${args.commitId}, ${args.baseCommitId ?? null}, ${lease.toISOString()}::timestamptz
          FROM volumes v
         WHERE v.id = ${args.volumeId} AND ${served}
           AND NOT EXISTS (SELECT 1 FROM volume_commit_intents i WHERE ${mine})
           FOR KEY SHARE OF v
        RETURNING id`,
    sql`SELECT i.id, i.lease_expires_at FROM volume_commit_intents i WHERE ${mine} AND ${served} LIMIT 1`,
  ], { commit: true }));
  if (renewed[0]) return { intentId: renewed[0].id as string, leaseExpiresAt: lease };
  if (opened[0]) return { intentId: id, leaseExpiresAt: lease };
  if (existing[0]) return { intentId: existing[0].id as string, leaseExpiresAt: new Date(existing[0].lease_expires_at as string | Date) };
  return null;
}

/**
 * True while a merge is queued or running on the volume: submitCommit's
 * requireHead refuses every commit then (busy), so a write bound to a base
 * cannot land until the merge has moved the head.
 */
export async function mergePending(volumeId: string, ex: Tx = db): Promise<boolean> {
  const [busy] = await ex.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
    .where(and(eq(volumeMergeJobs.volumeId, volumeId), inArray(volumeMergeJobs.state, ['pending', 'running']))).limit(1);
  return !!busy;
}

export async function finishIntent(intentId: string, state: 'done' | 'released', ex: Tx = db): Promise<void> {
  await finishIntentQuery(ex, intentId, state);
}

/** The statement finishIntent runs, unsent, for a batch. */
function finishIntentQuery(ex: Tx, intentId: string, state: 'done' | 'released') {
  return ex.update(volumeCommitIntents).set({ state, finishedAt: new Date() })
    .where(and(eq(volumeCommitIntents.id, intentId), eq(volumeCommitIntents.state, 'active')));
}

// ── the head compare-and-set ──────────────────────────────────────────────

type SubmitArgs = {
  volumeId: string;
  commitId: string;
  baseCommitId: string | null;
  intentId?: string | null;
  /**
   * The commit lands only while its intent is still active: an upload plan
   * that was cancelled (or lapsed, and may have lost its staged blocks to the
   * sweep) is refused. The check and the intent's end commit together, so a
   * concurrent cancel and commit cannot both succeed.
   */
  requireActiveIntent?: boolean;
  /**
   * The commit lands on the head as it was based, or not at all: a head that
   * moved, or a merge still on its way, refuses it with 409 head_moved and
   * records nothing. A conditional write (If-Match) checked the file at its
   * base, so only a commit straight onto that base keeps the check true.
   */
  requireHead?: boolean;
  /**
   * The base's image sha as the writer read it (the files API). A redaction
   * (vol/redact.ts) may give the base a scrubbed image after the read; a
   * commit built on the old one carries its residue and is refused with 409
   * base_changed. A mount needs none: its base is held by the mount row,
   * which blocks a redaction.
   */
  baseImageSha?: string | null;
  mountId?: string | null;
  sandboxId?: string | null;
  subPath?: string;
  /**
   * null: the commit comes without its file index (ptxp-v2 P1, policy
   * asyncIndex). Taken only as a fast-forward of the volume's single writer
   * (its root mount); anything else is refused with index_required, and the
   * host indexes inline and retries.
   */
  imageSha: string; indexSha: string | null; sizeBytes: number;
  logicalBytes: number; fileCount: number;
  stats?: Record<string, unknown>;
  authorKind: 'sandbox' | 'api_key' | 'user' | 'system';
  authorId?: string | null;
  /** Who the author wrote it for, and why (vol/validate.ts Attribution): stored beside the author, never in place of it. */
  onBehalfOf?: OnBehalfOf | null;
  message?: string | null;
  /** Kind recorded when the commit lands on the head directly. */
  headKind?: 'fast' | 'api' | 'import';
  /** Kind recorded when it has to be merged. */
  sideKind?: 'side' | 'orphan';
  /** Metadata the host sent inline, already verified (meta.ts verifyInlineMeta). */
  meta?: MetaEntry[];
  /** Blocks of a fast-acked commit not in S3 yet, on `hostId`'s NVMe and `l2Node`. */
  pendingBlocks?: string[];
  l2Node?: string | null;
  /** The L2 node of each pending block (same order), when the host names them. */
  pendingNodes?: string[];
  /**
   * What the mount holds unsaved once this commit lands, as the host's next
   * beat would report it (vold SaveFigure): written on the mount row with
   * the commit, unless the row already holds a later sample.
   */
  saveAfter?: SaveAfter;
  /**
   * Every change is a copy another mount made (a drive mount committing what
   * a sync or the change log brought in): a side commit is recorded with its
   * job already done on the head as it is, as an unchanged merge would leave
   * it, and nothing is dispatched.
   */
  foreignOnly?: boolean;
  /**
   * With foreignOnly: the commit holds no copy, only the mount's own folders'
   * times (a drive mount's commit taken while a sync's copies were staged,
   * or after a temp file was made and removed). Settled like a foreign-only
   * commit as a side commit, but taken onto the head when its base is the
   * head and nothing is queued: there it is the mount's own change, and a
   * side commit would leave the mount's base behind the head for good.
   */
  foldersOnly?: boolean;
  /**
   * The commit's file index is its base's: every path is as the base has it,
   * and what moved is filesystem metadata alone (a mount or an unmount
   * rewrites ext4's superblock and journal). A merge of it would change
   * nothing, so a side commit is recorded with its job already done, like a
   * foreign-only one; on the head's fast path it goes on the head as before.
   */
  unchanged?: boolean;
  hostId?: string | null;
  /** The mount generation the writing host holds (root volumes are fenced on it). */
  generation?: number | null;
  /**
   * The caller's authority check, sent as the first statement of the commit's
   * first batch instead of a round trip ahead of the transaction. `decide`
   * gets its rows and returns the rest of these arguments, or throws to
   * refuse (the transaction then rolls back having written nothing).
   */
  authorize?: { read: (tx: Tx) => any; decide: (rows: any[]) => Partial<Omit<SubmitArgs, 'authorize'>> };
  /**
   * With `authorize`: what the host's body says of the commit, which `decide`
   * would otherwise turn into the arguments above. Only a head move sent in
   * one round trip reads it (soleWriterHint), before any decide has run.
   */
  hostFlags?: { foreignOnly: boolean; foldersOnly: boolean; unchanged: boolean };
  /**
   * The volume.commit host commands this commit answers, and the result the
   * host would complete them with (vold's CommitResult for a fast-forward).
   * They are finished in the commit's own transaction when it lands on the
   * head (finishCommands); the host's later completion is then a duplicate.
   */
  finish?: CommitFinish;
};

/** SubmitArgs.finish. */
type CommitFinish = { ids: string[]; result: Record<string, unknown> };
type HostCommandRow = typeof hostCommands.$inferSelect;


/**
 * The one mount allowed to write this volume, if any: the mount a sandbox
 * boots from ("/"), or an exclusive mount (docs/internal/ptxp-v2.md, the work
 * volume). Both have exactly one writer and are fenced the same way
 * (assertRootWriter). The create and the attach make sure a volume never has
 * both, nor two of either (rootVolume.ts assertSingleWriter).
 */
type SoleWriter = { id: string; hostId: string; generation: number; mountPath: string; exclusive: boolean };


function rootMountQuery(tx: Tx, volumeId: string) {
  return tx.select({ id: volumeMounts.id, hostId: volumeMounts.hostId, generation: volumeMounts.generation, mountPath: volumeMounts.mountPath, exclusive: volumeMounts.exclusive })
    .from(volumeMounts)
    .where(and(eq(volumeMounts.volumeId, volumeId), or(eq(volumeMounts.mountPath, '/'), eq(volumeMounts.exclusive, true)), isNull(volumeMounts.unmountedAt))).limit(1);
}

function checkRootWriter(root: SoleWriter | null, vol: { headCommitId: string | null },
  args: Pick<SubmitArgs, 'mountId' | 'hostId' | 'generation' | 'baseCommitId' | 'subPath'>): void {
  if (!root) return;
  const isRoot = root.mountPath === '/';
  if (!args.mountId || args.mountId !== root.id) {
    throw isRoot
      ? new VolConflict(409, 'root_volume_in_use', 'this volume is the root disk of a sandbox; only that sandbox writes to it')
      : new VolConflict(409, 'volume_in_use', 'this volume is mounted exclusively by a sandbox; only that mount writes to it');
  }
  const what = isRoot ? 'root disk' : 'exclusive mount';
  const fenced = (why: string) => new VolConflict(409, 'mount_fenced', `this ${what} generation is no longer the writer: ${why}`,
    { mountGeneration: root.generation });
  if (!args.hostId || args.hostId !== root.hostId) throw fenced('the sandbox was started on another host');
  if (args.generation == null || Number(args.generation) !== Number(root.generation)) throw fenced(`generation ${args.generation ?? 'unknown'} is not ${root.generation}`);
  if ((args.subPath ?? '') !== '' || args.baseCommitId !== vol.headCommitId) throw fenced('its base is not the head');
}

/**
 * A mount that was its volume's single writer (a root disk or an exclusive
 * mount) and whose row has ended: its sandbox was deleted, or the reaper ended
 * the row of a deleted sandbox whose host went silent. Its host may still
 * hold writes (vold keeps a closed mount's overlay until it saves them) and
 * send them later. rootMountOf no longer sees the row, so such a save used to
 * be judged like a shared mount's: merged file by file over whatever the head
 * held by then. It never is now. With no writable mount of the volume made
 * since, a save of the row's last generation, from its host, based on the
 * head with nothing queued, is that writer's own fast-forward and lands. Any
 * other is kept as a side commit whose merge job is given up as it is
 * recorded (keptLateSave): never merged, retrievable by its commit id.
 */
function endedSoleWriter(row: GivenRow | null): boolean {
  return !!row && row.unmountedAt != null && (row.mountPath === '/' || row.exclusive === true);
}

/** Why an ended single writer's save is kept rather than landed (endedSoleWriter); null when it lands. */
function keptLateSave(row: GivenRow, root: SoleWriter | null, vol: { headCommitId: string | null }, busy: unknown,
  args: Pick<SubmitArgs, 'hostId' | 'generation' | 'baseCommitId'>, subPath: string): string | null {
  if (root) return 'another sandbox now holds the volume';
  // An unmoved head does not say that nobody took over: a later mount may be
  // writing and not have saved yet, or have come and gone.
  if (row.takenSince) return 'another sandbox has mounted the volume since';
  if (!args.hostId || args.hostId !== row.hostId || args.generation == null || Number(args.generation) !== Number(row.generation)) {
    return `generation ${args.generation ?? 'unknown'} on host ${args.hostId ?? 'unknown'} is not the one that last held the mount`;
  }
  if (subPath !== '' || args.baseCommitId !== vol.headCommitId) return 'its base is not the head';
  if (busy) return 'a merge is queued on the volume';
  return null;
}

/** Most removed copies one commit's stats may name (the host sends at most 2000). */
const REMOVED_COPIES_MAX = 4096;

/**
 * The copies a drive mount's commit names as removed before any of its
 * commits indexed them (stats.removed_copies, from the host): each goes to
 * the merge, which removes the path from head only while head holds exactly
 * that version. Malformed entries are dropped.
 */
function removedCopiesOf(stats: unknown): Array<{ path: string; vid: string }> {
  const list = (stats as Record<string, unknown> | null | undefined)?.removed_copies;
  if (!Array.isArray(list)) return [];
  const out: Array<{ path: string; vid: string }> = [];
  for (const r of list.slice(0, REMOVED_COPIES_MAX)) {
    const path = (r as any)?.path, vid = (r as any)?.vid;
    if (typeof path === 'string' && path.length > 0 && path.length <= 4096 && typeof vid === 'string' && /^[0-9A-Za-z]{26}$/.test(vid)) {
      out.push({ path, vid });
    }
  }
  return out;
}

/** Most text the foreign removals of one merge job may name: what the host allows one commit. */
const FOREIGN_REMOVED_BYTES = 64 << 10;

/**
 * The removals in a drive mount's commits that are not its own: a sync or the
 * change log made them (stats.foreign_removed, from the host). Each goes to the
 * merge, which leaves the path as head has it. Too many to name are "/", every
 * removal: a file the mount itself deleted then comes back once, while one left
 * unnamed could take a restored file from the volume.
 */
function foreignRemovedOf(stats: unknown[]): string[] {
  const out = new Set<string>();
  let size = 0;
  for (const s of stats) {
    const list = (s as Record<string, unknown> | null | undefined)?.foreign_removed;
    for (const p of Array.isArray(list) ? list : []) {
      if (p === '/') return ['/'];
      if (typeof p !== 'string' || out.has(p)) continue;
      if ((size += p.length + 4) > FOREIGN_REMOVED_BYTES) return ['/'];
      out.add(p);
    }
  }
  return [...out];
}

type SubmitResult = {
  outcome: 'fast' | 'queued' | 'noop'; headCommitId: string; seq?: number; mergeJobId?: string; commitId: string;
  /**
   * The row of the commit `commitId` names, as this submit wrote or read it:
   * the new commit, the one recorded before under the same id, or the base
   * on a noop. A caller reads its fields from here, not with a second read
   * that can fail after the commit landed.
   */
  record?: CommitRecord | null;
  /** The commands of SubmitArgs.finish that are finished with this commit as their answer. */
  commandsFinished?: string[];
};

/**
 * Whether a host's planned completion is this commit's answer: only a
 * commit on the head ends the host's command at the head CAS. A queued one
 * still waits for its merge on the host, and a noop is answered with the
 * mount's previous commit, so either is completed by the host as before.
 */
function finishAnswers(f: CommitFinish, commitId: string): boolean {
  const r = f.result;
  return r.commitId === commitId && r.outcome === 'fast' && r.headCommitId === commitId && !r.mergeJobId;
}

/**
 * Finish the host's volume.commit commands for this commit, as the host's
 * completion would (api/hosts.ts commands/complete: status, result,
 * finished_at, attempts + 1). Only this host's open commands for this mount:
 * a command already finished (completed, failed by a reaper, finished by an
 * earlier try of this commit) is left as it is, first write wins.
 */
function finishCommands(tx: Tx, args: SubmitArgs, f: CommitFinish): Promise<HostCommandRow[]> {
  return tx.update(hostCommands).set({
    status: 'done', result: f.result, finishedAt: new Date(), attempts: sql`${hostCommands.attempts} + 1`,
  }).where(and(
    inArray(hostCommands.id, f.ids), eq(hostCommands.hostId, args.hostId!), eq(hostCommands.op, 'volume.commit'),
    sql`${hostCommands.payload}->>'mountId' = ${args.mountId!}`, isNull(hostCommands.finishedAt),
  )).returning();
}

/**
 * A retry of a commit already on the head: its commands were finished with
 * it by the try that landed (or are finished now). Named back to the host,
 * so it answers them with the result recorded, not a second one, and handed
 * to their waiters again: the try that landed may have woken none (its
 * answer was lost with the control plane that ran it), and a second wake is
 * only a re-read.
 */
async function finishedWith(tx: Tx, args: SubmitArgs, f: CommitFinish): Promise<HostCommandRow[]> {
  const rows = await finishCommands(tx, args, f);
  const done: HostCommandRow[] = await tx.select().from(hostCommands).where(and(
    inArray(hostCommands.id, f.ids), eq(hostCommands.hostId, args.hostId!), eq(hostCommands.op, 'volume.commit'),
    eq(hostCommands.status, 'done'), sql`${hostCommands.result}->>'commitId' = ${args.commitId}`,
  ));
  const fresh = new Set(rows.map((r) => r.id));
  return [...rows, ...done.filter((r) => !fresh.has(r.id))];
}

/** How far givenBase follows a mount's chain of side commits down to the head commit under it. */
const GIVEN_CHAIN_MAX = 64;

/** The volume_mounts columns that say what a mount was given. */
type GivenRow = {
  mountPath: string; generation: number; state: string; mounted: string | null; base: string | null; last: string | null;
  /** The row as a single writer: endedSoleWriter reads these. */
  exclusive?: boolean; hostId?: string | null; unmountedAt?: Date | string | null; takenSince?: boolean;
  subCurrent: string | null; prevGeneration: number | null; prevMounted: string | null; prevBase: string | null;
  syncedHeadSeq: number | null; driveLogReadSeq: number | null;
  prevSyncedHeadSeq: number | null; prevDriveLogReadSeq: number | null;
};

async function givenRowOf(tx: Tx, volumeId: string, mountId: string): Promise<GivenRow | null> {
  const [row] = await givenRowQuery(tx, volumeId, mountId);
  return row ?? null;
}

function givenRowQuery(tx: Tx, volumeId: string, mountId: string) {
  return tx.select({
    mountPath: volumeMounts.mountPath, generation: volumeMounts.generation, state: volumeMounts.state,
    exclusive: volumeMounts.exclusive, hostId: volumeMounts.hostId, unmountedAt: volumeMounts.unmountedAt,
    mounted: volumeMounts.mountedCommitId, base: volumeMounts.baseCommitId, last: volumeMounts.lastCommitId,
    subCurrent: volumeMounts.subCurrentCommitId, prevGeneration: volumeMounts.prevGeneration,
    prevMounted: volumeMounts.prevMountedCommitId, prevBase: volumeMounts.prevBaseCommitId,
    syncedHeadSeq: volumeMounts.syncedHeadSeq, driveLogReadSeq: volumeMounts.driveLogReadSeq,
    prevSyncedHeadSeq: volumeMounts.prevSyncedHeadSeq, prevDriveLogReadSeq: volumeMounts.prevDriveLogReadSeq,
    // Of an ended single writer only (keptLateSave): whether a writable mount
    // of the volume was made after it. None can be while its row is live, and
    // a mount keeps its created_at through every start.
    takenSince: sql<boolean>`CASE WHEN volume_mounts.unmounted_at IS NOT NULL AND (volume_mounts.mount_path = '/' OR volume_mounts.exclusive)
      THEN EXISTS (SELECT 1 FROM volume_mounts o WHERE o.volume_id = volume_mounts.volume_id AND o.created_at > volume_mounts.created_at AND NOT o.read_only)
      ELSE false END`,
  }).from(volumeMounts).where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.volumeId, volumeId))).limit(1);
}

/** Whether the row (not its stash) describes the committing generation (givenNames). */
function rowDescribes(row: GivenRow, gen: number | null): boolean {
  return gen == null ? row.state !== 'pending' : gen >= Number(row.generation);
}

/** Whether the row's stash (prev_*) describes the committing generation. */
function stashDescribes(row: GivenRow, gen: number | null): boolean {
  return gen != null && row.prevGeneration != null && gen === Number(row.prevGeneration);
}

/**
 * The commits the control plane knows the committing generation of a mount
 * was given.
 *
 * The row's mounted/base (and sub-current, which only ever sits beside
 * mounted) describe the row's generation, and a start writes them at
 * dispatch, before any host holds that generation. A memory resume brings
 * the guest back on the generation and commit its snapshot holds, so until
 * the resumed host's mounted report lands (best effort) a commit of the
 * older generation must not be judged by them: it is judged by what that
 * generation had when the start re-pointed the row (prev_*,
 * mounts.ts keepGivenOnRepoint) and the mount's last commit, or, for any
 * other generation, by nothing (givenBase refuses it until the report). A
 * commit of the row's generation or a newer one (a pull's new device whose
 * report is still in flight) holds at least what the row names. A commit
 * that names no generation (a host before generations) is trusted only once
 * a host confirmed the row (not pending).
 */
function givenNames(row: GivenRow, generation: number | null | undefined): string[] {
  const gen = generation == null ? null : Number(generation);
  const trusted = rowDescribes(row, gen);
  // last_commit_id names no generation: it is the mount's newest commit (or,
  // from a host report, the commit its device was last based on), which a
  // newer generation may have written. So it counts only beside the row or
  // the stash that describes the committing generation.
  const out: Array<string | null> = [];
  if (trusted) out.push(row.mounted, row.base, row.subCurrent, row.last);
  else if (stashDescribes(row, gen)) out.push(row.prevMounted, row.prevBase, row.last);
  return [...new Set(out.filter((x): x is string => !!x))];
}

/**
 * What the control plane knows a committing writer (one generation of a
 * mount) was given: the record its commit's
 * named base and removed copies are judged against (givenBase,
 * givenRemovedCopies).
 */
type Given = {
  /** Commits it is known to hold: head commits, or its own side commits. */
  names: string[];
  /** Whether its own earlier commit made by `generation` is one it holds. */
  ownCommit: (generation: number | null) => boolean;
  /** The newest head (commit seq) a head read handed its host. */
  syncedHeadSeq: number | null;
  /** The newest change-log row a log read (or a sequencer push) handed its host. */
  driveLogReadSeq: number | null;
  /** Who it is, for an alert or a refusal. */
  describe: string;
};

/**
 * The record a commit by `mountId` at `generation` is judged against, or
 * null when it is not judged here: a commit no mount made, a mount without a
 * row, the root disk (assertRootWriter).
 *
 * A mount: its volume_mounts row, generation-checked (givenNames), and the
 * marks of what its host was handed for that generation (the row's, or the
 * stash's for prev_generation). Its own earlier commits of the committing
 * generation are what it holds (and its commits from before
 * volume_commits.generation).
 */
export async function givenOf(tx: Tx, volumeId: string, mountId: string, generation: number | null | undefined,
  hostId?: string | null, read?: Promise<GivenRow | null>): Promise<Given | null> {
  const gen = generation == null ? null : Number(generation);
  // `read`: the caller already sent givenRowOf with its other reads.
  const row = await (read ?? givenRowOf(tx, volumeId, mountId));
  if (!row || row.mountPath === '/') return null;
  // The marks of what the host was handed, of the generation they describe.
  const num = (x: number | null) => (x == null ? null : Number(x));
  const marks = rowDescribes(row, gen) ? { s: num(row.syncedHeadSeq), l: num(row.driveLogReadSeq) }
    : stashDescribes(row, gen) ? { s: num(row.prevSyncedHeadSeq), l: num(row.prevDriveLogReadSeq) } : { s: null, l: null };
  return {
    names: givenNames(row, generation),
    // A generation opens fresh at head (a start, a pull), so an own commit of
    // another generation may hold files this one never had. A commit from
    // before 0156, or a host that names no generation, is trusted as before.
    ownCommit: (g) => g == null || gen == null || g === gen,
    syncedHeadSeq: marks.s,
    driveLogReadSeq: marks.l,
    describe: `mount ${mountId} (row generation ${row.generation}, ${row.state})`,
  };
}

/**
 * The newest head commit among `names` and, under each of the mount's own
 * side commits among them, the head commit that chain started from:
 * primary-key lookups only.
 */
async function newestGiven(tx: Tx, volumeId: string, mountId: string, names: string[]): Promise<{ id: string; seq: number } | null> {
  if (!names.length) return null;
  const rows = await tx.execute(sql`
    WITH RECURSIVE chain(id, base_id, on_head, seq, mount_id, depth) AS (
      SELECT id, base_id, on_head, seq, mount_id, 0 FROM volume_commits
       WHERE volume_id = ${volumeId} AND id IN (${sql.join(names.map((x) => sql`${x}`), sql`, `)})
      UNION ALL
      SELECT c.id, c.base_id, c.on_head, c.seq, c.mount_id, chain.depth + 1
        FROM volume_commits c JOIN chain ON c.id = chain.base_id
       WHERE NOT chain.on_head AND chain.mount_id = ${mountId} AND chain.depth < ${GIVEN_CHAIN_MAX} AND c.volume_id = ${volumeId}
    )
    SELECT id, seq FROM chain WHERE on_head AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1
  `) as Array<{ id: string; seq: number | string }>;
  return rows[0] ? { id: rows[0].id, seq: Number(rows[0].seq) } : null;
}

/**
 * The base a mount's commit is merged against: the one
 * it names, unless that is a commit this generation was never given.
 *
 * A merge applies Diff(base, side) to head, so the base decides what the
 * commit deletes: every path the base holds and the side lacks. A mount's
 * side only ever reflects what the mount was given (the commit a generation
 * opened at, a pull, its own commits), so a base newer than all of that
 * claims files the mount never saw, and the merge deletes each of them that
 * head still holds unchanged. That is how the 2026-10-25 incident removed
 * ~12,000 uploaded files a stale mount had never pulled.
 *
 * What the control plane knows the generation was given: givenOf, and
 * under each of the mount's own side commits among them the head commit that
 * chain started from. A named head commit at or before the newest of those
 * is fine (an older base can only make the merge keep or resurrect, never
 * delete what the mount did not see). A newer one, another mount's side
 * commit is replaced by
 * that newest known commit, and the claim is kept in the commit's stats
 * (declared_base_id) and alerted on. Against the older base nothing the
 * mount never saw can be deleted, and nothing but the mount's own writes is
 * applied (an entry carrying another commit's version is a copy, and the
 * merge never applies a copy), so a legitimate base the row has not heard of
 * yet (a pull's report still on its way) costs at most a delete of a file
 * that arrived after the known base, which stays.
 *
 * When nothing is known for the generation (a memory resume of a generation
 * neither the row nor its stash describes, before its report), the
 * commit is refused (409 base_not_given, which vold retries: the report
 * makes the row describe it again). It is never taken at its word, and an
 * unknown base is never fast-forwarded.
 *
 * Not judged: a commit without a mount (the gateway, the files API) and the
 * root disk (assertRootWriter).
 */
async function givenBase(tx: Tx, volumeId: string, mountId: string | null | undefined, base: CommitRecord | null,
  generation: number | null | undefined, given: Given | null): Promise<{ base: CommitRecord | null; clampedFrom?: string }> {
  if (!mountId || !base || !given) return { base };
  // The mount's own commit (an earlier side commit, a fast commit of its
  // tree) is what it holds, when its generation made it.
  if (base.mountId === mountId && given.ownCommit(base.generation ?? null)) return { base };
  // The usual case (the first commit after an open or a pull): named as given.
  if (base.onHead && given.names.includes(base.id)) return { base };
  const known = await newestGiven(tx, volumeId, mountId, given.names);
  if (!known) throw baseNotGiven(volumeId, mountId, base.id, generation, given);
  if (base.onHead && base.seq != null && known.seq >= Number(base.seq)) return { base };
  const k = await commitById(known.id, tx);
  if (!k || k.purgedAt) throw baseNotGiven(volumeId, mountId, base.id, generation, given);
  return { base: k, clampedFrom: base.id };
}

function baseNotGiven(volumeId: string, mountId: string, baseId: string, generation: number | null | undefined, given: Given): VolConflict {
  const msg = `mount ${mountId} generation ${generation ?? 'unknown'} named base ${baseId}, and the control plane knows of no commit `
    + `that generation was given (${given.describe}); retry once its mount report lands`;
  console.error(`[vol] ALERT ${msg} (volume ${volumeId})`);
  captureMessage('volume commit refused: its mount generation was given nothing known', 'warning', {
    alertKey: 'vol_commit_base_unknown', volumeId, mountId, baseId, generation: generation ?? null, given: given.describe,
  });
  return new VolConflict(409, 'base_not_given', msg, { retryable: true });
}

/**
 * The removed copies a mount's commit may hand the
 * merge: each a copy of a version the writer could have held. The gateway
 * deletes the path from head while head holds exactly that version, whatever
 * the base, so a copy the writer was never given (an adopt record restored
 * into the wrong generation, a buggy host) would delete a file it never saw.
 *
 * A version (vid = the ULID of the commit that wrote it) is the writer's to
 * remove when that commit is its own (givenOf ownCommit), when it reached head at or before the newest head the
 * writer is known to hold (givenOf names) or a head read handed it
 * (synced_head_seq: a drive sync places copies from the head it reads even
 * when it stops part way, without moving mounted_commit_id), or when a
 * change-log read handed it out (drive_log_read_seq).
 * Anything else is dropped: erring that way leaves a removed file in place,
 * which the writer's next sync shows again; never a deletion of a file the
 * writer did not see. A version of no commit of this volume (a fork's
 * source, history GC dropped, a computed vid) is dropped too.
 */
export async function givenRemovedCopies(tx: Tx, volumeId: string, mountId: string, given: Given | null,
  removed: Array<{ path: string; vid: string }>): Promise<{ kept: Array<{ path: string; vid: string }>; dropped: number }> {
  if (!removed.length || !given) return { kept: removed, dropped: 0 };
  const known = await newestGiven(tx, volumeId, mountId, given.names);
  const bound = Math.max(known?.seq ?? -1, given.syncedHeadSeq ?? -1);
  const ids = [...new Set(removed.map((r) => `vc_${r.vid}`))];
  const commits = await tx.execute(sql`
    SELECT c.id, c.mount_id, c.generation, CASE WHEN c.on_head THEN c.seq ELSE rc.seq END AS landed
      FROM volume_commits c
      LEFT JOIN volume_merge_jobs j ON j.side_commit_id = c.id AND j.state = 'done' AND NOT c.on_head
      LEFT JOIN volume_commits rc ON rc.id = j.result_commit_id
     WHERE c.volume_id = ${volumeId} AND c.id IN (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})
  `) as Array<{ id: string; mount_id: string | null; generation: number | string | null; landed: number | string | null }>;
  const ok = new Set<string>();
  for (const c of commits) {
    const own = c.mount_id === mountId && given.ownCommit(c.generation == null ? null : Number(c.generation));
    if (own || (c.landed != null && Number(c.landed) <= bound)) ok.add(c.id.slice(3));
  }
  const key = (r: { path: string; vid: string }) => `${r.vid}:${r.path}`; // a vid is 26 characters, never a colon
  const rest = removed.filter((r) => !ok.has(r.vid));
  const viaLog = new Set<string>();
  if (rest.length && given.driveLogReadSeq != null) {
    // Versions the change log handed this writer: a row at the path with
    // that version, at or before its read mark (volume_drive_log_path_idx).
    // The log's paths are the volume's, and a sub_path mount's are not: the
    // log is never applied to one (fanOutLogApply), so it has nothing here.
    const logged = await tx.execute(sql`
      SELECT DISTINCT l.path, l.vid FROM volume_drive_log l
        JOIN jsonb_to_recordset(${JSON.stringify(rest)}::jsonb) AS t(path text, vid text) ON l.path = t.path AND l.vid = t.vid
       WHERE l.volume_id = ${volumeId} AND l.seq <= ${given.driveLogReadSeq} AND l.mount_id <> ${mountId} AND NOT l.contested
    `) as Array<{ path: string; vid: string }>;
    for (const l of logged) viaLog.add(key(l));
  }
  const kept = removed.filter((r) => ok.has(r.vid) || viaLog.has(key(r)));
  return { kept, dropped: removed.length - kept.length };
}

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
// ── a sole writer's head move in one round trip ────────────────────────────

/**
 * What a submit knows of a mount that was its volume's only writer (a root
 * disk or an exclusive mount) when it last committed, so the next one need
 * not read the volume, the mount, the base and the merge queue before it
 * decides: it sends its writes in the same batch as the reads, behind a guard
 * that holds every one of those decisions in SQL (soleWriterGuard). The hint
 * only says which submits to try this for; every fact in it is checked again.
 */
type SoleWriterHint = { orgId: string; sandboxId: string };
/** Hints remembered at most; past it the oldest go (their next submit takes the long way once). */
const SOLE_WRITERS_MAX = 20_000;
const soleWriters = new Map<string, SoleWriterHint>();
function rememberSoleWriter(mountId: string, h: SoleWriterHint): void {
  soleWriters.delete(mountId);
  soleWriters.set(mountId, h);
  if (soleWriters.size > SOLE_WRITERS_MAX) soleWriters.delete(soleWriters.keys().next().value!);
}
/** Tests: forget every mount known to be a sole writer. */
export function resetSoleWriters(): void { soleWriters.clear(); }
/** The SQLSTATE of the guard's own failure (division_by_zero): the batch wrote nothing and the submit takes the long way. */
const GUARD_FAILED = '22012';
const guardFailed = (e: any): boolean => (e?.code ?? e?.cause?.code) === GUARD_FAILED;

/** The hint for a submit that may take the short way: a plain fast-forward of the mount's own tree, nothing for the long way to decide. */
function soleWriterHint(a: SubmitArgs): SoleWriterHint | null {
  if (!a.mountId || !a.authorize || !a.hostFlags || !a.hostId || a.generation == null || !a.baseCommitId) return null;
  if (a.finish || a.requireHead || a.requireActiveIntent || a.hostFlags.foreignOnly) return null;
  if (removedCopiesOf(a.stats).length) return null;
  return soleWriters.get(a.mountId) ?? null;
}

/**
 * The checks the long way makes before a sole writer's commit lands on the
 * head, as one statement that fails (division by zero) unless all of them
 * hold, so that nothing behind it in the batch is written. It runs after the
 * volume row lock, so it reads what is true once the lock is held. Row by
 * row what the long way refuses or does otherwise:
 *  - the volume exists, is a vold volume of the hinted org, is not deleted,
 *    and its head is the commit's base;
 *  - the commit id is not recorded yet (a retry answers what it landed);
 *  - the base is a commit of this volume with another image (an unchanged
 *    image is a noop);
 *  - no merge is pending or running (the commit would be queued, not fast);
 *  - the mount is the volume's one live sole writer, on this host, in this
 *    generation, writable, with no sub_path, of the hinted sandbox;
 *  - no other live mount of the volume is a sole writer.
 * Returns the base's index sha, which decides whether the head's file tree
 * changed.
 */
function soleWriterGuard(a: SubmitArgs, h: SoleWriterHint): SQL {
  const vol = a.volumeId, mount = a.mountId!;
  return sql`
    SELECT 1 / (CASE WHEN
      EXISTS (SELECT 1 FROM volumes v WHERE v.id = ${vol} AND v.driver = 'vold' AND v.org_id = ${h.orgId}
                 AND v.deleted_at IS NULL AND v.head_commit_id = ${a.baseCommitId})
      AND NOT EXISTS (SELECT 1 FROM volume_commits WHERE id = ${a.commitId})
      AND EXISTS (SELECT 1 FROM volume_commits b WHERE b.id = ${a.baseCommitId} AND b.volume_id = ${vol} AND b.image_sha <> ${a.imageSha})
      AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs WHERE volume_id = ${vol} AND state IN ('pending', 'running'))
      AND EXISTS (SELECT 1 FROM volume_mounts m
                   WHERE m.id = ${mount} AND m.volume_id = ${vol} AND m.host_id = ${a.hostId} AND m.generation = ${Number(a.generation)}
                     AND m.unmounted_at IS NULL AND (m.mount_path = '/' OR m.exclusive) AND m.sub_path = '' AND NOT m.read_only
                     AND m.sandbox_id = ${h.sandboxId})
      AND NOT EXISTS (SELECT 1 FROM volume_mounts m
                       WHERE m.volume_id = ${vol} AND m.id <> ${mount} AND m.unmounted_at IS NULL AND (m.mount_path = '/' OR m.exclusive))
    THEN 1 ELSE 0 END) AS ok,
    (SELECT index_sha FROM volume_commits WHERE id = ${a.baseCommitId}) AS base_index_sha`;
}

type SaveAfter = { dirtyBytes: number; unsavedSince: string | null; seq: number };

/**
 * A mount row's dirty_seq for a host sample: the generation above the host's
 * save sequence, so a new generation always dates later than the last.
 */
export const dirtySeqOf = (generation: SQL | number, seq: SQL | number): SQL =>
  sql`(${generation})::bigint * 4294967296 + (${seq})::bigint`;

/**
 * The commit's saveAfter onto its mount row, in the submit's transaction: a
 * read of the mount right after a save shows what is left, not the bytes the
 * save took (they read as unsaved until the next beat). Only for the
 * generation and host that made the commit, and never over a later sample.
 */
function saveAfterQuery(a: SubmitArgs): SQL | null {
  const s = a.saveAfter;
  if (!s || !a.mountId || a.generation == null || !a.hostId) return null;
  const seq = dirtySeqOf(Number(a.generation), s.seq);
  return sql`
    UPDATE volume_mounts SET dirty_bytes = ${s.dirtyBytes}, unsaved_since = ${s.unsavedSince}::timestamptz, dirty_seq = ${seq}
     WHERE id = ${a.mountId} AND host_id = ${a.hostId} AND generation = ${Number(a.generation)} AND unmounted_at IS NULL
       AND (dirty_seq IS NULL OR dirty_seq <= ${seq})`;
}

export async function submitCommit(argsIn: SubmitArgs): Promise<SubmitResult> {
  // With `authorize`, completed inside the transaction (its decide).
  let args: SubmitArgs = argsIn;
  let subPath = '';
  let written: CommitRecord | null = null;
  let clamped: { declared: string; used: string } | null = null;
  let droppedCopies = 0;
  let foreignOnly = false;
  let foldersOnly = false;
  let unchanged = false;
  let queuedUnsettled = false; // the side commit's job was queued to run
  // A fast commit whose file index is the head's it replaced: the head it
  // moved from, so the drive mounts that showed it are marked current
  // instead of synced (scheduleDriveSyncSameTree).
  let sameTreeFrom: string | null = null;
  // The host commands this commit finished (SubmitArgs.finish), for their
  // waiters once it commits.
  let finishedRows: HostCommandRow[] = [];
  let finishedIds: string[] = [];
  // Set when the long way found the mount to be its volume's only writer.
  let learned: SoleWriterHint | null = null;
  // Set when an ended single writer's save was kept, not landed (endedSoleWriter).
  let kept: KeptLateSave | null = null;
  // The short way: a sole writer's fast-forward is guarded and written in the
  // batch that would only have read for it, and committed with it. One round
  // trip instead of two. A guard that fails wrote nothing (the batch aborts
  // and rolls back); the long way then decides, and says what is wrong.
  const hint = soleWriterHint(argsIn);
  let shortWay: SubmitResult | null = null;
  if (hint) {
    try {
      shortWay = await pipelinedTransaction(db, async (tx: Tx): Promise<SubmitResult> => {
        const a = argsIn, f = a.hostFlags!, base = a.baseCommitId!;
        const now = new Date();
        const meta = a.meta ?? [];
        const pending = a.pendingBlocks ?? [];
        const next = sql`commit_seq + 1`;
        const sent = await tx.send([
          tx.select({ id: volumes.id }).from(volumes).where(eq(volumes.id, a.volumeId)).limit(1).for('no key update'),
          soleWriterGuard(a, hint),
          tx.insert(volumeCommits).values({
            id: a.commitId, volumeId: a.volumeId, orgId: hint.orgId, baseId: base,
            authorKind: 'sandbox', authorId: hint.sandboxId, sandboxId: hint.sandboxId, mountId: a.mountId!,
            subPath: '', imageSha: a.imageSha, indexSha: a.indexSha, sizeBytes: a.sizeBytes,
            logicalBytes: a.logicalBytes, fileCount: a.fileCount, generation: Number(a.generation),
            stats: statsOf(a.stats, null, null), createdAt: now, metaFlushed: meta.length === 0,
            seq: sql`(SELECT commit_seq + 1 FROM volumes WHERE id = ${a.volumeId})`, onHead: true, kind: a.headKind ?? 'fast', parentId: base,
          }).returning(),
          tx.update(volumes).set({
            headCommitId: a.commitId, commitSeq: next, logicalBytes: a.logicalBytes, fileCount: a.fileCount,
            lastCommitAt: now, updatedAt: now, durableSeq: durableSeqOnAdvance(a.volumeId, next, pending.length > 0),
          }).where(eq(volumes.id, a.volumeId)),
          ...commitMetaQueries(tx, { commitId: a.commitId, volumeId: a.volumeId, orgId: hint.orgId }, meta),
          ...(pending.length ? pendingBlockQueries(tx, { commitId: a.commitId, volumeId: a.volumeId, orgId: hint.orgId, hostId: a.hostId!, l2Node: a.l2Node ?? null, settles: a.stats?.settles_behind === true }, pending, a.pendingNodes) : []),
          ...(a.intentId ? [finishIntentQuery(tx, a.intentId, 'done')] : []),
          sql`
            UPDATE volume_merge_jobs j SET superseded_at = now()
              FROM volume_commits s
             WHERE j.volume_id = ${a.volumeId} AND j.state = 'failed' AND j.superseded_at IS NULL
               AND s.id = j.side_commit_id AND s.mount_id = ${a.mountId} AND s.base_id = ${base}
               AND s.id <> ${a.commitId}`,
          tx.update(volumeMounts).set({ baseCommitId: a.commitId, lastCommitId: a.commitId, lastCommitAt: now, updatedAt: now })
            .where(and(eq(volumeMounts.id, a.mountId!), eq(volumeMounts.volumeId, a.volumeId))),
          ...[saveAfterQuery(a)].filter((q): q is SQL => q != null),
        ], { commit: true });
        written = sent[2]?.[0] ?? null;
        const baseIndexSha = (sent[1]?.[0] as { base_index_sha: string | null } | undefined)?.base_index_sha ?? null;
        // The same files as the head it replaced (see the long way).
        sameTreeFrom = (a.indexSha != null && baseIndexSha === a.indexSha) || (f.unchanged && removedCopiesOf(a.stats).length === 0) ? base : null;
        return { outcome: 'fast', headCommitId: a.commitId, seq: Number(written!.seq), commitId: a.commitId };
      });
    } catch (e) {
      if (!guardFailed(e)) throw e;
      // Not what the hint said: forget it (the long way learns it again if it holds).
      soleWriters.delete(argsIn.mountId!);
      written = null; sameTreeFrom = null;
    }
  }
  const result: SubmitResult = shortWay ?? await pipelinedTransaction(db, async (tx: Tx) => {
    clamped = null; droppedCopies = 0; queuedUnsettled = false; sameTreeFrom = null; learned = null; kept = null; // a retried transaction decides again
    finishedRows = []; finishedIds = [];
    // NO KEY UPDATE, not UPDATE: it still serializes every head mover, but
    // not the FK KEY SHARE each insert of a volume's child row takes. Under
    // FOR UPDATE a transaction holding this commit's mount row and then
    // inserting such a row (a start placing a node replica) deadlocked with
    // it. The create of a single-writer mount takes this lock itself
    // (rootVolume.ts assertSingleWriter), so a commit still waits for it.
    // The lock, and every read the decision below needs, in one round trip:
    // the volume is serialized on this lock, so each round trip spent here is
    // spent by every writer queued behind it. The reads are pipelined behind
    // the lock on the transaction's connection, in the order inOrder gives
    // them: the server runs them in order, each with a snapshot taken once the
    // lock is held, exactly as if each had waited for the one before it. The
    // caller's authority read (args.authorize) goes ahead of the lock, as it
    // did when it was a round trip of its own. The mount's given row (givenOf)
    // goes along on the chance it is needed; a sole writer's commit ignores it.
    const authorize = argsIn.authorize;
    const wantGiven = !!args.mountId;
    // Only the conversion engine writes the hidden block tree while shared.
    // Attribution from the request cannot select this internal author.
    const apiWrite = args.headKind === 'api' && !(args.authorKind === 'system' && args.authorId === 'drive-to-shared');
    const one = (r: any[] | undefined) => r?.[0] ?? null;
    // BEGIN goes ahead of this batch (tx.send), so it is the transaction's
    // first round trip as well as its reads'.
    const sent = await tx.send([
      ...(authorize ? [authorize.read(tx)] : []),
      tx.select().from(volumes).where(eq(volumes.id, args.volumeId)).limit(1).for('no key update'),
      tx.select().from(volumeCommits).where(eq(volumeCommits.id, args.commitId)).limit(1),
      rootMountQuery(tx, args.volumeId),
      ...(args.baseCommitId ? [tx.select().from(volumeCommits).where(eq(volumeCommits.id, args.baseCommitId)).limit(1)] : []),
      tx.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
        .where(and(eq(volumeMergeJobs.volumeId, args.volumeId), inArray(volumeMergeJobs.state, ['pending', 'running']))).limit(1),
      // A separate statement after the volume lock sees a fence that
      // committed while the lock waited, under READ COMMITTED.
      ...(apiWrite ? [tx.select({ frozen: volumeMoveRecovery.frozen }).from(volumeMoveRecovery)
        .where(eq(volumeMoveRecovery.volumeId, args.volumeId)).limit(1)] : []),
      ...(wantGiven ? [givenRowQuery(tx, args.volumeId, args.mountId!)] : []),
    ]);
    const authRows = authorize ? sent.shift()! : null;
    const [lockedP, priorP, rootP] = sent.splice(0, 3);
    const baseP = args.baseCommitId ? sent.shift()! : [];
    const busyP = sent.shift();
    const fenced = apiWrite && one(sent.shift())?.frozen;
    const givenP = sent.shift();
    const givenRead: Promise<GivenRow | null> | undefined = wantGiven ? Promise.resolve(one(givenP)) : undefined;
    const auth = authRows;
    const vol = one(lockedP) as VolumeRecord | null, prior = one(priorP) as CommitRecord | null;
    const root = one(rootP) as SoleWriter | null, base = one(baseP) as CommitRecord | null, busy = one(busyP);
    if (authorize) args = { ...argsIn, ...authorize.decide(auth as any[]), authorize: undefined };
    subPath = args.subPath ?? '';
    // The committing mount's own row, when it was a single writer that has
    // ended: its save is never merged (endedSoleWriter).
    const ended = endedSoleWriter(wantGiven ? one(givenP) as GivenRow | null : null);
    const own = ended ? one(givenP) as GivenRow : null;
    // A root disk is never merged: its commit only moves the head forward, so
    // foreign-only means nothing for it. A drive-mode root disk reported one
    // (its own folders' times), and the side commit it made fenced every
    // later commit. An exclusive mount's is refused below instead.
    const rootDisk = !!root && root.mountPath === '/' && !!args.mountId && root.id === args.mountId;
    foreignOnly = args.foreignOnly === true && !rootDisk && !ended && !(subPath === '' && removedCopiesOf(args.stats).length > 0);
    foldersOnly = foreignOnly && args.foldersOnly === true;
    // A commit that carries removed copies has a change its image cannot show.
    unchanged = args.unchanged === true && removedCopiesOf(args.stats).length === 0;
    if (!vol || vol.driver !== 'vold') throw new VolConflict(404, 'volume_not_found', 'volume not found');
    if (prior) {
      if (prior.volumeId !== vol.id) throw new VolConflict(409, 'conflict', 'commit id belongs to another volume');
      // A commit the gateway built for an API write (headKind 'api',
      // vol/files.ts) is built once. The same id with another image is a
      // second build of it, whose files replaced the recorded ones under that
      // id: it is never answered as the recorded commit. A host's submit
      // keeps the answer it always had.
      if (args.headKind === 'api' && (prior.imageSha !== args.imageSha || (args.indexSha != null && prior.indexSha !== args.indexSha))) {
        throw new VolConflict(409, 'conflict', `commit ${prior.id} is recorded with another image: this submission is a second build of it`, { commit_id: prior.id });
      }
      if (prior.onHead) {
        // The commit is on the head already: whatever fenced it was decided
        // by the try that landed it. Only the caller's authority (authorize,
        // above) is checked again, so only its own commands are named.
        const f = args.finish;
        if (f && args.hostId && args.mountId && finishAnswers(f, prior.id)) {
          finishedRows = await finishedWith(tx, args, f);
          finishedIds = finishedRows.map((r) => r.id);
        }
        return { outcome: 'fast', headCommitId: vol.headCommitId!, seq: Number(prior.seq), commitId: prior.id, record: prior };
      }
      const [job] = await tx.select().from(volumeMergeJobs).where(eq(volumeMergeJobs.sideCommitId, prior.id)).limit(1);
      queuedUnsettled = job?.state !== 'done';
      return { outcome: 'queued', headCommitId: vol.headCommitId!, mergeJobId: job?.id, commitId: prior.id, record: prior };
    }
    if (vol.deletedAt) throw new VolConflict(404, 'volume_not_found', 'volume was deleted');
    if (apiWrite && (vol.fsType !== 'block' || fenced)) {
      throw new VolConflict(503, 'volume_converting', 'the volume is changing storage type; retry the write', { retryable: true, retry_after: 1 });
    }
    if (!ended) checkRootWriter(root, vol, args);
    // A sole writer's commit only ever moves the head forward: it is never a
    // side commit and never merged. A merge still queued from before the
    // writer was mounted (the create refuses that, so this is a race) would
    // make one, as would a foreign-only commit; the commit is refused and
    // retried (5xx: vold keeps the writes and tries again), never queued.
    if (!ended && root?.exclusive && (busy || (args.foreignOnly === true && !rootDisk))) {
      throw new VolConflict(503, 'merge_pending', 'this volume has one writer and a merge is still queued on it; the commit is retried', { retryable: true, retry_after: 5 });
    }
    if (args.requireActiveIntent && args.intentId) {
      const [it] = await tx.select({ state: volumeCommitIntents.state }).from(volumeCommitIntents)
        .where(eq(volumeCommitIntents.id, args.intentId)).limit(1).for('update');
      if (it?.state !== 'active') {
        throw new VolConflict(404, 'not_found', 'upload not found or expired: it was cancelled or has ended');
      }
    }

    if (args.baseCommitId && (!base || base.volumeId !== vol.id)) {
      throw new VolConflict(409, 'conflict', `base commit ${args.baseCommitId} is not a commit of this volume`);
    }
    if (args.baseImageSha && base && base.imageSha !== args.baseImageSha) {
      throw new VolConflict(409, 'base_changed', `base commit ${base.id} got a new image while this write was built (a redaction scrubbed it); retry`, { retryable: true, retry_after: 1 });
    }
    // What the writing mount is known to have been given.
    // A sole writer (root disk, exclusive mount) was fenced above to commit
    // onto the head it holds: like a root disk it has no given set to judge.
    // An ended one is judged by endedSoleWriter instead: it is never merged,
    // so it has no given set either.
    const given = args.mountId && !root && !ended ? await givenOf(tx, vol.id, args.mountId, args.generation, args.hostId, givenRead) : null;
    // Copies the mount removed before any of its commits indexed them, kept
    // only where the mount could have held that version (givenRemovedCopies).
    let removed = removedCopiesOf(args.stats);
    if (removed.length && args.mountId) {
      const f = await givenRemovedCopies(tx, vol.id, args.mountId, given, removed);
      removed = f.kept;
      droppedCopies = f.dropped;
    }
    // A commit naming copies its mount removed carries a change its image
    // cannot show: it is never foreign-only.
    const carries = removed.length > 0;
    foreignOnly = foreignOnly && !carries;
    foldersOnly = foldersOnly && !carries;
    if (args.requireHead && (vol.headCommitId !== args.baseCommitId || busy || subPath !== '')) {
      throw new VolConflict(409, 'head_moved', 'the volume head moved past this commit\'s base', { head_commit_id: vol.headCommitId });
    }
    // A commit that carries removed copies is merged even when its image is
    // the base's, unless head is that base with nothing queued (head lacks
    // the copies then, and nothing on its way can bring them).
    // A sub_path writer's image is the derived image, never equal to the full
    // base image; the gateway reports "nothing changed" by returning the base.
    if (base && args.imageSha === base.imageSha && (args.indexSha === base.indexSha || args.indexSha == null) && subPath === ''
      && !(carries && (vol.headCommitId !== args.baseCommitId || busy))) {
      if (args.intentId) await finishIntent(args.intentId, 'done', tx);
      return { outcome: 'noop', headCommitId: vol.headCommitId!, commitId: base.id, record: base };
    }
    // Without an index only the single writer's fast-forward (checkRootWriter
    // held it to base == head): a side commit is merged, and a merge reads
    // the side's index. After the noop check: an image identical to its base
    // is a noop with or without one.
    // An ended single writer's save is never merged either (endedSoleWriter).
    if (args.indexSha == null && !ended && !(root && args.mountId && root.id === args.mountId && subPath === '' && !busy)) {
      throw new VolConflict(409, 'index_required', 'this commit must carry its file index: only a single-writer mount\'s fast-forward may come without one');
    }
    // The base the merge diffs against: never a head commit this mount was
    // not given (givenBase), or the merge deletes what the mount never saw.
    const judged = await givenBase(tx, vol.id, args.mountId, base, args.generation, given);
    const baseId = judged.clampedFrom ? judged.base!.id : args.baseCommitId;
    if (judged.clampedFrom) clamped = { declared: judged.clampedFrom, used: baseId! };
    const keptWhy = own ? keptLateSave(own, root, vol, busy, args, subPath) : null;

    const now = new Date();
    const meta = args.meta ?? [];
    const pending = args.hostId ? (args.pendingBlocks ?? []) : [];
    const common = {
      id: args.commitId, volumeId: vol.id, orgId: vol.orgId, baseId,
      authorKind: args.authorKind, authorId: args.authorId ?? null, sandboxId: args.sandboxId ?? null, mountId: args.mountId ?? null,
      onBehalfOf: args.onBehalfOf ?? null, message: args.message ?? null,
      subPath, imageSha: args.imageSha, indexSha: args.indexSha, sizeBytes: args.sizeBytes,
      logicalBytes: args.logicalBytes, fileCount: args.fileCount,
      generation: args.mountId && args.generation != null ? Number(args.generation) : null,
      stats: statsOf(args.stats, clamped, droppedCopies ? { removed, dropped: droppedCopies } : null), createdAt: now,
      metaFlushed: meta.length === 0,
    };
    // The commit row first (volume_commit_meta references it), then every
    // other write, all in one round trip with the COMMIT behind them: none of
    // them reads what another writes. They go out in the order pushed.
    const writes: Array<SQL | PromiseLike<unknown>> = [];
    const landed: Array<(rows: any[]) => void> = []; // by write, for each that answers rows
    let out: SubmitResult;
    // A writer on an image smaller than the head (a mount opened before its
    // volume grew, service.ts growOnDemand) is merged onto the head, never
    // fast-forwarded over it: the head would shrink back, and a commit of a
    // writer on the bigger image would then be merged into an image too small
    // for it. A sole writer is never merged; a volume never grows under one.
    const headRow: CommitRecord | null = judged.clampedFrom ? judged.base : base;
    const shrinks = !root && headRow?.id === vol.headCommitId && Number(args.sizeBytes) < Number(headRow.sizeBytes);
    if (!keptWhy && vol.headCommitId === baseId && !busy && subPath === '' && (!foreignOnly || foldersOnly) && !shrinks) {
      const seq = Number(vol.commitSeq) + 1;
      writes.push(tx.insert(volumeCommits).values({
        ...common, seq, onHead: true, kind: args.headKind ?? 'fast', parentId: vol.headCommitId,
      }).returning());
      landed[0] = (r: CommitRecord[]) => { written = r[0] ?? null; };
      writes.push(tx.update(volumes).set({
        headCommitId: args.commitId, commitSeq: seq, logicalBytes: args.logicalBytes, fileCount: args.fileCount,
        lastCommitAt: now, updatedAt: now, durableSeq: durableSeqOnAdvance(vol.id, seq, pending.length > 0),
      }).where(eq(volumes.id, vol.id)));
      out = { outcome: 'fast', headCommitId: args.commitId, seq, commitId: args.commitId };
      // The same files as the head it replaces: its index is that head's,
      // or its delta against that head (its base, unless clamped) is empty.
      if (vol.headCommitId && ((args.indexSha != null && headRow?.id === vol.headCommitId && headRow.indexSha === args.indexSha)
        || (unchanged && !judged.clampedFrom && base?.id === vol.headCommitId))) {
        sameTreeFrom = vol.headCommitId;
      }
      // The host's commands for this commit end with it, after every fence
      // above: their waiters (the API commit route) hear at this commit, not
      // a host round later.
      const f = args.finish;
      if (f && args.hostId && args.mountId && finishAnswers(f, args.commitId)) {
        landed[writes.length] = (rows: HostCommandRow[]) => { finishedRows = rows; finishedIds = rows.map((r) => r.id); };
        writes.push(finishCommands(tx, args, f));
      }
    } else {
      const jobId = newMergeJobId();
      // Settled on the head as it stands only when that head holds every
      // earlier change of this mount: a job of its own still pending,
      // running or parked would land after it, and the settled result
      // (what a tag, fork or restore of this commit resolves to,
      // service.ts restorableCommit) would then lack those writes for good.
      // Behind such a job it queues like any side commit, in order.
      let settled = !keptWhy && (foreignOnly || unchanged);
      if (settled && args.mountId) {
        const [behind] = await tx.execute(sql`
          SELECT 1 FROM volume_merge_jobs j JOIN volume_commits c ON c.id = j.side_commit_id
           WHERE j.volume_id = ${vol.id} AND c.mount_id = ${args.mountId} AND j.side_commit_id <> ${args.commitId}
             AND (j.state IN ('pending', 'running') OR (j.state = 'failed' AND j.superseded_at IS NULL))
           LIMIT 1`) as any[];
        if (behind) settled = false;
      }
      queuedUnsettled = !settled && !keptWhy;
      writes.push(tx.insert(volumeCommits).values({
        ...common, seq: null, onHead: false, kind: args.sideKind ?? 'side', parentId: null,
      }).returning());
      landed[0] = (r: CommitRecord[]) => { written = r[0] ?? null; };
      // A kept late save (endedSoleWriter): its job is given up as it is
      // recorded, as an operator's abandon leaves one. It is never dispatched
      // or retried, it holds back no later single writer, and the host that
      // follows it drops it (hostApi.ts supersededJobAnswer, jobGivenUp): the
      // data is in this side commit, pinned while the job row lives.
      if (keptWhy) kept = { why: keptWhy, generation: args.generation ?? null, head: vol.headCommitId };
      writes.push(tx.insert(volumeMergeJobs).values({
        id: jobId, volumeId: vol.id, sideCommitId: args.commitId, subPath,
        ...(keptWhy ? {
          state: 'failed', supersededAt: now, finishedAt: now,
          error: `not merged: a save of single-writer mount ${args.mountId} came after the mount ended, and ${keptWhy}; abandoned: `
            + `kept as side commit ${args.commitId} (restore, fork or tag it to recover it); a single-writer volume is never merged`,
        } : settled ? { state: 'done', resultCommitId: vol.headCommitId, finishedAt: now } : {}),
      }));
      out = { outcome: 'queued', headCommitId: vol.headCommitId!, mergeJobId: jobId, commitId: args.commitId };
    }
    // Held with the commit, in the same transaction: a commit row never
    // exists without the metadata and pending-block records it depends on.
    writes.push(...commitMetaQueries(tx, { commitId: args.commitId, volumeId: vol.id, orgId: vol.orgId }, meta));
    if (pending.length) {
      writes.push(...pendingBlockQueries(tx, { commitId: args.commitId, volumeId: vol.id, orgId: vol.orgId, hostId: args.hostId!, l2Node: args.l2Node ?? null, settles: args.stats?.settles_behind === true }, pending, args.pendingNodes));
    }
    if (args.intentId) writes.push(finishIntentQuery(tx, args.intentId, 'done'));
    // A mount whose job was parked rebases onto that side commit's own base
    // and commits the same changes again (contract section 18). Once that
    // commit exists the parked job is superseded: its data is on its way to
    // the head again, the alert stops counting it, and an admin retry (which
    // would re-apply stale changes over newer ones) refuses it.
    if (args.mountId && baseId) {
      writes.push(sql`
        UPDATE volume_merge_jobs j SET superseded_at = now()
          FROM volume_commits s
         WHERE j.volume_id = ${vol.id} AND j.state = 'failed' AND j.superseded_at IS NULL
           AND s.id = j.side_commit_id AND s.mount_id = ${args.mountId} AND s.base_id = ${baseId}
           AND s.id <> ${args.commitId}`);
    }
    if (args.mountId) {
      // A save kept aside is not what its mount left the volume at: the row goes on naming that one (gc.ts pinnedCommitIds).
      writes.push(tx.update(volumeMounts).set({ ...(keptWhy ? {} : { baseCommitId: args.commitId }), lastCommitId: args.commitId, lastCommitAt: now, updatedAt: now })
        .where(and(eq(volumeMounts.id, args.mountId), eq(volumeMounts.volumeId, vol.id))));
      const saved = saveAfterQuery(args);
      if (saved) writes.push(saved);
    }
    const answers = await tx.send(writes as Array<SQL | PromiseLike<unknown>>, { commit: true });
    landed.forEach((f, i) => f?.(answers[i]));
    // The mount is its volume's only writer, and this commit went on the head
    // as it moved: its next submit may take the short way.
    if (out.outcome === 'fast' && root && args.mountId && root.id === args.mountId && subPath === '' && args.hostId && args.generation != null && args.sandboxId) {
      learned = { orgId: vol.orgId, sandboxId: args.sandboxId };
    }
    return out;
  });
  const sole = learned as SoleWriterHint | null;
  if (sole && !shortWay && argsIn.mountId) rememberSoleWriter(argsIn.mountId, sole);
  // Committed: wake whatever waits on those commands, as their completion
  // would have (api/hosts.ts notifyCommand, notifySandbox).
  for (const row of finishedRows) {
    notifyCommand(row.id, row);
    if (row.sandboxId) notifySandbox(row.sandboxId);
  }
  if (finishedIds.length) result.commandsFinished = finishedIds;
  if (written && result.record === undefined) result.record = written;
  if (written) void writeCommitJson(written);
  const clampedBase = clamped as { declared: string; used: string } | null;
  if (clampedBase) alertClampedBase(args, clampedBase);
  if (droppedCopies) alertDroppedCopies(args, droppedCopies);
  const keptLate = kept as KeptLateSave | null;
  if (keptLate) alertKeptLateSave(args, keptLate);
  notifyVol(headKey(args.volumeId));
  // Only a commit on the head moves it; a queued one is synced to when its
  // merge lands (completeMerge schedules the syncs then).
  if (result.outcome === 'fast') {
    const from = sameTreeFrom as string | null;
    void (from ? scheduleDriveSyncSameTree(args.volumeId, from, result.headCommitId) : scheduleDriveSync(args.volumeId));
  }
  if (args.mountId) notifyVol(mountKey(args.mountId));
  if (result.outcome === 'queued' && queuedUnsettled) void dispatchMerge(args.volumeId).catch((e) => console.warn(`[vol] merge dispatch ${args.volumeId}: ${e?.message ?? e}`));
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
  onBehalfOf?: OnBehalfOf | null; message?: string | null;
}): Promise<CommitRecord> {
  const now = new Date();
  const seq = Number(vol.commitSeq) + 1;
  const [row] = await tx.insert(volumeCommits).values({
    id: c.id, volumeId: vol.id, orgId: vol.orgId, seq, onHead: true, kind: c.kind, parentId: vol.headCommitId,
    baseId: c.baseId ?? vol.headCommitId, authorKind: c.authorKind, authorId: c.authorId,
    onBehalfOf: c.onBehalfOf ?? null, message: c.message ?? null,
    // '' is refOf's "no index yet" (a fork or restore of a commit whose index
    // has not landed): stored as NULL, never as a sha.
    imageSha: c.ref.imageSha, indexSha: c.ref.indexSha || null, sizeBytes: c.ref.sizeBytes,
    logicalBytes: c.logicalBytes, fileCount: c.fileCount, stats: c.stats ?? {}, createdAt: now,
  }).returning();
  await tx.update(volumes).set({
    headCommitId: c.id, commitSeq: seq, logicalBytes: c.logicalBytes, fileCount: c.fileCount, lastCommitAt: now, updatedAt: now,
    durableSeq: durableSeqOnAdvance(vol.id, seq, false),
  }).where(eq(volumes.id, vol.id));
  return row;
}

// ── commit.json mirror ────────────────────────────────────────────────────

/**
 * Write commit.json and flip s3_written. Failures are left for the reconciler
 * loop. A commit whose inline metadata is not in S3 yet waits: commit.json is
 * what a rebuild from the bucket trusts, so it never names an image.json or
 * index.bin the bucket does not hold. The metadata flush writes it.
 */
export async function writeCommitJson(c: CommitRecord): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  if (c.metaFlushed === false) return false;
  try {
    await putObject(s3, `${commitDir(s3.cfg, c.orgId, c.volumeId, c.id)}commit.json`, commitJson(c as unknown as CommitRow), 'application/json');
    await db.update(volumeCommits).set({ s3Written: true }).where(eq(volumeCommits.id, c.id));
    return true;
  } catch (e: any) {
    console.warn(`[vol] commit.json ${c.id}: ${e?.message ?? e} (the reconciler retries)`);
    return false;
  }
}

/** How long the reconciler waits on one commit.json write before moving to the next row. */
export const COMMIT_JSON_WRITE_DEADLINE_MS = 60_000;

/**
 * Retry commit.json for rows whose write did not land. Also rewrites after a
 * merge set `overwritten_count`. Reads the partial index on s3_written=false
 * (0112) and writes 16 at a time, so a merge storm drains in minutes.
 */
export async function flushPendingCommitJson(limit = 2000): Promise<number> {
  const rows = await db.select().from(volumeCommits)
    .where(and(eq(volumeCommits.s3Written, false), eq(volumeCommits.metaFlushed, true), sql`${volumeCommits.createdAt} < now() - interval '10 seconds'`))
    .orderBy(asc(volumeCommits.createdAt)).limit(limit);
  let n = 0;
  let next = 0;
  // One write that never settles (an S3 call or a statement left hanging by a
  // dropped connection) holds only its own row: the worker moves on after
  // COMMIT_JSON_WRITE_DEADLINE_MS and the next pass retries the row.
  const bounded = (c: CommitRecord) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      writeCommitJson(c),
      new Promise<boolean>((resolve) => { t = setTimeout(() => resolve(false), COMMIT_JSON_WRITE_DEADLINE_MS); }),
    ]).finally(() => clearTimeout(t));
  };
  const worker = async () => { while (next < rows.length) if (await bounded(rows[next++]!)) n++; };
  await Promise.all(Array.from({ length: Math.min(16, rows.length) }, worker));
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
/** A live exclusive mount of the volume (the work volume's one writer), if any. */
async function exclusiveHolder(tx: Tx, volumeId: string): Promise<{ id: string; sandboxId: string } | null> {
  const [m] = await tx.select({ id: volumeMounts.id, sandboxId: volumeMounts.sandboxId }).from(volumeMounts)
    .where(and(eq(volumeMounts.volumeId, volumeId), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt))).limit(1);
  return m ?? null;
}

/**
 * Merge jobs never land under an exclusive mount: its commits only
 * fast-forward the head it holds, so a merge moving the head under it would
 * fence it for good. The create refuses an exclusive mount while any job is
 * queued or parked, so a job here is a race (an admin retry, a merge already
 * running). It is parked as failed instead, nothing lost: its side commit
 * stays, and once the exclusive mount ends an admin retry lands it.
 */
async function parkMergesUnderExclusive(tx: Tx, volumeId: string, holder: { id: string; sandboxId: string }, jobIds: string[]): Promise<void> {
  if (!jobIds.length) return;
  const error = `not merged: volume is mounted exclusively by sandbox ${holder.sandboxId} (mount ${holder.id}); retry once that mount has ended`;
  await tx.update(volumeMergeJobs).set({ state: 'failed', error, commandId: null, finishedAt: new Date(), notBefore: null })
    .where(and(inArray(volumeMergeJobs.id, jobIds), inArray(volumeMergeJobs.state, ['pending', 'running'])));
  console.error(`[vol] ALERT ${jobIds.length} merge job(s) of volume ${volumeId} parked: ${error}`);
  captureMessage('volume merge parked under an exclusive mount', 'warning', {
    alertKey: 'vol_merge_under_exclusive', volumeId, mountId: holder.id, sandboxId: holder.sandboxId, jobs: jobIds.length,
  });
}

export async function dispatchMerge(volumeId: string): Promise<string | null> {
  // The unlocked look first, in one round trip. A batch already running means
  // nothing to do (its hand-off, or its command's failure, dispatches the next
  // batch after it commits), so the volume lock is not taken: every queued
  // commit calls this, and each lock taken here delays the volume's writers.
  const [[volPeek], [head], [running]] = await Promise.all([
    db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1),
    // Nothing to send (or the FIFO head is backing off): skip the gateway pick.
    db.select({ notBefore: volumeMergeJobs.notBefore }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'pending')))
      .orderBy(asc(volumeMergeJobs.seq)).limit(1),
    db.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'running'))).limit(1),
  ]);
  if (!volPeek || volPeek.driver !== 'vold' || volPeek.deletedAt) return null; // a deleted volume's jobs never merge
  if (!head || running) return null;
  if (head.notBefore && new Date(head.notBefore).getTime() > Date.now()) {
    scheduleRedispatch(volumeId, new Date(head.notBefore).getTime());
    return null;
  }
  let gw: { id: string };
  // A merge is a host command the gateway polls for: a failed dial probe does not hold it.
  try { gw = await ensureGateway(volPeek, false); }
  catch (e) {
    if (e instanceof GatewayError) return null; // no gateway right now; the reaper loop retries
    throw e;
  }
  // A fast-acked side commit whose blocks are still only on its writer and
  // L2: give them up to MERGE_PENDING_WAIT_MS to reach S3 (blocksFlushed
  // redispatches the moment they do), then merge anyway and let the gateway
  // read through L2. A gateway the L2 is off for cannot read them there: it
  // waits until they are in S3. Here only the FIFO's first job is asked: one
  // behind it that must wait ends the batch below instead of holding all of it.
  const throughL2 = await hostReadsL2(gw.id);
  const waitUntil = await mergeWaitUntil(volumeId, Date.now(), throughL2);
  if (waitUntil !== null) {
    scheduleRedispatch(volumeId, waitUntil);
    return null;
  }
  if (await hostVolV(gw.id) < VOL_V_INLINE_META) {
    // A gateway from before inline metadata reads commit metadata from S3 only.
    const { flushVolumeMeta } = await import('./meta');
    await flushVolumeMeta(volumeId);
  }
  let hostToWake: string | null = null;
  let retryAt: number | null = null;
  const parked: Array<{ jobId: string; error: string }> = [];
  const commandId = await db.transaction(async (tx: Tx) => {
    // NO KEY UPDATE: the head movers' lock (submitCommit), which child-row inserts do not wait on.
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('no key update');
    if (!vol || !vol.headCommitId || vol.deletedAt) return null; // a deleted volume's jobs end in the reaper
    // Reads under the lock go out together: the volume's writers wait on it.
    const [running, pending, head, waits, holder] = await Promise.all([
      tx.select({ id: volumeMergeJobs.id }).from(volumeMergeJobs)
        .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'running'))).limit(1),
      tx.select().from(volumeMergeJobs)
        .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'pending')))
        .orderBy(asc(volumeMergeJobs.seq)).limit(MERGE_BATCH_MAX),
      commitById(vol.headCommitId, tx),
      pendingBlockWaits(volumeId, Date.now(), tx, throughL2),
      exclusiveHolder(tx, volumeId),
    ]);
    if (running.length) return null;
    if (holder) {
      await parkMergesUnderExclusive(tx, volumeId, holder, pending.map((j: any) => j.id));
      return null;
    }
    const now = Date.now();
    // A job whose blocks are still in flight waits like one backing off: the
    // batch stops short of it, and it heads the next one (blocksFlushed, or
    // this batch's hand-off, dispatches that).
    const pick = selectMergeBatch(pending.map((j: any) => {
      const backoff = j.notBefore ? new Date(j.notBefore).getTime() : null;
      const blocks = waits.get(j.id) ?? null;
      return {
        id: j.id, seq: Number(j.seq), attempts: Number(j.attempts), failures: Number(j.failures),
        notBefore: backoff === null ? blocks : blocks === null ? backoff : Math.max(backoff, blocks),
      };
    }), now);
    if (pick.retryAt !== null) { retryAt = pick.retryAt; return null; }
    const picked = new Set(pick.batch.map((b) => b.id));
    const jobs = pending.filter((j: any) => picked.has(j.id));
    if (!jobs.length) return null;
    if (!head) throw new Error(`volume ${volumeId} head ${vol.headCommitId} has no commit row`);
    const sideIds = jobs.map((j: any) => j.sideCommitId);
    // The side commits, their bases and (drive mode) the head each writing
    // mount last synced to, in one round trip: the later sets are reached
    // through the earlier ones in SQL rather than in a second query.
    const drive = vol.syncMode === 'drive';
    const sideMounts = tx.select({ id: volumeCommits.mountId }).from(volumeCommits).where(inArray(volumeCommits.id, sideIds));
    const [sides, bases, mounts] = await Promise.all([
      tx.select().from(volumeCommits).where(inArray(volumeCommits.id, sideIds)),
      tx.select().from(volumeCommits).where(inArray(volumeCommits.id,
        tx.select({ id: volumeCommits.baseId }).from(volumeCommits).where(inArray(volumeCommits.id, sideIds)))),
      // Each mount row with the commit it names, in one statement. Read in two,
      // a sync that moved the row between them made its given look missing.
      drive
        ? tx.select({ id: volumeMounts.id, mounted: volumeMounts.mountedCommitId, given: volumeCommits })
          .from(volumeMounts).leftJoin(volumeCommits, eq(volumeCommits.id, volumeMounts.mountedCommitId))
          .where(inArray(volumeMounts.id, sideMounts))
        : Promise.resolve([]),
    ]);
    const byId = new Map<string, CommitRecord>(sides.map((s: CommitRecord) => [s.id, s]));
    const baseById = new Map<string, CommitRecord>(bases.map((b: CommitRecord) => [b.id, b]));
    // Drive mode: the head each writing mount last synced to. A mount's side
    // commit can hold a SQLite database the sync gave it that a reader's
    // connection then checkpointed; compared with this version, the gateway
    // sees that no transaction was made and drops it.
    const givenByMount = new Map<string, CommitRecord>();
    // Drive mode: a side whose mount row, or the given that row names, is
    // gone. Its given cannot be read, and merging without it is the unsafe
    // case the purged check below parks.
    const givenLost = new Set<string>();
    if (drive) {
      const rows = mounts as Array<{ id: string; mounted: string | null; given: CommitRecord | null }>;
      for (const m of rows) {
        const c = m.mounted ? m.given ?? undefined : undefined;
        if (c?.imageSha && c.indexSha) givenByMount.set(m.id, c);
        if (m.mounted && !c) givenLost.add(m.id);
      }
      const found = new Set(rows.map((m) => m.id));
      for (const s of sides as CommitRecord[]) {
        if (s.mountId && !found.has(s.mountId)) givenLost.add(s.mountId);
      }
    }
    const own = await ownCommitsOf(tx, volumeId, sides as CommitRecord[]);
    let dirtyBlocks = 0, changedPaths = 0, failures = 0;
    const payloadJobs: any[] = [];
    for (const j of jobs) {
      const side = byId.get(j.sideCommitId);
      const base = side?.baseId ? baseById.get(side.baseId) : undefined;
      const given = side?.mountId ? givenByMount.get(side.mountId) : undefined;
      const lost = !!side?.mountId && givenLost.has(side.mountId);
      if (!side || !base || side.purgedAt || base.purgedAt || given?.purgedAt || lost) {
        // A side commit without a resolvable base cannot be diffed. Park it
        // rather than wedge the FIFO behind it, and say so loudly. A purged
        // one would only fail on the gateway, every attempt, holding the FIFO.
        // Nor is a purged given dropped: without it the gateway applies the
        // sync's copies of a directory or a symlink as the mount's changes.
        const error = !side || !base ? 'side commit or its base is missing'
          : lost ? 'the commit its mount was given is missing'
          : given?.purgedAt ? 'the commit its mount was given was purged' : 'side commit or its base was purged';
        await tx.update(volumeMergeJobs).set({ state: 'failed', error, finishedAt: new Date() })
          .where(eq(volumeMergeJobs.id, j.id));
        parked.push({ jobId: j.id, error });
        continue;
      }
      const mine = own.get(side.id);
      if (mine?.overflow) {
        // Truncated, the commits left out would read as copies and be dropped.
        const error = `resubmitted side commit carries more than ${MAX_OWN_COMMITS} unmerged commits of its mount`;
        await tx.update(volumeMergeJobs).set({ state: 'failed', error, finishedAt: new Date() }).where(eq(volumeMergeJobs.id, j.id));
        parked.push({ jobId: j.id, error });
        continue;
      }
      failures = Math.max(failures, Number(j.failures) || 0);
      dirtyBlocks += mine ? mine.dirtyBlocks : statNum(side.stats, 'dirty_blocks');
      changedPaths += mine ? mine.changedPaths : statNum(side.stats, 'changed_paths');
      const author: JobAuthor = { kind: side.authorKind, id: side.authorId ?? side.sandboxId, mountId: side.mountId };
      // The base is this writer's own earlier side commit (a sub_path mount's
      // second and later commits): its image is the derived subtree, not the
      // whole volume. Said here so the gateway never has to guess from content.
      const baseSide = !base.onHead && !!side.mountId && base.mountId === side.mountId;
      const removed = vol.syncMode === 'drive' ? mine?.removedCopies ?? removedCopiesOf(side.stats) : [];
      const foreignRemoved = vol.syncMode === 'drive' ? mine?.foreignRemoved ?? foreignRemovedOf([side.stats]) : [];
      const ownCommits = mine?.ids ?? [];
      payloadJobs.push({ jobId: j.id, side: refOf(side), base: refOf(base), baseSide, subPath: j.subPath, author, keepBoth: vol.syncMode === 'drive',
        ...(given && given.id !== base.id ? { given: refOf(given) } : {}), ...(removed.length ? { removed } : {}),
        ...(foreignRemoved.length ? { foreignRemoved } : {}),
        ...(ownCommits.length ? { ownCommits } : {}), ...(mine?.resubmitOf ? { resubmitOf: mine.resubmitOf } : {}) });
    }
    if (!payloadJobs.length) return null;
    const newId = newCommitId();
    const cmd = await enqueueHostCommand({
      hostId: gw.id, sandboxId: null, op: 'volume.gateway.merge',
      // allowPartial: a batch about to run past its deadline lands the jobs
      // it applied and hands the rest back (completeMerge requeues them).
      payload: { volumeId, orgId: vol.orgId, head: refOf(head), newCommitId: newId, jobs: payloadJobs, allowUnchanged: true, allowPartial: true },
      visibilityTimeoutS: mergeVisibilityTimeoutS(dirtyBlocks, changedPaths, failures),
    }, tx);
    // Attempts are charged on failure, and only to the job at fault
    // (onMergeCommandFailed), never to every job that rode along.
    await tx.update(volumeMergeJobs).set({ state: 'running', commandId: cmd, notBefore: null })
      .where(inArray(volumeMergeJobs.id, payloadJobs.map((j) => j.jobId)));
    hostToWake = gw.id;
    return cmd;
  });
  for (const p of parked) alertParkedJob(volumeId, p.jobId, p.error);
  if (retryAt !== null) scheduleRedispatch(volumeId, retryAt);
  if (hostToWake) wakeHost(hostToWake);
  return commandId;
}

/**
 * SQL: every commit merge job `j` (an alias of volume_merge_jobs) reads is
 * still there and unpurged: its side commit, its base, and in drive mode the
 * mount row its side was written by (a replica's side has none) and the
 * commit that row says the mount was given. Dispatch parks a job missing one,
 * so such a parked job can never land: it is not retried, and does not hold
 * an exclusive mount off.
 */
export function mergeInputsLive(j: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM volume_commits s
      JOIN volume_commits b ON b.id = s.base_id AND b.purged_at IS NULL
      JOIN volumes v ON v.id = s.volume_id
      LEFT JOIN volume_mounts m ON m.id = s.mount_id
      LEFT JOIN volume_commits g ON g.id = m.mounted_commit_id
     WHERE s.id = ${j}.side_commit_id AND s.purged_at IS NULL
       AND (v.sync_mode IS DISTINCT FROM 'drive' OR s.mount_id IS NULL OR left(s.mount_id, 4) = 'vnr_'
            OR (m.id IS NOT NULL AND (m.mounted_commit_id IS NULL OR (g.id IS NOT NULL AND g.purged_at IS NULL)))))`;
}

/** Most commits one merge job names as its side's own (ownCommitsOf). */
const MAX_OWN_COMMITS = 5000;

/** What ownCommitsOf found for one resubmitted side commit. */
type OwnCommits = {
  /** The side's own commits: its resubmit_of origin first, when not merged. */
  ids: string[];
  /** The origin, when it is in ids: the gateway fails the job without it. */
  resubmitOf?: string;
  /** More unmerged commits than MAX_OWN_COMMITS: the job is parked instead. */
  overflow?: boolean;
  /** The changes the side carries, summed over itself and ids (the merge's size). */
  dirtyBlocks: number; changedPaths: number;
  /** What the side's changes do not show, as the commits it stands for said it (see removedCopiesOf, foreignRemovedOf). */
  removedCopies: Array<{ path: string; vid: string }>; foreignRemoved: string[];
};

/** A commit's stats.resubmit_of, when it is a commit id. */
export function resubmitOf(stats: unknown): string | null {
  const v = stats && typeof stats === 'object' ? (stats as Record<string, unknown>).resubmit_of : undefined;
  return typeof v === 'string' && /^vc_[0-9A-Za-z]{26}$/.test(v) ? v : null;
}

function statNum(stats: unknown, k: string): number {
  const v = stats && typeof stats === 'object' ? Number((stats as Record<string, unknown>)[k]) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * The commits whose versions a resubmitted side commit holds as its own. A
 * mount whose merge job failed resubmits its image under a new id (vold
 * resubmit, stats.resubmit_of naming the first commit that failed); the
 * entries keep the vids of the commits that wrote them, and a merge that knew
 * only the new id read every file as another commit's copy and dropped it,
 * while the job reported done.
 *
 * Own are: the origin, and every commit of the side's mount made from the
 * origin to the side whose versions never reached head (not on head, no merge
 * job done). A commit of the mount that did merge is left out on purpose: its
 * versions are on head already, and taken as the side's own again they would
 * be re-applied against the side's old base, over whatever another writer
 * changed since. Only sides that carry resubmit_of are looked at; any other
 * side's own vid is its commit id. One bounded query per resubmission, oldest
 * first; more than MAX_OWN_COMMITS is reported (overflow), never truncated.
 *
 * The side's stats say nothing else, so what those commits named goes with it. The
 * removals that are not the mount's own come from every commit since the origin,
 * a merged one too: against the origin's base they are the side's changes again.
 * The copies removed before a commit held them come from the own commits alone:
 * a merge has taken the others from head, and a restore may have brought them back.
 * The names of thousands of commits are not sent over under the lock: past a few
 * times what one job may name, the statement says "/".
 */
export async function ownCommitsOf(tx: Tx, volumeId: string, sides: CommitRecord[]): Promise<Map<string, OwnCommits>> {
  const out = new Map<string, OwnCommits>();
  const asked: Array<{ side: CommitRecord; origin: string; upper: string }> = [];
  for (const side of sides) {
    const origin = resubmitOf(side.stats);
    if (!origin || !side.mountId || origin === side.id) continue;
    out.set(side.id, { ids: [], dirtyBlocks: statNum(side.stats, 'dirty_blocks'), changedPaths: statNum(side.stats, 'changed_paths'),
      removedCopies: removedCopiesOf(side.stats), foreignRemoved: foreignRemovedOf([side.stats]) });
    asked.push({ side, origin, upper: new Date(new Date(side.createdAt).getTime() + 1).toISOString() });
  }
  if (!asked.length) return out;
  // Every resubmission in ONE statement: dispatch reads this under the
  // volume's lock, where a round trip per side held the volume's writers up.
  // An origin that is no commit of this mount on this volume joins nothing:
  // the side is judged on its own vid alone (and fails if it has none). The
  // lower bound is the origin's time at millisecond precision, as it was read
  // in JS before.
  const list = (xs: string[]) => sql`string_to_array(${xs.join(',')}::text, ',')`;
  type OwnRow = { side_id: string; id: string; own: boolean; stats: unknown; foreign_removed: unknown };
  const rows = await tx.execute(sql`
    SELECT x.side_id, c.id, c.own, CASE WHEN NOT c.own THEN '{}'::jsonb WHEN jsonb_typeof(c.stats) = 'object' THEN c.stats - 'foreign_removed' ELSE c.stats END AS stats,
           CASE WHEN sum(octet_length((c.stats->'foreign_removed')::text)) OVER
                  (PARTITION BY x.ord ORDER BY c.own DESC, c.created_at, c.id ROWS UNBOUNDED PRECEDING) > ${4 * FOREIGN_REMOVED_BYTES}
                THEN '["/"]'::jsonb ELSE c.stats->'foreign_removed' END AS foreign_removed
      FROM unnest(${list(asked.map((a) => a.side.id))}, ${list(asked.map((a) => a.origin))},
                  ${list(asked.map((a) => a.side.mountId!))}, ${list(asked.map((a) => a.upper))}::timestamptz[])
           WITH ORDINALITY AS x(side_id, origin, mount_id, upper, ord)
      JOIN volume_commits o ON o.id = x.origin AND o.volume_id = ${volumeId} AND o.mount_id = x.mount_id
     CROSS JOIN LATERAL (
       SELECT c.id, c.stats, c.created_at, m.own FROM volume_commits c
        CROSS JOIN LATERAL (SELECT NOT c.on_head
          AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs j WHERE j.side_commit_id = c.id AND j.state = 'done') AS own) m
        WHERE c.volume_id = ${volumeId} AND c.mount_id = x.mount_id AND c.id <> x.side_id
          AND c.created_at >= date_trunc('milliseconds', o.created_at)
          AND c.created_at < x.upper
          AND (m.own OR jsonb_exists(c.stats, 'foreign_removed'))
        ORDER BY m.own DESC, (c.id = x.origin) DESC, c.created_at, c.id
        LIMIT ${MAX_OWN_COMMITS + 1}) c
     ORDER BY x.ord, c.own DESC, (c.id = x.origin) DESC, c.created_at, c.id`) as unknown as OwnRow[];
  const bySide = new Map<string, OwnRow[]>();
  for (const r of rows) {
    const l = bySide.get(r.side_id);
    if (l) l.push(r); else bySide.set(r.side_id, [r]);
  }
  for (const { side, origin } of asked) {
    const res = out.get(side.id)!;
    const all = bySide.get(side.id) ?? [], mine = all.filter((r) => r.own);
    if (mine.length > MAX_OWN_COMMITS) { res.overflow = true; continue; }
    // Cut short, the list may lack a name: then none of the removals counts.
    res.foreignRemoved = all.length > MAX_OWN_COMMITS ? ['/'] : foreignRemovedOf([side.stats, ...all]);
    res.removedCopies = [...res.removedCopies, ...mine.flatMap((r) => removedCopiesOf(r.stats))].slice(0, REMOVED_COPIES_MAX);
    for (const r of mine) {
      res.ids.push(r.id);
      res.dirtyBlocks += statNum(r.stats, 'dirty_blocks');
      res.changedPaths += statNum(r.stats, 'changed_paths');
    }
    if (res.ids[0] === origin) res.resubmitOf = origin;
  }
  return out;
}

/**
 * A merge reported done a resubmitted side commit while skipping some of its
 * writes as other commits' copies. That is right for versions a later merge
 * of the mount already landed, and the exact signature of a resubmission
 * merged without its own versions: alert, so it is looked at.
 */
async function alertForeignSkipped(body: MergeCompleteBody): Promise<void> {
  const hit = body.jobs.filter((j) => Number(j.foreignSkipped) > 0);
  if (!hit.length) return;
  const rows = await db.select({ jobId: volumeMergeJobs.id, volumeId: volumeMergeJobs.volumeId, sideCommitId: volumeMergeJobs.sideCommitId,
    stats: volumeCommits.stats }).from(volumeMergeJobs)
    .innerJoin(volumeCommits, eq(volumeCommits.id, volumeMergeJobs.sideCommitId))
    .where(inArray(volumeMergeJobs.id, hit.map((j) => j.jobId)));
  for (const r of rows) {
    const origin = resubmitOf(r.stats);
    if (!origin) continue;
    const n = Number(hit.find((j) => j.jobId === r.jobId)?.foreignSkipped ?? 0);
    console.error(`[vol] ALERT merge job ${r.jobId} of ${r.volumeId} merged resubmission ${r.sideCommitId} (of ${origin}) `
      + `skipping ${n} of its writes as other commits' copies; check head holds them`);
    captureMessage('volume merge skipped writes of a resubmitted side commit', 'warning', {
      alertKey: 'vol_merge_resubmit_foreign_skipped', volumeId: r.volumeId, jobId: r.jobId, commitId: r.sideCommitId, resubmitOf: origin, foreignSkipped: n,
    });
  }
}

/** The stats a commit is stored with: the host's, plus what submitCommit decided against its word. */
function statsOf(stats: Record<string, unknown> | null | undefined, clamped: { declared: string } | null,
  copies: { removed: Array<{ path: string; vid: string }>; dropped: number } | null): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(stats ?? {}) };
  if (clamped) out.declared_base_id = clamped.declared;
  if (copies) {
    out.removed_copies = copies.removed;
    out.removed_copies_dropped = copies.dropped;
  }
  return out;
}

/**
 * A mount's commit named removed copies of versions it was never given
 * (givenRemovedCopies). They were dropped, so the files stay; the claim says
 * some part of the system thinks the mount held files it did not.
 */
function alertDroppedCopies(args: Pick<SubmitArgs, 'volumeId' | 'mountId' | 'commitId'>, dropped: number): void {
  console.error(`[vol] ALERT commit ${args.commitId} of mount ${args.mountId} on ${args.volumeId} named ${dropped} removed copies `
    + `of versions the mount was never given; dropped, so those files stay on the head`);
  captureMessage('volume commit named removed copies its mount was never given', 'warning', {
    alertKey: 'vol_commit_removed_copies_not_given', volumeId: args.volumeId, mountId: args.mountId ?? null, commitId: args.commitId, dropped,
  });
}

/** Why and where an ended single writer's save was kept (endedSoleWriter). */
type KeptLateSave = { why: string; generation: number | null; head: string | null };

/**
 * A save of an ended single writer was kept as a side commit instead of
 * landing (endedSoleWriter). Nothing is lost and nothing merged, but the
 * data sits off the head: alert with the commit id, which is how it is
 * recovered (restore, fork or tag it).
 */
function alertKeptLateSave(args: Pick<SubmitArgs, 'volumeId' | 'mountId' | 'commitId' | 'hostId'>, k: KeptLateSave): void {
  console.error(`[vol] ALERT volume ${args.volumeId}: a save of single-writer mount ${args.mountId} (generation ${k.generation ?? 'unknown'}, `
    + `host ${args.hostId ?? 'unknown'}) came after the mount ended, and ${k.why}: kept as side commit ${args.commitId}, not merged; the head stays ${k.head}`);
  captureMessage('volume late save of an ended single writer kept, not merged', 'warning', {
    alertKey: 'vol_late_save_kept', volumeId: args.volumeId, mountId: args.mountId, commitId: args.commitId,
    hostId: args.hostId ?? null, generation: k.generation, headCommitId: k.head, why: k.why,
  });
}

/**
 * A mount named a base it was never given (givenBase). Its data is safe (the
 * merge diffs against what it was given), but the claim says some part of
 * the system thinks the mount holds files it does not: alert, so it is found.
 */
function alertClampedBase(args: Pick<SubmitArgs, 'volumeId' | 'mountId' | 'commitId'>, c: { declared: string; used: string }): void {
  console.error(`[vol] ALERT commit ${args.commitId} of mount ${args.mountId} on ${args.volumeId} named base ${c.declared}, `
    + `newer than anything the mount was given; merged against ${c.used} instead so nothing the mount never saw is deleted`);
  captureMessage('volume commit named a base its mount was never given', 'warning', {
    alertKey: 'vol_commit_base_not_given', volumeId: args.volumeId, mountId: args.mountId ?? null, commitId: args.commitId,
    declaredBaseId: c.declared, usedBaseId: c.used,
  });
}

/** A parked job is committed data that is not on the head: page on it, never just log. */
function alertParkedJob(volumeId: string, jobId: string, error: string): void {
  // A job parked on a purged commit cannot be retried (retryFailedMergeJob).
  const retry = error.endsWith(' purged') || error.endsWith(' missing') ? '' : `POST /internal/admin/vol/merge-jobs/${jobId}/retry requeues it, `;
  console.error(`[vol] ALERT merge job ${jobId} of ${volumeId} parked as failed: ${error}. Its side commit stays pinned; `
    + `the writing mount reports unflushed and resubmits, ${retry}`
    + `and POST /internal/admin/vol/merge-jobs/${jobId}/abandon gives it up.`);
  captureMessage('volume merge job parked as failed', 'error', { alertKey: 'vol_merge_job_failed', volumeId, jobId, error });
}

// One pending timer per volume: a job backing off is redispatched when its
// backoff ends. The minute reaper covers a CP that restarted meanwhile, and
// dispatchMerge itself refuses anything early, so a stray timer is harmless.
const redispatchTimers = new Map<string, { at: number; t: ReturnType<typeof setTimeout> }>();
function scheduleRedispatch(volumeId: string, at: number): void {
  const cur = redispatchTimers.get(volumeId);
  if (cur && cur.at <= at) return;
  if (cur) clearTimeout(cur.t);
  const t = setTimeout(() => {
    redispatchTimers.delete(volumeId);
    void dispatchMerge(volumeId).catch((e) => console.warn(`[vol] merge dispatch ${volumeId}: ${e?.message ?? e}`));
  }, Math.max(0, at - Date.now()) + 50);
  (t as any).unref?.();
  redispatchTimers.set(volumeId, { at, t });
}

type MergeCompleteBody = {
  commandId: string; headCommitId: string; commitId: string;
  imageSha: string; indexSha: string; sizeBytes: number; logicalBytes: number; fileCount: number;
  jobs: Array<{ jobId: string; overwritten?: Array<{ path: string; reason: string }>; skipped?: Array<{ path: string; reason: string }>;
    /** Writes not applied as other commits' copies (gateway JobResult.ForeignSkipped). */
    foreignSkipped?: number }>;
  stats?: Record<string, unknown>;
  /** No job changed head: the refs are head's and no commit was written. */
  unchanged?: boolean;
};

/**
 * The on_behalf_of and message a merge commit carries: the pair its side
 * commits carry when every one of them carries the same pair, else none
 * (null, null). A write that lost the race to head lands through a merge,
 * and history lists head commits: with one side commit (or several written
 * for the same party and reason), head shows who and why. Each side commit
 * keeps its own pair either way (GET /commits?include_side=true).
 */
export async function mergedAttribution(tx: Tx, sideCommitIds: string[]): Promise<Attribution> {
  const none: Attribution = { onBehalfOf: null, message: null };
  if (!sideCommitIds.length) return none;
  const rows = await tx.select({ onBehalfOf: volumeCommits.onBehalfOf, message: volumeCommits.message }).from(volumeCommits)
    .where(inArray(volumeCommits.id, sideCommitIds));
  if (rows.length !== new Set(sideCommitIds).size) return none;
  const key = (r: { onBehalfOf: OnBehalfOf | null; message: string | null }) =>
    JSON.stringify([r.onBehalfOf?.kind ?? null, r.onBehalfOf?.id ?? null, r.onBehalfOf?.label ?? null, r.message ?? null]);
  const first = rows[0]!;
  if (rows.some((r: typeof first) => key(r) !== key(first))) return none;
  return { onBehalfOf: first.onBehalfOf ?? null, message: first.message ?? null };
}

/**
 * The merge actor's hand-off (contract section 6, "Merge handoff"). The head it
 * merged onto must still be the head: anything else means a fast commit landed
 * while it ran, so its jobs go back to pending and the next batch re-merges
 * onto the new head. Idempotent on the merged commit id.
 */
export async function completeMerge(hostId: string, body: MergeCompleteBody): Promise<{ headCommitId: string; seq: number }> {
  let written: CommitRecord | null = null;
  let volumeId = '';
  const jobSide = new Map<string, string>(); // job id -> side commit id
  const res = await db.transaction(async (tx: Tx) => {
    const jobIds = body.jobs.map((j) => j.jobId);
    if (!jobIds.length) throw new VolConflict(400, 'bad_request', 'merge completion names no jobs');
    const jobs = await tx.select().from(volumeMergeJobs).where(inArray(volumeMergeJobs.id, jobIds));
    if (jobs.length !== jobIds.length) throw new VolConflict(404, 'not_found', 'unknown merge job');
    volumeId = jobs[0].volumeId;
    jobSide.clear();
    for (const j of jobs) jobSide.set(j.id, j.sideCommitId);
    if (jobs.some((j: any) => j.volumeId !== volumeId)) throw new VolConflict(400, 'bad_request', 'merge jobs span volumes');
    // NO KEY UPDATE: the head movers' lock (submitCommit), which child-row
    // inserts do not wait on. markSubCurrent below updates mount rows under it.
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('no key update');
    if (!vol) throw new VolConflict(404, 'volume_not_found', 'volume not found');
    if (vol.gatewayHostId !== hostId) throw new VolConflict(403, 'forbidden', 'this host is not the volume gateway');

    const prior = await commitById(body.commitId, tx);
    if (prior) {
      if (prior.volumeId !== volumeId || !prior.onHead) throw new VolConflict(409, 'conflict', 'merged commit id already used');
      return { headCommitId: vol.headCommitId!, seq: Number(prior.seq), moved: false };
    }
    if (body.unchanged && jobs.every((j: any) => j.state === 'done' && j.commandId === body.commandId)) {
      return { headCommitId: vol.headCommitId!, seq: Number(vol.commitSeq), moved: false, unchanged: true }; // a rerun
    }
    if (jobs.some((j: any) => j.commandId !== body.commandId || j.state !== 'running')) {
      throw new VolConflict(409, 'conflict', 'merge jobs are not running under this command');
    }
    // A partial hand-off names the batch's first jobs only: the gateway
    // stopped before the rest to land these inside its deadline. The rest go
    // straight back to the FIFO, uncharged (they head the next batch).
    await requeueLeftOut(tx, body.commandId, jobIds);
    // A merge that ran while an exclusive mount took the volume never lands.
    const holder = body.unchanged ? null : await exclusiveHolder(tx, volumeId);
    if (holder) {
      await parkMergesUnderExclusive(tx, volumeId, holder, jobIds);
      return { headCommitId: vol.headCommitId!, seq: Number(vol.commitSeq), moved: false, unchanged: true };
    }
    if (vol.headCommitId !== body.headCommitId) {
      // Requeue inside this transaction and report the conflict after it
      // commits: a throw here would roll the requeue back with it.
      await tx.update(volumeMergeJobs).set({ state: 'pending', commandId: null }).where(inArray(volumeMergeJobs.id, jobIds));
      return { headCommitId: vol.headCommitId!, seq: Number(vol.commitSeq), moved: true };
    }
    const now = new Date();
    if (body.unchanged) {
      // Nothing to fold in: the jobs are done on the head as it is, and head
      // stays, so no drive mount is sent a sync (each would commit and merge
      // again) for a change that is not there.
      const [h] = await tx.select({ imageSha: volumeCommits.imageSha, indexSha: volumeCommits.indexSha }).from(volumeCommits)
        .where(eq(volumeCommits.id, vol.headCommitId!)).limit(1);
      if (!h || h.imageSha !== body.imageSha || h.indexSha !== body.indexSha) {
        throw new VolConflict(400, 'bad_request', 'an unchanged merge must report the head it merged onto');
      }
      await Promise.all(settleJobs(tx, jobs, body.jobs, vol.headCommitId!, now));
      return { headCommitId: vol.headCommitId!, seq: Number(vol.commitSeq), moved: false, unchanged: true };
    }
    const seq = Number(vol.commitSeq) + 1;
    // A merge whose file index is the head's it lands on changed no file
    // (only versions or folder times moved): the drive mounts that showed
    // that head show this one, and are not sent a sync for it.
    const [prev] = await tx.select({ indexSha: volumeCommits.indexSha }).from(volumeCommits)
      .where(eq(volumeCommits.id, vol.headCommitId!)).limit(1);
    const sameTree = !!prev && prev.indexSha === body.indexSha;
    const ordered = [...jobs].sort((a: any, b: any) => Number(a.seq) - Number(b.seq));
    const said = await mergedAttribution(tx, ordered.map((j: any) => j.sideCommitId));
    [written] = await tx.insert(volumeCommits).values({
      id: body.commitId, volumeId, orgId: vol.orgId, seq, onHead: true, kind: 'merge', parentId: vol.headCommitId,
      baseId: vol.headCommitId, mergedFrom: ordered.map((j: any) => j.sideCommitId), authorKind: 'system', authorId: null,
      onBehalfOf: said.onBehalfOf, message: said.message,
      imageSha: body.imageSha, indexSha: body.indexSha, sizeBytes: body.sizeBytes,
      logicalBytes: body.logicalBytes, fileCount: body.fileCount, stats: body.stats ?? {}, createdAt: now,
    }).returning();
    // Drive mode: what the batch changed and who wrote it, for the mounts it
    // did not reach or whose own change it was: every job still running
    // under the command (a partial hand-off's left-out jobs were requeued
    // above). A sub_path job only ever writes under its sub_path (the
    // gateway refuses any change that leaves it), so the batch's subtrees
    // are the whole change. A job whose result names a path it did not
    // take as written (a conflict copy, an overwrite, a skip) left head
    // different from what its own mount holds.
    const results = new Map(body.jobs.map((j) => [j.jobId, j]));
    const changed = vol.syncMode === 'drive'
      ? (await tx.select({ id: volumeMergeJobs.id, subPath: volumeMergeJobs.subPath, mountId: volumeCommits.mountId }).from(volumeMergeJobs)
        .leftJoin(volumeCommits, eq(volumeCommits.id, volumeMergeJobs.sideCommitId))
        .where(eq(volumeMergeJobs.commandId, body.commandId))).map((j: { id: string; subPath: string; mountId: string | null }) => {
          const r = results.get(j.id);
          const clean = !!r && !r.overwritten?.length && !r.skipped?.length && !r.foreignSkipped;
          return { subPath: j.subPath, mountId: j.mountId, clean };
        })
      : [];
    // The merged commit first (the rows below reference it), then the rest in one round trip.
    const [, current] = await Promise.all([
      Promise.all([
        ...settleJobs(tx, jobs, body.jobs, body.commitId, now),
        tx.update(volumes).set({
          headCommitId: body.commitId, commitSeq: seq, logicalBytes: body.logicalBytes, fileCount: body.fileCount,
          lastCommitAt: now, updatedAt: now, durableSeq: durableSeqOnAdvance(volumeId, seq, false),
        }).where(eq(volumes.id, volumeId)),
      ]),
      markSubCurrent(tx, volumeId, vol.headCommitId!, body.commitId, changed),
    ]);
    return { headCommitId: body.commitId, seq, moved: false, current, sameTreeFrom: sameTree ? vol.headCommitId! : null };
  });
  if (written) void writeCommitJson(written);
  if (!res.moved) void alertForeignSkipped(body).catch((e) => console.warn(`[vol] merge foreign-skipped check ${volumeId}: ${e?.message ?? e}`));
  if (!res.moved) noteConflictCopies(volumeId, body, jobSide);
  notifyVol(headKey(volumeId));
  // A mount marked current shows the new head now: a handoff wait on it ends.
  if ('current' in res && res.current) notifyVol(appliedKey(volumeId));
  // The mounts whose jobs these were were held back from syncs while the
  // jobs ran (driveSync.ts enqueueStale): they are sent theirs now, after
  // the volume's own fan-out (head stays when the merge changed nothing).
  const sides = res.moved ? [] : body.jobs.map((j) => jobSide.get(j.jobId)).filter((id): id is string => !!id);
  const fanOut = 'unchanged' in res && res.unchanged ? Promise.resolve(0)
    : 'sameTreeFrom' in res && res.sameTreeFrom ? scheduleDriveSyncSameTree(volumeId, res.sameTreeFrom, res.headCommitId)
      : scheduleDriveSync(volumeId);
  void fanOut.then(() => scheduleSideCommitsSync(volumeId, sides));
  void dispatchMerge(volumeId).catch((e) => console.warn(`[vol] merge dispatch ${volumeId}: ${e?.message ?? e}`));
  if (res.moved) {
    throw new VolConflict(409, 'conflict', 'the head moved while the merge ran; the jobs were requeued', { head_commit_id: res.headCommitId });
  }
  return { headCommitId: res.headCommitId, seq: res.seq };
}

let conflictCopiesMade = 0;

/**
 * A drive merge keeps every version a conflict displaces as a conflict copy
 * beside the file (volimg/merge.go), so a file several mounts keep
 * rewriting gains one per conflicting merge. Each landed copy is a log line
 * and counts in platinum_vol_conflict_copies_total, so that growth shows.
 */
function noteConflictCopies(volumeId: string, body: MergeCompleteBody, jobSide: Map<string, string>): void {
  for (const j of body.jobs) {
    for (const o of j.overwritten ?? []) {
      if (o?.reason !== 'conflict_copy') continue;
      conflictCopiesMade++;
      console.log(`[vol] conflict copy ${volumeId} ${o.path} (job ${j.jobId}, side commit ${jobSide.get(j.jobId) ?? 'unknown'})`);
    }
  }
}

/** Prometheus lines for /metrics. */
export function conflictCopyMetricsLines(): string[] {
  return [
    `# HELP platinum_vol_conflict_copies_total Conflict copies the drive merges this process landed made, since it started (one per displaced version).`,
    `# TYPE platinum_vol_conflict_copies_total counter`,
    `platinum_vol_conflict_copies_total ${conflictCopiesMade}`,
  ];
}

/** Put the jobs of a merge command its hand-off did not name back in the FIFO. */
function requeueLeftOut(tx: Tx, commandId: string, named: string[]): PromiseLike<unknown> {
  return tx.update(volumeMergeJobs).set({ state: 'pending', commandId: null, notBefore: null })
    .where(and(eq(volumeMergeJobs.commandId, commandId), eq(volumeMergeJobs.state, 'running'), notInArray(volumeMergeJobs.id, named)));
}

/** Mark each merged job done on `resultCommitId` and record its side commit's overwritten paths. */
function settleJobs(tx: Tx, jobs: any[], done: MergeCompleteBody['jobs'], resultCommitId: string, now: Date): Array<PromiseLike<unknown>> {
  return done.flatMap((j) => {
    const job = jobs.find((x: any) => x.id === j.jobId)!;
    const overwritten = [...(j.overwritten ?? []), ...(j.skipped ?? [])];
    return [
      tx.update(volumeMergeJobs).set({ state: 'done', resultCommitId, finishedAt: now, error: null })
        .where(eq(volumeMergeJobs.id, j.jobId)),
      tx.update(volumeCommits).set({
        overwritten: overwritten.slice(0, OVERWRITTEN_CAP), overwrittenCount: overwritten.length, s3Written: false,
      }).where(eq(volumeCommits.id, job.sideCommitId)),
    ];
  });
}

/**
 * A merge command reached a terminal state without a hand-off (the host failed
 * it, the reaper timed it out, or its gateway host was lost). Only the job the
 * gateway blamed is charged an attempt (mergeQueue.ts); an outage charges no
 * one. Every job backs off before its retry, and a job blamed
 * MERGE_MAX_ATTEMPTS times is parked as failed: its side commit stays pinned,
 * the writing mount's AwaitHead sees `failed` and resubmits, and an alert
 * fires. The FIFO then moves on instead of wedging behind it.
 */
export async function onMergeCommandFailed(commandId: string, error: string | null, result?: unknown): Promise<void> {
  const jobs = await db.select().from(volumeMergeJobs)
    .where(and(eq(volumeMergeJobs.commandId, commandId), eq(volumeMergeJobs.state, 'running')))
    .orderBy(asc(volumeMergeJobs.seq));
  if (!jobs.length) return;
  const now = new Date();
  const msg = error ?? 'merge failed';
  // A commit whose stored index.bin is not the one its row names fails every
  // merge that reads it, whichever job is blamed (vol/indexRepair.ts). Once
  // repaired, the jobs go back without charging one.
  const { repairMismatchedIndexes } = await import('./indexRepair');
  const failure = await repairMismatchedIndexes(error) ? { failedJobId: null, transient: true } : classifyMergeFailure(error, result);
  if ('deadline' in failure && failure.deadline) {
    const [cmd] = await db.select({ vis: hostCommands.visibilityTimeoutS }).from(hostCommands).where(eq(hostCommands.id, commandId));
    failure.atCap = Number(cmd?.vis) >= MERGE_VISIBILITY_MAX_S;
  }
  const plan = planMergeFailure(jobs.map((j) => ({ id: j.id, seq: Number(j.seq), attempts: Number(j.attempts), failures: Number(j.failures) })),
    failure, msg, now.getTime());
  const volumeId = jobs[0]!.volumeId;
  for (const u of plan) {
    const set = u.state === 'failed'
      ? { state: 'failed', attempts: u.attempts, failures: u.failures, error: u.error, finishedAt: now, commandId: null }
      : { state: 'pending', attempts: u.attempts, failures: u.failures, error: u.error, commandId: null,
          notBefore: u.notBefore === null ? null : new Date(u.notBefore) };
    const done = await db.update(volumeMergeJobs).set(set)
      .where(and(eq(volumeMergeJobs.id, u.id), eq(volumeMergeJobs.state, 'running'), eq(volumeMergeJobs.commandId, commandId)))
      .returning({ id: volumeMergeJobs.id });
    if (u.state === 'failed' && done.length) alertParkedJob(volumeId, u.id, u.error);
  }
  notifyVol(headKey(volumeId));
  await dispatchMerge(volumeId).catch((e) => console.warn(`[vol] merge dispatch ${volumeId}: ${e?.message ?? e}`));
}

/**
 * Put a parked job back in the FIFO (admin). Its attempts start over, and it
 * keeps its seq: it goes ahead of every job still pending and merges onto the
 * head as it is now, so the files it changed overwrite whatever newer
 * versions landed since it was parked. A job its mount already committed
 * again (superseded) is refused: re-applying it could only bring old bytes back.
 */
export async function retryFailedMergeJob(jobId: string): Promise<'ok' | 'not_found' | 'superseded' | 'exclusive' | 'purged'> {
  // Never under an exclusive mount: the merge would move the head its one
  // writer holds (parkMergesUnderExclusive).
  const [job0] = await db.execute(sql`
    SELECT j.volume_id, ${mergeInputsLive(sql`j`)} AS live FROM volume_merge_jobs j WHERE j.id = ${jobId}`) as Array<{ volume_id: string; live: boolean }>;
  if (job0 && await exclusiveHolder(db, job0.volume_id)) return 'exclusive';
  // A side commit, base or given already purged or gone would only park it again.
  if (job0 && !job0.live) return 'purged';
  // Parked on a commit whose stored index is not its recorded one: repaired
  // first, or it would only park again (vol/indexRepair.ts).
  const [parked] = await db.select({ error: volumeMergeJobs.error }).from(volumeMergeJobs).where(eq(volumeMergeJobs.id, jobId)).limit(1);
  if (parked?.error) await (await import('./indexRepair')).repairMismatchedIndexes(parked.error);
  const rows = await db.update(volumeMergeJobs)
    .set({ state: 'pending', attempts: 0, failures: 0, notBefore: null, error: null, finishedAt: null, commandId: null })
    .where(and(eq(volumeMergeJobs.id, jobId), eq(volumeMergeJobs.state, 'failed'), isNull(volumeMergeJobs.supersededAt)))
    .returning({ volumeId: volumeMergeJobs.volumeId });
  if (!rows.length) {
    const [job] = await db.select({ state: volumeMergeJobs.state, supersededAt: volumeMergeJobs.supersededAt })
      .from(volumeMergeJobs).where(eq(volumeMergeJobs.id, jobId)).limit(1);
    return job?.state === 'failed' && job.supersededAt ? 'superseded' : 'not_found';
  }
  void dispatchMerge(rows[0]!.volumeId).catch((e) => console.warn(`[vol] merge dispatch ${rows[0]!.volumeId}: ${e?.message ?? e}`));
  return 'ok';
}

/**
 * Give up a parked job (admin): it is marked superseded, so it stops paging,
 * no longer blocks an exclusive mount (assertNothingMovesHead) and is never
 * retried. Its side commit stays pinned for ROW_EOL_DAYS from now, while the
 * row lives: a restore, fork or tag of it in that time keeps its data.
 */
export async function abandonFailedMergeJob(jobId: string, reason: string): Promise<{ volumeId: string; sideCommitId: string } | 'not_found' | 'superseded'> {
  const rows = await db.update(volumeMergeJobs)
    .set({ supersededAt: new Date(), finishedAt: new Date(), error: sql`COALESCE(${volumeMergeJobs.error}, 'parked') || ${`; abandoned: ${reason}`}` })
    .where(and(eq(volumeMergeJobs.id, jobId), eq(volumeMergeJobs.state, 'failed'), isNull(volumeMergeJobs.supersededAt)))
    .returning({ volumeId: volumeMergeJobs.volumeId, sideCommitId: volumeMergeJobs.sideCommitId });
  if (!rows.length) {
    const [job] = await db.select({ state: volumeMergeJobs.state, supersededAt: volumeMergeJobs.supersededAt })
      .from(volumeMergeJobs).where(eq(volumeMergeJobs.id, jobId)).limit(1);
    return job?.state === 'failed' && job.supersededAt ? 'superseded' : 'not_found';
  }
  notifyVol(headKey(rows[0]!.volumeId));
  return rows[0]!;
}

/**
 * Where a volume's writes are stuck (admin). Every API write and every mount
 * commit queues behind the volume's merge FIFO while it holds a job, and a
 * detach waits for its final commit's merge, so a wedged head job shows up as
 * writes that time out and detaches left `unmounting`. This answers which job
 * is at the head, how often it failed, how long it still backs off, and what
 * command (and host) holds it; plus the open intents and the mounts in a
 * transition.
 */
export async function mergeQueueReport(volumeId: string) {
  const [vol] = await db.select({ id: volumes.id, head: volumes.headCommitId, seq: volumes.commitSeq, gateway: volumes.gatewayHostId, syncMode: volumes.syncMode })
    .from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  if (!vol) return null;
  const jobs = await db.execute(sql`
    SELECT j.id, j.seq, j.state, j.side_commit_id, j.sub_path, j.attempts, j.failures, j.not_before, j.error, j.created_at,
           j.command_id, c.status AS command_status, c.host_id AS command_host, c.created_at AS command_created_at,
           c.picked_at AS command_picked_at, s.mount_id, s.base_id, s.author_kind, s.kind AS side_kind
      FROM volume_merge_jobs j
      JOIN volume_commits s ON s.id = j.side_commit_id
      LEFT JOIN host_commands c ON c.id = j.command_id
     WHERE j.volume_id = ${volumeId} AND (j.state IN ('pending', 'running') OR (j.state = 'failed' AND j.superseded_at IS NULL))
     ORDER BY j.seq LIMIT 200
  `) as any[];
  const intents = await db.execute(sql`
    SELECT id, host_id, mount_id, commit_id, upload_id, created_at, lease_expires_at FROM volume_commit_intents
     WHERE volume_id = ${volumeId} AND state = 'active' ORDER BY created_at LIMIT 50
  `) as any[];
  const mounts = await db.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id, m.state, m.generation, m.mounted_commit_id, m.base_commit_id, m.last_commit_id,
           m.error, m.updated_at, m.command_id, c.op AS command_op, c.status AS command_status, c.created_at AS command_created_at
      FROM volume_mounts m LEFT JOIN host_commands c ON c.id = m.command_id
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL ORDER BY m.updated_at DESC LIMIT 100
  `) as any[];
  const now = Date.now();
  const head = jobs.find((j: any) => j.state === 'pending' || j.state === 'running') ?? null;
  return {
    volume_id: vol.id, head_commit_id: vol.head, commit_seq: Number(vol.seq), gateway_host_id: vol.gateway, sync_mode: vol.syncMode,
    queue: {
      pending: jobs.filter((j: any) => j.state === 'pending').length,
      running: jobs.filter((j: any) => j.state === 'running').length,
      parked: jobs.filter((j: any) => j.state === 'failed').length,
      head_job_id: head?.id ?? null,
      head_backoff_ms: head?.not_before ? Math.max(0, new Date(head.not_before).getTime() - now) : 0,
    },
    jobs: jobs.map((j: any) => ({
      id: j.id, seq: Number(j.seq), state: j.state, side_commit_id: j.side_commit_id, base_commit_id: j.base_id, mount_id: j.mount_id,
      author_kind: j.author_kind, sub_path: j.sub_path, attempts: Number(j.attempts), failures: Number(j.failures),
      not_before: j.not_before, error: j.error, created_at: j.created_at,
      command: j.command_id ? { id: j.command_id, status: j.command_status, host_id: j.command_host, created_at: j.command_created_at, picked_at: j.command_picked_at } : null,
    })),
    intents, mounts,
  };
}

/**
 * Run the volume's merge FIFO now (admin): every pending job's backoff is
 * lifted (its attempts and failures stay, so a job at fault still parks) and
 * the next batch is dispatched. A running batch is left alone: its command
 * ends (or the reaper times it out) and requeues on its own. Returns the
 * number of jobs whose backoff was lifted and the command dispatched, if any.
 */
export async function kickMergeQueue(volumeId: string): Promise<{ lifted: number; commandId: string | null }> {
  const lifted = await db.update(volumeMergeJobs).set({ notBefore: null })
    .where(and(eq(volumeMergeJobs.volumeId, volumeId), eq(volumeMergeJobs.state, 'pending'), sql`${volumeMergeJobs.notBefore} IS NOT NULL`))
    .returning({ id: volumeMergeJobs.id });
  const commandId = await dispatchMerge(volumeId);
  return { lifted: lifted.length, commandId: commandId ?? null };
}

/** Job state for a waiter: `done` with the side commit's outcome, `pending`, or `failed`. */
export async function mergeJobState(jobId: string): Promise<{ state: 'done' | 'pending' | 'failed'; job: typeof volumeMergeJobs.$inferSelect } | null> {
  const [job] = await db.select().from(volumeMergeJobs).where(eq(volumeMergeJobs.id, jobId)).limit(1);
  if (!job) return null;
  const state = job.state === 'done' ? 'done' : job.state === 'failed' ? 'failed' : 'pending';
  return { state, job };
}
