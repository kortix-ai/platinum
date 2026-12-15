// Monthly usage statements against a REAL Postgres, with Stripe faked the way
// Stripe behaves: a repeated idempotency key replays the stored response, and a
// repeated key with a DIFFERENT body is an error.
//
// What needs the real database: the claim (INSERT ... ON CONFLICT DO NOTHING
// RETURNING) is what makes "exactly one invoice per org and month" true under
// concurrency; the region reports are an upsert keyed on (org, month, region);
// the completeness check reads the global period row; the invoice mirror writes
// billing_invoices with source 'usage'.
//
// Run: bun test src/usageInvoices.int.test.ts

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

const RUN = `${process.pid}_${Date.now().toString(36)}`;
const NOV = Date.UTC(2026, 10, 1);
const AFTER_NOV = Date.UTC(2026, 11, 1, 7);          // Dec 1, 07:00 UTC: past the 6 h delay

const state = {
  flagAll: false,
  // flags.billing_enforced: on, as in Production; one test turns it off.
  // null after this file: mock.module is process-wide, and the files that run
  // after it must read the real flag.
  enforced: true as boolean | null,
  overrides: {} as Record<string, any>,
  // This region's (eu-west's, in prod) share per org, as getOrgPeriodUsage reports it.
  local: {} as Record<string, Record<string, { units: number; micros: number }>>,
};

const cfg = { ...(await import('./config')) };
mock.module('./config', () => ({
  ...cfg,
  cfgBool: (k: string) => (k === 'flags.usage_invoices' ? state.flagAll
    : k === 'flags.billing_enforced' && state.enforced !== null ? state.enforced : cfg.cfgBool(k)),
  cfgJson: (k: string) => (k === 'limits.org_overrides' ? state.overrides : cfg.cfgJson(k)),
}));

const realBilling = { ...(await import('./billing')) };
mock.module('./billing', () => ({
  ...realBilling,
  getOrgPeriodUsage: async (orgId: string) => {
    const by_event = state.local[orgId] ?? {};
    const total = Object.values(by_event).reduce((s, v) => s + v.micros, 0);
    return { since: new Date(NOV).toISOString(), by_event, total_micros: total, total_usd: total / 1e6 };
  },
}));

// ── a Stripe that replays by key ───────────────────────────────────────────
const stripe = {
  keys: new Map<string, { body: string; result: any }>(),
  invoices: new Map<string, any>(),
  calls: [] as { op: string; key: string; body: any }[],
  failItemAt: -1,
  seq: 0,
};
function idem<T>(op: string, key: string, body: any, make: () => T): T {
  stripe.calls.push({ op, key, body });
  const prev = stripe.keys.get(key);
  const b = JSON.stringify(body);
  if (prev) {
    if (prev.body !== b) throw Object.assign(new Error(`idempotency_error on ${key}`), { type: 'StripeIdempotencyError' });
    return prev.result;
  }
  const result = make();
  stripe.keys.set(key, { body: b, result });
  return result;
}
mock.module('./stripe', () => ({
  billingConfigured: () => true,
  getStripe: () => ({
    invoices: {
      create: async (body: any, opts: any) => idem('inv.create', opts.idempotencyKey, body, () => {
        const id = `in_test_${RUN}_${++stripe.seq}`;
        const inv = { id, status: 'draft', customer: body.customer, metadata: body.metadata, lines: [] as any[], number: null, currency: 'usd', amount_due: 0, amount_paid: 0, created: Math.floor(Date.now() / 1000) };
        stripe.invoices.set(id, inv);
        return { ...inv };
      }),
      finalizeInvoice: async (id: string, body: any, opts: any) => idem('inv.finalize', opts.idempotencyKey, { id, ...body }, () => {
        const inv = stripe.invoices.get(id);
        const total = inv.lines.reduce((s: number, l: any) => s + l.amount, 0);
        if (total < 0) throw new Error('a negative invoice total cannot be finalized');
        Object.assign(inv, {
          status: total === 0 ? 'paid' : 'open', number: `USG-${stripe.seq}`, amount_due: total,
          hosted_invoice_url: `https://invoice.example/${id}`, invoice_pdf: `https://invoice.example/${id}/pdf`,
          status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
        });
        return { ...inv };
      }),
    },
    invoiceItems: {
      create: async (body: any, opts: any) => {
        const i = Number(String(opts.idempotencyKey).split(':item:')[1]);
        if (i === stripe.failItemAt) { stripe.failItemAt = -1; throw new Error('stripe: connection reset'); }
        return idem('item.create', opts.idempotencyKey, body, () => {
          stripe.invoices.get(body.invoice).lines.push({ amount: body.amount, description: body.description });
          return { id: `ii_${opts.idempotencyKey}` };
        });
      },
    },
  }),
}));

