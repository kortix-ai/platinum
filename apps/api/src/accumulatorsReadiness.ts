/**
 * WHAT HAS TO BE TRUE BEFORE THE PER-MINUTE ROWS MAY BE SWITCHED OFF.
 *
 * `billing.write_mode='accumulators'` stops writing `billing_events` uptime
 * rows. From that moment the ONLY record of a metered interval is a segment. So
 * the mode is safe exactly when every process that can advance a billing
 * watermark also writes a segment -- and unsafe, silently and expensively, the
 * moment one cannot: such a build advances the watermark, debits the wallet, and
 * records the interval neither as a row nor as a segment.
 *
 * THAT QUESTION USED TO BE ANSWERED BY A CLOCK. The gate required the
 * compact-read boundary to have stood for 24 hours, on the reasoning that no
 * fleet version registry exists and a survived deploy window is the best
 * available proxy for "every process turned over". It is a proxy, and it is a
 * weak one in both directions: a fleet that finished rolling in nine minutes
 * waited a day for nothing, and a process that had been up for 25 hours
 * satisfied it completely. Meanwhile the cost of the wait is not zero -- it is a
 * day of duplicate billing writes on the hottest table in the system, which is
 * the exact load profile that caused the sampler incident.
 *
 * IT IS NOW ANSWERED BY EVIDENCE. Four things, all read or executed inside the
 * caller's transaction -- the one holding the billing-config lock and doing the
 * write -- so the answer cannot go stale between the check and the switch:
 *
 *   fence_armed      the database fence exists on the watermark table, is
 *                    BEFORE UPDATE ... FOR EACH ROW, and is ENABLE ALWAYS.
 *   fence_live       it is FIRING, right now, on this database: an unstamped
 *                    advance is actually attempted against a synthetic row and
 *                    must be refused -- on BOTH arms -- while a stamped advance
 *                    must still be allowed.
 *   writer_fenced    no incompatible writer has been caught in the window.
 *   stamping         compatible writers have positively been observed settling
 *                    in that same window, on each arm that has anything to
 *                    settle.
 *
 * WHY THIS IS STRICTLY STRONGER THAN THE CLOCK, and the argument is about the
 * one case the timer was kept for: a process that is up, OLD, and IDLE. It
 * settles nothing, so it trips no fence and leaves no evidence -- and the timer
 * did not detect it either. What the timer offered was that such a process is
 * *unlikely* to still exist after a day. What the fence offers is that when it
 * finally does settle, the settlement is REFUSED: no watermark movement, no
 * debit, an evidence row naming the process, and the interval still owed and
 * billed in full by the next compatible settlement. The timer reduced the
 * probability of an unrecorded debit. The fence removes the outcome. A proven
 * fence therefore dominates the clock for exactly the case the clock existed
 * for, which is why the clock can go and the fence may not.
 *
 * The residual is honest and stated at the call site: this proves the DATABASE
 * refuses an unstamped writer, not that no such writer exists.
 */
import { sql } from 'drizzle-orm';

/** The trigger the whole gate rests on. Migration 0082, armed by 0083, NULL-safe since 0085. */
export const FENCE_TRIGGER = 'trg_billing_refuse_unstamped_settlement';

export type Ex = { execute: (q: any) => Promise<any> };

export type ReadinessCode =
  | 'boundary_reached' | 'fence_armed' | 'fence_live' | 'writer_fenced' | 'stamping';

export interface ReadinessCheck {
  code: ReadinessCode;
  ok: boolean;
  /** Actionable on failure: what is wrong AND what to do about it. */
  detail: string;
}

/**
 * G0. THE BOUNDARY HAS TO HAVE ARRIVED, and this one was hidden by the timer
 * rather than checked by it.
 *
 * The cutover does not stamp C at the current instant -- it stamps
 * clock_timestamp() + BOUNDARY_LEAD_MS, 120 seconds ahead, so that settlements
 * already in flight land unambiguously on the old side of the cut. Readers then
 * count raw rows only BELOW C and segments only ABOVE it.
 *
 * So activating while now() < C switches the raw rows off while the readers are
 * still on the raw side: every segment settled in [activation, C) is below the
 * boundary, counted by nobody, and the wallet is debited for all of it. Up to
 * two minutes per sandbox, invisible in every usage view and every spend limit.
 *
 * The 24h wait made this unreachable by accident -- a day is not two minutes --
 * which is exactly why removing the wait has to make it explicit. Compared
 * against the DATABASE clock, not the process clock: C was written by the
 * database and a skewed control plane must not be able to talk itself past it.
 */
