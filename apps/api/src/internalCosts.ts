// INTERNAL COSTS: per-org daily counters of work Platinum does and absorbs.
//
// Some work is never billed to anyone, by design: a sub_path derivation
// (volume.gateway.subimage), a merge, a node-share replica's sync, the block
// sweep, a failed boot and every retry. The cost is real (gateway hosts, CPU,
// object-store requests), and before 2026-11-01 nothing recorded it per org:
// on 2026-11-01 one derivation was re-enqueued every ~45 s for ~5 h and no
// operator surface showed it. These rows make that visible. They are never
// billed and never read by a spend reader.
//
// Two producers:
//   - catchUpHostCommandCosts: every finished host command, rolled up from
//     host_commands (which keeps 7 days) on the billing loop's 10-minute
//     cadence, behind a cursor in region_state, an hour of finish time per
//     step (rollupHostCommandCosts). No hook in the command paths.
//   - noteInternalCost: a direct counter, for work that is not a host command
//     (the volume block sweep, vol/gc.ts).
//
// Read on GET /v1/admin/billing/internal-costs (api/admin.ts).
import { sql } from 'drizzle-orm';
import { db } from './db/client';

const CURSOR_KEY = 'internal_costs.host_commands';
/** A command finishing inside its transaction can commit late: stay behind now. */
const LAG = "interval '2 minutes'";
/** The first rollup covers what host_commands still holds. */
const BACKFILL_MS = 7 * 86_400_000;
/** At most this much finish time per step.
 *
 *  It was a day. PROD 2026-11-02 14:22 onward: every rollup was cancelled at the
 *  30 s statement_timeout ("[billing] internal-costs err: canceling statement
 *  due to statement timeout", 52 times by 2026-11-03 06:00) and the cursor
 *  stayed at 2026-10-31 22:35. host_commands had grown to ~58k rows a day
 *  (540k in all, 3.2 GB with its TOAST), and with no index on finished_at a
 *  window was found by scanning created_at from two days before it to now,
 *  each row then joined to sandboxes and volumes. Every cancelled run held a
 *  request-pool connection for the full 30 s and stalled the billing loop
 *  behind it.
 *
 *  An hour is ~2.4k commands: 4,166 cold buffer reads, 57 ms warm (prod,
 *  read-only EXPLAIN, 2026-11-03). host_commands_finished_idx finds it
 *  (migrations/2026-11-03-host-commands-finished-index.sql). */
const MAX_WINDOW = "interval '1 hour'";
/** A catch-up call stops after this many steps or this long, whichever is first:
 *  a day behind is 24 steps, so a region that falls behind catches up in one
 *  or two billing cycles without holding the loop. */
const CATCH_UP_STEPS = 24;
const CATCH_UP_BUDGET_MS = 15_000;
/** The longest a command lives between its create and its finish, with retries. */
const CREATED_SLACK = "interval '2 days'";

export type InternalCostRow = {
  org_id: string; source: string; op: string; outcome: string;
  events: number; retries: number; run_secs: number; units: number; days: number;
};

export type RollupStep = { commands: number; through: string | null; behind: boolean };

/** Roll the host commands finished since the cursor (at most MAX_WINDOW of them) into org_internal_costs.
 *  `behind`: the window was cut at MAX_WINDOW, not at now, so there is more to roll. */