const {
  CHARGE_LAG_MS, claimStatement, issueStatement, passMonths, previewStatement, regionalReportPass, reportRegionUsage, statementOrgs, statementPass,
} = await import('./usageInvoices');

let pg: ReturnType<typeof postgres>;
const orgs: string[] = [];

// One org's November: $154.85 metered in this region, $418.94 in the other.
const EU = {
  'sandbox.uptime/storage': { units: 10_451_929_016, micros: 104_870_000 },
  'sandbox.uptime/ram_gib': { units: 189_672, micros: 570_000 },
  'sandbox.uptime/cpu': { units: 47_418, micros: 420_000 },
  'inference.tokens/input_mtok': { units: 1_450_812, micros: 48_990_000 },
};
const US = {
  'sandbox.uptime/cpu': { units: 24_032_702, micros: 216_300_000 },
  'sandbox.uptime/ram_gib': { units: 49_316_784, micros: 147_950_000 },
  'sandbox.uptime/storage': { units: 8_611_574_293, micros: 54_690_000 },
};
const EU_MICROS = 154_850_000;
const US_MICROS = 418_940_000;

async function newOrg(label: string, opts: { customer?: boolean; accrued?: number; charged?: number } = {}): Promise<string> {
  const id = await makeOrg(pg, { id: `org_usg_${label}_${RUN}` });
  orgs.push(id);
  if (opts.customer !== false) {
    await pg`INSERT INTO billing_customers (org_id, stripe_customer_id, email, created_at)
             VALUES (${id}, ${'cus_' + label + '_' + RUN}, ${'billing@example.com'}, now())`;
  }
  const accrued = opts.accrued ?? EU_MICROS + US_MICROS;
  if (accrued > 0) {
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count, volume_accrued_micros, updated_at)
             VALUES (${id}, ${new Date(NOV).toISOString()}::timestamptz, ${accrued}, ${accrued}, 1, 0, now())`;
    await charge(id, opts.charged ?? accrued);
  }
  return id;
}

let ledgerSeq = 0;
/** A usage debit in the ledger: what the balance was charged. November's by default, landing Nov 30. */
async function charge(orgId: string, micros: number, opts: { period?: number; at?: number } = {}) {
  if (micros <= 0) return;
  await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, metadata, created_at)
           VALUES (${`cl_usg_${RUN}_${++ledgerSeq}`}, ${orgId}, ${-micros}, 0, 'usage',
                   ${pg.json({ period: new Date(opts.period ?? NOV).toISOString() })},
                   ${new Date(opts.at ?? Date.UTC(2026, 10, 30, 23)).toISOString()}::timestamptz)`;
}

/** What the us-east leader's pass writes for its share. */
async function usReports(orgId: string) {
  await pg`INSERT INTO billing_usage_region_reports (org_id, month, region, usage, total_micros, reported_at)
           VALUES (${orgId}, ${new Date(NOV).toISOString()}::timestamptz, 'us-east', ${pg.json(US)}, ${US_MICROS}, now())`;
}

