// A connected bucket: connect, test, disconnect, sync runs, and the public
// shapes. Postgres is the queue: a run row is claimed with a lease
// (UPDATE ... FOR UPDATE SKIP LOCKED), renewed while it moves bytes, and
// resumed by any control plane that finds the lease lapsed (the region
// leader's loop). The partial unique index on active runs per volume is what
// makes "one run at a time" true across processes.
//
// Fairness: a claim takes a run only while its org has fewer than
// RUNS_PER_ORG running fleet-wide (counted under a per-org advisory lock),
// and an import or verify yields after its time slice: it goes back to the
// queue behind the runs that were waiting (ordered by when each was queued
// or yielded), and resumes at its checkpoint on whichever control plane
// claims it next. An import's org is asked for credit about every
// CREDIT_CHECK_MS while it runs, not only when it was queued.

import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../../db/client';
import { volumeSourceObjects, volumeSourceRuns, volumeSources, volumes } from '../../db/schema';
import { BucketClient, type Transport } from './bucket';
import { openSourceKeys, sealSourceKeys } from './keys';
import { SourceError, normalizeSourceInput, type SourceInput, type SourceSpec } from './providers';
import { DEFAULT_CONCURRENCY, DEFAULT_SLICE_MS, clampConcurrency, runExport, runImport, runVerify, type BucketSide, type Checkpoint, type ObjectMetaSink, type PendingBatch, type Progress, type RecordStore, type RunEnd, type StoredRecord } from './mover';
import { keyMapping } from './sync';
import { recordImported } from '../s3Objects';
import { creditGateBlockReason } from '../../billingGate';
import { SecretCryptoError } from '../../orgSecrets/crypto';
import { gatewayVolumeSide, type VolumeSide } from './volumeSide';
import { sharedfsVolumeSide } from './sharedfsSide';
import { isSharedfs } from '../sharedfs';
import { VolConflict } from '../commits';
import { GatewayError } from '../gateway';

export type Direction = 'import' | 'export' | 'verify';
export const DIRECTIONS: readonly Direction[] = ['import', 'export', 'verify'];
export type SourceRow = typeof volumeSources.$inferSelect;
export type RunRow = typeof volumeSourceRuns.$inferSelect;

/** How long a claimed run is ours without a renewal. */
const LEASE_MS = 90_000;
const RENEW_MS = 30_000;
/** A run interrupted this many times is failed rather than retried forever. */
const MAX_ATTEMPTS = 4;
// WHY: every byte of a v1 run streams through this process; two at a time
// bounds the memory (HELD_MAX_BYTES each) and bandwidth one control plane
// gives to syncs. More wait queued and are picked up as these finish.
const RUNS_PER_PROCESS = 2;
/** Runs one org has running at once, fleet-wide; more wait queued. */
export const RUNS_PER_ORG = 2;
/** How often a running import asks whether its org may still add stored bytes. */
const CREDIT_CHECK_MS = 30_000;

/** Objects a run moves at once (config storage.vol_source_concurrency, clamped 1-32). */
async function runConcurrency(): Promise<number> {
  try {
    const { cfgNumber, K } = await import('../../config');
    return clampConcurrency(cfgNumber(K.VOL_SOURCE_CONCURRENCY));
  } catch {
    return DEFAULT_CONCURRENCY;
  }
}
let sliceMs = DEFAULT_SLICE_MS;
/** Test seam: a run's time slice. */
export function __setRunSliceForTests(ms: number | null): void { sliceMs = ms ?? DEFAULT_SLICE_MS; }

const OWNER = `${process.env.HOSTNAME ?? 'cp'}:${process.pid}:${ulid().slice(-6)}`;

const isUnique = (e: any) => e?.code === '23505' || e?.cause?.code === '23505';

// ── the public shapes ─────────────────────────────────────────────────────

export function serializeRun(r: RunRow) {
  const cp = (r.checkpoint ?? null) as Checkpoint | null;
  return {
    id: r.id, direction: r.direction, state: r.state,
    created_at: r.createdAt.toISOString(), started_at: r.startedAt?.toISOString() ?? null, finished_at: r.finishedAt?.toISOString() ?? null,
    copied: r.copied, copied_bytes: Number(r.copiedBytes), unchanged: r.unchanged, skipped: r.skipped, conflicts: r.conflicts, failed: r.failed,
    // How far the run is through the bucket's listing (objects and their bytes).
    scanned: Number(r.scanned ?? 0), scanned_bytes: Number(r.scannedBytes ?? 0),
    // A stopped import can be resumed from here (POST .../source/sync {"resume": true}).
    resumable: (r.state === 'failed' || r.state === 'canceled') && r.direction === 'import' && !!cp && !!(cp.token || cp.lastKey),
    summary: (r.summary ?? {}) as Record<string, number>,
    problems: (r.problems ?? []) as Array<{ path: string; reason: string }>, error: (r.error ?? null) as { code: string; message: string } | null,
  };
}

