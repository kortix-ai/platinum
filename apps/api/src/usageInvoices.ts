// MONTHLY USAGE STATEMENTS: one Stripe invoice per org per month, one line per
// resource, total $0.
//
// A payment invoice says how much money came in. It cannot say what that money
// bought, and a customer's accountant asks exactly that. This raises, after a
// month closes, a document listing what the org's credit balance was charged
// for (compute, memory, disk, egress, ...) with quantities, and a balance line
// that brings it to $0: the money is already invoiced once, by the purchase or
// top-up that brought it in (usageInvoiceLines.ts).
//
// ── THE HARD PART IS REGIONS ────────────────────────────────────────────────
// Usage rows are REGIONAL (db/ownership.ts): each control plane meters what
// runs on its hosts into its own database. The global database only receives
// each region's money as a monthly TOTAL (billing_usage_period_org, through the
// settlement outbox), with no per-resource split. Measured on prod for one org,
// 2026-11-01..12-14: $694.35 metered in us-east, $154.85 in eu-west; read from
// eu-west alone, $694.36 of it was one line called "other_regions".
//
// So each REGION reports its own share: its leader reads the org's exact month
// from its own database (getOrgPeriodUsage, the same reader spend limits use)
// and writes it into the GLOBAL table billing_usage_region_reports, one row per
// (org, month, region). The hot settlement path is untouched.
//
// The invoicer (home region, global leader) knows a statement is COMPLETE
// without knowing which regions exist: the reports must add up to the global
// period total, which every region's settlements have already shipped into.
// A region that has not reported yet leaves the sum short, and the statement
// waits. On prod, 2026-11 for that org: global $573.05 + $0.74 volume.
//
// ── EXACTLY ONE INVOICE PER (org, month) ───────────────────────────────────
// billing_usage_invoices is the claim: INSERT ... ON CONFLICT DO NOTHING
// RETURNING decides who raises it, before any Stripe call. The claim row holds
// the lines it will send, so a resumed run sends byte-identical parameters
// under the same idempotency keys and Stripe replays instead of creating a
// second invoice. Past Stripe's 24 h key retention a replay would create a new
// one, so an unfinished claim older than that is parked as 'stuck' for an
// operator instead of retried.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { getOrgPeriodUsage } from './billing';
import { cfgBool, cfgJson, K } from './config';
import { billingConfigured, getStripe } from './stripe';
import { upsertInvoice } from './billingInvoices';
import { billingAudit } from './billingOrders';
import { billingEnforcedFor, liveFlags } from './billingGate';
import { PT_REGION } from './cpRegion';
import { orgCustomFields } from './billingDocText';
import {
  mergeUsage, monthKey, monthLabel, monthRange, nextMonth, previousMonth, statementLines, usageMicros,
  type StatementLine, type UsageAmounts,
} from './usageInvoiceLines';

type Executor = { execute: (q: any) => Promise<any> };

/** How long after a month closes before its statement is raised. Settlements
 *  stamp `ts` inside their own transaction, so a row for the last second of the
 *  month commits a few seconds into the next one; hours of margin cost nothing. */
export const STATEMENT_DELAY_MS = 6 * 3600_000;
/** Stripe keeps an idempotency key for 24 h. A claim must finish inside that. */
const RESUME_WINDOW_MS = 23 * 3600_000;
/** A claim nobody has touched for this long is free to be resumed. */
const LEASE_MS = 10 * 60_000;

const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));

/**
 * The name this control plane's database reports under: PT_REGION, the same
 * scope the region leader is elected in, so exactly one writer per database.
 * NOT the public region: two datacenters with their own databases can map to
 * one public region, and their reports would overwrite each other.
 */
export function usageRegionKey(): string {
  return PT_REGION || 'home';
}

/**
 * Is this org's statement raised? The org's own override wins either way;
 * otherwise flags.usage_invoices. Never throws: a broken overrides map reads as
 * the flag.
 */
export function usageInvoicesEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { usageInvoices?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.usageInvoices; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.USAGE_INVOICES); } catch { return false; }
}

/** How many closed months the passes look back over: a statement still waiting
 *  (a region's leader was down), a claim to resume, or one to park as stuck is
 *  not dropped the moment the calendar turns. */
