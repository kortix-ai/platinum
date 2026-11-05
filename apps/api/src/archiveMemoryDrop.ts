// THE ARCHIVE MEMORY DROP — an old archive stops pinning its guest RAM in S3.
//
// WHAT IT RECLAIMS, measured on prod 2026-11-05:
//
//   66.4 k archived, non-deleted sandboxes (Kortix 51.9 k, Kortix Dev 14.5 k),
//   every one auto_delete_days = 0, so kept for ever. Each carries current refs:
//   a rootfs manifest, a memory manifest, a sidecar, an immutable descriptor.
//   The CAS live set (casGC.ts readLiveSet) lists BOTH manifests of every one,
//   and a stratified sample attributes ~35 TB of the 46 TB live chunk set to the
//   memory manifests of archived boxes (Kortix ~30 TB, Kortix Dev ~4 TB). Their
//   rootfs-exclusive bytes are ~0.1-0.2 GB a box: disks dedupe against templates.
//
//   And almost nobody comes back for the RAM: 4,913 sandbox.archive against 16
//   sandbox.unarchive in the 7 days to 2026-11-05, 7 of those 16 same-day
//   re-archives in Kortix Dev. A memory resume of an old session also revives
//   its old runtime with its stale state (kortix-bricked-session-runtime), so a
//   cold boot of an old archive is arguably the better restore anyway.
//
// WHAT IT DOES. Behind flags.archive_drop_memory (OFF), for an archived row
// older than storage.archive_drop_memory_after_days (7), the memory key and size
// move out of snap_refs_mem_key/_size into snap_refs_mem_dropped_*, with the
// generation they were dropped from. readLiveSet reads only snap_refs_mem_key,
// so the next full live-set read no longer lists that manifest and the chunk
// sweep reclaims every chunk nothing else references. The rootfs, the sidecar
// and the descriptor stay exactly as they are: they are what a cold boot reads.
//
// The row is then DISK-ONLY (migration.ts hasDiskOnlyImmutableResumeRefs): its
// unarchive carries refs marked diskOnly, the host materializes the rootfs and
// the stop metadata and writes a disk-only stop (host-agent
// unarchive_disk_only.go), and the start that follows cold-boots the disk. The
// box comes back with its files as of the stop; processes and RAM are gone.
//
// WHY IT IS MOSTLY REFUSALS. Every gate is fail-closed, in this order:
//
//   1. flags.archive_drop_memory     OFF returns before any query (the shipped state)
//   2. the FLEET restores disk-only  every ready/draining host at unarchiveRefsV >= 2
//   3. the ROW qualifies             archived, old enough, complete and CURRENT refs,
//                                    this region, this deployment's bucket
//   4. S3 backs it                   the descriptor GETs and names this row's rootfs and
//                                    sidecar; the rootfs manifest and the sidecar HEAD
//                                    non-empty — at that moment, per row
//   5. dry run                       storage.archive_drop_memory_dry_run (default true)
//                                    logs each row it would change and writes nothing
//   6. the UPDATE re-checks          same generation, descriptor, rootfs and memory key,
//                                    still archived, no command in flight
//
// At most storage.archive_drop_memory_per_pass rows (50) a pass, one pass every
// 10 minutes on the region leader, on the control pool.
//
// WHAT STAYS. The archive tarball and the backup of a disk-only row are KEPT:
// both reapers require a memory key (archiveTarballReap.ts, storageReclaim.ts),
// and the tarball is then the last copy of the guest RAM. RESTORABLE counts the
// disk-only shape (destruction.ts), so no destroying path sees the row as lost.
//
// UNDO. The dropped key stays on the row. restoreDroppedArchiveMemory puts it
// back while its chunks still exist: the sweep moves an orphaned chunk to
// chunks-trash/ (the reader falls back there) and the trash purge removes it no
// sooner than storage.cas_trash_purge_min_age_days later, sparing anything live
// again. Hence the bound on the undo, measured from the drop: 7 days at most,
// and never past that trash floor (archiveMemRestoreMaxAgeDays), or an undo
// could point a row at chunks already purged.
import { sql } from 'drizzle-orm';
import * as dbClient from './db/client';
import { s3Cfg, makeClient } from './s3';
import { cfgBool, cfgNumber, K } from './config';
import { regionScope } from './regionSql';
import { hasCompleteImmutableResumeRefs, snapRefsFreshForCurrentStop } from './migration';
import { DISK_ONLY_UNARCHIVE_WIRE_VERSION, fleetCanReapArchives, type ReapGate } from './archiveTarballReap';