/** The source as every API answer shows it. The keys are never part of it. */
export function serializeSource(s: SourceRow, last: RunRow | null) {
  const active = last && (last.state === 'queued' || last.state === 'running');
  const state = active ? (last!.direction === 'export' ? 'exporting' : last!.direction === 'verify' ? 'verifying' : 'importing') : last?.state === 'failed' ? 'error' : 'ready';
  return {
    id: s.id, provider: s.provider, endpoint: s.endpoint, region: s.region, bucket: s.bucket, prefix: s.prefix,
    state, error: state === 'error' ? (last!.error ?? null) : null,
    last_import_at: s.lastImportAt?.toISOString() ?? null, last_export_at: s.lastExportAt?.toISOString() ?? null,
    created_at: s.createdAt.toISOString(),
    last_run: last ? serializeRun(last) : null,
  };
}

export async function sourceOf(orgId: string, volumeId: string): Promise<SourceRow | null> {
  const [s] = await db.select().from(volumeSources)
    .where(and(eq(volumeSources.orgId, orgId), eq(volumeSources.volumeId, volumeId), isNull(volumeSources.disconnectedAt))).limit(1);
  return s ?? null;
}

async function lastRun(sourceId: string): Promise<RunRow | null> {
  const [r] = await db.select().from(volumeSourceRuns).where(eq(volumeSourceRuns.sourceId, sourceId)).orderBy(desc(volumeSourceRuns.createdAt)).limit(1);
  return r ?? null;
}

export async function sourceView(orgId: string, volumeId: string) {
  const s = await sourceOf(orgId, volumeId);
  return s ? serializeSource(s, await lastRun(s.id)) : null;
}

/** The connected sources of a page of volumes, for list answers: one query each. */
export async function sourceViews(orgId: string, volumeIds: string[]): Promise<Map<string, ReturnType<typeof serializeSource>>> {
  const out = new Map<string, ReturnType<typeof serializeSource>>();
  if (!volumeIds.length) return out;
  const rows = await db.select().from(volumeSources)
    .where(and(eq(volumeSources.orgId, orgId), inArray(volumeSources.volumeId, volumeIds), isNull(volumeSources.disconnectedAt)));
  if (!rows.length) return out;
  const runs = await db.execute(sql`
    SELECT DISTINCT ON (source_id) * FROM volume_source_runs
     WHERE source_id IN (${sql.join(rows.map((r: SourceRow) => sql`${r.id}`), sql`, `)})
     ORDER BY source_id, created_at DESC`) as any[];
  const bySource = new Map<string, RunRow>(runs.map((r: any) => [r.source_id, {
    id: r.id, sourceId: r.source_id, orgId: r.org_id, volumeId: r.volume_id, direction: r.direction, state: r.state,
    leaseOwner: null, leaseExpiresAt: null, attempts: r.attempts, copied: r.copied, copiedBytes: Number(r.copied_bytes),
    unchanged: r.unchanged, skipped: r.skipped, conflicts: r.conflicts, failed: r.failed, problems: r.problems, error: r.error,
    checkpoint: r.checkpoint ?? null, scanned: Number(r.scanned ?? 0), scannedBytes: Number(r.scanned_bytes ?? 0), summary: r.summary ?? {},
    createdBy: r.created_by, createdAt: new Date(r.created_at), startedAt: r.started_at ? new Date(r.started_at) : null,
    finishedAt: r.finished_at ? new Date(r.finished_at) : null,
  }]));
  for (const s of rows) out.set(s.volumeId, serializeSource(s, bySource.get(s.id) ?? null));
  return out;
}

export async function listRuns(sourceId: string, limit: number) {
  const rows = await db.select().from(volumeSourceRuns).where(eq(volumeSourceRuns.sourceId, sourceId)).orderBy(desc(volumeSourceRuns.createdAt)).limit(limit);
  return rows.map(serializeRun);
}

// ── connect / test / disconnect ───────────────────────────────────────────

/** The transport the bucket client dials with. Production: pinnedFetch (the default). */
let transport: Transport | undefined;
/** Tests reach a local bucket through this; production never calls it. */
export function __setSourceTransportForTests(t: Transport | undefined): void { transport = t; }

const clientFor = (spec: Pick<SourceSpec, 'endpoint' | 'region' | 'bucket'>, keys: SourceInput['keys']): BucketClient => new BucketClient(spec, keys, transport);

/** Test connection: the keys may list the bucket under the prefix. */
export async function testSource(input: SourceInput) {
  const r = await clientFor(input, input.keys).probe(input.prefix);
  return { ok: true as const, objects_found: r.sampleCount, more: r.truncated };
}