const claim = async (orgId: string) =>
  (await pg`SELECT state, reason, stripe_invoice_id, invoice_number, usage_cents, lines FROM billing_usage_invoices
             WHERE org_id = ${orgId} AND month = ${new Date(NOV).toISOString()}::timestamptz`)[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

afterAll(async () => {
  state.enforced = null;
  if (!DB_READY) return;
  for (const o of orgs) await cleanupOrg(pg, o);
  await pg.end();
});

beforeEach(() => {
  state.flagAll = false;
  state.enforced = true;
  state.overrides = {};
  state.local = {};
  stripe.calls = [];
  stripe.failItemAt = -1;
});

dbTest('a statement waits for every region\'s share, then raises ONE invoice that totals exactly $0', async () => {
  const org = await newOrg('wait');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);

  // Only this region's $154.85 of the $573.79 the global period row holds.
  const early = await issueStatement(org, NOV, AFTER_NOV);
  expect(early.status).toBe('incomplete');
  expect(stripe.calls).toHaveLength(0);
  expect(await claim(org)).toBeUndefined();

  await usReports(org);
  const r = await issueStatement(org, NOV, AFTER_NOV);
  expect(r.status).toBe('issued');

  const creates = stripe.calls.filter((c) => c.op === 'inv.create');
  expect(creates).toHaveLength(1);
  expect(creates[0].body.metadata).toEqual({ org_id: org, source: 'usage', usage_month: '2026-11' });
  expect(creates[0].body.pending_invoice_items_behavior).toBe('exclude');
  expect(creates[0].body.auto_advance).toBe(false);
  const items = stripe.calls.filter((c) => c.op === 'item.create').map((c) => c.body);
  expect(items.map((i) => [i.description, i.amount])).toEqual([
    ['Compute: 6,689 vCPU-hours', 21672],
    ['Sandbox disk: 7,254 GiB-months', 15956],
    ['Memory: 13,752 GiB-hours', 14852],
    ['AI inference: 1,450,812 tokens', 4899],
    ['Charged to your Platinum credit balance', -57379],
  ]);
  expect(items.reduce((s, i) => s + i.amount, 0)).toBe(0);
  expect(items.every((i) => i.period.start === NOV / 1000)).toBe(true);

  const row = await claim(org);
  expect(row.state).toBe('issued');
  expect(row.usage_cents).toBe(57379);
  const inv = (await pg`SELECT source, status, org_id FROM billing_invoices WHERE id = ${row.stripe_invoice_id}`)[0];
  expect(inv).toEqual({ source: 'usage', status: 'paid', org_id: org });
});

dbTest('two callers at once raise ONE invoice, and a later call is told it already exists', async () => {
  const org = await newOrg('race');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);

  const [a, b] = await Promise.all([issueStatement(org, NOV, AFTER_NOV), issueStatement(org, NOV, AFTER_NOV)]);
  // The loser either lost the INSERT (busy) or arrived after the winner finished (already).
  const statuses = [a.status, b.status];
  expect(statuses.filter((x) => x === 'issued')).toHaveLength(1);
  expect(statuses.filter((x) => x !== 'issued').every((x) => x === 'busy' || x === 'already')).toBe(true);
  expect(stripe.calls.filter((c) => c.op === 'inv.create')).toHaveLength(1);

  const again = await issueStatement(org, NOV, AFTER_NOV);
  expect(again.status).toBe('already');
  expect(stripe.calls.filter((c) => c.op === 'inv.create')).toHaveLength(1);
});

dbTest('the claim: of five callers racing for one (org, month), exactly one wins, and a later one loses too', async () => {
  const org = await newOrg('claim');
  const line = [{ description: 'Compute: 1 vCPU-hours', amount_cents: 3, keys: ['sandbox.uptime/cpu'] }];
  const won = await Promise.all(Array.from({ length: 5 }, () => claimStatement(org, NOV, line, 3, 'cus_x')));
  expect(won.filter(Boolean)).toHaveLength(1);
  expect(await claimStatement(org, NOV, line, 3, 'cus_x')).toBe(false);
  expect((await claim(org)).state).toBe('issuing');
});