export const LOOKBACK_MONTHS = 3;

/** The closed months a pass at `nowMs` works on, newest first: each one's
 *  statement delay has passed. */
export function passMonths(nowMs: number): number[] {
  const out: number[] = [];
  let m = previousMonth(nowMs);
  for (let i = 0; i < LOOKBACK_MONTHS; i++) {
    if (nowMs >= nextMonth(m) + STATEMENT_DELAY_MS) out.push(m);
    m = previousMonth(m);
  }
  return out;
}

/** getOrgPeriodUsage's by_event, with every value a finite number. */
function normalizeByEvent(byEvent: Record<string, any> | null | undefined): UsageAmounts {
  const usage: UsageAmounts = {};
  for (const [k, v] of Object.entries(byEvent ?? {})) {
    const units = Number(v?.units), micros = Number(v?.micros);
    usage[k] = { units: Number.isFinite(units) ? units : 0, micros: Number.isFinite(micros) ? micros : 0 };
  }
  return usage;
}

/**
 * The orgs a statement is due for, for one month: those with usage in it and
 * the feature on. Read from the global period rows (replicated to every
 * region), so every region and the invoicer agree on the list.
 */
export async function statementOrgs(monthMs: number, ex: Executor = db): Promise<string[]> {
  let granted: string[] = [];
  try {
    const map = cfgJson<Record<string, { usageInvoices?: unknown }>>(K.ORG_OVERRIDES) || {};
    granted = Object.entries(map).filter(([, v]) => v?.usageInvoices === true).map(([k]) => k);
  } catch { granted = []; }
  let all = false;
  try { all = cfgBool(K.USAGE_INVOICES); } catch { all = false; }
  if (!all && !granted.length) return [];
  const rows = rowsOf(await ex.execute(sql`
    SELECT org_id FROM billing_usage_period_org
     WHERE period_start = ${new Date(monthMs).toISOString()}::timestamptz
       AND (accrued_micros > 0 OR volume_accrued_micros > 0)
       ${all ? sql`` : sql`AND org_id IN (${sql.join(granted.map((g) => sql`${g}`), sql`, `)})`}
     ORDER BY org_id
  `));
  return rows.map((r) => String(r.org_id)).filter((o) => usageInvoicesEnabled(o));
}

// ── the regional half ─────────────────────────────────────────────────────

/** Read this region's exact month for one org and record it globally. */
export async function reportRegionUsage(orgId: string, monthMs: number, ex: Executor = db): Promise<{ region: string; total_micros: number; usage: UsageAmounts }> {
  const usage = normalizeByEvent((await getOrgPeriodUsage(orgId, monthMs, ex))?.by_event);
  const total = usageMicros(usage);
  const region = usageRegionKey();
  await dbGlobal.execute(sql`
    INSERT INTO billing_usage_region_reports (org_id, month, region, usage, total_micros, reported_at)
    VALUES (${orgId}, ${new Date(monthMs).toISOString()}::timestamptz, ${region},
            ${JSON.stringify(usage)}::jsonb, ${total}, now())
    ON CONFLICT (org_id, month, region) DO UPDATE
       SET usage = EXCLUDED.usage, total_micros = EXCLUDED.total_micros, reported_at = now()
  `);
  return { region, total_micros: total, usage };
}

/**
 * The regional pass. For each closed month in the lookback, (re)records this
 * region's share for every due org whose statement is not claimed yet.
 *
 * REFRESHED, not written once: a settlement that lands after the first report
 * (a deferred volume receipt, a late shipment) grows the global period total
 * past the stored share, and a share written once would then hold the statement
 * forever, or let it be raised short. Once a claim exists its lines are frozen
 * and the share is no longer read, so the refreshing stops there. At most once
 * per pass (hourly) per org.
 */
