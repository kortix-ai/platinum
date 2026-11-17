// Admin "growth" read: who signed up, whether they came back, how they got
// credit (grant, promotion, cash), and how every campaign performs (promotion
// codes and the mailed cards' QR links). Admin panel → growth.
//
// Read-only, on the admin read pool (adminReadDb.ts), behind the analytics
// cache (60 s fresh, 10 min stale), so an open tab costs one refresh a minute.
//
// What keeps it cheap (prod 2026-11-15: 83 users, 144 orgs, 74 redemptions,
// 318k sandboxes, 223k ledger rows):
//   - The cohort is bauth_user by created_at (tiny). Every per-user number is
//     one keyed lookup: sessions by bauth_session_user_idx; sandbox count by
//     sbx_org_state_idx, stopped at SANDBOX_COUNT_CAP; newest sandbox by
//     sandboxes_org_created_idx; the sign-up credit by its fixed stripe_event_id
//     (unique); cash by credit_ledger_cash_org_idx; spend from the billing
//     accumulators (billing_usage_period_org, by primary key). Nothing sums an
//     org's usage ledger: that read ~1.6k rows per busy org and made the 90-day
//     read 11.7 s on prod 2026-11-15.
//   - "Used compute after a claim" is the first usage debit after it, found on
//     credit_ledger_org_time_idx. No scan of sandboxes or credit_ledger anywhere.
//   - Usage is counted only in a user's HOME workspace: the org they own that
//     was created with the account (sign-up creates it in the same instant). A
//     new user who joins an existing big org never pulls that org's history in.
//   - api_keys has no user_id index (789 rows): it is read once for the whole
//     cohort, grouped, never per user.
//
// Global tables (users, orgs, promotions, card links) are read through this
// region's db (the replicated copy), like adminUserAgents.ts. Sandboxes and the
// ledger are regional: the numbers are this CP's region.

import { sql } from 'drizzle-orm';
import type { db as Db } from './db/client';

export const GROWTH_DAYS = [7, 30, 90] as const;
export const GROWTH_DEFAULT_DAYS = 7;
export const GROWTH_MAX_DAYS = 90;
/**
 * A user "came back" when a login, an API key use or a new sandbox lands this long after sign-up.
 * Billed compute does not count: a sandbox left running bills all night with nobody there.
 */
export const CAME_BACK_AFTER_MS = 12 * 3600_000;
export const COHORT_LIMIT = 1000;
export const CAMPAIGN_LIMIT = 1000;
export const RECENT_OPENS_LIMIT = 50;
/** Sandbox counts stop here (the panel shows "1000+"): a busy workspace never costs more index entries. */
export const SANDBOX_COUNT_CAP = 1000;

// Accounts that are us, not customers. They are listed (flagged) and left out
// of every summary number. Domains are whole-domain matches; prefixes are the
// local parts our e2e, probe and pentest loops sign up with.
export const INTERNAL_DOMAINS = ['kortix.ai', 'kortix.com', 'platinum.dev', 'platinumtest.dev', 'example.com', 'example.org', 'resend.dev'];
const TEST_LOCAL_RE = /^(pt-e2e-|pt-ui-|sec-probe-|pentest|agent\+|audit-)/;

/** The mailbox an address delivers to: lower case, +tag removed. Matches the SQL in readGrowth. */
export function mailboxOf(email: string): string {
  const e = (email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 0) return e;
  return e.slice(0, at).replace(/\+.*$/, '') + e.slice(at);
}

/** Why this account is ours, or null for a customer. */
export function internalReason(email: string, role: string | null, adminMailbox: boolean): string | null {
  if (role === 'admin') return 'admin';
  if (adminMailbox) return 'admin alias';
  const e = (email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  const domain = at >= 0 ? e.slice(at + 1) : '';
  if (INTERNAL_DOMAINS.includes(domain)) return 'internal domain';
  if (TEST_LOCAL_RE.test(at >= 0 ? e.slice(0, at) : e)) return 'test account';
  return null;
}

/** Days from the query string: one of 1..90, default 7. */
export function growthDays(raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n)) return GROWTH_DEFAULT_DAYS;
  return Math.min(GROWTH_MAX_DAYS, Math.max(1, n));
}

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
/** micros → dollars, rounded to the cent. */
const usd = (micros: unknown): number => Math.round(num(micros) / 10_000) / 100;
const centsUsd = (cents: unknown): number => Math.round(num(cents)) / 100;
const latest = (...vals: (string | null)[]): string | null =>
  vals.filter((v): v is string => !!v).sort().at(-1) ?? null;

