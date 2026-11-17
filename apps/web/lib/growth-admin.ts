// Admin → growth: types and pure helpers for GET /internal/admin/growth.json
// (apps/api/src/adminGrowth.ts). The view is app/admin/admin-growth.tsx.

export const GROWTH_WINDOWS = [7, 30, 90] as const;
export type GrowthWindow = (typeof GROWTH_WINDOWS)[number];

export interface GrowthSignup {
  user_id: string;
  email: string;
  verified: boolean;
  signed_up_at: string;
  internal: string | null;
  last_login_at: string | null;
  last_key_use_at: string | null;
  last_sandbox_at: string | null;
  last_usage_at: string | null;
  last_seen_at: string | null;
  came_back: boolean | null;
  api_keys: number;
  sandboxes: number;
  spent_usd: number;
  grant_usd: number;
  promo_usd: number;
  paid_usd: number;
  promotions: string[];
  source: 'paid' | 'promo' | 'grant' | 'none';
}

export interface GrowthCampaign {
  kind: 'promo' | 'card';
  id: string;
  name: string;
  code: string;
  group: string | null;
  enabled: boolean;
  public: boolean;
  created_at: string | null;
  ends_at: string | null;
  cap: number | null;
  credit_usd: number | null;
  uses: number;
  uses_in_window: number;
  last_use_at: string | null;
  used_compute: number | null;
  paid: number | null;
  paid_usd: number | null;
  granted_usd: number | null;
  expired_unused_usd: number | null;
  book: number | null;
  email: number | null;
  self: number | null;
}

export interface GrowthOpen { at: string; card_id: string; label: string; action: string; device: string; city: string | null; country: string | null }

export interface GrowthSummary {
  signups: number; internal: number; verified: number; judged: number; came_back: number; ran_sandbox: number;
  promo: number; paid: number; paid_usd: number; spent_usd: number; cash_in_window_usd: number;
  cash_payments_in_window: number; promo_claims_in_window: number; card_opens_in_window: number;
}

export interface GrowthReport {
  days: number;
  from: string;
  generated_at: string;
  came_back_after_hours: number;
  truncated: boolean;
  summary: GrowthSummary;
  signups: GrowthSignup[];
  campaigns: GrowthCampaign[];
  recent_opens: GrowthOpen[];
}

export function isGrowthReport(v: unknown): v is GrowthReport {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.days === 'number' && typeof r.generated_at === 'string' && !!r.summary && typeof r.summary === 'object'
    && Array.isArray(r.signups) && Array.isArray(r.campaigns) && Array.isArray(r.recent_opens);
}

/** Customers only unless the internal/test accounts are asked for. */
export function visibleSignups(rows: GrowthSignup[], showInternal: boolean): GrowthSignup[] {
  return showInternal ? rows : rows.filter((r) => !r.internal);
}

export type CampaignKind = 'all' | 'promo' | 'card';

/**
 * Live campaigns by default. The e2e loops mint a code, claim it and disable it
 * (75 such claims in 30 days on prod), so a disabled code is hidden until
 * `showAll`, ended real campaigns included.
 */
export function visibleCampaigns(rows: GrowthCampaign[], kind: CampaignKind, showAll: boolean): GrowthCampaign[] {
  return rows.filter((r) => (kind === 'all' || r.kind === kind) && (showAll || r.enabled));
}

/** "yes" / "no" / "too new" for the came-back column. */
export function cameBackLabel(v: boolean | null): 'yes' | 'no' | 'too new' {
  return v === null ? 'too new' : v ? 'yes' : 'no';
}

/** "6 / 100" when capped, else the count. */
export function usesLabel(uses: number, cap: number | null): string {
  return cap ? `${uses} / ${cap}` : String(uses);
}

/** A share as a whole percent, or "—" with nothing to divide. */
export function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—';
}

export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n) || 0;
  // Below a dollar keep up to four places: a $0.0068 trial run is not $0.00.
  const max = v !== 0 && Math.abs(v) < 1 ? 4 : 2;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: max });
}

/** "3 h ago", "2 d ago" from a timestamp and now; "—" when absent. */
export function ago(iso: string | null, nowMs: number): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

/** What a signup's credit came from, as one line: "paid $10 · promo $100 · grant $5". */
export function creditLine(r: Pick<GrowthSignup, 'paid_usd' | 'promo_usd' | 'grant_usd'>): string {
  const parts = [
    r.paid_usd > 0 ? `paid ${usd(r.paid_usd)}` : '',
    r.promo_usd > 0 ? `promo ${usd(r.promo_usd)}` : '',
    r.grant_usd > 0 ? `grant ${usd(r.grant_usd)}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}

/** Card clicks as "book · email · self" counts ("1 · 0 · 2"), or "—" for a promo row. */
export function clicksLine(r: Pick<GrowthCampaign, 'book' | 'email' | 'self'>): string {
  if (r.book === null && r.email === null && r.self === null) return '—';
  return `${r.book ?? 0} · ${r.email ?? 0} · ${r.self ?? 0}`;
}
