// Volume garbage collection (contract section 10): commit retention (hourly),
// the per-org block sweep (daily), and the small reapers (every minute) —
// intents, temporary volumes, lost hosts' mounts, stuck merge FIFOs, commit.json
// retries and the empty-image bootstrap.
//
// The sweep follows the rules the template CAS sweep learned the hard way
// (df82dd0a, 2ab603d1, 0ff65cab): an object is only a candidate when it is
// unreferenced AND older than the trash window AND older than every active
// intent of its org; it is moved to trash/ by copy, and the original is deleted
// only if its LastModified did not move meanwhile (a writer's claim-on-dedup
// refresh). Any list or read error aborts the org's sweep without deleting.

import { reconcileDriveSync } from './driveSync';
import { compactDriveLog, drainDriveLog } from './driveLog';
import { HOST_LOSABLE_STATES } from './volumeMountState';
import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { hostname } from 'node:os';
import { db, sql as rawSql } from '../db/client';
// A namespace, not named imports: suites that mock db/client with a partial
// stub would fail at load on a name their stub lacks (db/poolSize.ts).
import * as dbClient from '../db/client';
import { SWEEP_DB_MAX, VOL_LOOP_DB_MAX } from '../db/poolSize';
import { runInLane } from '../db/lane';
import { appConfig, volumes, volumeCommits, volumeCommitIntents, volumeMergeJobs, volumeMounts, volumeRetentionMarks, volumeSubimages, volumeTags, hostCommands, regionState } from '../db/schema';
import { cfgBool, K, platformSweepMode, retiredNumber, VOL_EAGER_EMPTY_MAX_GIB, VOL_SIZE_CLASSES_GIB } from '../config';
import { historyPolicy, rpoPolicy } from './policy';
import { retentionOpts, sameRetention, type RetentionOpts, type VolumeRetention } from './retention';
import { volS3, commitDir, commitTrashKey, commitTrashRoot, objKey, platformObjKey, platformTrashKey, trashKey, orgPrefix, PLATFORM_ORG, getObject, getObjectRange, putObject, listObjects, statObject, copyObject, deleteObject, isNotFound, objectBytesLost, isTransientS3Error, withS3Retry, type ListedObject, type ObjKind, type VolS3 } from './s3';
import { captureMessage } from '../observability';
import { isInfrastructureDbError } from '../dbErrors';
import { VolConflict, mergeInputsLive, resubmitOf, type CommitRecord, type VolumeRecord } from './commits';
import { mapSegmentRaw, parseImageJson, parseIndexRoot, parseMapSegment, recipePacksRaw, recipeRefsRaw } from './format';
import { forgetPacks } from './chunks';
import { reapRecipeBundles, volBundleReapIO } from './bundles';
import { dispatchMerge, flushPendingCommitJson, onMergeCommandFailed } from './commits';
import { mountKey, notifyVol, subimageKey } from './events';
import { departingWaits, driveSubimageFallbacks, markHostMountsLost, parkArchivedSandboxMounts, subimageDerives, syncSubimageServed } from './mounts';
import type { AskHost } from './rootVolume';
import { optionalMountStats } from './optionalMounts';
import { BOOT_TRACE_FILE, deleteVolume, emptyImage, ensureEmptyImage, LIVE_MOUNT_STATES, recordSweep } from './service';
import { eachLimit, sweepSharded, SweepAbort, REACH_PART_BYTES, trashAction, type Census, type DryRunCandidates, type HeadDedup, type BrokenRoot, type SweepIO, type SweepListed, type SweepProgress, type SweepRoot } from './sweep';
import { platformSweepIO } from './platformSweep';
import { flushPendingMeta, heldMetaShas, loadMetaBody, readWithMetaFallback, verifyHeldMeta, META_UNFLUSHED_SWEEP_BLOCK_MS } from './meta';
import { healStalePending, pendingBlockShas, reapLostPendingBlocks, reconcileFastAck, settledUploads } from './fastack';
import { directoryPass } from './directory';
import { PRECONVERT_KEEP_DAYS } from './convert';
import { fencedDrops } from './fencedDrops';
import { sharedfsReach } from './sharedfsReach';
import { flushChainShas, FlushChainUnreadable } from './flushChainHeld';
import { sharedfsFilesConfigured, sharedfsFilesReachable } from './sharedfsFiles';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BUCKET_MS = 10 * 60_000;
const NEVER_THINNED = ['api', 'restore', 'fork'] as const;
const NEVER_THINNED_KINDS = new Set<string>(NEVER_THINNED);

// ── retention (pure) ──────────────────────────────────────────────────────

/**
 * `named`: the commit carries on_behalf_of or message (the volume_commits
 * columns of 0220). A named commit is never thinned, as a write that landed
 * straight on the head (kind api) is not: a named write that lost the race to
 * the head lands as a side commit plus a merge commit carrying its pair, and
 * thinning that merge took the pair out of the head's history while its side
 * commit stayed.
 */
export type RetentionCommit = { id: string; seq: number | null; onHead: boolean; kind: string; createdAt: number; named?: boolean };

/**
 * Which commits of ONE volume stay retained. `pinned` carries every id held by
 * something outside the chain: tags, live mounts' base/mounted commits, merge
 * jobs' side commits (and what an unresolved one is diffed against), live
 * sub_path images' sources, active intents. `opts` is the volume's own
 * retention (vol/retention.ts retentionOpts): `neverExpire` keeps every
 * commit; otherwise the newest `keepLast` head commits, and every commit of
 * the last `days` days, the head's thinned to one per 10 minutes once older
 * than an hour unless its kind is never thinned or it is named.
 */
export function computeRetained(commits: RetentionCommit[], pinned: Set<string>, now: number, opts: RetentionOpts): Set<string> {
  if (opts.neverExpire) return new Set(commits.map((c) => c.id));
  const keep = new Set<string>();
  const horizon = now - opts.days * DAY;
  const head = commits.filter((c) => c.onHead && c.seq !== null).sort((a, b) => Number(b.seq) - Number(a.seq));
  for (const c of head.slice(0, opts.keepLast)) keep.add(c.id);
  const bucketTaken = new Set<number>();
  for (const c of head) {
    if (c.createdAt < horizon) continue;
    if (now - c.createdAt <= HOUR || NEVER_THINNED_KINDS.has(c.kind) || c.named) { keep.add(c.id); continue; }
    // Newest per 10-minute bucket: `head` is newest-first, so the first seen wins.
    const bucket = Math.floor(c.createdAt / BUCKET_MS);
    if (!bucketTaken.has(bucket)) { bucketTaken.add(bucket); keep.add(c.id); }
  }
  for (const c of commits) {
    if (!c.onHead && c.createdAt >= horizon) keep.add(c.id);
    if (pinned.has(c.id)) keep.add(c.id);
  }
  return keep;
}

// ── sweep classification (pure) ───────────────────────────────────────────

export type Listed = { key: string; sha: string; kind: ObjKind; size: number; mtimeMs: number };

/**
 * An object may be quarantined only when nothing retained reaches it, it is
 * older than the trash window, and it predates the oldest active intent of the
 * org (an upload in flight may reference it before its commit exists). Unknown
 * mtimes are never candidates.
 */
export function sweepCandidates(listed: Listed[], live: Set<string>, now: number, opts: { trashMs: number; oldestIntentMs: number | null }): Listed[] {
  const cutoff = now - opts.trashMs;
  return listed.filter((o) => Number.isFinite(o.mtimeMs) && !live.has(o.sha) && o.mtimeMs < cutoff
    && (opts.oldestIntentMs === null || o.mtimeMs < opts.oldestIntentMs));
}

/**
 * Billed bytes per volume: the stored size of each distinct reachable object,
 * charged to the OLDEST live volume that references it, so a fork that shares
 * every block with its source adds nothing until it diverges.
 */
export function attributeUniqueBytes(volumesByAge: Array<{ id: string; shas: Set<string> }>, sizes: Map<string, number>): Map<string, number> {
  const owner = new Map<string, string>();
  for (const v of volumesByAge) for (const s of v.shas) if (!owner.has(s)) owner.set(s, v.id);
  const out = new Map<string, number>(volumesByAge.map((v) => [v.id, 0]));
  for (const [sha, vol] of owner) out.set(vol, (out.get(vol) ?? 0) + (sizes.get(sha) ?? 0));
  return out;
}

// ── retention pass (hourly) ───────────────────────────────────────────────

// The pass runs on the sweep's own client, not the shared request pool. It walks
// every volume eight at a time, reading all of a volume's unpurged commits, and
// postgres.js pipelines a request's statement onto a busy connection when none is
// idle. Prod 2026-11-06, leaving out the minutes after each swap: the 13 windows of
// the pass's [db.background.slow] lines held 16% of the day, 39% of its [db.hedge]
// lines and 47% of its GET /v1/sandboxes/:id over 5 s, and a single read ran 25 s
// on a request connection at 11:05. On the sweep client only the sweep waits (see
// sweepDb).

/** What one-writer mounts left is pinned this long after each ended (pinnedCommitIds), and for this many of a volume's at most. */
export const LEFT_PIN_DAYS = 7, LEFT_PINS = 20;

export async function pinnedCommitIds(volumeId: string, opts: { subimages?: boolean; ex?: typeof db } = {}): Promise<Set<string>> {
  const ex = opts.ex ?? db;
  const pins = new Set<string>();
  const add = (v: string | null | undefined) => { if (v) pins.add(v); };
  const [tags, mounts, left, jobs, subs, intents] = await Promise.all([
    ex.select({ c: volumeTags.commitId }).from(volumeTags).where(eq(volumeTags.volumeId, volumeId)),
    // Every row not ended, whatever its state: a mount marked lost with its
    // host (markHostMountsLost) is not ended, and the host may come back with
    // the VM still writing. Pinned by state, its base and given were thinned
    // and purged under it, and its next commit, days or weeks on, could not
    // be merged (its given purged, then missing once the row was reaped).
    // An ended row that still counts dirty bytes may be an orphan its host is
    // draining (its unflushed report was lost and the delete ended the row):
    // its commits merge against these, so they stay for a while. So does one
    // its host committed through after it ended, whatever dirty bytes it last
    // reported: that host still holds the mount, and its next commit merges
    // against the same base and given.
    ex.select({ b: volumeMounts.baseCommitId, m: volumeMounts.mountedCommitId, pb: volumeMounts.prevBaseCommitId, pm: volumeMounts.prevMountedCommitId }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, volumeId), sql`(${volumeMounts.unmountedAt} IS NULL
        OR ${volumeMounts.state} NOT IN ('unmounted','lost','failed')
        OR (${volumeMounts.dirtyBytes} > 0 AND ${volumeMounts.unmountedAt} > now() - interval '14 days')
        OR (${volumeMounts.lastCommitAt} > ${volumeMounts.unmountedAt} AND ${volumeMounts.lastCommitAt} > now() - interval '14 days'))`)),
    // The save an ended one-writer mount left the volume at: the way back from
    // what the next writer makes of it. That one can save every few seconds, so
    // within the hour the save is neither among the newest nor the newest of its
    // ten minutes. An ended row is never re-pointed, and names it for good.
    ex.execute(sql`SELECT base_commit_id AS c FROM volume_mounts
        WHERE volume_id = ${volumeId} AND exclusive AND unmounted_at > now() - make_interval(days => ${LEFT_PIN_DAYS})
        GROUP BY base_commit_id ORDER BY max(unmounted_at) DESC LIMIT ${LEFT_PINS}`) as unknown as Promise<Array<{ c: string | null }>>,
    // A parked (failed) job's side commit is committed data that is not on
    // the head yet: it stays pinned until an admin retry merges it or the job
    // row reaches its end of life (reapEndedRows). Superseded included: the
    // commit that superseded it (a resubmission) was once merged done with
    // only part of it, and then this commit was the only whole copy left.
    //
    // A job that can still merge (queued, running, or parked and not
    // superseded) also pins what its dispatch reads besides the side: the
    // base it is diffed against, the resubmit_of origin ownCommitsOf names
    // (the gateway fails the job without it) and, in drive mode, the commit
    // the writing mount was given. Each is usually a head commit, thinned an
    // hour after it was made once newer commits fill keepLast; with its mount
    // ended nothing else held it, and a backlog or a retry two days later
    // failed on 'base index not found'.
    ex.execute(sql`
      SELECT j.side_commit_id AS c, s.base_id AS b, s.stats->>'resubmit_of' AS o,
             CASE WHEN v.sync_mode = 'drive' THEN m.mounted_commit_id END AS g
        FROM volume_merge_jobs j
        JOIN volumes v ON v.id = j.volume_id
        LEFT JOIN LATERAL (SELECT s.base_id, s.stats, s.mount_id FROM volume_commits s
                            WHERE s.id = j.side_commit_id
                              AND (j.state IN ('pending','running') OR j.superseded_at IS NULL)) s ON true
        LEFT JOIN volume_mounts m ON m.id = s.mount_id
       WHERE j.volume_id = ${volumeId} AND j.state IN ('pending','running','failed')`) as unknown as Promise<Array<{ c: string; b: string | null; o: string | null; g: string | null }>>,
    ex.select({ c: volumeSubimages.commitId }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, volumeId), sql`${volumeSubimages.lastUsedAt} > now() - make_interval(days => ${SUBIMAGE_PIN_DAYS})`)),
    ex.select({ c: volumeCommitIntents.commitId, b: volumeCommitIntents.baseCommitId }).from(volumeCommitIntents)
      .where(and(eq(volumeCommitIntents.volumeId, volumeId), eq(volumeCommitIntents.state, 'active'))),
  ]);
  for (const t of tags) add(t.c);
  // prev_*: what a generation a memory resume may still run was given; its
  // commits are merged against them (commits.ts givenBase).
  for (const m of mounts) { add(m.b); add(m.m); add(m.pb); add(m.pm); }
  for (const l of left) add(l.c);
  for (const j of jobs) { add(j.c); add(j.b); add(resubmitOf({ resubmit_of: j.o })); add(j.g); }
  if (opts.subimages !== false) for (const s of subs) add(s.c);
  for (const i of intents) { add(i.c); add(i.b); }
  return pins;
}

/**
 * The rows namedCommitIds reads: unpurged, named, of a kind that is thinned.
 * Literal text, the predicate of volume_commits_named_idx
 * (migrations/2026-12-02-volume-commits-named-idx.sql), so the planner reads
 * that small partial index instead of every unpurged row of the volume (the
 * retention read's index, volume_commits_retention_idx, does not carry the
 * two columns).
 */
export const NAMED_THINNABLE_SQL = `purged_at IS NULL AND (on_behalf_of IS NOT NULL OR message IS NOT NULL) AND kind NOT IN (${NEVER_THINNED.map((k) => `'${k}'`).join(', ')})`;

/** The ids of a volume's commits computeRetained must not thin for their pair alone (RetentionCommit.named). */
export async function namedCommitIds(volumeId: string, ex: typeof db = db): Promise<Set<string>> {
  const rows = await ex.execute(sql`SELECT id FROM volume_commits WHERE volume_id = ${volumeId} AND ${sql.raw(NAMED_THINNABLE_SQL)}`) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/** How long a derived sub_path image pins its source commit after its last use (pinnedCommitIds). */
export const SUBIMAGE_PIN_DAYS = 7;

export type MountImagePins = {
  /** Derived sub_path images used in the last SUBIMAGE_PIN_DAYS days. */
  mount_images: number;
  /** Their stored size: billed as part of the volume, like its commits. */
  mount_image_bytes: number;
  /** Commits retention would have expired, kept only by a mount image. */
  retained_commits: number;
  /** The logical size of those commits: an upper bound on the bytes they keep
   *  billed (a block they share with a retained commit is billed once). */
  retained_logical_bytes: number;
  /** When the last of these pins lapses if no mount uses its image again. */
  pinned_until: string | null;
  commits: Array<{ commit_id: string; sub_paths: string[]; last_used_at: string; pinned_until: string; logical_bytes: number; beyond_retention: boolean }>;
};

/**
 * What a volume's derived sub_path images keep stored and billed. A mount of a
 * sub_path boots from an image derived from one commit, and that image pins
 * its commit for SUBIMAGE_PIN_DAYS days after its last use: the commit, and
 * the history it reaches, stays retained and billed past the volume's own
 * retention. GET /v1/billing/volume-usage reports it per volume, so an org can
 * see why it is billed for history it thought expired. null: no recent image.
 */
export async function mountImagePins(volumeId: string, now = Date.now()): Promise<MountImagePins | null> {
  const subs = await db.select({ c: volumeSubimages.commitId, p: volumeSubimages.subPath, u: volumeSubimages.lastUsedAt, b: volumeSubimages.sizeBytes })
    .from(volumeSubimages)
    .where(and(eq(volumeSubimages.volumeId, volumeId), sql`${volumeSubimages.lastUsedAt} > ${new Date(now - SUBIMAGE_PIN_DAYS * DAY).toISOString()}::timestamptz`));
  if (!subs.length) return null;
  // The volume's own retention: a never_expire volume has no commit beyond it.
  const [v] = await db.select({ retention: volumes.retention }).from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  const opts = retentionOpts(v?.retention, historyPolicy());
  const rows = await db.select({ id: volumeCommits.id, seq: volumeCommits.seq, onHead: volumeCommits.onHead, kind: volumeCommits.kind,
    createdAt: volumeCommits.createdAt, logical: volumeCommits.logicalBytes })
    .from(volumeCommits).where(and(eq(volumeCommits.volumeId, volumeId), isNull(volumeCommits.purgedAt)));
  const named = await namedCommitIds(volumeId);
  const without = computeRetained(rows.map((r) => ({ id: r.id, seq: r.seq === null ? null : Number(r.seq), onHead: r.onHead, kind: r.kind, createdAt: new Date(r.createdAt).getTime(), named: named.has(r.id) })),
    await pinnedCommitIds(volumeId, { subimages: false }), now, opts);
  const logical = new Map(rows.map((r) => [r.id, Number(r.logical ?? 0)]));
  const byCommit = new Map<string, { paths: string[]; used: number }>();
  for (const s of subs) {
    const e = byCommit.get(s.c) ?? { paths: [], used: 0 };
    e.paths.push(s.p);
    e.used = Math.max(e.used, new Date(s.u).getTime());
    byCommit.set(s.c, e);
  }
  const commits = [...byCommit].map(([id, e]) => ({
    commit_id: id, sub_paths: e.paths.sort(), last_used_at: new Date(e.used).toISOString(),
    pinned_until: new Date(e.used + SUBIMAGE_PIN_DAYS * DAY).toISOString(),
    logical_bytes: logical.get(id) ?? 0, beyond_retention: logical.has(id) && !without.has(id),
  })).sort((a, b) => a.pinned_until.localeCompare(b.pinned_until));
  const beyond = commits.filter((c) => c.beyond_retention);
  return {
    mount_images: subs.length,
    mount_image_bytes: subs.reduce((a, s) => a + Number(s.b ?? 0), 0),
    retained_commits: beyond.length,
    retained_logical_bytes: beyond.reduce((a, c) => a + c.logical_bytes, 0),
    pinned_until: commits.length ? commits[commits.length - 1]!.pinned_until : null,
    commits,
  };
}

/** Ids one retention UPDATE names: a busy volume holds tens of thousands of commits, and a statement binds at most 65,535 parameters. */
const RETENTION_UPDATE_BATCH = 5000;
let retentionUpdateBatch = RETENTION_UPDATE_BATCH;
/** Test seam: fewer ids per retention UPDATE, so one visit writes several batches (null: RETENTION_UPDATE_BATCH). */
export function __setRetentionUpdateBatch(n: number | null): void { retentionUpdateBatch = n ?? RETENTION_UPDATE_BATCH; }

/**
 * The statement timeout of a volume's retention read (milliseconds), in place
 * of the server's 30 s. The read takes every unpurged commit of the volume:
 * on prod 2026-11-03, 145,497 for the largest (7,124 of them unexpired, the
 * rest waiting out the 48 h trash window), 5.0 s cold with nothing else
 * running (read-only EXPLAIN ANALYZE: 12,839 buffers from disk, 10,768 heap
 * fetches for pages the last pass's expires and purges had touched). Inside
 * an hourly pass it took 25-35 s, so on five passes in a row (08:32-12:50) it
 * hit the 30 s timeout, the volume was skipped, and its expiry backlog grew
 * by an hour each time (47,266 commits expired at once at 10:41).
 */
export const RETENTION_READ_TIMEOUT_MS = 90_000;

/** The longest a volume with nothing due goes unread: a removed pin is noticed within this. A changed retention setting is read at the next pass (updateVolume drops the volume's mark). */
export const RETENTION_REVISIT_MS = DAY;

/**
 * When a volume's retention can next change anything: at once while a commit
 * sits expired and unpurged (a new pin must revive it before the purge, and
 * the purge does not look at pins), otherwise the first moment a commit
 * crosses an age computeRetained judges (the hour its thinning starts, the
 * horizon), and at the latest RETENTION_REVISIT_MS on. (A never_expire
 * volume has no such age: markNeverExpire marks it RETENTION_REVISIT_MS on,
 * or at once while a commit of it is still expired.)
 */
export function nextRetentionVisit(createdAts: number[], inTrash: boolean, now: number, days: number): number {
  if (inTrash) return now;
  let next = now + RETENTION_REVISIT_MS;
  for (const at of createdAts) {
    for (const due of [at + HOUR + 1, at + days * DAY + 1]) if (due > now && due < next) next = due;
  }
  return next;
}

/** The default policy's numbers, which a volume with no setting of its own (volumes.retention null) is kept by. */
export type RetentionDefaults = { keepLast: number; days: number };
export const retentionDefaults = (h = historyPolicy()): RetentionDefaults => ({ keepLast: h.retentionCommits, days: h.retentionDays });

/**
 * The condition every expire and revive of a visit carries, and every mark
 * write that creates or rewrites a mark: the volume still has the setting the
 * visit read (`applied`, the stored jsonb; null: the default). FOR SHARE: a
 * PATCH that holds the row (an open transaction that changed the setting) is
 * waited for, and under READ COMMITTED the row is read again after it
 * commits, so the condition then fails. The lock lasts one statement. (A
 * steady never_expire visit only moves a mark that holds the setting, which a
 * PATCH deletes: markNeverExpire.)
 */
const stillApplied = (volumeId: string, applied: VolumeRetention | null) =>
  sql`EXISTS (SELECT 1 FROM volumes v WHERE v.id = ${volumeId}
                AND v.retention IS NOT DISTINCT FROM ${applied === null ? null : JSON.stringify(applied)}::jsonb FOR SHARE OF v)`;

/**
 * Test seam: called after a visit's read, before its first write, with what
 * the visit read. rowsRead: the commit rows its read returned (a never_expire
 * visit: the ids of its expired commits, none once its mark holds the setting).
 */
let afterRetentionRead: ((e: { volumeId: string; applied: VolumeRetention | null; rowsRead: number }) => Promise<void> | void) | null = null;
export function __onRetentionRead(fn: typeof afterRetentionRead): void { afterRetentionRead = fn; }
/** Test seam: called after each expire or revive statement of a visit, with the rows it wrote. */
let afterRetentionBatch: ((e: { volumeId: string; step: 'expire' | 'revive'; rows: number }) => Promise<void> | void) | null = null;
export function __onRetentionBatch(fn: typeof afterRetentionBatch): void { afterRetentionBatch = fn; }

/**
 * ONE volume's retention: expire what fell out of it, revive what a new pin
 * holds. Returns how many it expired.
 *
 * The visit reads the volume's own setting (volumes.retention) itself, in the
 * transaction that reads its commits; `defaults` are the default policy's
 * numbers, for a volume with none. A visit never applies, and never marks as
 * done, a setting that is no longer the volume's: every expire, revive and
 * mark write carries stillApplied, so a PATCH that commits after the read
 * leaves the volume without a mark, and the next pass reads it again
 * (retentionDueVolumes). The writes go by id in batches of
 * RETENTION_UPDATE_BATCH, one statement each, so the volume row's FOR SHARE
 * lock lasts one batch, and a PATCH that commits between two stops the rest.
 *
 * A never_expire volume reads no commit list: nothing of it can expire. Its
 * first visit after the setting became never_expire reads the ids of what is
 * expired and not yet purged, revives them, and writes a mark that holds the
 * setting (markNeverExpire). Each later visit finds that mark and reads no
 * commit at all: it only moves the mark a day on (RETENTION_REVISIT_MS).
 * That is safe because only a retention visit expires a commit (the expire
 * below; the purge writes expired_at only with purged_at, and a purge whose
 * delete failed takes both back together), and it does so
 * only under another setting: a PATCH that changes the setting deletes the
 * mark in its own transaction (service.ts updateVolume).
 */
export async function retainVolume(volumeId: string, now: number, defaults: RetentionDefaults = retentionDefaults()): Promise<number> {
  // Which statement failed and how long in, on the error: runRetention names
  // both, as a skipped volume's warn line used to name neither.
  let step = 'read';
  const t0 = Date.now();
  const sdb = sweepDb();
  try {
    // volume_commits_retention_idx covers the commit read (index-only). Its own
    // transaction: the SET LOCAL is sent first and the setting's read pipelined
    // behind it. Never a top-level read either, which the hedge
    // (db/readOnlyRetry.ts) re-sent at 5 s, so the slowest volume's read ran
    // twice, each copy slowing the other.
    const read = await sdb.transaction(async (tx) => {
      const set = tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(RETENTION_READ_TIMEOUT_MS))}`).then(() => undefined);
      const setting = tx.select({ retention: volumes.retention, marked: volumeRetentionMarks.retention }).from(volumes)
        .leftJoin(volumeRetentionMarks, eq(volumeRetentionMarks.volumeId, volumes.id))
        .where(and(eq(volumes.id, volumeId), isNull(volumes.deletedAt))).limit(1);
      const [v] = (await Promise.all([set, setting]))[1];
      if (!v) return null;
      const applied = (v.retention ?? null) as VolumeRetention | null;
      const opts = retentionOpts(applied, { retentionCommits: defaults.keepLast, retentionDays: defaults.days });
      if (opts.neverExpire) {
        // The mark holds this setting: nothing of the volume is expired.
        if (v.marked != null && sameRetention(v.marked as VolumeRetention, applied)) return { applied, opts, rows: null, revive: null };
        const expired = await tx.select({ id: volumeCommits.id }).from(volumeCommits)
          .where(and(eq(volumeCommits.volumeId, volumeId), isNull(volumeCommits.purgedAt), isNotNull(volumeCommits.expiredAt)));
        return { applied, opts, rows: null, revive: expired.map((r) => r.id) };
      }
      const rows = await tx.select({ id: volumeCommits.id, seq: volumeCommits.seq, onHead: volumeCommits.onHead, kind: volumeCommits.kind,
        createdAt: volumeCommits.createdAt, expiredAt: volumeCommits.expiredAt })
        .from(volumeCommits).where(and(eq(volumeCommits.volumeId, volumeId), isNull(volumeCommits.purgedAt)));
      return { applied, opts, rows, revive: null };
    });
    if (!read) return 0;
    const { applied, opts, rows, revive } = read;
    if (afterRetentionRead) await afterRetentionRead({ volumeId, applied, rowsRead: rows?.length ?? revive?.length ?? 0 });
    const guard = stillApplied(volumeId, applied);
    const setting = applied === null ? null : JSON.stringify(applied);
    // visitedAt is when this read began, so a commit that lands during it
    // still reads as new. An unwritten mark costs one more visit, nothing else.
    const visitedAt = new Date(t0).toISOString();
    const markFailed = (e: any) => console.warn(`[vol] retention mark ${volumeId}: ${e?.message ?? e}`);
    const ids = (xs: string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);
    // One statement per batch, each under the guard. A revive leaves a row
    // purged since the read as the purge wrote it.
    const write = async (s: 'expire' | 'revive', xs: string[]): Promise<number> => {
      step = s;
      let n = 0;
      for (let i = 0; i < xs.length; i += retentionUpdateBatch) {
        const batch = ids(xs.slice(i, i + retentionUpdateBatch));
        const r = await sdb.execute(s === 'expire'
          ? sql`UPDATE volume_commits SET expired_at = ${new Date(now).toISOString()}::timestamptz WHERE id IN (${batch}) AND ${guard} RETURNING id`
          : sql`UPDATE volume_commits SET expired_at = NULL WHERE id IN (${batch}) AND purged_at IS NULL AND ${guard} RETURNING id`) as unknown as unknown[];
        n += r.length;
        if (afterRetentionBatch) await afterRetentionBatch({ volumeId, step: s, rows: r.length });
      }
      return n;
    };
    if (!rows) {
      if (revive) await write('revive', revive);
      step = 'mark';
      await markNeverExpire(sdb, volumeId, setting!, visitedAt, now, revive === null).catch(markFailed);
      return 0;
    }
    step = 'pins';
    const [pins, named] = await Promise.all([pinnedCommitIds(volumeId, { ex: sdb }), namedCommitIds(volumeId, sdb)]);
    const keep = computeRetained(rows.map((r) => ({ id: r.id, seq: r.seq === null ? null : Number(r.seq), onHead: r.onHead, kind: r.kind, createdAt: new Date(r.createdAt).getTime(), named: named.has(r.id) })),
      pins, now, opts);
    const toExpire = rows.filter((r) => !keep.has(r.id) && !r.expiredAt).map((r) => r.id);
    const expired = await write('expire', toExpire);
    await write('revive', rows.filter((r) => keep.has(r.id) && r.expiredAt).map((r) => r.id));
    step = 'mark';
    const nextAt = new Date(nextRetentionVisit(rows.map((r) => new Date(r.createdAt).getTime()),
      toExpire.length > 0 || rows.some((r) => r.expiredAt && !keep.has(r.id)), now, opts.days)).toISOString();
    await sdb.execute(sql`
      INSERT INTO volume_retention_marks (volume_id, visited_at, next_at, retention)
      SELECT ${volumeId}, ${visitedAt}::timestamptz, ${nextAt}::timestamptz, ${setting}::jsonb WHERE ${guard}
      ON CONFLICT (volume_id) DO UPDATE SET visited_at = EXCLUDED.visited_at, next_at = EXCLUDED.next_at, retention = EXCLUDED.retention`).catch(markFailed);
    return expired;
  } catch (e) {
    if (e && typeof e === 'object') Object.assign(e, { retentionStep: step, retentionMs: Date.now() - t0 });
    throw e;
  }
}

/**
 * The mark of a never_expire visit. `steady` (the visit found a mark that
 * holds the setting): move that mark a day on, and nothing else; a PATCH
 * deleted it if the setting changed. Otherwise, under the volume row's FOR
 * SHARE lock and only while the volume still has the setting: a mark that
 * holds the setting when no commit of the volume is expired and unpurged,
 * read after the lock; else one that holds none and is due at once, so the
 * next pass revives what a window visit expired while the setting went to a
 * window and back during this visit.
 */
async function markNeverExpire(sdb: ReturnType<typeof sweepDb>, volumeId: string, setting: string, visitedAt: string, now: number, steady: boolean): Promise<void> {
  const day = new Date(now + RETENTION_REVISIT_MS).toISOString();
  if (steady) {
    await sdb.execute(sql`UPDATE volume_retention_marks SET visited_at = ${visitedAt}::timestamptz, next_at = ${day}::timestamptz
      WHERE volume_id = ${volumeId} AND retention IS NOT DISTINCT FROM ${setting}::jsonb`);
    return;
  }
  await sdb.transaction(async (tx) => {
    const held = await tx.execute(sql`SELECT 1 FROM volumes WHERE id = ${volumeId} AND retention IS NOT DISTINCT FROM ${setting}::jsonb FOR SHARE`) as unknown as unknown[];
    if (!held.length) return;
    const [left] = await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM volume_commits
      WHERE volume_id = ${volumeId} AND expired_at IS NOT NULL AND purged_at IS NULL) AS expired`) as unknown as Array<{ expired: boolean }>;
    const clean = !left?.expired;
    await tx.execute(sql`
      INSERT INTO volume_retention_marks (volume_id, visited_at, next_at, retention)
      VALUES (${volumeId}, ${visitedAt}::timestamptz, ${clean ? day : new Date(now).toISOString()}::timestamptz, ${clean ? setting : null}::jsonb)
      ON CONFLICT (volume_id) DO UPDATE SET visited_at = EXCLUDED.visited_at, next_at = EXCLUDED.next_at, retention = EXCLUDED.retention`);
  });
}

