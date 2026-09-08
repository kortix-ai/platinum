/**
 * Moving the compact-read boundary. The one operation that must be atomic or it
 * bills customers twice.
 *
 * Setting `billing.compact_read_from` (C) flips every usage reader from "raw
 * rows up to here, segments after" at a single instant. The danger is not the
 * config write; it is everything that is ALREADY IN FLIGHT when it happens.
 *
 * A settlement that read the open segments a moment before C, and commits a
 * moment after it, folds seconds whose raw rows carry `ts < C` into a segment
 * whose `settled_through` ends up `>= C`. Both sides then count those seconds:
 * the raw side because the row predates the boundary, the segment side because
 * the segment postdates it. Nothing errors. The customer is simply billed twice
 * in every report from then on.
 *
 * So the cutover does three things in ONE transaction:
 *
 *   1. closes every open segment at its own settled_through, which is by
 *      definition < C, putting every existing segment on the RAW side;
 *   2. bumps every watermark's open_ver, which makes any in-flight settlement
 *      lose its compare-and-swap and retry AFTER the boundary into a fresh
 *      segment;
 *   3. records C.
 *
 * The resulting invariant is checkable, and `verifyCutover` checks it: no
 * segment with settled_through >= C was created before C.
 *
 * This is why `billing.compact_read_from` refuses an ordinary setConfig.
 */

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { loadConfig, cfgString, billingSinks, K, CUTOVER_ACTOR_PREFIX } from './config';
import { closeOpenSegments } from './billingSegmentWriter';

export type CutoverBlocker = { code: string; detail: string };

/**
 * How far back to look for a settlement made by a process without the segment
 * writer. Long enough to span a rolling deploy's drain, short enough that a
 * fleet which finished upgrading an hour ago is not held back by history.
 */
export const FLEET_READY_WINDOW_MS = 30 * 60_000;

/**
 * How far ahead of the cutover commit the boundary is placed, so that every
 * process has picked the new config up before any settlement can reach it.
 * Comfortably more than the config refresh interval, because being early here
 * costs nothing and being late double-counts.
 */
export const BOUNDARY_LEAD_MS = 120_000;

/**
 * Everything that must be true before the boundary may move.
 *
 * Deliberately returns ALL blockers rather than the first: an operator running
 * this at a maintenance window wants the whole list, not one round trip per
 * problem.
 */
