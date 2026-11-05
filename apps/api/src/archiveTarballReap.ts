// THE ARCHIVE TARBALL REAPER — delete a copy only once another one is proven.
//
// WHAT IS THERE, measured on prod 2026-09-25:
//
//   prod/chunks/       60.4 TiB   CAS, swept by cas-gc
//   prod/archives/     71.7 TiB   reaped by nothing
//   prod/backups/      40.8 TiB   reaped by nothing
//
// An archive is a per-sandbox tar.zst of the whole jail directory. It dedups
// against nothing, because compressing before chunking destroys exactly the
// shared bytes the chunker exists to find — cas/codec.go: "dedup keys off the
// SHA-256 of the RAW (uncompressed) chunk content". One template shows the
// cost: kortix-tpl-db1e6e798542 has 6,740 archives averaging 2.22 GiB with a
// stddev of 0.25 GiB, 14.59 TiB of near-identical copies of one image.
//
// And the tarball duplicates bytes the CAS ALREADY holds: the sidecar in a
// sandbox's snap_refs is the stop-snap trio including stop-meta.json, so the
// refs describe the same rootfs, the same guest RAM and the same stop metadata.
// 29,248 of the 34,689 archived sandboxes carry complete, current refs — 59.4
// TiB of tarballs that are a second copy of something already stored at 13.5x.
//
// WHY THIS FILE IS MOSTLY REFUSALS. A tarball is the ONLY copy of an archived
// sandbox. Verified live: the bucket answers NoSuchLifecycleConfiguration,
// versioning was never enabled, and sandbox.archive tears down the local jail.
// A wrong delete here is not a slow restore, it is a sandbox that no longer
// exists. So every gate below is fail-closed, and the order matters:
//
//   1. the FLEET can read refs        (else a rolled-back host strands a box)
//   2. the ROW still qualifies        (re-read immediately before the delete)
//   3. the REFS actually resolve      (HEAD every object the restore will need)
//   4. only then delete, then clear the pointer
//
// Step 3 is the one a reviewer should not let go. Steps 1 and 2 prove the
// system BELIEVES the sandbox is restorable; step 3 asks S3 whether the bytes
// are really there. The orphan-backup sweeper next door makes the same
// distinction and its header records what the gap cost: 27,866 of 27,875
// quarantined-but-referenced chunks had no live copy left.
// THE ONE COUPLING A FUTURE CHANGE COULD BREAK. Verification below HEADs the
// four per-sandbox objects a restore reads (descriptor, rootfs manifest, memory
// manifest, sidecar). It does NOT walk the thousands of chunk SHAs under those
// manifests, and this codebase records that chunks do go missing: prod
// 2026-08-19, 27,866 of 27,875 quarantined-but-referenced SHAs had no live copy
// left in chunks/.
//
// What makes that survivable today is that cas-gc QUARANTINES rather than
// deletes — a swept chunk lands in chunks-trash/ and the materializer falls
// back to it — and nothing ever purges chunks-trash. So a chunk the sweep took
// is still there.
//
// If anyone adds retention to chunks-trash, that stops being true and this
// reaper's premise goes with it: a sandbox whose chunks were swept AND purged
// has no tarball left to fall back on. Do not add one without either walking
// the chunk list here or keeping the tarball.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { s3Cfg, makeClient } from './s3';
import { hasCompleteImmutableResumeRefs, snapRefsFreshForCurrentStop, snapRefsPayloadFor } from './migration';
import { cfgBool, K } from './config';
import { regionScope } from './regionSql';

/**
 * The reader contract this control plane requires of every host before it will
 * delete anything. Mirrors CAS_TRASH_WIRE_VERSION. host-agent's
 * UnarchiveRefsWireVersion is the highest of this and
 * DISK_ONLY_UNARCHIVE_WIRE_VERSION below (archiveTarballReap.test.ts pins it):
 * v2 is a superset of v1, and this reaper needs only v1.
 */
export const UNARCHIVE_REFS_WIRE_VERSION = 1;