/** One skipped volume, for the pass's warn line: which, at which step, how long in, and why. */
export function retentionFailureLine(volumeId: string, e: any): string {
  const at = typeof e?.retentionStep === 'string' ? ` at ${e.retentionStep}` : '';
  const ms = Number.isFinite(e?.retentionMs) ? ` after ${e.retentionMs} ms` : '';
  return `${volumeId}${at}${ms}: ${e?.message ?? String(e)}`;
}

/** How many skipped volumes the warn line names; the count covers the rest. */
const RETENTION_FAILURES_NAMED = 3;

/**
 * The live volumes a retention pass must read: never read, due by their mark
 * (retainVolume), or holding a commit newer than their last read. The window
 * covers a commit whose transaction was still open when that read ran. A
 * volume's init commit is not news: its age is in the mark like any other's.
 */
async function retentionDueVolumes(now: number, all: boolean, only?: string): Promise<Array<{ id: string }>> {
  const every = () => sweepDb().select({ id: volumes.id }).from(volumes).where(and(eq(volumes.driver, 'vold'), isNull(volumes.deletedAt), only ? eq(volumes.id, only) : undefined));
  if (all) return every();
  try {
    return await sweepDb().execute(sql`
    SELECT v.id FROM volumes v LEFT JOIN volume_retention_marks m ON m.volume_id = v.id
     WHERE v.driver = 'vold' AND v.deleted_at IS NULL ${only ? sql`AND v.id = ${only}` : sql``}
       AND (m.volume_id IS NULL OR m.next_at <= ${new Date(now).toISOString()}::timestamptz
         OR EXISTS (SELECT 1 FROM volume_commits c WHERE c.volume_id = v.id AND c.kind <> 'init' AND c.created_at > m.visited_at - interval '10 minutes'))
    `) as unknown as Array<{ id: string }>;
  } catch (e: any) {
    // Not knowing what is due must not stop retention: read them all.
    console.warn(`[vol] retention: due volumes unreadable, reading every volume: ${e?.message ?? e}`);
    return every();
  }
}

/**
 * One volume's turn of the hourly pass, for an operator or a test on a live
 * control plane: read only if the pass would. `volumes` is 1 when it was read.
 */
export async function retainVolumeIfDue(volumeId: string, now = Date.now()): Promise<{ volumes: number; expired: number }> {
  const due = await retentionDueVolumes(now, false, volumeId);
  if (!due.length) return { volumes: 0, expired: 0 };
  const expired = await retainVolume(volumeId, now, retentionDefaults());
  return { volumes: 1, expired };
}

/**
 * Expire what fell out of retention, revive what a new pin holds, purge what
 * expired 48 h ago. Reads only the volumes something can have changed on;
 * `all` reads every one, for an operator's run.
 */
export async function runRetention(now = Date.now(), retain: (volumeId: string, now: number, defaults: RetentionDefaults) => Promise<number> = retainVolume, opts: { all?: boolean } = {}): Promise<{ volumes: number; expired: number; purged: number; reaped: number; failed: string[] }> {
  const h = historyPolicy();
  const { retentionDays: days, trashMs } = h;
  const vols = await retentionDueVolumes(now, opts.all === true);
  let expired = 0;
  const failed: string[] = [];
  const named: string[] = [];
  // Volumes are independent; eight at a time keeps an hourly pass over
  // thousands of volumes to minutes without crowding the pool. A volume that
  // fails costs only itself: one that threw used to abort the whole pass
  // before the purge, and on prod 2026-10-26..28 one 41k-commit volume timed
  // out on every attempt, so nothing anywhere was purged for 2.3 days.
  await eachLimit(vols, 8, async (v) => {
    // retainVolume reads each volume's own setting (volumes.retention) itself.
    try { expired += await retain(v.id, now, retentionDefaults(h)); }
    catch (e: any) {
      failed.push(v.id);
      if (named.length < RETENTION_FAILURES_NAMED) named.push(retentionFailureLine(v.id, e));
    }
  });
  if (failed.length) {
    const more = failed.length > named.length ? `; ${failed.length - named.length} more` : '';
    console.warn(`[vol] retention: ${failed.length} of ${vols.length} volume(s) skipped this pass: ${named.join('; ')}${more}`);
  }
  // A failed volume may not have revived a commit a new pin holds, and the
  // purge does not look at pins: its expired commits wait for a pass that
  // gets through it.
  const purged = await purgeExpired(now - trashMs, new Set(failed));
  await dropIdleSubimages(now - (days * DAY));
  // Row reaping is housekeeping: a slow batch must not fail the pass (its
  // purge already ran) nor keep the stale-job page below from running.
  const reaped = await reapEndedRows().catch((e) => {
    console.warn(`[vol-gc] reap ended rows: ${e?.message ?? e}`);
    captureMessage('volume retention row reap failed', 'warning', { alertKey: 'vol_gc_reap_failed', error: String(e?.message ?? e) });
    return 0;
  });
  // On the real clock: a gc/run at another one (now_ms) must not move the
  // daily page's state, nor age the jobs it names.
  await alertStaleParkedJobs(Date.now()).catch((e) => console.warn(`[vol-gc] stale parked merge jobs: ${e?.message ?? e}`));
  return { volumes: vols.length, expired, purged, reaped, failed };
}

/**
 * Once a day, one page per parked job older than PARKED_STALE_DAYS: what it
 * failed on, when it lapses, and the two ways out. A warning until its last
 * PARKED_FINAL_DAYS, an error after. aec_vol_merge_failed counts them; this
 * names them. Returns the jobs it paged on (none when not yet due).
 */
export async function alertStaleParkedJobs(now: number): Promise<string[]> {
  if (!loopDue(await readLoop(PARKED_STALE_STATE), now, DAY, HOUR)) return [];
  await markLoop(PARKED_STALE_STATE, { lastRunAt: now });
  const rows = await db.execute(sql`
    SELECT j.id, j.volume_id, j.side_commit_id, j.error, EXTRACT(EPOCH FROM ${new Date(now).toISOString()}::timestamptz - j.finished_at) AS age_s,
           ${mergeInputsLive(sql`j`)} AS live
      FROM volume_merge_jobs j
     WHERE j.state = 'failed' AND j.superseded_at IS NULL
       AND j.finished_at < ${new Date(now).toISOString()}::timestamptz - make_interval(days => ${PARKED_STALE_DAYS})
       AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)
     ORDER BY j.finished_at LIMIT 100`) as Array<{ id: string; volume_id: string; side_commit_id: string; error: string | null; age_s: number; live: boolean }>;
  for (const j of rows) {
    const ageDays = Math.floor(Number(j.age_s) / 86_400);
    const left = Math.max(0, PARKED_EOL_DAYS - ageDays);
    const msg = `[vol] ALERT merge job ${j.id} of ${j.volume_id} parked ${ageDays} day(s) ago (${j.error ?? 'no error'}); its side commit ${j.side_commit_id} `
      + `is unmerged and stops being pinned in ${left} day(s). `
      + (j.live ? `POST /internal/admin/vol/merge-jobs/${j.id}/retry merges it, ` : 'It cannot be retried (a commit its merge reads was purged or is gone): restore, fork or tag its side commit to keep it, then ')
      + `POST /internal/admin/vol/merge-jobs/${j.id}/abandon gives it up`;
    const level = left <= PARKED_FINAL_DAYS ? 'error' : 'warning';
    if (level === 'error') console.error(msg); else console.warn(msg);
    captureMessage('volume merge job parked for days', level, {
      alertKey: 'vol_merge_parked_stale', volumeId: j.volume_id, jobId: j.id, commitId: j.side_commit_id, error: j.error, ageDays, daysLeft: left, retryable: j.live,
    });
  }
  await markLoop(PARKED_STALE_STATE, { lastRunAt: now, lastSuccessAt: now });
  return rows.map((j) => j.id);
}

/** Days a finished row (purged commit, finished intent or merge job, ended mount) is kept for forensics. */
export const ROW_EOL_DAYS = 30;

/**
 * Days a parked job that was never superseded is kept. Its side commit is
 * committed data not on the head, and the job is what pins it (and the base
 * a retry merges against), so it outlives ROW_EOL_DAYS; it is paged on daily
 * from PARKED_STALE_DAYS (alertStaleParkedJobs), louder in its last
 * PARKED_FINAL_DAYS, and an admin settles it by retry or abandon first.
 */
export const PARKED_EOL_DAYS = 90;
const PARKED_STALE_DAYS = 7;
const PARKED_FINAL_DAYS = 14;

/**
 * Metadata end of life. A purged commit's dir is already gone from S3, a
 * finished intent or merge job holds nothing, and an ended mount pins
 * nothing: after ROW_EOL_DAYS they are deleted, 5000 at a time per table
 * through the 0112 partial indexes, so the tables stop growing with every
 * background commit.
 */
/** SQL: merge job `u` can still land (queued, running, or parked and not superseded). */
const UNRESOLVED_JOB = sql.raw(`(u.state IN ('pending','running') OR (u.state = 'failed' AND u.superseded_at IS NULL))`);

/**
 * A commit that never landed leaves its own files in its directory
 * (image.json, index.bin, and the boot trace a host stores while its blocks
 * upload). They go once no try of that commit id looks alive: no volume_commits
 * row, no active intent, none finished within the cutoff.
 *
 * "Looks alive" is not proof of dead. A mount stuck on a frozen commit
 * retries its id for weeks, and a submit does not need an active intent, so
 * the rows alone can lie. Three more guards hold the files:
 *  - a commit with any file written in the last COMMIT_FILES_QUIET_DAYS is
 *    skipped (a retrying try re-puts image.json each time), checked per
 *    object with a HEAD;
 *  - the files are moved to a dated trash (commitTrashKey), not deleted, and
 *    purged COMMIT_TRASH_DAYS later (purgeCommitTrash), which puts back what
 *    a landed row names by then;
 *  - a host submit whose image.json or index.bin is missing is refused,
 *    retryable (hostApi.ts missingCommitFiles), so a try that outlived all
 *    of the above puts them again instead of landing without them.
 *
 * Only the commit's own keys: map segments, index pages, blocks, recipes and
 * packs are content-addressed, may be shared, and are the block sweep's.
 *
 * Returns true when it owns the unlanded intent rows: it deletes each
 * commit's intents once its files are out, so a batch that did not reach a
 * commit keeps the row that lets the next pass find it. That hold ends at
 * UNLANDED_HOLD_DAYS (reapEndedRows), so a pass that fails for good cannot
 * stop intent reaping.
 */
const COMMIT_FILES_QUIET_DAYS = 7;
const COMMIT_TRASH_DAYS = 7;
const UNLANDED_HOLD_DAYS = 2 * ROW_EOL_DAYS;
const UNLANDED_COMMIT_FILES = ['image.json', 'index.bin', BOOT_TRACE_FILE];
const dayStamp = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** No commit row and no intent that is active or finished since the cutoff. */
async function unlandedAndIdle(commitId: string, cutoff: ReturnType<typeof sql>): Promise<boolean> {
  const [r] = await db.execute(sql`SELECT
      NOT EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = ${commitId})
      AND NOT EXISTS (SELECT 1 FROM volume_commit_intents o WHERE o.commit_id = ${commitId}
                       AND (o.state = 'active' OR o.finished_at >= ${cutoff})) AS idle`) as Array<{ idle: boolean }>;
  return r?.idle === true;
}

export async function dropUnlandedCommitFiles(cutoff: ReturnType<typeof sql>, now = Date.now()): Promise<boolean> {
  const s3 = volS3();
  if (!s3) return false;
  // Rotated by the hour, so commits that fail or are skipped each pass cannot starve the rest.
  const rows = await db.execute(sql`
    SELECT org_id, volume_id, commit_id FROM (
      SELECT DISTINCT i.org_id, i.volume_id, i.commit_id FROM volume_commit_intents i
       WHERE i.state <> 'active' AND i.finished_at < ${cutoff}
         AND NOT EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = i.commit_id)
         AND NOT EXISTS (SELECT 1 FROM volume_commit_intents o WHERE o.commit_id = i.commit_id
                          AND (o.state = 'active' OR o.finished_at >= ${cutoff}))) d
     ORDER BY md5(commit_id || to_char(now(), 'YYYYMMDDHH24'))
     LIMIT 5000`) as Array<{ org_id: string; volume_id: string; commit_id: string }>;
  const quietBefore = now - COMMIT_FILES_QUIET_DAYS * DAY;
  const day = dayStamp(now);
  const pass = crypto.randomUUID();
  const cleared: string[] = [];
  await eachLimit(rows, 16, async (r) => {
    const dir = commitDir(s3.cfg, r.org_id, r.volume_id, r.commit_id);
    try {
      const present: string[] = [];
      for (const f of UNLANDED_COMMIT_FILES) {
        const st = await statObject(s3, `${dir}${f}`);
        if (!st) continue;
        // Written lately (or a time that cannot be read): a try is re-putting it.
        if (!(st.mtimeMs < quietBefore)) return;
        present.push(f);
      }
      const moved: string[] = [];
      const putBack = async () => {
        for (const f of moved) {
          const tk = commitTrashKey(s3.cfg, day, r.org_id, r.volume_id, r.commit_id, pass, f);
          await copyObject(s3, tk, `${dir}${f}`);
          await deleteObject(s3, tk);
        }
      };
      for (const f of present) {
        const tk = commitTrashKey(s3.cfg, day, r.org_id, r.volume_id, r.commit_id, pass, f);
        await copyObject(s3, `${dir}${f}`, tk);
        // Just before the delete: a commit that landed or a try that began
        // since the pick is alive. What was copied is dropped and what was
        // moved already goes straight back.
        if (!(await unlandedAndIdle(r.commit_id, cutoff))) {
          await deleteObject(s3, tk);
          await putBack();
          return;
        }
        await deleteObject(s3, `${dir}${f}`);
        moved.push(f);
      }
      // A row can still appear after the deletes: put the files back at once.
      if (moved.length && !(await unlandedAndIdle(r.commit_id, cutoff))) {
        await putBack();
        return;
      }
      cleared.push(r.commit_id);
    } catch (e: any) {
      console.warn(`[vol-gc] unlanded commit ${r.commit_id}: ${e?.message ?? e}`);
    }
  });
  for (let i = 0; i < cleared.length; i += 1000) {
    const ids = cleared.slice(i, i + 1000);
    // The same guards as the pick: a try that began an intent meanwhile keeps its row.
    await db.execute(sql`DELETE FROM volume_commit_intents i
      WHERE i.commit_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        AND i.state <> 'active' AND i.finished_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM volume_commit_intents o WHERE o.commit_id = i.commit_id
                         AND (o.state = 'active' OR o.finished_at >= ${cutoff}))
        AND NOT EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = i.commit_id)`);
  }
  return true;
}

/**
 * Purges the day-stamped trash of unlanded commits' files once it is
 * COMMIT_TRASH_DAYS old. A commit that has a row by then landed after all:
 * its files are copied back (unless a newer copy is there) and the trash
 * entry goes. The trash holds only what the pass above moved.
 */
async function purgeCommitTrash(now = Date.now()): Promise<number> {
  const s3 = volS3();
  if (!s3) return 0;
  const root = commitTrashRoot(s3.cfg);
  const lastDay = dayStamp(now - COMMIT_TRASH_DAYS * DAY);
  const due: Array<{ key: string; org: string; vol: string; commit: string; file: string }> = [];
  for await (const o of listObjects(s3, root)) {
    const [day, org, vol, commit, ...rest] = o.key.slice(root.length).split('/');
    if (day && day > lastDay) break; // keys sort by day: nothing after this is due
    // <commit>/<pass>/<file>; an entry from before passes had an id is <commit>/<file>.
    const file = rest.length > 1 ? rest.slice(1) : rest;
    if (!day || !org || !vol || !commit || !file.length) continue;
    due.push({ key: o.key, org, vol, commit, file: file.join('/') });
    if (due.length >= 5000) break;
  }
  if (!due.length) return 0;
  const landed = new Set<string>();
  const ids = [...new Set(due.map((d) => d.commit))];
  for (let i = 0; i < ids.length; i += 1000) {
    const got = await db.select({ id: volumeCommits.id }).from(volumeCommits).where(inArray(volumeCommits.id, ids.slice(i, i + 1000)));
    for (const g of got) landed.add(g.id);
  }
  let n = 0;
  await eachLimit(due, 16, async (d) => {
    try {
      if (landed.has(d.commit)) {
        const live = `${commitDir(s3.cfg, d.org, d.vol, d.commit)}${d.file}`;
        if (!(await statObject(s3, live))) await copyObject(s3, d.key, live);
      }
      await deleteObject(s3, d.key);
      n++;
    } catch (e: any) {
      console.warn(`[vol-gc] commit trash ${d.key}: ${e?.message ?? e}`);
    }
  });
  return n;
}

let commitCleanup: Promise<void> | null = null;

/**
 * Fire-and-forget dropUnlandedCommitFiles then purgeCommitTrash (in that
 * order, as before), one pass at a time: while one is in flight, a new one is
 * skipped, never run beside it.
 */
function startCommitFilesCleanup(cutoff: ReturnType<typeof sql>): void {
  if (commitCleanup) { console.warn('[vol-gc] commit file cleanup still running; skipped this pass'); return; }
  const p: Promise<void> = (async () => {
    await dropUnlandedCommitFiles(cutoff).catch((e) => console.warn(`[vol-gc] unlanded commit files: ${e?.message ?? e}`));
    await purgeCommitTrash().catch((e) => console.warn(`[vol-gc] commit trash: ${e?.message ?? e}`));
  })().finally(() => { if (commitCleanup === p) commitCleanup = null; });
  commitCleanup = p;
}

/** Resolves when the commit-file cleanup pass in flight (if any) has finished, or after timeoutMs. For tests. */
export async function settleCommitFilesCleanup(timeoutMs = 30_000): Promise<void> {
  const p = commitCleanup;
  if (!p) return;
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise<void>((r) => { t = setTimeout(r, timeoutMs); })]);
  clearTimeout(t);
}

