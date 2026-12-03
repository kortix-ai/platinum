// What a browser has used and about what it has cost so far, on GET /v1/browsers/:id.
//
// A browser is one sandbox, so its usage is that sandbox's, read where the bill reads it:
//
// - running time, compute, disk and requests: getSandboxUsage (billing.ts), the reader behind
//   GET /v1/sandboxes/:id/usage and the bill, from the browser's creation on. running_seconds is
//   that endpoint's uptime_seconds: billed vCPU-seconds over the sandbox's vCPUs. Those costs
//   carry the price each usage row was billed at.
// - bytes: sandbox_egress_hourly, the egress meter's hourly rows (egressMetering.ts), settled or
//   not. They are priced here at the current pricing.egress_gib_micros and
//   pricing.residential_proxy_gib_micros with the meter's own rounding (meterCharge.ts
//   chargeMicros), so bytes not settled yet are counted too.
//
// It is an estimate, and says so: usage is metered about once a minute and egress settles
// every 10 minutes, so the newest minute or two is not in it, and an hourly egress row is
// dropped 30 days after it was settled (egressMetering.ts pruneEgressMetering).

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { getSandboxUsage } from '../billing';
import { K } from '../config';
import { chargeMicros, meterPrice } from '../meterCharge';

export type EgressPrices = { egress: number; residential: number };
type SandboxUsage = Awaited<ReturnType<typeof getSandboxUsage>>;

export type BrowserUsage = {
  estimate: true;
  since: string;
  running_seconds: number;
  egress_bytes: number;
  residential_bytes: number;
  estimated_cost_usd: number;
  breakdown_usd: { compute: number; storage: number; requests: number; egress: number; residential: number };
};

// A request another region forwards here (crossRegionProxy.ts PROXY_HEADER: its ownership probe
// of GET /v1/browsers/:id, or a forwarded call) reads no usage: the probe only needs the id, and a
// billing read per hop would be paid on every cross-region pause, delete and cdp-url.
const skip = new AsyncLocalStorage<true>();
/** Runs `fn` with every browser read inside it leaving usage out (`usage: null`). */
export const withoutUsage = <T>(fn: () => T): T => skip.run(true, fn);
/** False inside withoutUsage. */
export const usageWanted = (): boolean => skip.getStore() !== true;

const usd = (micros: number) => +(micros / 1_000_000).toFixed(6);
const toMicros = (dollars: number) => Math.round(dollars * 1_000_000);

/**
 * The cost math, pure: the sandbox's billed usage (in dollars, as getSandboxUsage reports it)
 * plus its bytes at the per-GiB prices (micro-dollars). `cpu` is the sandbox's vCPU count.
 */
export function usageEstimate(
  billed: Pick<SandboxUsage, 'since' | 'cpu_seconds' | 'cost_breakdown_usd'>, cpu: number,
  bytes: { egress: number; residential: number }, prices: EgressPrices,
): BrowserUsage {
  const compute = toMicros(billed.cost_breakdown_usd.cpu) + toMicros(billed.cost_breakdown_usd.ram);
  const storage = toMicros(billed.cost_breakdown_usd.storage);
  const requests = toMicros(billed.cost_breakdown_usd.requests);
  const egress = chargeMicros(bytes.egress, prices.egress, 'egress_bytes');
  const residential = chargeMicros(bytes.residential, prices.residential, 'residential_bytes');
  return {
    estimate: true,
    since: billed.since,
    running_seconds: cpu > 0 ? Math.round(billed.cpu_seconds / cpu) : 0,
    egress_bytes: bytes.egress,
    residential_bytes: bytes.residential,
    estimated_cost_usd: usd(compute + storage + requests + egress + residential),
    breakdown_usd: { compute: usd(compute), storage: usd(storage), requests: usd(requests), egress: usd(egress), residential: usd(residential) },
  };
}

/** Every byte the egress meter recorded for this sandbox from `since` on. One PK range read. */
async function sandboxBytes(sandboxId: string, since: Date): Promise<{ egress: number; residential: number }> {
  const [r] = await db.execute(sql`
    SELECT COALESCE(SUM(bytes), 0)::bigint AS egress, COALESCE(SUM(residential_bytes), 0)::bigint AS residential
      FROM sandbox_egress_hourly
     WHERE sandbox_id = ${sandboxId} AND hour >= date_trunc('hour', ${since.toISOString()}::timestamptz)`) as unknown as { egress: string; residential: string }[];
  return { egress: Number(r?.egress ?? 0), residential: Number(r?.residential ?? 0) };
}

/** The browser's usage since it was created; zero before it has a sandbox. */
export async function browserUsage(b: { orgId: string; sandboxId: string | null; createdAt: Date }, cpu: number | null): Promise<BrowserUsage> {
  const prices = { egress: meterPrice(K.EGRESS_PRICE), residential: meterPrice(K.RESIDENTIAL_PRICE) };
  if (!b.sandboxId) {
    return usageEstimate({ since: b.createdAt.toISOString(), cpu_seconds: 0, cost_breakdown_usd: { cpu: 0, ram: 0, storage: 0, requests: 0 } },
      0, { egress: 0, residential: 0 }, prices);
  }
  const [billed, bytes] = await Promise.all([
    getSandboxUsage(b.orgId, b.sandboxId, b.createdAt.getTime()),
    sandboxBytes(b.sandboxId, b.createdAt),
  ]);
  return usageEstimate(billed, cpu ?? 0, bytes, prices);
}