/**
 * The reader contract the archive memory drop requires (archiveMemoryDrop.ts):
 * host-agent's UnarchiveRefsWireVersion 2, whose sandbox.unarchive restores a
 * DISK-ONLY generation (unarchive_disk_only.go). A v1 host handed disk-only
 * refs falls back to the tarball, and a row whose tarball was reaped would have
 * nothing that host can restore it from, so no memory reference is dropped
 * while any host lags.
 */
export const DISK_ONLY_UNARCHIVE_WIRE_VERSION = 2;

/**
 * Default floor on how old an archive must be: NONE, and that is the point.
 *
 * A retention window is the right tool when deleting the LAST copy, where age
 * stands in for the probability someone still wants it. That is not this. Here
 * the tarball is a DUPLICATE: the four gates below prove the same rootfs, guest
 * RAM and stop-meta are in the CAS and readable, and unarchive already prefers
 * them. A sandbox archived two hours ago restores exactly as well as one from
 * sixty days ago, so an age floor buys nothing and costs most of the reclaim --
 * measured over the 29,246 archived sandboxes whose refs are complete and
 * current, the pile is young because intake is growing:
 *
 *    >= 0d   29,246   59.40 TiB   <- this default
 *    >= 7d   20,695   41.78 TiB
 *   >= 14d   10,290   21.85 TiB
 *   >= 30d    4,036    8.46 TiB
 *
 * Safety here is the gates, not the clock. The knob stays so an operator can
 * impose a floor for a first canary batch, but nothing in the design needs one.
 * (There is no archived_at column; when set, age is measured from created_at,
 * which is the basis every figure above uses.)
 */
export const ARCHIVE_REAP_MIN_AGE_DAYS = 0;

export type UnarchiveReaderRow = { id: string; agentVersion: string | null; unarchiveRefsV: number | null };
export type ReapGate = { ok: true } | { ok: false; reason: string };

/**
 * The policy half, pure, so a safety decision can be tested by STATING a fleet
 * rather than arranging one — the same split casGC's quarantineGate uses.
 */
export function archiveReapGate(rows: UnarchiveReaderRow[], need: number = UNARCHIVE_REFS_WIRE_VERSION): ReapGate {
  // An empty fleet is not a green light. Either every host is down, in which
  // case there is no hurry to reclaim, or this control plane cannot see the
  // fleet — and that is the state in which it is least entitled to delete the
  // only copy of anything.
  if (rows.length === 0) return { ok: false, reason: 'no ready/draining hosts — refusing to reap archives' };
  const lagging = rows.filter(h => (h.unarchiveRefsV ?? 0) < need);
  if (lagging.length === 0) return { ok: true };
  const named = lagging.slice(0, 5)
    .map(h => `${h.id}(v${h.unarchiveRefsV ?? 0}, agent ${h.agentVersion ?? '?'})`).join(', ');
  return {
    ok: false,
    reason: `${lagging.length} of ${rows.length} hosts cannot unarchive from snap_refs `
      + `(need unarchiveRefsV>=${need}): ${named}${lagging.length > 5 ? ', …' : ''}`
      + ' — roll the host-agent before reaping',
  };
}

export async function fleetCanReapArchives(need: number = UNARCHIVE_REFS_WIRE_VERSION, q: { execute: (s: any) => Promise<any> } = db): Promise<ReapGate> {
  const rows = await q.execute(sql`
    SELECT id, agent_version, unarchive_refs_v FROM hosts
     WHERE state IN ('ready', 'draining')`) as any[];
  return archiveReapGate(rows.map(r => ({
    id: r.id, agentVersion: r.agent_version, unarchiveRefsV: r.unarchive_refs_v,
  })), need);
}

export type ReapCandidate = {
  id: string; archiveS3Key: string; archiveBucket: string | null; sizeBytes: number;
  refs: { descriptorKey: string; rootfsKey: string; memKey: string; sidecarKey: string; bucket: string };
};

/**
 * Rows whose tarball is redundant: archived, still holding one, and carrying
 * refs that pass BOTH predicates the migrate fast path uses. Oldest first —
 * the canary order, and the bucket least likely to be recovered.
 */
