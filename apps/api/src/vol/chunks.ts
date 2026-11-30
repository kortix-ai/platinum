// The format 2 chunk catalog (docs/internal/volume-node-share-plan.md, P5).
//
// A format 2 volume stores each committed block as a recipe of chunks packed
// into packs (hosts/host-agent/internal/volimg/chunked.go). Before a commit
// uploads its new chunks it asks this catalog, once per batch, which of them
// the org already stores: catalog first, instead of a HEAD per chunk. The
// answer per chunk is
//
//   stored   where it is (a frame of a pack); the writer claims that pack,
//   mine     this upload is to store it (it claimed it first),
//   pending  another upload claimed it and has not said it stored it yet.
//
// The writer reports each pack it stored (chunksStored), and the first report
// of a chunk wins. A claim writes nothing: a chunk the catalog does not store
// is answered mine, and its row is inserted, stored, by the report. Rows
// claimed pending by an earlier control plane (one claim inserted a pending
// row, the report updated it to stored: two tuples and a dead one per chunk)
// are still answered pending until their claim goes stale, resolved by the
// report, and reaped after PENDING_REAP_MS.
//
// Concurrent sessions committing the same new files store them once when
// their claims reach the same process: it remembers which upload a hook was
// answered mine to until a report records it or PENDING_TAKEOVER_MS passes,
// and answers another upload pending meanwhile (its other chunks wait on
// that hook, catalogcache.go tie). Other chunks are never held: a report
// need not record them, so nothing would end the wait. Claims that reach different
// processes (the other blue-green colour) may both be answered mine, and both
// store the chunk: the second report counts it as already stored. That costs
// one extra copy until GC, never data.
//
// The catalog holds a sample of the chunks (catalogKeep): each hook (a sha
// below 04: 1 chunk in 64) and the first chunk of each pack (its anchor). A
// pack lists its own chunks in its footer, and a writer that is answered a
// hook or anchor stored reads that footer and so learns every chunk of the
// pack (hosts/host-agent/internal/volimg/catalogsample.go). One
// row per chunk cost ~15 GB of database per TB of unique data and outgrew the
// filter at ~2.4 TB; a sample costs ~1/64 of that, plus a row per 8 MiB pack.
// A duplicate with no hook or anchor near it is stored again: dedup, never
// data.
//
// Two tables hold the catalog. volume_chunk_refs is the one written: a report
// inserts its sample there (binary shas and only the ref: no state, owner or
// updated_at) ON CONFLICT DO NOTHING, and a row is never updated, only deleted
// with its pack. volume_chunks is the table before it: a text row per chunk
// until the sample (2026-11-22), 159 M rows and 89 GB on prod (2026-11-25),
// whose sweep deletes (every chunk row of each swept pack) and their vacuums
// over a 32 GB random-key PK were most of the catalog's WAL. Nothing inserts
// into it any more. Until it is retired (docs/internal/chunk-catalog-refs.md)
// a claim looks it up beside the new table, through a filter of its own, a
// gone or swept pack drops its rows from both, and vol/chunkCatalogCopy.ts
// copies its sample into the new table. Once it is renamed away, calls find
// it gone (to_regclass, or a statement failing 42P01) and use the new table
// alone.
//
// The catalog is only a hint. A recipe names its own packs and GC follows
// recipes, never this table, so a stale row can cost a writer an extra
// upload but can never keep or lose data: a writer that finds a named pack
// gone reports it (gone) and its rows are dropped, and the sweep drops the
// rows of every pack it deletes.
//
// The catalog spends a bounded time per upload (2026-10-28, main2's work
// disk: 3.5 h unsaved). Its rows are keyed by a random sha, so a claim reads
// one cold index page per chunk: on the production database (a 650 MB table
// behind 335 MB of shared buffers) a claim of 2826 chunks took 10-30 s, past
// the host's 15 s timeout, and a commit asks once per 32 MiB of new data, on
// the planner's path. A 34 GB backlog asked ~1000 times and never finished a
// try. So every call runs under statement_timeout (CATALOG_CALL_MS) and a
// wall-clock bound, and an upload that has spent CATALOG_UPLOAD_BUDGET_MS on
// the catalog is answered at once without it, with nothing (every chunk is the
// writer's to store). That costs dedup on a large commit, never data, and a
// large backlog saves at the speed of S3 instead of the catalog's disk. A
// report does not take part: it is queued, and written behind the host.
//
// A claim asks the database only about the chunks this process's filter of
// the table's shas holds (vol/chunkFilter.ts): a chunk it does not hold is new
// and is mine without a lookup. Until the org's filter is read, every chunk is
// looked up. The cold page a new chunk costs is then paid by its report's
// INSERT (the PK's uniqueness check), which a report does not wait for: it is
// queued and written behind the host's back (vol/chunkReportQueue.ts), by at
// most REPORT_WRITERS connections, so a burst of reports waits in this process
// and the catalog's connections stay free for claims. A chunk the filter holds
// that no claim of this process answered mine is already in the table (or a
// writer that was never told so stored it again), so its report is not written.

