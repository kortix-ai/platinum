// THE RESIDENTIAL SPEND CEILING: residential.monthly_cap_gb, every provider together.
//
// Each provider bills Platinum per GB moved, and only IPRoyal's half was ever
// capped (residentialRefill.ts stops moving traffic into its sub-user). A cap
// on one provider is no ceiling once a deployment lists several: the capped
// provider's sessions would go to the next one, which may be pay as you go with
// no limit at all. So the ceiling is the residential bytes THIS deployment moved
// in the current UTC month, as the host metered them at the provider socket
// (egressMetering.ts sandbox_egress_hourly.residential_bytes, the unit the
// providers bill), across every provider. At the cap every residential grant is
// refused (residentialGrants.ts): the host fails each residential sandbox's web
// connections closed, never through the datacenter address. A new residential
// request answers 503 residential_proxy_budget_exhausted. It pages once.
// Raising residential.monthly_cap_gb (or 0, no cap) lifts it within a minute.
//
// What it does not see:
//   - another region's database: each control-plane database meters its own
//     sandboxes, so each applies the cap to its own bytes (OPS.md 6c);
//   - bytes while billing.mode is disabled, which records no increase at all;
//   - up to one host report interval of traffic, and the CACHE_MS below.
//
// COST. Rows of a closed hour never change (an increase lands in the hour it
// was received, egressMetering.ts), so the closed hours of the month are summed
// once per process and then once per newly closed hour; each refresh reads only
// the open hour. Both reads walk sandbox_egress_hourly_hour_idx.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgNumber, K } from './config';
import { captureMessage } from './observability';

/** How long one node reuses a reading. */
export const RESIDENTIAL_BUDGET_CACHE_MS = 60_000;
/** An hour counts as closed this long after it ends: a transaction that began in
 *  it may still commit an increase stamped with it. */
const CLOSE_GRACE_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
/** GB as the providers sell it. */
export const GB = 1e9;

export interface ResidentialBudgetState {
  /** residential.monthly_cap_gb; 0 = no cap. */
  capGb: number;
  /** Residential bytes metered this UTC month, every provider. */
  usedBytes: number;
  exhausted: boolean;
}

/** Residential bytes metered in hours [from, to) (to null: no upper bound). */
export type SumResidentialBytes = (from: Date, to: Date | null) => Promise<number>;

const sumFromDb: SumResidentialBytes = async (from, to) => {
  const rows = await db.execute(to
    ? sql`SELECT COALESCE(SUM(residential_bytes), 0)::text AS b FROM sandbox_egress_hourly
           WHERE hour >= ${from.toISOString()}::timestamptz AND hour < ${to.toISOString()}::timestamptz`
    : sql`SELECT COALESCE(SUM(residential_bytes), 0)::text AS b FROM sandbox_egress_hourly
           WHERE hour >= ${from.toISOString()}::timestamptz`) as unknown as Array<{ b: string }>;
  return Number(rows[0]?.b ?? 0);
};

export class ResidentialBudget {
  private month = -1;
  /** Hours before this (epoch ms) are summed into closedBytes. */
  private closedThrough = 0;
  private closedBytes = 0;
  private last: { at: number; state: ResidentialBudgetState } | null = null;
  private inflight: Promise<ResidentialBudgetState> | null = null;
  private pagedMonth = -1;

  constructor(
    private readonly sum: SumResidentialBytes = sumFromDb,
    private readonly now: () => number = Date.now,
    private readonly capGb: () => number = () => cfgNumber(K.RESIDENTIAL_MONTHLY_CAP_GB),
    private readonly page: (line: string) => void = (line) => captureMessage(line, 'error', { alertKey: 'residential.budget_exhausted' }),
  ) {}

  /** This month's reading, at most RESIDENTIAL_BUDGET_CACHE_MS old. Throws only
   *  when nothing was ever read and the read fails: an unknown spend is not a
   *  zero spend, and the grant request 500s (the host keeps its cached grant). */
  async state(): Promise<ResidentialBudgetState> {
    const capGb = Math.max(0, Number(this.capGb()) || 0);
    if (capGb === 0) return { capGb, usedBytes: this.last?.state.usedBytes ?? 0, exhausted: false };
    const now = this.now();
    if (this.last && now - this.last.at < RESIDENTIAL_BUDGET_CACHE_MS) return this.judge(capGb, this.last.state.usedBytes);
    this.inflight ??= this.read(now).finally(() => { this.inflight = null; });
    try {
      return this.judge(capGb, (await this.inflight).usedBytes);
    } catch (e) {
      if (this.last) return this.judge(capGb, this.last.state.usedBytes);
      throw e;
    }
  }

  /** Forget every reading (tests; an operator's correction). */
  reset(): void {
    this.month = -1; this.closedThrough = 0; this.closedBytes = 0; this.last = null; this.inflight = null;
  }

  private judge(capGb: number, usedBytes: number): ResidentialBudgetState {
    const exhausted = usedBytes >= capGb * GB;
    const month = this.month;
    if (exhausted && this.pagedMonth !== month) {
      this.pagedMonth = month;
      this.page(`residential proxy: this deployment moved ${(usedBytes / GB).toFixed(3)} GB through residential providers this month, `
        + `at residential.monthly_cap_gb (${capGb}); every residential grant is refused (residential_proxy_budget_exhausted) `
        + 'until the month ends or the cap is raised');
    }
    return { capGb, usedBytes, exhausted };
  }

  private async read(now: number): Promise<ResidentialBudgetState> {
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    if (monthStart !== this.month) { this.month = monthStart; this.closedThrough = monthStart; this.closedBytes = 0; }
    const closeTo = Math.max(this.closedThrough, Math.floor((now - CLOSE_GRACE_MS) / HOUR_MS) * HOUR_MS);
    if (closeTo > this.closedThrough) {
      const add = await this.sum(new Date(this.closedThrough), new Date(closeTo));
      this.closedBytes += add;
      this.closedThrough = closeTo;
    }
    const open = await this.sum(new Date(this.closedThrough), null);
    const state = { capGb: 0, usedBytes: this.closedBytes + open, exhausted: false };
    this.last = { at: now, state };
    return state;
  }
}

/** This process's reading, shared by every grant and every create. */
export const residentialBudget = new ResidentialBudget();
