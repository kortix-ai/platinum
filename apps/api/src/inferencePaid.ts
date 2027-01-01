// Inference is for orgs that have paid.
//
// A free org (it never paid real money: SUM(credit_ledger.cash_delta_cents) is
// 0) holds only trial, milestone, promotion or admin credit. That credit is for
// COMPUTE: sandboxes, volumes, snapshots. Spending it on LLM tokens turns a
// printed $100 promo into $100 of someone else's GPU bill, and a free org's
// pools (limits.tiers.free) bound only compute. So /v1/inference answers a free
// org 402 before any upstream is contacted, the same rule the residential proxy
// already follows (residentialGrants.ts residentialProxyPaidFor).
//
// Who passes without paying: internal and postpaid orgs (operator-set, they
// answer for what they spend) and an org whose override says
// limits.org_overrides[orgId].inference = true (an operator's decision, e.g. an
// enterprise trial). override inference = false is refused earlier, at the route.
//
// One indexed read of the org's cash rows, cached per org: 60 s once paid
// (payment is not taken back in a minute), 15 s while not (a fresh card payment
// unlocks inference within seconds). A lookup error fails CLOSED for a free
// answer: the request gets a 503 it can retry, never a free model call.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgJson, K } from './config';

const PAID_TTL_MS = 60_000;
const UNPAID_TTL_MS = 15_000;
const cache = new Map<string, { paid: boolean; at: number }>();

function inferenceOverride(orgId: string): boolean | undefined {
  try {
    const v = (cfgJson<Record<string, { inference?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.inference;
    return typeof v === 'boolean' ? v : undefined;
  } catch { return undefined; }
}

export function inferencePayAllows(s: { override: boolean | undefined; internal: boolean; postpaid: boolean; cashPaidCents: number }): boolean {
  if (s.override === true) return true;
  return s.internal || s.postpaid || s.cashPaidCents > 0;
}

type Executor = { execute: (q: any) => Promise<any> };

/** May this org spend on inference? THROWS on a lookup error (the caller answers 503). */
export async function inferencePaidFor(orgId: string, ex: Executor = db, now: number = Date.now()): Promise<boolean> {
  const override = inferenceOverride(orgId);
  if (override === true) return true;
  const hit = cache.get(orgId);
  if (hit && now - hit.at < (hit.paid ? PAID_TTL_MS : UNPAID_TTL_MS)) return hit.paid;
  const rows = await ex.execute(sql`
    SELECT
      COALESCE((SELECT metadata->>'internal' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS internal,
      COALESCE((SELECT metadata->>'postpaid' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS postpaid,
      COALESCE((SELECT SUM(cash_delta_cents) FROM credit_ledger
                 WHERE org_id = ${orgId} AND cash_delta_cents IS NOT NULL), 0)::bigint AS cash
  `) as any[];
  const paid = inferencePayAllows({
    override,
    internal: rows[0]?.internal === 'true',
    postpaid: rows[0]?.postpaid === 'true',
    cashPaidCents: Number(rows[0]?.cash ?? 0),
  });
  if (cache.size > 50_000) cache.clear();
  cache.set(orgId, { paid, at: now });
  return paid;
}

/** Test seam. */
export function _resetInferencePaidCache(): void { cache.clear(); }