export async function regionalReportPass(nowMs = Date.now()): Promise<{ months: string[]; reported: number }> {
  const months = passMonths(nowMs);
  let reported = 0;
  for (const month of months) {
    const orgs = await statementOrgs(month);
    if (!orgs.length) continue;
    const claimed = new Set(rowsOf(await dbGlobal.execute(sql`
      SELECT org_id FROM billing_usage_invoices WHERE month = ${new Date(month).toISOString()}::timestamptz
    `)).map((r) => String(r.org_id)));
    for (const org of orgs) {
      if (claimed.has(org)) continue;
      try {
        await reportRegionUsage(org, month);
        reported++;
      } catch (e: any) {
        console.warn(`[usage-invoices] ${org} ${monthKey(month)}: region report failed: ${e?.message ?? e}`);
      }
    }
  }
  if (reported) console.log(`[usage-invoices] region=${usageRegionKey()} reported ${reported} share(s)`);
  return { months: months.map(monthKey), reported };
}

// ── the global half ───────────────────────────────────────────────────────

export interface StatementPreview {
  org_id: string;
  month: string;
  regions: { region: string; total_usd: number; reported_at: string | null; live?: boolean }[];
  global_usd: number;
  reported_usd: number;
  /** Regions that reported SOME org this month but not this one yet. */
  missing_regions: string[];
  complete: boolean;
  lines: StatementLine[];
  usage_cents: number;
}

/** Off by less than a cent, or 0.1%, whichever is larger: the period row and
 *  the usage readers differ by sub-microdollar rounding per settlement. */
const tolerance = (globalMicros: number) => Math.max(10_000, globalMicros * 0.001);

/** How long after a month ends its debits may still land in the ledger. A
 *  settlement ships within minutes (prod 2026-11: the last row landed Dec 1),
 *  but a quarantined outbox row or a volume deferral can take days. Past this,
 *  a month the ledger does not cover is settled as not_charged. */
export const CHARGE_LAG_MS = 35 * 24 * 3600_000;
const PERIOD_STAMP = '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-01T00:00:00(\\.[0-9]{3})?Z$';

/**
 * What the org's balance was actually charged for the month, every meter: the
 * credit ledger's usage rows for that period, by the same period rule as
 * billingReconcile (the row's period stamp, else the month it was written in).
 */
export async function chargedMicros(orgId: string, monthMs: number): Promise<number> {
  const start = new Date(monthMs).toISOString();
  const r = rowsOf(await dbGlobal.execute(sql`
    SELECT COALESCE(-SUM(amount_micros), 0)::bigint AS charged FROM credit_ledger
     WHERE org_id = ${orgId} AND type = 'usage'
       AND created_at >= ${start}::timestamptz
       AND created_at < ${new Date(nextMonth(monthMs) + CHARGE_LAG_MS).toISOString()}::timestamptz
       AND COALESCE(
             CASE WHEN metadata->>'period' ~ ${PERIOD_STAMP} THEN (metadata->>'period')::timestamptz END,
             date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
           ) = ${start}::timestamptz
  `))[0];
  return Number(r?.charged ?? 0);
}

async function globalPeriodMicros(orgId: string, monthMs: number): Promise<number> {
  const r = rowsOf(await dbGlobal.execute(sql`
    SELECT accrued_micros, volume_accrued_micros FROM billing_usage_period_org
     WHERE org_id = ${orgId} AND period_start = ${new Date(monthMs).toISOString()}::timestamptz
  `))[0];
  return Number(r?.accrued_micros ?? 0) + Number(r?.volume_accrued_micros ?? 0);
}

/**
 * Everything the statement would say, from the stored reports. `liveRegion`
 * substitutes a fresh read of THIS region for its stored report (the dry run),
 * so an operator can preview a month no pass has reported yet.
 */
/** Every region that reported any org for the month. One read per pass, not per org. */
export async function regionsSeen(monthMs: number): Promise<string[]> {
  return rowsOf(await dbGlobal.execute(sql`
    SELECT DISTINCT region FROM billing_usage_region_reports
     WHERE month = ${new Date(monthMs).toISOString()}::timestamptz
  `)).map((r) => String(r.region));
}

