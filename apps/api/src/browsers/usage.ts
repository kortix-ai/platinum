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
//
// `final` (browser profile accounts, the org's browserAccounts grant): a deleted browser's usage
// keeps growing for a minute or two after the delete, as its host reports the last proxy bytes and
// the terminal compute flush runs. It turns true once nothing more is expected: the delete is
// FINAL_AFTER_DELETE_MS old, the sandbox's compute is closed out (sandbox_billing_watermark
// .finalized_at, or never billed), and its egress meter has not moved for METER_QUIET_MS. A host
// that was unreachable at the delete reports its last bytes when it is back, after `final`.

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { getSandboxUsage } from '../billing';
import { K, browserAccountsEnabled } from '../config';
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
  /** Only with the browserAccounts grant: true once a deleted browser's usage no longer changes. */
  final?: boolean;
};

/** A deleted browser's usage is final no sooner than this after its delete (Dev 2026-12-05: the last
 *  proxy bytes landed within 2 minutes of the delete, 2 of 2 browsers). */
export const FINAL_AFTER_DELETE_MS = 120_000;
/** ... and once its egress meter has not moved for this long (hosts report every 30 s). */
export const METER_QUIET_MS = 60_000;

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
  // Without gpu: a browser's sandbox has none.
  billed: Pick<SandboxUsage, 'since' | 'cpu_seconds'> & { cost_breakdown_usd: Omit<SandboxUsage['cost_breakdown_usd'], 'gpu'> }, cpu: number,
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

/** Whether a deleted browser's sandbox has nothing more to meter (see `final` above). */
export async function meteringDone(sandboxId: string, deletedAt: Date, now = Date.now()): Promise<boolean> {
  if (now - deletedAt.getTime() < FINAL_AFTER_DELETE_MS) return false;
  const [r] = await db.execute(sql`
    SELECT (SELECT finalized_at IS NOT NULL FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}) AS finalized,
           (SELECT (EXTRACT(EPOCH FROM now() - max(updated_at)) * 1000)::float8 FROM sandbox_egress_cursor WHERE sandbox_id = ${sandboxId}) AS quiet_ms
  `) as unknown as { finalized: boolean | null; quiet_ms: number | string | null }[];
  // No watermark: never billed for compute, so nothing is left to close. No cursor: no bytes to come.
  return r?.finalized !== false && (r?.quiet_ms === null || r?.quiet_ms === undefined || Number(r.quiet_ms) >= METER_QUIET_MS);
}

/** A saved profile's network use: what its browsers sent, and through the residential proxy. */
export type ProfileUsage = {
  estimate: true;
  /** This region's browsers started from the profile, deleted ones included. */
  browsers: number;
  egress_bytes: number;
  residential_bytes: number;
  estimated_cost_usd: number;
  breakdown_usd: { egress: number; residential: number };
};

/**
 * The bytes of every browser this region started from a saved profile (browser profile accounts,
 * the org's browserAccounts grant): the managed proxy keys their exit by the profile
 * (residentialGrants.ts browserProfileOf), so this is the profile's residential bill. A browser's
 * sandbox carries its profile in reserved metadata (api/sandboxes.ts serviceMetadataOf; a caller
 * cannot set it), so no browser row needs a column: the read goes through the org's sandboxes
 * from the profile's creation on (an hour earlier, for the clocks of the global and regional
 * databases), then one PK range of sandbox_egress_hourly each. Hourly rows are kept 30 days
 * after they settle (egressMetering.ts pruneEgressMetering), so older bytes drop out.
 */
export async function profileUsage(orgId: string, profileId: string, profileCreatedAt: Date): Promise<ProfileUsage> {
  const [r] = await db.execute(sql`
    SELECT COUNT(*)::int AS browsers,
           COALESCE(SUM(h.egress), 0)::bigint AS egress, COALESCE(SUM(h.residential), 0)::bigint AS residential
      FROM sandboxes s
      LEFT JOIN LATERAL (SELECT SUM(bytes) AS egress, SUM(residential_bytes) AS residential
                           FROM sandbox_egress_hourly WHERE sandbox_id = s.id) h ON true
     WHERE s.org_id = ${orgId}
       AND s.created_at >= ${profileCreatedAt.toISOString()}::timestamptz - interval '1 hour'
       AND s.metadata->>'browser_profile_id' = ${profileId}`) as unknown as { browsers: number; egress: string; residential: string }[];
  const bytes = { egress: Number(r?.egress ?? 0), residential: Number(r?.residential ?? 0) };
  const egress = chargeMicros(bytes.egress, meterPrice(K.EGRESS_PRICE), 'egress_bytes');
  const residential = chargeMicros(bytes.residential, meterPrice(K.RESIDENTIAL_PRICE), 'residential_bytes');
  return {
    estimate: true, browsers: Number(r?.browsers ?? 0), egress_bytes: bytes.egress, residential_bytes: bytes.residential,
    estimated_cost_usd: usd(egress + residential), breakdown_usd: { egress: usd(egress), residential: usd(residential) },
  };
}

/** The browser's usage since it was created; zero before it has a sandbox. */
export async function browserUsage(b: { orgId: string; sandboxId: string | null; createdAt: Date; deletedAt?: Date | null }, cpu: number | null): Promise<BrowserUsage> {
  const prices = { egress: meterPrice(K.EGRESS_PRICE), residential: meterPrice(K.RESIDENTIAL_PRICE) };
  const withFinal = browserAccountsEnabled(b.orgId, false);
  if (!b.sandboxId) {
    const u = usageEstimate({ since: b.createdAt.toISOString(), cpu_seconds: 0, cost_breakdown_usd: { cpu: 0, ram: 0, storage: 0, requests: 0, residential: 0 } },
      0, { egress: 0, residential: 0 }, prices);
    return withFinal ? { ...u, final: !!b.deletedAt } : u;
  }
  const [billed, bytes, final] = await Promise.all([
    getSandboxUsage(b.orgId, b.sandboxId, b.createdAt.getTime()),
    sandboxBytes(b.sandboxId, b.createdAt),
    withFinal && b.deletedAt ? meteringDone(b.sandboxId, b.deletedAt) : Promise.resolve(false),
  ]);
  const u = usageEstimate(billed, cpu ?? 0, bytes, prices);
  return withFinal ? { ...u, final } : u;
}