export async function listArchiveReapCandidates(opts: { limit?: number; minAgeDays?: number } = {}): Promise<ReapCandidate[]> {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 100));
  const minAge = Math.max(0, opts.minAgeDays ?? ARCHIVE_REAP_MIN_AGE_DAYS);
  const rows = await db.execute(sql`
    SELECT id, archive_s3_key, archive_s3_bucket, archived_size_bytes,
           snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
           snap_refs_sidecar_key, snap_refs_sidecar_size, snap_refs_bucket,
           snap_refs_descriptor_key, snap_refs_descriptor_etag, snap_refs_generation,
           snap_refs_uploaded_at, stopped_at, snap_refs_capture_token, snap_capture_token
      FROM sandboxes
     WHERE state = 'archived'
       AND deleted_at IS NULL
       AND archive_s3_key IS NOT NULL
       AND created_at < NOW() - (${minAge} || ' days')::INTERVAL
       -- Only the datacenters THIS control plane owns. A no-op until a second
       -- regional CP sets PT_REGION, and the convention every other scoped
       -- singleton follows. The NULL/vanished-host arm is the reconciler's own
       -- form: an archived sandbox can outlive the host it was archived on, and
       -- excluding those would silently make them unreapable for ever.
       --
       -- Not the only region defence: the bucket check in the loop below skips
       -- any row whose recorded bucket is not this deployment's, so a
       -- foreign-region object is refused even if this predicate ever admits it.
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM hosts rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
       -- Cheap necessary conditions for hasCompleteImmutableResumeRefs, pushed
       -- into SQL so LIMIT counts rows that can actually qualify. Without this
       -- the TS filter runs AFTER the limit and a 400-row page yields 17
       -- candidates, because the OLDEST archives are exactly the pre-v2
       -- captures that cannot qualify. Necessary, not sufficient — the real
       -- predicate still runs below and is the only thing trusted.
       AND snap_refs_descriptor_key IS NOT NULL
       AND snap_refs_descriptor_etag IS NOT NULL
       AND snap_refs_generation IS NOT NULL
       AND snap_refs_bucket IS NOT NULL
       AND snap_refs_rootfs_key IS NOT NULL
       -- A DISK-ONLY row (archiveMemoryDrop.ts) is never a candidate: it fails
       -- this and hasCompleteImmutableResumeRefs below, so its tarball, the
       -- last copy of its guest RAM, is kept. Accepting it would make the CAS
       -- rootfs its only copy, a separate decision from dropping the RAM.
       AND snap_refs_mem_key IS NOT NULL
       AND snap_refs_sidecar_key IS NOT NULL
       AND snap_refs_sidecar_size > 0
     ORDER BY created_at ASC
     LIMIT ${limit}`) as any[];

  const out: ReapCandidate[] = [];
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
      id: r.id, archiveS3Key: r.archive_s3_key, archiveBucket: r.archive_s3_bucket,
      sizeBytes: Number(r.archived_size_bytes ?? 0),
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
 * Ask S3 whether every object the restore will read is actually there.
 *
 * The DB says the sandbox is restorable; this asks the store. They disagree
 * more often than anyone expects — that disagreement is exactly what the CAS
 * quarantine exists to survive, and a manifest whose chunks were swept is
 * indistinguishable from a healthy one until something tries to read it.
 *
 * Deliberately a HEAD of the four top-level objects rather than a full
 * materialize: the chunks under a manifest are shared and separately protected
 * by cas-gc's live set, while these four are per-sandbox and are what a missing
 * refs restore actually trips over first.
 */
export async function refsResolve(client: any, c: { refs: ReapCandidate['refs'] }): Promise<{ ok: boolean; missing?: string }> {
  for (const key of [c.refs.descriptorKey, c.refs.rootfsKey, c.refs.memKey, c.refs.sidecarKey]) {
    // client.file(key).stat(), not client.stat(key) — the same call
    // casGC.statMtimeMs makes. The other spelling throws, which this function
    // would report as "missing" and silently make the reaper a no-op.
    const st = await client.file(key).stat().catch((e: any) => ({ __err: e?.message ?? String(e) } as any));
    if (!st || st.__err) return { ok: false, missing: `${key} (${st?.__err ?? 'no stat'})` };
    if (!(Number(st.size) > 0)) return { ok: false, missing: `${key} (size ${st.size})` };
  }
  return { ok: true };
}

