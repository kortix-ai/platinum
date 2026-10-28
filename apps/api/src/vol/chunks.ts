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
// the catalog is answered at once without it: a claim with nothing (every
// chunk is the writer's to store) and a report with nothing recorded. That
// costs dedup on a large commit, never data, and a large backlog saves at the
// speed of S3 instead of at the speed of the catalog's disk.
//
// A claim asks the database only about the chunks this process's filter of
// stored shas holds (vol/chunkFilter.ts): a chunk it does not hold is new and
// is mine without a lookup. Until the org's filter is loaded, every chunk is
// looked up. Reports have their own budget, so an upload whose claims spent
// theirs still records what it stored.

import { and, eq, inArray, lt, sql as dsql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { volumeChunks } from '../db/schema';
import { ChunkFilters, type FilterState } from './chunkFilter';

const HEX = /^[0-9a-f]{64}$/;
/** volimg.MaxChunkRaw, and the frame bounds of volimg.ChunkRef.validate. */
const MAX_CHUNK_RAW = 4 << 20;
const MAX_FRAME_RAW = (256 << 10) + MAX_CHUNK_RAW;
const MAX_STORED = 16 << 20;
/** volimg.catalogClaimMax: chunks per claim or report. */
export const CHUNK_BATCH_MAX = 4096;
/** A pending claim not reported stored for this long is taken over by the next writer that needs the chunk. */
export const PENDING_TAKEOVER_MS = 2 * 60_000;
/** Pending claims older than this are dropped by the GC pass. */
export const PENDING_REAP_MS = 24 * 3_600_000;
/** One catalog call's database time (statement_timeout) and, plus a second, its wall-clock bound. */
export const CATALOG_CALL_MS = 3_000;
/** Catalog time one upload may spend per CATALOG_BUDGET_WINDOW_MS on this process; past it the catalog answers without the database. */
export const CATALOG_UPLOAD_BUDGET_MS = 20_000;
export const CATALOG_BUDGET_WINDOW_MS = 3_600_000;
let uploadBudgetMs = CATALOG_UPLOAD_BUDGET_MS;

/** Tests: the per-upload budget (ms); returns a restore function. */
export function setCatalogUploadBudget(ms: number): () => void {
  const prev = uploadBudgetMs;
  uploadBudgetMs = ms;
  return () => { uploadBudgetMs = prev; };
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
 * Run one catalog call within the upload's budget: under statement_timeout,
 * bounded in wall-clock time too (a wait for a pool connection is not a
 * statement), and charged to the upload. A call that runs out answers
 * `fallback` and spends the rest of the budget, so the upload's next calls
 * answer at once.
 */
async function withinBudget<T>(upload: string, fallback: T, run: (tx: any) => Promise<T>, opts: { callMs?: number } = {}): Promise<T> {
  const t0 = Date.now();
  const left = catalogBudgetLeft(upload, t0);
  if (left <= 0) return fallback;
  const callMs = Math.max(100, Math.min(opts.callMs ?? CATALOG_CALL_MS, left));
  const s = spendOf(upload, t0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((res) => { timer = setTimeout(() => res('late'), callMs + 1_000); });
  const work = db.transaction(async (tx) => {
    await tx.execute(dsql`SET LOCAL statement_timeout = ${dsql.raw(String(callMs))}`);
    return run(tx);
  });
  // The work may still settle after the race is lost; it is bounded by its
  // statement_timeout and rolls back on it.
  work.catch(() => {});
  try {
    const r = await Promise.race([work, late]);
    if (r === 'late') {
      s.ms = uploadBudgetMs;
      return fallback;
    }
    s.ms += Date.now() - t0;
    return r as T;
  } catch (e) {
    if (!isTimeout(e)) throw e;
    s.ms = uploadBudgetMs;
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export const ChunkClaimBody = z.object({
  volumeId: z.string().min(1),
  mountId: z.string().optional(),
  upload: z.string().min(1).max(128),
  chunks: z.array(z.object({ sha: z.string().regex(HEX), raw: z.number().int().min(1).max(MAX_CHUNK_RAW) })).max(CHUNK_BATCH_MAX),
  gone: z.array(z.string().regex(HEX)).max(1024).default([]),
});

export const ChunkRefBody = z.object({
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

export type ChunkRef = z.infer<typeof ChunkRefBody>;
export type ChunkAnswer = { sha: string; state: 'stored' | 'mine' | 'pending'; ref?: ChunkRef };

type Row = typeof volumeChunks.$inferSelect;

function refOf(r: Row): ChunkRef | null {
  if (r.state !== 'stored' || !r.packSha || r.frameOff == null || r.frameStored == null || r.frameRaw == null || r.frameAt == null) return null;
  return { sha: r.sha, pack: r.packSha, off: Number(r.frameOff), stored: r.frameStored, frameRaw: r.frameRaw, at: r.frameAt, raw: r.rawLen };
}

/**
 * The stored shas of the table, by physical page range: the filter's load
 * reads the heap in order (a TID range scan), on the control pool, so it
 * neither walks the PK one cold leaf per row nor takes a request connection.
 * The pool is imported on use, so a unit test's mock of the client need not
 * carry it.
 */
const ctl = async () => (await import('../db/client')).sqlControl;
export const chunkFilter = new ChunkFilters({
  async pages() {
    const sqlControl = await ctl();
    const [r] = await sqlControl<{ n: number }[]>`
      SELECT (pg_relation_size('volume_chunks') / current_setting('block_size')::int)::int AS n`;
    return Number(r?.n ?? 0);
  },
  async scan(orgId, from, to) {
    const sqlControl = await ctl();
    const rows = await sqlControl<{ p: string }[]>`
      SELECT substr(sha, 1, 16) AS p FROM volume_chunks
       WHERE ctid >= ${`(${from},0)`}::tid AND ctid < ${`(${to},0)`}::tid
         AND org_id = ${orgId} AND state = 'stored'`;
    return rows.map((r) => r.p);
  },
});

/** Claims counted since the last catalog line: how many chunks the database was asked about, and what it found. */
const tally = { claims: 0, chunks: 0, probed: 0, stored: 0, pending: 0, unfiltered: 0, since: Date.now() };
const TALLY_EVERY_MS = 60_000;

function count(chunks: number, probed: number, stored: number, pending: number, filter: FilterState | null): void {
  tally.claims++;
  tally.chunks += chunks;
  tally.probed += probed;
  tally.stored += stored;
  tally.pending += pending;
  if (filter !== 'ready') tally.unfiltered++;
  const now = Date.now();
  if (now - tally.since < TALLY_EVERY_MS) return;
  console.log(`[vol] catalog: ${tally.claims} claims of ${tally.chunks} chunks in ${Math.round((now - tally.since) / 1000)}s: ` +
    `${tally.probed} looked up, ${tally.stored} stored, ${tally.pending} pending; ${tally.unfiltered} claims before the filter loaded`);
  Object.assign(tally, { claims: 0, chunks: 0, probed: 0, stored: 0, pending: 0, unfiltered: 0, since: now });
}

/**
 * Claim chunks for an upload: rows naming a gone pack are dropped, and every
 * chunk is answered. Only the chunks the org's filter holds are looked up
 * (all of them until it is loaded); the rest are new, so mine. Nothing is
 * written but the gone rows' delete.
 */
export async function claimChunks(orgId: string, upload: string, chunks: Array<{ sha: string; raw: number }>, gone: string[], opts: { callMs?: number } = {}): Promise<ChunkAnswer[]> {
  const goneSet = [...new Set(gone)];
  if (!chunks.length && !goneSet.length) return [];
  const byS = new Map<string, number>();
  for (const c of chunks) byS.set(c.sha, c.raw);
  const shas = [...byS.keys()].sort();
  const hits = chunkFilter.probable(orgId, shas);
  const probe = hits ? shas.filter((s) => hits.has(s)) : shas;
  const stale = Date.now() - PENDING_TAKEOVER_MS;
  // Out of budget (or out of time): nothing is answered, so every chunk is
  // the writer's to store. A hint lost, never data.
  const rows = !goneSet.length && !probe.length ? [] : await withinBudget<Row[] | null>(upload, null, async (tx) => {
    if (goneSet.length) {
      const dropped = await tx.delete(volumeChunks)
        .where(and(eq(volumeChunks.orgId, orgId), eq(volumeChunks.state, 'stored'), inArray(volumeChunks.packSha, goneSet)))
        .returning({ sha: volumeChunks.sha });
      chunkFilter.forgot(orgId, dropped.map((r: { sha: string }) => r.sha));
    }
    if (!probe.length) return [];
    return tx.select().from(volumeChunks).where(and(eq(volumeChunks.orgId, orgId), inArray(volumeChunks.sha, probe)));
  }, opts);
  if (!rows) return [];
  const found = new Map(rows.map((r) => [r.sha, r]));
  const out: ChunkAnswer[] = [];
  let stored = 0, pending = 0;
  for (const s of shas) {
    const r = found.get(s);
    const ref = r && refOf(r);
    if (!r) out.push({ sha: s, state: 'mine' });
    else if (ref) {
      // A stored row of another length is not this chunk: the writer stores
      // its own copy (left out = mine) and its report does not replace the row.
      if (ref.raw === byS.get(s)) { out.push({ sha: s, state: 'stored', ref }); stored++; }
    } else if (r.state === 'pending' && r.owner !== upload && r.updatedAt.getTime() >= stale) {
      // Another upload claimed it under an earlier control plane and is
      // storing it now: the writer waits for its report.
      out.push({ sha: s, state: 'pending' });
      pending++;
    } else if (r.state === 'pending') {
      // Its own claim, or a stale one: the writer stores it, and its report
      // resolves the row.
      out.push({ sha: s, state: 'mine' });
    }
  }
  count(shas.length, probe.length, stored, pending, chunkFilter.state(orgId));
  return out;
}

/**
 * Record where an upload stored chunks. The first report wins: a row already
 * stored keeps its location; a pending one (this upload's, or another's that
 * this writer gave up waiting for) takes this one; a missing one is inserted.
 */
export async function chunksStored(orgId: string, upload: string, refs: ChunkRef[], opts: { callMs?: number } = {}): Promise<number> {
  if (!refs.length) return 0;
  const byS = new Map<string, ChunkRef>();
  for (const r of refs) byS.set(r.sha, r);
  const list = [...byS.values()].sort((a, b) => (a.sha < b.sha ? -1 : 1));
  const arr = <K extends keyof ChunkRef>(k: K) => `{${list.map((r) => r[k]).join(',')}}`;
  // Out of budget: not recorded. Later commits lose this dedup; the chunks
  // are stored all the same. Reports spend their own budget, not the claims'.
  return withinBudget(`stored:${upload}`, 0, async (tx) => {
    const rows = await tx.execute(dsql`
      INSERT INTO volume_chunks AS c (org_id, sha, state, owner, raw_len, pack_sha, frame_off, frame_stored, frame_raw, frame_at, updated_at)
      SELECT ${orgId}, s, 'stored', ${upload}, raw, pack, off, stored, fr, at, now()
        FROM unnest(${arr('sha')}::text[], ${arr('pack')}::text[], ${arr('off')}::bigint[], ${arr('stored')}::int[],
                    ${arr('frameRaw')}::int[], ${arr('at')}::int[], ${arr('raw')}::int[]) AS v(s, pack, off, stored, fr, at, raw)
       ORDER BY s
      ON CONFLICT (org_id, sha) DO UPDATE
         SET state = 'stored', owner = EXCLUDED.owner, raw_len = EXCLUDED.raw_len, pack_sha = EXCLUDED.pack_sha,
             frame_off = EXCLUDED.frame_off, frame_stored = EXCLUDED.frame_stored, frame_raw = EXCLUDED.frame_raw,
             frame_at = EXCLUDED.frame_at, updated_at = now()
       WHERE c.state = 'pending'
      RETURNING 1`);
    chunkFilter.stored(orgId, list.map((r) => r.sha));
    return (rows as unknown as unknown[]).length;
  }, opts);
}

/** The sweep deleted these packs for good: their rows name nothing. */
export async function forgetPacks(orgId: string, packs: string[]): Promise<number> {
  if (!packs.length) return 0;
  const rows = await db.delete(volumeChunks).where(and(eq(volumeChunks.orgId, orgId), inArray(volumeChunks.packSha, packs))).returning({ sha: volumeChunks.sha });
  chunkFilter.forgot(orgId, rows.map((r) => r.sha));
  return rows.length;
}

/** Claims nobody reported stored within PENDING_REAP_MS: their uploads died. */
export async function reapPendingChunks(now = Date.now()): Promise<number> {
  const rows = await db.delete(volumeChunks).where(and(eq(volumeChunks.state, 'pending'), lt(volumeChunks.updatedAt, new Date(now - PENDING_REAP_MS))))
    .returning({ sha: volumeChunks.sha });
  return rows.length;
}
