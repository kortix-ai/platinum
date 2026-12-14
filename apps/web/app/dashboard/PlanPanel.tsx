'use client';

// Plan — the org's tier: the ceilings it can use right now, the ladder it sits
// on, and what unlocks the rung above. Lives on the Organization tab because a
// tier is an org property; Billing keeps the wallet, cards, and spend.
//
// GET /v1/billing/tier is owner/admin only (the server 403s members), so this
// never fires the request for a member and renders nothing at all for them.
// There is no partial view the server would hand them anyway, and a "you can't
// see this" placeholder is just noise on a page they can't act on.
//
// The response is flag-safe on its own. With the tier_auto_upgrade flag off, or
// for a manually/enterprise-managed org, the server trims it to
// { enabled, managed, currentTier, limits } — no ladder, no next, no signals —
// and this then renders the plan + its ceilings only. Nothing here may imply an
// upgrade that this org's config would never fire.
//
// `ladder[].limits` is OPTIONAL: a rung carries its resource bundle only when
// the server publishes one. When no rung carries it, the ladder degrades to
// tier + what unlocks it, with the resource columns dropped entirely — we never
// synthesise a rung's numbers, and never print a grid of blanks.

import React, { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/feedback';
import { Button } from '@/components/ui/button';
import { SettingsGroup, SettingsRow } from './AccountTab';
import type { OrgApi } from './OrganizationTab';

// ── server shapes (mirror TierStatus in apps/api/src/tierUpgrade.ts) ───────
export type TierLimits = {
  poolCpu: number;
  poolRamMb: number;
  poolDiskGb: number;
  maxCpu: number;
  maxRamMb: number;
  maxDiskGb: number;
  inflight: number;
  templates: number;
};

export type TierRung = {
  tier: string;
  rank: number;
  requires: {
    emailVerified?: boolean;
    savedCard?: boolean;
    cashPaidCents?: number;
    window?: 'cumulative' | 'rolling30d' | string;
  };
  met: boolean;
  current: boolean;
  // Present only when the server publishes each rung's bundle.
  limits?: TierLimits;
};

export type TierStatus = {
  enabled: boolean;
  managed: boolean;
  currentTier: string;
  limits: TierLimits;
  ladder?: TierRung[];
  next?: { tier: string; missing: string[] } | null;
  signals?: {
    emailVerified: boolean;
    hasCard: boolean;
    cashPaidUsd: number;
    cashRolling30dUsd: number;
  };
};

// One load of GET /v1/billing/tier, shared by the Plan panel and the Usage
// group's next-limit row so the Organization page asks once.
export type TierState = {
  status: TierStatus | null;
  err: string;
  retry: () => void;
};

export type PlanPanelProps = {
  api: OrgApi;
  // Owner / admin (or a platform admin). False renders nothing and skips the
  // request — the endpoint 403s for members.
  canManage: boolean;
  authedAt?: number;
  // A load the caller already owns (useTierStatus). Without it the panel loads
  // the plan itself.
  tier?: TierState;
};

// ── formatting ─────────────────────────────────────────────────────────────
// Every formatter returns null for a value the server did not send, so a chip
// or a cell is dropped rather than filled with a made-up figure.
const fmtInt = (n: unknown): string | null => {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString() : null;
};
// /v1/billing/tier serves RAM in MB (matching limits.tiers config); people
// think in GiB, so that is what the card shows.
const fmtGiB = (mb: unknown): string | null => {
  const v = Number(mb);
  return Number.isFinite(v) ? (v / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) : null;
};

// A rung's `requires` is booleans + cents, not prose. The server phrases the
// missing requirements for the NEXT rung only (next.missing); every other rung
// carries the raw requirement, so phrase it the same way by hand.
function rungRequires(r: TierRung): string {
  const req = r.requires ?? {};
  const parts: string[] = [];
  if (req.emailVerified) parts.push('verified email');
  if (req.savedCard) parts.push('a card on file');
  const cents = Number(req.cashPaidCents) || 0;
  if (cents > 0) {
    parts.push('$' + (cents / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })
      + (req.window === 'rolling30d' ? ' paid (30d)' : ' paid'));
  }
  return parts.length ? parts.join(' + ') : 'no requirements';
}