import { and, eq, inArray, lt, sql as dsql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { catalogDb } from './catalogDb';
import { pipelinedTransaction } from '../db/pipeline';
import { volumeChunks } from '../db/schema';
import { ChunkFilters, type FilterSource } from './chunkFilter';
import { fileSnapshotStore } from './chunkFilterStore';
import { ReportQueue } from './chunkReportQueue';

const HEX = /^[0-9a-f]{64}$/;
/** volimg.MaxChunkRaw, and the frame bounds of volimg.ChunkRef.validate. */
const MAX_CHUNK_RAW = 4 << 20;
const MAX_FRAME_RAW = (256 << 10) + MAX_CHUNK_RAW;
const MAX_STORED = 16 << 20;
/** volimg.catalogClaimMax: chunks per claim or report. */
const CHUNK_BATCH_MAX = 4096;
/** A pending claim not reported stored for this long is taken over by the next writer that needs the chunk. */
export const PENDING_TAKEOVER_MS = 2 * 60_000;
/** Pending claims older than this are dropped by the GC pass. */
export const PENDING_REAP_MS = 24 * 3_600_000;
/** One catalog call's database time (statement_timeout) and, plus a second, its wall-clock bound. */
const CATALOG_CALL_MS = 3_000;
/**
 * How long a claim waits for a catalog connection (vol/catalogDb.ts) before it
 * answers without the database. A claim is on the commit's path: with every
 * connection busy (prod 2026-11-06) claims waited out their whole wall-clock
 * bound, and small saves took 4.0-4.6 s for an answer that said nothing. One
 * not answered costs the dedup of its batch (its chunks are stored again),
 * never data. A report is not on the commit's path: it is queued.
 */
export const CATALOG_WAIT_MS = 300;
/** Catalog time one upload may spend per CATALOG_BUDGET_WINDOW_MS on this process; past it the catalog answers without the database. */
export const CATALOG_UPLOAD_BUDGET_MS = 20_000;
const CATALOG_BUDGET_WINDOW_MS = 3_600_000;
/**
 * How long a catalog transaction may wait for its own client. A call is one
 * pipelined batch, so its connection is never idle inside it for longer than a
 * round trip. Prod 2026-11-07 04:30:32: a backend sat idle in transaction with
 * this client gone quiet, on a connection born as another call failed
 * CONNECTION_CLOSED, and held one of the six catalog connections until a swap.
 * The server ending it gives the connection back; the call has been answered
 * long before, and a rolled-back catalog call costs dedup, never data.
 */
const CATALOG_IDLE_TX_MS = 30_000;
let uploadBudgetMs = CATALOG_UPLOAD_BUDGET_MS;
let idleTxMs = CATALOG_IDLE_TX_MS;

/** Tests: the per-upload budget (ms); returns a restore function. */
export function setCatalogUploadBudget(ms: number): () => void {
  const prev = uploadBudgetMs;
  uploadBudgetMs = ms;
  return () => { uploadBudgetMs = prev; };
}

/** Tests: idle_in_transaction_session_timeout of a catalog call (ms); returns a restore function. */
export function setCatalogIdleTx(ms: number): () => void {
  const prev = idleTxMs;
  idleTxMs = ms;
  return () => { idleTxMs = prev; };
}

type Spend = { ms: number; since: number };
const spent = new Map<string, Spend>();

function spendOf(upload: string, now: number): Spend {
  let s = spent.get(upload);
  if (!s || now - s.since > CATALOG_BUDGET_WINDOW_MS) {
    s = { ms: 0, since: now };
    spent.set(upload, s);
    if (spent.size > 20_000) {
      for (const [k, v] of spent) if (now - v.since > CATALOG_BUDGET_WINDOW_MS) spent.delete(k);
    }
  }
  return s;
}

/** What is left of an upload's catalog budget (ms); 0: answer without the database. */
export function catalogBudgetLeft(upload: string, now = Date.now()): number {
  return Math.max(0, uploadBudgetMs - spendOf(upload, now).ms);
}

/** Tests: forget every upload's spend. */
export function resetCatalogBudgets(): void {
  spent.clear();
}

const isTimeout = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === '57014' || x?.cause?.code === '57014';
};

/**
 * Run one catalog call: under statement_timeout, and bounded in wall-clock time
 * too (a wait for a pool connection is not a statement; `slackMs` past the
 * statement time). A call that runs out answers `fallback`. With `waitMs`, a
 * call that has no connection by then answers `fallback` at once. `charge` is
 * told the database time spent: a call that never got a connection spent none.
 */
async function catalogCall<T>(fallback: T, run: (tx: any, send: (queries: any[], o?: { commit?: boolean }) => Promise<any[]>) => Promise<T>, opts: { callMs: number; slackMs?: number; waitMs?: number; charge?: (ms: number) => void }): Promise<T> {
  const t0 = Date.now();
  const callMs = opts.callMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waited: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((res) => {
    timer = setTimeout(() => res('late'), callMs + (opts.slackMs ?? 1_000));
    if (opts.waitMs != null) waited = setTimeout(() => { if (!began) res('late'); }, opts.waitMs);
  });
  const set = dsql`SET LOCAL statement_timeout = ${dsql.raw(String(callMs))}`;
  const idle = dsql`SET LOCAL idle_in_transaction_session_timeout = ${dsql.raw(String(idleTxMs))}`;
  // BEGIN, the SET and the call's statements, and COMMIT, go in one round
  // trip: the server runs the SET before the statements, so they run under the
  // timeout. A statement that times out fails the transaction: the COMMIT
  // behind it never commits anything, and pipelinedTransaction rolls the
  // transaction back and frees the connection (db/pipeline.ts).
  //
  // A call can wait for a connection past its time (vol/catalogDb.ts). Its caller
  // has been answered by then, so what it would do is left undone.
  let ranOut = 0;
  let began = false;
  const work = pipelinedTransaction(catalogDb(), async (tx) => {
    if (ranOut) return fallback;
    began = true;
    return run(tx, async (queries, o = { commit: true }) => (await tx.send([set, idle, ...queries], o)).slice(2));
  });
  // The work may still settle after the race is lost. A statement it is running
  // is bounded by its statement_timeout and rolls back on it, but a backend
  // waiting for this client's next message is not (db/zombieBackends.ts), so say
  // how a call that ran out ended: its caller has long been answered.
  work.catch((e: any) => {
    if (ranOut) console.warn(`[vol.chunks] a call that ran out failed ${Date.now() - ranOut} ms later: ${e?.code ?? e?.message ?? e}`);
  });
  try {
    const r = await Promise.race([work, late]);
    if (r === 'late') {
      ranOut = Date.now();
      // A call that never got a connection says the catalog is busy, not that this
      // upload is costly: it spends nothing.
      if (began) opts.charge?.(Date.now() - t0);
      return fallback;
    }
    opts.charge?.(Date.now() - t0);
    return r as T;
  } catch (e) {
    if (!isTimeout(e)) throw e;
    opts.charge?.(Date.now() - t0);
    return fallback;
  } finally {
    clearTimeout(timer);
    clearTimeout(waited);
  }
}