async function reapEndedRows(): Promise<number> {
  const sdb = sweepDb();
  const cutoff = sql`now() - make_interval(days => ${ROW_EOL_DAYS})`;
  // Parked jobs past PARKED_EOL_DAYS, apart, to say which: each held data
  // that was never merged, and its side commit is purged 48 h after this.
  const lapsed = await sdb.execute(sql`
    DELETE FROM volume_merge_jobs WHERE id IN (SELECT j.id FROM volume_merge_jobs j
      WHERE j.state = 'failed' AND j.superseded_at IS NULL
        AND j.finished_at < now() - make_interval(days => ${PARKED_EOL_DAYS}) LIMIT 5000)
    RETURNING id, volume_id, side_commit_id, error`) as Array<{ id: string; volume_id: string; side_commit_id: string; error: string | null }>;
  for (const j of lapsed) {
    console.error(`[vol] ALERT parked merge job ${j.id} of ${j.volume_id} reached its ${PARKED_EOL_DAYS}-day end of life unmerged (${j.error ?? 'no error'}); `
      + `its side commit ${j.side_commit_id} is no longer pinned`);
    captureMessage('volume parked merge job reached its end of life unmerged', 'error', {
      alertKey: 'vol_merge_parked_lapsed', volumeId: j.volume_id, jobId: j.id, commitId: j.side_commit_id, error: j.error,
    });
  }
  // The S3 cleanup runs off to the side: a slow or unreachable store costs
  // its own pass, never the row reaping. With S3 configured, dropUnlanded owns
  // the unlanded intent rows (the hold below) whether or not its pass succeeds.
  const ownsUnlanded = volS3() !== null;
  startCommitFilesCleanup(cutoff);
  const batches: Array<ReturnType<typeof sql>> = [
    // A merged job stays while its side commit is retained: restorableCommit
    // follows it from a sub_path side commit (a re-rooted subtree) to the
    // merge commit a restore, fork or tag of it really means.
    //
    // A parked job pins its own side commit, so it never ends by age alone
    // while it holds data that can still land. It too ends when there is
    // nothing left to protect (its side commit is gone), or when it was
    // superseded. Unsuperseded, it ends at PARKED_EOL_DAYS above.
    //
    // Either kind stays, past both, while a resubmission of its mount that can
    // still land spans its side commit (from the resubmission's origin to
    // itself): ownCommitsOf reads that window, a done job is how it knows a
    // commit there already merged (without it, its old versions are
    // re-applied over newer ones), and a failed job keeps the commit row the
    // window is read from.
    //
    // The windows are worked out once, from the jobs that can still land and
    // carry a resubmit_of (normally a handful fleet-wide), not per candidate:
    // per candidate it walked every unresolved job of the volume, and a few
    // hundred queued merges took the batch past the statement timeout.
    sql`DELETE FROM volume_merge_jobs WHERE id IN (WITH spans AS MATERIALIZED (
            SELECT u.id AS uid, u.volume_id, us.mount_id, o.created_at AS lo, us.created_at AS hi
              FROM volume_merge_jobs u
              JOIN volume_commits us ON us.id = u.side_commit_id
              JOIN volume_commits o ON o.id = us.stats->>'resubmit_of'
             WHERE ${UNRESOLVED_JOB})
          SELECT j.id FROM volume_merge_jobs j
          WHERE j.state IN ('done','failed') AND j.finished_at < ${cutoff}
            AND (NOT EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = j.side_commit_id AND c.purged_at IS NULL)
              OR (j.state = 'failed' AND j.superseded_at IS NOT NULL))
            AND (j.volume_id NOT IN (SELECT volume_id FROM spans)
              OR NOT EXISTS (SELECT 1 FROM spans p JOIN volume_commits s ON s.id = j.side_commit_id
                 WHERE p.volume_id = j.volume_id AND p.uid <> j.id AND p.mount_id = s.mount_id
                   AND s.created_at BETWEEN p.lo AND p.hi))
          LIMIT 5000)`,
    sql`DELETE FROM volume_commit_intents WHERE id IN (SELECT id FROM volume_commit_intents
          WHERE state <> 'active' AND finished_at < ${cutoff}
            AND ${ownsUnlanded ? sql`(EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = commit_id) OR finished_at < now() - make_interval(days => ${UNLANDED_HOLD_DAYS}))` : sql`true`} LIMIT 5000)`,
    // An ended mount stays while a job that can still land has a side commit
    // it wrote: in drive mode that job's given is reached through the row
    // (pinnedCommitIds, dispatch), and a parked job outlives ROW_EOL_DAYS.
    // So does one its host committed through after it ended, within the
    // window: deleted, that host's next commit is refused (no such mount)
    // and retried for good.
    sql`DELETE FROM volume_mounts WHERE id IN (SELECT id FROM volume_mounts
          WHERE unmounted_at IS NOT NULL AND unmounted_at < ${cutoff}
            AND NOT (last_commit_at IS NOT NULL AND last_commit_at > unmounted_at AND last_commit_at >= ${cutoff})
            AND id NOT IN (SELECT s.mount_id FROM volume_merge_jobs u JOIN volume_commits s ON s.id = u.side_commit_id
                            WHERE ${UNRESOLVED_JOB} AND s.mount_id IS NOT NULL)
          LIMIT 5000)`,
    // A mark says when to read a live volume again; a deleted one is never read.
    sql`DELETE FROM volume_retention_marks WHERE volume_id IN (SELECT m.volume_id FROM volume_retention_marks m
          LEFT JOIN volumes v ON v.id = m.volume_id WHERE v.id IS NULL OR v.deleted_at IS NOT NULL LIMIT 5000)`,
  ];
  let n = lapsed.length;
  for (const q of batches) {
    const rows = await sdb.execute(sql`WITH d AS (${q} RETURNING 1) SELECT count(*)::int AS n FROM d`) as any[];
    n += Number(rows[0]?.n ?? 0);
  }
  return n + await reapPurgedCommits(cutoff);
}

/**
 * What one pass reaps of the purged commit rows: pages of `page`, until none
 * is left, `max` rows went, `budgetMs` ran out or the bucket refused `refused`
 * pages in a row. 5000 an hour was less than a busy fleet purges in one, so
 * the rows past their window only grew. The cap is on the bucket's account:
 * every row costs a delete per file.
 */
const REAP_LIMITS = { page: 1000, max: 50_000, budgetMs: 10 * 60_000, refused: 5 };
let reapLimits = REAP_LIMITS;
/**
 * The last row a pass read that did not get to the newest one: the next pass
 * goes on behind it, so rows that never go do not keep the same place at the
 * front of every pass. Null (also after a restart): from the oldest.
 */
let reapedTo: { at: string; id: string } | null = null;
/** Test seam: smaller limits, so a few rows make several pages (null: REAP_LIMITS), and a pass that starts at the oldest row. */
export function __setReapLimits(l: Partial<typeof REAP_LIMITS> | null): void { reapLimits = { ...REAP_LIMITS, ...l }; reapedTo = null; }

/**
 * Purged commit rows past the cutoff: their files are deleted again, then the
 * rows. A purge claims a commit (purged_at) before it deletes its files, so a
 * crash between the two, or a take-back that failed, leaves a purged row
 * whose files are still there, and no purge pass reads a purged row again:
 * this delete, idempotent, is what frees them. A row goes only once every
 * one of its files is gone (a failed delete keeps it for the next pass). A
 * purged commit may still be named by a live merge job or tag only if
 * something is badly wrong; those rows stay, the rest go.
 *
 * Oldest first, each page after the last row of the one before, so a row that
 * stays is passed once and never holds up the rows behind it. Several pages in
 * a row that lost half their deletes or more end the pass: the bucket is
 * refusing them. The next pass goes on behind them, and they have their turn
 * again once a pass has reached the newest row.
 */
async function reapPurgedCommits(cutoff: ReturnType<typeof sql>): Promise<number> {
  const sdb = sweepDb();
  const s3 = volS3();
  const { page, max, budgetMs, refused } = reapLimits;
  const kept = sql`NOT EXISTS (SELECT 1 FROM volume_merge_jobs j WHERE j.side_commit_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM volume_tags t WHERE t.commit_id = c.id)`;
  // A redacted version (vol/redact.ts) is purged and stays while its volume
  // lives: its row is the tombstone the history lists, and the redaction
  // deletes its files.
  const due = sql`c.purged_at IS NOT NULL AND c.purged_at < ${cutoff}
          AND (c.redacted_at IS NULL OR EXISTS (SELECT 1 FROM volumes v WHERE v.id = c.volume_id AND v.deleted_at IS NOT NULL))`;
  const started = Date.now();
  let n = 0, refusals = 0, at = reapedTo;
  while (n < max && refusals < refused && Date.now() - started < budgetMs) {
    const after = at ? sql`AND (c.purged_at, c.id) > (${at.at}::timestamptz, ${at.id})` : sql``;
    const rows = await sdb.execute(sql`SELECT c.id, c.org_id, c.volume_id, c.purged_at::text AS at, (${kept}) AS free
        FROM volume_commits c WHERE ${due} ${after}
        ORDER BY c.purged_at, c.id LIMIT ${page}`) as unknown as Array<{ id: string; org_id: string; volume_id: string; at: string; free: boolean }>;
    const last = rows[rows.length - 1];
    at = last && rows.length === page ? { at: last.at, id: last.id } : null;
    const todo = rows.filter((r) => r.free);
    const gone: string[] = [];
    await eachLimit(todo, 16, async (r) => {
      try {
        if (s3) {
          const dir = commitDir(s3.cfg, r.org_id, r.volume_id, r.id);
          await Promise.all(PURGED_COMMIT_FILES.map((f) => deleteCommitFile(s3, `${dir}${f}`)));
        }
        gone.push(r.id);
      } catch (e: any) {
        console.warn(`[vol-gc] reap purged commit ${r.id}: its files: ${e?.message ?? e}`);
      }
    });
    if (gone.length) {
      const [r] = await sdb.execute(sql`WITH d AS (DELETE FROM volume_commits c
          WHERE c.id IN (${sql.join(gone.map((id) => sql`${id}`), sql`, `)}) AND ${due} AND ${kept} RETURNING 1)
        SELECT count(*)::int AS n FROM d`) as any[];
      n += Number(r?.n ?? 0);
    }
    if (!at) break;
    refusals = todo.length && (todo.length - gone.length) * 2 >= todo.length ? refusals + 1 : 0;
  }
  reapedTo = at;
  if (refusals >= refused) console.warn(`[vol-gc] reap purged commits: the bucket kept the files of ${refusals} pages in a row; the next pass goes on behind them`);
  return n;
}

/**
 * Derived sub_path images nobody used for the retention window and no live
 * mount serves: drop the row (so the sweep stops counting its roots) and its
 * two root objects. Blocks are left to the sweep.
 */
export async function dropIdleSubimages(before: number): Promise<void> {
  const s3 = volS3();
  const sdb = sweepDb();
  const idle = await sdb.select().from(volumeSubimages).where(and(
    lt(volumeSubimages.lastUsedAt, new Date(before)),
    sql`NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumeSubimages.volumeId}
          AND m.mounted_commit_id = ${volumeSubimages.commitId} AND m.sub_path = ${volumeSubimages.subPath}
          AND m.unmounted_at IS NULL)`,
  )).limit(1000);
  for (const sub of idle) {
    try {
      if (s3) {
        const [v] = await sdb.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, sub.volumeId)).limit(1);
        const dir = `${orgPrefix(s3.cfg, v!.orgId)}${sub.volumeId}/sub/${sub.commitId}/${createHash('sha256').update(sub.subPath).digest('hex')}/`;
        for (const f of ['image.json', 'index.bin']) await deleteObject(s3, `${dir}${f}`);
      }
      await sdb.delete(volumeSubimages).where(and(eq(volumeSubimages.volumeId, sub.volumeId), eq(volumeSubimages.commitId, sub.commitId), eq(volumeSubimages.subPath, sub.subPath)));
    } catch (e: any) {
      console.warn(`[vol-gc] drop sub_path image ${sub.volumeId}/${sub.commitId}: ${e?.message ?? e}`);
    }
  }
}

/**
 * Purge commits expired before `before`, and deleted volumes' commits: mark
 * each purged by a claim that holds only while it is still what the read
 * found, then delete its commit dir (a failed delete takes the mark back).
 * Pages of 2000, 16 commits at a
 * time, until nothing is left or the pass has run PURGE_BUDGET_MS: at a few
 * hundred commits a second fleet-wide a fixed cap per hour fell behind for
 * good.
 */
const PURGE_BUDGET_MS = 20 * 60_000;
/** Test seam: called after each purge read, before its claims, with the ids it read. */
let afterPurgeRead: ((ids: string[]) => Promise<void> | void) | null = null;
export function __onPurgeRead(fn: typeof afterPurgeRead): void { afterPurgeRead = fn; }
/** Test seam: faults in a purge, after a commit's claim and before the take-back of a failed delete (each may throw). */
type PurgeFaults = { afterClaim?: (id: string) => Promise<void> | void; takeBack?: (id: string) => Promise<void> | void };
let purgeFaults: PurgeFaults | null = null;
export function __purgeFaults(f: PurgeFaults | null): void { purgeFaults = f; }
/** A commit's own files in its dir (commitDir): what a purge deletes, and the reaper again before the row. */
const PURGED_COMMIT_FILES = ['commit.json', 'index.bin', 'image.json', BOOT_TRACE_FILE];
/**
 * Delete one of a purged commit's files. A key that is not there is deleted:
 * many commits have no boot trace, and the reaper deletes again what the
 * purge already deleted. AWS and MinIO answer 204 for a missing key; a store
 * that answers 404 kept the reaper's row for good.
 */
const deleteCommitFile = (s3: VolS3, key: string) => deleteObject(s3, key).catch((e) => { if (!isNotFound(e)) throw e; });
async function purgeExpired(before: number, skipVolumes: ReadonlySet<string> = new Set()): Promise<number> {
  const s3 = volS3();
  if (!s3) return 0;
  const sdb = sweepDb();
  const cut = `${new Date(before).toISOString()}`;
  const started = Date.now();
  let n = 0;
  const failed = new Set<string>();
  const notSkipped = skipVolumes.size
    ? sql`AND c.volume_id NOT IN (${sql.join([...skipVolumes].map((id) => sql`${id}`), sql`, `)})`
    : sql``;
  while (Date.now() - started < PURGE_BUDGET_MS) {
    // Two index-driven legs (0112's expired index, and deleted volumes)
    // instead of one OR over a join, which the planner can only scan. A
    // commit whose inline metadata is still on its way to S3 waits: deleting
    // its dir now would race the flush writing it back.
    //
    // The deleted-volume leg probes each deleted volume's unpurged commits
    // (LATERAL, volume_commits_retention_idx). As a plain join under LIMIT the
    // planner chose a merge join that walked every unpurged commit in the
    // fleet, fetching each heap row for meta_flushed: past the 30 s
    // statement_timeout on prod (2026-10-28, 260k unpurged commits), so the
    // pass failed after its expiry work and never recorded a success. Probed
    // per volume it is 514 ms for the same 2000 rows.
    const rows = await sdb.execute(sql`
      (SELECT c.id, c.volume_id, c.org_id FROM volume_commits c
        WHERE c.purged_at IS NULL AND c.expired_at IS NOT NULL AND c.expired_at < ${cut}::timestamptz AND c.meta_flushed ${notSkipped} LIMIT 2000)
      UNION
      (SELECT c.id, c.volume_id, c.org_id FROM volumes v
        CROSS JOIN LATERAL (SELECT c.id, c.volume_id, c.org_id FROM volume_commits c
          WHERE c.volume_id = v.id AND c.purged_at IS NULL AND c.meta_flushed ${notSkipped} LIMIT 2000) c
        WHERE v.deleted_at IS NOT NULL AND v.deleted_at < ${cut}::timestamptz LIMIT 2000)
    `) as Array<{ id: string; volume_id: string; org_id: string }>;
    const todo = rows.filter((r) => !failed.has(r.id));
    if (!todo.length) break;
    if (afterPurgeRead) await afterPurgeRead(todo.map((r) => r.id));
    await eachLimit(todo, 16, async (r) => {
      const dir = commitDir(s3.cfg, r.org_id, r.volume_id, r.id);
      try {
        // Claim the commit before its files go: purged_at is written only
        // while the commit is still what the read found (expired before the
        // cut, or of a volume deleted before it). A revive since the read
        // (a never_expire visit, a new pin, a new tag: expired_at NULL where
        // purged_at is NULL) makes the claim write nothing, and the files
        // stay. Once claimed, no revive touches the row: each one writes only
        // where purged_at is NULL (gc.ts retainVolume and claimCommitObjects,
        // service.ts putTag).
        const [claimed] = await sdb.execute(sql`
          UPDATE volume_commits c SET purged_at = now(), expired_at = COALESCE(c.expired_at, now())
           WHERE c.id = ${r.id} AND c.purged_at IS NULL AND c.meta_flushed
             AND ((c.expired_at IS NOT NULL AND c.expired_at < ${cut}::timestamptz)
                  OR EXISTS (SELECT 1 FROM volumes v WHERE v.id = c.volume_id AND v.deleted_at IS NOT NULL AND v.deleted_at < ${cut}::timestamptz))
          RETURNING c.purged_at::text AS at`) as unknown as Array<{ at: string }>;
        if (!claimed) return;
        // A crash from here to the end of the deletes, or a take-back that
        // fails, leaves a claimed commit with files: the reaper deletes a
        // purged commit's files before its row (reapPurgedCommits).
        if (purgeFaults?.afterClaim) await purgeFaults.afterClaim(r.id);
        try {
          await Promise.all(PURGED_COMMIT_FILES.map((f) => deleteCommitFile(s3, `${dir}${f}`)));
        } catch (e) {
          // As before the claim: a failed delete leaves the commit unpurged
          // and as expired as the read found it (an expired_at the claim
          // wrote, from the same now() as purged_at, is taken back too), for
          // the next pass to try again. Never a redacted one: a redaction
          // that tombstoned it since the claim kept the claim's purged_at
          // (vol/redact.ts COALESCE), and a tombstone is never revived; its
          // files go with the redaction's cleanup or the reaper.
          if (purgeFaults?.takeBack) await purgeFaults.takeBack(r.id);
          await sdb.execute(sql`UPDATE volume_commits
            SET purged_at = NULL, expired_at = CASE WHEN expired_at = purged_at THEN NULL ELSE expired_at END
            WHERE id = ${r.id} AND purged_at = ${claimed.at}::timestamptz AND redacted_at IS NULL`);
          throw e;
        }
        n++;
      } catch (e: any) {
        failed.add(r.id);
        console.warn(`[vol-gc] purge ${r.id}: ${e?.message ?? e}`);
      }
    });
    if (rows.length < 2000 && todo.length === rows.length) break;
  }
  return n;
}

// ── the block sweep (daily, per org) ──────────────────────────────────────

const SWEEP_SCOPE = 'vol-block-sweep';
let SWEEP_LEASE_S = 900;
let SWEEP_TICK_MS = 60_000;
/** Tests only: a short lease and renewal tick. */
export function setSweepLeaseForTests(o: { leaseS: number; tickMs: number; stallMs?: number }): void {
  SWEEP_LEASE_S = o.leaseS; SWEEP_TICK_MS = o.tickMs;
  if (o.stallMs !== undefined) SWEEP_STALL_MS = o.stallMs;
}

async function leaseRequest(holder: string): Promise<boolean> {
  const ttl = `${SWEEP_LEASE_S} seconds`;
  const rows = await rawSql<{ holder: string }[]>`
    INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
    VALUES (${SWEEP_SCOPE}, ${holder}, now(), now(), now() + ${ttl}::interval)
    ON CONFLICT (scope) DO UPDATE
      SET holder = ${holder},
          acquired_at = CASE WHEN leader_lease.holder = ${holder} THEN leader_lease.acquired_at ELSE now() END,
          renewed_at = now(), expires_at = now() + ${ttl}::interval
      WHERE leader_lease.holder = ${holder} OR leader_lease.expires_at < now()
    RETURNING holder
  `;
  return rows.length > 0 && rows[0]!.holder === holder;
}

/**
 * Renew a lease this holder still has. Never creates one: a renewal already
 * in flight when a run ends lands after the run's own DELETE, and as the upsert
 * above it re-created the lease for a run that was over. The next run then
 * found it held by someone else and returned at once, doing nothing, for up
 * to SWEEP_LEASE_S (15 min on prod). Seen as sweepLease.int.test.ts
 * flaking in CI (2026-10-31): the steal test's run ended in ~10 ms.
 */
async function leaseRenew(holder: string): Promise<boolean> {
  const ttl = `${SWEEP_LEASE_S} seconds`;
  const rows = await rawSql<{ holder: string }[]>`
    UPDATE leader_lease SET renewed_at = now(), expires_at = now() + ${ttl}::interval
     WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}
    RETURNING holder
  `;
  return rows.length > 0;
}

/** The two lease statements, for sweepLease.int.test.ts. */
export const sweepLeaseForTests = { request: leaseRequest, renew: leaseRenew };

const GC_PARALLEL = 32;

/**
 * The block sweep's own database client: SWEEP_DB_MAX connections, named
 * platinum-cp-sweep-<pid> in pg_stat_activity.
 *
 * The walk reads Postgres GC_PARALLEL-wide in several nested places (commit
 * pages per volume, inline metadata for every root and map S3 does not have).
 * On the shared request pool (24 on prod) that was more concurrent statements
 * than the pool has connections: postgres.js then pipelines a request's
 * statement onto a busy connection behind a sweep read, so requests waited on
 * the sweep and a dropped connection failed them with it (prod 2026-10-30,
 * during an hours-long sweep). Its own client bounds the sweep at SWEEP_DB_MAX
 * statements and queues the rest there, where only the sweep waits on them.
 * The lease, billing and other once-per-org writes stay on the shared pool:
 * the lease must not queue behind the sweep it guards.
 */
let sweepClient: typeof db | null = null;
/** Tests only: build the client again, for a test that needs the real one. */
export function resetSweepClientForTests(): void { sweepClient = null; }
function sweepDb(): typeof db {
  if (!sweepClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    sweepClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, SWEEP_DB_MAX, `platinum-cp-sweep-${process.pid}`).db
      : db;
  }
  return sweepClient;
}

type OrgSweepResult = { org: string; ran: boolean; reason?: string; kept?: string; live: number; listed: number; quarantined: number; skippedRelive: number; trashDeleted: number; trashRestored: number; deletedMissing?: number; brokenRoots?: BrokenRoot[]; resumed?: boolean; paused?: boolean; infra?: boolean; billPending?: number; walk?: SweepWalkStats };
/** What one call's walk and recipe resolve read. */
type SweepWalkStats = { rootReads: number; mapReads: number; reachHits: number; recipeReads: number; recipeListed: number; wholeBlocks: number; cblkRecords: number; resolveMs: number; peakReachBytes: number };

export { trashAction };

/** Per-org sweep progress, so a sweep stopped by a restart or a lost lease resumes its shards. */
export const sweepProgressKey = (org: string) => `vol.gc.block_sweep.org.${org}`;
const VOLUME_PAGE = 500;
/**
 * Commit rows one roots() statement reads. A busy volume holds tens of
 * thousands of commits, most of them expired, scattered over the heap: the
 * same read made whole took 18.5 s for a 35k-commit volume on prod and passed
 * the 30 s statement_timeout at 41k (retention, 2026-10-28). Here it aborted
 * the big orgs' sweeps in their walk, before any shard was done (2026-10-27
 * to 29: `done` stayed empty and every retry started the org over).
 */
const ROOTS_PAGE = 2000;

/**
 * One page of a volume's kept commits, the sweep's roots, oldest first: only the
 * rows that are neither expired nor purged, along volume_commits_kept_roots_idx
 * (migrations/2026-11-09-background-sweep-indexes.sql). Exactly the rows the
 * walk keeps; `kept` stays in the answer and the walk still skips a row that is
 * not, so a database without the index answers the same set, only slower.
 *
 * PROD 2026-11-09 18:2x (read-only): volume_commits held 2.73 M rows (2 GB of
 * heap), ~16% of them kept (a 1% sample: 4,484 of 27,810), and the walk read
 * every row of a volume, purged and expired too (vol ...P25WEB9T: ~314k rows,
 * 256 kept). In 60 one-second samples of backends waiting on IO it was the top
 * reader, 156 backend-samples (2.6 backends on DataFileRead on average), ahead
 * of the chunk catalog's claims (128).
 */
export function keptCommitsPageSql(volumeId: string, from: { at: string; id: string } | null, limit = ROOTS_PAGE) {
  return sql`
    SELECT id, created_at::text AS at, image_sha, index_sha, (expired_at IS NULL AND purged_at IS NULL) AS kept
      FROM volume_commits
     WHERE volume_id = ${volumeId} AND expired_at IS NULL AND purged_at IS NULL
       ${from ? sql`AND created_at >= ${from.at}::text::timestamptz AND (created_at, id) > (${from.at}::text::timestamptz, ${from.id})` : sql``}
     ORDER BY created_at, id
     LIMIT ${limit}`;
}
// The page boundary goes in as text (created_at::text, microseconds) and is cast in SQL. Cast as
// `$n::timestamptz`, the server types the parameter timestamptz and postgres.js serializes it as
// new Date(x).toISOString() (postgres/src/types.js), milliseconds: the boundary fell below the last
// row's created_at and every page read that row again (backgroundSweepIndexes.int.test.ts saw 2
// duplicates in 428 rows over pages of 150).
/** Volumes recordSweep takes at once: its catch-up reads every commit of them since their last sweep. */
const RECORD_PAGE = 20;

