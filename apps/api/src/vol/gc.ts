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

import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { db, sql as rawSql } from '../db/client';
import { volumes, volumeCommits, volumeCommitIntents, volumeMergeJobs, volumeMounts, volumeSubimages, volumeTags, hostCommands, regionState } from '../db/schema';
import { cfgNumber, K, VOL_SIZE_CLASSES_GIB } from '../config';
import { volS3, commitDir, objKey, platformObjKey, trashKey, orgPrefix, getObject, listObjects, statObject, copyObject, deleteObject, type ListedObject, type ObjKind, type VolS3 } from './s3';
import { captureMessage } from '../observability';
import { VolConflict, type CommitRecord } from './commits';
import { parseImageJson, parseIndexRoot, parseMapSegment } from './format';
import { dispatchMerge, flushPendingCommitJson, onMergeCommandFailed } from './commits';
import { notifyVol, subimageKey } from './events';
import { markHostMountsLost } from './mounts';
import { emptyImage, ensureEmptyImage, LIVE_MOUNT_STATES } from './service';
import { flushPendingMeta, heldMetaShas, loadMetaBody, readWithMetaFallback, META_UNFLUSHED_SWEEP_BLOCK_MS } from './meta';
import { healStalePending, pendingBlockShas, reapLostPendingBlocks, reconcileFastAck } from './fastack';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BUCKET_MS = 10 * 60_000;
const NEVER_THINNED = new Set(['api', 'restore', 'fork']);

// ── retention (pure) ──────────────────────────────────────────────────────

export type RetentionCommit = { id: string; seq: number | null; onHead: boolean; kind: string; createdAt: number };

/**
 * Which commits of ONE volume stay retained. `pinned` carries every id held by
 * something outside the chain: tags, live mounts' base/mounted commits, pending
 * merge jobs' side commits, live sub_path images' sources, active intents.
 */
export function computeRetained(commits: RetentionCommit[], pinned: Set<string>, now: number, opts: { keepLast: number; days: number }): Set<string> {
  const keep = new Set<string>();
  const horizon = now - opts.days * DAY;
  const head = commits.filter((c) => c.onHead && c.seq !== null).sort((a, b) => Number(b.seq) - Number(a.seq));
  for (const c of head.slice(0, opts.keepLast)) keep.add(c.id);
  const bucketTaken = new Set<number>();
  for (const c of head) {
    if (c.createdAt < horizon) continue;
    if (now - c.createdAt <= HOUR || NEVER_THINNED.has(c.kind)) { keep.add(c.id); continue; }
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

async function pinnedCommitIds(volumeId: string): Promise<Set<string>> {
  const pins = new Set<string>();
  const add = (v: string | null | undefined) => { if (v) pins.add(v); };
  const [tags, mounts, jobs, subs, intents] = await Promise.all([
    db.select({ c: volumeTags.commitId }).from(volumeTags).where(eq(volumeTags.volumeId, volumeId)),
    db.select({ b: volumeMounts.baseCommitId, m: volumeMounts.mountedCommitId }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, volumeId), sql`${volumeMounts.state} NOT IN ('unmounted','lost','failed')`)),
    // A parked (failed) job's side commit is committed data that is not on
    // the head yet: it stays pinned until an admin retry merges it, its mount
    // commits the same changes again (superseded), or the job row reaches its
    // end of life.
    db.select({ c: volumeMergeJobs.sideCommitId }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), sql`(${volumeMergeJobs.state} IN ('pending','running')
        OR (${volumeMergeJobs.state} = 'failed' AND ${volumeMergeJobs.supersededAt} IS NULL))`)),
    db.select({ c: volumeSubimages.commitId }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, volumeId), sql`${volumeSubimages.lastUsedAt} > now() - interval '7 days'`)),
    db.select({ c: volumeCommitIntents.commitId, b: volumeCommitIntents.baseCommitId }).from(volumeCommitIntents)
      .where(and(eq(volumeCommitIntents.volumeId, volumeId), eq(volumeCommitIntents.state, 'active'))),
  ]);
  for (const t of tags) add(t.c);
  for (const m of mounts) { add(m.b); add(m.m); }
  for (const j of jobs) add(j.c);
  for (const s of subs) add(s.c);
  for (const i of intents) { add(i.c); add(i.b); }
  return pins;
}