export type GrowthSignup = {
  user_id: string;
  email: string;
  verified: boolean;
  signed_up_at: string;
  internal: string | null;
  last_login_at: string | null;
  last_key_use_at: string | null;
  last_sandbox_at: string | null;
  /** the last billing settle that debited this workspace (it ran compute). */
  last_usage_at: string | null;
  last_seen_at: string | null;
  /** null while the account is younger than CAME_BACK_AFTER_MS (too early to tell). */
  came_back: boolean | null;
  api_keys: number;
  sandboxes: number;
  spent_usd: number;
  grant_usd: number;
  promo_usd: number;
  paid_usd: number;
  promotions: string[];
  /** paid > promo > grant > none: the strongest way this account got credit. */
  source: 'paid' | 'promo' | 'grant' | 'none';
};

export type GrowthCampaign = {
  kind: 'promo' | 'card';
  id: string;
  name: string;
  /** promo: the redeem code; card: the /cm/<id> path. */
  code: string;
  group: string | null;
  enabled: boolean;
  public: boolean;
  created_at: string | null;
  ends_at: string | null;
  cap: number | null;
  credit_usd: number | null;
  /** promo: redemptions; card: page opens. */
  uses: number;
  uses_in_window: number;
  last_use_at: string | null;
  /** promo only: claimers whose workspace was billed for compute after the claim. */
  used_compute: number | null;
  /** promo only: claimers who paid cash after the claim, and how much. */
  paid: number | null;
  paid_usd: number | null;
  granted_usd: number | null;
  expired_unused_usd: number | null;
  /** card only: what people clicked on the card's page. */
  book: number | null;
  email: number | null;
  self: number | null;
};

export type GrowthOpen = { at: string; card_id: string; label: string; action: string; device: string; city: string | null; country: string | null };

export type GrowthSummary = {
  signups: number;
  internal: number;
  verified: number;
  /** signups old enough to judge (CAME_BACK_AFTER_MS) and how many came back. */
  judged: number;
  came_back: number;
  ran_sandbox: number;
  promo: number;
  paid: number;
  paid_usd: number;
  spent_usd: number;
  /** every org in this region, not only new users: cash taken in the window. */
  cash_in_window_usd: number;
  cash_payments_in_window: number;
  promo_claims_in_window: number;
  card_opens_in_window: number;
};

export type GrowthReport = {
  days: number;
  from: string;
  generated_at: string;
  came_back_after_hours: number;
  truncated: boolean;
  summary: GrowthSummary;
  signups: GrowthSignup[];
  campaigns: GrowthCampaign[];
  recent_opens: GrowthOpen[];
};

export function signupSource(r: { paid_usd: number; promo_usd: number; grant_usd: number }): GrowthSignup['source'] {
  if (r.paid_usd > 0) return 'paid';
  if (r.promo_usd > 0) return 'promo';
  if (r.grant_usd > 0) return 'grant';
  return 'none';
}

export function cameBack(signedUpAt: string, lastSeenAt: string | null, nowMs: number): boolean | null {
  const start = Date.parse(signedUpAt);
  if (!Number.isFinite(start) || nowMs - start < CAME_BACK_AFTER_MS) return null;
  if (!lastSeenAt) return false;
  return Date.parse(lastSeenAt) - start >= CAME_BACK_AFTER_MS;
}

export function shapeSignup(r: any, nowMs: number): GrowthSignup {
  const last_login_at = iso(r.last_login_at);
  const last_key_use_at = iso(r.last_key_use_at);
  const last_sandbox_at = iso(r.last_sandbox_at);
  const last_usage_at = iso(r.last_usage_at);
  // Not last_usage_at: a sandbox left running is billed with nobody there (CAME_BACK_AFTER_MS).
  const last_seen_at = latest(last_login_at, last_key_use_at, last_sandbox_at);
  const signed_up_at = iso(r.created_at) ?? new Date(0).toISOString();
  const money = { grant_usd: usd(r.grant_micros), promo_usd: usd(r.promo_micros), paid_usd: centsUsd(r.paid_cents) };
  return {
    user_id: String(r.id),
    email: String(r.email ?? ''),
    verified: r.email_verified === true,
    signed_up_at,
    internal: internalReason(String(r.email ?? ''), r.role ?? null, r.admin_mailbox === true),
    last_login_at,
    last_key_use_at,
    last_sandbox_at,
    last_usage_at,
    last_seen_at,
    came_back: cameBack(signed_up_at, last_seen_at, nowMs),
    api_keys: num(r.api_keys),
    sandboxes: num(r.sandboxes),
    spent_usd: usd(r.spent_micros),
    ...money,
    promotions: Array.isArray(r.promotions) ? r.promotions.map(String) : [],
    source: signupSource(money),
  };
}

