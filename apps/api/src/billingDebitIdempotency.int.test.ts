// Two ways a settlement can corrupt the number the whole billing rollout is
// gated on, proven against a real Postgres.
//
// billing_usage_period_org.debited_micros is documented as THE CASH TRUTH: it
// accumulates the same integers handed to useCredits, which is what lets
// reconcileAccruals compare it against credit_ledger as an EXACT equality
// instead of a tolerance. Both regressions below make it lie, and neither one
// errors, logs or shows up in a balance:
//
//   1. A DEDUPED DEBIT STILL COUNTED. useCredits claims its ledger row with a
//      targetless ON CONFLICT DO NOTHING, so a replayed idempotency key applies
//      NOTHING — but it used to return only the balance, so no caller could tell,
//      and both settlement paths added the amount to debited_micros regardless.
//      The column then runs permanently ahead of the ledger and the reconciler
//      reports `ledger_mismatch` on billing that is actually correct — or buries
//      a real over-debit in that noise.
//
//   2. THE SETTLEMENT PATHS NEVER ASKED THE LEDGER GUARD. billingGuard says the
//      dedup guard protects every money write, but only the Stripe webhook,
//      promotions and /metrics ever consulted ledgerDedupReady(). The sampler
//      debit and the flush debit — the two largest movers of money here — did
//      not. credit_ledger_idempotency_key_key is built ONLY by the hand-applied
//      migration lane, so on a `db:migrate`-only database the claim dedups
//      against nothing and every replayed settlement debit applies again. That
//      is the exact scenario the guard exists for.
//
// Both are latent on a healthy database (the watermark compare-and-swap keeps
// these keys unique, and the index is normally present), which is precisely why
// they are asserted here rather than trusted.
//
// The guard state is INJECTED (setLedgerGuardProbeSource) rather than produced
// by dropping the real index: that index is what every other suite — and, on a
// dev box, the local control plane — depends on for replay protection, and a
// killed run would leave it dropped.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { finalizeInterval, usageIdempotencyKey } from './billingFinalize';
import { sampleUptime } from './billing';
import { useCredits } from './credits';
import { periodStartMs } from './billingAccumulator';
import { ledgerDedupReady, setLedgerGuardProbeSource } from './billingGuard';
import { reconcileAccruals } from './billingReconcile';
import { setConfig, resetConfig, K } from './config';
import type { GateFlags } from './billingGate';

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
// Own id prefix, so every assertion and every cleanup below is scoped to rows
// this file made.
const ORGS: string[] = [];
const SBX: string[] = [];

const START_BALANCE = 50_000_000;         // $50 in µ$

// Enforcement ON, scoped by allowlist to the org under test — the same seam the
// settlement suite uses, so these tests can never charge anything else that
// happens to live in this database.
const ON = (org: string): GateFlags => ({ enforced: true, allowlist: [org] });

/** The µ$ the pre-existing ledger row (and its cash counter) already carry. */
const ALREADY_DEBITED = 1_000;
/** Comfortably above anything a 2-minute interval meters, so accrued > debited. */
const SEEDED_ACCRUAL = 5_000_000;

async function newOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  ORGS.push(org);
  await makeCreditAccount(pg!, org, START_BALANCE);
  return org;
}

/** A running sandbox whose billing anchor is `secsAgo` in the past. */
async function seed(orgId: string, secsAgo: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${secsAgo} || ' seconds')::interval,
                   storage_billed_through = now() - (${secsAgo} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  // started_at old enough that the sampler's compute clamp never truncates.
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  return id;
}

const spec = (id: string, orgId: string) =>
  ({ sandboxId: id, orgId, userId: null, cpu: 1, ramMb: 512, diskGb: 2 });

const balance = async (org: string): Promise<number> => {
  const r = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
  return r.length ? Number(r[0].balance_micros) : 0;
};

const usageRows = async (org: string): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`;
  return Number(r[0].n);
};

const rowsForKey = async (key: string): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE idempotency_key = ${key}`;
  return Number(r[0].n);
};

/** The cash truth for one (org, period), or null when no accrual row exists. */
const debitedMicros = async (org: string, period: string): Promise<number | null> => {
  const r = await pg!`SELECT debited_micros FROM billing_usage_period_org
                       WHERE org_id = ${org} AND period_start = ${period}::timestamptz`;
  return r.length ? Number(r[0].debited_micros) : null;
};

const eventCount = async (sandbox: string): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE sandbox_id = ${sandbox}`;
  return Number(r[0].n);
};

const billedThrough = async (id: string): Promise<string> => {
  const r = await pg!`SELECT billed_through::text AS t FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return String(r[0].t);
};

