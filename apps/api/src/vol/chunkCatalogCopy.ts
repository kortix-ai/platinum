// The copy of the legacy chunk catalog's sample into the refs table
// (vol/chunks.ts, docs/internal/chunk-catalog-refs.md).
//
// volume_chunks holds a row per chunk for everything stored before the
// catalog kept a sample (2026-11-22). Its sample is what a writer that asks
// the sampled catalog needs (vol/chunks.ts catalogKeep): the hooks (a sha below
// 04) and each pack's anchor. A legacy pack's anchor is the chunk it was
// written with first, the row of the pack with the lowest frame offset and
// place in its frame, and that is the row copied. This job copies them, a
// range of heap pages at a time, so the legacy table can be retired whole (a
// rename, then a DROP: no row is deleted, so no WAL beyond the catalog's) and
// no writer that asks the refs table alone loses a hint it would have found.
//
// Each batch is one transaction: it takes CATALOG_COPY_LOCK (forgetPacks
// holds it shared, so a pack the sweep deletes loses its copies too), reads
// the cursor row, copies its page range ON CONFLICT DO NOTHING (a row a report
// recorded first wins) and moves the cursor, so a stop at any point loses
// nothing and a second process cannot copy the same range. The legacy table
// takes no inserts from this code, so the page count read at the start bounds
// the pass; rows a control plane before this one inserted while both ran sit
// in pages a batch may already have passed, which is why the job waits
// COPY_START_DELAY_MS after the process starts (a blue-green swap is over by
// then). A rollback to that control plane writes the legacy table again: reset
// the cursor (the runbook says how) once this code is back.
//
// The job runs on the volume reapers' client (vol/gc.ts inVolLoopLane), never
// on the request pool, so a stalled batch cannot hold a user request's
// connection. That client cancels any statement unanswered after
// VOL_LOOP_STATEMENT_DEADLINE_MS (10 s, queue wait included), so a batch is
// small: COPY_PAGES pages (2 MB) under a COPY_STATEMENT_MS server timeout, and
// a batch that times out halves the next ones' pages (down to
// COPY_PAGES_MIN). The next batch waits at least COPY_PAUSE_MIN_MS, and four
// times as long as the batch took, so the job holds a fifth of one of the
// client's connections at most. Prod's 6.9 M pages are ~27 k batches: a few
// hours.

import { sql as dsql } from 'drizzle-orm';
import { db } from '../db/client';
import { CATALOG_COPY_LOCK, LEGACY_TABLE, legacyPresent } from './chunks';
import { inVolLoopLane, VOL_LOOP_STATEMENT_DEADLINE_MS } from './gc';

/** Heap pages one batch copies (2 MB). */
export const COPY_PAGES = 256;
/** The fewest pages a batch is cut to after timeouts. */
export const COPY_PAGES_MIN = 16;
const COPY_PAUSE_MIN_MS = 250;
const COPY_PAUSE_FACTOR = 4;
/**
 * One batch's statement_timeout: a range of 256 pages reads in well under a
 * second. Under the lane's client deadline, so the server ends a slow batch
 * (57014, its transaction rolled back) before the client cancels it.
 */
export const COPY_STATEMENT_MS = Math.floor(VOL_LOOP_STATEMENT_DEADLINE_MS / 2);
/** How long after this process starts the job begins (see the header). */
export const COPY_START_DELAY_MS = 30 * 60_000;
/** Between tries while the job has nothing to do (done, the legacy table gone) or is not this process's. */
const COPY_IDLE_MS = 5 * 60_000;
const LOG_EVERY_BATCHES = 200;

export type CopyBatch = { from: number; to: number; pages: number; copied: number; done: boolean } | null;

/**
 * Copy one batch, at most `pages` heap pages; null when there is nothing to
 * copy (the copy is done, or the legacy table is gone).
 */
