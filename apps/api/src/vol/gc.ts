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
import { volumes, volumeCommits, volumeCommitIntents, volumeMergeJobs, volumeMounts, volumeSubimages, volumeTags, hostCommands } from '../db/schema';
import { cfgNumber, K, VOL_SIZE_CLASSES_GIB } from '../config';
import { volS3, commitDir, objKey, platformObjKey, trashKey, orgPrefix, getObject, listObjects, statObject, copyObject, deleteObject, type ObjKind, type VolS3 } from './s3';
import { parseImageJson, parseIndexRoot, parseMapSegment } from './format';
import { dispatchMerge, flushPendingCommitJson, onMergeCommandFailed } from './commits';
import { markHostMountsLost } from './mounts';
import { emptyImage, ensureEmptyImage, LIVE_MOUNT_STATES } from './service';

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
    db.select({ c: volumeMergeJobs.sideCommitId }).from(volumeMergeJobs)
      .where(and(eq(volumeMergeJobs.volumeId, volumeId), inArray(volumeMergeJobs.state, ['pending', 'running']))),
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
export async function runRetention(now = Date.now()): Promise<{ volumes: number; expired: number; purged: number }> {
  const keepLast = cfgNumber(K.VOL_RETENTION_COMMITS) || 50;
  const days = cfgNumber(K.VOL_RETENTION_DAYS) || 7;
  const trashMs = Math.max(48, cfgNumber(K.VOL_GC_TRASH_HOURS) || 48) * HOUR;
  const vols = await db.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.driver, 'vold'), isNull(volumes.deletedAt)));
  let expired = 0;
  for (const v of vols) {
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
  }
  const purged = await purgeExpired(now - trashMs);
  await dropIdleSubimages(now - (days * DAY));
  return { volumes: vols.length, expired, purged };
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