export { normalizeSourceInput };

/**
 * Connect a bucket to a volume (tested first: keys that cannot list are
 * never stored) and queue its first import.
 */
export async function connectSource(orgId: string, volumeId: string, input: SourceInput, createdBy: string | null, opts: { tested?: boolean } = {}) {
  if (!opts.tested) await testSource(input);
  const id = `vsrc_${ulid()}`;
  let row: SourceRow;
  try {
    [row] = await db.insert(volumeSources).values({
      id, orgId, volumeId, provider: input.provider, endpoint: input.endpoint, region: input.region, bucket: input.bucket, prefix: input.prefix,
      keysEnc: sealSourceKeys(orgId, id, input.endpoint, input.keys), createdBy,
    }).returning();
  } catch (e) {
    if (isUnique(e)) throw new SourceError(409, 'source_exists', 'a bucket is already connected to this volume; disconnect it first');
    throw e;
  }
  const run = await enqueueRun(row!, 'import', createdBy);
  return serializeSource(row!, run);
}

export async function disconnectSource(orgId: string, volumeId: string) {
  const [s] = await db.update(volumeSources).set({ disconnectedAt: new Date(), keysEnc: null, pendingBatch: null })
    .where(and(eq(volumeSources.orgId, orgId), eq(volumeSources.volumeId, volumeId), isNull(volumeSources.disconnectedAt))).returning();
  if (!s) throw new SourceError(404, 'source_not_found', 'no bucket is connected to this volume');
  // A run still going starts no write after this (it checks before each
  // one), records nothing more (its record writes are fenced on the source
  // row), and stops; a bucket write already in flight finishes unrecorded.
  await db.update(volumeSourceRuns).set({ state: 'failed', finishedAt: new Date(), error: { code: 'disconnected', message: 'the bucket was disconnected' } })
    .where(and(eq(volumeSourceRuns.sourceId, s.id), inArray(volumeSourceRuns.state, ['queued', 'running'])));
  // Its records (up to one per object: 700k rows is about 250 MiB) go in
  // batches after the response, never in one statement inside it; a control
  // plane that dies mid-way leaves the rest to the leader's sweep.
  void purgeSourceRecords(s.id).catch((e) => console.warn(`[vol-source] purge ${s.id}: ${e?.code ?? e?.name ?? 'error'}`));
  return { id: s.id, disconnected: true };
}

/** Records deleted per statement: a short statement on the primary key, far inside the role's statement timeout. */
export const PURGE_BATCH = 5000;

/**
 * Delete a disconnected source's records, PURGE_BATCH rows a statement,
 * up to `max` rows; returns how many went. Only a source that is
 * disconnected (a connected one's records are its sync state).
 */
export async function purgeSourceRecords(sourceId: string, max = Number.POSITIVE_INFINITY, batch = PURGE_BATCH): Promise<number> {
  let n = 0;
  while (n < max) {
    const rows = await db.execute(sql`
      DELETE FROM volume_source_objects o
       WHERE o.source_id = ${sourceId}
         AND o.key IN (SELECT key FROM volume_source_objects WHERE source_id = ${sourceId} ORDER BY key LIMIT ${Math.min(batch, max - n)})
         AND EXISTS (SELECT 1 FROM volume_sources s WHERE s.id = ${sourceId} AND s.disconnected_at IS NOT NULL)
      RETURNING 1 AS x`) as any[];
    n += rows.length;
    if (!rows.length) break;
  }
  return n;
}

/** The records of every bucket connected to a deleted volume (deleteVolume disconnects them first). */
export async function purgeVolumeSourceRecords(volumeId: string): Promise<number> {
  const ids = await db.select({ id: volumeSources.id }).from(volumeSources)
    .where(and(eq(volumeSources.volumeId, volumeId), sql`${volumeSources.disconnectedAt} IS NOT NULL`));
  let n = 0;
  for (const { id } of ids) n += await purgeSourceRecords(id);
  return n;
}

/**
 * The leader's backstop: records of sources that are disconnected or whose
 * volume is deleted, left by a purge that never ran or stopped (a control
 * plane that died; rows from before purges existed). Such a source is
 * disconnected first, so a run of it stops. At most `max` rows a sweep.
 */
export async function sweepSourceRecords(max = 50_000): Promise<{ sources: number; rows: number }> {
  await db.execute(sql`
    UPDATE volume_sources s SET disconnected_at = now(), keys_enc = NULL, pending_batch = NULL
      FROM volumes v WHERE v.id = s.volume_id AND v.deleted_at IS NOT NULL AND s.disconnected_at IS NULL`);
  const left = await db.execute(sql`
    SELECT s.id FROM volume_sources s
     WHERE s.disconnected_at IS NOT NULL AND EXISTS (SELECT 1 FROM volume_source_objects o WHERE o.source_id = s.id)
     ORDER BY s.disconnected_at LIMIT 100`) as any[];
  const out = { sources: 0, rows: 0 };
  for (const r of left) {
    if (out.rows >= max) break;
    out.rows += await purgeSourceRecords(r.id, max - out.rows);
    out.sources++;
  }
  return out;
}

