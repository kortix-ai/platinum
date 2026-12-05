// A connected bucket: connect, test, disconnect, sync runs, and the public
// shapes. Postgres is the queue: a run row is claimed with a lease
// (UPDATE ... FOR UPDATE SKIP LOCKED), renewed while it moves bytes, and
// resumed by any control plane that finds the lease lapsed (the region
// leader's loop). The partial unique index on active runs per volume is what
// makes "one run at a time" true across processes.

import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../../db/client';
import { volumeSourceObjects, volumeSourceRuns, volumeSources, volumes } from '../../db/schema';
import { BucketClient, type Transport } from './bucket';
import { openSourceKeys, sealSourceKeys } from './keys';
import { SourceError, normalizeSourceInput, type SourceInput, type SourceSpec } from './providers';
import { runExport, runImport, type BucketSide, type PendingBatch, type Progress, type RecordStore, type StoredRecord } from './mover';
import { gatewayVolumeSide, type VolumeSide } from './volumeSide';
import { sharedfsVolumeSide } from './sharedfsSide';
import { isSharedfs } from '../sharedfs';
import { VolConflict } from '../commits';
import { GatewayError } from '../gateway';

export type Direction = 'import' | 'export';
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

const OWNER = `${process.env.HOSTNAME ?? 'cp'}:${process.pid}:${ulid().slice(-6)}`;

const isUnique = (e: any) => e?.code === '23505' || e?.cause?.code === '23505';

// ── the public shapes ─────────────────────────────────────────────────────

export function serializeRun(r: RunRow) {
  return {
    id: r.id, direction: r.direction, state: r.state,
    created_at: r.createdAt.toISOString(), started_at: r.startedAt?.toISOString() ?? null, finished_at: r.finishedAt?.toISOString() ?? null,
    copied: r.copied, copied_bytes: Number(r.copiedBytes), unchanged: r.unchanged, skipped: r.skipped, conflicts: r.conflicts, failed: r.failed,
    problems: (r.problems ?? []) as Array<{ path: string; reason: string }>, error: (r.error ?? null) as { code: string; message: string } | null,
  };
}

/** The source as every API answer shows it. The keys are never part of it. */
export function serializeSource(s: SourceRow, last: RunRow | null) {
  const active = last && (last.state === 'queued' || last.state === 'running');
  const state = active ? (last!.direction === 'export' ? 'exporting' : 'importing') : last?.state === 'failed' ? 'error' : 'ready';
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
  await db.delete(volumeSourceObjects).where(eq(volumeSourceObjects.sourceId, s.id));
  return { id: s.id, disconnected: true };
}

// ── runs ──────────────────────────────────────────────────────────────────

export async function enqueueRun(s: SourceRow, direction: Direction, createdBy: string | null): Promise<RunRow> {
  let run: RunRow;
  try {
    [run] = await db.insert(volumeSourceRuns).values({ id: `vsr_${ulid()}`, sourceId: s.id, orgId: s.orgId, volumeId: s.volumeId, direction, createdBy }).returning();
  } catch (e) {
    if (isUnique(e)) throw new SourceError(409, 'source_busy', 'a sync of this volume is already running; wait for it to finish');
    throw e;
  }
  kickRun(run!.id);
  return run!;
}

let running = 0;
/** Start a queued run in this process when there is room; the loop picks it up otherwise. */
export function kickRun(runId: string | null): void {
  if (running >= RUNS_PER_PROCESS) return;
  running++;
  void (async () => {
    try {
      const run = await claim(runId);
      if (run) await drive(run);
    } catch (e: any) {
      console.warn(`[vol-source] run ${runId ?? '(any)'} failed to start: ${e?.code ?? e?.name ?? 'error'}`);
    } finally {
      running--;
    }
  })();
}

/** Claim one run: `runId`, or any queued one or one whose lease lapsed. */
async function claim(runId: string | null): Promise<RunRow | null> {
  const pick = runId ? sql`id = ${runId} AND` : sql``;
  const rows = await db.execute(sql`
    UPDATE volume_source_runs SET state = 'running', lease_owner = ${OWNER},
           lease_expires_at = now() + ${`${LEASE_MS} milliseconds`}::interval,
           attempts = attempts + 1, started_at = COALESCE(started_at, now())
     WHERE id = (SELECT id FROM volume_source_runs
                  WHERE ${pick} (state = 'queued' OR (state = 'running' AND lease_expires_at < now()))
                  ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id`) as any[];
  if (!rows.length) return null;
  const [r] = await db.select().from(volumeSourceRuns).where(eq(volumeSourceRuns.id, rows[0].id)).limit(1);
  return r ?? null;
}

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

/** Add a run's progress and renew its lease; refused when the lease or the source is gone. */
async function report(runId: string, p: Progress): Promise<void> {
  const problems = JSON.stringify(p.problems ?? []);
  const rows = await db.execute(sql`
    UPDATE volume_source_runs r SET
           copied = r.copied + ${p.copied ?? 0}, copied_bytes = r.copied_bytes + ${p.copiedBytes ?? 0},
           unchanged = r.unchanged + ${p.unchanged ?? 0}, skipped = r.skipped + ${p.skipped ?? 0},
           conflicts = r.conflicts + ${p.conflicts ?? 0}, failed = r.failed + ${p.failed ?? 0},
           problems = (SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM (SELECT x FROM jsonb_array_elements(r.problems || ${problems}::jsonb) x LIMIT 100) s),
           lease_expires_at = now() + ${`${LEASE_MS} milliseconds`}::interval
     WHERE ${runLive(runId)}
    RETURNING r.id`) as any[];
  if (!rows.length) throw new LeaseLost('the run is no longer ours');
}