async function boundaryReached(ex: Ex, boundary: string): Promise<ReadinessCheck> {
  const [r] = await ex.execute(sql`
    SELECT (clock_timestamp() >= ${boundary}::timestamptz) AS reached,
           GREATEST(0, EXTRACT(EPOCH FROM (${boundary}::timestamptz - clock_timestamp())))::int AS wait_s
  `) as any[];
  if (!r?.reached) {
    return { code: 'boundary_reached', ok: false, detail:
      `the compact-read boundary ${boundary} is ${r?.wait_s ?? '?'} second(s) in the future. `
      + 'The cutover stamps it a short way ahead so in-flight settlements land on the old side, '
      + 'and until it arrives the readers are still counting raw rows -- so this mode would stop '
      + 'writing them while every segment settled before the boundary is counted by nobody and the '
      + `wallet is debited anyway. Retry in ${r?.wait_s ?? '?'} second(s).` };
  }
  return { code: 'boundary_reached', ok: true, detail: `boundary ${boundary} has passed` };
}

/**
 * G1. THE CATALOG, which is the only one of the four that cannot be answered by
 * behaviour: a trigger disabled by `session_replication_role` still fires for
 * us, because we are not in replica role. tgenabled is the only way to see that
 * a restore or a replication apply worker would skip it.
 */
export async function fenceArmed(ex: Ex): Promise<ReadinessCheck> {
  const rows = await ex.execute(sql`
    SELECT t.tgenabled::text AS enabled,
           (t.tgtype & 2) <> 0 AS is_before,
           (t.tgtype & 1) <> 0 AS is_row,
           (t.tgtype & 16) <> 0 AS on_update
      FROM pg_trigger t
     WHERE t.tgname = ${FENCE_TRIGGER}
       AND t.tgrelid = 'sandbox_billing_watermark'::regclass
       AND NOT t.tgisinternal
  `) as any[];
  const t = rows[0];
  if (!t) {
    return { code: 'fence_armed', ok: false, detail:
      `the fence trigger ${FENCE_TRIGGER} is not installed on sandbox_billing_watermark. `
      + 'Apply drizzle migrations 0082-0085 (bun run db:migrate) and retry. Without it '
      + 'a control plane with no segment writer can advance a watermark and debit a wallet '
      + 'while recording the interval nowhere.' };
  }
  if (!t.is_before || !t.is_row || !t.on_update) {
    return { code: 'fence_armed', ok: false, detail:
      `${FENCE_TRIGGER} exists but is not BEFORE UPDATE ... FOR EACH ROW `
      + `(before=${t.is_before} row=${t.is_row} update=${t.on_update}). Only a BEFORE row `
      + 'trigger can refuse the write; an AFTER trigger observes it. Re-apply migration 0082.' };
  }
  if (String(t.enabled) !== 'A') {
    return { code: 'fence_armed', ok: false, detail:
      `${FENCE_TRIGGER} is tgenabled='${t.enabled}', not 'A'. An ORIGIN trigger does not fire `
      + "under session_replication_role='replica' -- what pg_restore --disable-triggers sets and "
      + 'what a logical replication apply worker runs under, i.e. exactly the paths that replay '
      + `old writes. Run migrations 0083-0085, or: ALTER TABLE sandbox_billing_watermark ENABLE ALWAYS TRIGGER ${FENCE_TRIGGER};` };
  }
  return { code: 'fence_armed', ok: true, detail: `${FENCE_TRIGGER} is BEFORE UPDATE FOR EACH ROW and ENABLE ALWAYS` };
}

/**
 * G2. THE LIVE PROBE, and the reason it exists rather than trusting G1: a
 * trigger can be present, armed, and still not refuse anything -- a WHEN clause
 * that misses an arm, a function edited in place, a predicate that reads the
 * boundary from somewhere it no longer lives. The catalog cannot see any of
 * that. So the probe does not inspect the fence, it USES it.
 *
 * Three assertions, and the third is the one that keeps the other two honest:
 *
 *   • an unstamped advance of the COMPUTE arm is refused;
 *   • an unstamped advance of the STORAGE arm is refused -- its own arm, because
 *     on a representative fleet most sandboxes are stopped and settle storage
 *     only, so a fence covering compute alone would read as covering everything
 *     while ignoring most of the traffic;
 *   • a STAMPED advance is ALLOWED. Without this a fence that refused every
 *     update whatsoever would pass the first two and read as healthy, and it
 *     would have quietly stopped all billing.
 *
 * ENTIRELY SYNTHETIC AND ENTIRELY ROLLED BACK. The probe invents its own
 * watermark row inside a SAVEPOINT and rolls the savepoint back on every path,
 * so it touches no customer's row, moves no real watermark, and -- because the
 * fence's own evidence INSERT is part of the same savepoint -- leaves no
 * `billing_writer_fence_hits` row behind to be miscounted as a live incompatible
 * writer by the very next check. sandbox_billing_watermark has no foreign key,
 * only a primary key, so a synthetic id is safe to insert and discard.
 */