/**
 * Run one catalog call within the upload's budget: answer `fallback` at once
 * when the upload has spent it, and charge the call the time it took. One slow
 * call costs its own time, so it does not end the upload's dedup.
 */
export async function withinBudget<T>(upload: string, fallback: T, run: (tx: any, send: (queries: any[], o?: { commit?: boolean }) => Promise<any[]>) => Promise<T>, opts: { callMs?: number; slackMs?: number; waitMs?: number } = {}): Promise<T> {
  const t0 = Date.now();
  const left = catalogBudgetLeft(upload, t0);
  if (left <= 0) return fallback;
  const s = spendOf(upload, t0);
  return catalogCall(fallback, run, { callMs: Math.max(100, Math.min(opts.callMs ?? CATALOG_CALL_MS, left)), slackMs: opts.slackMs, waitMs: opts.waitMs, charge: (ms) => { s.ms += ms; } });
}

/**
 * The host a catalog call comes from, and the volume it names: with `serves`,
 * the call checks inside its own statements that the host may ask (it mounts
 * the volume, holds a node replica of it or is its gateway, and the volume is
 * format 2) instead of in a round trip ahead of them. The volume's org is the
 * caller's `orgId`, which the statements also hold to: a volume of another org
 * is not served.
 */
type ChunkServes = { hostId: string; volumeId: string };
/** Why a host may not ask: the volume is gone, it neither mounts nor gateways it, it is format 1, or its org is not the one the caller expected. */
export class ChunkRefused extends Error {
  constructor(readonly why: 'missing' | 'denied' | 'format' | 'stale') { super(`chunk catalog refused: ${why}`); }
}

/**
 * A conversion of the volume running on this host (vol/convert.ts, op
 * volume.gateway.convert): it writes the volume's recipes while the volume is
 * still format 1, through the catalog like any format 2 writer, so its calls
 * are let in (and dedupe against the org's chunks). One probe of
 * host_commands_volume_idx, made only when the volume is not already served
 * as format 2.
 */
const convertingSql = (s: ChunkServes) => dsql`EXISTS (SELECT 1 FROM host_commands hc
  WHERE (hc.payload->>'volumeId') = ${s.volumeId} AND hc.op = 'volume.gateway.convert' AND hc.host_id = ${s.hostId}
    AND hc.status IN ('pending', 'in_progress') AND hc.finished_at IS NULL)`;

/** Whether a conversion of the volume runs on this host (convertingSql). */
export async function hostConverting(hostId: string, volumeId: string): Promise<boolean> {
  const [r] = await db.execute(dsql`SELECT ${convertingSql({ hostId, volumeId })} AS ok`) as unknown as Array<{ ok: boolean }>;
  return !!r?.ok;
}

/**
 * How long after its mount closed a host may still use the catalog for the
 * volume. A save is acked before its chunks are in S3 (fast ack, chunk
 * behind), so a sandbox deleted right after a save closes the mount while the
 * host is still storing that save's chunks. Refused, the host stores them
 * without recording them: the data is safe, but the org's catalog never
 * learns those chunks and later writes cannot dedupe against them. A host
 * that never served the volume is still refused, and a deleted volume gets
 * no grace: its chunks are garbage.
 */
export const CLOSED_MOUNT_CATALOG_GRACE_MIN = 30;

/** The host mounts the volume (or closed its mount within the grace) or is its gateway. */
const holdsSql = (s: ChunkServes) => dsql`(v.gateway_host_id = ${s.hostId}
  OR EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${s.volumeId} AND m.host_id = ${s.hostId}
    AND (m.unmounted_at IS NULL OR (v.deleted_at IS NULL AND m.unmounted_at > now() - interval '1 minute' * ${CLOSED_MOUNT_CATALOG_GRACE_MIN}::int))))`;

const servedSql = (orgId: string, s: ChunkServes) => dsql`EXISTS (
  SELECT 1 FROM volumes v WHERE v.id = ${s.volumeId} AND v.org_id = ${orgId}
     AND CASE WHEN COALESCE(v.vol_format, 1) >= 2 AND ${holdsSql(s)} THEN true ELSE ${convertingSql(s)} END)`;

/** What judgeServed decides from: the volume row, if any, and how this host stands to it. */
const standingSql = (s: ChunkServes) => dsql`SELECT v.org_id AS org,
  (CASE WHEN COALESCE(v.vol_format, 1) >= 2 THEN COALESCE(v.vol_format, 1) WHEN ${convertingSql(s)} THEN 2 ELSE 1 END)::int AS format,
  CASE WHEN ${holdsSql(s)} THEN true ELSE ${convertingSql(s)} END AS served
  FROM volumes v WHERE v.id = ${s.volumeId}`;

/** Throws ChunkRefused unless the standing row says this host may ask of this org's volume. */
function judgeServed(orgId: string, rows: Array<{ org: string; format: number; served: boolean }>): void {
  const r = rows[0];
  if (!r) throw new ChunkRefused('missing');
  if (!r.served) throw new ChunkRefused('denied');
  if (r.format < 2) throw new ChunkRefused('format');
  if (r.org !== orgId) throw new ChunkRefused('stale');
}

/** The check on its own, for a call that has no statement of its own to carry it. */
async function assertServed(orgId: string, s: ChunkServes): Promise<void> {
  judgeServed(orgId, await db.execute(standingSql(s)) as unknown as Array<{ org: string; format: number; served: boolean }>);
}

