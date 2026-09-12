/**
 * Accumulator deltas: the same seconds the sampler already metered, expressed as
 * increments instead of rows.
 *
 * WHY. `billing_events` answers every usage question by re-aggregating one
 * immutable row per resource per minute, which makes row count a function of
 * TIME rather than activity and every read a scan. These deltas record the
 * identical numbers as `+=` against a per-sandbox row and a per-(org, period)
 * row, so the same questions become primary-key lookups.
 *
 * THE ONE RULE. Every number here is derived from the rows the sampler is about
 * to insert — never recomputed from the shape. If the accumulator metered
 * independently it could disagree with the rows it shadows, and a disagreement
 * between two things that are supposed to be the same number is unfalsifiable:
 * there is no way to tell which side is wrong. Deriving from the rows makes the
 * reconciliation a tautology while dual-write is on, which is exactly what makes
 * the eventual cutover provable.
 *
 * These functions are pure so the SQL that touches the money path can be tested
 * without a database.
 */

/** Whatever the sampler and the flushes produce; only these fields are read. */
export type MeteredRow = {
  sizeClass: string;
  quantity: number;
  micros: number;
};

/** One sandbox's contribution for one settlement. */
export type SandboxDelta = {
  cpuSecs: number;
  ramGibSecs: number;
  storageGibSecs: number;
  /** Un-rounded. Rounding happens once, at the debit, exactly as it does today. */
  micros: number;
};

export const ZERO_DELTA: SandboxDelta = { cpuSecs: 0, ramGibSecs: 0, storageGibSecs: 0, micros: 0 };

/**
 * Fold the rows for one sandbox into a delta.
 *
 * Unknown size classes are counted in `micros` but not attributed to a quantity
 * bucket: money must never be silently dropped, while a quantity we cannot name
 * has nowhere honest to go. 'ram_mb' is the legacy class and is deliberately not
 * handled — nothing has emitted it since the ram_gib migration, and silently
 * folding it in at face value would under-count by 1024x.
 */
export function deltaFor(rows: readonly MeteredRow[]): SandboxDelta {
  const d: SandboxDelta = { ...ZERO_DELTA };
  for (const r of rows) {
    const q = Number(r.quantity);
    const m = Number(r.micros);
    if (Number.isFinite(m)) d.micros += m;
    if (!Number.isFinite(q)) continue;
    if (r.sizeClass === 'cpu') d.cpuSecs += q;
    else if (r.sizeClass === 'ram_gib') d.ramGibSecs += q;
    else if (r.sizeClass === 'storage') d.storageGibSecs += q;
  }
  return d;
}

/**
 * The period bucket a settlement lands in.
 *
 * MUST stay identical to spendLimits.monthStartMs — 1st of the month, UTC. If
 * these two ever disagree the enforcement reader looks up a period the writer
 * never wrote, and a spend limit silently evaluates against zero.
 */
export function periodStartMs(atMs: number): number {
  const d = new Date(atMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/**
 * A numeric SQL literal, validated rather than escaped.
 *
 * The CAS builds its VALUES list by string concatenation because drizzle cannot
 * parameterise a VALUES join, so anything inlined has to be provably safe. These
 * are quantities we computed a few lines earlier: a non-finite one is a bug, and
 * refusing is strictly better than inlining `NaN` into a money statement.
 */
export function numLit(n: number, what: string): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new Error(`billing: refusing to inline non-finite ${what}: ${String(n)}`);
  }
  // Reject anything that is not a plain decimal after formatting — no exponents,
  // which some Postgres numeric contexts parse differently than JS prints them.
  const s = Number.isInteger(n) ? String(n) : n.toFixed(6);
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    throw new Error(`billing: refusing to inline unexpected ${what} literal ${JSON.stringify(s)}`);
  }
  return s;
}

/**
 * A TEXT SQL literal, validated rather than escaped.
 *
 * Lives here beside numLit because the segment writer needs it too, and it must
 * be importable without dragging billing.ts in — billing.ts is mock.module'd
 * wholesale by several route suites, and a partial stub there does not carry
 * this export. (Same reasoning as usageSource.ts.)
 *
 * Sandbox ids (`sbx_<ulid>`), org/user ids and timestamptz text
 * (`2026-07-25 18:52:03.123456+00`) only. Anything outside that charset is a bug
 * in the caller, so it is refused rather than escaped: these strings are
 * concatenated into a VALUES list because drizzle cannot parameterise a VALUES
 * join, and "escape it and hope" is not a thing to do on the money path.
 */
export function lit(v: string): string {
  if (!/^[A-Za-z0-9_:.+ -]+$/.test(v)) {
    throw new Error(`billing: refusing to inline unexpected literal ${JSON.stringify(v)}`);
  }
  return `'${v}'`;
}

/** Per-(org, period) totals for one batch, for the period upserts. */
export type PeriodDelta = { orgId: string; micros: number; settles: number };
export type PeriodUserDelta = PeriodDelta & { userId: string };

/**
 * Aggregate winners into the org and per-user period increments.
 *
 * Only winners: a sandbox whose compare-and-swap lost contributed no rows and
 * must contribute no accrual either. Sandboxes with a null user_id accrue to the
 * org total only — there is no user to attribute them to, and inventing one
 * would corrupt per-member caps.
 */
export function periodDeltas(
  winners: readonly { id: string; orgId: string; userId?: string | null }[],
  deltaById: ReadonlyMap<string, SandboxDelta>,
): { org: PeriodDelta[]; user: PeriodUserDelta[] } {
  const org = new Map<string, PeriodDelta>();
  const user = new Map<string, PeriodUserDelta>();
  for (const w of winners) {
    const d = deltaById.get(w.id);
    if (!d || !Number.isFinite(d.micros) || d.micros === 0) continue;
    const o = org.get(w.orgId) ?? { orgId: w.orgId, micros: 0, settles: 0 };
    o.micros += d.micros; o.settles += 1;
    org.set(w.orgId, o);
    if (w.userId) {
      const k = `${w.orgId}\u0000${w.userId}`;
      const u = user.get(k) ?? { orgId: w.orgId, userId: w.userId, micros: 0, settles: 0 };
      u.micros += d.micros; u.settles += 1;
      user.set(k, u);
    }
  }
  return { org: [...org.values()], user: [...user.values()] };
}