/**
 * Waits before the sweep tries again to bill the volumes whose open billing
 * interval the meter held (recordSweep leaves those as they were). A meter
 * pass holds its intervals for its whole settlement, 30+ s on prod. Past the
 * last wait they are left to retryPendingSweepBills: the org's run still
 * completes, so its reclaim and its other volumes' bills stand.
 */
let billRetryWaitMs = [10_000, 20_000, 30_000];
/** Tests only: shorter waits. */
export function setSweepBillRetryWaits(ms: number[]): void { billRetryWaitMs = ms; }

/** Bills a completed sweep run could not write yet: each volume's measurement as of its run's clock. */
const sweepBillPendingKey = (org: string) => `vol.gc.block_sweep.bill.${org}`;
/**
 * The org's dedup figure as its last completed sweep measured it (sweep.ts
 * HeadDedup), for the public status page. Not billing: unique_bytes is.
 */
export const sweepDedupKey = (org: string) => `vol.gc.dedup.org.${org}`;
type SweepDedupRecord = Partial<HeadDedup> & { census?: Census };
/**
 * `fails` counts the retries (retryPendingSweepBills) whose write of this bill did not finish, and
 * `retryAfter` is when the next retry may try it again. A meter hold is not a failure.
 */
type PendingBill = { id: string; bytes: number; sweptAt: string; fails?: number; retryAfter?: string };

/**
 * How long a pending bill waits after its retry failed for the Nth time: the first failure retries on the
 * next tick, the second waits an hour, any later one six hours. Prod 2026-11-18: three bills whose catch-up
 * read never finished were retried every 10 minutes, each a 30 s statement on the request pool, about 9 of
 * every 10 minutes, and user reads from those two orgs waited 3-11 s behind them.
 */
let pendingBillBackoffMs = [0, 60 * 60_000, 6 * 60 * 60_000];
/** Tests only. */
export function setPendingBillBackoffForTests(ms: number[] | null): void { pendingBillBackoffMs = ms ?? [0, 60 * 60_000, 6 * 60 * 60_000]; }

function backedOff(b: PendingBill, now: number): PendingBill {
  const fails = (b.fails ?? 0) + 1;
  const wait = pendingBillBackoffMs[Math.min(fails, pendingBillBackoffMs.length) - 1] ?? 0;
  const { retryAfter: _was, ...rest } = b;
  return wait > 0 ? { ...rest, fails, retryAfter: new Date(now + wait).toISOString() } : { ...rest, fails };
}

/** Add `bills` to the org's pending list; a volume keeps its newest run's figure (and its retry count). */
async function savePendingBills(org: string, bills: PendingBill[]): Promise<void> {
  const key = sweepBillPendingKey(org);
  await db.transaction(async (tx: any) => {
    const [row] = await tx.execute(sql`SELECT value FROM region_state WHERE key = ${key} FOR UPDATE`) as any[];
    const by = new Map<string, PendingBill>();
    for (const b of [...((row?.value?.bills ?? []) as PendingBill[]), ...bills]) {
      const had = by.get(b.id);
      // A newer run's figure does not shorten the catch-up (it starts at the volume's swept_at), so the
      // failures and the wait carry over to it.
      if (!had) by.set(b.id, b);
      else if (had.sweptAt < b.sweptAt) {
        by.set(b.id, { ...b, ...(had.fails ? { fails: had.fails } : {}), ...(had.retryAfter ? { retryAfter: had.retryAfter } : {}) });
      }
    }
    const value = { bills: [...by.values()] };
    await tx.insert(regionState).values({ key, value, updatedBy: hostname() })
      .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostname(), updatedAt: new Date() } });
  });
}

/**
 * Record `bills` (each at its own run's clock). `left` is every bill not written: the meter held it, or
 * its write did not finish; `failed` names the latter.
 */
async function recordBills(org: string, bills: PendingBill[]): Promise<{ left: PendingBill[]; failed: Set<string> }> {
  const runs = new Map<string, PendingBill[]>();
  for (const b of bills) runs.set(b.sweptAt, [...(runs.get(b.sweptAt) ?? []), b]);
  const left: PendingBill[] = [];
  const failed = new Set<string>();
  for (const [at, run] of runs) {
    for (let i = 0; i < run.length; i += RECORD_PAGE) {
      const part = run.slice(i, i + RECORD_PAGE);
      const write = async (bs: PendingBill[], windowed = false) =>
        new Set(await dbRetry(`${org} pending bill`, () => recordSweep(bs, new Date(at), { windowed })));
      try {
        const busy = await write(part);
        left.push(...part.filter((b) => busy.has(b.id)));
      } catch (e) {
        // A page the database will not finish: one bill and six hours of its
        // commits a statement (a catch-up too long to read whole never gets
        // shorter by being retried), and a bill that still will not finish
        // stays pending instead of failing the retry for every other bill
        // (see the sweep's own bill loop).
        if (!(isInfrastructureDbError(e) || connectionReset(e))) throw e;
        for (const b of part) {
          try {
            if ((await write([b], true)).has(b.id)) left.push(b);
          } catch (e1) {
            if (!(isInfrastructureDbError(e1) || connectionReset(e1))) throw e1;
            console.warn(`[vol-gc] sweep ${org}: pending bill of ${b.id} did not finish (${(e1 as Error)?.message ?? e1}); still pending`);
            left.push(b);
            failed.add(b.id);
          }
        }
      }
    }
  }
  return { left, failed };
}

/**
 * Write the bills completed sweeps left pending because the meter held their
 * intervals. Idempotent like the sweep's own write: a volume recorded since,
 * at that run's clock or by a later run, is skipped (a later run's measurement
 * covers it), and its growth is billed back only from the swept_at it still has.
 */
export async function retryPendingSweepBills(): Promise<{ written: number; pending: number; waiting: number }> {
  const out = { written: 0, pending: 0, waiting: 0 };
  const rows = await db.execute(sql`SELECT key, value, updated_at::text AS v FROM region_state
    WHERE key LIKE ${sweepBillPendingKey('') + '%'}`) as Array<{ key: string; value: { bills?: PendingBill[] }; v: string }>;
  for (const row of rows) {
    const org = row.key.slice(sweepBillPendingKey('').length);
    const bills = row.value?.bills ?? [];
    const now = Date.now();
    // A bill whose last retries did not finish waits out its backoff untouched.
    const waiting = bills.filter((b) => b.retryAfter && Date.parse(b.retryAfter) > now);
    const due = bills.filter((b) => !waiting.includes(b));
    out.waiting += waiting.length;
    out.pending += waiting.length;
    if (!due.length) continue;
    try {
      const { left, failed } = await recordBills(org, due);
      out.written += due.length - left.length;
      out.pending += left.length;
      const next = [...waiting, ...left.map((b) => (failed.has(b.id) ? backedOff(b, now) : b))];
      for (const b of next) {
        if (failed.has(b.id) && b.retryAfter) console.warn(`[vol-gc] sweep ${org}: pending bill of ${b.id} failed ${b.fails} retries; next try after ${b.retryAfter}`);
      }
      // Only the list read here: a sweep that added to it meanwhile keeps its own.
      if (!next.length) await db.execute(sql`DELETE FROM region_state WHERE key = ${row.key} AND updated_at::text = ${row.v}`);
      else if (left.length < due.length || failed.size) {
        await db.execute(sql`UPDATE region_state SET value = ${JSON.stringify({ bills: next })}::jsonb, updated_by = ${hostname()}, updated_at = now()
          WHERE key = ${row.key} AND updated_at::text = ${row.v}`);
      }
    } catch (e: any) {
      out.pending += due.length;
      console.warn(`[vol-gc] pending sweep bills of ${org}: ${e?.message ?? e}`);
    }
  }
  if (out.pending) {
    console.warn(`[vol-gc] sweep bills: ${out.pending} volume(s) still pending (held by the meter, or not finished)`
      + `${out.waiting ? `; ${out.waiting} waiting out a backoff` : ''}; the rest retried on the next tick`);
  }
  return out;
}

/**
 * Waits before a sweep statement the database failed (a dropped connection, a
 * statement timeout, a cancelled query) runs again. A blip costs that one
 * statement a retry, not the org its pass: the walk and the finished shards
 * stand. Past the last wait the error is the pass's (sweepOrg reports it).
 */
let dbRetryWaitMs = [1_000, 5_000, 15_000];
/** Tests only: shorter waits. */
export function setSweepDbRetryWaits(ms: number[]): void { dbRetryWaitMs = ms; }

async function dbRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e: any) {
      if (halted() || i >= dbRetryWaitMs.length || !(isInfrastructureDbError(e) || connectionReset(e))) throw e;
      console.warn(`[vol-gc] sweep ${what}: ${e?.message ?? e}; retrying`);
      await pause(dbRetryWaitMs[i]!);
    }
  }
}

/**
 * The sweep engine's IO for one org: Postgres for roots and held state, the
 * bucket for objects. Exported for the _platform sweep (platformSweep.ts),
 * which walks every org's volumes through it.
 */
export function orgSweepIO(s3: VolS3, org: string, trashMs: number, now: number): SweepIO {
  const sdb = sweepDb();
  const readObj = async (kind: ObjKind, sha: string): Promise<Uint8Array | null> =>
    await getObject(s3, objKey(s3.cfg, org, kind, sha))
      ?? await getObject(s3, platformObjKey(s3.cfg, kind, sha))
      ?? await getObject(s3, trashKey(s3.cfg, org, kind, sha))
      // Inline metadata not flushed yet (meta.ts): held in Postgres.
      ?? (kind === 'maps' ? await loadMetaBody(org, 'maps', sha, null, sdb) : null)
      // Quarantined by the _platform sweep (platformSweep.ts): a segment a
      // live commit names is restored by that sweep's next trash pass, and
      // read here meanwhile, so this org's walk still sees its blocks.
      ?? await getObject(s3, platformTrashKey(s3.cfg, kind, sha));
  const list = async function* (prefix: string): AsyncGenerator<SweepListed> { yield* listObjects(s3, prefix); };
  const progressKey = sweepProgressKey(org);
  return {
    // Retained commits of live volumes and of volumes deleted within the
    // trash window, a page of volumes at a time, oldest first.
    async *volumes() {
      let after: { at: Date; id: string } | null = null;
      for (;;) {
        const from = after;
        const page: Array<typeof volumes.$inferSelect> = await dbRetry(`${org} volumes`, () => sdb.select().from(volumes).where(and(eq(volumes.orgId, org), eq(volumes.driver, 'vold'),
          // A raw fragment binds as text: postgres.js refuses a Date here.
          sql`(${volumes.deletedAt} IS NULL OR ${volumes.deletedAt} > ${new Date(now - trashMs).toISOString()}::timestamptz)`,
          from ? sql`(${volumes.createdAt}, ${volumes.id}) > (${from.at.toISOString()}::timestamptz, ${from.id})` : undefined))
          .orderBy(volumes.createdAt, volumes.id).limit(VOLUME_PAGE));
        if (!page.length) return;
        // A format 1 root disk with no-flip passes (vol/convert.ts) keeps the
        // recipes and packs of what it reaches, as a chunked volume does: its
        // blocks stay whole too (reachSink adds to the walk, never replaces it).
        const fmt1 = page.filter((v) => Number(v.volFormat ?? 1) < 2 && !v.deletedAt).map((v) => v.id);
        const preconverted = new Set<string>(fmt1.length ? (await dbRetry(`${org} preconverted`, () => sdb.execute(sql`
          SELECT DISTINCT payload->>'volumeId' AS id FROM host_commands
           WHERE payload->>'volumeId' IN (${sql.join(fmt1.map((id) => sql`${id}`), sql`, `)}) AND op = 'volume.gateway.convert'
             AND created_at > now() - make_interval(days => ${PRECONVERT_KEEP_DAYS}) AND COALESCE((payload->>'noFlip')::boolean, false)`)) as Array<{ id: string }>).map((r) => r.id) : []);
        yield page.map((v) => {
          // Shared volumes also mark metadata-service chunks (sharedfsReach.ts)
          // alongside any retained commit roots.
          // Ranked after every block volume, so an object both reach is
          // billed to the block volume; the shared meter bills its own.
          if (v.fsType === 'sharedfs') {
            return { id: v.id, ageKey: `~~${v.createdAt.toISOString()}|${v.id}`, deleted: !!v.deletedAt, chunked: true, sharedfs: true, logicalBytes: Number(v.logicalBytes ?? 0) };
          }
          const chunked = Number(v.volFormat ?? 1) >= 2;
          // The dedup figure's volumes (sweep.ts HeadDedup): live format 2
          // data volumes, not a sandbox's root disk.
          const measured = chunked && !v.deletedAt && v.headCommitId && v.mountPath !== '/';
          return {
            id: v.id, ageKey: `${v.createdAt.toISOString()}|${v.id}`, deleted: !!v.deletedAt, chunked: chunked || preconverted.has(v.id),
            logicalBytes: Number(v.logicalBytes ?? 0),
            head: measured ? { commitId: v.headCommitId!, logicalBytes: Number(v.logicalBytes), fork: !!v.forkedFromVolumeId } : undefined,
            // Lets a broken old version fence itself (sweep.ts walkRoots); never the head.
            headCommitId: !v.deletedAt && v.headCommitId ? v.headCommitId : undefined,
          };
        });
        if (page.length < VOLUME_PAGE) return;
        const last = page[page.length - 1]!;
        after = { at: last.createdAt, id: last.id };
      }
    },
    async roots(v) {
      // The volume's retained commits, ROOTS_PAGE rows a statement in
      // (created_at, id) order (keptCommitsPageSql). A commit made while this
      // reads is no less safe than one made after it: what it reaches is
      // younger than the trash window, or claimed.
      const roots: SweepRoot[] = [];
      let after: { at: string; id: string } | null = null;
      for (;;) {
        const from: { at: string; id: string } | null = after;
        const page = await dbRetry(`${org} roots of ${v.id}`, () => sdb.execute(keptCommitsPageSql(v.id, from))) as Array<{ id: string; at: string; image_sha: string; index_sha: string | null; kept: boolean }>;
        for (const c of page) {
          if (!c.kept) continue;
          const dir = commitDir(s3.cfg, org, v.id, c.id);
          // A commit accepted without its index (ptxp-v2 P1) is rooted by its
          // image alone until the index lands: its pages are only uploaded
          // right before the host reports them.
          roots.push({ imageKey: `${dir}image.json`, indexKey: `${dir}index.bin`, commitId: c.id, imageSha: c.image_sha, indexSha: c.index_sha ?? undefined, indexPending: c.index_sha == null, createdAtMs: Date.parse(c.at) });
        }
        if (page.length < ROOTS_PAGE) break;
        const last = page[page.length - 1]!;
        after = { at: last.at, id: last.id };
      }
      for (const sub of await dbRetry(`${org} subimages of ${v.id}`, () => sdb.select().from(volumeSubimages).where(eq(volumeSubimages.volumeId, v.id)))) {
        const dir = `${orgPrefix(s3.cfg, org)}${v.id}/sub/${sub.commitId}/${createHash('sha256').update(sub.subPath).digest('hex')}/`;
        // With its shas: a (commit, sub_path) derived again (recordSubimage
        // upserts the new shas onto the same key) is other bytes at the same
        // keys. Identified by its keys alone, it matched the volume's recorded
        // reach, the new build's maps and pages were never walked, and they
        // were reclaimed as garbage once past the trash window.
        roots.push({ imageKey: `${dir}image.json`, indexKey: `${dir}index.bin`, imageSha: sub.imageSha, indexSha: sub.indexSha });
      }
      return roots;
    },
    async readRoot(r) {
      // A commit's root may still be held in Postgres (inline metadata).
      const [img, idx] = await Promise.all([
        r.imageSha ? readWithMetaFallback(s3, r.imageKey, org, 'image', r.imageSha, r.commitId, sdb) : getObject(s3, r.imageKey),
        r.indexSha ? readWithMetaFallback(s3, r.indexKey, org, 'index', r.indexSha, r.commitId, sdb) : getObject(s3, r.indexKey),
      ]);
      if (!img) return null;
      // Index pending: whatever index.bin is already there keeps its pages;
      // none yet is not a missing root.
      if (!idx) return r.indexPending ? { segments: parseImageJson(img).segments, pages: [] } : null;
      const root = parseIndexRoot(idx);
      return { segments: parseImageJson(img).segments, pages: [...root.pages, ...root.inoPages] };
    },
    async readMap(sha) {
      const body = await readObj('maps', sha);
      return body ? mapSegmentRaw(body) : null;
    },
    // Format 2: a block's recipe, from the org or its trash (a block stored
    // whole has none; one only on _platform is the empty image's, whole).
    async readRecipe(sha) {
      const body = await getObject(s3, objKey(s3.cfg, org, 'recipes', sha)) ?? await getObject(s3, trashKey(s3.cfg, org, 'recipes', sha));
      // The packs exactly as before; the chunk table only when the dedup
      // figure asks, for a head's block.
      return body ? { packs: recipePacksRaw(body), chunks: () => recipeRefsRaw(body).chunks } : null;
    },
    async chunked() {
      const [row] = await dbRetry(`${org} format`, () => sdb.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.orgId, org), sql`(${volumes.volFormat} >= 2 OR ${volumes.fsType} = 'sharedfs')`)).limit(1));
      return !!row;
    },
    sharedReach: (v) => sharedfsReach(v.id),
    async forgetPacks(shas) { await dbRetry(`${org} forget packs`, () => forgetPacks(org, shas)); },
    // Held metadata and fast-acked blocks not in S3 yet are live whatever
    // the walk saw: a commit may reference them before they land.
    async held() {
      const out = new Set<string>();
      const h = await dbRetry(`${org} held metadata`, () => heldMetaShas(org));
      for (const x of h.shas) out.add(x);
      for (const m of h.maps) for (const b of parseMapSegment(m)) out.add(b);
      for (const x of await dbRetry(`${org} pending blocks`, () => pendingBlockShas(org))) out.add(x);
      // What `peer` mounts acknowledged and no commit holds yet: their flush
      // chains name it (flushChainHeld.ts). Only volumes that run, or ran,
      // fsync-class have chains.
      const fsync = await dbRetry(`${org} fsync volumes`, () => sdb.execute(sql`
        SELECT v.id FROM volumes v WHERE v.org_id = ${org} AND v.deleted_at IS NULL AND v.fs_type = 'block'
           AND (v.durability = 'fsync' OR EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = v.id AND m.opened_durability = 'peer'))`)) as Array<{ id: string }>;
      const chainIO = {
        list,
        get: (key: string) => getObject(s3, key),
        readBlock: (sha: string) => readObj('blocks', sha),
        async newestLanded(volumeId: string, ids: string[]) {
          const [row] = await dbRetry(`${org} landed commits of ${volumeId}`, () => sdb.select({ id: volumeCommits.id }).from(volumeCommits)
            .where(and(eq(volumeCommits.volumeId, volumeId), inArray(volumeCommits.id, ids))).orderBy(sql`${volumeCommits.createdAt} DESC`).limit(1));
          return row?.id ?? null;
        },
      };
      for (const v of fsync) {
        try {
          await flushChainShas(chainIO, v.id, `${orgPrefix(s3.cfg, org)}${v.id}/`, out);
        } catch (e) {
          if (e instanceof FlushChainUnreadable) throw new SweepAbort(`flush chain of ${v.id}: ${e.message}`);
          throw e;
        }
      }
      return out;
    },
    async oldestIntentMs() {
      const [oi] = await dbRetry(`${org} oldest intent`, () => sdb.select({ t: sql<Date | null>`min(${volumeCommitIntents.createdAt})` }).from(volumeCommitIntents)
        .where(and(eq(volumeCommitIntents.orgId, org), eq(volumeCommitIntents.state, 'active'))));
      return oi?.t ? new Date(oi.t).getTime() : null;
    },
    listObjects: (kind, shard) => list(`${orgPrefix(s3.cfg, org)}${kind}/${shard}`),
    listTrash: (kind, shard) => list(`${orgPrefix(s3.cfg, org)}trash/${kind}/${shard}`),
    objKey: (kind, sha) => objKey(s3.cfg, org, kind, sha),
    trashKey: (kind, sha) => trashKey(s3.cfg, org, kind, sha),
    stat: (key) => statObject(s3, key),
    copy: async (src, dst) => { await copyObject(s3, src, dst); },
    unreadable: (key) => objectBytesLost(s3, key),
    transient: isTransientS3Error,
    del: async (key) => { await deleteObject(s3, key); },
    async loadProgress() {
      const [row] = await dbRetry(`${org} progress`, () => sdb.select().from(regionState).where(eq(regionState.key, progressKey)).limit(1));
      return (row?.value as SweepProgress | undefined) ?? null;
    },
    async saveProgress(p) {
      await dbRetry(`${org} save progress`, () => sdb.insert(regionState).values({ key: progressKey, value: p, updatedBy: hostname() })
        .onConflictDoUpdate({ target: regionState.key, set: { value: p, updatedBy: hostname(), updatedAt: new Date() } }));
    },
    // A live volume's recorded reach, next to its commits. Outside the
    // blocks/maps/idx prefixes, so no sweep ever lists it as a candidate.
    // Streamed a part at a time: a big volume's record is tens of MiB.
    loadReach: (v, dst) => loadRecord(reachKey(s3, org, v.id), dst),
    saveReach: (v, src) => withS3Retry(() => putObject(s3, reachKey(s3, org, v.id), Bun.file(src))),
    dropReach: (v) => deleteObject(s3, reachKey(s3, org, v.id)),
    // The dedup figure's record of a volume's head blocks, beside it.
    loadHead: (v, dst) => loadRecord(headKey(s3, org, v.id), dst),
    saveHead: (v, src) => withS3Retry(() => putObject(s3, headKey(s3, org, v.id), Bun.file(src))),
    dropHead: (v) => deleteObject(s3, headKey(s3, org, v.id)),
  };
  /** A record, streamed a part at a time to the local file `dst`; false when there is none. */
  async function loadRecord(key: string, dst: string): Promise<boolean> {
    const fh = await open(dst, 'w');
    try {
      for (let at = 0; ;) {
        const part = await getObjectRange(s3, key, at, at + REACH_PART_BYTES);
        if (part === null) return false;
        await fh.write(part);
        // Short: the last part (or a server that ignored Range sent it whole).
        if (part.length !== REACH_PART_BYTES) return true;
        at += part.length;
      }
    } finally { await fh.close(); }
  }
}

/**
 * Why this process cannot read the reach of an org's shared volumes (one
 * live, or deleted within the trash window: the volumes the walk takes), or
 * null when it can or the org has none: the shared volume service is not
 * configured here (PT_SHAREDFS_FILES_URL / _TOKEN), or its file API does not
 * answer. Read once per sweepOrg call; a service lost later in the walk still
 * aborts the org (sharedfsReach.ts).
 */
async function sharedReachMissing(org: string, trashFrom: number): Promise<string | null> {
  const [row] = await dbRetry(`${org} shared volumes`, () => db.execute(sql`
    SELECT 1 AS x FROM volumes WHERE org_id = ${org} AND driver = 'vold' AND fs_type = 'sharedfs'
       AND (deleted_at IS NULL OR deleted_at > ${new Date(trashFrom).toISOString()}::timestamptz) LIMIT 1`)) as any[];
  if (!row) return null;
  if (!sharedfsFilesConfigured()) return 'the org has shared volumes and this process is not connected to the shared volume service (PT_SHAREDFS_FILES_URL / PT_SHAREDFS_FILES_TOKEN unset)';
  if (!(await sharedfsFilesReachable())) return 'the org has shared volumes and the shared volume service does not answer';
  return null;
}

const reachKey = (s3: VolS3, org: string, volumeId: string) => `${orgPrefix(s3.cfg, org)}${volumeId}/sweep-reach.bin`;
const headKey = (s3: VolS3, org: string, volumeId: string) => `${orgPrefix(s3.cfg, org)}${volumeId}/sweep-head.bin`;

/**
 * One org's sweep, a sha-prefix shard at a time (sweep.ts), so the org's
 * listing and live set are never held whole. Fails closed per shard: an abort
 * deletes nothing in the shards it had not finished, keeps what finished for
 * the next run to resume from, and leaves swept_bytes and the bill untouched.
 * `sliceMs` after its walk it stops between passes (paused) and the next call resumes.
 */