export async function previewStatement(
  orgId: string, monthMs: number, opts: { live?: boolean; ex?: Executor; seen?: string[] } = {},
): Promise<StatementPreview> {
  const stored = rowsOf(await dbGlobal.execute(sql`
    SELECT region, usage, total_micros, reported_at FROM billing_usage_region_reports
     WHERE org_id = ${orgId} AND month = ${new Date(monthMs).toISOString()}::timestamptz
     ORDER BY region
  `));
  const parts: { region: string; usage: UsageAmounts; reported_at: string | null; live?: boolean }[] =
    stored.map((r) => ({
      region: String(r.region),
      usage: (typeof r.usage === 'string' ? JSON.parse(r.usage) : r.usage) ?? {},
      reported_at: r.reported_at ? new Date(r.reported_at).toISOString() : null,
    }));
  if (opts.live) {
    const here = usageRegionKey();
    const usage = normalizeByEvent((await getOrgPeriodUsage(orgId, monthMs, opts.ex ?? db))?.by_event);
    const i = parts.findIndex((p) => p.region === here);
    const live = { region: here, usage, reported_at: null, live: true };
    if (i >= 0) parts[i] = live; else parts.push(live);
  }
  const merged = mergeUsage(parts.map((p) => p.usage));
  const reported = usageMicros(merged);
  const global = await globalPeriodMicros(orgId, monthMs);
  // Every region's pass reports EVERY due org, so a region seen reporting any
  // org this month owes this one a report too. This catches a small region the
  // total's tolerance would not: on a large org, 0.1% is dollars.
  const seen = opts.seen ?? await regionsSeen(monthMs);
  const have = new Set(parts.map((p) => p.region));
  const missing = seen.filter((r) => !have.has(r)).sort();
  const { lines, usage_cents } = statementLines(merged);
  return {
    org_id: orgId,
    month: monthKey(monthMs),
    regions: parts.map((p) => ({
      region: p.region, total_usd: usageMicros(p.usage) / 1e6, reported_at: p.reported_at, ...(p.live ? { live: true } : {}),
    })),
    global_usd: global / 1e6,
    reported_usd: reported / 1e6,
    missing_regions: missing,
    complete: parts.length > 0 && missing.length === 0 && reported >= global - tolerance(global),
    lines,
    usage_cents,
  };
}

/** The ledger holds the month's usage, to the same tolerance the completeness check allows. */
export function chargedInFull(charged: number, preview: StatementPreview): boolean {
  const usage = Math.round(preview.reported_usd * 1e6);
  return charged >= usage - tolerance(usage);
}

/** The statement already raised for (org, month), if any. */
export async function issuedStatement(orgId: string, monthMs: number): Promise<{ invoice_id: string; number: string | null } | null> {
  const r = rowsOf(await dbGlobal.execute(sql`
    SELECT stripe_invoice_id, invoice_number FROM billing_usage_invoices
     WHERE org_id = ${orgId} AND month = ${new Date(monthMs).toISOString()}::timestamptz AND state = 'issued'
  `))[0];
  return r?.stripe_invoice_id ? { invoice_id: String(r.stripe_invoice_id), number: r.invoice_number ?? null } : null;
}

/** The invoice body. A pure function of the claim, so a resume replays it exactly. */
export function statementInvoiceParams(orgId: string, monthMs: number, customer: string) {
  return {
    customer,
    collection_method: 'charge_automatically',
    currency: 'usd',
    // Stripe must not collect, chase or email on its own schedule. The total is
    // $0, and finalizing a $0 invoice marks it paid.
    auto_advance: false,
    // Nothing but OUR lines: an unrelated pending item on this customer would
    // otherwise be swept onto the statement and turn it into a bill.
    pending_invoice_items_behavior: 'exclude',
    description: `Usage statement for ${monthLabel(monthMs)}: what your Platinum credit balance was charged for. `
      + 'Payments are invoiced separately; nothing is due on this statement.',
    custom_fields: [...orgCustomFields(orgId), { name: 'Usage period', value: monthRange(monthMs) }],
    metadata: { org_id: orgId, source: 'usage', usage_month: monthKey(monthMs) },
  };
}

export function statementItemParams(orgId: string, monthMs: number, customer: string, invoiceId: string, line: StatementLine) {
  return {
    customer,
    invoice: invoiceId,
    amount: line.amount_cents,
    currency: 'usd',
    description: line.description,
    period: { start: Math.floor(monthMs / 1000), end: Math.floor(nextMonth(monthMs) / 1000) - 1 },
    metadata: { org_id: orgId, source: 'usage', usage_month: monthKey(monthMs) },
  };
}