// A rung's bundle in one compact line, or null when the server did not publish
// that rung's numbers.
function bundleLine(l: TierLimits | undefined, kind: 'pool' | 'box'): string | null {
  if (!l) return null;
  const cpu = fmtInt(kind === 'pool' ? l.poolCpu : l.maxCpu);
  const ram = fmtGiB(kind === 'pool' ? l.poolRamMb : l.maxRamMb);
  const disk = fmtInt(kind === 'pool' ? l.poolDiskGb : l.maxDiskGb);
  const parts = [
    cpu != null ? cpu + ' vCPU' : null,
    ram != null ? ram + ' GiB RAM' : null,
    disk != null ? disk + ' GB disk' : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(', ') : null;
}

function errText(e: unknown): string {
  const m = (e as { message?: unknown } | null | undefined)?.message;
  const s = String(m ?? e ?? '').trim();
  return s || 'unavailable';
}

// ── loading ────────────────────────────────────────────────────────────────
// Members never reach the endpoint: the server 403s them, so asking would only
// log a denial. Resolves null without a request when the viewer cannot manage.
export function loadTierStatus(api: Pick<OrgApi, 'get'>, canManage: boolean): Promise<TierStatus | null> {
  if (!canManage) return Promise.resolve(null);
  return api.get('/v1/billing/tier', { quiet: true });
}

export function useTierStatus(api: OrgApi, canManage: boolean, authedAt?: number): TierState {
  const [status, setStatus] = useState<TierStatus | null>(null);
  const [err, setErr] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!canManage) { setStatus(null); setErr(''); return; }
    let cancelled = false;
    // Reset so an org switch shows the skeleton instead of the previous org's plan.
    setStatus(null); setErr('');
    loadTierStatus(api, canManage)
      .then((s) => { if (!cancelled) { setStatus(s); setErr(''); } })
      .catch((e: unknown) => { if (!cancelled) setErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, authedAt, canManage, attempt]);
  return { status, err, retry: () => setAttempt((n) => n + 1) };
}

// ── next limit (the Usage group's one row) ─────────────────────────────────
// Only the NEXT step: the pool the rung above grants and what is still missing
// for it. No ladder, no tier keys, no higher thresholds. Null whenever the
// server gave nothing to say: automatic upgrades off, a hand-set plan, the top
// rung, or a next rung without published numbers. Never a made-up figure.
export type NextLimit = {
  pool: string;
  missing: string[];
  action: { label: string; hash: 'billing' } | null;
};

// The server's wording for the email requirement (apps/api/src/tierUpgrade.ts
// missingFor). It means the org OWNER's email (signals.emailVerified), so only
// an owner can act on it.
const VERIFY_EMAIL = 'Verify your email';

// viewerIsOwner: whether the person looking is an owner of the org. Absent
// means owner. An admin who is not the owner has nothing to verify on Billing,
// so they get no Verify email action and the item names who acts on it.
export function nextLimit(s: TierStatus | null | undefined, { viewerIsOwner = true }: { viewerIsOwner?: boolean } = {}): NextLimit | null {
  if (!s || !s.enabled || !s.managed || !s.next || !Array.isArray(s.ladder)) return null;
  const rung = s.ladder.find((r) => r.tier === s.next!.tier);
  const l = rung?.limits;
  if (!l) return null;
  const cpu = fmtInt(l.poolCpu);
  const ramMb = Number(l.poolRamMb);
  const disk = fmtInt(l.poolDiskGb);
  if (cpu == null || !Number.isFinite(ramMb) || disk == null) return null;
  // Same units as the meters above it: memory and storage in whole GB. Each item
  // is held together with no-break spaces, so a phone wraps only at the commas
  // (never "8,000 / GB storage").
  const item = (...words: string[]) => words.join(' ');
  const pool = [item(cpu, 'vCPU'), item(Math.round(ramMb / 1024).toLocaleString(), 'GB', 'memory'), item(disk, 'GB', 'storage')].join(', ');
  const missing = (Array.isArray(s.next.missing) ? s.next.missing : [])
    .filter((m) => typeof m === 'string' && m.trim() !== '')
    .map((m) => (!viewerIsOwner && m === VERIFY_EMAIL ? 'The owner needs to verify their email' : m));

  // The action follows the structured requirement, not the server's wording.
  // Credits, cards and the verify-email prompt all live on the Billing tab; the
  // verify-email prompt there is the viewer's own email, so only an owner gets it.
  const req = rung!.requires ?? {};
  const sig = s.signals;
  const cents = Number(req.cashPaidCents) || 0;
  const paidCents = sig ? Math.round((req.window === 'rolling30d' ? sig.cashRolling30dUsd : sig.cashPaidUsd) * 100) : 0;
  const needsPay = cents > 0 && paidCents < cents;
  const needsCard = !!req.savedCard && !sig?.hasCard;
  const needsEmail = !!req.emailVerified && !sig?.emailVerified && viewerIsOwner;
  const action = needsPay ? { label: 'Add credits', hash: 'billing' as const }
    : needsCard ? { label: 'Add card', hash: 'billing' as const }
    : needsEmail ? { label: 'Verify email', hash: 'billing' as const }
    : null;
  return { pool, missing, action };
}