export function summarize(
  signups: GrowthSignup[],
  campaigns: GrowthCampaign[],
  cash: { usd: number; payments: number },
): GrowthSummary {
  const real = signups.filter((s) => !s.internal);
  const judged = real.filter((s) => s.came_back !== null);
  const cents = (xs: number[]) => Math.round(xs.reduce((a, b) => a + Math.round(b * 100), 0)) / 100;
  return {
    signups: real.length,
    internal: signups.length - real.length,
    verified: real.filter((s) => s.verified).length,
    judged: judged.length,
    came_back: judged.filter((s) => s.came_back).length,
    ran_sandbox: real.filter((s) => s.sandboxes > 0).length,
    promo: real.filter((s) => s.promo_usd > 0).length,
    paid: real.filter((s) => s.paid_usd > 0).length,
    paid_usd: cents(real.map((s) => s.paid_usd)),
    spent_usd: cents(real.map((s) => s.spent_usd)),
    cash_in_window_usd: cash.usd,
    cash_payments_in_window: cash.payments,
    // Live codes only: the e2e loops mint a code, claim it and disable it (75 such claims in 30 days on prod).
    promo_claims_in_window: campaigns.filter((c) => c.kind === 'promo' && c.enabled).reduce((a, c) => a + c.uses_in_window, 0),
    card_opens_in_window: campaigns.filter((c) => c.kind === 'card').reduce((a, c) => a + c.uses_in_window, 0),
  };
}

// ── SQL ─────────────────────────────────────────────────────────────────────

export const signupsQuery = (from: Date) => sql`
  WITH admins AS (
    SELECT regexp_replace(lower(email), '\\+[^@]*@', '@') AS mailbox FROM bauth_user WHERE role = 'admin'
  ), cohort AS (
    SELECT u.id, u.email, u.email_verified, u.created_at, u.role,
           regexp_replace(lower(u.email), '\\+[^@]*@', '@') AS mailbox
      FROM bauth_user u
     WHERE u.created_at >= ${from.toISOString()}::timestamptz
     ORDER BY u.created_at DESC
     LIMIT ${COHORT_LIMIT + 1}
  ), home AS (
    SELECT c.id AS user_id, m.organization_id AS org_id
      FROM cohort c
      JOIN bauth_member m ON m.user_id = c.id AND m.role = 'owner'
      JOIN bauth_organization o ON o.id = m.organization_id AND o.created_at >= c.created_at - interval '1 minute'
  ), keys AS (
    SELECT k.user_id, max(k.last_used_at) AS last_used_at, count(*) FILTER (WHERE k.revoked_at IS NULL) AS live
      FROM api_keys k
     WHERE k.user_id IN (SELECT id FROM cohort)
     GROUP BY k.user_id
  )
  SELECT c.id, c.email, c.email_verified, c.created_at, c.role,
         EXISTS (SELECT 1 FROM admins a WHERE a.mailbox = c.mailbox) AS admin_mailbox,
         (SELECT max(GREATEST(s.created_at, s.updated_at)) FROM bauth_session s
           WHERE s.user_id = c.id AND s.impersonated_by IS NULL) AS last_login_at,
         k.last_used_at AS last_key_use_at,
         COALESCE(k.live, 0) AS api_keys,
         m.sandboxes, m.last_sandbox_at, m.last_usage_at,
         m.grant_micros, m.promo_micros, m.paid_cents, m.spent_micros,
         ARRAY(SELECT DISTINCT p.name FROM billing_promotion_redemptions r
                 JOIN billing_promotions p ON p.id = r.promotion_id
                WHERE r.actor_user_id = c.id
                   OR r.org_id IN (SELECT h.org_id FROM home h WHERE h.user_id = c.id)
                ORDER BY p.name) AS promotions
    FROM cohort c
    LEFT JOIN keys k ON k.user_id = c.id
    LEFT JOIN LATERAL (
      SELECT sum(o.sandboxes) AS sandboxes, max(o.last_sandbox_at) AS last_sandbox_at,
             sum(o.grant_micros) AS grant_micros, sum(o.promo_micros) AS promo_micros,
             sum(o.paid_cents) AS paid_cents, sum(o.spent_micros) AS spent_micros,
             max(o.last_usage_at) AS last_usage_at
        FROM home h
        CROSS JOIN LATERAL (
          SELECT
            -- sbx_org_state_idx, stopped at the cap: a busy workspace costs at most CAP index entries.
            (SELECT count(*) FROM (SELECT 1 FROM sandboxes s WHERE s.org_id = h.org_id LIMIT ${SANDBOX_COUNT_CAP + 1}) x) AS sandboxes,
            -- sandboxes_org_created_idx, newest live sandbox: one index entry.
            (SELECT s.created_at FROM sandboxes s WHERE s.org_id = h.org_id AND s.deleted_at IS NULL
              ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS last_sandbox_at,
            -- the sign-up credit's fixed key (credits.ts grantTrialCredits): unique-index lookup.
            (SELECT g.amount_micros FROM credit_ledger g WHERE g.stripe_event_id = 'trial:' || h.org_id) AS grant_micros,
            (SELECT sum(r.amount_micros) FROM billing_promotion_redemptions r WHERE r.org_id = h.org_id) AS promo_micros,
            -- credit_ledger_cash_org_idx: only rows that moved cash.
            (SELECT sum(l.cash_delta_cents) FROM credit_ledger l WHERE l.org_id = h.org_id AND l.cash_delta_cents > 0) AS paid_cents,
            -- The billing accumulators: one row per org per period, equal to the
            -- org's usage debits (prod 2026-11-15: within $0.001 for all 16 new
            -- workspaces), where summing the ledger read ~1.6k rows per busy org.
            (SELECT sum(p.debited_micros) FROM billing_usage_period_org p WHERE p.org_id = h.org_id) AS spent_micros,
            (SELECT max(p.updated_at) FROM billing_usage_period_org p WHERE p.org_id = h.org_id AND p.debited_micros > 0) AS last_usage_at
        ) o
       WHERE h.user_id = c.id
    ) m ON true
   ORDER BY c.created_at DESC`;