export async function sweepOrg(org: string, opts: { dryRun?: boolean; now?: number; shards?: number; shardsPerPass?: number; alive?: () => void; sliceMs?: number; detached?: boolean; headSampleMax?: number; spillBudget?: number } = {}): Promise<OrgSweepResult> {
  const now = opts.now ?? Date.now();
  const res: OrgSweepResult = { org, ran: false, live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0 };
  const s3 = volS3();
  if (!s3) return { ...res, reason: 'object storage not configured' };
  const trashMs = historyPolicy().trashMs;
  const io = orgSweepIO(s3, org, trashMs, now);
  if (opts.detached) {
    // Apart from the org's real runs: neither resumes their progress nor
    // leaves its own, and records no reach (see sweepOrgHoldingLease).
    io.loadProgress = async () => null;
    io.saveProgress = async () => {};
    io.saveReach = undefined;
    io.dropReach = undefined;
    io.saveHead = undefined;
    io.dropHead = undefined;
  }
  try {
    // Inline metadata that should have reached S3 long ago: something is
    // wrong with the flush, and what those commits reach is not certain.
    const [stuck] = await dbRetry(`${org} unflushed metadata`, () => db.execute(sql`
      SELECT count(*)::int AS n FROM volume_commits WHERE org_id = ${org} AND meta_flushed = false
         AND created_at < ${new Date(now - META_UNFLUSHED_SWEEP_BLOCK_MS).toISOString()}::timestamptz`)) as any[];
    if (Number(stuck?.n ?? 0) > 0) throw new SweepAbort(`${stuck.n} commit(s) have held inline metadata unflushed for over an hour`);
    // A shared volume's chunks sit in this org's store, and only its
    // metadata service can name them. Without it the org's block volumes are
    // still walked and billed, and nothing is deleted (sweep.ts `keep`).
    const keep = await sharedReachMissing(org, now - trashMs);
    if (keep) {
      res.kept = keep;
      console.warn(`[vol-gc] sweep ${org}: ${keep}; billing as usual, deleting nothing this run`);
      captureMessage('volume block sweep ran without deletes: shared volume service out of reach', 'warning', { alertKey: 'vol_sweep_shared_unreachable', org, reason: keep });
    }
    const out = await sweepSharded(io, { now, trashMs, label: org, dryRun: opts.dryRun, keep: !!keep, parallel: GC_PARALLEL, shards: opts.shards, shardsPerPass: opts.shardsPerPass, alive: opts.alive, sliceMs: opts.sliceMs, headSampleMax: opts.headSampleMax, spillBudget: opts.spillBudget });
    Object.assign(res, { live: out.live, listed: out.listed, quarantined: out.quarantined, skippedRelive: out.skippedRelive, trashDeleted: out.trashDeleted, trashRestored: out.trashRestored });
    const walk: SweepWalkStats = { rootReads: out.rootReads, mapReads: out.mapReads, reachHits: out.reachHits, recipeReads: out.recipeReads, recipeListed: out.recipeListed, wholeBlocks: out.wholeBlocks, cblkRecords: out.cblkRecords, resolveMs: out.resolveMs, peakReachBytes: out.peakReachBytes };
    res.walk = walk;
    console.log(`[vol-gc] sweep ${org} walk: walks=${out.walks} roots=${walk.rootReads} maps=${walk.mapReads} reach_hits=${walk.reachHits} recipes_listed=${walk.recipeListed} recipe_reads=${walk.recipeReads} whole_blocks=${walk.wholeBlocks} cblk=${walk.cblkRecords} resolve_ms=${walk.resolveMs} peak_reach_bytes=${walk.peakReachBytes} peak_spill_bytes=${out.peakSpillBytes} block_spill_bytes=${out.blockSpillBytes}`);
    if (out.resumed) res.resumed = true;
    if (out.deletedMissing) {
      res.deletedMissing = out.deletedMissing;
      console.warn(`[vol-gc] sweep ${org}: ${out.deletedMissing} object(s) of recently deleted volumes are already gone; skipped`);
    }
    const fenced = out.brokenRoots?.filter((b) => !b.held) ?? [];
    if (out.brokenRoots?.length) res.brokenRoots = out.brokenRoots;
    if (fenced.length) {
      // Old versions (never a head) that name a map segment no store holds:
      // fenced, so the org's sweep went on. That version cannot be read back
      // whole; the volume's head and every other version are unaffected.
      const list = fenced.slice(0, 10).map((b) => `${b.volumeId} commit ${b.commitId} maps/${b.segment}`).join('; ');
      console.warn(`[vol-gc] sweep ${org}: ${fenced.length} retained old version(s) name a missing map segment, fenced (the rest of what they reach is kept): ${list}`);
      captureMessage('volume block sweep fenced a broken old version', 'warning', { alertKey: 'vol_sweep_broken_root', org, count: fenced.length, broken: fenced.slice(0, 10) });
    }
    /** Volumes this run could not walk whole: their bill is not recorded from it. */
    const unmeasured = new Set([...(out.brokenRoots ?? []).filter((b) => b.held).map((b) => b.volumeId), ...(out.heldVolumes ?? [])]);
    if (out.held) {
      // A live volume that cannot be walked whole (its head names a map
      // segment no store holds, or a commit root is gone), or a store that
      // failed more candidate copies than sweep.ts allows. Either used to abort
      // the org's whole sweep, every run: no volume of the org was measured,
      // so every volume's stored-bytes estimate kept adding raw uploads until
      // writes were refused (prod 2026-12-15: Kortix, unmeasured since 12-01,
      // a ~82 GiB volume counted at 400 GiB). Now the org is still walked and
      // billed and nothing more of it is deleted from that point (a store hold
      // comes mid-pass, after what it had already moved); the broken volumes
      // keep their last measurement (never billed from a partial walk) until
      // repaired.
      res.kept = res.kept ? `${res.kept}; held: ${out.held}` : `held: ${out.held}`;
      const vols = [...unmeasured];
      console.warn(`[vol-gc] sweep ${org}: ${out.held}; billing as usual, deleting nothing more this run`);
      captureMessage(`volume block sweep held its deletes: ${vols.length ? 'a live volume cannot be walked whole' : 'the object store failed too many candidate copies'}`, 'error', { alertKey: 'vol_sweep_held', org, reason: out.held, volumes: vols.slice(0, 10) });
    }
    if (!out.complete) {
      res.paused = true;
      res.ran = true;
      return res;
    }
    if (!opts.dryRun && !opts.detached) {
      // Recipe bundles are a read accelerator derived from the recipes, never
      // listed or reached by the sweep above: dropped by age here. Best effort,
      // after the sweep, and never part of its result.
      await reapRecipeBundles(volBundleReapIO(s3), `${orgPrefix(s3.cfg, org)}rbundles/`, now)
        .then((r) => { if (r.deleted) console.log(`[vol-gc] sweep ${org}: ${r.deleted} of ${r.listed} recipe bundles dropped by age`); })
        .catch((e: any) => console.warn(`[vol-gc] sweep ${org}: recipe bundles not reaped: ${e?.message ?? e}`));
    }
    if (!opts.dryRun && !opts.detached && (out.heads || out.census)) {
      // A figure for the status page only: written before the bill (a bill
      // left pending must not lose it), and failing to write it fails nothing.
      // The dedup figure, and beside it the org's storage census.
      const value: SweepDedupRecord = { ...(out.heads ?? {}), ...(out.census ? { census: out.census } : {}) };
      // Without a fresh dedup figure the census is merged into the row, never over its last figure.
      const set = out.heads ? value : sql`${regionState.value} || ${JSON.stringify(value)}::jsonb`;
      await db.insert(regionState).values({ key: sweepDedupKey(org), value, updatedBy: hostname() })
        .onConflictDoUpdate({ target: regionState.key, set: { value: set, updatedBy: hostname(), updatedAt: new Date() } })
        .catch((e: any) => console.warn(`[vol-gc] sweep ${org}: dedup figure not saved: ${e?.message ?? e}`));
    }
    if (!opts.dryRun && !opts.detached && out.bill) {
      // Measured bytes, a page at a time, as of the run's clock (a resumed
      // run's first start): live volumes bill them from now, and growth since
      // the last sweep, deleted volumes' included, is billed back to its
      // commits (recordSweep). RECORD_PAGE volumes a statement, each page
      // retried alone: recordSweep is idempotent per run (a volume recorded
      // at this clock is skipped), so a retry, or a later call resuming this
      // finished run from its progress, never bills growth twice. The
      // progress (every shard done, the whole bill) stays until all are in.
      const sweptAt = new Date(out.now);
      // A volume whose open interval the meter holds is not written (it
      // would wait out statement_timeout behind the meter's pass): tried
      // again after a wait, then left pending (retryPendingSweepBills).
      let held: PendingBill[] = [];
      for await (const page of io.volumes()) {
        for (let at = 0; at < page.length; at += RECORD_PAGE) {
          const part = page.slice(at, at + RECORD_PAGE).filter((v) => !v.sharedfs && !unmeasured.has(v.id)).map((v) => ({ id: v.id, bytes: out.bill!.get(v.id) ?? 0 }));
          if (!part.length) continue; // shared volumes: billed by their own meter (sharedfsMeter.ts)
          const busy = new Set<string>();
          try {
            for (const id of await dbRetry(`${org} bill`, () => recordSweep(part, sweptAt))) busy.add(id);
          } catch (e) {
            // A page the database will not finish: one volume, and six hours
            // of its commits, a statement. A volume whose catch-up is too long
            // to read whole (2026-11-18: 13 days of commits, every try past
            // statement_timeout) is billed in parts instead of never.
            if (!(isInfrastructureDbError(e) || connectionReset(e))) throw e;
            for (const one of part) {
              try {
                for (const id of await dbRetry(`${org} bill of ${one.id}`, () => recordSweep([one], sweptAt, { windowed: true }))) busy.add(id);
              } catch (e1) {
                // A volume whose own statement the database will not finish
                // either is left pending like a held one, never fatal to the
                // org: the walk and reclaim are done, and throwing here threw
                // them away. Prod 2026-11-15: Kortix's bill of one volume hit
                // statement_timeout on every try, the org aborted with nothing
                // deleted, and each of the run's 4 retries re-walked Kortix
                // (38-55 min) to fail the same way; its progress never cleared.
                if (!(isInfrastructureDbError(e1) || connectionReset(e1))) throw e1;
                console.warn(`[vol-gc] sweep ${org}: bill of ${one.id} did not finish (${(e1 as Error)?.message ?? e1}); left pending`);
                busy.add(one.id);
              }
            }
          }
          held.push(...part.filter((p) => busy.has(p.id)).map((p) => ({ ...p, sweptAt: sweptAt.toISOString() })));
          opts.alive?.();
        }
      }
      for (const ms of billRetryWaitMs) {
        if (!held.length) break;
        await pause(ms);
        opts.alive?.();
        held = (await recordBills(org, held)).left;
      }
      if (held.length) {
        // Saved before the progress goes: the run is complete either way.
        await dbRetry(`${org} save pending bills`, () => savePendingBills(org, held));
        res.billPending = held.length;
        console.warn(`[vol-gc] sweep ${org}: ${held.length} volume bill(s) left pending (held by the meter, or not finished)`);
      }
      await dbRetry(`${org} clear progress`, () => db.delete(regionState).where(eq(regionState.key, sweepProgressKey(org))));
    }
    res.ran = true;
    return res;
  } catch (e: any) {
    const out: OrgSweepResult = { ...res, reason: `aborted, nothing deleted in this pass: ${e?.message ?? e}` };
    if (isInfrastructureDbError(e) || connectionReset(e)) out.infra = true;
    return out;
  }
}

// A connection the database drops mid-read reaches us as CONNECTION_CLOSED or,
// when the reset beats the close, as a bare ECONNRESET from the socket (CI,
// 2026-10-14: the same pg_terminate_backend produced either). Both are the
// blip the retry exists for. Kept here rather than in isInfrastructureDbError,
// which also classifies request-path errors, where a reset from S3 or a fetch
// is not a database fault.
function connectionReset(e: unknown): boolean {
  for (let x: any = e, i = 0; x && i < 5; x = x.cause, i++) {
    if (x.code === 'ECONNRESET' || /\bECONNRESET\b/.test(String(x.message ?? ''))) return true;
  }
  return false;
}

/** Wall time for one org's passes per round, after its walk, before the next org's turn; it resumes in the next round. */
const ORG_SLICE_MS = 20 * 60_000;

/**
 * Waits before re-sweeping an org whose sweep the DATABASE aborted (a dropped
 * or terminated connection, not anything about the org). A completed run is not
 * due again for a day, so without these an abort of a few seconds cost the org
 * a day of bill and reclaim: prod 2026-10-14 09:25, three orgs, connections
 * terminated for ~25 min. Finished shards are kept, so a retry resumes rather
 * than starting over. Past the last wait the abort stands and pages.
 */
const INFRA_RETRY_WAIT_MS = [2, 5, 10, 15].map((m) => m * 60_000);

/**
 * A sweep that reports no progress for this long is taken to be wedged: its
 * lease is let go so another control plane can run. Far past any one step's
 * length (a statement is cut at 30 s, a retry chain at a few minutes).
 */
let SWEEP_STALL_MS = 60 * 60_000;

/**
 * Stopping for a deploy. The control plane is restarted many times a day
 * (prod 2026-10-30: ~12), and a run killed with its process kept its lease
 * until it expired (15 min), then waited out the hour's retry: a big org's
 * run made a pass or two between restarts and the sweep never completed
 * (lastSuccessAt 3 days old). On SIGTERM the run stops at its next progress
 * check, before any further batch of deletes; what it finished is saved per
 * shard, its lease is let go, and the run is recorded as interrupted, so the
 * next control plane resumes it on its next tick.
 */
const SHUTDOWN_REASON = 'the control plane is shutting down';
let stopRequested = false;

// vol.gc.block_sweep_paused, read live. Prod 2026-10-30: the sweep had not
// completed in 3 days, every new control plane picked it up within minutes,
// and its S3 listing streams held ~1.9 GB of buffers (heap snapshot) while the
// process degraded toward a pegged main thread. A pause stops a running sweep
// at its next progress check exactly as a shutdown does (finished shards
// saved, lease released, run recorded interrupted) and starts no new one. The
// sweep only deletes unreferenced objects, so pausing it only delays
// reclamation and the volume bill's unique bytes.
const PAUSED_REASON = 'paused by vol.gc.block_sweep_paused';
const sweepPaused = (): boolean => { try { return cfgBool(K.VOL_BLOCK_SWEEP_PAUSED); } catch { return false; } };
/** Whether vol.gc.block_sweep_paused is set (as this process last read it). */
export const blockSweepPaused = sweepPaused;
/**
 * Who set the pause and when, for the line a paused unit logs every tick
 * (a pause left on for a day said nothing anywhere: prod 2026-10-31). Never
 * throws: '' when the row cannot be read.
 */
export async function blockSweepPauseDetail(): Promise<string> {
  try {
    const [row] = await db.select({ by: appConfig.updatedBy, at: appConfig.updatedAt }).from(appConfig).where(eq(appConfig.key, K.VOL_BLOCK_SWEEP_PAUSED)).limit(1);
    return row ? `set by ${row.by ?? '?'} at ${new Date(row.at).toISOString()}` : '';
  } catch { return ''; }
}
const halted = (): boolean => stopRequested || sweepPaused();
const haltReason = (): string => (stopRequested ? SHUTDOWN_REASON : PAUSED_REASON);
let wakeStop: () => void = () => {};
let stopped = new Promise<void>((r) => { wakeStop = r; });
let activeRun: Promise<unknown> | null = null;
/** Lets the running sweep's lease go now and records it interrupted (set while a run holds the lease). */
let releaseActive: (() => Promise<void>) | null = null;

/** Sleep `ms`, or less once a stop is requested. */
const pause = (ms: number) => Promise.race([Bun.sleep(ms), stopped]);

/**
 * Stop a running sweep at its next progress check and wait (bounded) for it
 * to save, let its lease go and record itself interrupted. No sweep starts
 * after this. True when nothing is still running.
 */
export async function stopBlockSweep(timeoutMs = 15_000): Promise<boolean> {
  stopRequested = true;
  wakeStop();
  const run = activeRun;
  if (!run) return true;
  const done = await Promise.race([run.then(() => true, () => true), Bun.sleep(timeoutMs).then(() => false)]);
  if (!done) {
    // Still in a read (a slow statement or object): it starts no further
    // batch of deletes, and the process is about to exit, so its lease goes
    // now rather than lapsing 15 min later (prod 2026-10-30 19:27, a deploy).
    // Every finished shard is already saved.
    await releaseActive?.().catch(() => {});
    console.warn(`[vol-gc] sweep did not stop within ${timeoutMs} ms of shutdown; its lease is released and the run recorded interrupted`);
  }
  return done;
}

/** Tests only: let sweeps run again after stopBlockSweep. */
export function resetBlockSweepStopForTests(): void {
  stopRequested = false;
  stopped = new Promise<void>((r) => { wakeStop = r; });
}

/**
 * Holds the sweep lease while the run is in progress. Renewed every tick
 * whatever the sweep is doing: a long volume walk or listing reports no
 * progress for minutes, and a renewal gated on recent progress (half the
 * lease) let the lease lapse under it, so the run stopped at its next check,
 * the same org every run (prod 2026-10-27 to 30). Only a sweep with no
 * progress for SWEEP_STALL_MS stops renewing. alive() throws once the lease
 * is lost or about to lapse, which stops the sweep before its next batch of
 * deletes.
 */
function leaseKeeper(holder: string, onStall?: () => void, honorHalt = true) {
  let lastBeat = Date.now();
  let renewedAt = Date.now();
  let lost: string | null = null;
  let renewing = false;
  let stalled = false;
  let beatWritten = 0;
  const leaseMs = () => SWEEP_LEASE_S * 1000;
  const t = setInterval(async () => {
    if (renewing || lost) return;
    if (Date.now() - lastBeat > SWEEP_STALL_MS) {
      if (!stalled) {
        console.error(`[vol-gc] ALERT sweep: no progress for ${Math.round((Date.now() - lastBeat) / 60_000)} min; ${onStall ? 'releasing its lease and ending the run' : 'letting its lease lapse'}`);
        onStall?.();
      }
      stalled = true;
      return;
    }
    stalled = false;
    renewing = true;
    try {
      // Bounded: a renewal that never settles must not stop every later one.
      const ok = await Promise.race([leaseRenew(holder), Bun.sleep(leaseMs() / 4).then(() => { throw new Error('timed out'); })]);
      if (ok) {
        renewedAt = Date.now();
        // The run's last progress, for the alert: a big org's walk and shards
        // take days, and "no completed run for a day and a half" alone paged
        // on a sweep that was advancing (2026-10-31). Best effort.
        if (lastBeat > beatWritten) {
          const at = lastBeat;
          await rawSql`UPDATE region_state SET value = value || jsonb_build_object('progressAt', ${at}::bigint)
                        WHERE key = ${SWEEP_STATE}`.then(() => { beatWritten = at; }, () => {});
        }
      } else {
        lost = 'sweep lease lost to another control plane';
        console.error(`[vol-gc] ALERT sweep: ${lost}`);
      }
    } catch (e: any) {
      // A blip: the next tick retries; alive() fails closed if none lands.
      console.warn(`[vol-gc] sweep lease renewal failed (${Math.round((Date.now() - renewedAt) / 1000)} s since the last): ${e?.message ?? e}`);
    } finally { renewing = false; }
  }, SWEEP_TICK_MS);
  t.unref?.();
  return {
    alive: () => {
      if (honorHalt && halted()) throw new SweepAbort(haltReason());
      if (lost) throw new SweepAbort(lost);
      if (Date.now() - renewedAt > leaseMs() * 0.8) throw new SweepAbort(`sweep lease could not be renewed for ${Math.round((Date.now() - renewedAt) / 1000)} s`);
      lastBeat = Date.now();
    },
    stop: () => clearInterval(t),
    /** Stop renewing: the lease is being let go. */
    release: () => { clearInterval(t); lost = lost ?? 'sweep lease released'; },
  };
}

/**
 * The daily sweep over every org with v1 volumes, under one lease. Smallest
 * orgs first, and each org gets ORG_SLICE_MS a round: a big org pauses and
 * resumes in the next round, so it never holds up every org behind it.
 * Records its run in region_state.
 */
type BlockSweepOpts = {
  dryRun?: boolean;
  infraRetryWaitMs?: number[];
  /**
   * Called once a run has made no progress for SWEEP_STALL_MS, after its lease
   * is released and the run recorded interrupted (so the next run resumes at
   * once). The out-of-process unit exits here: nothing else ends a run hung
   * in one await, and it held the unit for its whole TimeoutStartSec. Unset
   * (in process), the lease lapses and the run ends at its next check.
   */
  onStall?: () => void | Promise<void>;
  /** Tests only: stands in for sweepOrg. */
  sweepOrg?: typeof sweepOrg;
};

export async function runBlockSweep(opts: BlockSweepOpts = {}): Promise<OrgSweepResult[]> {
  if (halted()) return [];
  const run = blockSweepRun(opts);
  activeRun = run;
  try { return await run; } finally { if (activeRun === run) activeRun = null; }
}

async function blockSweepRun(opts: BlockSweepOpts): Promise<OrgSweepResult[]> {
  const waits = opts.infraRetryWaitMs ?? INFRA_RETRY_WAIT_MS;
  const holder = `vol-sweep-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!opts.dryRun && !(await leaseRequest(holder).catch(() => false))) return [];
  let releaseRun: (() => Promise<void>) | null = null;
  const onStall = opts.onStall;
  const lease = opts.dryRun ? null : leaseKeeper(holder, onStall ? () => {
    void (async () => {
      await releaseRun?.().catch((e: any) => console.warn(`[vol-gc] sweep stalled; releasing its lease failed: ${e?.message ?? e}`));
      await onStall();
    })();
  } : undefined);
  const out: OrgSweepResult[] = [];
  const startedAt = Date.now();
  let complete = false;
  let interrupted = false;
  let released = false;
  if (lease) {
    releaseActive = releaseRun = async () => {
      if (released) return;
      released = true;
      lease.release();
      await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`;
      await markLoop(SWEEP_STATE, { lastRunAt: startedAt, interruptedAt: Date.now() });
    };
  }
  try {
    if (!opts.dryRun) await markLoop(SWEEP_STATE, { lastRunAt: startedAt });
    const orgs = await dbRetry('sweep orgs', () => rawSql<{ org: string }[]>`
      SELECT org_id AS org FROM volumes WHERE driver = 'vold' GROUP BY org_id ORDER BY count(*), org_id`);
    let pending = orgs.map((o) => o.org);
    console.log(`[vol-gc] sweep run starting: ${orgs.length} org(s), smallest first`);
    let lost = false;
    let lostWhy = '';
    // Per org: a big org's run lasts days, and a run-wide count spent on other
    // orgs' blips (or its own, hours earlier) aborted it after four in all.
    const infraTries = new Map<string, number>();
    const sweep = opts.sweepOrg ?? sweepOrg;
    let round = 0;
    while (pending.length && !lost) {
      const next: string[] = [];
      const retry: string[] = [];
      // Sliced in the first round only, so every org gets its turn early.
      // After that a paused org runs to its end: each call walks the org's
      // roots again, and a 9,841-volume org sliced every round spent its
      // turns re-walking (prod 2026-10-30). Not the round's last org when no
      // other is waiting: nothing gains from its pause, and the biggest org
      // (orgs run smallest first) paid a second full walk for it every run.
      const first = round++ === 0;
      for (const [i, org] of pending.entries()) {
        const sliceMs = first && (i < pending.length - 1 || next.length > 0 || retry.length > 0) ? ORG_SLICE_MS : undefined;
        try { lease?.alive(); } catch (e: any) { lost = true; lostWhy = e?.message ?? String(e); break; }
        const t0 = Date.now();
        const r = await sweep(org, { dryRun: opts.dryRun, alive: lease?.alive, sliceMs });
        // Absorbed work, per org (internalCosts.ts): never billed, never throws.
        if (!opts.dryRun) void import('../internalCosts').then(({ noteInternalCost }) => noteInternalCost({ orgId: org, source: 'vol_gc', op: 'vol.gc.sweep',
          outcome: r.reason ? 'aborted' : r.paused ? 'paused' : 'done', secs: (Date.now() - t0) / 1000, units: r.listed }));
        // Stopped for a deploy or a pause: not the org's fault, and its finished shards are saved.
        if (halted() && !r.ran) { lost = true; lostWhy = haltReason(); break; }
        console.log(`[vol-gc] sweep ${org}: ${r.paused ? 'sliced, resumes next round' : r.reason ? 'stopped' : 'finished'}${r.resumed ? ' (resumed)' : ''}: `
          + `live ${r.live}, listed ${r.listed}, quarantined ${r.quarantined}, trash deleted ${r.trashDeleted}, restored ${r.trashRestored}`
          + `${r.brokenRoots?.length ? `, broken old versions fenced ${r.brokenRoots.length}` : ''}`);
        if (r.paused) { next.push(org); continue; }
        const tries = infraTries.get(org) ?? 0;
        if (r.infra && tries < waits.length) {
          console.warn(`[vol-gc] sweep ${org}: database unavailable, retrying in this run (${tries + 1} of ${waits.length}): ${r.reason}`);
          infraTries.set(org, tries + 1);
          retry.push(org);
          continue;
        }
        if (r.reason) {
          // An abort reclaims nothing and bills nothing for that org, and it
          // repeats every day until someone looks: page, do not just log.
          // A lost lease is not the org's fault: the holder resumes it.
          if (/sweep lease/.test(r.reason)) { lost = true; lostWhy = `${org}: ${r.reason}`; break; }
          console.error(`[vol-gc] ALERT sweep ${org}: ${r.reason}`);
          if (r.reason.startsWith('aborted')) captureMessage('volume block sweep aborted', 'error', { alertKey: 'vol_sweep_aborted', org, reason: r.reason });
        }
        out.push(r);
      }
      if (retry.length && !lost) {
        // Paused orgs still to run are wait enough; otherwise give the
        // database time to come back, holding the lease while we do.
        // The longest wait any of them is due: they wait together.
        const wait = waits[Math.max(...retry.map((o) => infraTries.get(o)!)) - 1]!;
        if (!next.length && !(await waitHoldingLease(wait, lease?.alive))) { lost = true; lostWhy = 'sweep lease lost while waiting out the database'; }
      }
      pending = [...next, ...retry];
    }
    complete = !lost;
    interrupted = lost && halted();
    if (interrupted) {
      console.log(`[vol-gc] sweep stopped (${haltReason()}) after ${out.length} of ${orgs.length} org(s); progress saved, lease released, resumed when it may run again`);
    } else if (lost) {
      // Not recorded as a run, so it is due again in an hour and resumes the
      // shards it finished. Loud: a run that keeps stopping here is the
      // whole sweep stopped (vol_sweep_stale pages only a day later).
      console.error(`[vol-gc] ALERT sweep stopped after ${out.length} of ${orgs.length} org(s), lease lost: ${lostWhy}`);
      captureMessage('volume block sweep lost its lease', 'error', { alertKey: 'vol_sweep_lease_lost', orgs: out.length, total: orgs.length, reason: lostWhy });
    } else {
      console.log(`[vol-gc] sweep run complete: ${out.length} org(s), ${out.filter((r) => r.reason).length} aborted, ${Math.round((Date.now() - startedAt) / 60_000)} min`);
    }
  } finally {
    lease?.stop();
    releaseActive = null;
    if (!opts.dryRun) {
      if (complete) {
        const abortedRuns = out.filter((r) => r.reason?.startsWith('aborted'));
        const aborted = abortedRuns.map((r) => r.org);
        // Why, next to who: the page reads it (alert-cron vol_sweep_aborted).
        const abortedWhy = Object.fromEntries(abortedRuns.slice(0, 50).map((r) => [r.org, r.reason!.slice(0, 300)]));
        await markLoopEnd(SWEEP_STATE, { lastRunAt: startedAt, lastSuccessAt: Date.now(), orgs: out.length, abortedOrgs: aborted.slice(0, 50), abortedWhy, abortedCount: aborted.length }, 'completed');
      } else if (interrupted && !released) {
        await markLoopEnd(SWEEP_STATE, { lastRunAt: startedAt, interruptedAt: Date.now() }, 'interrupted');
      }
      await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
    }
  }
  return out;
}