const ClaimChunk = z.object({ sha: z.string().regex(HEX), raw: z.number().int().min(1).max(MAX_CHUNK_RAW) });

export const ChunkClaimBody = z.object({
  volumeId: z.string().min(1),
  mountId: z.string().optional(),
  upload: z.string().min(1).max(128),
  // A chunk the catalog cannot look up (a bad sha, a length of 0 or past a
  // chunk's) is left out of the claim, and so of its answer: the writer stores
  // it. Refusing the whole claim for it cost the dedup of every other chunk in
  // the batch (prod 2026-11-26..28: hosts sent raw 0 for a tied hook, 856
  // claims and polls refused in 48 h on one host).
  chunks: z.array(z.unknown()).max(CHUNK_BATCH_MAX)
    .transform((xs) => xs.flatMap((x) => { const c = ClaimChunk.safeParse(x); return c.success ? [c.data] : []; })),
  gone: z.array(z.string().regex(HEX)).max(1024).default([]),
});

const ChunkRefBody = z.object({
  sha: z.string().regex(HEX),
  pack: z.string().regex(HEX),
  off: z.number().int().min(0),
  stored: z.number().int().min(1).max(MAX_STORED),
  frameRaw: z.number().int().min(1).max(MAX_FRAME_RAW),
  at: z.number().int().min(0),
  raw: z.number().int().min(1).max(MAX_CHUNK_RAW),
}).refine((r) => r.at + r.raw <= r.frameRaw, { message: 'chunk past its frame' });

export const ChunkStoredBody = z.object({
  volumeId: z.string().min(1),
  mountId: z.string().optional(),
  upload: z.string().min(1).max(128),
  refs: z.array(ChunkRefBody).max(CHUNK_BATCH_MAX),
});

type ChunkRef = z.infer<typeof ChunkRefBody>;
type ChunkAnswer = { sha: string; state: 'stored' | 'mine' | 'pending'; ref?: ChunkRef };

type Row = typeof volumeChunks.$inferSelect;

/** A refs-table row as a claim reads it: hex shas, numbers. */
type RefRow = { sha: string; pack: string; off: string | number; stored: number; frameRaw: number; at: number; raw: number; createdAt: Date | string };
const REF_COLUMNS = dsql.raw(`encode(sha, 'hex') AS sha, encode(pack_sha, 'hex') AS pack, frame_off AS off, frame_stored AS stored,
  frame_raw AS "frameRaw", frame_at AS at, raw_len AS raw, created_at AS "createdAt"`);
/** A refs-table row in the legacy row's shape: always stored. */
function rowOfRef(r: RefRow): Row {
  const at = r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt);
  return {
    orgId: '', sha: r.sha, state: 'stored', owner: '', rawLen: Number(r.raw), packSha: r.pack, frameOff: Number(r.off),
    frameStored: Number(r.stored), frameRaw: Number(r.frameRaw), frameAt: Number(r.at), createdAt: at, updatedAt: at,
  };
}

function refOf(r: Row): ChunkRef | null {
  if (r.state !== 'stored' || !r.packSha || r.frameOff == null || r.frameStored == null || r.frameRaw == null || r.frameAt == null) return null;
  return { sha: r.sha, pack: r.packSha, off: Number(r.frameOff), stored: r.frameStored, frameRaw: r.frameRaw, at: r.frameAt, raw: r.rawLen };
}

/**
 * The shas of a catalog table, by physical page range: a pass reads the heap in
 * order (a TID range scan), on the control pool, for every org it reads at
 * once, so it never takes a request connection and costs one read of the
 * heap whatever the number of orgs. The legacy table's pending rows are read
 * too: a claim looks them up and waits on a live one, as before.
 * The pool is imported on use, so a unit test's mock of the client need not
 * carry it.
 */
