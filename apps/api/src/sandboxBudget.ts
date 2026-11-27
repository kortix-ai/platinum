// A spend cap for one sandbox (`max_cost_usd`): the most its own usage may cost over its life.
//
// Org and member limits (billing.ts) cap a whole organization or a person. An agent that
// starts sandboxes for itself needs a cap per sandbox, so a runaway one cannot spend the
// org's whole budget. Spend is read with getSandboxUsage, the same reader as
// GET /v1/sandboxes/:id/usage and the bill, from the sandbox's creation on.
//
// Enforcement has two halves:
// - reapSandboxBudgets (reconciler clock) stops a RUNNING sandbox whose spend reached its cap,
//   with the same claim-then-enqueue stop as the credit reaper, so a concurrent /stop loses
//   cleanly. A stop keeps memory and disk, as any stop does.
// - budgetRefusal answers /start and /resume with 402 sandbox_budget_exhausted while the
//   spend is at or over the cap. Raising or clearing the cap (PATCH) lets it start again.
//
// Usage is metered about once a minute, so a sandbox can run up to about two minutes past
// its cap before the reaper sees it.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { getSandboxUsage } from './billing';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import { auditRaw } from './audit';

/** Largest cap accepted, in dollars. */
export const MAX_COST_USD_MAX = 1_000_000;
/** Capped running sandboxes the reaper looks at per pass. */
const REAP_BATCH = 500;

export const usdToMicros = (usd: number) => Math.round(usd * 1_000_000);
export const microsToUsd = (micros: number) => micros / 1_000_000;

/** What this sandbox's usage has cost since it was created, in micro-dollars. */
export async function spentMicros(orgId: string, sandboxId: string, createdAt: Date | string | number): Promise<number> {
  const since = new Date(createdAt).getTime();
  const usage = await getSandboxUsage(orgId, sandboxId, Number.isFinite(since) ? since : undefined);
  return usdToMicros(usage.cost_usd);
}

type CappedRow = { id: string; orgId: string; createdAt: Date | string; maxCostMicros: number | null };

/** The cap and the spend when the spend reached the cap; null when there is no cap or room is left. */
export async function budgetExhausted(row: CappedRow): Promise<{ capMicros: number; spentMicros: number } | null> {
  if (row.maxCostMicros == null) return null;
  const spent = await spentMicros(row.orgId, row.id, row.createdAt);
  return spent >= row.maxCostMicros ? { capMicros: row.maxCostMicros, spentMicros: spent } : null;
}

/** The 402 a start of a sandbox past its cap answers, or null when it may start. */
export async function budgetRefusal(c: any, row: CappedRow): Promise<Response | null> {
  const over = await budgetExhausted(row);
  if (!over) return null;
  return c.json({
    error: 'this sandbox reached its spend cap (max_cost_usd); raise or clear it with PATCH /v1/sandboxes/:id to start it again',
    code: 'sandbox_budget_exhausted',
    max_cost_usd: microsToUsd(over.capMicros),
    spent_usd: microsToUsd(over.spentMicros),
  }, 402);
}

/** Stops running sandboxes whose spend reached their cap. Returns how many stops it enqueued. */
export async function reapSandboxBudgets(): Promise<number> {
  const rows = await db.execute(sql`
    SELECT id, org_id, host_id, created_at, max_cost_micros
      FROM ${sandboxes}
     WHERE state = 'running' AND deleted_at IS NULL AND max_cost_micros IS NOT NULL
     ORDER BY id
     LIMIT ${REAP_BATCH}
  `) as any[];
  let stopped = 0;
  for (const r of rows) {
    try {
      const over = await budgetExhausted({ id: r.id, orgId: r.org_id, createdAt: r.created_at, maxCostMicros: Number(r.max_cost_micros) });
      if (!over || !r.host_id) continue;
      // Same claim as /stop and the credit reaper: only a box still running with this cap is stopped.
      const commandId = await claimAndEnqueueSandboxStop(db, {
        sandboxId: r.id, hostId: r.host_id,
        extraWhere: sql`state = 'running' AND deleted_at IS NULL AND max_cost_micros = ${over.capMicros}`,
      });
      if (!commandId) continue;
      stopped++;
      console.log(`[reconciler] budget stop: ${r.id} org=${r.org_id} spent=${over.spentMicros} cap=${over.capMicros}`);
      void auditRaw({
        orgId: r.org_id, action: 'sandbox.budget_exhausted_stop',
        resourceType: 'sandbox', resourceId: r.id,
        actorType: 'system', status: 'ok',
        metadata: { max_cost_usd: microsToUsd(over.capMicros), spent_usd: microsToUsd(over.spentMicros) },
      });
    } catch (e: any) {
      console.warn(`[reconciler] budget stop failed for ${r.id}: ${e?.message ?? e}`);
    }
  }
  return stopped;
}