/** Sleep `ms`, beating the lease so it renews. False once the lease is lost. */
async function waitHoldingLease(ms: number, alive?: () => void): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    await pause(Math.min(30_000, end - Date.now()));
    try { alive?.(); } catch { return false; }
  }
  return true;
}

// ── loop state (region_state) ─────────────────────────────────────────────
// When each loop last ran and last finished, in the database: a boot-relative
// timer re-armed by every deploy and blue-green swap never reached its first
// daily tick, so unique_bytes (the bill) stayed 0 and nothing was reclaimed.

export const SWEEP_STATE = 'vol.gc.block_sweep';
const RETENTION_STATE = 'vol.gc.retention';
const PARKED_STALE_STATE = 'vol.gc.merge_parked_stale';
type LoopState = { lastRunAt?: number; lastSuccessAt?: number; interruptedAt?: number; progressAt?: number; abortedCount?: number; abortedOrgs?: string[]; abortedWhy?: Record<string, string>; orgs?: number; failedCount?: number; failedVolumes?: string[];
  /** The _platform sweep: the mode and cap its last success ran under, what it found, and the mode:cap its last attempt ran under. */
  mode?: string; cap?: number; result?: PlatformSweepSummary; tried?: string };

export async function readLoop(key: string): Promise<LoopState> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, key)).limit(1);
  return (row?.value as LoopState) ?? {};
}

/**
 * Merges `patch` into the loop's state in one statement. A read and a later
 * write lost whatever landed between them: the running sweep's progressAt
 * heartbeat (leaseKeeper) is written concurrently with these.
 */
async function markLoop(key: string, patch: LoopState): Promise<void> {
  await db.insert(regionState).values({ key, value: patch, updatedBy: hostname() })
    .onConflictDoUpdate({ target: regionState.key, set: { value: sql`${regionState.value} || excluded.value`, updatedBy: hostname(), updatedAt: new Date() } });
}

/** Waits between tries of the write that records a sweep run's end. Well inside the unit's TimeoutStopSec (90 s). */
const LOOP_END_RETRY_WAIT_MS = [2_000, 5_000, 10_000];

/**
 * Records a sweep run's end, retried through a blip. Not dbRetry: that gives
 * up once the sweep is halted, which a stop is. A completed run whose success
 * is lost is a fresh run for every org on the next tick: each org's saved
 * progress went when it finished.
 */
async function markLoopEnd(key: string, patch: LoopState, what: 'completed' | 'interrupted'): Promise<void> {
  for (let i = 0; ; i++) {
    try { await markLoop(key, patch); return; } catch (e: any) {
      const why = e?.message ?? String(e);
      if (i >= LOOP_END_RETRY_WAIT_MS.length) {
        if (what === 'completed') {
          console.error(`[vol-gc] ALERT sweep completed but its success was not recorded: ${why}`);
          captureMessage('volume block sweep completed but its success was not recorded', 'error', { alertKey: 'vol_sweep_success_unrecorded', reason: why });
        } else console.warn(`[vol-gc] sweep state (interrupted) not recorded: ${why}`);
        return;
      }
      console.warn(`[vol-gc] sweep state (${what}): ${why}; retrying`);
      await Bun.sleep(LOOP_END_RETRY_WAIT_MS[i]!);
    }
  }
}

/**
 * Is a periodic pass due? When the last success is a full interval old, and
 * the last attempt (which may have crashed or lost its lease) is at least
 * `retryMs` old, so a pass that fails is retried, but not in a tight loop.
 */
/**
 * The block sweep's wait before retrying a run that did not finish: none when
 * the last run was stopped by a shutdown (it saved its progress and let its
 * lease go, and waiting an hour after every deploy is what kept it from ever
 * finishing), else an hour (a crash or a lost lease: not in a tight loop).
 */
export function sweepRetryMs(st: LoopState): number {
  return st.interruptedAt !== undefined && st.lastRunAt !== undefined && st.interruptedAt >= st.lastRunAt ? 0 : HOUR;
}

export function loopDue(st: LoopState, now: number, intervalMs: number, retryMs: number): boolean {
  if (st.lastSuccessAt !== undefined && now - st.lastSuccessAt < intervalMs) return false;
  return st.lastRunAt === undefined || now - st.lastRunAt >= retryMs;
}

// ── reapers (every minute) ────────────────────────────────────────────────

// The reapers' two long statements run on the sweep's own client, not the
// shared request pool. Prod 2026-11-05: in one hour, nine late-index reads
// (1.7-2.0 s) and four drive-log DELETE batches (1.8-3.0 s) were logged as
// [db.background.slow] "on the request pool, outside any request". postgres.js
// pipelines a request's statement onto a busy connection when none is idle,
// so a request could wait the whole statement. On the sweep client only the
// sweep waits (see sweepDb).
export const reapDriveLog = () => compactDriveLog(10, 5000, sweepDb());
export const reconcileLateIndexes = async () => (await import('./lateIndex')).reconcilePendingIndexes(sweepDb());

/**
 * How long one reaper statement may take, queue wait included, before the
 * client cancels it (db/lane.ts withStatementDeadline). Each step's statements
 * take tens to hundreds of milliseconds when the database is well; the slowest
 * measured on prod was reapDeletedSandboxMounts at 1.4 s, before it read only
 * recent deletes. A statement past 10 s is a stalled database, and the next
 * minute's pass retries it.
 */
export const VOL_LOOP_STATEMENT_DEADLINE_MS = 10_000;

/**
 * The reapers' own client: VOL_LOOP_DB_MAX connections, named
 * platinum-cp-vol-loops-<pid>, with VOL_LOOP_STATEMENT_DEADLINE_MS on each
 * statement. runReapers runs in a lane on it (db/lane.ts), so every statement
 * the steps send, through whichever module, lands here and never on the
 * request pool: during a database stall on prod they held request connections
 * for 40-48 s while user requests queued behind them.
 */
let volLoopClient: object | null | undefined;
function volLoopDb(): object | null {
  if (volLoopClient === undefined) {
    // A test's partial stub of db/client has no makeClient: no lane, its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    volLoopClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, VOL_LOOP_DB_MAX, `platinum-cp-vol-loops-${process.pid}`, { statementDeadlineMs: VOL_LOOP_STATEMENT_DEADLINE_MS }).sql
      : null;
  }
  return volLoopClient;
}

export function runReapers(): Promise<void> {
  return runInLane(volLoopDb(), reapAll);
}

/**
 * How long one reaper step may run before the pass moves on without it. The
 * minute loop skips a tick while a pass runs, so a step whose promise never
 * settles stopped every later pass: prod 2026-12-02, a pass started during a
 * database stall never ended, and for hours no intent expired and no
 * commit.json was rewritten. Statements are cancelled at
 * VOL_LOOP_STATEMENT_DEADLINE_MS, so a step past this is wedged off the wire.
 */
export const REAPER_STEP_DEADLINE_MS = 5 * 60_000;

/** Steps that ran past the deadline and have not settled yet: not started again until they do. */
const wedgedSteps = new Map<string, number>();

/**
 * Run one reaper step under REAPER_STEP_DEADLINE_MS. A failure is logged; a
 * step past the deadline is left to finish on its own (it cannot be
 * cancelled), alerted once, and skipped by later passes until it settles, so
 * the other steps keep their minute and a wedged step never runs twice at once.
 */
export async function runReaperStep(name: string, fn: () => Promise<unknown>, deadlineMs = REAPER_STEP_DEADLINE_MS): Promise<void> {
  const since = wedgedSteps.get(name);
  if (since !== undefined) {
    console.warn(`[vol] reaper ${name}: skipped, the run started ${Math.round((Date.now() - since) / 1000)} s ago has not ended`);
    return;
  }
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (async () => { await fn(); })();
  const overdue = new Promise<'overdue'>((resolve) => { timer = setTimeout(() => resolve('overdue'), deadlineMs); });
  try {
    const r = await Promise.race([run.then(() => 'done' as const), overdue]);
    if (r === 'overdue') {
      wedgedSteps.set(name, startedAt);
      console.error(`[vol] ALERT reaper ${name} still running after ${Math.round(deadlineMs / 1000)} s; later passes go on without it`);
      captureMessage('volume reaper step wedged', 'error', { alertKey: 'vol_reaper_step_wedged', step: name, deadlineMs });
      run.then(
        () => console.warn(`[vol] reaper ${name}: ended after ${Math.round((Date.now() - startedAt) / 1000)} s`),
        (e: any) => console.warn(`[vol] reaper ${name}: failed after ${Math.round((Date.now() - startedAt) / 1000)} s: ${e?.message ?? e}`),
      ).finally(() => wedgedSteps.delete(name));
    }
  } catch (e: any) {
    console.warn(`[vol] reaper ${name}: ${e?.message ?? e}`);
  } finally {
    clearTimeout(timer);
  }
}

async function reapAll(): Promise<void> {
  const step = runReaperStep;
  await step('intents', () => db.update(volumeCommitIntents).set({ state: 'expired', finishedAt: new Date() })
    .where(and(eq(volumeCommitIntents.state, 'active'), lt(volumeCommitIntents.leaseExpiresAt, new Date()))));
  // An intent on a deleted volume can never commit; a host still retrying
  // would otherwise renew it forever, and the sweep keeps every object
  // newer than the org's oldest active intent.
  await step('intents-of-deleted-volumes', () => db.execute(sql`
    UPDATE volume_commit_intents i SET state = 'expired', finished_at = now()
      FROM volumes v WHERE v.id = i.volume_id AND i.state = 'active' AND v.deleted_at IS NOT NULL`));
  // A merge job of a deleted volume never runs (the dispatcher skips the
  // volume), and a parked one kept paging and pinning its side commit. Both
  // end as superseded: nothing of a deleted volume is at risk any more.
  await step('merge-jobs-of-deleted-volumes', () => db.execute(sql`
    UPDATE volume_merge_jobs j
       SET state = 'failed', superseded_at = now(), finished_at = COALESCE(j.finished_at, now()),
           error = CASE j.state WHEN 'pending' THEN 'the volume was deleted before this merge ran' ELSE j.error END
      FROM volumes v
     WHERE v.id = j.volume_id AND v.deleted_at IS NOT NULL
       AND (j.state = 'pending' OR (j.state = 'failed' AND j.superseded_at IS NULL))`));
  await step('temp-volumes', reapTemporaryVolumes);
  // Deleted shared volumes: their metadata dropped, so their chunks can be
  // collected (vol/sharedfsDrop.ts). Retried until the service says dropped.
  await step('sharedfs-drops', async () => {
    const r = await (await import('./sharedfsDrop')).runSharedfsDrops();
    if (r.dropped || r.retired || r.failed.length) console.log(`[sharedfs] drops: due=${r.due} dropped=${r.dropped} retired=${r.retired} dropping=${r.dropping} failed=${r.failed.length}`);
  });
  await step('lost-hosts', async () => {
    const lost = await db.execute(sql`
      SELECT DISTINCT m.host_id FROM volume_mounts m JOIN hosts h ON h.id = m.host_id
       WHERE m.unmounted_at IS NULL AND h.state = 'lost'
         AND m.state IN (${sql.join(HOST_LOSABLE_STATES.map((s) => sql`${s}`), sql`, `)})
    `) as any[];
    for (const r of lost) await markHostMountsLost(r.host_id);
  });
  await step('deleted-sandboxes', reapDeletedSandboxMounts);
  await step('archived-sandboxes', parkArchivedSandboxMountsHourly);
  await step('root-volumes', async () => (await import('./rootVolume')).reapRootVolumes());
  await step('root-seeds', async () => (await import('./rootVolume')).reapRootSeeds());
  await step('stuck-mount-commands', settleStuckMountCommands);
  await step('volume-move-recovery', async () => (await import('./driveToShared')).recoverVolumeMoves());
  await step('merge-fifo', reapMergeJobs);
  // Redactions whose command ended without the hook, and the bucket work of applied ones (vol/redact.ts).
  await step('redactions', async () => { await (await import('./redact')).resumeRedactions(); });
  await step('git-to-drive', convertQuietGitVolumesEvery10Min);
  await step('drive-sync', reconcileDriveSync);
  await step('drive-log-drain', drainDriveLog);
  await step('drive-log-compact', reapDriveLog);
  await step('commit-json', () => flushPendingCommitJson());
  await step('late-index', reconcileLateIndexes);
  await step('fast-ack-lost-rows', reapLostPendingBlocks);
  await step('empty-images', bootstrapEmptyImages);
}

/**
 * A sandbox deleted without a host completion (reconciler, tombstone) never
 * told its mounts. Unflushed ones stay: the host is still draining them. So
 * does a sandbox whose sandbox.delete is still queued or running: its
 * completion ends the rows itself and names the mounts it left unflushed
 * (volUnflushed), which an ended row no longer takes. A delete held behind a
 * backup, or redelivered after a CP outage, finishes well past 10 minutes.
 * Waited on for an hour: a delete queued to a host that never polls again
 * must not keep the rows open for good.
 *
 * A root disk or an exclusive mount never ends by its age: its open row is
 * what keeps a second writer off the volume, and a delete that failed leaves
 * the first one running. Its host is asked (rootVolume.ts
 * endDeletedSoleMounts), or is lost (mounts.ts endSoleMountsOnLostHosts).
 *
 * Each minute reads only the sandboxes deleted in the last 3 hours
 * (sandboxes_deleted_at_idx), then their mounts: the hour's wait for a
 * queued delete fits in that with room. Walking every open mount instead,
 * and probing sandboxes for each, took 1.2-1.4 s every minute on prod (about
 * 7,500 open mounts, 5,600 of them parked). Once an hour the pass reads every
 * deleted sandbox, as it always did, for whatever the window missed: a
 * control plane down for longer, an unflushed mount that turned lost later.
 */
const DELETED_MOUNTS_FULL_MS = 60 * 60_000;
let deletedMountsFullAt = 0;
export async function reapDeletedSandboxMounts(opts: { full?: boolean; ask?: AskHost } = {}): Promise<void> {
  const full = opts.full ?? Date.now() - deletedMountsFullAt >= DELETED_MOUNTS_FULL_MS;
  const pending = sql`NOT EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = s.id AND c.op = 'sandbox.delete'
                         AND c.status IN ('pending', 'in_progress') AND c.created_at > now() - interval '1 hour')`;
  if (full) {
    await db.execute(sql`
      UPDATE volume_mounts m SET state = 'unmounted', unmounted_at = now(), updated_at = now()
        FROM sandboxes s
       WHERE s.id = m.sandbox_id AND s.deleted_at IS NOT NULL AND s.deleted_at < now() - interval '10 minutes'
         AND m.unmounted_at IS NULL AND m.state <> 'unflushed' AND m.mount_path <> '/' AND NOT m.exclusive
         AND ${pending}
    `);
  } else {
    // Materialized, so the recent deletes are read on their own, by their
    // deleted_at, and only their mounts are looked up.
    await db.execute(sql`
      WITH gone AS MATERIALIZED (
        SELECT s.id FROM sandboxes s
         WHERE s.deleted_at IS NOT NULL AND s.deleted_at < now() - interval '10 minutes' AND s.deleted_at > now() - interval '3 hours'
           AND ${pending})
      UPDATE volume_mounts m SET state = 'unmounted', unmounted_at = now(), updated_at = now()
        FROM gone g
       WHERE m.sandbox_id = g.id AND m.unmounted_at IS NULL AND m.state <> 'unflushed' AND m.mount_path <> '/' AND NOT m.exclusive
    `);
  }
  await (await import('./rootVolume')).endDeletedSoleMounts({ full, ask: opts.ask });
  if (full) deletedMountsFullAt = Date.now();
}

/**
 * Git block volumes that went quiet after detach or deletion (a merge landed,
 * an ended mount's host reported its flush) move to drive (convertSyncMode.ts).
 * Every ten minutes, 200 at most. Sandbox deletion also checks immediately.
 */
const GIT_TO_DRIVE_MS = 10 * 60_000;
let gitToDriveAt = 0;
async function convertQuietGitVolumesEvery10Min(): Promise<void> {
  if (Date.now() - gitToDriveAt < GIT_TO_DRIVE_MS) return;
  gitToDriveAt = Date.now();
  await (await import('./convertSyncMode')).convertQuietGitVolumes({ max: 200 });
}

/**
 * The rows of archived sandboxes still marked as held by a device, parked
 * (mounts.ts parkArchivedSandboxMounts). Hourly: the pass reads every open
 * mount, and such a row costs only a drive's move to a shared volume and the
 * volume's health view until then.
 */
const ARCHIVED_MOUNTS_MS = 60 * 60_000;
let archivedMountsAt = 0;
async function parkArchivedSandboxMountsHourly(): Promise<void> {
  if (Date.now() - archivedMountsAt < ARCHIVED_MOUNTS_MS) return;
  archivedMountsAt = Date.now();
  const n = await parkArchivedSandboxMounts();
  if (n) console.log(`[vol] parked ${n} mount row(s) of archived sandboxes`);
}

/**
 * A mount left 'unmounting' or 'pulling' by a command that ended without
 * telling it: the command reaper failed it past its visibility timeout (an
 * agent restart, a host that went quiet), and nothing else moves the row.
 * It stayed in that state for good, counted toward the sandbox's mount cap,
 * and blocked the volume's delete. The device is still attached as far as
 * anyone knows, so it goes back to mounted; a detach keeps its commandId, so
 * the host's late 'unmounted' report (or the next stop's) still ends it.
 */
async function settleStuckMountCommands(): Promise<void> {
  const rows = await db.execute(sql`
    UPDATE volume_mounts m SET state = 'mounted', updated_at = now(),
           error = CASE m.state WHEN 'unmounting' THEN 'the detach did not finish; detach again' ELSE 'the pull did not finish; pull again' END
     WHERE m.unmounted_at IS NULL AND m.state IN ('unmounting', 'pulling')
       AND m.updated_at < now() - interval '2 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.sandbox_id = m.sandbox_id AND c.op IN ('volume.unmount', 'volume.pull', 'volume.share.detach')
            AND c.status IN ('pending', 'in_progress') AND c.payload->>'mountId' = m.id)
    RETURNING m.id
  `) as Array<{ id: string }>;
  for (const r of rows) notifyVol(mountKey(r.id));
}

/**
 * Temporary volumes whose owner stopped heartbeating. The scan only picks
 * candidates; each is deleted like a user delete (deleteVolume), under the
 * lock a create or attach takes to mount it, with the mount check re-read
 * there. Read once and updated apart, a create that mounted the volume
 * between the two (its mount row not yet visible to the scan) committed and
 * then had the volume deleted under its running sandbox.
 */
/** A temporary volume is deleted this long after its last heartbeat or live mount. */
export const TEMP_VOLUME_TTL_S = 600;
export async function reapTemporaryVolumes(): Promise<void> {
  const ttl = retiredNumber(K.VOL_TEMP_TTL_S, TEMP_VOLUME_TTL_S) || TEMP_VOLUME_TTL_S;
  const stale = await db.select().from(volumes).where(and(
    eq(volumes.driver, 'vold'), eq(volumes.temporary, true), isNull(volumes.deletedAt),
    sql`COALESCE(${volumes.tempHeartbeatAt}, ${volumes.createdAt}) < now() - make_interval(secs => ${ttl})`,
    sql`NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumes.id} AND m.unmounted_at IS NULL
          AND m.state IN (${sql.join([...LIVE_MOUNT_STATES, 'parked', 'lost'].map((s) => sql`${s}`), sql`, `)}))`,
  )).limit(500);
  for (const v of stale) {
    await deleteVolume(v as VolumeRecord).catch((e) => console.warn(`[vol] temp reap ${v.id}: ${e?.message ?? e}`));
  }
}

/**
 * A gateway command queued on (or claimed by) a host that is no longer a
 * healthy gateway: lost, silent for a minute, or no longer vol-capable. It
 * will never run, or never finish, so it is failed here (a guarded UPDATE:
 * only if still pending/in_progress) and its merge jobs go back to pending;
 * the next dispatch picks another gateway. Without this a host that died
 * before claiming a merge wedged the volume's FIFO for good.
 */
async function reapDeadGatewayCommands(): Promise<void> {
  const dead = await db.execute(sql`
    UPDATE host_commands c
       SET status = 'failed', finished_at = now(),
           error_message = 'gateway host lost before the command finished; requeued on another gateway'
      FROM hosts h
     WHERE h.id = c.host_id
       AND c.op IN ('volume.gateway.merge', 'volume.gateway.subimage', 'volume.gateway.mkempty', 'volume.gateway.convert', 'volume.gateway.redact', 'volume.flush_l2')
       AND c.status IN ('pending', 'in_progress')
       AND c.created_at < now() - interval '30 seconds'
       AND (h.state = 'lost' OR h.vol_v < 1 OR h.last_heartbeat IS NULL OR h.last_heartbeat < now() - interval '60 seconds')
    RETURNING c.id, c.op, c.payload->>'volumeId' AS volume_id
  `) as Array<{ id: string; op: string; volume_id: string | null }>;
  for (const c of dead) {
    console.warn(`[vol] ${c.op} ${c.id} was on a dead gateway host; failed and requeued`);
    if (c.op === 'volume.gateway.merge') await onMergeCommandFailed(c.id, 'gateway host lost before the merge finished');
    // A flush_l2 needs nothing: the fast-ack reconciler sends another.
    // A redaction's record is finished by the next redactions step (resumeRedactions).
    else if (c.op !== 'volume.flush_l2' && c.op !== 'volume.gateway.convert' && c.op !== 'volume.gateway.redact' && c.volume_id) notifyVol(subimageKey(c.volume_id));
  }
}