/** A text[] literal whose elements are quoted, so an org id with a comma or brace is one element. */
const textArray = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/[\\"]/g, '\\$&')}"`).join(',')}}`;
const ctl = async () => (await import('../db/client')).sqlControl;
// The snapshot a restart starts from (vol/chunkFilter.ts): the unit's
// StateDirectory (systemd sets STATE_DIRECTORY, shared by blue and green), or
// PT_CHUNK_FILTER_DIR. Neither (tests, a laptop): no snapshot, every start
// reads the table as before.
const snapshotDir = process.env.PT_CHUNK_FILTER_DIR || process.env.STATE_DIRECTORY?.split(':')[0] || '';

/** The catalog tables (see the header): the one written, and the one before it. */
export const REFS_TABLE = 'volume_chunk_refs';
export const LEGACY_TABLE = 'volume_chunks';

/**
 * A filter's reads of one table. `prefix` is the SQL of a row's first 10 hex
 * digits: the legacy table keeps hex text, the refs table bytes.
 */
function filterSource(table: string, prefix: string): FilterSource {
  return {
    async pages() {
      const sqlControl = await ctl();
      const [r] = await sqlControl<{ n: number }[]>`
        SELECT (pg_relation_size(${table}::regclass) / current_setting('block_size')::int)::int AS n`;
      return Number(r?.n ?? 0);
    },
    // One row per org a page range holds, its 10-character prefixes end to end, split here. A row per chunk sent
    // the org id with every prefix: ~51 bytes a chunk on the wire against 10 now. Prod 2026-11-16 09:40, a rebuild
    // (162 M chunks, every FILTER_REBUILD_MS) was 91.5% of the CP's database egress, 3.0 MB/s, and tripped
    // db.egress.over_budget (2 MB/s over 15 min) on every pass; the database bills egress.
    async scan(orgIds: string[], from: number, to: number) {
      const sqlControl = await ctl();
      const rows = await sqlControl.unsafe<{ o: string; ps: string }[]>(`
        SELECT org_id AS o, string_agg(${prefix}, '') AS ps FROM ${table}
         WHERE ctid >= $1::tid AND ctid < $2::tid AND org_id = ANY($3::text[])
         GROUP BY org_id`, [`(${from},0)`, `(${to},0)`, textArray(orgIds)]);
      const out: Array<{ o: string; p: string }> = [];
      for (const r of rows) for (let i = 0; i + 10 <= r.ps.length; i += 10) out.push({ o: r.o, p: r.ps.slice(i, i + 10) });
      return out;
    },
    // The planner's most common org ids and their share of the table's rows:
    // a large org is one of them.
    async sizes(orgIds) {
      const sqlControl = await ctl();
      const rows = await sqlControl<{ o: string; f: number }[]>`
        SELECT v AS o, f * GREATEST(c.reltuples, 0) AS f
          FROM pg_stats s
          CROSS JOIN LATERAL unnest(s.most_common_vals::text::text[], s.most_common_freqs) AS m(v, f)
          JOIN pg_class c ON c.oid = ${table}::regclass
         WHERE s.schemaname = current_schema() AND s.tablename = ${table} AND s.attname = 'org_id'
           AND v = ANY(${textArray(orgIds)}::text[])`;
      return new Map(rows.map((r) => [r.o, Math.round(Number(r.f))]));
    },
  };
}
/** The filter's reads of the refs table; exported so a test can read what a pass reads. */
export const chunkFilterSource: FilterSource = filterSource(REFS_TABLE, `encode(substring(sha from 1 for 5), 'hex')`);
/** The same of the legacy table. */
export const legacyFilterSource: FilterSource = filterSource(LEGACY_TABLE, `rpad(substr(sha, 1, 10), 10, '0')`);
/** Which chunks the refs table probably holds. */
export const chunkFilter = new ChunkFilters(chunkFilterSource,
  { store: snapshotDir ? fileSnapshotStore(snapshotDir, process.env.DATABASE_URL ?? '', undefined, 'chunk-refs-filter') : null });
/** Which chunks the legacy table probably holds (its snapshot keeps the file name it had when it was the only one). */
export const legacyFilter = new ChunkFilters(legacyFilterSource,
  { store: snapshotDir ? fileSnapshotStore(snapshotDir, process.env.DATABASE_URL ?? '') : null });

/** How long a process trusts what it last learned of the legacy table. */
const LEGACY_CHECK_MS = 60_000;
/** Present until a check or a statement says it is gone. */
let legacy = { present: true, at: 0 };
let legacyChecking: Promise<void> | null = null;
const isUndefinedTable = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === '42P01' || x?.cause?.code === '42P01';
};

/**
 * Whether the legacy table is still there, as this process last learned it:
 * a call never waits for the check, which runs behind it at most once a
 * LEGACY_CHECK_MS. Retired, its filter is let go. Renamed back (a rollback of
 * the runbook), it is used again from the next check.
 */
export function legacyPresent(now = Date.now()): boolean {
  if (now - legacy.at >= LEGACY_CHECK_MS && !legacyChecking) {
    legacyChecking = (async () => {
      try {
        const [r] = await db.execute(dsql`SELECT to_regclass(${LEGACY_TABLE}) IS NOT NULL AS ok`) as unknown as Array<{ ok: boolean }>;
        setLegacy(!!r?.ok);
      } catch { legacy = { ...legacy, at: Date.now() }; } finally { legacyChecking = null; }
    })();
  }
  return legacy.present;
}

function setLegacy(present: boolean): void {
  if (legacy.present && !present) {
    legacyFilter.reset();
    console.log(`[vol] chunk catalog: ${LEGACY_TABLE} is gone; claims ask ${REFS_TABLE} alone`);
  }
  legacy = { present, at: Date.now() };
}

/** Tests: what the next call takes the legacy table to be, checked again after LEGACY_CHECK_MS. */
export function setLegacyPresent(present: boolean | null): void {
  legacy = { present: present ?? true, at: present == null ? 0 : Date.now() };
}

/**
 * Run `fn` with the legacy table if it is there: a statement that finds it
 * gone (renamed between checks) marks it so, and `fn` runs again without it.
 */
async function withLegacy<T>(fn: (legacy: boolean) => Promise<T>): Promise<T> {
  const present = legacyPresent();
  if (!present) return fn(false);
  try {
    return await fn(true);
  } catch (e) {
    if (!isUndefinedTable(e)) throw e;
    setLegacy(false);
    return fn(false);
  }
}

/** Catalog calls counted since the last catalog line. */
const tally = {
  claims: 0, chunks: 0, probed: 0, stored: 0, pending: 0, unfiltered: 0, unanswered: 0,
  reports: 0, refs: 0, recorded: 0, already: 0, unrecorded: 0,
  hit1d: 0, hit3d: 0, hit7d: 0, hit14d: 0, hitOld: 0, since: Date.now(),
};

/**
 * The age bucket of a catalog hit: how long ago the stored row it found was
 * recorded. The catalog is ~30 M rows (prod 2026-11-05), almost all of them
 * under ten days old, and a row costs ~440 bytes on each of the database's
 * three nodes for as long as it lives. Whether rows of old packs can be
 * dropped (a hint lost: a re-upload, never data) depends on how many hits old
 * rows still earn, which this measures from the rows claims already read.
 */
export function hitAgeBucket(ageMs: number): 'hit1d' | 'hit3d' | 'hit7d' | 'hit14d' | 'hitOld' {
  const d = ageMs / 86_400_000;
  return d < 1 ? 'hit1d' : d < 3 ? 'hit3d' : d < 7 ? 'hit7d' : d < 14 ? 'hit14d' : 'hitOld';
}
const TALLY_EVERY_MS = 60_000;