/**
 * Delete redundant archive tarballs. dryRun defaults TRUE at every caller, the
 * same discipline reapOrphanBackups uses: an operator reads the plan, then runs
 * it again with dryRun:false.
 */
export async function reapArchiveTarballs(opts: { dryRun: boolean; limit?: number; minAgeDays?: number }): Promise<{
  gate: ReapGate; candidates: number; deleted: number; bytes: number; skipped: number; unresolved: number; failed: number;
}> {
  const empty = { candidates: 0, deleted: 0, bytes: 0, skipped: 0, unresolved: 0, failed: 0 };
  // A hard stop, checked before anything is listed. OFF is the shipped state:
  // the mechanism exists, an operator turns it on after reading a dryRun plan.
  if (!cfgBool(K.ARCHIVE_REAP)) {
    return { gate: { ok: false, reason: `${K.ARCHIVE_REAP} is off` }, ...empty };
  }
  const gate = await fleetCanReapArchives();
  if (!gate.ok) {
    console.warn(`[archive-reap] refusing: ${gate.reason}`);
    return { gate, ...empty };
  }
  const cfg = s3Cfg();
  if (!cfg) throw new Error('S3 is not configured (PT_S3_BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY)');
  const client = makeClient(cfg);
  const candidates = await listArchiveReapCandidates({ limit: opts.limit, minAgeDays: opts.minAgeDays });

  let deleted = 0, bytes = 0, skipped = 0, unresolved = 0, failed = 0;
  for (const c of candidates) {
    // Re-read the row immediately before the delete. Between the listing and
    // here a sandbox can be unarchived, started, deleted or re-captured, and
    // any of those makes this tarball something other than what we selected.
    const [live] = await db.execute(sql`
      SELECT 1 FROM sandboxes
       WHERE id = ${c.id} AND state = 'archived' AND deleted_at IS NULL
         AND archive_s3_key = ${c.archiveS3Key}
         AND snap_refs_descriptor_key = ${c.refs.descriptorKey}
         -- Still the memory resume this row was listed with. The archive memory
         -- drop (archiveMemoryDrop.ts) may have made it DISK-ONLY since, and
         -- this reaper keeps the tarball of a disk-only row: the tarball still
         -- holds the guest RAM the CAS no longer pins.
         AND snap_refs_mem_key = ${c.refs.memKey}
         -- No command in flight for this sandbox. Belt, not brace: both
         -- /start paths already flip state to 'unarchiving' inside the claim
         -- transaction before enqueuing, and the reconciler never enqueues an
         -- unarchive, so state='archived' above already excludes an in-flight
         -- restore. This is here so that a FUTURE enqueue path which forgets to
         -- flip state cannot turn an irreversible delete into a lost sandbox,
         -- and so nobody has to re-derive that argument to read this loop.
         AND NOT EXISTS (
               SELECT 1 FROM host_commands hc
                WHERE hc.sandbox_id = ${c.id}
                  AND hc.status IN ('pending', 'in_progress'))
       LIMIT 1`) as any[];
    if (!live) { skipped++; continue; }

    // The client is built from this deployment's S3 config. A row recorded
    // against a DIFFERENT bucket would otherwise be statted — and deleted —
    // in the wrong one, which is a delete of somebody else's key that happens
    // to share a name. Refuse rather than guess.
    if ((c.archiveBucket && c.archiveBucket !== cfg.bucket) || c.refs.bucket !== cfg.bucket) {
      console.warn(`[archive-reap] ${c.id}: bucket mismatch `
        + `(archive=${c.archiveBucket ?? '-'}, refs=${c.refs.bucket}, configured=${cfg.bucket}) — skipping`);
      skipped++;
      continue;
    }

    const res = await refsResolve(client, c);
    if (!res.ok) {
      // The row claims restorability the store cannot back. Keep the tarball —
      // it is now the only copy in fact as well as in theory.
      console.warn(`[archive-reap] ${c.id}: refs do not resolve (${res.missing}) — keeping the tarball`);
      unresolved++;
      continue;
    }
    if (opts.dryRun) { deleted++; bytes += c.sizeBytes; continue; }
    try {
      await client.delete(c.archiveS3Key);
      // Clear the pointer only AFTER the object is gone. The reverse order
      // leaves an object nothing references — the orphan class next door,
      // unreachable by every guard and every reaper, paid for monthly.
      await db.execute(sql`
        UPDATE sandboxes SET archive_s3_key = NULL, archive_s3_etag = NULL, archived_size_bytes = 0
         WHERE id = ${c.id} AND archive_s3_key = ${c.archiveS3Key}`);
      deleted++; bytes += c.sizeBytes;
    } catch (e: any) {
      failed++;
      console.warn(`[archive-reap] ${c.id}: delete ${c.archiveS3Key} failed: ${e?.message ?? e}`);
    }
  }
  console.log(`[archive-reap]${opts.dryRun ? ' DRY-RUN' : ''}: ${candidates.length} candidate(s), `
    + `${deleted} reaped (${(bytes / 1024 ** 4).toFixed(2)} TiB), ${skipped} skipped, `
    + `${unresolved} unresolved, ${failed} failed`);
  return { gate, candidates: candidates.length, deleted, bytes, skipped, unresolved, failed };
}