// ── runs ──────────────────────────────────────────────────────────────────

/**
 * Queue a run. `resume`: an import starts where the source's last import
 * stopped (failed or cancelled), at its checkpoint, instead of at the
 * start of the listing; nothing to resume is refused.
 */
export async function enqueueRun(s: SourceRow, direction: Direction, createdBy: string | null, opts: { resume?: boolean } = {}): Promise<RunRow> {
  let checkpoint: Checkpoint | null = null;
  if (opts.resume) {
    const last = await lastRun(s.id);
    const v = last ? serializeRun(last) : null;
    if (direction !== 'import' || !last || !v?.resumable) throw new SourceError(409, 'nothing_to_resume', 'the last run of this source is not a stopped import; start a new import');
    checkpoint = last.checkpoint as Checkpoint;
  }
  let run: RunRow;
  try {
    [run] = await db.insert(volumeSourceRuns).values({
      id: `vsr_${ulid()}`, sourceId: s.id, orgId: s.orgId, volumeId: s.volumeId, direction, createdBy,
      ...(checkpoint ? { checkpoint, scanned: checkpoint.scanned, scannedBytes: checkpoint.scannedBytes } : {}),
    }).returning();
  } catch (e) {
    if (isUnique(e)) throw new SourceError(409, 'source_busy', 'a sync of this volume is already running; wait for it to finish');
    throw e;
  }
  // The oldest queued run that may start, not necessarily this one: a new
  // sync never overtakes runs that have waited longer (FIFO).
  kickRun(null);
  return run!;
}

/**
 * Stop the source's queued or running run. The run's own writes are fenced
 * on its state (runLive), so it starts no write after this and records
 * nothing more; a write already in flight finishes unrecorded. An import
 * cancelled this way can be resumed from its checkpoint.
 */
export async function cancelRun(sourceId: string): Promise<RunRow | null> {
  const [r] = await db.update(volumeSourceRuns).set({ state: 'canceled', finishedAt: new Date(), leaseOwner: null, error: { code: 'canceled', message: 'the run was cancelled' } })
    .where(and(eq(volumeSourceRuns.sourceId, sourceId), inArray(volumeSourceRuns.state, ['queued', 'running']))).returning();
  return r ?? null;
}

let running = 0;
/** Start a queued run in this process when there is room; the loop picks it up otherwise. */
export function kickRun(runId: string | null): void {
  if (running >= RUNS_PER_PROCESS) return;
  running++;
  void (async () => {
    let again = false;
    try {
      const run = await claim(runId);
      if (run) { again = true; await drive(run); }
    } catch (e: any) {
      console.warn(`[vol-source] run ${runId ?? '(any)'} failed to start: ${e?.code ?? e?.name ?? 'error'}`);
    } finally {
      running--;
    }
    // A run finished, failed or yielded: its slot (and its org's) is free, so
    // take the next queued run now rather than at the leader's next tick.
    if (again) kickRun(null);
  })();
}

/**
 * Claim one run: `runId`, or the queued run (or the run whose lease lapsed)
 * that has waited longest, among orgs with fewer than RUNS_PER_ORG running.
 * The org's count is read under its advisory lock, so two control planes
 * claiming for one org at once cannot both pass it; an org that is full (or
 * whose lock another claimer holds) passes to the next candidate, oldest
 * first, up to CLAIM_CANDIDATES.
 */