const keyBase = (orgId: string, monthMs: number) => `usage_stmt:${orgId}:${monthKey(monthMs)}:v1`;

export type IssueOutcome =
  | { status: 'issued'; invoice_id: string; number: string | null; preview?: StatementPreview }
  | { status: 'already'; state: string; invoice_id: string | null }
  | { status: 'skipped'; reason: string; charged_usd?: number; usage_usd?: number }
  | { status: 'incomplete'; preview: StatementPreview }
  | { status: 'busy' }
  | { status: 'stuck'; invoice_id: string | null }
  | { status: 'failed'; error: string };

async function setState(orgId: string, monthMs: number, state: string, extra: { reason?: string; invoiceId?: string | null; number?: string | null } = {}) {
  await dbGlobal.execute(sql`
    UPDATE billing_usage_invoices
       SET state = ${state}, reason = COALESCE(${extra.reason ?? null}, reason),
           stripe_invoice_id = COALESCE(${extra.invoiceId ?? null}, stripe_invoice_id),
           invoice_number = COALESCE(${extra.number ?? null}, invoice_number),
           issued_at = CASE WHEN ${state} = 'issued' THEN now() ELSE issued_at END,
           updated_at = now()
     WHERE org_id = ${orgId} AND month = ${new Date(monthMs).toISOString()}::timestamptz
       AND state = 'issuing'
  `);
}

/**
 * Raise one org's statement for one closed month. Safe to call concurrently and
 * repeatedly: the claim row decides, and a resumed claim replays the same Stripe
 * calls under the same keys.
 */
