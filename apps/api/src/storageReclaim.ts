// STORAGE RECLAIM — the redundant copies an archived sandbox leaves in S3, and
// the loop that deletes them. The tarball reaper itself lives in
// archiveTarballReap.ts; this module adds the backup reaper, the caller both
// reapers were missing, and the cleanup of a tarball a skipped archive supersedes.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { s3Cfg, makeClient } from './s3';
import { hasCompleteImmutableResumeRefs, snapRefsFreshForCurrentStop } from './migration';
import { cfgBool, K } from './config';
import { regionScope } from './regionSql';
import {
  fleetCanReapArchives, reapArchiveTarballs, refsResolve,
  type ReapCandidate, type ReapGate,
} from './archiveTarballReap';
import { anyLeakReaperOn, storageLeakReapPass } from './storageLeakReap';

// ── BACKUPS OF ARCHIVED SANDBOXES: THE THIRD COPY ────────────────────────────
//
// sandbox.backup writes <prefix>/backups/<id>.tar.zst for every RUNNING
// sandbox, hourly, and nothing removes it when the sandbox is archived. So an
// archived sandbox holds three copies of one filesystem: the backup (rootfs
// only, up to an hour older than the stop), the archive tarball (rootfs + guest
// RAM), and the stop-snapshot in the CAS (rootfs + guest RAM, deduplicated).
//
// MEASURED, prod bucket 2026-09-29, every object joined to its row:
//
//   prod/backups/   61.79 TiB  29,608 objects
//     of an ARCHIVED box with complete refs   52.2 TiB  ~25,500
//     of an archived box without refs          2.4 TiB   ~1,250   (kept)
//     of a soft-deleted row                    6.3 TiB   (hard purge, 30 d)
//
// No automatic path reads the backup of an archived sandbox. The reconciler's
// backup recoveries select state 'failed-start' and 'running'/'starting'/
// 'resuming' on a dead host (reconciler.ts); an archived sandbox comes back
// through sandbox.unarchive, which reads the refs. The one remaining reader is
// a tenant's explicit POST /:id/restore-from-backup, which boots the box COLD
// from an older rootfs and drops its RAM, strictly worse than the unarchive
// the same row already gets. When the box is unarchived and runs again, the
// hourly backup writes a fresh one.
//
// SAME PROOF AS THE TARBALL REAPER, deliberately. A backup is deleted only when
// the row carries complete, current refs that resolve in S3, so RESTORABLE
// (destruction.ts) stays true through the refs arm and no other sweep ever
// sees the row as destroyable. A row without refs keeps its backup.
export type BackupReapCandidate = {
  id: string; backupS3Key: string; backupBucket: string | null; sizeBytes: number;
  refs: ReapCandidate['refs'];
};