type Q = { execute: (q: any) => Promise<any> };

/**
 * The control pool the timer-driven loops use (db/client.ts dbControl), read at
 * call time: a test's partial stub of db/client may export only `db`, and a
 * named import would fail every file that imports this module through admin.ts.
 */
function controlDb(): Q {
  const m = dbClient as { dbControl?: Q; db?: Q };
  return (m.dbControl ?? m.db)!;
}

export const ARCHIVE_MEM_DROP_INTERVAL_MS = 10 * 60_000;
/** Hard ceiling on one pass, whatever the knob says (config max is the same). */
export const ARCHIVE_MEM_DROP_MAX_PER_PASS = 1000;
/** How long after a drop restoreDroppedArchiveMemory still may put the key back (see UNDO above). */
export const ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS = 7;
/** How old a drop an undo may reach: what was asked, capped at 7 days and at the trash floor. Unreadable floor: the least it can be. */
export function archiveMemRestoreMaxAgeDays(requested: number | undefined, trashMinAgeDays: number): number {
  const floor = Number.isFinite(trashMinAgeDays) && trashMinAgeDays > 0 ? trashMinAgeDays : 2;
  return Math.max(0, Math.min(ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS, floor, requested ?? ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS));
}

export type MemDropCandidate = {
  id: string; generation: string; bucket: string;
  memKey: string; memSize: number;
  rootfsKey: string; rootfsSize: number;
  sidecarKey: string; sidecarSize: number;
  descriptorKey: string; descriptorEtag: string;
  ageDays: number;
};

/** Where the previous page of this process's passes ended; null = start from the oldest. */
let cursor: { at: string; id: string } | null = null;

/** Test seam: forget the pass cursor. */
export function resetArchiveMemoryDropCursor(): void { cursor = null; }

/**
 * Archived rows that still pin a memory image and are old enough, oldest first,
 * read through sandboxes_archived_mem_drop_idx: the WHERE repeats its predicate
 * and the ORDER BY its expression, literally.
 *
 * Keyset-paged across passes: a row refused below (S3 does not answer for it, a
 * stale capture) stays in the index, and without the cursor the same refusals
 * would fill every page for ever. A short page means the end: the next pass
 * starts from the oldest again and retries them.
 */