async function claim(runId: string | null): Promise<RunRow | null> {
  const pick = runId ? sql`r.id = ${runId} AND` : sql``;
  const id = await db.transaction(async (tx: any) => {
    const cands = await tx.execute(sql`
      SELECT r.id, r.org_id FROM volume_source_runs r
       WHERE ${pick} (r.state = 'queued' OR (r.state = 'running' AND r.lease_expires_at < now()))
         AND (SELECT count(*) FROM volume_source_runs o
               WHERE o.org_id = r.org_id AND o.state = 'running' AND o.lease_expires_at >= now()) < ${RUNS_PER_ORG}
       ORDER BY COALESCE(r.lease_expires_at, r.created_at), r.created_at
       LIMIT ${CLAIM_CANDIDATES} FOR UPDATE OF r SKIP LOCKED`) as any[];
    // The first whose org still has room under its lock: an org that filled
    // up since the read above (another control plane claimed for it) passes
    // to the next candidate instead of claiming nothing.
    const full = new Set<string>();
    for (const c of cands) {
      if (full.has(c.org_id)) continue;
      // try, never wait: two claimers locking several orgs in different
      // orders would deadlock; an org another claimer holds is its to decide.
      const [l] = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`vol-source-org:${c.org_id}`})) AS ok`) as any[];
      if (!l?.ok) { full.add(c.org_id); continue; }
      const [n] = await tx.execute(sql`SELECT count(*)::int AS n FROM volume_source_runs
         WHERE org_id = ${c.org_id} AND state = 'running' AND lease_expires_at >= now() AND id <> ${c.id}`) as any[];
      if (Number(n.n) >= RUNS_PER_ORG) { full.add(c.org_id); continue; }
      await tx.execute(sql`
        UPDATE volume_source_runs SET state = 'running', lease_owner = ${OWNER},
               lease_expires_at = now() + ${`${LEASE_MS} milliseconds`}::interval,
               attempts = attempts + 1, started_at = COALESCE(started_at, now())
         WHERE id = ${c.id}`);
      return c.id as string;
    }
    return null;
  });
  if (!id) return null;
  const [r] = await db.select().from(volumeSourceRuns).where(eq(volumeSourceRuns.id, id)).limit(1);
  return r ?? null;
}

/** Queued runs one claim considers, oldest first. */
const CLAIM_CANDIDATES = 20;

class LeaseLost extends Error {}

/** The run still holds its lease and its source is connected, as a WHERE clause on runs `r`. */
const runLive = (runId: string) => sql`r.id = ${runId} AND r.state = 'running' AND r.lease_owner = ${OWNER}
       AND EXISTS (SELECT 1 FROM volume_sources s WHERE s.id = r.source_id AND s.disconnected_at IS NULL)`;

/** Throws LeaseLost unless the run is still live (runLive). */
async function assertLive(runId: string, tx: any = db): Promise<void> {
  const rows = await tx.execute(sql`SELECT 1 AS x FROM volume_source_runs r WHERE ${runLive(runId)}`) as any[];
  if (!rows.length) throw new LeaseLost('the run is no longer ours');
}

/**
 * Runs `fn` in a transaction that first checks the run is live and holds the
 * source row (FOR SHARE) until it commits: a disconnect (which updates that
 * row first, then deletes the records) either waits for it and deletes what
 * it wrote, or has already committed and fails it.
 */
async function fenced(runId: string, fn: (tx: any) => Promise<void>): Promise<void> {
  await db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT 1 FROM volume_sources s JOIN volume_source_runs r ON r.source_id = s.id WHERE r.id = ${runId} FOR SHARE OF s`);
    await assertLive(runId, tx);
    await fn(tx);
  });
}

/**
 * Add a run's progress and renew its lease; refused when the lease or the
 * source is gone. With a checkpoint, the run's place in the listing moves
 * and its attempts start again at this one (it is making progress).
 */
async function report(runId: string, p: Progress): Promise<void> {
  const problems = JSON.stringify(p.problems ?? []);
  const cp = p.checkpoint
    ? sql`, checkpoint = ${JSON.stringify(p.checkpoint)}::jsonb, scanned = ${p.checkpoint.scanned}, scanned_bytes = ${p.checkpoint.scannedBytes}, attempts = 1`
    : sql``;
  const sum = p.summary && Object.keys(p.summary).length
    ? sql`, summary = r.summary || (SELECT COALESCE(jsonb_object_agg(k, COALESCE((r.summary->>k)::numeric, 0) + v::numeric), '{}'::jsonb) FROM jsonb_each_text(${JSON.stringify(p.summary)}::jsonb) AS x(k, v))`
    : sql``;
  const rows = await db.execute(sql`
    UPDATE volume_source_runs r SET
           copied = r.copied + ${p.copied ?? 0}, copied_bytes = r.copied_bytes + ${p.copiedBytes ?? 0},
           unchanged = r.unchanged + ${p.unchanged ?? 0}, skipped = r.skipped + ${p.skipped ?? 0},
           conflicts = r.conflicts + ${p.conflicts ?? 0}, failed = r.failed + ${p.failed ?? 0},
           problems = (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM (SELECT x FROM jsonb_array_elements(r.problems || ${problems}::jsonb) x LIMIT 100) s),
           lease_expires_at = now() + ${`${LEASE_MS} milliseconds`}::interval${cp}${sum}
     WHERE ${runLive(runId)}
    RETURNING r.id`) as any[];
  if (!rows.length) throw new LeaseLost('the run is no longer ours');
}

/** Keys per record query: one page's worth. */
const RECORD_CHUNK = 1000;

/**
 * The run's records, read a page of keys at a time (the primary key
 * (source_id, key) serves each read). Every write is fenced on the run
 * (fenced): a stopped run never writes them again.
 */