// viewerIsOwner is required: every caller says whose page this is, so none can
// show an admin the owner's Verify email action by forgetting it.
export function NextLimitRow({ status, viewerIsOwner }: { status: TierStatus | null; viewerIsOwner: boolean }) {
  const n = nextLimit(status, { viewerIsOwner });
  if (!n) return null;
  return (
    <SettingsRow title={`Next limit: ${n.pool}`}
      description={n.missing.length ? n.missing.map((m) => m.replace(/\.$/, '')).join('. ') + '.' : 'You qualify. It applies on the next sync.'}>
      {n.action && (
        <Button variant="text" size="sm" onClick={() => { window.location.hash = n.action!.hash; }}>{n.action.label}</Button>
      )}
    </SettingsRow>
  );
}

// What a tier is called on screen. The keys are config names (limits.tiers),
// and the bottom rung's key is 'free' — a name for its CEILINGS, not a price:
// every sandbox on every tier is paid for from credits. Shown as a number so a
// paying customer is never told they are on "Free".
export function tierLabel(tier: string | null | undefined): string {
  if (!tier || tier === 'free') return 'Tier 0';
  const m = /^t(\d+)$/.exec(tier);
  if (m) return `Tier ${m[1]}`;
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

// ── panel ──────────────────────────────────────────────────────────────────
// Rows on the Organization page's settings surface (AccountTab.tsx SettingsGroup / SettingsRow).
export function PlanPanel({ api, canManage, authedAt, tier }: PlanPanelProps) {
  // Loads the plan itself only when the caller did not hand one in.
  const own = useTierStatus(api, canManage && !tier, authedAt);
  const { status, err, retry } = tier ?? own;

  if (!canManage) return null;

  if (err) return (
    <SettingsGroup id="plan" label="Plan">
      <SettingsRow title="Tier" error="Plan details are unavailable right now.">
        <Button variant="secondary" size="sm" onClick={retry}>Retry</Button>
      </SettingsRow>
    </SettingsGroup>
  );

  if (!status) return (
    <SettingsGroup id="plan" label="Plan">
      {[0, 1].map((i) => (
        <SettingsRow key={i} title={<span className="skeleton block" style={{ width: '96px', height: '0.875rem' }} />}>
          <span className="skeleton block" style={{ width: '160px', height: '0.875rem' }} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );

  // What is missing for the next rung is the Usage group's next-limit row
  // (NextLimitRow), on the same page; the Tiers group lists the rungs only.
  const { enabled, managed, currentTier, limits, ladder } = status;
  const showProgress = enabled && managed && Array.isArray(ladder);
  const rungs: TierRung[] = Array.isArray(ladder) ? [...ladder].sort((a, b) => Number(a.rank) - Number(b.rank)) : [];
  const perBox = bundleLine(limits, 'box');
  const inflight = fmtInt(limits?.inflight);

  // Manual / enterprise orgs and deployments with automatic upgrades off: the tier does not move on its own.
  // Say that, and show no ladder and no upgrade language.
  const tierNote = !managed
    ? 'Set by hand. It does not change on its own.'
    : !enabled ? 'Automatic upgrades are off on this deployment.' : undefined;

  return (
    <>
      <SettingsGroup id="plan" label="Plan">
        <SettingsRow title={<span className="dx-org-title">{tierLabel(currentTier)}{showProgress && <Badge variant="outline">Automatic</Badge>}</span>}
          description={tierNote} />
        {perBox && <SettingsRow title="Largest sandbox"><span className="dx-srow-value">{perBox}</span></SettingsRow>}
        {inflight && <SettingsRow title="Sandboxes starting at once"><span className="dx-srow-value dx-num">{inflight}</span></SettingsRow>}
      </SettingsGroup>

      {showProgress && rungs.length > 0 && (
        <SettingsGroup id="tiers" label="Tiers">
          {rungs.map((r) => {
            const pool = bundleLine(r.limits, 'pool');
            return (
              <SettingsRow key={r.tier}
                title={<span className="dx-org-title">{tierLabel(r.tier)}{r.current && <Badge tone="info" variant="outline">Current</Badge>}</span>}
                description={`Unlocks at ${rungRequires(r)}`}>
                <span className="dx-srow-value">{pool ?? (r.met ? 'Unlocked' : 'Locked')}</span>
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
    </>
  );
}

export default PlanPanel;