export const promotionsQuery = (from: Date) => sql`
  SELECT p.id, p.name, p.code_normalized AS code, p.claim_group, p.is_public, p.enabled,
         p.created_at, p.ends_at, p.max_redemptions, p.credit_micros,
         count(r.id) AS uses,
         count(r.id) FILTER (WHERE r.redeemed_at >= ${from.toISOString()}::timestamptz) AS uses_in_window,
         max(r.redeemed_at) AS last_use_at,
         COALESCE(sum(r.amount_micros), 0) AS granted_micros,
         COALESCE(sum(r.expired_micros), 0) AS expired_micros,
         count(r.id) FILTER (WHERE x.used) AS used_compute,
         count(r.id) FILTER (WHERE x.cash_cents > 0) AS paid,
         COALESCE(sum(x.cash_cents), 0) AS paid_cents
    FROM billing_promotions p
    LEFT JOIN billing_promotion_redemptions r ON r.promotion_id = p.id
    LEFT JOIN LATERAL (
      -- credit_ledger_org_time_idx from the claim forward: the first usage
      -- debit answers it. (An EXISTS on sandboxes walked sandboxes_created_org_idx
      -- from the claim date, 12k rows per claim, 1.2 s on prod 2026-11-15.)
      SELECT EXISTS (SELECT 1 FROM credit_ledger u
                      WHERE u.org_id = r.org_id AND u.created_at >= r.redeemed_at AND u.type = 'usage') AS used,
             (SELECT sum(l.cash_delta_cents) FROM credit_ledger l
               WHERE l.org_id = r.org_id AND l.cash_delta_cents > 0 AND l.created_at >= r.redeemed_at) AS cash_cents
    ) x ON r.id IS NOT NULL
   GROUP BY p.id
   ORDER BY max(r.redeemed_at) DESC NULLS LAST, p.created_at DESC
   LIMIT ${CAMPAIGN_LIMIT}`;

