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
//
// A cap covers the sandbox's TREE: the sandbox and every descendant (parent_id), so an agent
// that starts sub-agents in child sandboxes cannot exceed its own budget through them. The
// cap is reached when the tree's spend reaches it; then the reaper stops every running member
// of the tree, a start of any member answers 402 (naming the capped ancestor), and a create
// under it answers 402 too. Each capped ancestor of a sandbox applies, nearest first.
// Descendant rows the reconciler hard-deletes 30 days after their delete drop out of the sum.
import { sql } from 'drizzle-orm';
import { usageWindow } from './usageSource';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { getSandboxUsage } from './billing';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import { auditRaw } from './audit';
import { TREE_DEPTH_MAX } from './sandboxTree';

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

/** TREE_DEPTH_MAX (sandboxTree.ts): deepest tree a cap reaches below its sandbox, and the most
 *  ancestors a check walks up. */

/** What a sandbox and all its descendants have cost since `since`, in micro-dollars, in one read. */
export async function treeSpentMicros(orgId: string, rootId: string, since: Date | string | number): Promise<number> {
  const from = new Date(since);
  const rows = await db.execute(sql`
    WITH RECURSIVE tree(id, depth) AS (
      SELECT id, 0 FROM ${sandboxes} WHERE id = ${rootId}
      UNION ALL
      SELECT s.id, t.depth + 1 FROM ${sandboxes} s JOIN tree t ON s.parent_id = t.id WHERE t.depth < ${TREE_DEPTH_MAX}
    )
    SELECT COALESCE(SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                             ELSE quantity * unit_price_micros END), 0) AS micros
      FROM ${usageWindow(Number.isFinite(from.getTime()) ? from : new Date(0))} usage_events
     WHERE org_id = ${orgId}
       AND sandbox_id IN (SELECT id FROM tree)
       AND event_type IN ('sandbox.uptime', 'sandbox.requests')
  `) as any[];
  return Math.round(Number(rows[0]?.micros ?? 0));
}

type CappedRow = { id: string; orgId: string; createdAt: Date | string; maxCostMicros: number | null; parentId?: string | null };
type Over = { capMicros: number; spentMicros: number; sandboxId: string };

/** The sandbox and its ancestors that carry a cap, nearest first. */
async function cappedLineage(id: string): Promise<{ id: string; orgId: string; createdAt: Date; capMicros: number }[]> {
  const rows = await db.execute(sql`
    WITH RECURSIVE up(id, parent_id, org_id, created_at, max_cost_micros, depth) AS (
      SELECT id, parent_id, org_id, created_at, max_cost_micros, 0 FROM ${sandboxes} WHERE id = ${id}
      UNION ALL
      SELECT s.id, s.parent_id, s.org_id, s.created_at, s.max_cost_micros, u.depth + 1
        FROM ${sandboxes} s JOIN up u ON s.id = u.parent_id WHERE u.depth < ${TREE_DEPTH_MAX}
    )
    SELECT id, org_id, created_at, max_cost_micros FROM up WHERE max_cost_micros IS NOT NULL ORDER BY depth
  `) as any[];
  return rows.map((r) => ({ id: r.id, orgId: r.org_id, createdAt: new Date(r.created_at), capMicros: Number(r.max_cost_micros) }));
}

/** The first cap, of `id` or an ancestor, whose tree's spend reached it; null when every one has room. */
async function lineageOver(id: string): Promise<Over | null> {
  for (const cap of await cappedLineage(id)) {
    const spent = await treeSpentMicros(cap.orgId, cap.id, cap.createdAt);
    if (spent >= cap.capMicros) return { capMicros: cap.capMicros, spentMicros: spent, sandboxId: cap.id };
  }
  return null;
}

// Whether an org has any capped sandbox, so a child's start in an org without one (nearly
// every org) pays no ancestor walk. Kept 30 s per control-plane instance and dropped here when
// this instance sets a cap; another instance's cap can take up to 30 s to reach it.
const ORG_CAPS_TTL_MS = 30_000;
const orgCaps = new Map<string, { has: boolean; at: number }>();
export function noteOrgCap(orgId: string): void { orgCaps.delete(orgId); }
async function orgHasCaps(orgId: string): Promise<boolean> {
  const hit = orgCaps.get(orgId);
  if (hit && Date.now() - hit.at < ORG_CAPS_TTL_MS) return hit.has;
  const r = await db.execute(sql`
    SELECT 1 FROM ${sandboxes} WHERE org_id = ${orgId} AND max_cost_micros IS NOT NULL AND deleted_at IS NULL LIMIT 1`) as any[];
  const has = r.length > 0;
  orgCaps.set(orgId, { has, at: Date.now() });
  return has;
}

/** lineageOver for a loaded row; a root without a cap, or a child in an org with none, answers null without the walk. */
export async function budgetExhausted(row: CappedRow): Promise<Over | null> {
  if (row.maxCostMicros == null && !row.parentId) return null;
  if (row.maxCostMicros == null && !(await orgHasCaps(row.orgId))) return null;
  return lineageOver(row.id);
}

