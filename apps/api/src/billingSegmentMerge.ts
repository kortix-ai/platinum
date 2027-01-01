/**
 * Fold runs of closed 'cap' / 'cap_next' segments back into one row each.
 *
 * WHY THIS EXISTS. Until the planner learned to isolate only TRUNCATED
 * settlements (billingSegments isolates), every settlement of 900 s or more was
 * isolated into a segment of its own. Prod 2026-10-28 wrote ~2.5 M of them a day,
 * almost all for archived disks, and every month-to-date reader (spend-local,
 * the sentinel, usage pages) now reads hundreds of thousands of heap pages per
 * org. The writers no longer produce them; this collapses the ones already
 * written. It is a one-off operator job (scripts/merge-cap-segments.ts), not a
 * migration: it rewrites rows, not schema.
 *
 * WHAT IT MERGES, AND WHY THAT IS SAFE.
 *
 *   * Closed rows only (ended_at IS NOT NULL). Every writer touches a segment
 *     only WHERE ended_at IS NULL (billingSegmentWriter), so a closed row is
 *     never written again and the job cannot race the sampler or a flush. The
 *     rows are still locked FOR UPDATE, so two runs of the job cannot meet.
 *   * One snapshot per chunk (REPEATABLE READ). The sampler and flushes keep
 *     accumulating into open rows and inserting new ones in the same sandbox
 *     range while a chunk runs; under READ COMMITTED each check would see their
 *     commits and the before/after proof would fail on someone else's write,
 *     and a row closed after the lock could join a run unlocked. In one
 *     snapshot the checks and the merge see the same rows plus the job's own
 *     writes, and only rows that were closed (and so locked) when it began.
 *   * close_reason 'cap' or 'cap_next' only. Every other reason marks a real
 *     boundary (a stop, a resize, a price, a gap) and stays.
 *   * Each member must already satisfy the reader's uniformity bound on its own
 *     (0 <= span - billed_secs <= settle_count). A 'cap' row that genuinely
 *     lost wall-clock (pre-catch-up caps billed 900 s against longer spans) is
 *     left exactly as it is, so the reader keeps attributing it wholesale.
 *   * CONTIGUOUS runs only: each member starts exactly where the previous one
 *     settled through, within one (sandbox, resource, org, user, period, shape,
 *     prices) group. A merged row's span is then the sum of its members' spans
 *     and its billed_secs the sum of theirs, so it is uniform too, and the
 *     billed_span CHECK holds by construction.
 *   * Never across billing.compact_read_from, and never a row that straddles
 *     it: readers count raw rows below the boundary and segments above it.
 *
 * HOW. The member with the lowest segment_version is UPDATED in place to cover
 * the run and the others are DELETED, in one statement. No row is inserted, so
 * the (sandbox_id, segment_version) unique index never sees a new key. The
 * merged row is stamped 'cap_next': uniform, apportionable.
 *
 * DRY RUN. `apply: false` runs only the run-finding query, as a read-only
 * SELECT: no lock, no write, no WAL, no dead tuples. It reports what the merge
 * would fold; it does not exercise the proof below, which runs only on apply.
 *
 * PROOF, PER CHUNK, BEFORE COMMIT. Per (sandbox, resource, org, user, period):
 * the sums of accrued_micros, billed_secs, cpu_secs, ram_gib_secs and
 * storage_gib_secs are read before and after and must be identical, and
 * segmentInvariants' counts (plus the cutover straddle check) must not grow.
 * Anything else throws and the chunk rolls back.
 */

import type postgres from 'postgres';

type Pg = postgres.Sql<any> | postgres.TransactionSql<any>;

type MergeChunkResult = {
  /** Exclusive lower bound of the sandbox_id range this chunk covered. */
  after: string;
  /** Inclusive upper bound; the next chunk's `after`. Null when nothing was left. */
  through: string | null;
  runs: number;
  /** Rows that took part in a merge (survivors + deleted). */
  members: number;
  deleted: number;
  ms: number;
};

class MergeVerificationError extends Error {
  constructor(detail: string) {
    super(`billing: segment merge changed what it must not (${detail}); this chunk was rolled back`);
    this.name = 'MergeVerificationError';
  }
}

/** Totals per (sandbox, resource, org, user, period), as stable strings. */
async function totals(tx: Pg, after: string, through: string): Promise<Map<string, string>> {
  const rows = await tx`
    SELECT sandbox_id, bill_state, org_id, COALESCE(user_id, '') AS user_id, period_start::text AS p,
           SUM(accrued_micros)::text AS micros, SUM(billed_secs)::text AS secs,
           SUM(cpu_secs)::text AS cpu, SUM(ram_gib_secs)::text AS ram, SUM(storage_gib_secs)::text AS gib,
           SUM(billed_secs * gpus)::text AS gpu, SUM(billed_secs * gpus * gpu_price_micros)::text AS gpu_micros
      FROM billing_usage_segments
     WHERE sandbox_id > ${after} AND sandbox_id <= ${through}
     GROUP BY 1, 2, 3, 4, 5`;
  const m = new Map<string, string>();
  for (const r of rows as any[]) {
    m.set([r.sandbox_id, r.bill_state, r.org_id, r.user_id, r.p].join('|'),
          [r.micros, r.secs, r.cpu, r.ram, r.gib, r.gpu, r.gpu_micros].join('|'));
  }
  return m;
}