export async function listArchivedBackupReapCandidates(opts: { limit?: number } = {}): Promise<BackupReapCandidate[]> {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 100));
  const rows = await db.execute(sql`
    SELECT id, backup_s3_key, backup_s3_bucket, backup_size_bytes,
           snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
           snap_refs_sidecar_key, snap_refs_sidecar_size, snap_refs_bucket,
           snap_refs_descriptor_key, snap_refs_descriptor_etag, snap_refs_generation,
           snap_refs_uploaded_at, stopped_at, snap_refs_capture_token, snap_capture_token
      FROM sandboxes
     WHERE state = 'archived'
       AND deleted_at IS NULL
       AND backup_s3_key IS NOT NULL
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM hosts rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
       -- The same cheap necessary conditions listArchiveReapCandidates pushes
       -- into SQL; the exact predicates run below and are the only thing trusted.
       AND snap_refs_descriptor_key IS NOT NULL
       AND snap_refs_descriptor_etag IS NOT NULL
       AND snap_refs_generation IS NOT NULL
       AND snap_refs_bucket IS NOT NULL
       AND snap_refs_rootfs_key IS NOT NULL
       AND snap_refs_mem_key IS NOT NULL
       AND snap_refs_sidecar_key IS NOT NULL
       AND snap_refs_sidecar_size > 0
     ORDER BY created_at ASC
     LIMIT ${limit}`) as any[];

  const out: BackupReapCandidate[] = [];
  for (const r of rows) {
    const refs = {
      snapRefsRootfsKey: r.snap_refs_rootfs_key, snapRefsRootfsSize: Number(r.snap_refs_rootfs_size),
      snapRefsMemKey: r.snap_refs_mem_key, snapRefsMemSize: Number(r.snap_refs_mem_size),
      snapRefsSidecarKey: r.snap_refs_sidecar_key, snapRefsSidecarSize: Number(r.snap_refs_sidecar_size),
      snapRefsBucket: r.snap_refs_bucket, snapRefsDescriptorKey: r.snap_refs_descriptor_key,
      snapRefsDescriptorEtag: r.snap_refs_descriptor_etag, snapRefsGeneration: r.snap_refs_generation,
    };
    if (!hasCompleteImmutableResumeRefs(refs)) continue;
    if (!snapRefsFreshForCurrentStop({
      snapRefsUploadedAt: r.snap_refs_uploaded_at, stoppedAt: r.stopped_at,
      snapRefsCaptureToken: r.snap_refs_capture_token, snapCaptureToken: r.snap_capture_token,
    })) continue;
    out.push({
      id: r.id, backupS3Key: r.backup_s3_key, backupBucket: r.backup_s3_bucket,
      sizeBytes: Number(r.backup_size_bytes ?? 0),
      refs: {
        descriptorKey: refs.snapRefsDescriptorKey!, rootfsKey: refs.snapRefsRootfsKey!,
        memKey: refs.snapRefsMemKey!, sidecarKey: refs.snapRefsSidecarKey!,
        bucket: refs.snapRefsBucket!,
      },
    });
  }
  return out;
}

/**
 * Delete the backup of an archived sandbox whose refs restore. dryRun defaults
 * TRUE at every caller. Gates, in order, all fail-closed: its own flag, the
 * fleet can unarchive from refs, the row still qualifies (re-read and pinned to
 * the same backup key and descriptor key, nothing in flight), the buckets match
 * this deployment, and the four refs objects HEAD non-empty.
 */
export async function reapArchivedBackups(opts: { dryRun: boolean; limit?: number }): Promise<{
  gate: ReapGate; candidates: number; deleted: number; bytes: number; skipped: number; unresolved: number; failed: number;
}> {
  const empty = { candidates: 0, deleted: 0, bytes: 0, skipped: 0, unresolved: 0, failed: 0 };
  if (!cfgBool(K.ARCHIVED_BACKUP_REAP)) {
    return { gate: { ok: false, reason: `${K.ARCHIVED_BACKUP_REAP} is off` }, ...empty };
  }
  const gate = await fleetCanReapArchives();
  if (!gate.ok) {
    console.warn(`[backup-reap] refusing: ${gate.reason}`);
    return { gate, ...empty };
  }
  const cfg = s3Cfg();
  if (!cfg) throw new Error('S3 is not configured (PT_S3_BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY)');
  const client = makeClient(cfg);
  const candidates = await listArchivedBackupReapCandidates({ limit: opts.limit });

  let deleted = 0, bytes = 0, skipped = 0, unresolved = 0, failed = 0;
  for (const c of candidates) {
    const [live] = await db.execute(sql`
      SELECT 1 FROM sandboxes
       WHERE id = ${c.id} AND state = 'archived' AND deleted_at IS NULL
         AND backup_s3_key = ${c.backupS3Key}
         AND snap_refs_descriptor_key = ${c.refs.descriptorKey}
         AND NOT EXISTS (
               SELECT 1 FROM host_commands hc
                WHERE hc.sandbox_id = ${c.id}
                  AND hc.status IN ('pending', 'in_progress'))
       LIMIT 1`) as any[];
    if (!live) { skipped++; continue; }
    if ((c.backupBucket && c.backupBucket !== cfg.bucket) || c.refs.bucket !== cfg.bucket) {
      console.warn(`[backup-reap] ${c.id}: bucket mismatch `
        + `(backup=${c.backupBucket ?? '-'}, refs=${c.refs.bucket}, configured=${cfg.bucket}) — skipping`);
      skipped++;
      continue;
    }
    const res = await refsResolve(client, c);
    if (!res.ok) {
      console.warn(`[backup-reap] ${c.id}: refs do not resolve (${res.missing}) — keeping the backup`);
      unresolved++;
      continue;
    }
    if (opts.dryRun) { deleted++; bytes += c.sizeBytes; continue; }
    try {
      await client.delete(c.backupS3Key);
      // Pointer cleared only after the object is gone, and only while it still
      // names the object we deleted: a backup written since would have a new
      // etag under the same key, and the row must keep describing it.
      await db.execute(sql`
        UPDATE sandboxes SET backup_s3_key = NULL, backup_s3_etag = NULL, backup_size_bytes = 0,
               backup_state = 'none'
         WHERE id = ${c.id} AND backup_s3_key = ${c.backupS3Key} AND state = 'archived'`);
      deleted++; bytes += c.sizeBytes;
    } catch (e: any) {
      failed++;
      console.warn(`[backup-reap] ${c.id}: delete ${c.backupS3Key} failed: ${e?.message ?? e}`);
    }
  }
  console.log(`[backup-reap]${opts.dryRun ? ' DRY-RUN' : ''}: ${candidates.length} candidate(s), `
    + `${deleted} reaped (${(bytes / 1024 ** 4).toFixed(2)} TiB), ${skipped} skipped, `
    + `${unresolved} unresolved, ${failed} failed`);
  return { gate, candidates: candidates.length, deleted, bytes, skipped, unresolved, failed };
}