export async function issueStatement(orgId: string, monthMs: number, nowMs = Date.now(), seen?: string[]): Promise<IssueOutcome> {
  const month = new Date(monthMs).toISOString();
  const existing = rowsOf(await dbGlobal.execute(sql`
    SELECT state, lines, stripe_customer_id, stripe_invoice_id, created_at, updated_at
      FROM billing_usage_invoices WHERE org_id = ${orgId} AND month = ${month}::timestamptz
  `))[0];

  let lines: StatementLine[];
  let customer: string;
  if (existing) {
    if (existing.state !== 'issuing') {
      return { status: 'already', state: String(existing.state), invoice_id: existing.stripe_invoice_id ?? null };
    }
    if (nowMs - new Date(existing.created_at).getTime() > RESUME_WINDOW_MS) {
      // Only a claim nobody is driving: a caller finishing its sequence right
      // now must not have its issued invoice recorded as stuck.
      const parked = rowsOf(await dbGlobal.execute(sql`
        UPDATE billing_usage_invoices SET state = 'stuck', reason = 'claim older than the idempotency window', updated_at = now()
         WHERE org_id = ${orgId} AND month = ${month}::timestamptz AND state = 'issuing'
           AND updated_at < ${new Date(nowMs - LEASE_MS).toISOString()}::timestamptz
        RETURNING org_id
      `));
      if (!parked.length) return { status: 'busy' };
      await billingAudit({
        orgId, action: 'billing.usage_statement_stuck', resourceType: 'usage_statement', resourceId: `${orgId}:${monthKey(monthMs)}`,
        metadata: { invoice_id: existing.stripe_invoice_id ?? null }, status: 'error',
      });
      return { status: 'stuck', invoice_id: existing.stripe_invoice_id ?? null };
    }
    // Take the lease: only a claim idle for LEASE_MS may be resumed, so two
    // callers never drive the same sequence at once.
    const lease = rowsOf(await dbGlobal.execute(sql`
      UPDATE billing_usage_invoices SET updated_at = now()
       WHERE org_id = ${orgId} AND month = ${month}::timestamptz AND state = 'issuing'
         AND updated_at < ${new Date(nowMs - LEASE_MS).toISOString()}::timestamptz
      RETURNING lines, stripe_customer_id
    `))[0];
    if (!lease) return { status: 'busy' };
    lines = (typeof lease.lines === 'string' ? JSON.parse(lease.lines) : lease.lines) ?? [];
    customer = String(lease.stripe_customer_id);
  } else {
    // The last line says the balance was charged. For an org whose billing is
    // not enforced (an internal org, enforcement off, or an org outside the
    // enforcement allowlist) the meters accrue but nothing is debited, so that
    // line would be false. Prod 2026-12-14: 3 internal orgs have a Stripe
    // customer. Not recorded, like no_customer: enforcement is read NOW, and an
    // hour with billing.mode off live must not skip months that were debited
    // for good; the next pass asks again. A failed lookup throws (retried too).
    if (!(await billingEnforcedFor(orgId, dbGlobal, liveFlags(), 'throw'))) return { status: 'skipped', reason: 'not_billed' };
    const preview = await previewStatement(orgId, monthMs, { seen });
    if (!preview.complete) {
      // Nothing at all to say is a settled answer, not a wait.
      if (preview.global_usd === 0 && preview.reported_usd === 0) return recordSkip(orgId, monthMs, 'no_usage');
      return { status: 'incomplete', preview };
    }
    if (preview.usage_cents < 1) return recordSkip(orgId, monthMs, 'no_usage');
    // Enforcement read now says nothing about the month itself. An org enforced
    // from mid-October had September and October metered but not, or only
    // partly, debited (prod 2026-12-15: September $156.39 metered, $0 charged;
    // October $350.02, $40.50), and "Charged to your Platinum credit balance"
    // would be false for both. The ledger is what was charged. Recorded only
    // once no late debit can still land; until then the next pass asks again.
    const charged = await chargedMicros(orgId, monthMs);
    if (!chargedInFull(charged, preview)) {
      const figures = { charged_usd: charged / 1e6, usage_usd: preview.reported_usd };
      console.warn(`[usage-invoices] ${orgId} ${monthKey(monthMs)}: not charged in full, $${figures.charged_usd.toFixed(2)} of $${figures.usage_usd.toFixed(2)}`);
      if (nowMs >= nextMonth(monthMs) + CHARGE_LAG_MS) await recordSkip(orgId, monthMs, 'not_charged');
      return { status: 'skipped', reason: 'not_charged', ...figures };
    }
    const cust = rowsOf(await dbGlobal.execute(sql`
      SELECT stripe_customer_id FROM billing_customers WHERE org_id = ${orgId} LIMIT 1
    `))[0]?.stripe_customer_id;
    // Not recorded: the org may add a card tomorrow, and the next pass (within
    // the lookback) raises its statement then.
    if (!cust) return { status: 'skipped', reason: 'no_customer' };
    if (!(await claimStatement(orgId, monthMs, preview.lines, preview.usage_cents, String(cust)))) return { status: 'busy' };
    lines = preview.lines;
    customer = String(cust);
  }

  return raise(orgId, monthMs, customer, lines);
}

/**
 * THE decision of who raises (org, month): one INSERT under the primary key.
 * Exactly one concurrent caller gets `true`; everyone else, now or later, gets
 * `false` and must not call Stripe. The lines are frozen here, so a resume
 * replays exactly what this claim will send.
 */
export async function claimStatement(orgId: string, monthMs: number, lines: StatementLine[], usageCents: number, customer: string): Promise<boolean> {
  const claimed = rowsOf(await dbGlobal.execute(sql`
    INSERT INTO billing_usage_invoices (org_id, month, state, lines, usage_cents, stripe_customer_id, created_at, updated_at)
    VALUES (${orgId}, ${new Date(monthMs).toISOString()}::timestamptz, 'issuing', ${JSON.stringify(lines)}::jsonb,
            ${usageCents}, ${customer}, now(), now())
    ON CONFLICT (org_id, month) DO NOTHING
    RETURNING org_id
  `));
  return claimed.length === 1;
}

async function recordSkip(orgId: string, monthMs: number, reason: string): Promise<IssueOutcome> {
  await dbGlobal.execute(sql`
    INSERT INTO billing_usage_invoices (org_id, month, state, reason, created_at, updated_at)
    VALUES (${orgId}, ${new Date(monthMs).toISOString()}::timestamptz, 'skipped', ${reason}, now(), now())
    ON CONFLICT (org_id, month) DO NOTHING
  `);
  return { status: 'skipped', reason };
}