/** segmentInvariants' four counts plus verifyCutover's straddle, for the range. */
async function breaches(tx: Pg, after: string, through: string): Promise<Record<string, number>> {
  const [r] = await tx`
    WITH cfg AS (SELECT (SELECT btrim(value #>> '{}', '"')::timestamptz FROM app_config
                          WHERE key = 'billing.compact_read_from') AS c)
    SELECT (SELECT count(*) FROM (SELECT 1 FROM billing_usage_segments
              WHERE sandbox_id > ${after} AND sandbox_id <= ${through} AND ended_at IS NULL
              GROUP BY sandbox_id, bill_state HAVING count(*) > 1) d)::int AS duplicate_open,
           count(*) FILTER (WHERE ended_at IS NOT NULL AND ended_at <> settled_through)::int AS misaligned_close,
           count(*) FILTER (WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))::int AS billed_over_span,
           count(*) FILTER (WHERE close_reason IS DISTINCT FROM 'cap'
               AND EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at)) - billed_secs
                   > settle_count)::int AS nonuniform,
           count(*) FILTER (WHERE cfg.c IS NOT NULL AND started_at < cfg.c AND settled_through >= cfg.c
                              AND settle_count > 1)::int AS straddling
      FROM billing_usage_segments, cfg
     WHERE sandbox_id > ${after} AND sandbox_id <= ${through}`;
  return { ...(r as any) };
}

/**
 * The run-finding CTEs (cfg, cand, ordered, islands, runs) for one sandbox
 * range, as a fragment both the dry run and the merge build on.
 */
function runsCte(tx: Pg, after: string, through: string) {
  return tx`
    WITH cfg AS (
      SELECT (SELECT btrim(value #>> '{}', '"')::timestamptz FROM app_config
               WHERE key = 'billing.compact_read_from') AS c
    ), cand AS (
      SELECT g.id, g.sandbox_id, g.bill_state, g.org_id, g.user_id, g.period_start,
             g.cpu, g.ram_mb, g.disk_gb, g.gpus, g.gpu_model, g.gpu_price_micros, g.cpu_price_micros, g.ram_price_micros, g.storage_price_micros,
             g.started_at, g.settled_through, g.segment_version,
             g.cpu_secs, g.ram_gib_secs, g.storage_gib_secs, g.accrued_micros, g.billed_secs, g.settle_count,
             (cfg.c IS NOT NULL AND g.settled_through >= cfg.c) AS above
        FROM billing_usage_segments g, cfg
       WHERE g.sandbox_id > ${after} AND g.sandbox_id <= ${through}
         AND g.ended_at IS NOT NULL
         AND g.close_reason IN ('cap', 'cap_next')
         AND EXTRACT(EPOCH FROM (g.settled_through - g.started_at)) - g.billed_secs >= 0
         AND EXTRACT(EPOCH FROM (g.settled_through - g.started_at)) - g.billed_secs <= g.settle_count
         AND (cfg.c IS NULL OR g.started_at >= cfg.c OR g.settled_through < cfg.c)
    ), ordered AS (
      SELECT cand.*, lag(settled_through) OVER w AS prev_end
        FROM cand
      WINDOW w AS (PARTITION BY sandbox_id, bill_state, org_id, user_id, period_start,
                                cpu, ram_mb, disk_gb, gpus, gpu_model, gpu_price_micros, cpu_price_micros, ram_price_micros,
                                storage_price_micros, above
                   ORDER BY started_at, segment_version)
    ), islands AS (
      SELECT ordered.*,
             SUM(CASE WHEN prev_end = started_at THEN 0 ELSE 1 END) OVER w AS island
        FROM ordered
      WINDOW w AS (PARTITION BY sandbox_id, bill_state, org_id, user_id, period_start,
                                cpu, ram_mb, disk_gb, gpus, gpu_model, gpu_price_micros, cpu_price_micros, ram_price_micros,
                                storage_price_micros, above
                   ORDER BY started_at, segment_version ROWS UNBOUNDED PRECEDING)
    ), runs AS (
      SELECT (array_agg(id ORDER BY segment_version))[1] AS keep_id,
             array_agg(id) AS ids,
             min(started_at) AS started_at, max(settled_through) AS settled_through,
             SUM(cpu_secs) AS cpu_secs, SUM(ram_gib_secs) AS ram_gib_secs,
             SUM(storage_gib_secs) AS storage_gib_secs, SUM(accrued_micros) AS accrued_micros,
             SUM(billed_secs) AS billed_secs, SUM(settle_count) AS settle_count
        FROM islands
       GROUP BY sandbox_id, bill_state, org_id, user_id, period_start,
                cpu, ram_mb, disk_gb, gpus, gpu_model, gpu_price_micros, cpu_price_micros, ram_price_micros,
                storage_price_micros, above, island
      HAVING count(*) > 1
    )`;
}