dbTest('no statement for an org whose balance was never debited: an internal org, or billing not enforced', async () => {
  // Accruals are written whether or not an org is enforced; only the debit
  // depends on it. Every region reported and the totals match, so without this
  // check both orgs would get "Charged to your Platinum credit balance".
  const internal = await newOrg('internal');
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ internal: 'true' })} WHERE id = ${internal}`;
  state.local[internal] = EU;
  await reportRegionUsage(internal, NOV);
  await usReports(internal);
  expect((await previewStatement(internal, NOV)).complete).toBe(true);
  expect(await issueStatement(internal, NOV, AFTER_NOV)).toEqual({ status: 'skipped', reason: 'not_billed' });
  expect(stripe.calls).toHaveLength(0);
  // Not recorded: the answer is read at statement time and may change.
  expect(await claim(internal)).toBeUndefined();

  // Enforcement off for an hour (billing.mode moved off live): skipped, and
  // NOT for good. The same org's statement is raised once enforcement is back.
  state.enforced = false;
  const org = await newOrg('unenforced');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);
  expect(await issueStatement(org, NOV, AFTER_NOV)).toEqual({ status: 'skipped', reason: 'not_billed' });
  expect(stripe.calls).toHaveLength(0);
  expect(await claim(org)).toBeUndefined();
  state.enforced = true;
  expect((await issueStatement(org, NOV, AFTER_NOV)).status).toBe('issued');
});

dbTest('no statement for a month the balance was not charged in full: only what the ledger holds for THAT month counts', async () => {
  // Enforced now, but enforced only from mid-month: metered $573.79, charged
  // $40.50. Every region reported and the totals match, so without this check
  // the statement would say all $573.79 was charged to the balance.
  const org = await newOrg('partial', { charged: 40_500_000 });
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);
  expect((await previewStatement(org, NOV)).complete).toBe(true);
  expect(await issueStatement(org, NOV, AFTER_NOV)).toEqual({ status: 'skipped', reason: 'not_charged', charged_usd: 40.5, usage_usd: 573.79 });
  expect(stripe.calls).toHaveLength(0);
  // Not recorded while a late debit can still land.
  expect(await claim(org)).toBeUndefined();

  // Debits that are not November's: October's period, and one stamped November
  // that landed after the lag window. Neither makes November charged.
  const rest = EU_MICROS + US_MICROS - 40_500_000;
  await charge(org, rest, { period: Date.UTC(2026, 9, 1), at: Date.UTC(2026, 10, 2) });
  await charge(org, rest, { at: Date.UTC(2027, 0, 20) });
  expect((await issueStatement(org, NOV, AFTER_NOV)).status).toBe('skipped');
  expect(await claim(org)).toBeUndefined();

  // The rest of November's debit lands (a settlement shipped late): raised.
  await charge(org, rest, { at: Date.UTC(2026, 11, 1, 3) });
  expect((await issueStatement(org, NOV, AFTER_NOV)).status).toBe('issued');

  // Once no late debit can land (35 days after the month), the answer is
  // settled and recorded, so the passes stop asking.
  const never = await newOrg('never', { charged: 0 });
  state.local[never] = EU;
  await reportRegionUsage(never, NOV);
  await usReports(never);
  const settled = Date.UTC(2026, 11, 1) + CHARGE_LAG_MS;
  expect(await claim(never)).toBeUndefined();
  const calls = stripe.calls.length;
  expect((await issueStatement(never, NOV, settled)).status).toBe('skipped');
  expect(await claim(never)).toMatchObject({ state: 'skipped', reason: 'not_charged' });
  expect(stripe.calls.length).toBe(calls);
});

dbTest('a region seen this month that has not reported THIS org yet holds the statement, even within tolerance', async () => {
  // A big org whose total is met to within 0.1% while a small region has not
  // reported it: the total alone would call it complete and drop that region.
  const big = await newOrg('big', { accrued: EU_MICROS + US_MICROS + 100_000 });
  const other = await newOrg('seen');
  await pg`INSERT INTO billing_usage_region_reports (org_id, month, region, usage, total_micros, reported_at)
           VALUES (${other}, ${new Date(NOV).toISOString()}::timestamptz, 'ap-south', ${pg.json({})}, 0, now())`;
  state.local[big] = EU;
  await reportRegionUsage(big, NOV);
  await usReports(big);
  const p = await previewStatement(big, NOV);
  expect(p.missing_regions).toEqual(['ap-south']);
  expect(p.complete).toBe(false);
  expect((await issueStatement(big, NOV, AFTER_NOV)).status).toBe('incomplete');
  await pg`INSERT INTO billing_usage_region_reports (org_id, month, region, usage, total_micros, reported_at)
           VALUES (${big}, ${new Date(NOV).toISOString()}::timestamptz, 'ap-south',
                   ${pg.json({ 'sandbox.egress/egress_bytes': { units: 1, micros: 100_000 } })}, 100000, now())`;
  expect((await previewStatement(big, NOV)).complete).toBe(true);
  // Leave no 'ap-south' behind for the tests after this one.
  await pg`DELETE FROM billing_usage_region_reports WHERE region = 'ap-south'`;
});

dbTest('a Stripe failure mid-sequence resumes with the same lines and keys, and Stripe replays instead of duplicating', async () => {
  const org = await newOrg('resume');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);

  stripe.failItemAt = 2;
  const first = await issueStatement(org, NOV, AFTER_NOV);
  expect(first.status).toBe('failed');
  const mid = await claim(org);
  expect(mid.state).toBe('issuing');
  expect(mid.stripe_invoice_id).toBeTruthy();

  // The other region re-reports a different figure meanwhile: the resume must
  // still send what the claim froze, or Stripe would refuse the replay.
  await pg`UPDATE billing_usage_region_reports SET usage = ${pg.json({ ...US, 'sandbox.uptime/cpu': { units: 1, micros: 1 } })}
            WHERE org_id = ${org} AND region = 'us-east'`;

  // Inside the lease the claim is someone else's.
  expect((await issueStatement(org, NOV, Date.now())).status).toBe('busy');

  const resumed = await issueStatement(org, NOV, Date.now() + 11 * 60_000);
  expect(resumed.status).toBe('issued');
  const invoiceIds = new Set(stripe.calls.filter((c) => c.op === 'inv.create').map((c) => c.key));
  expect(invoiceIds.size).toBe(1);
  expect(new Set([...stripe.invoices.values()].filter((i) => i.metadata?.org_id === org).map((i) => i.id)).size).toBe(1);
  const done = await claim(org);
  expect(done.state).toBe('issued');
  expect(done.stripe_invoice_id).toBe(mid.stripe_invoice_id);
});

dbTest('a claim older than Stripe\'s key window is parked as stuck and never retried', async () => {
  const org = await newOrg('stuck');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);
  stripe.failItemAt = 0;
  expect((await issueStatement(org, NOV, AFTER_NOV)).status).toBe('failed');
  await pg`UPDATE billing_usage_invoices SET created_at = now() - interval '24 hours', updated_at = now() - interval '24 hours'
            WHERE org_id = ${org}`;
  const calls = stripe.calls.length;
  const r = await issueStatement(org, NOV, Date.now());
  expect(r.status).toBe('stuck');
  expect(stripe.calls.length).toBe(calls);
  expect((await claim(org)).state).toBe('stuck');
});

dbTest('no usage, or no Stripe customer, is a settled skip with no Stripe call', async () => {
  const idle = await newOrg('idle', { accrued: 0 });
  expect(await issueStatement(idle, NOV, AFTER_NOV)).toEqual({ status: 'skipped', reason: 'no_usage' });
  const nocust = await newOrg('nocust', { customer: false });
  state.local[nocust] = EU;
  await reportRegionUsage(nocust, NOV);
  await usReports(nocust);
  expect(await issueStatement(nocust, NOV, AFTER_NOV)).toEqual({ status: 'skipped', reason: 'no_customer' });
  expect(stripe.calls).toHaveLength(0);
  // Not a verdict: no claim row, so the statement is raised once a card is added.
  expect(await claim(nocust)).toBeUndefined();
  expect((await claim(idle)).state).toBe('skipped');
  await pg`INSERT INTO billing_customers (org_id, stripe_customer_id, email, created_at)
           VALUES (${nocust}, ${'cus_late_' + RUN}, ${'billing@example.com'}, now())`;
  expect((await issueStatement(nocust, NOV, AFTER_NOV)).status).toBe('issued');
});

dbTest('who gets a statement: a per-org grant, the global flag, and an org that opted out of it', async () => {
  const granted = await newOrg('grant');
  const other = await newOrg('other');
  const optedOut = await newOrg('optout');
  state.overrides = { [granted]: { usageInvoices: true } };
  let due = await statementOrgs(NOV);
  expect(due).toContain(granted);
  expect(due).not.toContain(other);

  state.flagAll = true;
  state.overrides = { [optedOut]: { usageInvoices: false } };
  due = await statementOrgs(NOV);
  expect(due).toContain(granted);
  expect(due).toContain(other);
  expect(due).not.toContain(optedOut);
});

dbTest('the region pass reports each due org once; the global pass then raises its statement', async () => {
  const org = await newOrg('pass');
  state.overrides = { [org]: { usageInvoices: true } };
  state.local[org] = EU;
  await usReports(org);

  // Before the month has closed (plus the delay) nothing happens.
  expect((await regionalReportPass(Date.UTC(2026, 11, 1, 3))).reported).toBe(0);

  const first = await regionalReportPass(AFTER_NOV);
  expect(first).toEqual({ months: ['2026-11', '2026-10', '2026-09'], reported: 1 });

  // A settlement lands after the first report: the global total grows, the
  // statement waits, and the next pass REFRESHES this region's share.
  await pg`UPDATE billing_usage_period_org SET accrued_micros = accrued_micros + 2000000
            WHERE org_id = ${org} AND period_start = ${new Date(NOV).toISOString()}::timestamptz`;
  await charge(org, 2_000_000, { at: Date.UTC(2026, 11, 1, 2) });
  expect((await previewStatement(org, NOV)).complete).toBe(false);
  state.local[org] = { ...EU, 'sandbox.egress/egress_bytes': { units: 5 * 2 ** 30, micros: 2_000_000 } };
  expect((await regionalReportPass(AFTER_NOV)).reported).toBe(1);

  const preview = await previewStatement(org, NOV);
  expect(preview.complete).toBe(true);
  expect(preview.regions.map((r) => r.region).sort()).toEqual(['home', 'us-east']);

  const pass = await statementPass(AFTER_NOV);
  expect(pass.issued).toBe(1);
  const row = await claim(org);
  expect(row.state).toBe('issued');
  expect(row.lines.map((l: any) => l.description)).toContain('Network egress: 5 GiB');
  expect((await statementPass(AFTER_NOV)).issued).toBe(0);
  // Claimed: the share is frozen in the claim and no longer refreshed.
  expect((await regionalReportPass(AFTER_NOV)).reported).toBe(0);
});

dbTest('the passes look back three closed months, each only once its statement delay has passed', async () => {
  expect(passMonths(AFTER_NOV)).toEqual([NOV, Date.UTC(2026, 9, 1), Date.UTC(2026, 8, 1)]);
  // Dec 1 03:00: November is closed but inside its delay; October and earlier are not.
  expect(passMonths(Date.UTC(2026, 11, 1, 3))).toEqual([Date.UTC(2026, 9, 1), Date.UTC(2026, 8, 1)]);
  // January still raises a November statement that was waiting.
  expect(passMonths(Date.UTC(2027, 0, 10))).toContain(NOV);
});

dbTest('a claim being driven right now is never parked as stuck', async () => {
  const org = await newOrg('lease');
  state.local[org] = EU;
  await reportRegionUsage(org, NOV);
  await usReports(org);
  stripe.failItemAt = 0;
  expect((await issueStatement(org, NOV, AFTER_NOV)).status).toBe('failed');
  // Old enough to be past the key window, but touched a moment ago: someone holds the lease.
  await pg`UPDATE billing_usage_invoices SET created_at = now() - interval '24 hours' WHERE org_id = ${org}`;
  expect((await issueStatement(org, NOV, Date.now())).status).toBe('busy');
  expect((await claim(org)).state).toBe('issuing');
});