export async function listArchiveMemoryDropCandidates(opts: { afterDays: number; limit: number; q?: Q; from?: { at: string; id: string } | null }): Promise<{ candidates: MemDropCandidate[]; listed: number; next: { at: string; id: string } | null }> {
  const q = opts.q ?? controlDb();
  const limit = Math.max(1, Math.min(ARCHIVE_MEM_DROP_MAX_PER_PASS, Math.floor(opts.limit)));
  const afterDays = Math.max(1, Math.floor(opts.afterDays));
  const from = opts.from ?? null;
  const rows = await q.execute(sql`
    SELECT id, snap_refs_bucket, snap_refs_generation,
           snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
           snap_refs_sidecar_key, snap_refs_sidecar_size,
           snap_refs_descriptor_key, snap_refs_descriptor_etag,
           snap_refs_uploaded_at, stopped_at, snap_refs_capture_token, snap_capture_token,
           GREATEST(archived_at, stopped_at)::text AS archive_at,
           EXTRACT(EPOCH FROM (now() - GREATEST(archived_at, stopped_at))) / 86400.0 AS age_days
      FROM sandboxes
     WHERE state = 'archived'
       AND deleted_at IS NULL
       AND snap_refs_mem_key IS NOT NULL
       AND GREATEST(archived_at, stopped_at) < now() - make_interval(days => ${afterDays})
       AND (${from === null}
            OR (GREATEST(archived_at, stopped_at), id) > (${from?.at ?? null}::timestamptz, ${from?.id ?? ''}::text))
       -- This control plane's datacenters, and a row whose host is gone: the
       -- reconciler's own form (archiveTarballReap.ts says why).
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM hosts rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
       -- Cheap necessary conditions for hasCompleteImmutableResumeRefs and the
       -- freshness gate, so LIMIT counts rows that can qualify. The exact
       -- predicates still run below and are the only thing trusted.
       AND snap_refs_descriptor_key IS NOT NULL
       AND snap_refs_descriptor_etag IS NOT NULL
       AND snap_refs_generation IS NOT NULL
       AND snap_refs_bucket IS NOT NULL
       AND snap_refs_rootfs_key IS NOT NULL
       AND snap_refs_sidecar_key IS NOT NULL
       AND snap_refs_sidecar_size > 0
       AND (snap_refs_capture_token = snap_capture_token
            OR (snap_refs_uploaded_at IS NOT NULL AND (stopped_at IS NULL OR snap_refs_uploaded_at >= stopped_at)))
     ORDER BY GREATEST(archived_at, stopped_at) ASC, id ASC
     LIMIT ${limit}`) as any[];
  const candidates: MemDropCandidate[] = [];
  for (const r of rows) {
    const refs = {
      snapRefsRootfsKey: r.snap_refs_rootfs_key, snapRefsRootfsSize: Number(r.snap_refs_rootfs_size),
      snapRefsMemKey: r.snap_refs_mem_key, snapRefsMemSize: Number(r.snap_refs_mem_size),
      snapRefsSidecarKey: r.snap_refs_sidecar_key, snapRefsSidecarSize: Number(r.snap_refs_sidecar_size),
      snapRefsBucket: r.snap_refs_bucket, snapRefsDescriptorKey: r.snap_refs_descriptor_key,
      snapRefsDescriptorEtag: r.snap_refs_descriptor_etag, snapRefsGeneration: r.snap_refs_generation,
    };
    // Only a memory resume a host would accept today becomes a disk-only one.
    if (!hasCompleteImmutableResumeRefs(refs)) continue;
    if (!snapRefsFreshForCurrentStop({
      snapRefsUploadedAt: r.snap_refs_uploaded_at ? new Date(r.snap_refs_uploaded_at) : null,
      stoppedAt: r.stopped_at ? new Date(r.stopped_at) : null,
      snapRefsCaptureToken: r.snap_refs_capture_token, snapCaptureToken: r.snap_capture_token,
    })) continue;
    candidates.push({
      id: r.id, generation: r.snap_refs_generation, bucket: r.snap_refs_bucket,
      memKey: r.snap_refs_mem_key, memSize: Number(r.snap_refs_mem_size),
      rootfsKey: r.snap_refs_rootfs_key, rootfsSize: Number(r.snap_refs_rootfs_size),
      sidecarKey: r.snap_refs_sidecar_key, sidecarSize: Number(r.snap_refs_sidecar_size),
      descriptorKey: r.snap_refs_descriptor_key, descriptorEtag: r.snap_refs_descriptor_etag,
      ageDays: Number(r.age_days),
    });
  }
  const last = rows[rows.length - 1];
  return {
    candidates, listed: rows.length,
    next: rows.length < limit || !last ? null : { at: String(last.archive_at), id: String(last.id) },
  };
}