/**
 * One line a minute: how many chunks claims looked up and what they found
 * (the catalog's hit rate), and what reports recorded. `already stored` are
 * chunks a writer stored again although the catalog held them: claims
 * answered without the database, a filter that missed a row another process
 * added, or two writers at once. It is the dedup the catalog lost.
 */
function count(add: Partial<Omit<typeof tally, 'since'>>): void {
  for (const [k, v] of Object.entries(add)) (tally as Record<string, number>)[k]! += v!;
  const now = Date.now();
  if (now - tally.since < TALLY_EVERY_MS) return;
  const t = tally;
  console.log(`[vol] catalog: ${t.claims} claims of ${t.chunks} chunks in ${Math.round((now - t.since) / 1000)}s: ` +
    `${t.probed} looked up, ${t.stored} stored, ${t.pending} pending; ${t.unfiltered} claims before the filter was read, ${t.unanswered} out of budget or time; ` +
    `${t.reports} reports of ${t.refs} chunks: ${t.recorded} recorded, ${t.already} already stored, ${t.unrecorded} not recorded, ${reports.depth()} queued; ` +
    `stored hits by row age <1d/1-3d/3-7d/7-14d/14d+: ${t.hit1d}/${t.hit3d}/${t.hit7d}/${t.hit14d}/${t.hitOld}`);
  for (const k of Object.keys(t) as Array<keyof typeof t>) t[k] = 0;
  t.since = now;
}

/**
 * Claim chunks for an upload: rows naming a gone pack are dropped, and every
 * chunk is answered. Only the chunks the org's filter holds are looked up
 * (all of them until it is read); the rest are new, so mine. Nothing is
 * written but the gone rows' delete.
 */
export async function claimChunks(orgId: string, upload: string, chunks: Array<{ sha: string; raw: number }>, gone: string[], opts: { callMs?: number; waitMs?: number; serves?: ChunkServes } = {}): Promise<ChunkAnswer[]> {
  const serves = opts.serves;
  const goneSet = [...new Set(gone)];
  if (!chunks.length && !goneSet.length) return [];
  const byS = new Map<string, number>();
  for (const c of chunks) byS.set(c.sha, c.raw);
  const shas = [...byS.keys()].sort();
  // A chunk a report has queued is answered from there: its pack is stored and
  // its row is on its way, so a lookup would not find it yet.
  const queued = new Map<string, ChunkRef>();
  for (const s of shas) { const q = reports.ref(orgId, s); if (q && q.raw === byS.get(s)) queued.set(s, q); }
  const hits = chunkFilter.probable(orgId, shas);
  const probe = (hits ? shas.filter((s) => hits.has(s)) : shas).filter((s) => !queued.has(s));
  const stale = Date.now() - PENDING_TAKEOVER_MS;
  return withLegacy(async (withOld) => {
    const oldHits = withOld ? legacyFilter.probable(orgId, shas) : new Set<string>();
    const oldProbe = (oldHits ? shas.filter((s) => oldHits.has(s)) : shas).filter((s) => !queued.has(s));
    const asks = probe.length + oldProbe.length;
    // Out of budget (or out of time): nothing is answered, so every chunk is
    // the writer's to store. A hint lost, never data.
    if (serves && !goneSet.length && !asks) await assertServed(orgId, serves); // no statement to carry the check
    const got = !goneSet.length && !asks ? { rows: [], dropped: [] } : await withinBudget<{ rows: Row[]; dropped: string[] } | null>(upload, null, async (tx, send) => {
      // The deletes, then the lookups behind them, in one batch.
      // The standing of the host first, then the statements it guards.
      const served = serves ? [servedSql(orgId, serves)] : [];
      const guard = serves ? dsql` AND ${servedSql(orgId, serves)}` : dsql``;
      const queries: any[] = serves ? [standingSql(serves)] : [];
      const goneHex = textArray(goneSet);
      if (goneSet.length) {
        queries.push(dsql`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}
          AND pack_sha = ANY(ARRAY(SELECT decode(p, 'hex') FROM unnest(${goneHex}::text[]) p))${guard}
          RETURNING encode(sha, 'hex') AS sha`);
        if (withOld) {
          queries.push(tx.delete(volumeChunks)
            .where(and(eq(volumeChunks.orgId, orgId), eq(volumeChunks.state, 'stored'), inArray(volumeChunks.packSha, goneSet), ...served))
            .returning({ sha: volumeChunks.sha }));
        }
      }
      if (probe.length) {
        queries.push(dsql`SELECT ${REF_COLUMNS} FROM volume_chunk_refs WHERE org_id = ${orgId}
          AND sha = ANY(ARRAY(SELECT decode(s, 'hex') FROM unnest(${textArray(probe)}::text[]) s))${guard}`);
      }
      if (oldProbe.length) queries.push(tx.select().from(volumeChunks).where(and(eq(volumeChunks.orgId, orgId), inArray(volumeChunks.sha, oldProbe), ...served)));
      const answers = await send(queries);
      if (serves) judgeServed(orgId, answers.shift());
      const dropped: string[] = [];
      if (goneSet.length) {
        for (const r of answers.shift() as Array<{ sha: string }>) dropped.push(r.sha);
        if (withOld) for (const r of answers.shift() as Array<{ sha: string }>) dropped.push(r.sha);
      }
      const fresh = probe.length ? (answers.shift() as RefRow[]).map(rowOfRef) : [];
      const old = oldProbe.length ? answers.shift() as Row[] : [];
      // A chunk in both tables is answered from the refs table.
      return { rows: [...old, ...fresh], dropped };
    }, { callMs: opts.callMs, waitMs: opts.waitMs ?? CATALOG_WAIT_MS });
    const filtered = hits != null && oldHits != null;
    if (!got) {
      if (serves) await assertServed(orgId, serves); // out of time: no statement of it answered
      count({ claims: 1, chunks: shas.length, unfiltered: filtered ? 0 : 1, unanswered: 1 });
      return [];
    }
    chunkFilter.forgot(orgId, got.dropped);
    if (withOld) legacyFilter.forgot(orgId, got.dropped);
    const found = new Map(got.rows.map((r) => [r.sha, r]));
    const out: ChunkAnswer[] = [];
    let stored = 0, pending = 0;
    const now = Date.now();
    const ages = { hit1d: 0, hit3d: 0, hit7d: 0, hit14d: 0, hitOld: 0 };
    // Only a hook is held for its first claimer: a report records every hook
    // (catalogKeep), so its report ends the wait. Any other chunk is recorded
    // only if it lands first in its pack, which a claim cannot know; a claim
    // held on one the report then left out answered every other writer
    // pending until PENDING_TAKEOVER_MS, and each waited its whole PendingWait
    // (30 s) to store it anyway (a root disk's stop missed its 4 s
    // freeze-commit and its start answered 409 root_volume_flushing,
    // release gate 2026-11-29). Both store it: one extra copy, never data.
    const mine = (s: string) => {
      if (isCatalogHook(s) && claimedByAnother(orgId, s, upload, now)) { out.push({ sha: s, state: 'pending' }); pending++; }
      else out.push({ sha: s, state: 'mine' });
    };
    for (const s of shas) {
      const q = queued.get(s);
      if (q) { out.push({ sha: s, state: 'stored', ref: q }); stored++; continue; }
      const r = found.get(s);
      const ref = r && refOf(r);
      if (!r) mine(s);
      else if (ref) {
        // A stored row of another length is not this chunk: the writer stores
        // its own copy (left out = mine) and its report does not replace the row.
        if (ref.raw === byS.get(s)) {
          out.push({ sha: s, state: 'stored', ref });
          stored++;
          const at = r.createdAt instanceof Date ? r.createdAt.getTime() : Number.NaN;
          if (Number.isFinite(at)) ages[hitAgeBucket(now - at)]++;
        }
      } else if (r.state === 'pending' && r.owner !== upload && r.updatedAt.getTime() >= stale) {
        // Another upload claimed it under an earlier control plane and is
        // storing it now: the writer waits for its report.
        out.push({ sha: s, state: 'pending' });
        pending++;
      } else if (r.state === 'pending') {
        // Its own claim, or a stale one: the writer stores it, its report
        // records it in the refs table, and the reaper drops the old row.
        mine(s);
      }
    }
    count({ claims: 1, chunks: shas.length, probed: asks, stored, pending, unfiltered: filtered ? 0 : 1, ...ages });
    return out;
  });
}

