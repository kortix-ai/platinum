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

export type PlanPanelProps = {
  api: OrgApi;
  // Owner / admin (or a platform admin). False renders nothing and skips the
  // request — the endpoint 403s for members.
  canManage: boolean;
  authedAt?: number;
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
const fmtUsd = (n: unknown): string => {
  const v = Number(n);
  return '$' + (Number.isFinite(v) ? v : 0).toFixed(2);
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
export function PlanPanel({ api, canManage, authedAt }: PlanPanelProps) {
  const [status, setStatus] = useState<TierStatus | null>(null);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    // Members never reach the endpoint: the server 403s them, so asking would
    // only log a denial and show them an error for a group they can't see.
    if (!canManage) { setStatus(null); setErr(''); return; }
    let cancelled = false;
    // Reset so an org switch shows the skeleton instead of the previous org's plan.
    setStatus(null); setErr('');
    api.get('/v1/billing/tier', { quiet: true })
      .then((s: TierStatus) => { if (!cancelled) { setStatus(s); setErr(''); } })
      .catch((e: unknown) => { if (!cancelled) setErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, authedAt, canManage, retry]);

  if (!canManage) return null;

  if (err) return (
    <SettingsGroup id="plan" label="Plan">
      <SettingsRow title="Tier" error="Plan details are unavailable right now.">
        <Button variant="secondary" size="sm" onClick={() => setRetry((n) => n + 1)}>Retry</Button>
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

  const { enabled, managed, currentTier, limits, ladder, next, signals } = status;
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
          <SettingsRow title={next ? `Next: ${tierLabel(next.tier)}` : 'Highest tier'}
            description={next
              ? (next.missing.length ? `Still needed: ${next.missing.join(', ')}` : 'You qualify. It applies on the next sync.')
              : 'You are on the highest tier.'}>
            {signals && (
              <span className="dx-srow-value">
                {[signals.emailVerified ? 'Email verified' : 'Email not verified',
                  signals.hasCard ? 'card on file' : 'no card',
                  `${fmtUsd(signals.cashPaidUsd)} paid`].join(', ')}
              </span>
            )}
          </SettingsRow>
        </SettingsGroup>
      )}
    </>
  );
}

export default PlanPanel;