export async function cutoverBlockers(ex: { execute: (q: any) => Promise<any> } = db): Promise<CutoverBlocker[]> {
  const out: CutoverBlocker[] = [];
  const sinks = billingSinks();

  // 'dual' and nothing else. From 'events' the segments do not exist to be read;
  // from 'accumulators' the raw rows have already stopped, so there would be no
  // pre-boundary side to fall back to and no way to roll the cutover back.
  if (sinks.mode !== 'dual') {
    out.push({ code: 'mode', detail: `billing.write_mode is '${sinks.mode}'; the cutover requires 'dual' so both representations exist across the boundary and the move stays reversible` });
  }

  if (cfgString(K.COMPACT_READ_FROM)) {
    out.push({ code: 'already_set', detail: `${K.COMPACT_READ_FROM} is already set; moving it forward is a second cutover and is only safe while raw rows are still being written (mode 'dual')` });
  }

  // EVIDENCE THAT THE LEADER RUNS THE NEW WRITER. There is no fleet version
  // registry, so this is a proxy and is stated as one: if sandboxes are live and
  // being metered but nothing has settled into a segment recently, the process
  // holding the sampler lease is not writing segments, and cutting over would
  // point every reader at a table that stops being updated.
  const [live] = await ex.execute(sql`
    SELECT (SELECT count(*) FROM sandboxes WHERE state = 'running' AND deleted_at IS NULL)::int AS running,
           (SELECT max(settled_through) FROM billing_usage_segments)::text AS last_settled,
           (SELECT count(*) FROM billing_usage_segments)::int AS segs`) as any[];
  const running = Number(live?.running ?? 0);
  const lastSettled = live?.last_settled ? Date.parse(live.last_settled) : NaN;
  const staleMs = Number.isFinite(lastSettled) ? Date.now() - lastSettled : Infinity;
  if (running > 0 && staleMs > 5 * 60_000) {
    out.push({ code: 'writer_stale', detail: `${running} sandbox(es) are running but the newest segment settlement is ${Number.isFinite(lastSettled) ? `${Math.round(staleMs / 1000)}s old` : 'absent'}; the process holding the sampler lease is not writing segments` });
  }
  // FLEET READINESS, not "a writer is alive".
  //
  // Recent segments prove the process holding the SAMPLER lease writes them.
  // They prove nothing about the stop and delete flushes, which run on
  // whichever process served the request. That distinction is not academic:
  // the moment the boundary is set, readers ignore raw uptime rows above it, so
  // an older process still settling in 'dual' writes rows that nobody counts
  // while its wallet is still debited. The 'accumulators' gate is too late to
  // catch this -- the damage starts at the cutover.
  //
  // Every settlement that writes segments stamps seg_writer_at on the same
  // compare-and-swap that advances the watermark. A build without the writer
  // advances updated_at and leaves the stamp behind, so a row whose updated_at
  // is newer than its seg_writer_at was last settled by a process that does not
  // write segments.
  const [stale] = await ex.execute(sql`
    SELECT count(*)::int AS n,
           max(updated_at)::text AS newest
      FROM sandbox_billing_watermark
     WHERE finalized_at IS NULL
       AND updated_at > now() - ${sql.raw(`interval '${Math.round(FLEET_READY_WINDOW_MS / 60000)} minutes'`)}
       AND (seg_writer_at IS NULL OR updated_at > seg_writer_at + interval '5 seconds')`) as any[];
  if (Number(stale?.n ?? 0) > 0) {
    out.push({ code: 'writer_not_upgraded', detail: `${stale.n} watermark(s) were last settled by a control plane that does not write segments (newest ${stale.newest}); those settlements would be counted by neither representation once the boundary is set. Finish the rollout and drain older processes, then re-check` });
  }

  if (Number(live?.segs ?? 0) === 0) {
    out.push({ code: 'no_segments', detail: 'no segments have ever been written; run in dual mode long enough to build a parity record before cutting over' });
  }

  // The writer invariants the readers rely on. Any breach means apportionment is
  // already unsound and must be understood before it becomes the only record.
  const [inv] = await ex.execute(sql`
    SELECT
      (SELECT count(*) FROM billing_usage_segments
        WHERE ended_at IS NOT NULL AND ended_at <> settled_through)::int AS misaligned,
      (SELECT count(*) FROM billing_usage_segments
        WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))::int AS over_span,
      (SELECT count(*) FROM (
        SELECT sandbox_id, bill_state FROM billing_usage_segments
         WHERE ended_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1) d)::int AS dup_open`) as any[];
  if (Number(inv?.misaligned ?? 0) > 0) out.push({ code: 'misaligned_close', detail: `${inv.misaligned} segment(s) end somewhere other than their own settled_through` });
  if (Number(inv?.over_span ?? 0) > 0) out.push({ code: 'billed_over_span', detail: `${inv.over_span} segment(s) billed more seconds than they span` });
  if (Number(inv?.dup_open ?? 0) > 0) out.push({ code: 'duplicate_open', detail: `${inv.dup_open} (sandbox, resource) pair(s) have more than one open segment` });

  return out;
}

export type CutoverResult = {
  boundary: string;
  segmentsClosed: number;
  watermarksFenced: number;
};

/**
 * Perform the cutover. All three writes, one transaction, one clock.
 *
 * `now()` is the DATABASE clock and is read inside the transaction, so C is the
 * same instant the closes and the fence are stamped against. A boundary taken
 * from the application clock could sit either side of a concurrent settlement's
 * timestamps, which is the whole class of bug this function exists to avoid.
 */