/** The run's records. Every write is fenced on the run (fenced): a stopped run never writes them again. */
function dbRecords(sourceId: string, runId: string): RecordStore {
  return {
    async load() {
      const [s] = await db.select({ w: volumeSources.watermarkCommitId, p: volumeSources.pendingBatch }).from(volumeSources).where(eq(volumeSources.id, sourceId)).limit(1);
      const rows = await db.select().from(volumeSourceObjects).where(eq(volumeSourceObjects.sourceId, sourceId));
      const records = new Map<string, StoredRecord>(rows.map((r: any) => [r.key, {
        key: r.key, etag: r.etag, size: r.size === null ? null : Number(r.size), lastModified: r.lastModified ? r.lastModified.getTime() : null,
        fileSize: r.fileSize === null ? null : Number(r.fileSize), fileMtime: r.fileMtime === null ? null : Number(r.fileMtime), syncedCommitId: r.syncedCommitId,
      }]));
      return { records, watermark: s?.w ?? null, pending: (s?.p ?? null) as PendingBatch | null };
    },
    async fold(keys, watermark) {
      await fenced(runId, async (tx: any) => {
        if (keys === null) await tx.update(volumeSourceObjects).set({ fileSize: null, fileMtime: null }).where(eq(volumeSourceObjects.sourceId, sourceId));
        else if (keys.length) {
          for (let i = 0; i < keys.length; i += 1000) {
            await tx.update(volumeSourceObjects).set({ fileSize: null, fileMtime: null })
              .where(and(eq(volumeSourceObjects.sourceId, sourceId), inArray(volumeSourceObjects.key, keys.slice(i, i + 1000))));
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
            fileSize: r.fileSize, fileMtime: r.fileMtime, syncedCommitId: r.syncedCommitId ?? null, updatedAt: new Date(),
          }));
          await tx.insert(volumeSourceObjects).values(chunk).onConflictDoUpdate({
            target: [volumeSourceObjects.sourceId, volumeSourceObjects.key],
            set: {
              etag: sql`excluded.etag`, size: sql`excluded.size`, lastModified: sql`excluded.last_modified`, fileSize: sql`excluded.file_size`,
              fileMtime: sql`excluded.file_mtime`, syncedCommitId: sql`excluded.synced_commit_id`, updatedAt: sql`excluded.updated_at`,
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
async function volumeSideOf(s: SourceRow): Promise<VolumeSide> {
  const [v] = await db.select({ fsType: volumes.fsType }).from(volumes).where(eq(volumes.id, s.volumeId)).limit(1);
  if (!isSharedfs(v)) return gatewayVolumeSide(s.volumeId, s.orgId, { kind: 'system', id: null });
  return sharedfsVolumeSide(s.volumeId, async () => {
    const [cur] = await db.select({ orgId: volumes.orgId, deletedAt: volumes.deletedAt }).from(volumes).where(eq(volumes.id, s.volumeId)).limit(1);
    if (!cur || cur.deletedAt || cur.orgId !== s.orgId) throw new SourceError(404, 'volume_not_found', 'the volume was deleted');
  });
}

async function drive(run: RunRow): Promise<void> {
  const fail = async (code: string, message: string) => {
    await db.update(volumeSourceRuns).set({ state: 'failed', finishedAt: new Date(), error: { code, message }, leaseOwner: null })
      .where(and(eq(volumeSourceRuns.id, run.id), eq(volumeSourceRuns.leaseOwner, OWNER), eq(volumeSourceRuns.state, 'running')));
  };
  if (run.attempts > MAX_ATTEMPTS) return fail('interrupted', 'the run was interrupted too many times; start it again');
  const [s] = await db.select().from(volumeSources).where(eq(volumeSources.id, run.sourceId)).limit(1);
  if (!s || s.disconnectedAt) return fail('disconnected', 'the bucket was disconnected');
  const sides = sidesOverride ? sidesOverride(s) : {
    volume: await volumeSideOf(s),
    bucket: clientFor(s, openSourceKeys(s)),
  };
  const renew = setInterval(() => { void report(run.id, {}).catch(() => {}); }, RENEW_MS);
  try {
    const deps = { ...sides, records: dbRecords(s.id, run.id), prefix: s.prefix, progress: (p: Progress) => report(run.id, p), live: () => assertLive(run.id) };
    if (run.direction === 'export') await runExport(deps); else await runImport(deps);
    const done = await db.update(volumeSourceRuns).set({ state: 'done', finishedAt: new Date(), leaseOwner: null })
      .where(and(eq(volumeSourceRuns.id, run.id), eq(volumeSourceRuns.leaseOwner, OWNER), eq(volumeSourceRuns.state, 'running'))).returning({ id: volumeSourceRuns.id });
    if (done.length) {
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
export function startVolumeSourceRunLoop(isLeader: () => boolean, everyMs = 15_000): () => void {
  const t = setInterval(() => { if (isLeader()) kickRun(null); }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
