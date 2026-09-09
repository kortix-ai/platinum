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
import { loadConfig, cfgString, billingSinks, K, CUTOVER_ACTOR_PREFIX, BILLING_CONFIG_LOCK } from './config';
import { closeOpenSegments } from './billingSegmentWriter';
import { lit } from './billingAccumulator';

/**
 * The boundary as a bare string, comparable across the two encodings this repo
 * writes: drizzle binds the parameter as text so `value #>> '{}'` extracts it
 * bare, while postgres.js JSON-encodes the string a second time and the
 * extraction still carries its quotes. Unset and absent are both ''.
 */
function boundaryLiteral(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s).trim();
}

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
  // FLEET READINESS, and it must rest on evidence that CANNOT BE ERASED.
  // See uncoveredMeteredRows below for why the obvious signal is not enough.
  const gap = await uncoveredMeteredRows(ex);
  if (gap.count > 0) {
    out.push({ code: 'writer_not_upgraded', detail: `${gap.count} metered row(s) in the readiness window have no segment covering them (newest ${gap.newest}); a control plane that does not write segments is still settling, and once the boundary is set its rows would be counted by neither representation. Finish the rollout and drain older processes, then re-check` });
  }

  // The mutable stamp, kept only for what it can still see: a settlement so
  // recent that nothing has overwritten it yet. Never a substitute for the
  // check above -- reported separately so the two are not confused.
  const [stale] = await ex.execute(sql`
    SELECT count(*)::int AS n, max(updated_at)::text AS newest
      FROM sandbox_billing_watermark
     WHERE updated_at > now() - interval '5 minutes'
       AND (seg_writer_at IS NULL OR updated_at > seg_writer_at + interval '5 seconds')`) as any[];
  if (Number(stale?.n ?? 0) > 0) {
    out.push({ code: 'writer_stamp_missing', detail: `${stale.n} watermark(s) were settled in the last 5 minutes without the segment-writer stamp (newest ${stale.newest})` });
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

/**
 * Metered rows with no segment covering them: durable proof that a control plane
 * which does not write segments is still settling.
 *
 * WHY NOT THE OBVIOUS SIGNAL. `sandbox_billing_watermark.seg_writer_at` is
 * stamped by every settlement that writes segments, so a missing stamp looks
 * like the answer. It is not, in two ways that both hide precisely the case it
 * exists to catch:
 *
 *   OVERWRITTEN. It is one mutable column on a row rewritten by every
 *   settlement. An older process flushes a stop at T and leaves the stamp
 *   behind; the sampler settles that same sandbox at T+60s and stamps it. The
 *   evidence is gone after ONE CYCLE, so a 30-minute window is fiction -- real
 *   retention is about a minute, and on a busy fleet essentially every
 *   old-writer settlement is erased before anyone looks.
 *
 *   EXCLUDED. Scoping to `finalized_at IS NULL` drops the terminal flush
 *   entirely, and the delete path is the one MOST likely to run somewhere other
 *   than the sampler leader. An older process deleting sandboxes would be
 *   invisible by construction.
 *
 * `billing_events` is append-only: nothing rewrites a row and a delete does not
 * remove one. In `dual` every settlement writes rows AND a segment spanning the
 * instant those rows carry, so an uptime row with no segment covering its own
 * `ts` is evidence that outlives both problems.
 *
 * `sandboxIds` scopes the check; the cutover uses it unscoped, and tests use it
 * to assert on their OWN evidence rather than on a fleet-wide count that other
 * activity could satisfy.
 */
export async function uncoveredMeteredRows(
  ex: { execute: (q: any) => Promise<any> } = db,
  opts: { sandboxIds?: readonly string[] } = {},
): Promise<{ count: number; newest: string | null }> {
  // An inlined, VALIDATED IN list rather than `= ANY(${ids})`: drizzle binds a JS
  // array as a single text parameter, which Postgres then rejects as a malformed
  // array literal. Same reason and same `lit()` the segment writer uses.
  const scope = opts.sandboxIds && opts.sandboxIds.length > 0
    ? sql` AND be.sandbox_id IN (${sql.raw(opts.sandboxIds.map(lit).join(','))})`
    : sql``;
  const [r] = await ex.execute(sql`
    WITH dual_start AS (SELECT min(created_at) AS t FROM billing_usage_segments)
    SELECT count(*)::int AS n, max(be.ts)::text AS newest
      FROM billing_events be, dual_start d
     WHERE be.event_type = 'sandbox.uptime'
       AND be.ts > GREATEST(now() - ${sql.raw(`interval '${Math.round(FLEET_READY_WINDOW_MS / 60000)} minutes'`)}, d.t)${scope}
       AND NOT EXISTS (
         SELECT 1 FROM billing_usage_segments g
          WHERE g.sandbox_id = be.sandbox_id
            AND g.bill_state = CASE WHEN be.size_class = 'storage' THEN 'storage' ELSE 'compute' END
            -- STRICTLY before, and that is the whole discriminator.
            --
            -- A genuine settlement bills a nonzero interval, so its segment's
            -- started_at is always strictly below the ts its rows carry. When
            -- an OLD process settles at T, the next healthy settlement starts
            -- from T -- its segment's started_at is exactly T -- and a
            -- non-strict test would let that later, wider span retroactively
            -- "cover" the orphaned row, hiding the very settlement being looked
            -- for. Measured: with a non-strict test the check reported zero
            -- uncovered rows one cycle after the very settlement it exists to catch.
            AND g.started_at < be.ts
            AND COALESCE(g.ended_at, g.settled_through) >= be.ts)`) as any[];
  return { count: Number(r?.n ?? 0), newest: r?.newest ?? null };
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
  // The boundary the checks above were judged against, so the transaction can
  // tell "already set, and the operator accepted that" from "set by somebody
  // else since". Read from the cache deliberately: it is the same value the
  // blockers used, and comparing it to the row is the whole point.
  const seenBoundary = boundaryLiteral(cfgString(K.COMPACT_READ_FROM));

  const res = await db.transaction(async (tx) => {
    // 0. SERIALIZE AGAINST THE OTHER HALF OF THIS STATE, before reading anything.
    //
    // The blockers above were judged from the config CACHE, which is refreshed on
    // a timer, so two operators (or two retries of one impatient one) both pass
    // the `already_set` check and both run the whole three-step move: the second
    // closes the segments the first opened above its boundary and stamps a
    // boundary below their settled_through, which is precisely the straddle
    // verifyCutover exists to make impossible. The same lock is held by any
    // write to billing.write_mode, so a mode change cannot land between the
    // blocker check and the stamp either -- 'events' plus a boundary is the
    // combination measured reporting 49.8% of true month-to-date usage.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`);
    // AND RE-ASK THE ONE PRECONDITION THAT CAN HAVE CHANGED, from the ROW.
    //
    // Holding the lock is only half of serializing: the loser of the race passed
    // its cached `already_set` check before it ever queued here, so the boundary
    // it finds on arrival is the only honest answer. Compared against what the
    // pre-flight SAW rather than tested for emptiness, so that `force` keeps its
    // meaning -- it accepts the blockers the operator was shown, and a boundary
    // that appeared afterwards is not one of them.
    const [cur] = await tx.execute(sql`
      SELECT value #>> '{}' AS txt FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`) as any[];
    const already = boundaryLiteral(cur?.txt);
    if (already !== seenBoundary) {
      throw new Error(`cutover refused:\n  - [already_set] ${K.COMPACT_READ_FROM} changed while this `
        + `cutover was being prepared (${seenBoundary === '' ? 'unset' : seenBoundary} -> `
        + `${already === '' ? 'unset' : already}); another cutover committed first, and running this `
        + 'one on top of it would close the segments that one opened above ITS boundary and stamp a '
        + 'new boundary below their settled_through -- the straddle verifyCutover exists to prevent');
    }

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
    //
    // ON THE MILLISECOND GRID, and that is not cosmetic. clock_timestamp() is a
    // timestamptz, so it renders at MICROSECOND precision, and the readers
    // compare it at that precision in SQL while every writer reads it through
    // Date.parse and loses the last three digits. A settlement landing inside
    // C's own millisecond then falls on the raw side for the readers and the
    // segment side for the planner: the planner extends a segment across C
    // instead of cutting it, and the seconds below C are billed as raw rows and
    // inside the segment both, permanently. Truncating here is what makes the
    // two comparisons the same comparison. See writerBoundaryMs in
    // billingFinalize, which rescues a boundary an older build stamped off it.
    const [{ c }] = await tx.execute(sql`
      SELECT (date_trunc('milliseconds', clock_timestamp()) + ${sql.raw(`interval '${Math.round(BOUNDARY_LEAD_MS / 1000)} seconds'`)})::text AS c`) as any[];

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