function dbRecords(sourceId: string, runId: string): RecordStore {
  return {
    async state() {
      const [s] = await db.select({ w: volumeSources.watermarkCommitId, p: volumeSources.pendingBatch }).from(volumeSources).where(eq(volumeSources.id, sourceId)).limit(1);
      return { watermark: s?.w ?? null, pending: (s?.p ?? null) as PendingBatch | null };
    },
    async get(keys) {
      const out = new Map<string, StoredRecord>();
      for (let i = 0; i < keys.length; i += RECORD_CHUNK) {
        const rows = await db.select().from(volumeSourceObjects)
          .where(and(eq(volumeSourceObjects.sourceId, sourceId), inArray(volumeSourceObjects.key, keys.slice(i, i + RECORD_CHUNK))));
        for (const r of rows as any[]) {
          out.set(r.key, {
            key: r.key, etag: r.etag, size: r.size === null ? null : Number(r.size), lastModified: r.lastModified ? r.lastModified.getTime() : null,
            fileSize: r.fileSize === null ? null : Number(r.fileSize), fileMtime: r.fileMtime === null ? null : Number(r.fileMtime),
            fileFp: r.fileFp ?? null, syncedCommitId: r.syncedCommitId, contentType: r.contentType ?? null, contentDisposition: r.contentDisposition ?? null,
          });
        }
      }
      return out;
    },
    async hasUnfingerprinted() {
      const rows = await db.select({ k: volumeSourceObjects.key }).from(volumeSourceObjects)
        .where(and(eq(volumeSourceObjects.sourceId, sourceId), isNull(volumeSourceObjects.fileFp))).limit(1);
      return rows.length > 0;
    },
    async unfingerprinted(after, limit) {
      const rows = await db.select().from(volumeSourceObjects)
        .where(and(eq(volumeSourceObjects.sourceId, sourceId), isNull(volumeSourceObjects.fileFp), ...(after === null ? [] : [gt(volumeSourceObjects.key, after)])))
        .orderBy(asc(volumeSourceObjects.key)).limit(limit);
      return (rows as any[]).map((r) => ({
        key: r.key, etag: r.etag, size: r.size === null ? null : Number(r.size), lastModified: r.lastModified ? r.lastModified.getTime() : null,
        fileSize: r.fileSize === null ? null : Number(r.fileSize), fileMtime: r.fileMtime === null ? null : Number(r.fileMtime), fileFp: null, syncedCommitId: r.syncedCommitId,
      }));
    },
    async setFingerprints(rows) {
      if (!rows.length) return;
      await fenced(runId, async (tx: any) => {
        for (let i = 0; i < rows.length; i += RECORD_CHUNK) {
          const chunk = rows.slice(i, i + RECORD_CHUNK);
          await tx.execute(sql`UPDATE volume_source_objects o SET file_fp = v.fp
            FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS v(key text, fp text)
           WHERE o.source_id = ${sourceId} AND o.key = v.key AND o.file_fp IS NULL`);
        }
      });
    },
    async fold(keys, watermark, opts = {}) {
      const which = (extra?: any) => and(eq(volumeSourceObjects.sourceId, sourceId), ...(opts.unfingerprintedOnly ? [isNull(volumeSourceObjects.fileFp)] : []), ...(extra ? [extra] : []));
      await fenced(runId, async (tx: any) => {
        if (keys === null) await tx.update(volumeSourceObjects).set({ fileSize: null, fileMtime: null }).where(which());
        else if (keys.length) {
          for (let i = 0; i < keys.length; i += RECORD_CHUNK) {
            await tx.update(volumeSourceObjects).set({ fileSize: null, fileMtime: null })
              .where(which(inArray(volumeSourceObjects.key, keys.slice(i, i + RECORD_CHUNK))));
          }
        }
        await tx.update(volumeSources).set({ watermarkCommitId: watermark }).where(eq(volumeSources.id, sourceId));
      });
    },
    async save(rows, opts = {}) {
      await fenced(runId, async (tx: any) => {
        for (let i = 0; i < rows.length; i += 500) {
          const chunk = rows.slice(i, i + 500).map((r) => ({
            sourceId, key: r.key, etag: r.etag, size: r.size, lastModified: r.lastModified === null ? null : new Date(r.lastModified),
            fileSize: r.fileSize, fileMtime: r.fileMtime, fileFp: r.fileFp ?? null, syncedCommitId: r.syncedCommitId ?? null,
            contentType: r.contentType ?? null, contentDisposition: r.contentDisposition ?? null, updatedAt: new Date(),
          }));
          await tx.insert(volumeSourceObjects).values(chunk).onConflictDoUpdate({
            target: [volumeSourceObjects.sourceId, volumeSourceObjects.key],
            set: {
              etag: sql`excluded.etag`, size: sql`excluded.size`, lastModified: sql`excluded.last_modified`, fileSize: sql`excluded.file_size`,
              fileMtime: sql`excluded.file_mtime`, fileFp: sql`excluded.file_fp`, syncedCommitId: sql`excluded.synced_commit_id`, updatedAt: sql`excluded.updated_at`,
              // An adopt or an export does not read the object's headers: keep what the import read.
              contentType: sql`COALESCE(excluded.content_type, ${volumeSourceObjects.contentType})`,
              contentDisposition: sql`COALESCE(excluded.content_disposition, ${volumeSourceObjects.contentDisposition})`,
            },
          });
        }
        if (opts.watermark) await tx.update(volumeSources).set({ watermarkCommitId: opts.watermark, pendingBatch: null }).where(eq(volumeSources.id, sourceId));
      });
    },
    async setPending(p) {
      await fenced(runId, async (tx: any) => { await tx.update(volumeSources).set({ pendingBatch: p }).where(eq(volumeSources.id, sourceId)); });
    },
  };
}

