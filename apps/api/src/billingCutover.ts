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
import { billingReadDb } from './billingReadDb';
import { fenceArmed } from './accumulatorsReadiness';
import { loadConfig, cfgString, billingSinks, K, CUTOVER_ACTOR_PREFIX, BILLING_CONFIG_LOCK,
         lockBillingConfig, WRITER_FENCE_WINDOW_MS } from './config';
import { closeOpenSegments } from './billingSegmentWriter';
import { lit } from './billingAccumulator';
import { reconcileSegments, reconcileSummary, segmentInvariants, SEGMENT_PARITY_PERIODS,
         type ReconcileSummary, type SegmentInvariant } from './billingReconcile';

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
 * How many (org, period) parity rows the cutover gate asks for.
 *
 * It only ever needs to know whether the number is zero, so this is a cap on how
 * much detail an operator is handed, not on the judgement: the count of rows
 * returned is compared against the cap and reported as truncated when it is hit,
 * so "200 orgs disagree" is never rendered as "200 orgs disagree, and that is
 * all of them". The scan itself is bounded by SEGMENT_PARITY_PERIODS.
 */
export const SEGMENT_PARITY_LIMIT = 200;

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

  // THE ONE SIGNAL THAT IS NOT A PROXY.
  //
  // Both checks above infer an incompatible writer from what it LEFT BEHIND, so
  // both can only see a writer that produced raw rows. In 'accumulators' it does
  // not: it writes no row (the mode says not to) and no segment (it cannot), so
  // uncoveredMeteredRows has nothing to count and the gap it exists to find is
  // invisible. A fence hit is the settlement itself, refused by the database and
  // recorded with the offender's own identity — see
  // trg_billing_refuse_unstamped_settlement (migration 0082).
  //
  // It blocks the boundary MOVE as well as the accumulators transition (which
  // refuseUnreadableWriteMode refuses on the same evidence) because reaching a
  // second cutover with such a process still live means the first one's rollback
  // window is the only thing that has been protecting the money.
  const fence = await writerFenceHits(ex);
  if (fence.count > 0) {
    out.push({ code: 'writer_fenced', detail:
      `${fence.count} settlement(s) in the last ${Math.round(WRITER_FENCE_WINDOW_MS / 60_000)} minutes were `
      + `REFUSED by the database fence (newest ${fence.newest}) — a control plane that advances the watermark `
      + `without writing a segment is live and settling, from ${fence.who}. The intervals themselves are safe `
      + `(a fenced settlement writes nothing and leaves the watermark open, so the next compatible settlement `
      + `bills them in full), but the process is not: drain or upgrade it, then re-check once `
      + `${Math.round(WRITER_FENCE_WINDOW_MS / 60_000)} minutes have passed with no further hits. `
      + `SELECT application, client_addr, backend_pid, count(*) FROM billing_writer_fence_hits `
      + `WHERE refused_at > now() - interval '${Math.round(WRITER_FENCE_WINDOW_MS / 60_000)} minutes' GROUP BY 1,2,3;` });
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

  // AND FINALLY: DO THE TWO REPRESENTATIONS SAY THE SAME THING?
  //
  // Every check above is STRUCTURAL — the writer is running, its invariants
  // hold, segments exist. None of them compares a segment against the rows it
  // was folded from, and that is the only question the cutover actually turns
  // on: after the boundary the raw rows stop being read, so a quantity the
  // segments got wrong becomes the only quantity there is, permanently and
  // silently. reconcileSegments is the check that answers it, its own header
  // calls itself THE CUTOVER GATE, and until now nothing outside a test ever
  // called it — so an operator could pass every pre-flight and cut over with
  // the two representations disagreeing.
  //
  // Parity is an EXACT equality while dual-write is on, not a tolerance: the
  // segment quantities are folded from the very rows the same transaction
  // inserts, never re-metered from the shape. Any difference at all is a bug in
  // the fold, and it is the one finding that must stop the move outright.
  //
  // Bounded to SEGMENT_PARITY_PERIODS accrual months on BOTH sides, because
  // this is a pre-flight an operator runs at a maintenance window and the raw
  // side reads the largest table in the database — see reconcileSegments. The
  // window is stated in the blocker text rather than implied, so nobody reads a
  // clean pre-flight as a statement about a period it never looked at.
  //
  // Only the PARITY findings are read here. reconcileSegments also returns the
  // segment invariants, and the three above already report those under their own
  // codes — deliberately, because a blocker list is what an operator acts on one
  // line at a time, and one invariant reported twice under two names costs more
  // than the ~3 ms the second query takes.
  const parity = await reconcileSegments(ex, { limit: SEGMENT_PARITY_LIMIT, sincePeriods: SEGMENT_PARITY_PERIODS });
  if (parity.findings.length > 0) {
    const shown = parity.findings.slice(0, 3)
      .map((f) => `${f.orgId} ${f.periodStart}: ${f.detail}`).join('; ');
    out.push({ code: 'segment_drift', detail:
      `${parity.findings.length}${parity.truncated ? '+' : ''} (org, period) pair(s) where the segments and the `
      + `raw rows disagree, over ${parity.checked} pair(s) compared since ${parity.windowStart ?? 'the first segment'} `
      + `(${parity.periodsScanned} accrual month(s)) — ${shown}. `
      + `Parity is exact by construction while both are written, so this is a fold bug, not rounding. `
      + `Cutting over now makes the wrong number the only number: the raw rows stop being read and nothing can `
      + `ever compare against them again` });
  }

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
 *
 * `notBefore` raises the lower bound, and after the cutover it is what makes the
 * count MEAN something different. Before the boundary an uncovered row is a
 * readiness problem but the money is still right: raw rows are authoritative
 * below C, so the row is counted. Above C nothing reads it and nothing reads a
 * segment that was never written, so the same row is usage that is metered,
 * billed to nobody, and invisible in every report — while the wallet is still
 * debited from the accumulator. Passing C here is what separates the two.
 */
export async function uncoveredMeteredRows(
  ex: { execute: (q: any) => Promise<any> } = db,
  opts: { sandboxIds?: readonly string[]; notBefore?: Date } = {},
): Promise<{ count: number; newest: string | null }> {
  // An inlined, VALIDATED IN list rather than `= ANY(${ids})`: drizzle binds a JS
  // array as a single text parameter, which Postgres then rejects as a malformed
  // array literal. Same reason and same `lit()` the segment writer uses.
  const scope = opts.sandboxIds && opts.sandboxIds.length > 0
    ? sql` AND be.sandbox_id IN (${sql.raw(opts.sandboxIds.map(lit).join(','))})`
    : sql``;
  // A floor of '-infinity' rather than a branch, so the plan an operator reads
  // in EXPLAIN is the same plan the sentinel runs, and there is no second SQL
  // shape to keep in step.
  const floor = opts.notBefore ? opts.notBefore.toISOString() : '-infinity';
  // THREE BOUNDS, NOT ONE GREATEST. They select the same rows (a NULL dual start
  // -- no segment yet -- bounds nothing, as GREATEST would have ignored it), but
  // the planner cannot see through a GREATEST over the CTE's column: it
  // estimated ~1M rows for a 30-minute window and chose a merge anti join that
  // seq-scanned and SORTED all of billing_usage_segments, on every 60 s tick
  // (prod 2026-10-28: 6.4M rows, 6 GB, cancelled at the 30 s statement timeout
  // every time, so the sentinel had not completed a scan in days). Separate,
  // the window is an index range on ts with one segment probe per row.
  // min(created_at) is served by billing_usage_segments_created_at_idx
  // (migrations/2026-10-28-billing-usage-segments-time-indexes.sql).
  const [r] = await ex.execute(sql`
    WITH dual_start AS (SELECT min(created_at) AS t FROM billing_usage_segments)
    SELECT count(*)::int AS n, max(be.ts)::text AS newest
      FROM billing_events be, dual_start d
     WHERE be.event_type = 'sandbox.uptime'
       AND be.ts > now() - ${sql.raw(`interval '${Math.round(FLEET_READY_WINDOW_MS / 60000)} minutes'`)}
       AND be.ts > COALESCE(d.t, '-infinity')
       AND be.ts > ${floor}::timestamptz${scope}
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

/**
 * Settlements the DATABASE refused, inside the readiness window.
 *
 * The only check in this file that does not infer a writer from its leavings.
 * `trg_billing_refuse_unstamped_settlement` fires on the watermark UPDATE itself
 * — before the row is written and whatever else the settlement did or did not
 * write — so it sees the one writer every other check here is blind to: a build
 * in 'accumulators' that has no segment writer, produces no raw row, and would
 * otherwise advance a watermark and debit a wallet with the interval recorded
 * nowhere at all.
 *
 * `who` is what an operator acts on. application_name is set by the app pool and
 * not by psql, and a NULL client_addr means the connection came over a unix
 * socket, i.e. from the database host itself — both are the tell for which box
 * to drain.
 *
 * `sandboxIds` scopes it, for the same reason uncoveredMeteredRows takes one:
 * this table is fleet-wide, and a test must be able to assert on its OWN
 * evidence rather than on a count any sibling suite could satisfy.
 */
export async function writerFenceHits(
  ex: { execute: (q: any) => Promise<any> } = db,
  opts: { sandboxIds?: readonly string[]; windowMs?: number } = {},
): Promise<{ count: number; newest: string | null; who: string }> {
  const windowMin = Math.round((opts.windowMs ?? WRITER_FENCE_WINDOW_MS) / 60_000);
  // Inlined, VALIDATED ids — drizzle binds a JS array as one text parameter,
  // which Postgres rejects as a malformed array literal. Same lit() the segment
  // writer, performCutover and uncoveredMeteredRows use.
  const scope = opts.sandboxIds && opts.sandboxIds.length > 0
    ? sql` AND sandbox_id IN (${sql.raw(opts.sandboxIds.map(lit).join(','))})`
    : sql``;
  const [r] = await ex.execute(sql`
    SELECT count(*)::int AS n, max(refused_at)::text AS newest,
           string_agg(DISTINCT coalesce(application, '?') || ' @ '
             || coalesce(host(client_addr::inet), 'unix-socket'), ', ') AS who
      FROM billing_writer_fence_hits
     WHERE refused_at > now() - ${sql.raw(`interval '${windowMin} minutes'`)}${scope}
  `) as any[];
  return { count: Number(r?.n ?? 0), newest: r?.newest ?? null, who: String(r?.who ?? 'an unnamed process') };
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
    const now = (await lockBillingConfig(tx))!;

    // THE MODE IS RE-READ HERE, not trusted from the pre-flight.
    //
    // The lock prevents two writers INTERLEAVING; it does not prevent one
    // ORDERING ahead of the other. A switch to 'events' can take the lock first,
    // commit, and release -- and this transaction then takes the lock, finds the
    // boundary exactly where the pre-flight saw it, and stamps a boundary onto a
    // fleet that has stopped writing segments. Readers would then count raw rows
    // only below the boundary and segments only above it, and nothing would be
    // writing the segments: usage above it counted by neither side, wallets
    // still debited. That is the same 49.8%-of-true state the mode refusal
    // exists to prevent, reached from the other direction.
    //
    // The comment that used to sit here claimed the lock already made this
    // impossible. It did not, and saying so was worse than not saying it.
    if (now.mode !== 'dual') {
      throw new Error(
        `cutover refused: billing.write_mode is '${now.mode}' as of this transaction, not 'dual'. `
        + 'The pre-flight judged the mode from a cached value and a change committed before this '
        + 'transaction took the lock. Cutting over now would set a boundary that readers honour while '
        + 'nothing writes the segments above it.',
      );
    }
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
export async function verifyCutover(
  ex: { execute: (q: any) => Promise<any> } = db,
  opts: { recentHours?: number } = {},
): Promise<{ boundary: string | null; straddling: number }> {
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
  // recentHours: only segments that can still change (open, or closed within
  // the window), for the same reason as segmentInvariants' window. A closed
  // segment is never updated again, so a NEW straddler is always one of those.
  const recent = opts.recentHours === undefined
    ? sql``
    : sql` AND (ended_at IS NULL OR ended_at >= now() - make_interval(hours => ${opts.recentHours}))`;
  const [r] = await ex.execute(sql`
    SELECT count(*)::int AS n FROM billing_usage_segments
     WHERE settled_through >= ${c}::timestamptz
       AND started_at < ${c}::timestamptz
       AND settle_count > 1${recent}`) as any[];
  return { boundary: String(c), straddling: Number(r?.n ?? 0) };
}

/** The actor string the config layer requires; see refuseFreeformCutover. */
export const cutoverActor = (who: string): string => `${CUTOVER_ACTOR_PREFIX}${who}`;

// ── the sentinel: what watches AFTER the boundary is set ────────────────────
//
// The pre-flight is honest about its own limit and the internal doc states it:
// fleet readiness is EVIDENCE, NOT PROOF. It can only see control planes that
// actually settled something inside the readiness window. A process that is up,
// old and idle during the pre-flight is invisible to it — and there is nothing
// clever to add, because there is no fleet version registry to ask.
//
// So the failure it cannot prevent is a real one, and it is silent: that old
// process picks up work AFTER the boundary is stamped and settles a sandbox.
// It writes raw uptime rows with `ts > C` and no segment, because it has no
// segment writer. Above C no reader looks at raw rows, and there is no segment
// to look at instead, so that usage is counted by NEITHER representation — while
// the accumulator keeps debiting the wallet for it. Every dashboard is short,
// every spend limit is under-counted, the invoice is wrong, and nothing anywhere
// errors.
//
// Until now nothing would ever notice: `uncoveredMeteredRows` and
// `verifyCutover` exist and are correct, and both run exactly when a human types
// the command. This runs them on a schedule instead, on the leader, only while a
// boundary is set, and publishes the answer as gauges and alerts.
//
// BOUNDED BY CONSTRUCTION, because it runs on the 60s billing cadence. Measured
// against a fleet-shaped fixture (700 sandboxes, 60s cadence, 3.02M uptime rows,
// 1,400 segments):
//   • uncovered rows — `billing_events` over the LAST 30 MINUTES and above C.
//     Index Scan on billing_ts_idx, 21,000 rows examined, 575 buffers, 10.6 ms.
//     The row count is a function of the WINDOW, not of the table;
//   • straddling segments and the segment invariants — `billing_usage_segments`.
//     0.8 ms and 3.4 ms at 1,400 segments, on the belief that the table stays
//     that small. It does not: closed segments accumulate (prod 2026-10-14: 642k
//     rows, 637 MB), and five full scans of it a minute became the largest read
//     on the database. The 60s tick now reads only the segments that can still
//     change; the whole table is read on the summary cadence.
// The reconcile SUMMARY is the one expensive part (it aggregates credit_ledger
// and, through reconcileSegments, billing_events), so it runs on its own slower
// sub-cadence rather than every tick. See SENTINEL_SUMMARY_EVERY_MS.

export type SentinelFinding = {
  /**
   * 'uncovered_rows'     — THE ONE THIS EXISTS FOR. Metered rows above the
   *                        boundary that no segment covers: billed to the wallet,
   *                        counted by no reader.
   * 'straddling'         — a segment holding settlements from both sides of C, so
   *                        its lower half is counted as raw rows AND inside the
   *                        segment. The invariant verifyCutover checks.
   * 'segment_invariant'  — the writer's own invariants, which every reader's
   *                        apportionment rests on.
   * 'writer_fenced'      — the database REFUSED a settlement from a process that
   *                        advances the watermark without writing a segment. The
   *                        only finding here that is direct evidence rather than
   *                        an inference from what a writer left behind, and the
   *                        only one that can see an 'accumulators'-mode offender
   *                        at all — that one writes no raw row, so
   *                        'uncovered_rows' has nothing to count.
   * 'fence_missing'      — the fence ITSELF is gone, disabled or malformed. In
   *                        'accumulators' it is the only detector left, and the
   *                        readiness gate that authorised the mode checked it
   *                        once, at activation. Migrations run as the app role,
   *                        so that role can DROP or DISABLE the trigger; a
   *                        drizzle-kit push from an older checkout would too.
   *                        Nothing else here would notice, because a fence that
   *                        does not exist refuses nothing and 'writer_fenced'
   *                        stays reassuringly at zero.
   */
  code: 'uncovered_rows' | 'straddling' | 'segment_invariant' | 'writer_fenced' | 'fence_missing';
  count: number;
  detail: string;
};

export type SentinelReport = {
  /** When this scan finished (ms). 0 in the never-ran snapshot. */
  at: number;
  /** The boundary the scan was judged against; null when none is set. */
  boundary: string | null;
  uncoveredRows: number;
  /** Newest uncovered row, so a page can say how live the bleed is. */
  uncoveredNewest: string | null;
  straddling: number;
  invariantBreaches: number;
  /** Settlements the database fence refused inside the readiness window. */
  writerFenceHits: number;
  findings: SentinelFinding[];
  /** Refreshed on the slow sub-cadence; null until the first one completes. */
  summary: ReconcileSummary | null;
  summaryAt: number;
};

/** The never-ran snapshot. Distinguishable from a clean one by `at === 0`, which
 *  is what keeps a process that has never scanned from publishing a confident
 *  zero — see the -1 gauges in server.ts. */
const NEVER: SentinelReport = {
  at: 0, boundary: null, uncoveredRows: 0, uncoveredNewest: null, straddling: 0,
  invariantBreaches: 0, writerFenceHits: 0, findings: [], summary: null, summaryAt: 0,
};

let lastReport: SentinelReport = NEVER;

/** What the last invariant pass found, published on the ticks that do not run
 *  one (SENTINEL_INVARIANT_EVERY_MS). Without it the gauge would read a breach
 *  once and zero for the next nine minutes. */
const NO_INVARIANTS = { invariants: [] as SegmentInvariant[], breaches: 0, windowStart: null as string | null };
let lastInvariants = NO_INVARIANTS;

/** The last completed scan, for /metrics. A SNAPSHOT read: the scrape handler
 *  must never issue these queries itself, or the monitoring cost becomes a
 *  function of how many scrapers point at the control plane. */
export function sentinelReport(): SentinelReport { return lastReport; }

/** Test seam — the module-level snapshot would otherwise leak between cases. */
export function resetSentinelForTests(): void { lastReport = NEVER; lastInvariants = NO_INVARIANTS; running = false; }

/**
 * One pass. Read-only, and cheap enough for the billing cadence.
 *
 * Returns the never-ran shape with `at` stamped when no boundary is set: with no
 * boundary there is no above-C to look at, the cutover has not happened, and the
 * pre-flight owns the question instead. Issuing zero queries in that state is
 * what makes it free to schedule this unconditionally.
 */
export async function boundarySentinelScan(
  ex: { execute: (q: any) => Promise<any> } = db,
  opts: { summary?: boolean; invariants?: boolean; now?: () => number } = {},
): Promise<SentinelReport> {
  const now = opts.now ?? Date.now;
  const c = boundaryLiteral(cfgString(K.COMPACT_READ_FROM));
  if (!c) {
    // PUBLISHED, not just returned. A boundary can be withdrawn (a rollback is
    // the whole reason `dual` is held across the cutover), and if this branch
    // left the snapshot alone the gauges would keep serving the last findings
    // from a boundary that no longer exists — an alarm about a state the fleet
    // is no longer in, which is how a real signal gets learned as noise. The
    // summary is carried forward: it is not about the boundary.
    lastReport = { ...NEVER, at: now(), summary: lastReport.summary, summaryAt: lastReport.summaryAt };
    lastInvariants = NO_INVARIANTS;
    return lastReport;
  }

  // The boundary as a Date for the row scope. An unparseable one is treated as
  // "no floor beyond the 30-minute window" rather than skipping the scan: a
  // malformed boundary is itself a reason to keep looking, and the alternative
  // is a sentinel that goes quiet on exactly the config it cannot understand.
  const cMs = Date.parse(c);
  const notBefore = Number.isFinite(cMs) ? new Date(cMs) : undefined;

  const [uncovered, straddle, inv, fence, armed] = await Promise.all([
    uncoveredMeteredRows(ex, { notBefore }),
    opts.summary ? verifyCutover(ex) : verifyCutover(ex, { recentHours: SENTINEL_INVARIANT_RECENT_HOURS }),
    // Recent segments on the tick that runs it; a day of them on the summary
    // cadence. The narrow form finds every NEW breach (see segmentInvariants).
    // The loop asks for this one less often than the rest of the tick: see
    // SENTINEL_INVARIANT_EVERY_MS.
    opts.summary || opts.invariants !== false
      ? segmentInvariants(ex, undefined, { recentHours: opts.summary ? SENTINEL_SUMMARY_INVARIANT_HOURS : SENTINEL_INVARIANT_RECENT_HOURS })
      : lastInvariants,
    // Bounded by the same 30-minute window and driven by an index on refused_at,
    // over a table that is EMPTY on a healthy fleet. It is the cheapest of the
    // four by a wide margin and the only one that can see an 'accumulators'-mode
    // offender at all, which is why it runs on every tick rather than on the
    // slow summary sub-cadence.
    writerFenceHits(ex),
    // THE DETECTOR CHECKING ITSELF. Everything else on this tick asks what the
    // writers did; this asks whether the thing that constrains them is still
    // there. One catalog row, no table scan.
    fenceArmed(ex),
  ]);

  lastInvariants = inv;

  const findings: SentinelFinding[] = [];
  if (!armed.ok) {
    findings.push({ code: 'fence_missing', count: 1, detail:
      `the writer fence is not usable: ${armed.detail} While ${c} is set this is the only check that `
      + "can see an 'accumulators'-mode offender at all, and the readiness gate that authorised the "
      + 'mode verified it once, at activation. Until it is restored an unstamped control plane can '
      + 'advance a watermark, debit the wallet and record the interval nowhere, and writer_fenced '
      + 'will stay at zero throughout because a fence that is not there refuses nothing' });
  }
  if (uncovered.count > 0) {
    findings.push({ code: 'uncovered_rows', count: uncovered.count, detail:
      `${uncovered.count} metered row(s) above the boundary have no segment covering them `
      + `(newest ${uncovered.newest ?? 'unknown'}, window ${Math.round(FLEET_READY_WINDOW_MS / 60000)}m). `
      + `A control plane without the segment writer is settling ABOVE ${c}: no reader counts those rows and `
      + `there is no segment to count instead, while the wallet is still debited for them` });
  }
  if (straddle.straddling > 0) {
    findings.push({ code: 'straddling', count: straddle.straddling, detail:
      `${straddle.straddling} segment(s) span the boundary and absorbed more than one settlement, so the `
      + `seconds below ${c} are counted as raw rows AND inside the segment` });
  }
  if (fence.count > 0) {
    // THE ONE THAT NEEDS NO INFERENCE. Above the boundary an 'accumulators'-mode
    // process without the segment writer leaves nothing at all behind — no raw
    // row for 'uncovered_rows' to count, no segment for 'straddling' to test —
    // so before the fence existed this state was reported by nobody. The
    // intervals are safe (a refused settlement writes nothing and leaves the
    // watermark open, so the next compatible one bills them in full); the
    // process is what has to be found.
    findings.push({ code: 'writer_fenced', count: fence.count, detail:
      `${fence.count} settlement(s) were REFUSED by the database fence in the last `
      + `${Math.round(WRITER_FENCE_WINDOW_MS / 60_000)}m (newest ${fence.newest ?? 'unknown'}), from `
      + `${fence.who}. A control plane that advances the watermark without writing a segment is live and `
      + `settling above ${c}; the money is retained, but nothing this process meters is being recorded `
      + `until it is drained` });
  }
  for (const i of inv.invariants) {
    findings.push({ code: 'segment_invariant', count: i.count, detail: `${i.kind}: ${i.detail} (${i.count})` });
  }

  const report: SentinelReport = {
    at: now(),
    boundary: c,
    uncoveredRows: uncovered.count,
    uncoveredNewest: uncovered.newest,
    straddling: straddle.straddling,
    invariantBreaches: inv.breaches,
    writerFenceHits: fence.count,
    findings,
    summary: lastReport.summary,
    summaryAt: lastReport.summaryAt,
  };
  if (opts.summary) {
    // Never allowed to fail the scan. The three checks above are the ones that
    // page; the summary is context, and losing context must not cost the alarm.
    try {
      report.summary = await reconcileSummary(ex, {
        parity: billingSinks().mode === 'dual',
        invariantHours: SENTINEL_SUMMARY_INVARIANT_HOURS,
      });
      report.summaryAt = report.at;
    } catch (e: any) {
      console.warn(`[billing-sentinel] reconcile summary err: ${e?.message ?? e}`);
    }
  }
  lastReport = report;
  return report;
}

/** The leader's billing cadence. Same 60s as startBillingSampler, deliberately:
 *  the thing being watched is written on that cadence, so watching faster only
 *  costs queries and watching slower widens the window in which a silent bleed
 *  goes unreported. */
export const SENTINEL_TICK_MS = 60_000;
/**
 * The expensive half, and it is expensive by a MEASURED amount rather than a
 * guessed one. reconcileSummary aggregates credit_ledger by org and runs the
 * full rows-vs-segments parity, which on a fleet-shaped fixture (700 sandboxes,
 * 3.02M uptime rows in the window) took 1.40 s — so a full accrual month of that
 * fleet is tens of seconds of one connection.
 *
 * Half an hour, therefore. These numbers are context for a dashboard, they move
 * on the order of hours, and running them ten times as often would buy nothing
 * and cost a connection on the busiest process in the fleet.
 */
export const SENTINEL_SUMMARY_EVERY_MS = 30 * 60_000;

/**
 * How often the tick reads segmentInvariants: not every 60 s.
 *
 * The other checks on the tick are about money being lost now. This one is about
 * the shape of segments already written, and it is the expensive one. Prod
 * 2026-11-06: one pass took 8.2 s and read 32,147 blocks (251 MiB) from disk. The
 * window does not narrow it: all 69,468 open segments had settled within two hours
 * and every one is read from the heap. Past 5 s the hedge sends the scan again,
 * which it did 21 times in two hours, the slowest answering after 34 s.
 *
 * Waiting delays a finding and loses none. A breach stays until a writer changes
 * it, a closed segment is never written again, and one that closes between passes
 * is still inside SENTINEL_INVARIANT_RECENT_HOURS at the next pass.
 */
export const SENTINEL_INVARIANT_EVERY_MS = 10 * 60_000;

/**
 * How far back the 60 s tick looks for closed segments. Only a segment closed
 * since the last full pass can carry a breach that pass has not seen, and full
 * passes run every SENTINEL_SUMMARY_EVERY_MS, so this needs to cover that and
 * a settlement's lag with room to spare.
 */
export const SENTINEL_INVARIANT_RECENT_HOURS = 2;

/**
 * How far back the summary cadence looks: a day, not the whole table.
 *
 * It used to read every segment ever written, on the theory that a breach
 * anywhere must be found. On prod that is 6.4M rows / 6 GB, and the pass hit the
 * 30 s statement_timeout every time it ran (every 30 min, and on every process
 * start: 2026-10-28 16:27, 16:29, 16:45, 17:15, 17:41, 18:11, 18:41, 18:49), so
 * it found nothing anywhere and read 6 GB to do it. A closed segment is never
 * written again (segmentInvariants: every writer updates only WHERE ended_at IS
 * NULL), so a breach is born in an open segment and the 60 s tick sees it there
 * and for SENTINEL_INVARIANT_RECENT_HOURS after it closes; the summary's day
 * covers a sentinel that was down for most of one. Both arms are served by the
 * ended_at index, and it completes.
 */
export const SENTINEL_SUMMARY_INVARIANT_HOURS = 24;

let running = false;

/**
 * Run the sentinel on the leader, forever.
 *
 * Modelled on startBillingSampler / startSpendLimitRefresher: a self-scheduling
 * loop with the leadership predicate INJECTED rather than imported, because
 * leader.ts pulls in the dedicated control pool and dragging that into this
 * module's graph would break every test that stubs db/client without it.
 *
 * Leader-only for the same reason the sampler is: this is a watcher, not a gate,
 * and one process asking is enough. Followers publish -1 on the gauges rather
 * than a zero they have not earned.
 *
 * Returns a stop function. Nothing in the control plane calls it — the loop
 * lives as long as the process — but a test that starts a real tick has to be
 * able to end it, and a background loop with no way out is how a suite hangs.
 */
export function startBoundarySentinel(
  isLeader: () => boolean = () => true,
  opts: { tickMs?: number; summaryEveryMs?: number; invariantEveryMs?: number; ex?: { execute: (q: any) => Promise<any> } } = {},
): () => Promise<void> {
  // The stop function resolves once the loop has exited, so a scan that was in flight when it was
  // called cannot publish after it (a test that clears the boundary next saw that late pass bring back
  // the carried invariant result: billingSentinel.int on #3124's CI, 2026-11-09).
  if (running) return async () => { running = false; };
  running = true;
  const tickMs = opts.tickMs ?? SENTINEL_TICK_MS;
  const summaryEveryMs = opts.summaryEveryMs ?? SENTINEL_SUMMARY_EVERY_MS;
  const invariantEveryMs = opts.invariantEveryMs ?? SENTINEL_INVARIANT_EVERY_MS;
  // Read-only checks, some of them seconds long: on the billing read client,
  // never on the request pool (billingReadDb.ts).
  const ex = opts.ex ?? billingReadDb();
  console.log(`[billing-sentinel] post-cutover watch starting `
    + `(cycle=${tickMs >= 1000 ? `${Math.round(tickMs / 1000)}s` : `${tickMs}ms`}, leader only)`);
  const loop = (async () => {
    let lastSummary = 0;
    let lastInvariantPass = 0;
    while (running) {
      if (isLeader()) {
        try {
          const wantSummary = Date.now() - lastSummary >= summaryEveryMs;
          // Counted from the ATTEMPT, not from a success. Advancing only on
          // success turned a summary that timed out into one retried on every
          // tick: the slowest query in the sentinel, run every minute instead
          // of every half hour, on exactly the database that was too busy to
          // answer it (prod 2026-10-13 onward).
          if (wantSummary) lastSummary = Date.now();
          // Counted from the attempt for the same reason.
          const wantInvariants = wantSummary || Date.now() - lastInvariantPass >= invariantEveryMs;
          if (wantInvariants) lastInvariantPass = Date.now();
          const r = await boundarySentinelScan(ex, { summary: wantSummary, invariants: wantInvariants });
          // Logged only when there is something to say. A silent watcher that
          // prints a clean line every minute buries the one line that matters.
          if (r.findings.length > 0) {
            console.error(`[billing-sentinel] boundary=${r.boundary} ${r.findings.length} finding(s): `
              + r.findings.map((f) => `[${f.code}] ${f.detail}`).join(' | '));
          }
        } catch (e: any) {
          console.warn(`[billing-sentinel] scan err: ${e?.message ?? e}`);
        }
      }
      await Bun.sleep(tickMs);
    }
  })();
  return () => { running = false; return loop; };
}