export const cardsQuery = (from: Date) => sql`
  SELECT l.id, l.label, l.enabled, l.created_at, l.scan_count, l.last_scan_at,
         count(s.id) FILTER (WHERE s.action = 'open' AND s.scanned_at >= ${from.toISOString()}::timestamptz) AS opens_in_window,
         count(s.id) FILTER (WHERE s.action = 'book') AS book,
         count(s.id) FILTER (WHERE s.action = 'email') AS email,
         count(s.id) FILTER (WHERE s.action = 'self') AS self
    FROM card_links l
    LEFT JOIN card_link_scans s ON s.link_id = l.id
   GROUP BY l.id
   ORDER BY l.last_scan_at DESC NULLS LAST, l.label
   LIMIT ${CAMPAIGN_LIMIT}`;

export const recentOpensQuery = () => sql`
  SELECT s.scanned_at, s.link_id, l.label, s.action, s.device, s.city, s.country
    FROM card_link_scans s JOIN card_links l ON l.id = s.link_id
   ORDER BY s.scanned_at DESC
   LIMIT ${RECENT_OPENS_LIMIT}`;

// credit_ledger_payments_idx: (created_at DESC) WHERE type IN ('purchase','topup').
export const cashQuery = (from: Date) => sql`
  SELECT COALESCE(sum(cash_delta_cents), 0) AS cents, count(*) AS payments
    FROM credit_ledger
   WHERE type IN ('purchase', 'topup') AND created_at >= ${from.toISOString()}::timestamptz AND cash_delta_cents > 0`;

export function shapePromotion(r: any): GrowthCampaign {
  return {
    kind: 'promo',
    id: String(r.id),
    name: String(r.name ?? ''),
    code: String(r.code ?? ''),
    group: r.claim_group ?? null,
    enabled: r.enabled === true,
    public: r.is_public === true,
    created_at: iso(r.created_at),
    ends_at: iso(r.ends_at),
    cap: r.max_redemptions === null || r.max_redemptions === undefined ? null : num(r.max_redemptions),
    credit_usd: usd(r.credit_micros),
    uses: num(r.uses),
    uses_in_window: num(r.uses_in_window),
    last_use_at: iso(r.last_use_at),
    used_compute: num(r.used_compute),
    paid: num(r.paid),
    paid_usd: centsUsd(r.paid_cents),
    granted_usd: usd(r.granted_micros),
    expired_unused_usd: usd(r.expired_micros),
    book: null,
    email: null,
    self: null,
  };
}

export function shapeCard(r: any): GrowthCampaign {
  return {
    kind: 'card',
    id: String(r.id),
    name: String(r.label ?? ''),
    code: `/cm/${r.id}`,
    group: null,
    enabled: r.enabled === true,
    public: true,
    created_at: iso(r.created_at),
    ends_at: null,
    cap: null,
    credit_usd: null,
    uses: num(r.scan_count),
    uses_in_window: num(r.opens_in_window),
    last_use_at: iso(r.last_scan_at),
    used_compute: null,
    paid: null,
    paid_usd: null,
    granted_usd: null,
    expired_unused_usd: null,
    book: num(r.book),
    email: num(r.email),
    self: num(r.self),
  };
}

type Reader = Pick<typeof Db, 'execute'>;

export async function readGrowth(read: Reader, days: number, now: Date = new Date()): Promise<GrowthReport> {
  const from = new Date(now.getTime() - days * 86_400_000);
  const [users, promos, cards, opens, cash] = await Promise.all([
    read.execute(signupsQuery(from)) as Promise<any[]>,
    read.execute(promotionsQuery(from)) as Promise<any[]>,
    read.execute(cardsQuery(from)) as Promise<any[]>,
    read.execute(recentOpensQuery()) as Promise<any[]>,
    read.execute(cashQuery(from)) as Promise<any[]>,
  ]);
  const truncated = users.length > COHORT_LIMIT;
  const signups = (truncated ? users.slice(0, COHORT_LIMIT) : users).map((r) => shapeSignup(r, now.getTime()));
  const campaigns = [...promos.map(shapePromotion), ...cards.map(shapeCard)];
  const c0 = cash[0] ?? {};
  return {
    days,
    from: from.toISOString(),
    generated_at: now.toISOString(),
    came_back_after_hours: CAME_BACK_AFTER_MS / 3600_000,
    truncated,
    summary: summarize(signups, campaigns, { usd: centsUsd(c0.cents), payments: num(c0.payments) }),
    signups,
    campaigns,
    recent_opens: opens.map((r) => ({
      at: iso(r.scanned_at) ?? '',
      card_id: String(r.link_id),
      label: String(r.label ?? ''),
      action: String(r.action ?? ''),
      device: String(r.device ?? ''),
      city: r.city ?? null,
      country: r.country ?? null,
    })),
  };
}