/** The Stripe sequence: create, attach every line, finalize. Each call under its own key. */
async function raise(orgId: string, monthMs: number, customer: string, lines: StatementLine[]): Promise<IssueOutcome> {
  const stripe = getStripe();
  const base = keyBase(orgId, monthMs);
  try {
    let inv: any = await stripe.invoices.create(
      statementInvoiceParams(orgId, monthMs, customer) as any, { idempotencyKey: `${base}:inv` },
    );
    // Persist the id before anything else can fail: an operator reading a stuck
    // claim then knows which draft to look at.
    await setState(orgId, monthMs, 'issuing', { invoiceId: inv.id });
    for (let i = 0; i < lines.length; i++) {
      await stripe.invoiceItems.create(
        statementItemParams(orgId, monthMs, customer, inv.id, lines[i]) as any, { idempotencyKey: `${base}:item:${i}` },
      );
    }
    inv = await stripe.invoices.finalizeInvoice(inv.id, { auto_advance: false } as any, { idempotencyKey: `${base}:fin` });
    try {
      await upsertInvoice(inv, { orgId, source: 'usage' });
    } catch (e: any) {
      // Paperwork about paperwork: the invoice.* webhook writes the same row.
      console.warn(`[usage-invoices] ${orgId} ${monthKey(monthMs)}: mirror write failed: ${e?.message ?? e}`);
    }
    await setState(orgId, monthMs, 'issued', { invoiceId: inv.id, number: inv.number ?? null });
    await billingAudit({
      orgId, action: 'billing.usage_statement_issued', resourceType: 'invoice', resourceId: inv.id,
      metadata: { month: monthKey(monthMs), lines: lines.length, usage_cents: lines.reduce((s, l) => s + Math.max(0, l.amount_cents), 0) },
    });
    return { status: 'issued', invoice_id: inv.id, number: inv.number ?? null };
  } catch (e: any) {
    // The claim stays 'issuing'. The next pass resumes it once the lease lapses,
    // with the same lines and keys, inside Stripe's replay window.
    console.warn(`[usage-invoices] ${orgId} ${monthKey(monthMs)}: Stripe sequence failed, will resume: ${e?.message ?? e}`);
    return { status: 'failed', error: String(e?.message ?? e) };
  }
}

/**
 * The global pass: raise the statement of every due org, for each closed month
 * in the lookback. A claim still 'issuing' is handed back to issueStatement,
 * which resumes it or, past Stripe's key window, parks it as stuck and audits.
 */
export async function statementPass(nowMs = Date.now()): Promise<{ months: string[]; issued: number; waiting: number }> {
  const months = passMonths(nowMs);
  const out = { months: months.map(monthKey), issued: 0, waiting: 0 };
  if (!billingConfigured()) return out;
  for (const month of months) {
    const orgs = await statementOrgs(month);
    if (!orgs.length) continue;
    const settled = new Set(rowsOf(await dbGlobal.execute(sql`
      SELECT org_id FROM billing_usage_invoices
       WHERE month = ${new Date(month).toISOString()}::timestamptz AND state <> 'issuing'
    `)).map((r) => String(r.org_id)));
    const seen = await regionsSeen(month);
    for (const org of orgs) {
      if (settled.has(org)) continue;
      try {
        const r = await issueStatement(org, month, nowMs, seen);
        if (r.status === 'issued') out.issued++;
        else if (r.status === 'incomplete') out.waiting++;
      } catch (e: any) {
        console.warn(`[usage-invoices] ${org} ${monthKey(month)}: ${e?.message ?? e}`);
      }
    }
  }
  if (out.issued || out.waiting) console.log(`[usage-invoices] ${out.months.join(',')}: issued=${out.issued} waiting=${out.waiting}`);
  return out;
}

const PASS_EVERY_MS = 60 * 60_000;

/** Region leader: report this region's share. Global leader: raise the statements. */
export function startUsageStatementLoops(isRegionLeader: () => boolean, isGlobalLeader: () => boolean): void {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (isRegionLeader()) await regionalReportPass();
      if (isGlobalLeader()) await statementPass();
    } catch (e: any) {
      console.warn(`[usage-invoices] pass failed: ${e?.message ?? e}`);
    } finally { running = false; }
  }, PASS_EVERY_MS);
  t.unref?.();
}