// ── THE LOOP THAT CALLS THEM ─────────────────────────────────────────────────
//
// #1286 shipped reapArchiveTarballs with no caller: no route, no schedule, no
// script. With its flag on it still deleted nothing, and prod/archives grew
// from 71.7 TiB (2026-09-25) to 92.5 TiB (2026-09-29) behind it. A reaper that
// nothing runs is a comment. This is the caller, and the guard test in
// storageReclaim.test.ts fails if either reaper loses it.
//
// Hourly, leader-only, NOT awaited by the reconciler cycle: a batch is a HEAD
// per ref object and a DELETE per row, minutes of I/O the reconciler must not
// wait behind. Each pass drains up to RECLAIM_PASS_BUDGET_MS in batches of
// RECLAIM_BATCH, so steady-state intake (~5k archives/day at the September
// peak) is cleared every hour and a backlog is worked down without one pass
// holding S3 for hours. Each reaper's own flag still gates it; OFF costs one
// config read an hour.
export const RECLAIM_INTERVAL_MS = 60 * 60 * 1000;
export const RECLAIM_BATCH = 500;
export const RECLAIM_PASS_BUDGET_MS = 20 * 60 * 1000;

let reclaimStarted = false;
let reclaimRunning = false;

type ReclaimReaper = (o: { dryRun: boolean; limit: number }) => Promise<{
  gate: ReapGate; candidates: number; deleted: number; bytes: number;
}>;

/**
 * One pass: drain the tarball reaper, then the backup reaper, in batches, inside
 * one time budget. Injectable so the stopping rules are tested without S3.
 */
export async function storageReclaimPass(
  reapers: { tarballs: ReclaimReaper; backups: ReclaimReaper } = { tarballs: reapArchiveTarballs, backups: reapArchivedBackups },
  budgetMs: number = RECLAIM_PASS_BUDGET_MS,
  now: () => number = Date.now,
): Promise<{ tarballs: number; backups: number; bytes: number }> {
  const t0 = now();
  const done = { tarballs: 0, backups: 0, bytes: 0 };
  for (const which of ['tarballs', 'backups'] as const) {
    while (now() - t0 < budgetMs) {
      const r = await reapers[which]({ dryRun: false, limit: RECLAIM_BATCH });
      if (!r.gate.ok || r.deleted === 0) break;
      done[which] += r.deleted;
      done.bytes += r.bytes;
      // A batch that reaped less than it listed hit refusals (unresolved refs,
      // a row that moved, a bucket mismatch). Those rows sort first again, so
      // the next page would be the same refusals: stop until the next pass.
      if (r.deleted < r.candidates) break;
    }
  }
  return done;
}