export async function rollupHostCommandCosts(opts: { now?: Date } = {}): Promise<RollupStep> {
  return await db.transaction(async (tx) => {
    // One roller at a time per region: the cursor and the counters move together.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${CURSOR_KEY}))`);
    const [cur] = await tx.execute(sql`SELECT value #>> '{}' AS at FROM region_state WHERE key = ${CURSOR_KEY}`) as any[];
    const nowSql = opts.now ? sql`${opts.now.toISOString()}::timestamptz` : sql`now()`;
    const [{ from, to, behind }] = await tx.execute(sql`
      WITH f AS (SELECT COALESCE(${cur?.at ?? null}::timestamptz, ${nowSql} - ${`${BACKFILL_MS / 1000} seconds`}::interval) AS at)
      SELECT f.at::text AS from, LEAST(${nowSql} - ${sql.raw(LAG)}, f.at + ${sql.raw(MAX_WINDOW)})::text AS to,
             f.at + ${sql.raw(MAX_WINDOW)} < ${nowSql} - ${sql.raw(LAG)} AS behind FROM f`) as any[];
    if (!(Date.parse(to) > Date.parse(from))) return { commands: 0, through: null, behind: false };
    const [res] = await tx.execute(sql`
      WITH c AS (
        SELECT hc.op, hc.status, hc.attempts, hc.picked_at, hc.finished_at,
               COALESCE(s.org_id, v.org_id, NULLIF(hc.payload->>'orgId', ''), '') AS org_id
          FROM host_commands hc
          LEFT JOIN sandboxes s ON s.id = hc.sandbox_id
          LEFT JOIN volumes v ON v.id = hc.payload->>'volumeId'
         WHERE hc.created_at > ${from}::timestamptz - ${sql.raw(CREATED_SLACK)}
           AND hc.finished_at > ${from}::timestamptz AND hc.finished_at <= ${to}::timestamptz),
      up AS (
        INSERT INTO org_internal_costs AS o (org_id, usage_day, source, op, outcome, events, retries, run_secs, units, updated_at)
        SELECT org_id, to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'host_command', op, status,
               count(*)::int, COALESCE(sum(attempts), 0)::int,
               COALESCE(sum(EXTRACT(EPOCH FROM finished_at - COALESCE(picked_at, finished_at))), 0)::numeric, 0, now()
          FROM c GROUP BY 1, 2, 3, 4, 5
        ON CONFLICT (org_id, usage_day, source, op, outcome) DO UPDATE SET
          events = o.events + excluded.events, retries = o.retries + excluded.retries,
          run_secs = o.run_secs + excluded.run_secs, updated_at = now()
        RETURNING events)
      SELECT (SELECT count(*)::int FROM c) AS n`) as any[];
    await tx.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${CURSOR_KEY}, to_jsonb(${to}::text), 'internalCosts', now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`);
    return { commands: Number(res?.n ?? 0), through: to, behind: behind === true };
  });
}

/** Step the rollup until it reaches now, at most CATCH_UP_STEPS steps or CATCH_UP_BUDGET_MS.
 *  Each step is its own short transaction: nothing holds a connection across steps. */
export async function catchUpHostCommandCosts(opts: { now?: Date; maxSteps?: number; budgetMs?: number } = {}): Promise<{ commands: number; steps: number; through: string | null; behind: boolean }> {
  const maxSteps = opts.maxSteps ?? CATCH_UP_STEPS;
  const deadline = Date.now() + (opts.budgetMs ?? CATCH_UP_BUDGET_MS);
  let commands = 0, steps = 0, through: string | null = null, behind = false;
  do {
    const r = await rollupHostCommandCosts({ now: opts.now });
    steps++;
    commands += r.commands;
    through = r.through ?? through;
    behind = r.behind;
  } while (behind && steps < maxSteps && Date.now() < deadline);
  return { commands, steps, through, behind };
}

/** Count one piece of absorbed work. Never throws: a counter must not fail the work it counts. */
export async function noteInternalCost(c: { orgId: string | null; source: string; op: string; outcome: string; secs?: number; units?: number; at?: Date }): Promise<void> {
  try {
    const day = (c.at ?? new Date()).toISOString().slice(0, 10);
    const secs = Number.isFinite(c.secs) ? Math.max(0, c.secs!) : 0;
    const units = Number.isFinite(c.units) ? Math.max(0, Math.trunc(c.units!)) : 0;
    await db.execute(sql`
      INSERT INTO org_internal_costs AS o (org_id, usage_day, source, op, outcome, events, retries, run_secs, units, updated_at)
      VALUES (${c.orgId ?? ''}, ${day}, ${c.source}, ${c.op}, ${c.outcome}, 1, 0, ${secs}::numeric, ${units}, now())
      ON CONFLICT (org_id, usage_day, source, op, outcome) DO UPDATE SET
        events = o.events + 1, run_secs = o.run_secs + excluded.run_secs, units = o.units + excluded.units, updated_at = now()`);
  } catch (e: any) {
    console.warn(`[internal-costs] ${c.source}/${c.op} for ${c.orgId ?? '-'} not counted: ${e?.message ?? e}`);
  }
}

/** The heaviest absorbed work since `sinceDay` (YYYY-MM-DD), per org, source, op and outcome. */
export async function listInternalCosts(opts: { sinceDay: string; orgId?: string; limit: number }): Promise<InternalCostRow[]> {
  const rows = await db.execute(sql`
    SELECT org_id, source, op, outcome, sum(events)::int AS events, sum(retries)::int AS retries,
           sum(run_secs)::float8 AS run_secs, sum(units)::bigint AS units, count(*)::int AS days
      FROM org_internal_costs
     WHERE usage_day >= ${opts.sinceDay} ${opts.orgId !== undefined ? sql`AND org_id = ${opts.orgId}` : sql``}
     GROUP BY org_id, source, op, outcome
     ORDER BY run_secs DESC, events DESC, org_id, op
     LIMIT ${opts.limit}`) as any[];
  return rows.map((r) => ({
    org_id: String(r.org_id), source: String(r.source), op: String(r.op), outcome: String(r.outcome),
    events: Number(r.events), retries: Number(r.retries), run_secs: Math.round(Number(r.run_secs) * 1000) / 1000,
    units: Number(r.units), days: Number(r.days),
  }));
}