/** Chunks claimed mine on this process and not yet recorded: `${org}/${sha}` -> who and when. */
const claimed = new Map<string, { upload: string; at: number }>();
/** Claims remembered at most (~150 bytes each); past it the oldest go, and their chunks may be stored twice. */
const CLAIMED_MAX = 200_000;

/**
 * Whether another live upload on this process was answered mine for this
 * chunk; if not, it is now this upload's (an upload's own claim keeps its
 * first time, as its pending row did).
 */
function claimedByAnother(orgId: string, sha: string, upload: string, now: number): boolean {
  const k = `${orgId}/${sha}`;
  const c = claimed.get(k);
  if (c && now - c.at < PENDING_TAKEOVER_MS) return c.upload !== upload;
  claimed.delete(k);
  claimed.set(k, { upload, at: now });
  // Oldest first: the map is in claim order.
  for (const key of claimed.keys()) {
    if (claimed.size <= CLAIMED_MAX) break;
    claimed.delete(key);
  }
  return false;
}

/** Tests: forget every claim this process remembers. */
export function resetClaimed(): void {
  claimed.clear();
}

/** Refs per INSERT of a report: each new chunk's PK check reads a cold index page, so one statement of a 512-ref report could pass CATALOG_CALL_MS. */
const STORED_STATEMENT_MAX = 128;
/** Connections the report writers may hold of the catalog's CATALOG_DB_MAX (6): the rest are the claims'. */
const REPORT_WRITERS = 2;
/** Chunks waiting to be recorded in this process at most: past it a report's chunks are stored unrecorded, as ever. */
const REPORT_QUEUE_MAX = 200_000;
/** Failed writes of a batch before its chunks are dropped. */
const REPORT_TRIES = 3;
const REPORT_FAIL_PAUSE_MS = 200;
/**
 * Whether this host may report for this volume, read on the catalog's connections
 * (never the request pool); throws ChunkRefused if not. False: no answer in time,
 * so the report is not taken, as a report past its budget never was.
 */
async function standsToReport(orgId: string, s: ChunkServes): Promise<boolean> {
  const rows = await catalogCall<Array<{ org: string; format: number; served: boolean }> | null>(null, async (_tx, send) => (await send([standingSql(s)]))[0], { callMs: CATALOG_CALL_MS });
  if (!rows) return false;
  judgeServed(orgId, rows);
  return true;
}

/**
 * Record a batch of queued reports in one INSERT into the refs table: the
 * first report of a chunk wins. A chunk already recorded is left alone (DO
 * NOTHING): the DO UPDATE ... WHERE pending this replaced locked every row it
 * found, a heap write (and after a checkpoint a full page) per chunk two
 * writers reported, to resolve pending rows nothing writes any more.
 */