const exhaustedBody = (over: Over, self: string, action: string) => ({
  error: over.sandboxId === self
    ? `this sandbox reached its spend cap (max_cost_usd); raise or clear it with PATCH /v1/sandboxes/:id to ${action}`
    : `the spend cap (max_cost_usd) of ancestor ${over.sandboxId} is reached by its tree of sandboxes; raise or clear it there to ${action}`,
  code: 'sandbox_budget_exhausted',
  budget_sandbox_id: over.sandboxId,
  max_cost_usd: microsToUsd(over.capMicros),
  spent_usd: microsToUsd(over.spentMicros),
});

/** The 402 a start of a sandbox past its cap (or an ancestor's) answers, or null when it may start. */
export async function budgetRefusal(c: any, row: CappedRow): Promise<Response | null> {
  const over = await budgetExhausted(row);
  return over ? c.json(exhaustedBody(over, row.id, 'start it again'), 402) : null;
}

/** The 402 a create of a child of `parentId` answers while a cap over that parent is reached, or null. */
export async function childBudgetRefusal(c: any, orgId: string, parentId: string): Promise<Response | null> {
  if (!(await orgHasCaps(orgId))) return null;
  const over = await lineageOver(parentId);
  return over ? c.json(exhaustedBody(over, '', 'create sandboxes under it'), 402) : null;
}

/** Running members of a sandbox's tree (itself included). */
async function runningTree(rootId: string): Promise<{ id: string; hostId: string }[]> {
  const rows = await db.execute(sql`
    WITH RECURSIVE tree(id, depth) AS (
      SELECT id, 0 FROM ${sandboxes} WHERE id = ${rootId}
      UNION ALL
      SELECT s.id, t.depth + 1 FROM ${sandboxes} s JOIN tree t ON s.parent_id = t.id WHERE t.depth < ${TREE_DEPTH_MAX}
    )
    SELECT s.id, s.host_id FROM ${sandboxes} s JOIN tree t ON t.id = s.id
     WHERE s.state = 'running' AND s.deleted_at IS NULL AND s.host_id IS NOT NULL
  `) as any[];
  return rows.map((r) => ({ id: r.id, hostId: r.host_id }));
}

/**
 * The capped sandboxes the reap looks at: live, with a cap, and running or
 * the parent of a live child. `deleted_at IS NULL AND max_cost_micros IS NOT
 * NULL` is sandboxes_live_budget_idx's predicate, so the ORDER BY id walk reads
 * that small index alone. Prod 2026-12-07, before the index: the walk went over
 * sandboxes_live_state_idx and fetched every live row (~80k, of which a few
 * dozen have a cap), 25 s every 30 s. Exported so the tests plan this exact
 * statement.
 */
export const budgetCandidatesSql = (limit: number) => sql`
    SELECT c.id, c.org_id, c.created_at, c.max_cost_micros
      FROM ${sandboxes} c
     WHERE c.deleted_at IS NULL AND c.max_cost_micros IS NOT NULL
       AND (c.state = 'running' OR EXISTS (SELECT 1 FROM ${sandboxes} k WHERE k.parent_id = c.id AND k.deleted_at IS NULL))
     ORDER BY c.id
     LIMIT ${limit}
  `;

/**
 * Stops the running members of every tree whose spend reached its cap. A capped sandbox is
 * looked at while it runs or has children (a stopped parent's running children still spend).
 * Returns how many stops it enqueued.
 */
export async function reapSandboxBudgets(): Promise<number> {
  const rows = await db.execute(budgetCandidatesSql(REAP_BATCH)) as any[];
  let stopped = 0;
  for (const r of rows) {
    try {
      const cap = Number(r.max_cost_micros);
      const spent = await treeSpentMicros(r.org_id, r.id, r.created_at);
      if (spent < cap) continue;
      for (const m of await runningTree(r.id)) {
        // Same claim as /stop and the credit reaper: only a box still running is stopped, and
        // the capped one only while it still has this cap (a PATCH that raised it wins).
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: m.id, hostId: m.hostId,
          extraWhere: m.id === r.id
            ? sql`state = 'running' AND deleted_at IS NULL AND max_cost_micros = ${cap}`
            : sql`state = 'running' AND deleted_at IS NULL`,
        });
        if (!commandId) continue;
        stopped++;
        console.log(`[reconciler] budget stop: ${m.id} org=${r.org_id} cap_on=${r.id} spent=${spent} cap=${cap}`);
        void auditRaw({
          orgId: r.org_id, action: 'sandbox.budget_exhausted_stop',
          resourceType: 'sandbox', resourceId: m.id,
          actorType: 'system', status: 'ok',
          metadata: { budget_sandbox_id: r.id, max_cost_usd: microsToUsd(cap), spent_usd: microsToUsd(spent) },
        });
      }
    } catch (e: any) {
      console.warn(`[reconciler] budget stop failed for ${r.id}: ${e?.message ?? e}`);
    }
  }
  return stopped;
}