export async function copyLegacyBatch(pages = COPY_PAGES): Promise<CopyBatch> {
  if (!legacyPresent()) return null;
  return db.transaction(async (tx) => {
    await tx.execute(dsql`SET LOCAL statement_timeout = ${dsql.raw(String(COPY_STATEMENT_MS))}`);
    await tx.execute(dsql`SELECT pg_advisory_xact_lock(hashtext(${CATALOG_COPY_LOCK}))`);
    const [exists] = await tx.execute(dsql`SELECT to_regclass(${LEGACY_TABLE}) IS NOT NULL AS ok`) as unknown as Array<{ ok: boolean }>;
    if (!exists?.ok) return null;
    await tx.execute(dsql`INSERT INTO volume_chunk_copy (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    const [cur] = await tx.execute(dsql`SELECT next_page::float8 AS next, done_at AS "doneAt" FROM volume_chunk_copy WHERE id = 1 FOR UPDATE`) as unknown as Array<{ next: number; doneAt: Date | null }>;
    if (!cur || cur.doneAt) return null;
    const [sz] = await tx.execute(dsql`SELECT (pg_relation_size(${LEGACY_TABLE}::regclass) / current_setting('block_size')::int)::float8 AS n`) as unknown as Array<{ n: number }>;
    const total = Number(sz?.n ?? 0);
    const from = Number(cur.next);
    const to = Math.min(from + pages, total);
    let copied = 0;
    if (to > from) {
      const rows = await tx.execute(dsql`
        INSERT INTO volume_chunk_refs (org_id, sha, pack_sha, frame_off, frame_stored, frame_raw, frame_at, raw_len, created_at)
        SELECT org_id, decode(sha, 'hex'), decode(pack_sha, 'hex'), frame_off, frame_stored, frame_raw, frame_at, raw_len, created_at
          FROM (SELECT l.org_id, l.sha, l.pack_sha, l.frame_off, l.frame_stored, l.frame_raw, l.frame_at, l.raw_len, l.created_at,
                       row_number() OVER (PARTITION BY l.org_id, l.pack_sha ORDER BY l.frame_off, l.frame_at, l.sha) AS n
                  FROM volume_chunks l
                 WHERE l.ctid >= ${`(${from},0)`}::tid AND l.ctid < ${`(${to},0)`}::tid
                   AND l.state = 'stored' AND l.pack_sha IS NOT NULL AND l.frame_off IS NOT NULL AND l.frame_stored IS NOT NULL
                   AND l.frame_raw IS NOT NULL AND l.frame_at IS NOT NULL
                   AND l.sha ~ '^[0-9a-f]{64}$' AND l.pack_sha ~ '^[0-9a-f]{64}$') r
         WHERE sha < '04'
            -- The range's first row of a pack is its anchor unless a row of the pack in
            -- another range came first: one probe of the pack index per pack and range.
            OR (n = 1 AND NOT EXISTS (SELECT 1 FROM volume_chunks e
                  WHERE e.org_id = r.org_id AND e.pack_sha = r.pack_sha AND e.pack_sha IS NOT NULL AND e.state = 'stored'
                    AND e.frame_off IS NOT NULL AND e.frame_at IS NOT NULL
                    AND (e.frame_off, e.frame_at, e.sha) < (r.frame_off, r.frame_at, r.sha)))
         ORDER BY org_id, sha
        ON CONFLICT (org_id, sha) DO NOTHING
        RETURNING 1`) as unknown as unknown[];
      copied = rows.length;
    }
    const done = to >= total;
    await tx.execute(dsql`UPDATE volume_chunk_copy SET next_page = ${to}, copied = copied + ${copied},
      done_at = CASE WHEN ${done}::boolean THEN now() ELSE NULL END WHERE id = 1`);
    return { from, to, pages: total, copied, done };
  });
}

/** One batch on the reapers' client (vol/gc.ts inVolLoopLane): what the job runs. */
export const copyBatchOnLane = (pages = COPY_PAGES): Promise<CopyBatch> => inVolLoopLane(() => copyLegacyBatch(pages));

let started = false;

/** Run the copy behind the process, on the region's leader, until it is done or the legacy table is gone. */
export function startChunkCatalogCopy(isLeader: () => boolean, opts: { startDelayMs?: number } = {}): void {
  if (started) return;
  started = true;
  const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });
  void (async () => {
    await sleep(opts.startDelayMs ?? COPY_START_DELAY_MS);
    let batches = 0, copied = 0, pages = COPY_PAGES;
    for (;;) {
      if (!isLeader()) { await sleep(COPY_IDLE_MS); continue; }
      const t0 = Date.now();
      let b: CopyBatch;
      try {
        b = await copyBatchOnLane(pages);
      } catch (e: any) {
        // A timed-out range is retried smaller; anything else waits.
        if (e?.code === '57014' && pages > COPY_PAGES_MIN) {
          pages = Math.max(COPY_PAGES_MIN, Math.floor(pages / 2));
          console.warn(`[vol] chunk catalog copy: a batch timed out; ${pages} pages a batch from now`);
          await sleep(COPY_PAUSE_MIN_MS);
          continue;
        }
        console.warn(`[vol] chunk catalog copy: ${e?.code ?? ''} ${e?.message ?? e}`);
        await sleep(COPY_IDLE_MS);
        continue;
      }
      if (!b) { await sleep(COPY_IDLE_MS); continue; }
      batches++;
      copied += b.copied;
      if (b.done || batches % LOG_EVERY_BATCHES === 0) {
        console.log(`[vol] chunk catalog copy: ${b.done ? 'done' : 'at'} page ${b.to} of ${b.pages}; ${copied} rows copied in ${batches} batches by this process`);
      }
      if (b.done) { await sleep(COPY_IDLE_MS); continue; }
      await sleep(Math.max(COPY_PAUSE_MIN_MS, COPY_PAUSE_FACTOR * (Date.now() - t0)));
    }
  })();
}