// ── DON'T MANUFACTURE THE DUPLICATE IN THE FIRST PLACE ───────────────────────
//
// The reaper above cleans up the past. This is the forward half, and it is the
// larger one. Measured over the 7 days to 2026-09-25: 10,695 sandboxes were
// archived with a tarball and 8,628 of them (80.7%) ALREADY had complete v2
// refs at the moment we wrote it — 17.77 TiB manufactured in one week that
// never needed to exist, against 21.5 TiB of total weekly intake. At that rate
// the duplicate creation overtakes the entire 59.4 TiB one-time reclaim in
// under three weeks.
//
// sandbox.archive tars and uploads unconditionally; it never asks whether the
// CAS already holds these bytes. So the control plane tells it: attach the refs
// to the command, and a host that can verify them skips the tar entirely.
//
// Gated by flags.archive_skip_tarball_when_refs, SEPARATE from the reaper's
// flag. Writing one fewer object and deleting one that exists are not the same
// risk, and tying them to one switch would mean you cannot stop the bleed
// without also arming the delete.
//
// WHY AT POLL AND NOT AT ENQUEUE. A stop's refs upload is asynchronous, so a
// command queued at stop time can be older than the refs that describe it.
// Attaching at dispatch reads the freshest state, and it is also the only place
// all four archive enqueue sites pass through.
//
// WHY THE SAME FLEET GATE. Skipping the write leaves a sandbox restorable ONLY
// from refs — the identical bet the reaper makes, so it needs the identical
// proof that every host can take it. The host cannot see the fleet; the control
// plane can, so the decision is made here and the host only verifies what it
// was handed.
const FLEET_GATE_TTL_MS = 30_000;
let fleetGateCache: { at: number; gate: ReapGate } | null = null;

async function fleetGateCached(): Promise<ReapGate> {
  const now = Date.now();
  if (fleetGateCache && now - fleetGateCache.at < FLEET_GATE_TTL_MS) return fleetGateCache.gate;
  const gate = await fleetCanReapArchives();
  fleetGateCache = { at: now, gate };
  return gate;
}

/** Test seam: forget the cached fleet verdict. */
export function resetFleetGateCache(): void { fleetGateCache = null; }

/** Test seam: pin the cached fleet verdict for one TTL (the gate's own rule is archiveReapGate). */
export function primeFleetGateCache(gate: ReapGate): void { fleetGateCache = { at: Date.now(), gate }; }

/**
 * Attach snapRefs to every sandbox.archive command in a claim, where the refs
 * are complete and current. A command that gets none behaves exactly as before
 * and writes its tarball, which is why this is safe to leave on: the absence of
 * refs is the old path, not a failure.
 */