/** Delete the commit dirs of commits expired before `before`, and of deleted volumes' commits, then mark them purged. */
async function purgeExpired(before: number): Promise<number> {
  const s3 = volS3();
  if (!s3) return 0;
  const rows = await db.select({ id: volumeCommits.id, volumeId: volumeCommits.volumeId, orgId: volumeCommits.orgId })
    .from(volumeCommits).innerJoin(volumes, eq(volumes.id, volumeCommits.volumeId))
    .where(and(isNull(volumeCommits.purgedAt), sql`(
      (${volumeCommits.expiredAt} IS NOT NULL AND ${volumeCommits.expiredAt} < ${new Date(before).toISOString()}::timestamptz)
      OR (${volumes.deletedAt} IS NOT NULL AND ${volumes.deletedAt} < ${new Date(before).toISOString()}::timestamptz))`)).limit(2000);
  let n = 0;
  for (const r of rows) {
    const dir = commitDir(s3.cfg, r.orgId, r.volumeId, r.id);
    try {
      for (const f of ['commit.json', 'index.bin', 'image.json']) await deleteObject(s3, `${dir}${f}`);
      await db.update(volumeCommits).set({ purgedAt: new Date(), expiredAt: sql`COALESCE(${volumeCommits.expiredAt}, now())` }).where(eq(volumeCommits.id, r.id));
      n++;
    } catch (e: any) {
      console.warn(`[vol-gc] purge ${r.id}: ${e?.message ?? e}`);
    }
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
async function reachable(s3: VolS3, org: string, roots: Array<{ imageKey: string; indexKey: string }>): Promise<Set<string>> {
  const live = new Set<string>();
  const seenMaps = new Set<string>();
  const readObj = async (kind: ObjKind, sha: string): Promise<Uint8Array> => {
    const body = await getObject(s3, objKey(s3.cfg, org, kind, sha))
      ?? await getObject(s3, platformObjKey(s3.cfg, kind, sha))
      ?? await getObject(s3, trashKey(s3.cfg, org, kind, sha));
    if (!body) throw new SweepAbort(`${kind}/${sha} is referenced but missing`);
    return body;
  };
  // Roots are read GC_PARALLEL at a time: a sweep walks every retained
  // commit, and one GET after another made it minutes long.
  await eachLimit(roots, GC_PARALLEL, async (r) => {
    const [img, idx] = await Promise.all([getObject(s3, r.imageKey), getObject(s3, r.indexKey)]);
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
    await Promise.all(segs.map(async (seg) => { for (const b of parseMapSegment(await readObj('maps', seg))) live.add(b); }));
  });
  return live;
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

export type OrgSweepResult = { org: string; ran: boolean; reason?: string; live: number; listed: number; quarantined: number; skippedRelive: number; trashDeleted: number };

/** One org's sweep. Fails closed: an abort deletes nothing and leaves unique_bytes untouched. */
export async function sweepOrg(org: string, opts: { dryRun?: boolean; now?: number } = {}): Promise<OrgSweepResult> {
  const now = opts.now ?? Date.now();
  const res: OrgSweepResult = { org, ran: false, live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0 };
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
    const commits = volIds.length ? await db.select({ id: volumeCommits.id, volumeId: volumeCommits.volumeId }).from(volumeCommits)
      .where(and(inArray(volumeCommits.volumeId, volIds), isNull(volumeCommits.expiredAt), isNull(volumeCommits.purgedAt))) : [];
    const subs = volIds.length ? await db.select().from(volumeSubimages).where(inArray(volumeSubimages.volumeId, volIds)) : [];
    const perVolume = new Map<string, Set<string>>(volIds.map((id) => [id, new Set<string>()]));
    const live = new Set<string>();
    await eachLimit(vols, 4, async (v) => {
      const roots = commits.filter((c) => c.volumeId === v.id).map((c) => {
        const dir = commitDir(s3.cfg, org, v.id, c.id);
        return { imageKey: `${dir}image.json`, indexKey: `${dir}index.bin` };
      });
      for (const sub of subs.filter((x) => x.volumeId === v.id)) {
        const dir = `${orgPrefix(s3.cfg, org)}${v.id}/sub/${sub.commitId}/${createHash('sha256').update(sub.subPath).digest('hex')}/`;
        roots.push({ imageKey: `${dir}image.json`, indexKey: `${dir}index.bin` });
      }
      const shas = await reachable(s3, org, roots);
      perVolume.set(v.id, shas);
      for (const s of shas) live.add(s);
    });
    res.live = live.size;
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
        res.quarantined++;
      });
      // 5. Empty the trash of what has sat there a full window.
      for (const kind of ['blocks', 'maps', 'idx'] as const) {
        for await (const o of listObjects(s3, `${orgPrefix(s3.cfg, org)}trash/${kind}/`)) {
          if (Number.isFinite(o.mtimeMs) && o.mtimeMs < now - trashMs) { await deleteObject(s3, o.key); res.trashDeleted++; }
        }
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

/** The daily sweep over every org with v1 volumes, under one lease. */
export async function runBlockSweep(opts: { dryRun?: boolean } = {}): Promise<OrgSweepResult[]> {
  const holder = `vol-sweep-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!opts.dryRun && !(await leaseRequest(holder).catch(() => false))) return [];
  const out: OrgSweepResult[] = [];
  try {
    const orgs = await db.selectDistinct({ org: volumes.orgId }).from(volumes).where(eq(volumes.driver, 'vold'));
    for (const { org } of orgs) {
      if (!opts.dryRun && !(await leaseRequest(holder).catch(() => false))) break;
      const r = await sweepOrg(org, opts);
      if (r.reason) console.warn(`[vol-gc] sweep ${org}: ${r.reason}`);
      out.push(r);
    }
  } finally {
    if (!opts.dryRun) await rawSql`DELETE FROM leader_lease WHERE scope = ${SWEEP_SCOPE} AND holder = ${holder}`.catch(() => {});
  }
  return out;
}

// ── reapers (every minute) ────────────────────────────────────────────────

export async function runReapers(): Promise<void> {
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e: any) { console.warn(`[vol] reaper ${name}: ${e?.message ?? e}`); }
  };
  await step('intents', () => db.update(volumeCommitIntents).set({ state: 'expired', finishedAt: new Date() })
    .where(and(eq(volumeCommitIntents.state, 'active'), lt(volumeCommitIntents.leaseExpiresAt, new Date()))));
  await step('temp-volumes', reapTemporaryVolumes);
  await step('lost-hosts', async () => {
    const lost = await db.execute(sql`
      SELECT DISTINCT m.host_id FROM volume_mounts m JOIN hosts h ON h.id = m.host_id
       WHERE m.unmounted_at IS NULL AND h.state = 'lost'
         AND m.state IN ('pending','mounted','pulling','unmounting','unflushed','parked')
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

/** Running jobs whose command already ended without a hand-off, and FIFOs with nothing in flight. */
async function reapMergeJobs(): Promise<void> {
  const orphaned = await db.selectDistinct({ commandId: volumeMergeJobs.commandId, status: hostCommands.status, err: hostCommands.errorMessage })
    .from(volumeMergeJobs).innerJoin(hostCommands, eq(hostCommands.id, volumeMergeJobs.commandId))
    .where(and(eq(volumeMergeJobs.state, 'running'), inArray(hostCommands.status, ['done', 'failed']),
      sql`${hostCommands.finishedAt} < now() - interval '30 seconds'`));
  for (const o of orphaned) {
    await onMergeCommandFailed(o.commandId!, o.status === 'done' ? 'merge finished without a hand-off' : o.err);
  }
  const idle = await db.execute(sql`
    SELECT DISTINCT j.volume_id FROM volume_merge_jobs j
     WHERE j.state = 'pending'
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
/** Start the volume loops. `isLeader` gates every tick, so only one CP per region runs them. */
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
  every(HOUR, 'retention', () => runRetention());
  every(DAY, 'block-sweep', () => runBlockSweep());
}