/** Running jobs whose command already ended without a hand-off, and FIFOs with nothing in flight. */
export async function reapMergeJobs(): Promise<void> {
  await reapDeadGatewayCommands();
  const orphaned = await db.selectDistinct({ commandId: volumeMergeJobs.commandId, status: hostCommands.status, err: hostCommands.errorMessage, result: hostCommands.result })
    .from(volumeMergeJobs).innerJoin(hostCommands, eq(hostCommands.id, volumeMergeJobs.commandId))
    .where(and(eq(volumeMergeJobs.state, 'running'), inArray(hostCommands.status, ['done', 'failed']),
      sql`${hostCommands.finishedAt} < now() - interval '30 seconds'`));
  for (const o of orphaned) {
    // The result carries the gateway's own verdict (failedJobId, retryable),
    // which outranks anything the error text seems to say.
    try {
      await onMergeCommandFailed(o.commandId!, o.status === 'done' ? 'merge finished without a hand-off' : o.err, o.status === 'done' ? undefined : o.result);
    } catch (e: any) {
      console.warn(`[vol] merge reaper: failing command ${o.commandId}: ${e?.message ?? e}`);
    }
  }
  const now = Date.now();
  for (const [id, b] of reaperBackoff) if (b.until <= now - REAPER_BACKOFF_FORGET_MS) reaperBackoff.delete(id);
  const skip = [...reaperBackoff].filter(([, b]) => b.until > now).map(([id]) => id);
  // Oldest waiting job first, so a volume queued longest is never starved by
  // newer ones; volumes whose dispatch keeps throwing sit out their backoff
  // in SQL, so they cannot fill the batch either.
  const idle = await db.execute(sql`
    SELECT j.volume_id FROM volume_merge_jobs j
     WHERE j.state = 'pending' AND (j.not_before IS NULL OR j.not_before <= now())
       AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs r WHERE r.volume_id = j.volume_id AND r.state = 'running')
       ${skip.length ? sql`AND j.volume_id <> ALL(string_to_array(${skip.join(',')}::text, ','))` : sql``}
     GROUP BY j.volume_id ORDER BY min(j.seq)
     LIMIT ${REAPER_DISPATCH_MAX}
  `) as any[];
  for (const r of idle) {
    // One volume that throws must not hold up every volume after it.
    try {
      await dispatchMerge(r.volume_id);
      reaperBackoff.delete(r.volume_id);
    } catch (e: any) {
      const fails = (reaperBackoff.get(r.volume_id)?.fails ?? 0) + 1;
      const delay = Math.min(REAPER_BACKOFF_MAX_MS, REAPER_BACKOFF_BASE_MS * 2 ** (fails - 1));
      reaperBackoff.set(r.volume_id, { fails, until: Date.now() + delay });
      console.warn(`[vol] merge reaper: dispatch of volume ${r.volume_id} failed (${fails} in a row, next try in ${Math.round(delay / 1000)}s): ${e?.message ?? e}`);
    }
  }
}

/** Volumes the merge reaper dispatches per tick. */
const REAPER_DISPATCH_MAX = 200;
/** A volume whose dispatch threw sits out this long, doubling per failure in a row, up to the max. */
const REAPER_BACKOFF_BASE_MS = 30_000;
const REAPER_BACKOFF_MAX_MS = 15 * 60_000;
/** A backoff entry this long expired is dropped (its volume dispatched elsewhere, or gone). */
const REAPER_BACKOFF_FORGET_MS = 60 * 60_000;
/** The merge reaper's per-volume backoff after a dispatch that threw (in memory: a restart retries at once). */
export const reaperBackoff = new Map<string, { fails: number; until: number }>();

/** Every object store with a vol-capable host gets its empty images, so the first create does not 503. */
async function bootstrapEmptyImages(): Promise<void> {
  const fps = await db.execute(sql`
    SELECT DISTINCT ON (vol_config_fingerprint) vol_config_fingerprint AS fp, id FROM hosts
     WHERE state = 'ready' AND vol_v >= 1 AND vol_config_fingerprint IS NOT NULL AND last_heartbeat > now() - interval '60 seconds'
     ORDER BY vol_config_fingerprint, random()
  `) as any[];
  for (const r of fps) {
    for (const size of VOL_SIZE_CLASSES_GIB) {
      if (size > VOL_EAGER_EMPTY_MAX_GIB) continue; // built on its first create
      if (!(await emptyImage(r.fp, size))) await ensureEmptyImage(r.fp, size, r.id);
    }
  }
}

// ── scheduling ────────────────────────────────────────────────────────────

let started = false;
/**
 * Start the volume loops. `isLeader` gates every tick, so only one CP per
 * region runs them. Retention and the block sweep are due by the wall-clock
 * record in region_state (loopDue), checked every few minutes, so a CP that
 * restarts more often than their interval still runs them on time.
 */
export function startVolumeLoops(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
    let running = false;
    const t = setInterval(async () => {
      if (running || !isLeader()) return;
      running = true;
      try { await fn(); } catch (e: any) { console.warn(`[vol] ${name}: ${e?.message ?? e}`); }
      finally { running = false; }
    }, ms);
    t.unref?.();
  };
  every(60_000, 'reapers', runReapers);
  // Scratch disks (scratchDisk.ts): rows of deleted sandboxes, and rows a lost
  // host stopped reporting, stop billing.
  every(60_000, 'scratch-sweep', async () => {
    const r = await (await import('../scratchDisk')).sweepScratchDisks();
    if (r.deleted || r.hostDown) console.log(`[scratch] sweep: deleted=${r.deleted} host_down=${r.hostDown}`);
  });
  // Where this region's volumes live, for every other region (vol/directory.ts).
  // The first pass is the backfill; later passes repair missed best-effort writes.
  const directory = async () => {
    const r = await directoryPass();
    if (r.upserted || r.tombstoned) console.log(`[vol] directory: upserted=${r.upserted} tombstoned=${r.tombstoned}`);
  };
  every(5 * 60_000, 'directory', directory);
  // Versions of shared volumes as their writes settle (vol/sharedfsCheckpoint.ts).
  every(5_000, 'sharedfs-checkpoint', async () => {
    if (!(await import('./sharedfsFiles')).sharedfsFilesConfigured()) return;
    const r = await (await import('./sharedfsCheckpoint')).runSharedfsCheckpoints();
    if (r.failed) console.log(`[sharedfs] checkpoints: read=${r.read} versioned=${r.versioned} failed=${r.failed}`);
  });
  // Shared volumes' counters, quotas and stored bytes (vol/sharedfsMeter.ts).
  every(60_000, 'sharedfs-meter', async () => {
    const r = await (await import('./sharedfsMeter')).meterSharedfs();
    if (r.errors || r.busy) console.log(`[vol] sharedfs meter: volumes=${r.volumes} measured=${r.measured} billed=${r.billed} busy=${r.busy} errors=${r.errors}`);
  });
  // Volume caches (volcache/service.ts): expired entries, saves that never
  // finished, and the volumes of evicted entries. One small table; empty, it
  // is three reads of nothing.
  every(10 * 60_000, 'cache-sweep', async () => {
    const r = await (await import('../volcache/service')).sweepVolumeCaches();
    if (r.expired || r.abandoned || r.dropped) console.log(`[cache] sweep: expired=${r.expired} abandoned=${r.abandoned} dropped=${r.dropped}`);
  });
  // The mail at 70% and 90% of an org's stored-bytes budget (vol/storedBudgetAlerts.ts).
  every(15 * 60_000, 'stored-budget-alerts', async () => {
    const r = await (await import('./storedBudgetAlerts')).runStoredBudgetAlerts();
    if (r.mailed) console.log(`[vol] stored budget alerts: mailed=${r.mailed}`);
  });
  const first = setTimeout(() => { if (isLeader()) directory().catch((e) => console.warn(`[vol] directory: ${e?.message ?? e}`)); }, 30_000);
  first.unref?.();
  // Inline metadata the host has not reported flushed 30 s after its commit,
  // and fast-acked blocks whose writer went silent. A short tick: each is
  // data held in only one or two places until it runs.
  every(10_000, 'fast-commit', async () => {
    await flushPendingMeta().catch((e) => console.warn(`[vol] metadata flush: ${e?.message ?? e}`));
    await reconcileFastAck().catch((e) => console.warn(`[vol] fast-ack reconcile: ${e?.message ?? e}`));
    await healStalePending().catch((e) => console.warn(`[vol] fast-ack heal: ${e?.message ?? e}`));
  });
  // Flushed inline metadata read back from the bucket and rehashed about 1 h
  // and 24 h after its flush, written back when it is gone or wrong, and
  // dropped at 48 h (vol/meta.ts verifyHeldMeta). 400 rows a tick at most:
  // about 2.3M a day, against about 0.9M checks a day due on prod (2026-12-07).
  every(15_000, 'held-meta', async () => {
    const r = await verifyHeldMeta();
    if (r.lost || r.retried) console.log(`[vol] held metadata: checked=${r.checked} passed=${r.passed} lost=${r.lost} healed=${r.healed} dropped=${r.dropped} pruned=${r.pruned} retried=${r.retried}`);
  });
  // The scrub (vol/scrub.ts): recent commits and every head checked against
  // the bucket, about 20 requests a second, so a lost object pages in minutes.
  every(60_000, 'scrub', async () => {
    const r = await (await import('./scrub')).runScrub();
    if (r.missing || r.wrapped) console.log(`[vol-scrub] commits=${r.commits} heads=${r.heads} objects=${r.objects} requests=${r.requests} missing=${r.missing} healed=${r.healed}${r.wrapped ? ' (pass done)' : ''}`);
  });
  // Optional mounts the control plane holds (vol/optionalMounts.ts): retried
  // with backoff and attached once they can be. A short tick: a held mount is
  // a sandbox running without a folder its caller asked for.
  every(5_000, 'optional-mounts', async () => { await (await import('./optionalMounts')).retryHeldMounts(); });
  every(5 * 60_000, 'retention', async () => {
    if (!loopDue(await readLoop(RETENTION_STATE), Date.now(), HOUR, 15 * 60_000)) return;
    const startedAt = Date.now();
    await markLoop(RETENTION_STATE, { lastRunAt: startedAt });
    const r = await runRetention();
    await markLoop(RETENTION_STATE, { lastRunAt: startedAt, lastSuccessAt: Date.now(), failedCount: r.failed.length, failedVolumes: r.failed.slice(0, 50) });
  });
  // Shared volumes' history (vol/sharedfsHistory.ts): an automatic commit
  // per changed volume, expiry by the same rules as block commits, history
  // GC at most hourly. Only where this control plane reaches the shared
  // volume service.
  every(10 * 60_000, 'sharedfs-history', async () => {
    if (!(await import('./sharedfsFiles')).sharedfsFilesConfigured()) return;
    const r = await (await import('./sharedfsHistory')).runSharedfsRetention();
    if (r.auto || r.expired || r.collected || r.failed.length) {
      console.log(`[sharedfs] retention: volumes=${r.volumes} auto=${r.auto} expired=${r.expired} collected=${r.collected} failed=${r.failed.length}`);
    }
  });
  // Multipart uploads to the volume S3 API nobody completed or aborted (vol/s3Multipart.ts).
  every(60 * 60_000, 's3-multipart-expiry', async () => {
    const n = await (await import('./s3Multipart')).sweepExpiredUploads();
    if (n) console.log(`[vol] s3 multipart: expired=${n}`);
  });
  every(10 * 60_000, 'sweep-bills', async () => {
    await retryPendingSweepBills().catch((e) => console.warn(`[vol-gc] pending sweep bills: ${e?.message ?? e}`));
  });
  // Out of process where its unit is installed (platinum-vol-sweep.timer):
  // a deploy restarts this process many times a day and cannot stop it there.
  if (blockSweepOutOfProcess()) {
    console.log(`[vol-gc] the block sweep runs out of process (${VOL_SWEEP_UNIT}); not scheduled on this control plane`);
    return;
  }
  // Checked every two minutes: a run a deploy stopped is resumed on the next
  // control plane's first ticks, not ten minutes or an hour later. The
  // _platform sweep after it, under the same lease (off unless
  // vol.gc.platform_sweep says otherwise).
  every(2 * 60_000, 'block-sweep', async () => {
    await runBlockSweepIfDue();
    await runPlatformSweepIfDue();
  });
}

/**
 * The block sweep's own unit on the control-plane box (infra/systemd,
 * installed by deploy-bundle.sh). A big org's sweep runs for days, longer than
 * the control plane stays up between deploys (prod 2026-10-30: ~12 restarts),
 * and every in-process restart redid that org's walk. Where the unit is
 * installed it runs the sweep (scripts/vol-sweep.ts) and the control plane
 * does not; a box without it (a laptop, a self-hosted install) keeps the
 * in-process tick. Single holder either way: the sweep lease.
 */
export const VOL_SWEEP_UNIT = '/etc/systemd/system/platinum-vol-sweep.timer';
export function blockSweepOutOfProcess(unit = VOL_SWEEP_UNIT): boolean {
  try { return existsSync(unit); } catch { return false; }
}

/**
 * One org's sweep on demand (POST /internal/admin/vol/gc/run with org_id, or
 * /vol/storage with sweep), under the sweep lease: null while another run
 * holds it. Unleased, it ran beside the real run and wrote over that run's
 * progress for the org. At a clock of its own (now_ms: a rig proving the
 * trash cycle) it runs detached: it neither loads nor saves progress and
 * records no bill or reach. Only the real clock carries a run's progress and
 * bill. A future-clock run saved a progress row over the real run's finished
 * shards (prod: 96 of 256), which every later real run then refused to resume
 * (its clock was ahead), and recorded swept_at in the future; one at a clock
 * before the real run's discarded that row as ahead of it, saved its own, and
 * billed at the past clock. Lease loss stops it like any run; a pause does not (an operator's
 * one-org run is how a paused sweep is looked at).
 */
export async function sweepOrgHoldingLease(org: string, opts: { dryRun?: boolean; now?: number } = {}): Promise<OrgSweepResult | null> {
  const run = await acquireOrgSweep(org, opts);
  return run ? run() : null;
}

/**
 * Takes the sweep lease for one org's on-demand run now and returns the run
 * (which releases the lease when it ends), or null while another run holds
 * it. Split from sweepOrgHoldingLease so the admin endpoint can answer 409
 * before it goes asynchronous (startAdminGc).
 */
async function acquireOrgSweep(org: string, opts: { dryRun?: boolean; now?: number } = {}): Promise<(() => Promise<OrgSweepResult>) | null> {
  const holder = `vol-sweep-admin-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!(await leaseRequest(holder).catch(() => false))) return null;
  const lease = leaseKeeper(holder, undefined, false);
  return async () => {
    try {
      return await sweepOrg(org, { dryRun: opts.dryRun, now: opts.now, alive: lease.alive, detached: opts.now !== undefined });
    } finally {
      lease.stop();
      await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
    }
  };
}

// ── admin GC runs: answered at once, polled by id ─────────────────────────
// A 175k-object org's sweep takes minutes (prod rig 2026-11-01: 680 s), longer
// than a client waits. The admin endpoint starts the run and returns its id;
// the run's record is in region_state, so any control plane answers the poll.

const adminGcRunKey = (id: string) => `vol.gc.admin_run.${id}`;
type AdminGcRun = {
  id: string; state: 'running' | 'done' | 'failed'; org: string | null; dry_run: boolean; retention: boolean;
  started_at: string; finished_at?: string; retained?: unknown; sweeps?: OrgSweepResult[]; error?: string;
};
const ADMIN_RUN_KEEP_MS = 7 * 24 * HOUR;
/** Runs this process is executing: a second admin run waits for the first. */
const adminRunsLive = new Set<string>();

async function writeAdminRun(run: AdminGcRun): Promise<void> {
  const key = adminGcRunKey(run.id);
  await db.insert(regionState).values({ key, value: run, updatedBy: hostname() })
    .onConflictDoUpdate({ target: regionState.key, set: { value: run, updatedBy: hostname(), updatedAt: new Date() } });
}

/**
 * Starts retention (unless dry) and the block sweep for one org, or for every
 * org, in the background. One org takes the sweep lease before returning, so
 * a run beside the real sweep (or the platinum-vol-sweep unit) is refused,
 * not started: null. A sweep of every org takes the lease inside
 * runBlockSweep, as the daily run does, and finds it held the same way.
 */
export async function startAdminGc(opts: { org?: string; retention: boolean; dryRun: boolean; now?: number }): Promise<AdminGcRun | null> {
  if (adminRunsLive.size) return null;
  const run: AdminGcRun = { id: `gcr_${randomBytes(8).toString('hex')}`, state: 'running', org: opts.org ?? null, dry_run: opts.dryRun, retention: opts.retention, started_at: new Date().toISOString() };
  const go = opts.org ? await acquireOrgSweep(opts.org, { dryRun: opts.dryRun, now: opts.now }) : null;
  if (opts.org && !go) return null;
  adminRunsLive.add(run.id);
  try { await writeAdminRun(run); } catch (e) { adminRunsLive.delete(run.id); await go?.().catch(() => {}); throw e; }
  void (async () => {
    try {
      const retained = opts.retention && !opts.dryRun ? await runRetention(opts.now ?? Date.now(), retainVolume, { all: true }) : null;
      const sweeps = go ? [await go()] : await runBlockSweep({ dryRun: opts.dryRun });
      await writeAdminRun({ ...run, state: 'done', finished_at: new Date().toISOString(), retained, sweeps });
    } catch (e: any) {
      console.error(`[vol-gc] admin run ${run.id} failed: ${e?.message ?? e}`);
      await writeAdminRun({ ...run, state: 'failed', finished_at: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 500) }).catch(() => {});
    } finally {
      adminRunsLive.delete(run.id);
      await rawSql`DELETE FROM region_state WHERE key LIKE 'vol.gc.admin_run.%' AND updated_at < ${new Date(Date.now() - ADMIN_RUN_KEEP_MS).toISOString()}::timestamptz`.catch(() => {});
    }
  })();
  return run;
}

/** A run's record plus, for one org, how many shards its sweep has finished (the sweep's own progress row). */
export async function adminGcStatus(id: string): Promise<(AdminGcRun & { updated_at: string; progress: { shards_done: number; shards: number } | null }) | null> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, adminGcRunKey(id))).limit(1);
  if (!row) return null;
  const run = row.value as AdminGcRun;
  let progress: { shards_done: number; shards: number } | null = null;
  if (run.org && run.state === 'running') {
    const [p] = await db.select().from(regionState).where(eq(regionState.key, sweepProgressKey(run.org))).limit(1);
    const v = p?.value as { done?: number[]; shards?: number } | undefined;
    if (v?.done) progress = { shards_done: v.done.length, shards: v.shards ?? 0 };
  }
  return { ...run, updated_at: new Date(row.updatedAt).toISOString(), progress };
}

/** One run of the block sweep if one is due (region_state), else nothing. */
export async function runBlockSweepIfDue(opts: Pick<BlockSweepOpts, 'onStall'> = {}): Promise<OrgSweepResult[] | null> {
  if (halted()) return null;
  const st = await readLoop(SWEEP_STATE);
  if (!loopDue(st, Date.now(), DAY, sweepRetryMs(st))) return null;
  return runBlockSweep(opts);
}

// ── the _platform sweep (seeds and empty images) ──────────────────────────
// What no org sweep lists: the blocks, map segments and index pages under
// <P>/vol/_platform/. The reference rule and its IO are in platformSweep.ts;
// this runs it, under the block sweep's lease, as vol.gc.platform_sweep says
// (off by default; dry_run reports, on reclaims at most
// vol.gc.platform_sweep_max_quarantine objects a run).

export const PLATFORM_SWEEP_STATE = 'vol.gc.platform_sweep';
const PLATFORM_SWEEP_PROGRESS = 'vol.gc.platform_sweep.progress';

type PlatformSweepResult = OrgSweepResult & { dryRun: boolean; roots?: number; orgs?: number; capped?: number; wouldQuarantine?: DryRunCandidates; census?: Census };
/** What the loop state keeps of a run, for whoever reads region_state. */
type PlatformSweepSummary = Pick<PlatformSweepResult, 'dryRun' | 'live' | 'listed' | 'quarantined' | 'skippedRelive' | 'trashDeleted' | 'trashRestored' | 'roots' | 'orgs' | 'capped' | 'wouldQuarantine'> & { at: number; unreferencedBytes?: number };

/**
 * One run of the _platform sweep (platformSweep.ts): every retained commit of
 * every volume of every org, every seed and every empty image, against what
 * is stored under _platform. A dry run quarantines nothing and reports what
 * it would (wouldQuarantine); a real one resumes its own saved progress and
 * quarantines at most `quarantineMax`. Fails closed as an org's sweep does:
 * an abort deletes nothing in the shards it had not finished.
 */
export async function sweepPlatform(opts: { dryRun?: boolean; now?: number; alive?: () => void; shards?: number; quarantineMax?: number } = {}): Promise<PlatformSweepResult> {
  const now = opts.now ?? Date.now();
  const dryRun = !!opts.dryRun;
  const res: PlatformSweepResult = { org: PLATFORM_ORG, ran: false, dryRun, live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0 };
  const s3 = volS3();
  if (!s3) return { ...res, reason: 'object storage not configured' };
  const trashMs = historyPolicy().trashMs;
  const sdb = sweepDb();
  const io = platformSweepIO(s3, {
    async orgs() {
      // Every org with volumes, deleted ones included (orgSweepIO keeps a
      // volume deleted within the trash window): its reach is live too.
      const rows = await dbRetry('platform orgs', () => rawSql<{ org: string }[]>`
        SELECT org_id AS org FROM volumes WHERE driver = 'vold' GROUP BY org_id ORDER BY org_id`);
      res.orgs = rows.length;
      return rows.map((r) => r.org);
    },
    orgIO: (org) => orgSweepIO(s3, org, trashMs, now),
    async oldestIntentMs() {
      // Any org's: along volume_commit_intents_org_active_idx (partial on active).
      const [oi] = await dbRetry('platform oldest intent', () => sdb.select({ t: sql<Date | null>`min(${volumeCommitIntents.createdAt})` }).from(volumeCommitIntents)
        .where(eq(volumeCommitIntents.state, 'active')));
      return oi?.t ? new Date(oi.t).getTime() : null;
    },
    async loadProgress() {
      const [row] = await dbRetry('platform progress', () => sdb.select().from(regionState).where(eq(regionState.key, PLATFORM_SWEEP_PROGRESS)).limit(1));
      return (row?.value as SweepProgress | undefined) ?? null;
    },
    async saveProgress(p) {
      await dbRetry('platform save progress', () => sdb.insert(regionState).values({ key: PLATFORM_SWEEP_PROGRESS, value: p, updatedBy: hostname() })
        .onConflictDoUpdate({ target: regionState.key, set: { value: p, updatedBy: hostname(), updatedAt: new Date() } }));
    },
    onRoots: (n) => { res.roots = n; },
  });
  try {
    // As an org's sweep: inline metadata that should have reached S3 long
    // ago makes what those commits reach uncertain. Any org's, along
    // volume_commits_meta_pending_idx (partial on meta_flushed = false).
    const [stuck] = await dbRetry('platform unflushed metadata', () => db.execute(sql`
      SELECT count(*)::int AS n FROM volume_commits WHERE meta_flushed = false
         AND created_at < ${new Date(now - META_UNFLUSHED_SWEEP_BLOCK_MS).toISOString()}::timestamptz`)) as any[];
    if (Number(stuck?.n ?? 0) > 0) throw new SweepAbort(`${stuck.n} commit(s) have held inline metadata unflushed for over an hour`);
    const out = await sweepSharded(io, { now, trashMs, label: PLATFORM_ORG, dryRun, parallel: GC_PARALLEL, shards: opts.shards, alive: opts.alive, ...(dryRun ? {} : { quarantineMax: opts.quarantineMax }) });
    Object.assign(res, { live: out.live, listed: out.listed, quarantined: out.quarantined, skippedRelive: out.skippedRelive, trashDeleted: out.trashDeleted, trashRestored: out.trashRestored });
    if (out.deletedMissing) res.deletedMissing = out.deletedMissing;
    if (out.resumed) res.resumed = true;
    if (out.capped !== undefined) res.capped = out.capped;
    if (out.dryRunCandidates) res.wouldQuarantine = out.dryRunCandidates;
    if (out.census) res.census = out.census;
    res.walk = { rootReads: out.rootReads, mapReads: out.mapReads, reachHits: out.reachHits, recipeReads: out.recipeReads, recipeListed: out.recipeListed, wholeBlocks: out.wholeBlocks, cblkRecords: out.cblkRecords, resolveMs: out.resolveMs, peakReachBytes: out.peakReachBytes };
    if (!out.complete) { res.paused = true; res.ran = true; return res; }
    if (!dryRun) await dbRetry('platform clear progress', () => db.delete(regionState).where(eq(regionState.key, PLATFORM_SWEEP_PROGRESS)));
    res.ran = true;
    return res;
  } catch (e: any) {
    const out: PlatformSweepResult = { ...res, reason: `aborted, nothing deleted in this pass: ${e?.message ?? e}` };
    if (isInfrastructureDbError(e) || connectionReset(e)) out.infra = true;
    return out;
  }
}

/** The loop state's record of a run. */
function platformSweepSummary(r: PlatformSweepResult, at = Date.now()): PlatformSweepSummary {
  const unreferencedBytes = r.census ? Object.values(r.census.kinds).reduce((n, k) => n + (k?.unreferenced ?? 0), 0) : undefined;
  return {
    at, dryRun: r.dryRun, live: r.live, listed: r.listed, quarantined: r.quarantined, skippedRelive: r.skippedRelive, trashDeleted: r.trashDeleted, trashRestored: r.trashRestored,
    ...(r.roots !== undefined ? { roots: r.roots } : {}), ...(r.orgs !== undefined ? { orgs: r.orgs } : {}), ...(r.capped !== undefined ? { capped: r.capped } : {}),
    ...(r.wouldQuarantine ? { wouldQuarantine: r.wouldQuarantine } : {}), ...(unreferencedBytes !== undefined ? { unreferencedBytes } : {}),
  };
}

/** The most _platform objects one run quarantines while the mode is on (0 is no cap); the rest wait for the next run. */
export const PLATFORM_SWEEP_MAX_QUARANTINE = 10_000;
const platformQuarantineMax = (): number | undefined => {
  const n = Math.max(0, Math.floor(retiredNumber(K.VOL_PLATFORM_SWEEP_MAX_QUARANTINE, PLATFORM_SWEEP_MAX_QUARANTINE) || 0));
  return n > 0 ? n : undefined;
};

/**
 * One run of the _platform sweep if vol.gc.platform_sweep is not off and one
 * is due: every vol.gc.platform_sweep_days, or at once after the mode or the
 * cap changed. Under the block sweep's lease, so never beside an org sweep
 * run; null when off, not due, or the lease is held.
 */
export async function runPlatformSweepIfDue(opts: { onStall?: () => void | Promise<void> } = {}): Promise<PlatformSweepResult | null> {
  if (halted()) return null;
  const mode = platformSweepMode();
  if (mode === 'off') return null;
  const cap = mode === 'on' ? platformQuarantineMax() : undefined;
  const st = await readLoop(PLATFORM_SWEEP_STATE);
  const every = historyPolicy().platformSweepEveryMs;
  const sig = `${mode}:${cap ?? 0}`;
  // A mode or cap never tried yet runs at once (an operator's step of the
  // rollout); one tried and failed waits out the retry, as any run does.
  const due = st.tried !== sig
    || loopDue(st.mode !== undefined && `${st.mode}:${st.cap ?? 0}` === sig ? st : { ...st, lastSuccessAt: undefined }, Date.now(), every, sweepRetryMs(st));
  if (!due) return null;
  const holder = `vol-sweep-platform-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!(await leaseRequest(holder).catch(() => false))) return null;
  const onStall = opts.onStall;
  const lease = leaseKeeper(holder, onStall ? () => {
    void (async () => {
      lease.release();
      await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
      await markLoop(PLATFORM_SWEEP_STATE, { interruptedAt: Date.now() }).catch(() => {});
      await onStall();
    })();
  } : undefined);
  const startedAt = Date.now();
  try {
    await markLoop(PLATFORM_SWEEP_STATE, { lastRunAt: startedAt, tried: sig });
    const r = await sweepPlatform({ dryRun: mode !== 'on', alive: lease.alive, quarantineMax: cap });
    const sum = platformSweepSummary(r);
    const would = r.wouldQuarantine
      ? `, would quarantine ${r.wouldQuarantine.objects} object(s), ${r.wouldQuarantine.bytes} bytes (${Object.entries(r.wouldQuarantine.kinds).map(([k, v]) => `${k} ${v!.objects}/${v!.bytes} B`).join(', ')})`
      : '';
    console.log(`[vol-gc] platform sweep (${mode}${cap ? `, cap ${cap}` : ''}): ${r.reason ? 'stopped' : r.paused ? 'paused' : 'finished'}: roots ${r.roots ?? '?'}, orgs ${r.orgs ?? '?'}, `
      + `live ${r.live}, listed ${r.listed}, quarantined ${r.quarantined}${r.capped ? ` (${r.capped} left by the cap)` : ''}, skipped (claimed) ${r.skippedRelive}, trash deleted ${r.trashDeleted}, restored ${r.trashRestored}`
      + `${sum.unreferencedBytes !== undefined ? `, unreferenced ${sum.unreferencedBytes} bytes` : ''}${would}${r.reason ? `: ${r.reason}` : ''}`);
    if (halted() && !r.ran) {
      await markLoopEnd(PLATFORM_SWEEP_STATE, { lastRunAt: startedAt, interruptedAt: Date.now() }, 'interrupted');
      return r;
    }
    if (r.reason) {
      // Nothing reclaimed, and it repeats every retry until someone looks.
      if (!/sweep lease/.test(r.reason)) {
        console.error(`[vol-gc] ALERT platform sweep: ${r.reason}`);
        captureMessage('volume _platform sweep aborted', 'error', { alertKey: 'vol_platform_sweep_aborted', reason: r.reason, mode });
      }
      return r;
    }
    await markLoopEnd(PLATFORM_SWEEP_STATE, { lastRunAt: startedAt, lastSuccessAt: Date.now(), mode, cap: cap ?? 0, result: sum }, 'completed');
    return r;
  } finally {
    lease.stop();
    await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
  }
}