export async function attachArchiveRefs(rows: any[]): Promise<any[]> {
  // NOTHING IN HERE MAY THROW.
  //
  // /commands/poll claims rows in one committed transaction — they are already
  // in_progress and owned by this host — and only then calls us before writing
  // the response. An exception is a 500 to a host whose commands the database has
  // already handed out: claimed, never delivered, redelivered on the visibility
  // timeout, claimed again. The host receives NOTHING, including commands that
  // have nothing to do with archives, and the loop cannot self-heal.
  //
  // That is not hypothetical. Development, 2026-09-26: one dev host went 24
  // minutes receiving only its five-minute idle tick, the archive it was waiting
  // on sitting in_progress with picked_at advancing every few seconds. Clearing
  // the flag delivered both queued commands within one poll.
  //
  // The cause was `id = ANY(${ids})`: drizzle binds a JS array as ONE parameter,
  // so Postgres tried to read a sandbox id as an array literal and raised 22P02.
  // Adding ::text[] does NOT fix it — the cast applies to the same scalar — which
  // is why the query below binds each id separately instead.
  //
  // But the query was never the real defect. The real defect was that a
  // best-effort enrichment could fail a delivery at all. This is an
  // optimisation: losing it costs one duplicate tarball, while taking the poll
  // down costs a host every command it has.
  try {
    return await attachArchiveRefsInner(rows);
  } catch (e: any) {
    console.warn(`[archive-skip] attaching refs failed, delivering the claim unchanged: ${e?.message ?? e}`);
    return rows;
  }
}

async function attachArchiveRefsInner(rows: any[]): Promise<any[]> {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const archives = rows.filter(r => r?.op === 'sandbox.archive' && r?.sandbox_id);
  if (archives.length === 0) return rows;
  // Its OWN flag, not the reaper's. Not writing a duplicate and deleting an
  // existing one are different risks: this half creates nothing and destroys
  // nothing, so it can be turned on as soon as the fleet carries the reader,
  // while deletion waits for whenever someone wants it.
  if (!cfgBool(K.ARCHIVE_SKIP_TAR)) return rows;
  const gate = await fleetGateCached();
  if (!gate.ok) return rows;

  const ids = archives.map(r => r.sandbox_id as string);
  const refRows = await db.execute(sql`
    SELECT id, snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
           snap_refs_sidecar_key, snap_refs_sidecar_size, snap_refs_bucket,
           snap_refs_descriptor_key, snap_refs_descriptor_etag, snap_refs_generation,
           snap_refs_uploaded_at, stopped_at, snap_refs_capture_token, snap_capture_token
      FROM sandboxes WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`) as any[];
  const byId = new Map<string, any>(refRows.map(r => [r.id, r]));

  for (const cmd of archives) {
    const r = byId.get(cmd.sandbox_id);
    if (!r) continue;
    const refs = snapRefsPayloadFor({
      snapRefsRootfsKey: r.snap_refs_rootfs_key, snapRefsRootfsSize: Number(r.snap_refs_rootfs_size),
      snapRefsMemKey: r.snap_refs_mem_key, snapRefsMemSize: Number(r.snap_refs_mem_size),
      snapRefsSidecarKey: r.snap_refs_sidecar_key, snapRefsSidecarSize: Number(r.snap_refs_sidecar_size),
      snapRefsBucket: r.snap_refs_bucket, snapRefsDescriptorKey: r.snap_refs_descriptor_key,
      snapRefsDescriptorEtag: r.snap_refs_descriptor_etag, snapRefsGeneration: r.snap_refs_generation,
      snapRefsUploadedAt: r.snap_refs_uploaded_at, stoppedAt: r.stopped_at,
      snapRefsCaptureToken: r.snap_refs_capture_token, snapCaptureToken: r.snap_capture_token,
    } as any);
    if (!refs) continue;
    const payload = (cmd.payload && typeof cmd.payload === 'object') ? cmd.payload : {};
    cmd.payload = { ...payload, snapRefs: refs };
  }
  return rows;
}