/** Expire what fell out of retention, revive what a new pin holds, purge what expired 48 h ago. */
export async function runRetention(now = Date.now()): Promise<{ volumes: number; expired: number; purged: number; reaped: number }> {
  const keepLast = cfgNumber(K.VOL_RETENTION_COMMITS) || 50;
  const days = cfgNumber(K.VOL_RETENTION_DAYS) || 7;
  const trashMs = Math.max(48, cfgNumber(K.VOL_GC_TRASH_HOURS) || 48) * HOUR;
  const vols = await db.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.driver, 'vold'), isNull(volumes.deletedAt)));
  let expired = 0;
  // Volumes are independent; eight at a time keeps an hourly pass over
  // thousands of volumes to minutes without crowding the pool.
  await eachLimit(vols, 8, async (v) => {
    const rows = await db.select({ id: volumeCommits.id, seq: volumeCommits.seq, onHead: volumeCommits.onHead, kind: volumeCommits.kind,
      createdAt: volumeCommits.createdAt, expiredAt: volumeCommits.expiredAt })
      .from(volumeCommits).where(and(eq(volumeCommits.volumeId, v.id), isNull(volumeCommits.purgedAt)));
    const keep = computeRetained(rows.map((r) => ({ id: r.id, seq: r.seq === null ? null : Number(r.seq), onHead: r.onHead, kind: r.kind, createdAt: new Date(r.createdAt).getTime() })),
      await pinnedCommitIds(v.id), now, { keepLast, days });
    const toExpire = rows.filter((r) => !keep.has(r.id) && !r.expiredAt).map((r) => r.id);
    const toRevive = rows.filter((r) => keep.has(r.id) && r.expiredAt).map((r) => r.id);
    if (toExpire.length) await db.update(volumeCommits).set({ expiredAt: new Date(now) }).where(inArray(volumeCommits.id, toExpire));
    if (toRevive.length) await db.update(volumeCommits).set({ expiredAt: null }).where(inArray(volumeCommits.id, toRevive));
    expired += toExpire.length;
  });
  const purged = await purgeExpired(now - trashMs);
  await dropIdleSubimages(now - (days * DAY));
  const reaped = await reapEndedRows();
  return { volumes: vols.length, expired, purged, reaped };
}

/** Days a finished row (purged commit, finished intent or merge job, ended mount) is kept for forensics. */
export const ROW_EOL_DAYS = 30;

/**
 * Metadata end of life. A purged commit's dir is already gone from S3, a
 * finished intent or merge job holds nothing, and an ended mount pins
 * nothing: after ROW_EOL_DAYS they are deleted, 5000 at a time per table
 * through the 0112 partial indexes, so the tables stop growing with every
 * background commit.
 */
async function reapEndedRows(): Promise<number> {
  const cutoff = sql`now() - make_interval(days => ${ROW_EOL_DAYS})`;
  const batches: Array<ReturnType<typeof sql>> = [
    // A merged job stays while its side commit is retained: restorableCommit
    // follows it from a sub_path side commit (a re-rooted subtree) to the
    // merge commit a restore, fork or tag of it really means. A parked job
    // pins its own side commit, so it ends by age alone.
    sql`DELETE FROM volume_merge_jobs WHERE id IN (SELECT j.id FROM volume_merge_jobs j
          WHERE j.state IN ('done','failed') AND j.finished_at < ${cutoff}
            AND (j.state = 'failed'
                 OR NOT EXISTS (SELECT 1 FROM volume_commits c WHERE c.id = j.side_commit_id AND c.purged_at IS NULL))
          LIMIT 5000)`,
    sql`DELETE FROM volume_commit_intents WHERE id IN (SELECT id FROM volume_commit_intents
          WHERE state <> 'active' AND finished_at < ${cutoff} LIMIT 5000)`,
    sql`DELETE FROM volume_mounts WHERE id IN (SELECT id FROM volume_mounts
          WHERE unmounted_at IS NOT NULL AND unmounted_at < ${cutoff} LIMIT 5000)`,
    // A purged commit may still be named by a live merge job or tag only if
    // something is badly wrong; those rows stay, the rest go.
    sql`DELETE FROM volume_commits c WHERE c.id IN (SELECT id FROM volume_commits
          WHERE purged_at IS NOT NULL AND purged_at < ${cutoff} LIMIT 5000)
          AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs j WHERE j.side_commit_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM volume_tags t WHERE t.commit_id = c.id)`,
  ];
  let n = 0;
  for (const q of batches) {
    const rows = await db.execute(sql`WITH d AS (${q} RETURNING 1) SELECT count(*)::int AS n FROM d`) as any[];
    n += Number(rows[0]?.n ?? 0);
  }
  return n;
}

/**
 * Derived sub_path images nobody used for the retention window and no live
 * mount serves: drop the row (so the sweep stops counting its roots) and its
 * two root objects. Blocks are left to the sweep.
 */
async function dropIdleSubimages(before: number): Promise<void> {
  const s3 = volS3();
  const idle = await db.select().from(volumeSubimages).where(and(
    lt(volumeSubimages.lastUsedAt, new Date(before)),
    sql`NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumeSubimages.volumeId}
          AND m.mounted_commit_id = ${volumeSubimages.commitId} AND m.sub_path = ${volumeSubimages.subPath}
          AND m.unmounted_at IS NULL)`,
  )).limit(1000);
  for (const sub of idle) {
    try {
      if (s3) {
        const [v] = await db.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, sub.volumeId)).limit(1);
        const dir = `${orgPrefix(s3.cfg, v!.orgId)}${sub.volumeId}/sub/${sub.commitId}/${createHash('sha256').update(sub.subPath).digest('hex')}/`;
        for (const f of ['image.json', 'index.bin']) await deleteObject(s3, `${dir}${f}`);
      }
      await db.delete(volumeSubimages).where(and(eq(volumeSubimages.volumeId, sub.volumeId), eq(volumeSubimages.commitId, sub.commitId), eq(volumeSubimages.subPath, sub.subPath)));
    } catch (e: any) {
      console.warn(`[vol-gc] drop sub_path image ${sub.volumeId}/${sub.commitId}: ${e?.message ?? e}`);
    }
  }
}