async function fenceLive(ex: Ex): Promise<ReadinessCheck> {
  const id = `__fence_probe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const fail = (why: string): ReadinessCheck => ({ code: 'fence_live', ok: false, detail:
    `${why} The fence is present in the catalog but is not refusing what it must, so the `
    + 'catalog check cannot be trusted as evidence. Inspect the trigger function '
    + `${FENCE_TRIGGER}() and its WHEN clause (pg_get_triggerdef), confirm billing.compact_read_from `
    + 'is set, then re-apply migrations 0082-0085.' });

  await ex.execute(sql`SAVEPOINT pt_fence_probe`);
  try {
    await ex.execute(sql`
      INSERT INTO sandbox_billing_watermark
        (sandbox_id, billed_through, storage_billed_through, finalized_at)
      VALUES (${id}, now() - interval '10 minutes', now() - interval '10 minutes', NULL)`);

    const compute = await ex.execute(sql`
      UPDATE sandbox_billing_watermark
         SET billed_through = now(), open_ver = open_ver + 1, updated_at = now()
       WHERE sandbox_id = ${id}
      RETURNING sandbox_id`) as any[];
    if (compute.length !== 0) return fail('An UNSTAMPED advance of the compute watermark was ALLOWED.');

    const storage = await ex.execute(sql`
      UPDATE sandbox_billing_watermark
         SET storage_billed_through = now(), open_ver = open_ver + 1, updated_at = now()
       WHERE sandbox_id = ${id}
      RETURNING sandbox_id`) as any[];
    if (storage.length !== 0) return fail('An UNSTAMPED advance of the STORAGE watermark was ALLOWED.');

    // AND THE STORAGE ARM FROM NULL, which is a different comparison and used to
    // be a different answer. The column is nullable, and `NEW > OLD` with OLD
    // NULL is NULL rather than false, so the WHEN clause evaluated to NULL and
    // the trigger did not fire at all -- an unstamped build advanced the arm from
    // NULL and debited the GiB-hours with no evidence whatsoever. Fixed by 0085's
    // COALESCE, and probed here because a catalog check cannot see a three-valued
    // logic bug.
    await ex.execute(sql`
      UPDATE sandbox_billing_watermark SET storage_billed_through = NULL,
             seg_writer_at = NULL WHERE sandbox_id = ${id}`);
    const fromNull = await ex.execute(sql`
      UPDATE sandbox_billing_watermark
         SET storage_billed_through = now(), open_ver = open_ver + 1, updated_at = now()
       WHERE sandbox_id = ${id}
      RETURNING sandbox_id`) as any[];
    if (fromNull.length !== 0) {
      return fail('An UNSTAMPED advance of the STORAGE watermark FROM NULL was ALLOWED '
        + '(the WHEN clause is not NULL-safe; migration 0085 fixes this).');
    }

    const [ev] = await ex.execute(sql`
      SELECT count(*)::int AS n FROM billing_writer_fence_hits WHERE sandbox_id = ${id}`) as any[];
    if (Number(ev?.n ?? 0) < 3) {
      return fail(`The refusals happened but only ${ev?.n ?? 0} of 3 evidence rows were recorded.`);
    }

    // THE NEGATIVE CONTROL, in production, every time the gate runs.
    await ex.execute(sql`
      UPDATE sandbox_billing_watermark SET storage_billed_through = now() - interval '5 minutes'
       WHERE sandbox_id = ${id}`);
    const stamped = await ex.execute(sql`
      UPDATE sandbox_billing_watermark
         SET billed_through = now(), seg_writer_at = clock_timestamp(),
             open_ver = open_ver + 1, updated_at = now()
       WHERE sandbox_id = ${id}
      RETURNING sandbox_id`) as any[];
    if (stamped.length !== 1) {
      return fail('A STAMPED advance was also refused, so the fence is not discriminating -- '
        + 'it would refuse every compatible settlement in the fleet and stop billing entirely.');
    }

    return { code: 'fence_live', ok: true, detail:
      'probed: unstamped compute refused, unstamped storage refused, unstamped storage-from-NULL '
      + 'refused, all three recorded, stamped advance allowed' };
  } finally {
    // On every path, including a thrown error: the probe must never leave a row.
    await ex.execute(sql`ROLLBACK TO SAVEPOINT pt_fence_probe`);
    await ex.execute(sql`RELEASE SAVEPOINT pt_fence_probe`);
  }
}

/**
 * G4. POSITIVE EVIDENCE, per arm, and the reason it is not simply "no refusals":
 * absence of fence evidence is also what a fleet that is settling NOTHING looks
 * like, and that fleet proves nothing about its writers. So the gate asks for a
 * segment actually written, recently, by each arm that has work.
 *
 * VACUOUS BY DESIGN WHEN THERE IS NOTHING TO SETTLE. A fleet with no running
 * sandboxes produces no compute segments however healthy it is, and requiring
 * one would deadlock the transition on an idle fleet with no way out but a
 * bypass -- which is the thing this whole change exists to avoid. So an arm with
 * no candidates passes, and SAYS it passed vacuously, because "no evidence
 * because nothing to settle" and "evidence found" must never read the same in an
 * operator's report.
 *
 * The window is WRITER_FENCE_WINDOW_MS, shared with the refusal check rather
 * than invented: over one window we require both that no incompatible writer was
 * caught and that compatible ones were seen working. It is derived from the
 * rolling-deploy drain -- roughly thirty sampler cycles at the 60s cadence, so
 * an arm with work will have had many chances to appear.
 */
async function stamping(ex: Ex, windowMs: number, billStorageKey: string): Promise<ReadinessCheck> {
  const mins = Math.round(windowMs / 60_000);
  const win = sql.raw(`interval '${mins} minutes'`);
  // STORAGE CANDIDATES ARE ZERO WHEN STORAGE IS NOT BILLED. The key is PASSED IN
  // rather than spelled here: this file guessed 'billing.bill_storage' when the
  // real key is 'flags.bill_storage', which made the whole storage arm report
  // "nothing to settle" on a fleet with 15000 storage segments in the window --
  // a dead check that reads exactly like a passing one. config.ts owns K, so the
  // caller supplies it and the two cannot drift.
  //
  // Reading it from app_config in this transaction rather than from the process
  // cache is the same rule the boundary follows: the caller holds the config lock, so the
  // row is the truth and the cache may be a refresh behind. Counting every open
  // watermark unconditionally demanded storage evidence from a fleet running
  // with billing.bill_storage off, where no storage segment can ever exist --
  // an arm that can never be satisfied is a bypass waiting to be written.
  const [r] = await ex.execute(sql`
    SELECT
      (SELECT count(*) FROM sandboxes
        WHERE deleted_at IS NULL AND state IN ('running','starting','stopping'))::int AS compute_candidates,
      (SELECT CASE WHEN coalesce((SELECT btrim(btrim(value #>> '{}', ''), '"')
                                    FROM app_config WHERE key = ${billStorageKey}), 'false') = 'true'
                   THEN (SELECT count(*) FROM sandbox_billing_watermark WHERE finalized_at IS NULL)
                   ELSE 0 END)::int AS storage_candidates,
      (SELECT count(*) FROM billing_usage_segments
        WHERE bill_state = 'compute' AND settled_through > now() - ${win})::int AS compute_seen,
      (SELECT count(*) FROM billing_usage_segments
        WHERE bill_state = 'storage' AND settled_through > now() - ${win})::int AS storage_seen
  `) as any[];

  const arms: Array<[string, number, number]> = [
    ['compute', Number(r.compute_candidates), Number(r.compute_seen)],
    ['storage', Number(r.storage_candidates), Number(r.storage_seen)],
  ];
  const missing = arms.filter(([, cand, seen]) => cand > 0 && seen === 0);
  if (missing.length > 0) {
    return { code: 'stamping', ok: false, detail:
      missing.map(([arm, cand]) =>
        `the ${arm} arm has ${cand} candidate(s) to settle but no segment was written in the last `
        + `${mins} minutes`).join('; ')
      + `. That is not proof of a bad writer -- it is absence of proof of a good one, and this mode `
      + 'makes segments the only record there is. Confirm the sampler leader is running and settling '
      + `(GET /internal/admin/billing/cutover), wait for one cycle, and retry.` };
  }
  const say = arms.map(([arm, cand, seen]) => cand === 0
    ? `${arm}: vacuous (nothing to settle on this arm)`
    : `${arm}: ${seen} segment(s) from ${cand} candidate(s)`).join(', ');
  return { code: 'stamping', ok: true, detail: `within ${mins}m -- ${say}` };
}

/**
 * Every check, in the caller's transaction. The caller holds the billing-config
 * advisory lock EXCLUSIVELY and performs the mode write in the same transaction,
 * so there is no check-then-switch window: a settlement either committed before
 * the lock was granted, or it takes the shared lock afterwards and observes the
 * new mode. `writer_fenced` is evaluated by the caller, which already owns that
 * query and its window constant.
 */
export async function accumulatorsReadiness(
  ex: Ex, windowMs: number, boundary: string, billStorageKey: string,
): Promise<ReadinessCheck[]> {
  const reached = await boundaryReached(ex, boundary);
  const armed = await fenceArmed(ex);
  // The probe is meaningless if the trigger is absent or inert, and running it
  // then would report a second, derivative failure that hides the first.
  const live = armed.ok ? await fenceLive(ex) : null;
  const stamp = await stamping(ex, windowMs, billStorageKey);
  return live ? [reached, armed, live, stamp] : [reached, armed, stamp];
}