export function startStorageReclaimLoop(isLeader: () => boolean): void {
  if (reclaimStarted) return;
  reclaimStarted = true;
  const tick = async () => {
    if (reclaimRunning || !isLeader()) return;
    const redundant = cfgBool(K.ARCHIVE_REAP) || cfgBool(K.ARCHIVED_BACKUP_REAP);
    const leaks = anyLeakReaperOn();
    if (!redundant && !leaks) return;
    reclaimRunning = true;
    try {
      if (redundant) {
        try {
          const r = await storageReclaimPass();
          if (r.tarballs || r.backups) {
            console.log(`[storage-reclaim] pass: ${r.tarballs} tarball(s), ${r.backups} backup(s), `
              + `${(r.bytes / 1024 ** 4).toFixed(2)} TiB`);
          }
        } catch (e: any) {
          console.warn(`[storage-reclaim] pass failed: ${e?.message ?? e}`);
        }
      }
      // The storage-leak reapers (storageLeakReap.ts): each one's own mode
      // knob gates it, all OFF as shipped. Its own budget, after the above.
      if (leaks) {
        try { await storageLeakReapPass(); }
        catch (e: any) { console.warn(`[storage-reclaim] leak pass failed: ${e?.message ?? e}`); }
      }
    } finally {
      reclaimRunning = false;
    }
  };
  // First pass a few minutes after election, not on boot: a blue/green swap
  // should not start deleting before the new colour has settled.
  setTimeout(() => { void tick(); setInterval(() => { void tick(); }, RECLAIM_INTERVAL_MS); }, 5 * 60 * 1000);
}

// ── THE TARBALL A SKIPPED ARCHIVE LEAVES BEHIND ──────────────────────────────
//
// A sandbox archived WITH a tarball, unarchived, then archived again WITHOUT
// one: the completion clears archive_s3_key (so unarchive cannot fall back to
// the older generation), and until this existed nothing deleted the object the
// key used to name. No reaper lists archives/, so every such tarball would be
// paid for until the bucket is inventoried by hand.
//
// Deleted only while it is provably the object the row pointed at: the row must
// still have no tarball (a later archive writes the SAME key,
// <prefix>/archives/<id>.tar.zst, and that one is live), and the object's ETag
// must match the one recorded before the skip. Without a recorded ETag there is
// nothing to prove, so the object is left for an inventory to judge.
// Best-effort and never thrown: this runs after the commit, off the response.
export async function deleteSupersededTarball(t: { sandboxId: string; key: string; bucket: string | null; etag: string | null }): Promise<void> {
  try {
    const cfg = s3Cfg();
    if (!cfg) return;
    if (t.bucket && t.bucket !== cfg.bucket) {
      console.warn(`[archive-skip] ${t.sandboxId}: superseded tarball ${t.key} is in ${t.bucket}, not ${cfg.bucket} — left in place`);
      return;
    }
    if (!t.etag) {
      console.warn(`[archive-skip] ${t.sandboxId}: superseded tarball ${t.key} has no recorded etag — left in place`);
      return;
    }
    const [row] = await db.execute(sql`
      SELECT 1 FROM sandboxes WHERE id = ${t.sandboxId} AND archive_s3_key IS NULL LIMIT 1`) as any[];
    if (!row) return;
    const client = makeClient(cfg);
    const st: any = await client.file(t.key).stat().catch(() => null);
    if (!st) return; // already gone
    const norm = (e: unknown) => String(e ?? '').replace(/"/g, '');
    if (norm(st.etag) !== norm(t.etag)) {
      console.warn(`[archive-skip] ${t.sandboxId}: ${t.key} etag changed since the skip — left in place`);
      return;
    }
    await client.delete(t.key);
    console.log(`[archive-skip] ${t.sandboxId}: deleted superseded tarball ${t.key} (${st.size ?? '?'} bytes)`);
  } catch (e: any) {
    console.warn(`[archive-skip] ${t.sandboxId}: deleting superseded tarball ${t.key} failed: ${e?.message ?? e}`);
  }
}