/** Same `through` as a chunk would cover: the next `n` sandbox ids after `after`. */
async function chunkEnd(tx: Pg, after: string, n: number): Promise<string | null> {
  const [b] = await tx`
    SELECT max(sandbox_id) AS through FROM (
      SELECT DISTINCT sandbox_id FROM billing_usage_segments
       WHERE sandbox_id > ${after} ORDER BY 1 LIMIT ${n}) x`;
  return (b as any)?.through ?? null;
}

/**
 * Merge one chunk: the next `sandboxes` sandbox ids after `after`.
 *
 * `apply: false` is a read-only SELECT of the runs the merge would fold, with
 * no lock and no write (see DRY RUN above).
 */
export async function mergeCapSegmentsChunk(
  pg: postgres.Sql<any>,
  opts: { after: string; sandboxes: number; apply: boolean; statementTimeoutMs?: number },
): Promise<MergeChunkResult> {
  const started = Date.now();
  const n = Math.max(1, Math.min(10_000, Math.floor(opts.sandboxes)));
  const timeout = `${Math.max(1000, Math.floor(opts.statementTimeoutMs ?? 120_000))}ms`;
  const mode = opts.apply ? 'isolation level repeatable read' : 'isolation level repeatable read read only';
  return await pg.begin(mode, async (tx) => {
    // LOCAL: scoped to this transaction, so it cannot leak through a pooler
    // into whatever borrows the connection next.
    await tx`SELECT set_config('statement_timeout', ${timeout}, true),
                    set_config('lock_timeout', '5s', true)`;
    const through = await chunkEnd(tx, opts.after, n);
    if (through == null) {
      return { after: opts.after, through: null, runs: 0, members: 0, deleted: 0, ms: Date.now() - started };
    }

    if (!opts.apply) {
      const [d] = await tx`
        ${runsCte(tx, opts.after, through)}
        SELECT count(*)::int AS runs,
               COALESCE(SUM(cardinality(ids)), 0)::int AS members
          FROM runs`;
      const r = d as any;
      return { after: opts.after, through, runs: r.runs, members: r.members, deleted: r.members - r.runs,
               ms: Date.now() - started };
    }

    await tx`SELECT id FROM billing_usage_segments
              WHERE sandbox_id > ${opts.after} AND sandbox_id <= ${through}
                AND ended_at IS NOT NULL AND close_reason IN ('cap', 'cap_next')
              FOR UPDATE`;
    const before = await totals(tx, opts.after, through);
    const badBefore = await breaches(tx, opts.after, through);

    const [res] = await tx`
      ${runsCte(tx, opts.after, through)}, del AS (
        DELETE FROM billing_usage_segments g USING runs r
         WHERE g.id = ANY (r.ids) AND g.id <> r.keep_id
        RETURNING g.id
      ), upd AS (
        UPDATE billing_usage_segments g
           SET started_at       = r.started_at,
               settled_through  = r.settled_through,
               ended_at         = r.settled_through,
               cpu_secs         = r.cpu_secs,
               ram_gib_secs     = r.ram_gib_secs,
               storage_gib_secs = r.storage_gib_secs,
               accrued_micros   = r.accrued_micros,
               billed_secs      = r.billed_secs,
               settle_count     = r.settle_count,
               close_reason     = 'cap_next'
          FROM runs r
         WHERE g.id = r.keep_id AND g.ended_at IS NOT NULL
        RETURNING g.id
      )
      SELECT (SELECT count(*) FROM runs)::int AS runs,
             (SELECT COALESCE(SUM(cardinality(ids)), 0) FROM runs)::int AS members,
             (SELECT count(*) FROM del)::int AS deleted,
             (SELECT count(*) FROM upd)::int AS updated`;
    const r = res as any;
    if (r.updated !== r.runs) throw new MergeVerificationError(`updated ${r.updated} of ${r.runs} runs`);
    if (r.deleted !== r.members - r.runs) {
      throw new MergeVerificationError(`deleted ${r.deleted}, expected ${r.members - r.runs}`);
    }

    const after = await totals(tx, opts.after, through);
    if (after.size !== before.size) throw new MergeVerificationError(`groups ${before.size} -> ${after.size}`);
    for (const [k, v] of before) {
      if (after.get(k) !== v) throw new MergeVerificationError(`totals for ${k}: ${v} -> ${after.get(k)}`);
    }
    const badAfter = await breaches(tx, opts.after, through);
    for (const k of Object.keys(badBefore)) {
      if ((badAfter[k] ?? 0) > (badBefore[k] ?? 0)) {
        throw new MergeVerificationError(`${k} ${badBefore[k]} -> ${badAfter[k]}`);
      }
    }

    return { after: opts.after, through, runs: r.runs, members: r.members, deleted: r.deleted,
             ms: Date.now() - started };
  });
}