/** Test seam: the volume and bucket a run uses. Production: the gateway and the source's own bucket. */
export type RunSides = (s: SourceRow) => { volume: VolumeSide; bucket: BucketSide };
let sidesOverride: RunSides | null = null;
export function __setRunSidesForTests(f: RunSides | null): void { sidesOverride = f; }

/** The volume's side of a run: commits and the file API (block), or the shared volume's file API (sharedfs). */
function volumeSideOf(s: SourceRow, concurrency: number, shared: boolean): VolumeSide {
  if (!shared) return gatewayVolumeSide(s.volumeId, s.orgId, { kind: 'system', id: null });
  return sharedfsVolumeSide(s.volumeId, async () => {
    const [cur] = await db.select({ orgId: volumes.orgId, deletedAt: volumes.deletedAt }).from(volumes).where(eq(volumes.id, s.volumeId)).limit(1);
    if (!cur || cur.deletedAt || cur.orgId !== s.orgId) throw new SourceError(404, 'volume_not_found', 'the volume was deleted');
  }, undefined, { concurrency });
}

/**
 * Imported objects' Content-Type and Content-Disposition, kept for the
 * volume's S3 API (vol/s3Objects.ts) at the version the import wrote, so a GET
 * through S3 answers the source's headers. Only files with a fingerprint (a
 * shared volume) and a header to keep. The files are already written: a record
 * that cannot be kept is logged, and S3 reads answer as for a file with none.
 */