async function writeReports(orgId: string, batch: Array<{ upload: string; ref: ChunkRef }>): Promise<boolean> {
  const part = [...batch].sort((a, b) => (a.ref.sha < b.ref.sha ? -1 : 1));
  const arr = <K extends keyof ChunkRef>(k: K) => `{${part.map((e) => e.ref[k]).join(',')}}`;
  const n = await catalogCall<number | null>(null, async (_tx, send) => {
    const [rows] = await send([dsql`
      INSERT INTO volume_chunk_refs (org_id, sha, pack_sha, frame_off, frame_stored, frame_raw, frame_at, raw_len)
      SELECT ${orgId}, decode(s, 'hex'), decode(pack, 'hex'), off, stored, fr, at, raw
        FROM unnest(${arr('sha')}::text[], ${arr('pack')}::text[], ${arr('off')}::bigint[], ${arr('stored')}::int[],
                    ${arr('frameRaw')}::int[], ${arr('at')}::int[], ${arr('raw')}::int[]) AS v(s, pack, off, stored, fr, at, raw)
       ORDER BY s
      ON CONFLICT (org_id, sha) DO NOTHING
      RETURNING 1`]);
    return (rows as unknown as unknown[]).length;
  }, { callMs: CATALOG_CALL_MS });
  if (n == null) return false;
  count({ recorded: n, already: part.length - n });
  return true;
}

const reports = new ReportQueue<ChunkRef>({
  max: REPORT_QUEUE_MAX, writers: REPORT_WRITERS, batch: STORED_STATEMENT_MAX, tries: REPORT_TRIES, failPauseMs: REPORT_FAIL_PAUSE_MS,
  write: writeReports,
  dropped: (n) => count({ unrecorded: n }),
});

/** A graceful stop, and tests: resolves once the queue is written (true), or at the deadline (false). */
export function chunkReportsDrained(timeoutMs?: number): Promise<boolean> {
  return reports.drained(timeoutMs);
}

/** A hook: a chunk the catalog records whatever pack holds it (volimg.IsCatalogHook: first byte below 4). */
export const isCatalogHook = (sha: string): boolean => sha.charCodeAt(0) === 48 /* 0 */ && sha.charCodeAt(1) < 52 /* 4 */;

/**
 * The refs of a report the catalog records (volimg.CatalogKeep): every hook,
 * and the first ref of each pack (its anchor: a pack's refs come in the order
 * its chunks were written, and a writer deduplicating a run of them asks
 * about the chunk where the next pack starts). A host that reports every ref
 * (one older than the sample) is held to the same rows.
 */
export function catalogKeep(refs: ChunkRef[]): ChunkRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const anchor = !seen.has(r.pack);
    seen.add(r.pack);
    return anchor || isCatalogHook(r.sha);
  });
}

/**
 * Take note of where an upload stored chunks: they are recorded behind this
 * call, and the first report of a chunk wins. A chunk the refs table's filter
 * holds that no claim on this process answered mine is in that table already
 * (or the writer was never told it is) and is not written; a chunk answered
 * mine is. The legacy table's filter has no say: a chunk only it holds is
 * written to the refs table, which outlives it. Returns how many chunks were
 * queued.
 */
export async function chunksStored(orgId: string, upload: string, refs: ChunkRef[], opts: { serves?: ChunkServes } = {}): Promise<number> {
  if (opts.serves && !(await standsToReport(orgId, opts.serves))) {
    count({ reports: 1, refs: refs.length, unrecorded: refs.length });
    return 0;
  }
  if (!refs.length) return 0;
  const byS = new Map<string, ChunkRef>();
  for (const r of catalogKeep(refs)) byS.set(r.sha, r);
  const list = [...byS.values()];
  const hits = chunkFilter.probable(orgId, list.map((r) => r.sha));
  const fresh = list.filter((r) => !hits?.has(r.sha) || claimed.has(`${orgId}/${r.sha}`));
  const { accepted, duplicate, rejected } = reports.add(orgId, upload, fresh);
  if (accepted) chunkFilter.stored(orgId, fresh.map((r) => r.sha));
  for (const r of fresh) claimed.delete(`${orgId}/${r.sha}`);
  count({ reports: 1, refs: list.length, already: list.length - fresh.length + duplicate, unrecorded: rejected });
  return accepted;
}

/**
 * The copy of the legacy table's sample (vol/chunkCatalogCopy.ts) holds this
 * lock over each batch, and forgetPacks holds it shared while the legacy table
 * is there: a batch that read a pack's legacy rows before the sweep deleted
 * them commits before forgetPacks deletes the pack's refs rows, which then
 * include the copies. Without it the copies would outlive the pack (a stale
 * hint: the writer it sends there finds the pack gone, never data).
 */
export const CATALOG_COPY_LOCK = 'vol-chunk-catalog-copy';

/** The sweep deleted these packs for good: their rows name nothing. */
export async function forgetPacks(orgId: string, packs: string[]): Promise<number> {
  if (!packs.length) return 0;
  const hex = textArray(packs);
  const dropped = await withLegacy((withOld) => db.transaction(async (tx) => {
    if (withOld) await tx.execute(dsql`SELECT pg_advisory_xact_lock_shared(hashtext(${CATALOG_COPY_LOCK}))`);
    const old = withOld ? await tx.delete(volumeChunks).where(and(eq(volumeChunks.orgId, orgId), inArray(volumeChunks.packSha, packs))).returning({ sha: volumeChunks.sha }) : [];
    const fresh = await tx.execute(dsql`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}
      AND pack_sha = ANY(ARRAY(SELECT decode(p, 'hex') FROM unnest(${hex}::text[]) p)) RETURNING encode(sha, 'hex') AS sha`) as unknown as Array<{ sha: string }>;
    return [...old.map((r) => r.sha), ...fresh.map((r) => r.sha)];
  }));
  chunkFilter.forgot(orgId, dropped);
  legacyFilter.forgot(orgId, dropped);
  return dropped.length;
}

/** Legacy claims nobody reported stored within PENDING_REAP_MS: their uploads died. The refs table has none. */
export async function reapPendingChunks(now = Date.now()): Promise<number> {
  return withLegacy(async (withOld) => {
    if (!withOld) return 0;
    const rows = await db.delete(volumeChunks).where(and(eq(volumeChunks.state, 'pending'), lt(volumeChunks.updatedAt, new Date(now - PENDING_REAP_MS))))
      .returning({ sha: volumeChunks.sha });
    return rows.length;
  });
}