/**
 * Delete the commit dirs of commits expired before `before`, and of deleted
 * volumes' commits, then mark them purged. Pages of 2000, 16 commits at a
 * time, until nothing is left or the pass has run PURGE_BUDGET_MS: at a few
 * hundred commits a second fleet-wide a fixed cap per hour fell behind for
 * good.
 */
const PURGE_BUDGET_MS = 20 * 60_000;
async function purgeExpired(before: number): Promise<number> {
  const s3 = volS3();
  if (!s3) return 0;
  const cut = `${new Date(before).toISOString()}`;
  const started = Date.now();
  let n = 0;
  const failed = new Set<string>();
  while (Date.now() - started < PURGE_BUDGET_MS) {
    // Two index-driven legs (0112's expired index, and deleted volumes)
    // instead of one OR over a join, which the planner can only scan. A
    // commit whose inline metadata is still on its way to S3 waits: deleting
    // its dir now would race the flush writing it back.
    const rows = await db.execute(sql`
      (SELECT c.id, c.volume_id, c.org_id FROM volume_commits c
        WHERE c.purged_at IS NULL AND c.expired_at IS NOT NULL AND c.expired_at < ${cut}::timestamptz AND c.meta_flushed LIMIT 2000)
      UNION
      (SELECT c.id, c.volume_id, c.org_id FROM volumes v JOIN volume_commits c ON c.volume_id = v.id
        WHERE v.deleted_at IS NOT NULL AND v.deleted_at < ${cut}::timestamptz AND c.purged_at IS NULL AND c.meta_flushed LIMIT 2000)
    `) as Array<{ id: string; volume_id: string; org_id: string }>;
    const todo = rows.filter((r) => !failed.has(r.id));
    if (!todo.length) break;
    await eachLimit(todo, 16, async (r) => {
      const dir = commitDir(s3.cfg, r.org_id, r.volume_id, r.id);
      try {
        await Promise.all(['commit.json', 'index.bin', 'image.json'].map((f) => deleteObject(s3, `${dir}${f}`)));
        await db.update(volumeCommits).set({ purgedAt: new Date(), expiredAt: sql`COALESCE(${volumeCommits.expiredAt}, now())` }).where(eq(volumeCommits.id, r.id));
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
const SWEEP_LEASE_S = 900;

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

class SweepAbort extends Error {}

/** Everything a set of roots reaches, reading each map segment and index root once. */
/**
 * Every object the roots reach. A missing object aborts the sweep (the live
 * set would be unknown), except under `lenient`, for the roots of a deleted
 * volume: they are kept only through the trash window, nothing live depends
 * on them, and one of them missing must not stop the org's reclamation for
 * that whole window. Those are counted in `lenient.missing` and skipped.
 */
type Root = { imageKey: string; indexKey: string; commitId?: string; imageSha?: string; indexSha?: string };
async function reachable(s3: VolS3, org: string, roots: Root[], lenient?: { missing: number }): Promise<Set<string>> {
  const live = new Set<string>();
  const seenMaps = new Set<string>();
  const readObj = async (kind: ObjKind, sha: string): Promise<Uint8Array | null> => {
    const body = await getObject(s3, objKey(s3.cfg, org, kind, sha))
      ?? await getObject(s3, platformObjKey(s3.cfg, kind, sha))
      ?? await getObject(s3, trashKey(s3.cfg, org, kind, sha))
      // Inline metadata not flushed yet (meta.ts): held in Postgres.
      ?? (kind === 'maps' ? await loadMetaBody(org, 'maps', sha) : null);
    if (!body && !lenient) throw new SweepAbort(`${kind}/${sha} is referenced but missing`);
    if (!body) lenient!.missing++;
    return body;
  };
  // Roots are read GC_PARALLEL at a time: a sweep walks every retained
  // commit, and one GET after another made it minutes long.
  await eachLimit(roots, GC_PARALLEL, async (r) => {
    if (lenient) {
      // Unreadable counts as missing too (a torn or truncated object). What
      // a live volume shares with it is protected by that volume's own walk.
      try { await walkRoot(r); } catch { lenient.missing++; }
      return;
    }
    await walkRoot(r);
  });
  return live;

  async function walkRoot(r: Root) {
    // A commit's root may still be held in Postgres (inline metadata).
    const [img, idx] = await Promise.all([
      r.imageSha ? readWithMetaFallback(s3, r.imageKey, org, 'image', r.imageSha, r.commitId) : getObject(s3, r.imageKey),
      r.indexSha ? readWithMetaFallback(s3, r.indexKey, org, 'index', r.indexSha, r.commitId) : getObject(s3, r.indexKey),
    ]);
    if (!img || !idx) throw new SweepAbort(`commit root missing: ${img ? r.indexKey : r.imageKey}`);
    const root = parseIndexRoot(idx);
    for (const p of [...root.pages, ...root.inoPages]) live.add(p);
    const segs: string[] = [];
    for (const seg of parseImageJson(img).segments) {
      if (!seg) continue;
      live.add(seg);
      if (seenMaps.has(seg)) continue;
      seenMaps.add(seg);
      segs.push(seg);
    }
    await Promise.all(segs.map(async (seg) => {
      const body = await readObj('maps', seg);
      if (body) for (const b of parseMapSegment(body)) live.add(b);
    }));
  }
}

const GC_PARALLEL = 32;

/** Runs fn over items, at most `limit` at a time; the first failure rejects. */
async function eachLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const x = items[next++]!;
      try { await fn(x); } catch (e) { failed ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== null) throw failed;
}

export type OrgSweepResult = { org: string; ran: boolean; reason?: string; live: number; listed: number; quarantined: number; skippedRelive: number; trashDeleted: number; trashRestored: number; deletedMissing?: number };

/**
 * What the trash pass does with one trash object. A live sha is restored
 * (copied back unless its original exists) and its trash copy dropped: a
 * restore, fork or tag of an expired-but-unpurged commit makes blocks live
 * again after the sweep quarantined them, and deleting them here would leave
 * that head pointing at nothing. Anything else is deleted once it has sat a
 * full window, and kept until then.
 */
export function trashAction(o: { sha: string; mtimeMs: number }, live: Set<string>, now: number, trashMs: number): 'restore' | 'delete' | 'keep' {
  if (live.has(o.sha)) return 'restore';
  return Number.isFinite(o.mtimeMs) && o.mtimeMs < now - trashMs ? 'delete' : 'keep';
}

/** One org's sweep. Fails closed: an abort deletes nothing and leaves unique_bytes untouched. */
export async function sweepOrg(org: string, opts: { dryRun?: boolean; now?: number } = {}): Promise<OrgSweepResult> {
  const now = opts.now ?? Date.now();
  const res: OrgSweepResult = { org, ran: false, live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0 };
  const s3 = volS3();
  if (!s3) return { ...res, reason: 'object storage not configured' };
  const trashMs = Math.max(48, cfgNumber(K.VOL_GC_TRASH_HOURS) || 48) * HOUR;
  try {
    // 1. Roots: retained commits of live volumes and of volumes deleted within
    //    the trash window, plus their derived sub_path images.
    const vols = await db.select().from(volumes).where(and(eq(volumes.orgId, org), eq(volumes.driver, 'vold'),
      // A raw fragment binds as text: postgres.js refuses a Date here.
      sql`(${volumes.deletedAt} IS NULL OR ${volumes.deletedAt} > ${new Date(now - trashMs).toISOString()}::timestamptz)`)).orderBy(volumes.createdAt);
    const volIds = vols.map((v) => v.id);
    const commits = volIds.length ? await db.select({ id: volumeCommits.id, volumeId: volumeCommits.volumeId, imageSha: volumeCommits.imageSha, indexSha: volumeCommits.indexSha }).from(volumeCommits)
      .where(and(inArray(volumeCommits.volumeId, volIds), isNull(volumeCommits.expiredAt), isNull(volumeCommits.purgedAt))) : [];
    const subs = volIds.length ? await db.select().from(volumeSubimages).where(inArray(volumeSubimages.volumeId, volIds)) : [];
    // Inline metadata that should have reached S3 long ago: something is
    // wrong with the flush, and what those commits reach is not certain.
    const [stuck] = await db.execute(sql`
      SELECT count(*)::int AS n FROM volume_commits WHERE org_id = ${org} AND meta_flushed = false
         AND created_at < ${new Date(now - META_UNFLUSHED_SWEEP_BLOCK_MS).toISOString()}::timestamptz`) as any[];
    if (Number(stuck?.n ?? 0) > 0) throw new SweepAbort(`${stuck.n} commit(s) have held inline metadata unflushed for over an hour`);
    const perVolume = new Map<string, Set<string>>(volIds.map((id) => [id, new Set<string>()]));
    const deletedMissing = { missing: 0 };
    const live = new Set<string>();
    await eachLimit(vols, 4, async (v) => {
      const roots = commits.filter((c) => c.volumeId === v.id).map((c) => {
        const dir = commitDir(s3.cfg, org, v.id, c.id);
        return { imageKey: `${dir}image.json`, indexKey: `${dir}index.bin`, commitId: c.id, imageSha: c.imageSha, indexSha: c.indexSha } as Root;
      });
      for (const sub of subs.filter((x) => x.volumeId === v.id)) {
        const dir = `${orgPrefix(s3.cfg, org)}${v.id}/sub/${sub.commitId}/${createHash('sha256').update(sub.subPath).digest('hex')}/`;
        roots.push({ imageKey: `${dir}image.json`, indexKey: `${dir}index.bin` });
      }
      const shas = await reachable(s3, org, roots, v.deletedAt ? deletedMissing : undefined);
      perVolume.set(v.id, shas);
      for (const s of shas) live.add(s);
    });
    // Held metadata and fast-acked blocks not in S3 yet are live whatever
    // the walk above saw: a commit may reference them before they land.
    const held = await heldMetaShas(org);
    for (const x of held.shas) live.add(x);
    for (const m of held.maps) for (const b of parseMapSegment(m)) live.add(b);
    for (const x of await pendingBlockShas(org)) live.add(x);
    res.live = live.size;
    if (deletedMissing.missing) {
      res.deletedMissing = deletedMissing.missing;
      console.warn(`[vol-gc] sweep ${org}: ${deletedMissing.missing} object(s) of recently deleted volumes are already gone; skipped`);
    }
    if (!live.size && commits.length) throw new SweepAbort('empty live set while retained commits exist');

    // 2. The oldest active intent bounds what may be old enough to reclaim.
    const [oi] = await db.select({ t: sql<Date | null>`min(${volumeCommitIntents.createdAt})` }).from(volumeCommitIntents)
      .where(and(eq(volumeCommitIntents.orgId, org), eq(volumeCommitIntents.state, 'active')));
    const oldestIntentMs = oi?.t ? new Date(oi.t).getTime() : null;

    // 3. List the org's objects.
    const listed: Listed[] = [];
    const sizes = new Map<string, number>();
    for (const kind of ['blocks', 'maps', 'idx'] as const) {
      for await (const o of listObjects(s3, `${orgPrefix(s3.cfg, org)}${kind}/`)) {
        const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
        listed.push({ key: o.key, sha, kind, size: o.size, mtimeMs: o.mtimeMs });
        sizes.set(sha, o.size);
      }
    }
    res.listed = listed.length;

    // 4. Quarantine the candidates.
    const justQuarantined = new Set<string>();
    const candidates = sweepCandidates(listed, live, now, { trashMs, oldestIntentMs });
    if (!opts.dryRun) {
      // Each candidate is copied, re-read and deleted on its own, so they go
      // in parallel; the claim-on-dedup check is per object either way.
      await eachLimit(candidates, GC_PARALLEL, async (c) => {
        const tk = trashKey(s3.cfg, org, c.kind, c.sha);
        await copyObject(s3, c.key, tk);
        const st = await statObject(s3, c.key);
        if (st && st.mtimeMs !== c.mtimeMs) {
          // Claimed by a deduping writer since it was listed: withdraw the copy.
          await deleteObject(s3, tk);
          res.skippedRelive++;
          return;
        }
        if (st) await deleteObject(s3, c.key);
        justQuarantined.add(tk);
        res.quarantined++;
      });
      // 5. Empty the trash of what has sat there a full window, and put back
      //    anything that became live again (trashAction).
      //    A page of the listing at a time, GC_PARALLEL objects at once: one
      //    at a time, a large trash took hours from a CP far from its bucket.
      for (const kind of ['blocks', 'maps', 'idx'] as const) {
        const handle = async (o: ListedObject) => {
          const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
          // What this pass moved to the trash sits there a full window
          // whatever the clocks say: judged by its copy's mtime against
          // `now`, a CP clock ahead of the store's (or a pass run at another
          // clock) would delete it in the same pass that quarantined it.
          const act = justQuarantined.has(o.key) && !live.has(sha) ? 'keep' : trashAction({ sha, mtimeMs: o.mtimeMs }, live, now, trashMs);
          if (act === 'keep') return;
          if (act === 'restore') {
            const orig = objKey(s3.cfg, org, kind, sha);
            if (!(await statObject(s3, orig))) await copyObject(s3, o.key, orig);
            await deleteObject(s3, o.key);
            res.trashRestored++;
            return;
          }
          await deleteObject(s3, o.key);
          res.trashDeleted++;
        };
        let page: ListedObject[] = [];
        for await (const o of listObjects(s3, `${orgPrefix(s3.cfg, org)}trash/${kind}/`)) {
          page.push(o);
          if (page.length >= 1000) { await eachLimit(page, GC_PARALLEL, handle); page = []; }
        }
        await eachLimit(page, GC_PARALLEL, handle);
      }
      // 7. Billed bytes, for live volumes only.
      const bill = attributeUniqueBytes(vols.filter((v) => !v.deletedAt).map((v) => ({ id: v.id, shas: perVolume.get(v.id)! })), sizes);
      for (const [id, bytes] of bill) {
        await db.update(volumes).set({ uniqueBytes: bytes }).where(and(eq(volumes.id, id), sql`${volumes.uniqueBytes} IS DISTINCT FROM ${bytes}`));
      }
    }
    res.ran = true;
    return res;
  } catch (e: any) {
    return { ...res, reason: `aborted, nothing deleted in this pass: ${e?.message ?? e}` };
  }
}

/** The daily sweep over every org with v1 volumes, under one lease. Records its run in region_state. */
export async function runBlockSweep(opts: { dryRun?: boolean } = {}): Promise<OrgSweepResult[]> {
  const holder = `vol-sweep-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!opts.dryRun && !(await leaseRequest(holder).catch(() => false))) return [];
  const out: OrgSweepResult[] = [];
  const startedAt = Date.now();
  let complete = false;
  try {
    if (!opts.dryRun) await markLoop(SWEEP_STATE, { lastRunAt: startedAt });
    const orgs = await db.selectDistinct({ org: volumes.orgId }).from(volumes).where(eq(volumes.driver, 'vold'));
    complete = true;
    for (const { org } of orgs) {
      if (!opts.dryRun && !(await leaseRequest(holder).catch(() => false))) { complete = false; break; }
      const r = await sweepOrg(org, opts);
      if (r.reason) {
        // An abort reclaims nothing and bills nothing for that org, and it
        // repeats every day until someone looks: page, do not just log.
        console.error(`[vol-gc] ALERT sweep ${org}: ${r.reason}`);
        if (r.reason.startsWith('aborted')) captureMessage('volume block sweep aborted', 'error', { alertKey: 'vol_sweep_aborted', org, reason: r.reason });
      }
      out.push(r);
    }
  } finally {
    if (!opts.dryRun) {
      if (complete) {
        const aborted = out.filter((r) => r.reason?.startsWith('aborted')).map((r) => r.org);
        await markLoop(SWEEP_STATE, { lastRunAt: startedAt, lastSuccessAt: Date.now(), orgs: out.length, abortedOrgs: aborted.slice(0, 50), abortedCount: aborted.length })
          .catch((e) => console.warn(`[vol-gc] sweep state: ${e?.message ?? e}`));
      }
      await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
    }
  }
  return out;
}

// ── loop state (region_state) ─────────────────────────────────────────────
// When each loop last ran and last finished, in the database: a boot-relative
// timer re-armed by every deploy and blue-green swap never reached its first
// daily tick, so unique_bytes (the bill) stayed 0 and nothing was reclaimed.

export const SWEEP_STATE = 'vol.gc.block_sweep';
export const RETENTION_STATE = 'vol.gc.retention';
export type LoopState = { lastRunAt?: number; lastSuccessAt?: number; abortedCount?: number; abortedOrgs?: string[]; orgs?: number };

export async function readLoop(key: string): Promise<LoopState> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, key)).limit(1);
  return (row?.value as LoopState) ?? {};
}

async function markLoop(key: string, patch: LoopState): Promise<void> {
  const value = { ...(await readLoop(key)), ...patch };
  await db.insert(regionState).values({ key, value, updatedBy: hostname() })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostname(), updatedAt: new Date() } });
}

/**
 * Is a periodic pass due? When the last success is a full interval old, and
 * the last attempt (which may have crashed or lost its lease) is at least
 * `retryMs` old, so a pass that fails is retried, but not in a tight loop.
 */
export function loopDue(st: LoopState, now: number, intervalMs: number, retryMs: number): boolean {
  if (st.lastSuccessAt !== undefined && now - st.lastSuccessAt < intervalMs) return false;
  return st.lastRunAt === undefined || now - st.lastRunAt >= retryMs;
}

// ── reapers (every minute) ────────────────────────────────────────────────

export async function runReapers(): Promise<void> {
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e: any) { console.warn(`[vol] reaper ${name}: ${e?.message ?? e}`); }
  };
  await step('intents', () => db.update(volumeCommitIntents).set({ state: 'expired', finishedAt: new Date() })
    .where(and(eq(volumeCommitIntents.state, 'active'), lt(volumeCommitIntents.leaseExpiresAt, new Date()))));
  // An intent on a deleted volume can never commit; a host still retrying
  // would otherwise renew it forever, and the sweep keeps every object
  // newer than the org's oldest active intent.
  await step('intents-of-deleted-volumes', () => db.execute(sql`
    UPDATE volume_commit_intents i SET state = 'expired', finished_at = now()
      FROM volumes v WHERE v.id = i.volume_id AND i.state = 'active' AND v.deleted_at IS NOT NULL`));
  await step('temp-volumes', reapTemporaryVolumes);
  await step('lost-hosts', async () => {
    const lost = await db.execute(sql`
      SELECT DISTINCT m.host_id FROM volume_mounts m JOIN hosts h ON h.id = m.host_id
       WHERE m.unmounted_at IS NULL AND h.state = 'lost'
         AND m.state IN ('pending','mounted','pulling','unmounting','parked')
    `) as any[];
    for (const r of lost) await markHostMountsLost(r.host_id);
  });
  await step('deleted-sandboxes', async () => {
    // A sandbox deleted without a host completion (reconciler, tombstone) never
    // told its mounts. Unflushed ones stay: the host is still draining them.
    await db.execute(sql`
      UPDATE volume_mounts m SET state = 'unmounted', unmounted_at = now(), updated_at = now()
        FROM sandboxes s
       WHERE s.id = m.sandbox_id AND s.deleted_at IS NOT NULL AND s.deleted_at < now() - interval '10 minutes'
         AND m.unmounted_at IS NULL AND m.state <> 'unflushed'
    `);
  });
  await step('merge-fifo', reapMergeJobs);
  await step('commit-json', () => flushPendingCommitJson());
  await step('fast-ack-lost-rows', reapLostPendingBlocks);
  await step('empty-images', bootstrapEmptyImages);
}

async function reapTemporaryVolumes(): Promise<void> {
  const ttl = cfgNumber(K.VOL_TEMP_TTL_S) || 600;
  const stale = await db.select({ id: volumes.id }).from(volumes).where(and(
    eq(volumes.driver, 'vold'), eq(volumes.temporary, true), isNull(volumes.deletedAt),
    sql`COALESCE(${volumes.tempHeartbeatAt}, ${volumes.createdAt}) < now() - make_interval(secs => ${ttl})`,
    sql`NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumes.id} AND m.unmounted_at IS NULL
          AND m.state IN (${sql.join([...LIVE_MOUNT_STATES, 'parked'].map((s) => sql`${s}`), sql`, `)}))`,
  )).limit(500);
  if (!stale.length) return;
  const now = new Date();
  // DESTROY(volume-temp-reap)
  await db.update(volumes).set({ deletedAt: now, state: 'deleted', updatedAt: now })
    .where(and(inArray(volumes.id, stale.map((s) => s.id)), isNull(volumes.deletedAt)));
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
       AND c.op IN ('volume.gateway.merge', 'volume.gateway.subimage', 'volume.gateway.mkempty', 'volume.flush_l2')
       AND c.status IN ('pending', 'in_progress')
       AND c.created_at < now() - interval '30 seconds'
       AND (h.state = 'lost' OR h.vol_v < 1 OR h.last_heartbeat IS NULL OR h.last_heartbeat < now() - interval '60 seconds')
    RETURNING c.id, c.op, c.payload->>'volumeId' AS volume_id
  `) as Array<{ id: string; op: string; volume_id: string | null }>;
  for (const c of dead) {
    console.warn(`[vol] ${c.op} ${c.id} was on a dead gateway host; failed and requeued`);
    if (c.op === 'volume.gateway.merge') await onMergeCommandFailed(c.id, 'gateway host lost before the merge finished');
    // A flush_l2 needs nothing: the fast-ack reconciler sends another.
    else if (c.op !== 'volume.flush_l2' && c.volume_id) notifyVol(subimageKey(c.volume_id));
  }
}

/** Running jobs whose command already ended without a hand-off, and FIFOs with nothing in flight. */
async function reapMergeJobs(): Promise<void> {
  await reapDeadGatewayCommands();
  const orphaned = await db.selectDistinct({ commandId: volumeMergeJobs.commandId, status: hostCommands.status, err: hostCommands.errorMessage, result: hostCommands.result })
    .from(volumeMergeJobs).innerJoin(hostCommands, eq(hostCommands.id, volumeMergeJobs.commandId))
    .where(and(eq(volumeMergeJobs.state, 'running'), inArray(hostCommands.status, ['done', 'failed']),
      sql`${hostCommands.finishedAt} < now() - interval '30 seconds'`));
  for (const o of orphaned) {
    // The result carries the gateway's own verdict (failedJobId, retryable),
    // which outranks anything the error text seems to say.
    await onMergeCommandFailed(o.commandId!, o.status === 'done' ? 'merge finished without a hand-off' : o.err, o.status === 'done' ? undefined : o.result);
  }
  const idle = await db.execute(sql`
    SELECT DISTINCT j.volume_id FROM volume_merge_jobs j
     WHERE j.state = 'pending' AND (j.not_before IS NULL OR j.not_before <= now())
       AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs r WHERE r.volume_id = j.volume_id AND r.state = 'running')
     LIMIT 200
  `) as any[];
  for (const r of idle) await dispatchMerge(r.volume_id);
}

/** Every object store with a vol-capable host gets its empty images, so the first create does not 503. */
async function bootstrapEmptyImages(): Promise<void> {
  const fps = await db.execute(sql`
    SELECT DISTINCT ON (vol_config_fingerprint) vol_config_fingerprint AS fp, id FROM hosts
     WHERE state = 'ready' AND vol_v >= 1 AND vol_config_fingerprint IS NOT NULL AND last_heartbeat > now() - interval '60 seconds'
     ORDER BY vol_config_fingerprint, random()
  `) as any[];
  for (const r of fps) {
    for (const size of VOL_SIZE_CLASSES_GIB) {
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
  // Inline metadata the host has not reported flushed 30 s after its commit,
  // and fast-acked blocks whose writer went silent. A short tick: each is
  // data held in only one or two places until it runs.
  every(10_000, 'fast-commit', async () => {
    await flushPendingMeta().catch((e) => console.warn(`[vol] metadata flush: ${e?.message ?? e}`));
    await reconcileFastAck().catch((e) => console.warn(`[vol] fast-ack reconcile: ${e?.message ?? e}`));
    await healStalePending().catch((e) => console.warn(`[vol] fast-ack heal: ${e?.message ?? e}`));
  });
  every(5 * 60_000, 'retention', async () => {
    if (!loopDue(await readLoop(RETENTION_STATE), Date.now(), HOUR, 15 * 60_000)) return;
    const startedAt = Date.now();
    await markLoop(RETENTION_STATE, { lastRunAt: startedAt });
    await runRetention();
    await markLoop(RETENTION_STATE, { lastRunAt: startedAt, lastSuccessAt: Date.now() });
  });
  every(10 * 60_000, 'block-sweep', async () => {
    if (!loopDue(await readLoop(SWEEP_STATE), Date.now(), DAY, HOUR)) return;
    await runBlockSweep();
  });
}

// ── claiming an expired commit (restore, fork, tag) ───────────────────────

const CLAIM_REFRESH_MS = 24 * HOUR;

/**
 * Make every object an expired (not yet purged) commit reaches safe to build
 * a new head on. Such a commit left the live set, so the sweep may already
 * have quarantined its blocks, or be about to. For each object: in the org
 * namespace and fresh, nothing to do; older than a day, refresh it
 * (self-copy), which an in-flight sweep's re-stat sees as a claim; only in
 * trash/, copy it back. Missing everywhere: the commit cannot be restored.
 * A retained commit is in every sweep's live set and needs none of this.
 */
export async function claimCommitObjects(vol: { id: string; orgId: string }, commit: Pick<CommitRecord, 'id' | 'expiredAt' | 'purgedAt'>): Promise<{ checked: number; refreshed: number; resurrected: number }> {
  const out = { checked: 0, refreshed: 0, resurrected: 0 };
  if (!commit.expiredAt) return out;
  if (commit.purgedAt) throw new VolConflict(404, 'not_found', `commit ${commit.id} was purged`);
  const s3 = volS3();
  if (!s3) throw new VolConflict(503, 'unavailable', 'object storage is not configured on this control plane');
  const dir = commitDir(s3.cfg, vol.orgId, vol.id, commit.id);
  const now = Date.now();
  const claim = async (kind: ObjKind, sha: string): Promise<void> => {
    out.checked++;
    const key = objKey(s3.cfg, vol.orgId, kind, sha);
    const st = await statObject(s3, key);
    if (st) {
      if (!Number.isFinite(st.mtimeMs) || st.mtimeMs < now - CLAIM_REFRESH_MS) { await copyObject(s3, key, key, { refresh: true }); out.refreshed++; }
      return;
    }
    const tk = trashKey(s3.cfg, vol.orgId, kind, sha);
    if (await statObject(s3, tk)) { await copyObject(s3, tk, key); out.resurrected++; return; }
    if (await statObject(s3, platformObjKey(s3.cfg, kind, sha))) return;
    throw new VolConflict(404, 'not_found', `commit ${commit.id} can no longer be restored: its data was reclaimed`);
  };
  try {
    const c = commit as Partial<CommitRecord>;
    const [img, idx] = await Promise.all([
      c.imageSha ? readWithMetaFallback(s3, `${dir}image.json`, vol.orgId, 'image', c.imageSha, commit.id) : getObject(s3, `${dir}image.json`),
      c.indexSha ? readWithMetaFallback(s3, `${dir}index.bin`, vol.orgId, 'index', c.indexSha, commit.id) : getObject(s3, `${dir}index.bin`),
    ]);
    if (!img || !idx) throw new VolConflict(404, 'not_found', `commit ${commit.id} was purged`);
    const root = parseIndexRoot(idx);
    const segs = parseImageJson(img).segments.filter((x): x is string => !!x);
    await eachLimit([...new Set([...root.pages, ...root.inoPages])], GC_PARALLEL, (p) => claim('idx', p));
    await eachLimit([...new Set(segs)], GC_PARALLEL, (seg) => claim('maps', seg));
    const blocks = new Set<string>();
    for (const seg of new Set(segs)) {
      const body = await getObject(s3, objKey(s3.cfg, vol.orgId, 'maps', seg)) ?? await getObject(s3, platformObjKey(s3.cfg, 'maps', seg));
      if (!body) throw new VolConflict(404, 'not_found', `commit ${commit.id} can no longer be restored: a map segment is missing`);
      for (const b of parseMapSegment(body)) blocks.add(b);
    }
    await eachLimit([...blocks], GC_PARALLEL, (b) => claim('blocks', b));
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
      (SELECT count(*)::int FROM volume_merge_jobs WHERE state IN ('pending','running')) AS merge_backlog,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at))::int, 0) FROM volume_merge_jobs
        WHERE state IN ('pending','running')) AS merge_oldest_s,
      (SELECT count(*)::int FROM volume_merge_jobs j WHERE j.state = 'failed' AND j.superseded_at IS NULL
        AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)) AS merge_failed,
      (SELECT count(*)::int FROM volume_commits WHERE s3_written = false AND created_at < now() - interval '10 minutes') AS json_lag,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(COALESCE(last_commit_at, created_at)))::int, 0) FROM volume_mounts
        WHERE state = 'mounted' AND unmounted_at IS NULL AND read_only = false AND dirty_bytes > 0) AS dirty_commit_age_s,
      (SELECT count(*)::int FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL) AS volumes,
      (SELECT COALESCE(sum(jsonb_array_length(metadata->'volUnflushed')), 0)::int FROM hosts
        WHERE state <> 'gone' AND jsonb_typeof(metadata->'volUnflushed') = 'array') AS host_unflushed,
      (SELECT COALESCE(sum(vol_overlay_bytes), 0)::bigint FROM hosts WHERE state <> 'gone') AS overlay_bytes,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at))::int, 0) FROM volume_commits WHERE meta_flushed = false) AS meta_oldest_s,
      (SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at))::int, 0) FROM volume_pending_blocks WHERE lost_at IS NULL) AS pending_oldest_s
  `) as any[];
  const [sweep, retention] = await Promise.all([readLoop(SWEEP_STATE), readLoop(RETENTION_STATE)]);
  const age = (t?: number) => (t === undefined ? -1 : Math.max(0, Math.round((Date.now() - t) / 1000)));
  const g = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${v}`];
  return [
    ...g('aec_vol_volumes', 'Live v1 volumes', Number(r?.volumes ?? 0)),
    ...g('aec_vol_mounts_unflushed', 'Mounts whose final commit has not landed (the host keeps the overlay and retries)', Number(r?.unflushed ?? 0)),
    ...g('aec_vol_mounts_unflushed_oldest_age_s', 'Age of the oldest unflushed mount; its data is lost if that host dies', Number(r?.unflushed_oldest_s ?? 0)),
    ...g('aec_vol_mounts_dirty_commit_age_s', 'Oldest time since the last commit of a dirty read/write mount (commit lag)', Number(r?.dirty_commit_age_s ?? 0)),
    ...g('aec_vol_host_unflushed_generations', 'Mount generations the hosts themselves report as holding data not yet on their volume', Number(r?.host_unflushed ?? 0)),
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
  ];
}