function objectMetaSink(volumeId: string): ObjectMetaSink {
  return async (rows, since) => {
    const keep = rows.filter((r) => r.fp && (r.contentType || r.contentDisposition))
      .map((r) => ({ path: `/${r.path}`, version: r.fp!, contentType: r.contentType, contentDisposition: r.contentDisposition }));
    try {
      for (let i = 0; i < keep.length; i += 1000) await recordImported(volumeId, keep.slice(i, i + 1000), since);
    } catch (e: any) {
      console.warn(`[vol-source] ${volumeId}: ${keep.length} imported objects written, their S3 records not kept: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  };
}

/** Test seam: the org's credit answer while a run goes. Production: the billing gate. */
let creditCheck: (orgId: string) => Promise<string | null> = (orgId) => creditGateBlockReason(orgId);
let creditEveryMs = CREDIT_CHECK_MS;
export function __setRunCreditCheckForTests(f: ((orgId: string) => Promise<string | null>) | null, everyMs?: number): void {
  creditCheck = f ?? ((orgId) => creditGateBlockReason(orgId));
  creditEveryMs = everyMs ?? CREDIT_CHECK_MS;
}

/** A run's live check: its lease and source (assertLive), and for an import the org's credit, every CREDIT_CHECK_MS. */
function liveCheck(run: RunRow): () => Promise<void> {
  let next = Date.now() + creditEveryMs;
  return async () => {
    await assertLive(run.id);
    if (run.direction !== 'import' || Date.now() < next) return;
    next = Date.now() + creditEveryMs;
    const reason = await creditCheck(run.orgId);
    if (reason === 'insufficient_credits') throw new SourceError(402, 'insufficient_credits', 'the organization ran out of credits; add credits and resume the import');
    if (reason) throw new SourceError(403, reason, 'the organization can no longer add stored bytes');
  };
}

/** Put a run that yielded back in the queue, behind the runs already waiting. */
async function requeue(runId: string): Promise<void> {
  await db.update(volumeSourceRuns).set({ state: 'queued', leaseOwner: null, leaseExpiresAt: sql`now()` })
    .where(and(eq(volumeSourceRuns.id, runId), eq(volumeSourceRuns.leaseOwner, OWNER), eq(volumeSourceRuns.state, 'running')));
}

async function drive(run: RunRow): Promise<RunEnd | void> {
  const fail = async (code: string, message: string) => {
    await db.update(volumeSourceRuns).set({ state: 'failed', finishedAt: new Date(), error: { code, message }, leaseOwner: null })
      .where(and(eq(volumeSourceRuns.id, run.id), eq(volumeSourceRuns.leaseOwner, OWNER), eq(volumeSourceRuns.state, 'running')));
  };
  if (run.attempts > MAX_ATTEMPTS) return fail('interrupted', 'the run was interrupted too many times; start it again');
  const [s] = await db.select().from(volumeSources).where(eq(volumeSources.id, run.sourceId)).limit(1);
  if (!s || s.disconnectedAt) return fail('disconnected', 'the bucket was disconnected');
  const concurrency = await runConcurrency();
  const [v] = await db.select({ fsType: volumes.fsType, s3Config: volumes.s3Config }).from(volumes).where(eq(volumes.id, s.volumeId)).limit(1);
  let sides: { volume: VolumeSide; bucket: BucketSide };
  try {
    sides = sidesOverride ? sidesOverride(s) : {
      volume: volumeSideOf(s, concurrency, isSharedfs(v)),
      bucket: clientFor(s, openSourceKeys(s)),
    };
  } catch (e: any) {
    // Keys that no longer open (a keyring without their kid, a row edited
    // under them) fail the run now, named, instead of every claim retrying it.
    if (e instanceof SecretCryptoError || String(e?.message).startsWith('the source has no keys')) return fail('source_keys_unreadable', 'the stored keys could not be opened; reconnect the bucket');
    throw e;
  }
  const renew = setInterval(() => { void report(run.id, {}).catch(() => {}); }, RENEW_MS);
  try {
    const deps = {
      ...sides, records: dbRecords(s.id, run.id), prefix: s.prefix, progress: (p: Progress) => report(run.id, p), live: liveCheck(run),
      mapped: keyMapping(v?.s3Config?.mapped_keys),
      concurrency, checkpoint: (run.checkpoint ?? null) as Checkpoint | null, sliceMs, meta: objectMetaSink(s.volumeId),
    };
    let end: RunEnd = 'done';
    if (run.direction === 'export') await runExport(deps);
    else if (run.direction === 'verify') end = await runVerify(deps);
    else end = await runImport(deps);
    if (end === 'yield') { await requeue(run.id); return 'yield'; }
    const done = await db.update(volumeSourceRuns).set({ state: 'done', finishedAt: new Date(), leaseOwner: null })
      .where(and(eq(volumeSourceRuns.id, run.id), eq(volumeSourceRuns.leaseOwner, OWNER), eq(volumeSourceRuns.state, 'running'))).returning({ id: volumeSourceRuns.id });
    if (done.length && run.direction !== 'verify') {
      await db.update(volumeSources).set(run.direction === 'export' ? { lastExportAt: new Date() } : { lastImportAt: new Date() }).where(eq(volumeSources.id, s.id));
    }
  } catch (e: any) {
    if (e instanceof LeaseLost) return;
    if (e instanceof SourceError || e instanceof VolConflict) return fail(e.code, e.message);
    // The volume's own refusals (full, over budget) are worth naming; a
    // transport failure's message can carry a host address and is not.
    if (e instanceof GatewayError) return fail(e.code, e.status < 500 ? e.message : 'the volume\'s host could not be reached; start the sync again');
    // Anything else (the gateway, the database): a public word only, no detail
    // that could carry an address or a key. The run can be started again.
    console.warn(`[vol-source] run ${run.id} failed: ${e?.code ?? e?.name ?? 'error'}`);
    const code = typeof e?.code === 'string' && /^[a-z_]{3,40}$/.test(e.code) ? e.code : 'sync_failed';
    return fail(code, 'the sync stopped on an error; start it again');
  } finally {
    clearInterval(renew);
  }
}

/** The region leader's backstop: runs left queued, and runs whose control plane died mid-way. */
export function startVolumeSourceRunLoop(isLeader: () => boolean, everyMs = 15_000, sweepEveryMs = SWEEP_EVERY_MS): () => void {
  const t = setInterval(() => { if (isLeader()) kickRun(null); }, everyMs);
  t.unref?.();
  let sweeping = false;
  const sw = setInterval(() => {
    if (sweeping || !isLeader()) return;
    sweeping = true;
    sweepSourceRecords()
      .then((r) => { if (r.rows) console.log(`[vol-source] record sweep: ${r.rows} rows of ${r.sources} disconnected sources`); })
      .catch((e) => console.warn(`[vol-source] record sweep failed: ${e?.code ?? e?.name ?? 'error'}`))
      .finally(() => { sweeping = false; });
  }, sweepEveryMs);
  sw.unref?.();
  return () => { clearInterval(t); clearInterval(sw); };
}

/** How often the leader sweeps disconnected sources' records (sweepSourceRecords). */
const SWEEP_EVERY_MS = 5 * 60_000;