const unquote = (s: unknown) => String(s ?? '').replace(/"/g, '');

/**
 * Ask S3 whether a cold boot of this row would work, right now: every object
 * the disk-only restore reads, and nothing it does not.
 *
 *   rootfs manifest, sidecar   HEAD, non-empty
 *   descriptor                 GET; its etag is the row's, and it names this
 *                              sandbox, this generation, this rootfs (key and
 *                              size) and this sidecar (key and size) — the same
 *                              fields host-agent's validateDiskOnlyResumeDescriptor pins
 *
 * The memory manifest is not asked about: it is what is being let go.
 */
export async function diskOnlyRestoreResolves(client: any, c: MemDropCandidate): Promise<{ ok: true } | { ok: false; why: string }> {
  for (const key of [c.rootfsKey, c.sidecarKey]) {
    // client.file(key).stat(), as archiveTarballReap.refsResolve does.
    const st = await client.file(key).stat().catch((e: any) => ({ __err: e?.message ?? String(e) } as any));
    if (!st || st.__err) return { ok: false, why: `${key} (${st?.__err ?? 'no stat'})` };
    if (!(Number(st.size) > 0)) return { ok: false, why: `${key} (size ${st.size})` };
  }
  let body: string;
  let etag: string;
  try {
    const f = client.file(c.descriptorKey);
    const st = await f.stat();
    etag = unquote(st?.etag);
    body = await f.text();
  } catch (e: any) {
    return { ok: false, why: `${c.descriptorKey} (${e?.message ?? e})` };
  }
  if (etag && etag !== unquote(c.descriptorEtag)) {
    return { ok: false, why: `${c.descriptorKey} etag ${etag} is not the row's ${unquote(c.descriptorEtag)}` };
  }
  let d: any;
  try { d = JSON.parse(body); } catch { return { ok: false, why: `${c.descriptorKey} is not JSON` }; }
  const pinned = d?.version === 2 && d?.sandboxId === c.id && d?.generation === c.generation
    && (d?.s3Bucket ?? c.bucket) === c.bucket
    && d?.rootfs?.manifestKey === c.rootfsKey && Number(d?.rootfs?.logicalSize) === c.rootfsSize
    && typeof d?.rootfs?.manifestSHA256 === 'string' && /^[0-9a-f]{64}$/.test(d.rootfs.manifestSHA256)
    && d?.sidecar?.key === c.sidecarKey && Number(d?.sidecar?.size) === c.sidecarSize
    && typeof d?.sidecar?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(d.sidecar.sha256);
  if (!pinned) return { ok: false, why: `${c.descriptorKey} does not name this row's rootfs and sidecar` };
  return { ok: true };
}

export type ArchiveMemoryDropResult = {
  gate: ReapGate; dryRun: boolean; listed: number; candidates: number;
  dropped: number; bytes: number; skipped: number; unresolved: number; failed: number;
  ids: string[];
};

/**
 * One pass. dryRun defaults TRUE at every caller (the loop reads
 * storage.archive_drop_memory_dry_run, the admin route its body); a dry run
 * runs every gate, S3 included, and writes nothing.
 */
export async function dropArchivedMemory(opts: {
  dryRun: boolean; limit?: number; q?: Q;
  /** Test seams: this deployment's bucket and an S3 client, and the fleet's answer. */
  s3?: { bucket: string; client: any };
  fleetGate?: () => Promise<ReapGate>;
}): Promise<ArchiveMemoryDropResult> {
  const empty = { listed: 0, candidates: 0, dropped: 0, bytes: 0, skipped: 0, unresolved: 0, failed: 0, ids: [] as string[] };
  if (!cfgBool(K.ARCHIVE_DROP_MEMORY)) {
    return { gate: { ok: false, reason: `${K.ARCHIVE_DROP_MEMORY} is off` }, dryRun: opts.dryRun, ...empty };
  }
  const q = opts.q ?? controlDb();
  const gate = await (opts.fleetGate ?? (() => fleetCanReapArchives(DISK_ONLY_UNARCHIVE_WIRE_VERSION, q)))();
  if (!gate.ok) {
    console.warn(`[archive-mem-drop] refusing: ${gate.reason}`);
    return { gate, dryRun: opts.dryRun, ...empty };
  }
  const s3 = opts.s3 ?? (() => {
    const cfg = s3Cfg();
    return cfg ? { bucket: cfg.bucket, client: makeClient(cfg) } : null;
  })();
  if (!s3) {
    return { gate: { ok: false, reason: 'S3 is not configured (PT_S3_BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY)' }, dryRun: opts.dryRun, ...empty };
  }
  const cfg = { bucket: s3.bucket };
  const client = s3.client;
  const limit = Math.max(1, Math.min(ARCHIVE_MEM_DROP_MAX_PER_PASS, Math.floor(opts.limit ?? cfgNumber(K.ARCHIVE_DROP_MEMORY_PER_PASS))));
  const afterDays = cfgNumber(K.ARCHIVE_DROP_MEMORY_AFTER_DAYS);
  const page = await listArchiveMemoryDropCandidates({ afterDays, limit, q, from: cursor });
  cursor = page.next;

  let dropped = 0, bytes = 0, skipped = 0, unresolved = 0, failed = 0;
  const ids: string[] = [];
  for (const c of page.candidates) {
    // The client is this deployment's bucket. A row recorded against another
    // one is not ours to judge: its S3 answer would be about the wrong object.
    if (c.bucket !== cfg.bucket) {
      console.warn(`[archive-mem-drop] ${c.id}: refs bucket ${c.bucket} is not ${cfg.bucket} — skipping`);
      skipped++;
      continue;
    }
    const res = await diskOnlyRestoreResolves(client, c);
    if (!res.ok) {
      console.warn(`[archive-mem-drop] ${c.id}: a disk-only restore would not resolve (${res.why}) — keeping its memory image`);
      unresolved++;
      continue;
    }
    const line = `${c.id}: generation ${c.generation}, memory ${c.memKey} `
      + `(${(c.memSize / 1024 ** 3).toFixed(2)} GiB logical), archived ${c.ageDays.toFixed(1)} d ago`;
    if (opts.dryRun) {
      console.log(`[archive-mem-drop] DRY-RUN would drop ${line}`);
      dropped++; bytes += c.memSize; ids.push(c.id);
      continue;
    }
    try {
      const [row] = await q.execute(sql`
        UPDATE sandboxes
           SET snap_refs_mem_dropped_key  = snap_refs_mem_key,
               snap_refs_mem_dropped_size = snap_refs_mem_size,
               snap_refs_mem_dropped_gen  = snap_refs_generation,
               snap_refs_mem_dropped_at   = now(),
               snap_refs_mem_key  = NULL,
               snap_refs_mem_size = NULL
         WHERE id = ${c.id}
           AND state = 'archived' AND deleted_at IS NULL
           AND snap_refs_mem_key = ${c.memKey}
           AND snap_refs_generation = ${c.generation}
           AND snap_refs_descriptor_key = ${c.descriptorKey}
           AND snap_refs_rootfs_key = ${c.rootfsKey}
           AND snap_refs_sidecar_key = ${c.sidecarKey}
           -- No command in flight: a restore that already read the full refs
           -- (or any other command on the box) finishes with them first.
           AND NOT EXISTS (
                 SELECT 1 FROM host_commands hc
                  WHERE hc.sandbox_id = ${c.id}
                    AND hc.status IN ('pending', 'in_progress'))
         RETURNING id`) as any[];
      if (!row) { skipped++; continue; }
      console.log(`[archive-mem-drop] dropped ${line}`);
      dropped++; bytes += c.memSize; ids.push(c.id);
    } catch (e: any) {
      failed++;
      console.warn(`[archive-mem-drop] ${c.id}: drop failed: ${e?.message ?? e}`);
    }
  }
  console.log(`[archive-mem-drop]${opts.dryRun ? ' DRY-RUN' : ''}: listed ${page.listed}, ${page.candidates.length} candidate(s), `
    + `${dropped} ${opts.dryRun ? 'would drop' : 'dropped'} (${(bytes / 1024 ** 4).toFixed(3)} TiB logical memory), `
    + `${skipped} skipped, ${unresolved} unresolved, ${failed} failed`);
  return { gate, dryRun: opts.dryRun, listed: page.listed, candidates: page.candidates.length, dropped, bytes, skipped, unresolved, failed, ids };
}

let loopStarted = false;
let loopRunning = false;

/**
 * Every ARCHIVE_MEM_DROP_INTERVAL_MS on the region leader, one bounded pass.
 * OFF costs one config read a tick. The dry-run knob is read per pass.
 */
export function startArchiveMemoryDropLoop(isLeader: () => boolean): void {
  if (loopStarted) return;
  loopStarted = true;
  const tick = async () => {
    if (loopRunning || !isLeader()) return;
    if (!cfgBool(K.ARCHIVE_DROP_MEMORY)) return;
    loopRunning = true;
    try {
      await dropArchivedMemory({ dryRun: cfgBool(K.ARCHIVE_DROP_MEMORY_DRY_RUN) });
    } catch (e: any) {
      console.warn(`[archive-mem-drop] pass failed: ${e?.message ?? e}`);
    } finally {
      loopRunning = false;
    }
  };
  // First pass a few minutes after start, not on boot: a blue/green swap
  // settles before anything changes a row.
  setTimeout(() => {
    void tick();
    setInterval(() => { void tick(); }, ARCHIVE_MEM_DROP_INTERVAL_MS).unref?.();
  }, 5 * 60 * 1000).unref?.();
}

export type ArchiveMemoryRestoreResult = {
  refused?: string; dryRun: boolean; candidates: number; restored: number; skipped: number; unresolved: number; ids: string[];
};

/**
 * UNDO: put dropped memory keys back on archived rows that are still disk-only
 * at the generation they were dropped from, dropped no more than maxAgeDays ago
 * (ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS), whose memory manifest still HEADs. The
 * row is a memory resume again and its manifest back in the live set; chunks
 * the sweep quarantined meanwhile are read from chunks-trash/ and spared by
 * the trash purge.
 *
 * Refuses while flags.archive_drop_memory is on: the next pass would drop them
 * again. Turn the flag off first. dryRun defaults TRUE at the caller.
 */
export async function restoreDroppedArchiveMemory(opts: {
  dryRun: boolean; ids?: string[]; limit?: number; maxAgeDays?: number; q?: Q;
  /** Test seam, as dropArchivedMemory's. */
  s3?: { bucket: string; client: any };
}): Promise<ArchiveMemoryRestoreResult> {
  const empty = { candidates: 0, restored: 0, skipped: 0, unresolved: 0, ids: [] as string[] };
  if (cfgBool(K.ARCHIVE_DROP_MEMORY)) {
    return { refused: `${K.ARCHIVE_DROP_MEMORY} is on — turn it off first, or the next pass drops them again`, dryRun: opts.dryRun, ...empty };
  }
  const s3 = opts.s3 ?? (() => {
    const cfg = s3Cfg();
    return cfg ? { bucket: cfg.bucket, client: makeClient(cfg) } : null;
  })();
  if (!s3) return { refused: 'S3 is not configured', dryRun: opts.dryRun, ...empty };
  const cfg = { bucket: s3.bucket };
  const q = opts.q ?? controlDb();
  const client = s3.client;
  const limit = Math.max(1, Math.min(ARCHIVE_MEM_DROP_MAX_PER_PASS, Math.floor(opts.limit ?? 100)));
  const maxAgeDays = archiveMemRestoreMaxAgeDays(opts.maxAgeDays, cfgNumber(K.CAS_TRASH_PURGE_MIN_AGE_DAYS));
  const ids = (opts.ids ?? []).filter((s) => typeof s === 'string' && s.length > 0);
  const rows = await q.execute(sql`
    SELECT id, snap_refs_bucket, snap_refs_generation, snap_refs_mem_dropped_key, snap_refs_mem_dropped_size
      FROM sandboxes
     WHERE snap_refs_mem_dropped_key IS NOT NULL
       AND snap_refs_mem_dropped_at > now() - make_interval(days => ${maxAgeDays})
       AND state = 'archived' AND deleted_at IS NULL
       AND snap_refs_mem_key IS NULL
       AND snap_refs_mem_dropped_gen = snap_refs_generation
       AND (${ids.length === 0} OR id IN (${ids.length ? sql.join(ids.map((i) => sql`${i}`), sql`, `) : sql`NULL`}))
     ORDER BY snap_refs_mem_dropped_at DESC
     LIMIT ${limit}`) as any[];
  let restored = 0, skipped = 0, unresolved = 0;
  const done: string[] = [];
  for (const r of rows) {
    if (r.snap_refs_bucket !== cfg.bucket) { skipped++; continue; }
    const st = await client.file(r.snap_refs_mem_dropped_key).stat().catch(() => null);
    if (!st || !(Number(st.size) > 0)) {
      console.warn(`[archive-mem-drop] restore ${r.id}: ${r.snap_refs_mem_dropped_key} does not resolve — left disk-only`);
      unresolved++;
      continue;
    }
    if (opts.dryRun) {
      console.log(`[archive-mem-drop] DRY-RUN would restore ${r.id}: memory ${r.snap_refs_mem_dropped_key}`);
      restored++; done.push(r.id);
      continue;
    }
    const [row] = await q.execute(sql`
      UPDATE sandboxes
         SET snap_refs_mem_key  = snap_refs_mem_dropped_key,
             snap_refs_mem_size = snap_refs_mem_dropped_size,
             snap_refs_mem_dropped_key  = NULL,
             snap_refs_mem_dropped_size = NULL,
             snap_refs_mem_dropped_gen  = NULL,
             snap_refs_mem_dropped_at   = NULL
       WHERE id = ${r.id}
         AND state = 'archived' AND deleted_at IS NULL
         AND snap_refs_mem_key IS NULL
         AND snap_refs_mem_dropped_key = ${r.snap_refs_mem_dropped_key}
         AND snap_refs_mem_dropped_gen = snap_refs_generation
         AND NOT EXISTS (
               SELECT 1 FROM host_commands hc
                WHERE hc.sandbox_id = ${r.id}
                  AND hc.status IN ('pending', 'in_progress'))
       RETURNING id`) as any[];
    if (!row) { skipped++; continue; }
    console.log(`[archive-mem-drop] restored ${r.id}: memory ${r.snap_refs_mem_dropped_key}`);
    restored++; done.push(r.id);
  }
  return { dryRun: opts.dryRun, candidates: rows.length, restored, skipped, unresolved, ids: done };
}