/** The exact key this sandbox's next flush will claim its debit under. */
const nextFlushKey = async (id: string): Promise<string> => {
  const [w] = await pg!`SELECT billed_through::text AS b, storage_billed_through::text AS s
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  return usageIdempotencyKey(id, String(w.b), String(w.s ?? w.b));
};

/** The UTC month start every producer stamps on this settlement. */
const thisPeriod = (): string => new Date(periodStartMs(Date.now())).toISOString();

/**
 * A catalogue that reports NO indexes at all — i.e. the money path running with
 * no replay protection, the `db:migrate`-only database. The REAL probe still
 * runs against it, so this exercises probeLedgerGuards' pg_index reasoning
 * rather than a hand-written verdict that can only agree with itself.
 */
const NO_INDEXES = { execute: async () => [] as any[] };

/** Run `fn` with console.error captured, so a refusal can be asserted on. */
async function withErrorLog<T>(fn: () => Promise<T>): Promise<{ out: T; log: string }> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.map((x) => String(x)).join(' ')); };
  try {
    const out = await fn();
    return { out, log: lines.join('\n') };
  } finally { console.error = orig; }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  TPL = await makeTemplate(pg);
  // debited_micros only moves while the accumulators are a sink, and the default
  // mode is 'events'. Written per-test-file rather than assumed, and reset in
  // afterEach: this row is persistent and shared with anything else pointed at
  // this database.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
});

afterEach(async () => {
  // NEVER leak a broken guard into another suite: every money write in this
  // process would refuse for the rest of the run.
  setLedgerGuardProbeSource(null);
  if (!pg) return;
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test').catch(() => {});
});

afterAll(async () => {
  if (!pg) return;
  setLedgerGuardProbeSource(null);
  await resetConfig(K.BILLING_WRITE_MODE, 'test').catch(() => {});
  for (const id of SBX) {
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const org of ORGS) await cleanupOrg(pg, org);
  await pg.end();
});

// ── 1. a deduped debit must not move the cash counter ─────────────────────

dbTest('a settlement whose debit was already applied leaves the ledger, the balance AND debited_micros alone',
  async () => {
    const ORG = await newOrg();
    const id = await seed(ORG, 120);
    const period = thisPeriod();
    // The key this flush is ABOUT to claim, computed from the watermark pair it
    // will observe.
    const key = await nextFlushKey(id);

    // The world as it is after the first settlement of this interval already
    // ran: its ledger row exists, and the cash counter records exactly it.
    const first = await useCredits({
      orgId: ORG, amountMicros: ALREADY_DEBITED, idempotencyKey: key, metadata: { period },
    });
    expect(first.applied).toBe(true);
    await pg!`INSERT INTO billing_usage_period_org
                (org_id, period_start, accrued_micros, debited_micros, settle_count)
              VALUES (${ORG}, ${period}::timestamptz, ${SEEDED_ACCRUAL}, ${ALREADY_DEBITED}, 1)`;

    const balBefore = await balance(ORG);
    const rowsBefore = await usageRows(ORG);

    // The replay: the same interval settled again (a watermark repair, an
    // operator re-run, a flush racing a close-out sweep).
    const res = await finalizeInterval({
      spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
    });

    // Metering is universal and still happened — this is a dedup of the MONEY,
    // not a skipped settlement.
    expect(res.billed).toBe(true);
    expect(res.micros).toBeGreaterThan(0);
    expect(res.idempotencyKey).toBe(key);
    expect(await eventCount(id)).toBeGreaterThan(0);

    // Nothing moved, and the caller is told so.
    expect(res.debited).toBe(false);
    expect(res.debitedMicros).toBe(0);
    expect(await rowsForKey(key)).toBe(1);
    expect(await usageRows(ORG)).toBe(rowsBefore);
    expect(await balance(ORG)).toBe(balBefore);
    // The assertion that fails without the fix: the cash truth counted a charge
    // that never happened.
    expect(await debitedMicros(ORG, period)).toBe(ALREADY_DEBITED);
  });

// ── 2. reconciliation stays clean afterwards ──────────────────────────────

dbTest('reconcileAccruals reports no ledger_mismatch after a deduped debit', async () => {
  const ORG = await newOrg();
  const id = await seed(ORG, 120);
  const period = thisPeriod();
  const key = await nextFlushKey(id);

  await useCredits({ orgId: ORG, amountMicros: ALREADY_DEBITED, idempotencyKey: key, metadata: { period } });
  await pg!`INSERT INTO billing_usage_period_org
              (org_id, period_start, accrued_micros, debited_micros, settle_count)
            VALUES (${ORG}, ${period}::timestamptz, ${SEEDED_ACCRUAL}, ${ALREADY_DEBITED}, 1)`;

  await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  });

  // The counter and the ledger row it was written beside still agree exactly,
  // so the report that gates the enforcement rollout has nothing to say about
  // this org. Without the fix the counter is ALREADY_DEBITED + the interval and
  // the ledger is ALREADY_DEBITED, which reads as `ledger_mismatch` on billing
  // that is correct.
  const r = await reconcileAccruals(db);
  expect(r.findings.filter((f) => f.orgId === ORG)).toEqual([]);
});

// ── 3. no replay protection == no settlement ──────────────────────────────

dbTest('the flush DEFERS instead of debiting when the ledger dedup guard is not enforcing', async () => {
  const ORG = await newOrg();
  const id = await seed(ORG, 120);
  const period = thisPeriod();
  const wmBefore = await billedThrough(id);
  const balBefore = await balance(ORG);

  // Preconditions, stated rather than assumed: this database really does have
  // the guard, so the refusal below is caused by the injected state and by
  // nothing else.
  expect(await ledgerDedupReady()).toBe(true);
  setLedgerGuardProbeSource(NO_INDEXES);
  expect(await ledgerDedupReady()).toBe(false);

  const { out: res, log } = await withErrorLog(() => finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  }));

  expect(res.deferred).toBe(true);
  expect(res.billed).toBe(false);
  expect(res.debitedMicros).toBe(0);
  expect(log).toContain('refusing to settle');
  expect(log).toContain('dedup guard is NOT enforcing');

  // Nothing was written and nothing was charged...
  expect(await usageRows(ORG)).toBe(0);
  expect(await balance(ORG)).toBe(balBefore);
  expect(await eventCount(id)).toBe(0);
  expect(await debitedMicros(ORG, period)).toBeNull();
  // ...and the watermark did NOT move, which is what makes this a deferral
  // rather than an interval given away for free.
  expect(await billedThrough(id)).toBe(wmBefore);

  // Repair the index and the same interval settles, in full.
  setLedgerGuardProbeSource(null);
  const after = await withErrorLog(() => finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  }));
  expect(after.out.deferred).toBe(false);
  expect(after.out.debitedMicros).toBeGreaterThan(0);
  expect(balBefore - (await balance(ORG))).toBe(after.out.debitedMicros);
  expect(await debitedMicros(ORG, period)).toBe(after.out.debitedMicros);
});

dbTest('the sampler DEFERS instead of debiting when the ledger dedup guard is not enforcing', async () => {
  const ORG = await newOrg();
  const id = await seed(ORG, 150);
  const period = thisPeriod();
  const wmBefore = await billedThrough(id);
  const balBefore = await balance(ORG);

  setLedgerGuardProbeSource(NO_INDEXES);
  const { log } = await withErrorLog(() => sampleUptime(ON(ORG)));

  expect(log).toContain('refusing to settle');
  expect(log).toContain('dedup guard is NOT enforcing');
  expect(await usageRows(ORG)).toBe(0);
  expect(await balance(ORG)).toBe(balBefore);
  expect(await eventCount(id)).toBe(0);
  expect(await debitedMicros(ORG, period)).toBeNull();
  expect(await billedThrough(id)).toBe(wmBefore);

  // Still billable next cycle: the seconds the refused cycle would have billed
  // are simply billed by the one after it.
  setLedgerGuardProbeSource(null);
  await sampleUptime(ON(ORG));
  expect(await eventCount(id)).toBeGreaterThan(0);
  expect(await usageRows(ORG)).toBe(1);
  const charged = balBefore - (await balance(ORG));
  expect(charged).toBeGreaterThan(0);
  // And the cash truth equals the money that actually moved.
  expect(await debitedMicros(ORG, period)).toBe(charged);
  expect((await reconcileAccruals(db)).findings.filter((f) => f.orgId === ORG)).toEqual([]);
});

// ── 4. the guard is asked only when a debit is actually owed ──────────────

dbTest('an unenforced org is still metered while the guard is broken — the refusal is scoped to money',
  async () => {
    // Halting metering on every database that never ran the second migration
    // lane would be a far larger regression than the double-charge this
    // prevents, so the guard is consulted only where a ledger row would be
    // written.
    const ORG = await newOrg();
    const id = await seed(ORG, 120);
    setLedgerGuardProbeSource(NO_INDEXES);

    const res = await finalizeInterval({
      spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false,
      flags: { enforced: false, allowlist: null },
    });

    expect(res.deferred).toBe(false);
    expect(res.billed).toBe(true);
    expect(res.micros).toBeGreaterThan(0);
    expect(res.debitedMicros).toBe(0);
    expect(await usageRows(ORG)).toBe(0);
    expect(await balance(ORG)).toBe(START_BALANCE);
  });