// ── claiming an expired commit (restore, fork, tag) ───────────────────────

const CLAIM_REFRESH_MS = 24 * HOUR;

/**
 * Make every object an expired (not yet purged) commit reaches safe to build
 * a new head on. Such a commit left the live set, so the sweep may already
 * have quarantined its objects, or be about to. For each object: in the org
 * namespace and fresh, nothing to do; older than a day, refresh it
 * (self-copy), which an in-flight sweep's re-stat sees as a claim; only in
 * trash/, copy it back. Missing everywhere: the commit cannot be restored.
 * A retained commit is in every sweep's live set and needs none of this.
 *
 * A block is held by whichever object stores it: blocks/<sha> (whole), or
 * (format 2) recipes/<sha> plus every pack that recipe names. A block stored
 * only as a recipe has no blocks/<sha>, so the recipe and its packs are what
 * is claimed.
 */
export async function claimCommitObjects(vol: { id: string; orgId: string }, commit: Pick<CommitRecord, 'id' | 'expiredAt' | 'purgedAt'>): Promise<{ checked: number; refreshed: number; resurrected: number }> {
  const out = { checked: 0, refreshed: 0, resurrected: 0 };
  if (!commit.expiredAt) return out;
  if (commit.purgedAt) throw new VolConflict(404, 'not_found', `commit ${commit.id} was purged`);
  const s3 = volS3();
  if (!s3) throw new VolConflict(503, 'unavailable', 'object storage is not configured on this control plane');
  const dir = commitDir(s3.cfg, vol.orgId, vol.id, commit.id);
  const now = Date.now();
  const reclaimed = () => new VolConflict(404, 'not_found', `commit ${commit.id} can no longer be restored: its data was reclaimed`);
  // Claims the org's copy of an object if it has one, refreshing it when old.
  const live = async (kind: ObjKind, sha: string): Promise<boolean> => {
    const key = objKey(s3.cfg, vol.orgId, kind, sha);
    const st = await statObject(s3, key);
    if (!st) return false;
    if (!Number.isFinite(st.mtimeMs) || st.mtimeMs < now - CLAIM_REFRESH_MS) { await copyObject(s3, key, key, { refresh: true }); out.refreshed++; }
    return true;
  };
  // Copies an object the sweep quarantined back into the org namespace.
  const resurrect = async (kind: ObjKind, sha: string): Promise<boolean> => {
    const tk = trashKey(s3.cfg, vol.orgId, kind, sha);
    if (!(await statObject(s3, tk))) return false;
    await copyObject(s3, tk, objKey(s3.cfg, vol.orgId, kind, sha));
    out.resurrected++;
    return true;
  };
  const held = async (kind: ObjKind, sha: string): Promise<boolean> => (await live(kind, sha)) || resurrect(kind, sha);
  // A seed's or an empty image's object, under _platform. The _platform
  // sweep (platformSweep.ts) reclaims what no retained commit of any volume
  // and no seed names, and an expired commit is none of those: claimed as an
  // org object is (refreshed when old, copied back from _platform's trash).
  const platformHeld = async (kind: ObjKind, sha: string): Promise<boolean> => {
    const key = platformObjKey(s3.cfg, kind, sha);
    const st = await statObject(s3, key);
    if (st) {
      if (!Number.isFinite(st.mtimeMs) || st.mtimeMs < now - CLAIM_REFRESH_MS) { await copyObject(s3, key, key, { refresh: true }); out.refreshed++; }
      return true;
    }
    const tk = platformTrashKey(s3.cfg, kind, sha);
    if (!(await statObject(s3, tk))) return false;
    await copyObject(s3, tk, key);
    out.resurrected++;
    return true;
  };
  const claim = async (kind: ObjKind, sha: string): Promise<void> => {
    out.checked++;
    if (await held(kind, sha)) return;
    if (await platformHeld(kind, sha)) return;
    throw reclaimed();
  };
  const packs = new Set<string>();
  const claimRecipePacks = async (block: string): Promise<void> => {
    const body = await getObject(s3, objKey(s3.cfg, vol.orgId, 'recipes', block));
    if (!body) throw reclaimed();
    const raw = recipePacksRaw(body);
    for (let at = 0; at < raw.length; at += 32) packs.add(raw.toString('hex', at, at + 32));
  };
  // A live copy (whole, then recipe) before any trash one: a block a later
  // commit stored again is claimed where it lives now.
  const claimBlock = async (b: string): Promise<void> => {
    out.checked++;
    if (await live('blocks', b)) return;
    if (await live('recipes', b)) return claimRecipePacks(b);
    if (await resurrect('blocks', b)) return;
    if (await resurrect('recipes', b)) return claimRecipePacks(b);
    if (await platformHeld('blocks', b)) return;
    throw reclaimed();
  };
  try {
    const c = commit as Partial<CommitRecord>;
    const [img, idx] = await Promise.all([
      c.imageSha ? readWithMetaFallback(s3, `${dir}image.json`, vol.orgId, 'image', c.imageSha, commit.id) : getObject(s3, `${dir}image.json`),
      c.indexSha ? readWithMetaFallback(s3, `${dir}index.bin`, vol.orgId, 'index', c.indexSha, commit.id) : getObject(s3, `${dir}index.bin`),
    ]);
    // A commit whose index never landed (ptxp-v2 P1) is its image alone.
    if (!img || (!idx && c.indexSha)) throw new VolConflict(404, 'not_found', `commit ${commit.id} was purged`);
    const root = idx ? parseIndexRoot(idx) : { pages: [] as string[], inoPages: [] as string[] };
    const segs = [...new Set(parseImageJson(img).segments.filter((x): x is string => !!x))];
    await eachLimit([...new Set([...root.pages, ...root.inoPages])], GC_PARALLEL, (p) => claim('idx', p));
    await eachLimit(segs, GC_PARALLEL, (seg) => claim('maps', seg));
    const blocks = new Set<string>();
    for (const seg of segs) {
      const body = await getObject(s3, objKey(s3.cfg, vol.orgId, 'maps', seg)) ?? await getObject(s3, platformObjKey(s3.cfg, 'maps', seg));
      if (!body) throw new VolConflict(404, 'not_found', `commit ${commit.id} can no longer be restored: a map segment is missing`);
      for (const b of parseMapSegment(body)) blocks.add(b);
    }
    await eachLimit([...blocks], GC_PARALLEL, claimBlock);
    await eachLimit([...packs], GC_PARALLEL, (p) => claim('packs', p));
  } catch (e) {
    if (e instanceof VolConflict) throw e;
    throw new VolConflict(503, 'unavailable', `could not claim commit ${commit.id}'s data: ${(e as any)?.message ?? e}`, { retry_after: 5 });
  }
  // Retained again from here on: the next retention pass sees the new head
  // (or tag) that references these objects.
  await db.update(volumeCommits).set({ expiredAt: null }).where(and(eq(volumeCommits.id, commit.id), isNull(volumeCommits.purgedAt)));
  return out;
}

// ── metrics (Prometheus, on the /metrics scrape) ──────────────────────────

/**
 * Fleet-level volume gauges, bounded cardinality (no per-org or per-volume
 * series). Each answers "is committed data at risk right now": mounts whose
 * final commit has not landed, a merge FIFO that is not draining or has
 * parked a job, commit.json lagging, a dirty mount that stopped committing,
 * and the age of the GC passes that bill and reclaim.
 */
export async function volumeMetricsLines(): Promise<string[]> {
  const [r] = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM volume_mounts WHERE state = 'unflushed' AND unmounted_at IS NULL) AS unflushed,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(updated_at))::int, 0) FROM volume_mounts
        WHERE state = 'unflushed' AND unmounted_at IS NULL) AS unflushed_oldest_s,
      (SELECT count(*)::int FROM volume_merge_jobs j WHERE j.state IN ('pending','running')
        AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)) AS merge_backlog,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(j.created_at))::int, 0) FROM volume_merge_jobs j
        WHERE j.state IN ('pending','running')
          AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)) AS merge_oldest_s,
      (SELECT count(*)::int FROM volume_merge_jobs j WHERE j.state = 'failed' AND j.superseded_at IS NULL
        AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)) AS merge_failed,
      (SELECT count(*)::int FROM volume_commits WHERE s3_written = false AND created_at < now() - interval '10 minutes') AS json_lag,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(COALESCE(last_commit_at, created_at)))::int, 0) FROM volume_mounts
        WHERE state = 'mounted' AND unmounted_at IS NULL AND read_only = false AND dirty_bytes > 0) AS dirty_commit_age_s,
      (SELECT count(*)::int FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL) AS volumes,
      (SELECT COALESCE(sum(jsonb_array_length(metadata->'volUnflushed')), 0)::int FROM hosts
        WHERE state <> 'gone' AND jsonb_typeof(metadata->'volUnflushed') = 'array') AS host_unflushed,
      (SELECT count(*)::int FROM hosts h, jsonb_array_elements(CASE WHEN jsonb_typeof(h.metadata->'volUnflushed') = 'array' THEN h.metadata->'volUnflushed' ELSE '[]'::jsonb END) e
        WHERE h.state <> 'gone' AND jsonb_typeof(h.metadata->'volUnflushed') = 'array'
          AND h.last_heartbeat > now() - interval '5 minutes' AND e->>'fenced' = 'true') AS host_fenced,
      (SELECT COALESCE(sum(vol_overlay_bytes), 0)::bigint FROM hosts WHERE state <> 'gone') AS overlay_bytes,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at))::int, 0) FROM volume_commits WHERE meta_flushed = false) AS meta_oldest_s,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at))::int, 0) FROM volume_pending_rows WHERE lost_at IS NULL) AS pending_oldest_s
  `) as any[];
  const [sweep, retention] = await Promise.all([readLoop(SWEEP_STATE), readLoop(RETENTION_STATE)]);
  const rpo = await rpoMetricsLines().catch((e: any) => {
    console.warn(`[metrics] RPO gauges: ${e?.message ?? e}`);
    return [] as string[];
  });
  const age = (t?: number) => (t === undefined ? -1 : Math.max(0, Math.round((Date.now() - t) / 1000)));
  const g = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${v}`];
  const counter = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${v}`];
  return [
    ...g('aec_vol_volumes', 'Live v1 volumes', Number(r?.volumes ?? 0)),
    ...g('aec_vol_mounts_unflushed', 'Mounts whose final commit has not landed (the host keeps the overlay and retries)', Number(r?.unflushed ?? 0)),
    ...g('aec_vol_mounts_unflushed_oldest_age_s', 'Age of the oldest unflushed mount; its data is lost if that host dies', Number(r?.unflushed_oldest_s ?? 0)),
    ...g('aec_vol_mounts_dirty_commit_age_s', 'Oldest time since the last commit of a dirty read/write mount (commit lag)', Number(r?.dirty_commit_age_s ?? 0)),
    ...g('aec_vol_host_unflushed_generations', 'Mount generations the hosts themselves report as holding data not yet on their volume', Number(r?.host_unflushed ?? 0)),
    ...g('aec_vol_host_fenced_mounts', 'Mounts their host fenced for a state lock held for minutes: their I/O fails until the fence lifts or the daemon is handed off', Number(r?.host_fenced ?? 0)),
    ...g('aec_vol_overlay_bytes', 'Bytes in read/write mount overlays across hosts (grows while S3 is unreachable)', Number(r?.overlay_bytes ?? 0)),
    ...g('aec_vol_merge_backlog', 'Merge jobs pending or running', Number(r?.merge_backlog ?? 0)),
    ...g('aec_vol_merge_oldest_age_s', 'Age of the oldest merge job not yet merged', Number(r?.merge_oldest_s ?? 0)),
    ...g('aec_vol_merge_failed', 'Merge jobs parked as failed and not yet committed again by their mount: data not on its head', Number(r?.merge_failed ?? 0)),
    ...g('aec_vol_meta_unflushed_oldest_age_s', 'Age of the oldest commit whose inline metadata is only in Postgres', Number(r?.meta_oldest_s ?? 0)),
    ...g('aec_vol_fast_ack_pending_oldest_age_s', 'Age of the oldest fast-acked block not yet in S3 (only on its writer and L2)', Number(r?.pending_oldest_s ?? 0)),
    ...g('aec_vol_commit_json_lag', 'Commits whose commit.json has not reached S3 after 10 minutes', Number(r?.json_lag ?? 0)),
    ...g('aec_vol_sweep_last_success_age_s', 'Seconds since the block sweep (billing and reclaim) last completed; -1 = never', age(sweep.lastSuccessAt)),
    ...g('aec_vol_sweep_aborted_orgs', 'Orgs whose last block sweep aborted (nothing reclaimed or billed for them)', Number(sweep.abortedCount ?? 0)),
    ...g('aec_vol_retention_last_success_age_s', 'Seconds since commit retention last completed; -1 = never', age(retention.lastSuccessAt)),
    ...counter('aec_vol_mount_departing_waits_total', 'Mounts that waited for a departing writer\'s last commit to reach the head (this process)', departingWaits.waited),
    ...counter('aec_vol_mount_departing_timeouts_total', 'Of those, mounts that went ahead at the wait bound with the writer still outstanding', departingWaits.timedOut),
    ...counter('aec_vol_mount_departing_refused_total', 'Of those, mounts refused (409 volume_flushing) because the writer\'s last data was still being saved at the wait bound', departingWaits.refused),
    ...counter('aec_vol_mount_departing_stuck_total', 'Mounts that went ahead past a departing writer whose save failed for good (tree_too_large, scratch image over budget)', departingWaits.stuck),    ...counter('aec_vol_mount_subimage_behind_total', 'New drive sub_path mounts that opened on an earlier head\'s image while the head\'s was derived; volume.sync catches them up (this process)', driveSubimageFallbacks.behind),
    ...counter('aec_vol_mount_subimage_waited_total', 'New drive sub_path mounts that waited for the head\'s image because no earlier one was there', driveSubimageFallbacks.waited),
    ...counter('aec_vol_mount_optional_held_total', 'Mounts marked required: false that a create or attach could not prepare and held instead of failing the request (this process)', optionalMountStats.held),
    ...counter('aec_vol_mount_optional_host_failed_total', 'Mounts marked required: false that a host could not attach and that were held for a retry (this process)', optionalMountStats.hostFailed),
    ...counter('aec_vol_mount_optional_retried_total', 'Retries of held optional mounts (this process)', optionalMountStats.retried),
    ...counter('aec_vol_mount_optional_attached_total', 'Held optional mounts a retry attached (this process)', optionalMountStats.attached),
    ...counter('aec_vol_mount_subimage_stale_total', 'Of those, mounts whose wait ended without the head\'s image (derivation failed or too slow) and that opened on an earlier image of any age instead of answering 503', driveSubimageFallbacks.stale),
    ...counter('aec_vol_subimage_derive_enqueued_total', 'sub_path image derivations enqueued (this process)', subimageDerives.enqueued),
    ...counter('aec_vol_subimage_derive_coalesced_total', 'Head reads that waited on a derivation of the folder already in flight instead of enqueuing one (this process)', subimageDerives.coalesced),
    ...counter('aec_vol_sync_subimage_behind_total', 'Drive syncs of sub_path mounts that caught up to an earlier head\'s image while the head\'s was derived (this process)', syncSubimageServed.behind),
    ...counter('aec_vol_settled_commits_total', 'Commits stored behind their ack whose stored-bytes count became what they uploaded (this process; volSettleUploads)', settledUploads.settled),
    ...counter('aec_vol_settled_freed_bytes_total', 'Bytes those commits no longer count against the stored-bytes budgets before the next sweep (this process)', settledUploads.freedBytes),
    ...counter('aec_vol_settle_kept_whole_total', 'Commits that could settle and kept every changed block counted whole: their last report carried no certain figure (this process)', settledUploads.keptWhole),
    ...counter('aec_vol_mount_fenced_drops_total', 'Mount generations a takeover fenced that reported dropping unsaved writes (this process)', fencedDrops.reports),
    ...counter('aec_vol_mount_fenced_dropped_bytes_total', 'Unsaved bytes those fenced generations dropped (this process)', fencedDrops.bytes),
    ...rpo,
  ];
}

/** Most mounts named one by one in the per-mount RPO gauges (the oldest unsaved first). */
const RPO_METRIC_MOUNTS = 50;

/**
 * M0, the bounded RPO (docs/internal/vol-rpo.md): the fleet's live writable
 * mounts by the age of their oldest unsaved write, as their hosts report it
 * in volSave. Fleet gauges, plus one series per mount for the
 * RPO_METRIC_MOUNTS oldest that hold unsaved writes (bounded cardinality).
 */
async function rpoMetricsLines(): Promise<string[]> {
  const targetS = rpoPolicy().targetS;
  const [f] = await db.execute(sql`
    SELECT
      COALESCE(max(EXTRACT(EPOCH FROM now() - unsaved_since)), 0)::int AS age_max,
      count(*) FILTER (WHERE unsaved_since < now() - make_interval(secs => ${targetS * 0.75}))::int AS at_risk,
      count(*) FILTER (WHERE unsaved_since < now() - make_interval(secs => ${targetS}))::int AS breached,
      count(*) FILTER (WHERE backpressure)::int AS backpressure,
      count(*) FILTER (WHERE unsaved_since IS NOT NULL)::int AS unsaved,
      COALESCE(sum(dirty_bytes) FILTER (WHERE unsaved_since IS NOT NULL), 0)::bigint AS unsaved_bytes
      FROM volume_mounts
     WHERE unmounted_at IS NULL AND read_only = false AND state IN ('mounted', 'unflushed')`) as any[];
  const top = await db.execute(sql`
    SELECT id, volume_id, mount_path, dirty_bytes, backpressure,
           EXTRACT(EPOCH FROM now() - unsaved_since)::int AS age_s
      FROM volume_mounts
     WHERE unmounted_at IS NULL AND read_only = false AND state IN ('mounted', 'unflushed') AND unsaved_since IS NOT NULL
     ORDER BY unsaved_since LIMIT ${RPO_METRIC_MOUNTS}`) as any[];
  const g = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${v}`];
  const esc = (v: unknown) => String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const label = (r: any) => `mount_id="${esc(r.id)}",volume_id="${esc(r.volume_id)}",path="${esc(r.mount_path)}"`;
  return [
    ...g('aec_vol_rpo_target_s', 'The bounded RPO (vol.rpo_target_s): the most seconds of saved work a host loss may cost a writable mount', targetS),
    ...g('aec_vol_rpo_unsaved_age_max_s', 'Age of the oldest unsaved write on any live writable mount (the fleet\'s live RPO)', Number(f?.age_max ?? 0)),
    ...g('aec_vol_rpo_mounts_at_risk', 'Live writable mounts whose oldest unsaved write is past three quarters of the RPO target', Number(f?.at_risk ?? 0)),
    ...g('aec_vol_rpo_mounts_breached', 'Live writable mounts whose oldest unsaved write is older than the RPO target: the bound is broken for them', Number(f?.breached ?? 0)),
    ...g('aec_vol_rpo_mounts_backpressure', 'Live writable mounts whose host is slowing their writes to keep the RPO', Number(f?.backpressure ?? 0)),
    ...g('aec_vol_rpo_mounts_unsaved', 'Live writable mounts holding writes not yet in a commit', Number(f?.unsaved ?? 0)),
    ...g('aec_vol_rpo_unsaved_bytes', 'Bytes not yet in a commit across live writable mounts with unsaved writes', Number(f?.unsaved_bytes ?? 0)),
    `# HELP aec_vol_rpo_mount_unsaved_age_s Age of a mount's oldest unsaved write (the ${RPO_METRIC_MOUNTS} oldest only)`,
    `# TYPE aec_vol_rpo_mount_unsaved_age_s gauge`,
    ...top.map((r) => `aec_vol_rpo_mount_unsaved_age_s{${label(r)}} ${Math.max(0, Number(r.age_s ?? 0))}`),
    `# HELP aec_vol_rpo_mount_unsaved_bytes A mount's bytes not yet in a commit (the ${RPO_METRIC_MOUNTS} oldest unsaved only)`,
    `# TYPE aec_vol_rpo_mount_unsaved_bytes gauge`,
    ...top.map((r) => `aec_vol_rpo_mount_unsaved_bytes{${label(r)}} ${Math.max(0, Number(r.dirty_bytes ?? 0))}`),
    `# HELP aec_vol_rpo_mount_backpressure 1 while a mount's host slows its writes (the ${RPO_METRIC_MOUNTS} oldest unsaved only)`,
    `# TYPE aec_vol_rpo_mount_backpressure gauge`,
    ...top.map((r) => `aec_vol_rpo_mount_backpressure{${label(r)}} ${r.backpressure ? 1 : 0}`),
  ];
}