export async function performCutover(actor: string, opts: { force?: boolean } = {}): Promise<CutoverResult> {
  const blockers = await cutoverBlockers();
  if (blockers.length > 0 && !opts.force) {
    throw new Error('cutover refused:\n' + blockers.map((b) => `  - [${b.code}] ${b.detail}`).join('\n'));
  }

  const res = await db.transaction(async (tx) => {
    // ── ORDER IS THE WHOLE CORRECTNESS ARGUMENT. FENCE, THEN CLOSE, THEN STAMP.
    //
    // 1. FENCE FIRST. This UPDATE takes a row lock on every watermark, so it
    //    BLOCKS behind any settlement that has already won its claim and is
    //    mid-commit, and it invalidates the open_ver of any settlement that read
    //    one earlier and has not claimed yet -- that one's compare-and-swap then
    //    matches zero rows and it writes nothing.
    //
    //    Closing first, as this originally did, is wrong in a way that reads as
    //    safe: `closeOpenSegments` is a single UPDATE, so under READ COMMITTED
    //    its snapshot is taken at statement start and it CANNOT SEE a segment a
    //    concurrent settlement INSERTs afterwards. Reproduced with two
    //    connections: the accumulated segment closed correctly (the statement
    //    blocked on its row lock) while a newly inserted one survived the
    //    cutover entirely, leaving verifyCutover().straddling = 1 and 120 GiB-s
    //    counted by both representations in every report from then on.
    const fenced = await tx.execute(sql`
      UPDATE sandbox_billing_watermark SET open_ver = open_ver + 1, updated_at = now()
       WHERE finalized_at IS NULL
      RETURNING sandbox_id`) as any[];

    // 2. CLOSE SECOND, on a snapshot taken after the fence committed those
    //    writers, so every segment that existed is closed at its own
    //    settled_through -- which is where it last BILLED.
    const segmentsClosed = await closeOpenSegments(tx, 'cutover', { all: true });

    // 3. STAMP LAST, and with clock_timestamp() rather than now().
    //
    //    now() is the TRANSACTION start time, so taking the boundary first --
    //    which is the obvious thing to do -- yields an instant EARLIER than the
    //    settlements this transaction then waited for. A segment that had
    //    absorbed settlements on both sides of that instant would end above the
    //    boundary (counted as a segment) while its earlier settlements' raw rows
    //    sat below it (counted as rows), and the same seconds would be billed
    //    twice, permanently. Read after the close, the boundary is strictly
    //    greater than every settled_through just stamped, which is exactly the
    //    invariant verifyCutover checks.
    // THE BOUNDARY IS SET SLIGHTLY IN THE FUTURE, and that margin is the point.
    //
    // Config propagates to other processes on a refresh tick, so for a short
    // window after this commits some process is still settling with no boundary
    // and would happily extend a segment across it. Placing the boundary beyond
    // that window means every settlement that could still be ignorant of it
    // lands strictly BELOW it -- where the raw rows are authoritative and the
    // segment is excluded -- and by the time the boundary actually arrives,
    // every process knows to cut its segments at it.
    //
    // clock_timestamp(), not now(): now() is the transaction's start time, which
    // is earlier than the settlements this transaction just waited for on the
    // fence, and a boundary below one of those would put its lower half on both
    // sides at once.
    const [{ c }] = await tx.execute(sql`
      SELECT (clock_timestamp() + ${sql.raw(`interval '${Math.round(BOUNDARY_LEAD_MS / 1000)} seconds'`)})::text AS c`) as any[];

    await tx.execute(sql`
      INSERT INTO app_config (key, value, updated_by, updated_at)
      VALUES (${K.COMPACT_READ_FROM}, ${JSON.stringify(c)}::jsonb, ${actor}, now())
      ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);

    return { boundary: String(c), segmentsClosed, watermarksFenced: fenced.length };
  });

  // Other processes pick the boundary up on their next config refresh; this one
  // must not keep serving the pre-cutover answer in the meantime.
  await loadConfig();
  console.log(`[billing] compact-read boundary set to ${res.boundary} by ${actor}: ` +
              `closed ${res.segmentsClosed} open segment(s), fenced ${res.watermarksFenced} watermark(s)`);
  return res;
}

/**
 * The invariant the split rests on, checked after the fact.
 *
 * A segment that counts (settled_through >= C) but was CREATED before C would
 * mean a settlement spanned the boundary and its raw rows are being counted too.
 * Zero is the only acceptable answer, and it is cheap enough to run on a
 * schedule rather than once.
 */
export async function verifyCutover(ex: { execute: (q: any) => Promise<any> } = db): Promise<{ boundary: string | null; straddling: number }> {
  const c = cfgString(K.COMPACT_READ_FROM);
  if (!c) return { boundary: null, straddling: 0 };
  // A segment that COUNTS (settled_through >= C) but STARTED below the boundary
  // absorbed settlements from both sides, and the raw rows for its lower half
  // are being counted too. Zero is the only acceptable answer.
  //
  // The obvious check -- created_at < C -- is NOT sufficient and was the
  // original mistake here. The dangerous segment is created AFTER the cutover,
  // by a stop flush whose endAt was captured before it, and is only pulled
  // across the boundary later when the next settlement extends it. Creation time
  // says nothing about that; the span says everything.
  //
  // `settle_count > 1` is what makes this exact rather than merely suggestive.
  // ONE settlement may legitimately straddle the boundary -- the interval that
  // was open when it arrived -- and the writer isolates that one, closing it
  // immediately so it can never absorb anything else. Its raw row sits above the
  // boundary and is excluded, so it is counted once. A span that crosses the
  // boundary AND absorbed more than one settlement is the real defect.
  const [r] = await ex.execute(sql`
    SELECT count(*)::int AS n FROM billing_usage_segments
     WHERE settled_through >= ${c}::timestamptz
       AND started_at < ${c}::timestamptz
       AND settle_count > 1`) as any[];
  return { boundary: String(c), straddling: Number(r?.n ?? 0) };
}

/** The actor string the config layer requires; see refuseFreeformCutover. */
export const cutoverActor = (who: string): string => `${CUTOVER_ACTOR_PREFIX}${who}`;
