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
    ram != null ? ram + ' GiB' : null,
    disk != null ? disk + ' GB' : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(' · ') : null;
}

function errText(e: unknown): string {
  const m = (e as { message?: unknown } | null | undefined)?.message;
  const s = String(m ?? e ?? '').trim();
  return s || 'unavailable';
}

// ── icons — vendored Lucide paths (MIT, https://lucide.dev) ────────────────
// Inline so the dashboard bundles no icon runtime; same 24×24 viewBox and
// stroke weight as the `Ico` set in page.tsx, rendered small. Neutral tone
// only: an icon here labels a number, it never carries meaning by colour.
const svg = (size: number, children: React.ReactNode) => (
  <svg
    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
    strokeLinecap="round" strokeLinejoin="round" width={size} height={size} aria-hidden="true"
  >
    {children}
  </svg>
);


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

const Icon = {
  // cpu
  cpu: (s = 14) => svg(s, <>
    <rect x="4" y="4" width="16" height="16" rx="2" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
    <path d="M9 2v2" /><path d="M15 2v2" /><path d="M9 20v2" /><path d="M15 20v2" />
    <path d="M2 9h2" /><path d="M2 15h2" /><path d="M20 9h2" /><path d="M20 15h2" />
  </>),
  // memory-stick
  ram: (s = 14) => svg(s, <>
    <path d="M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v1.1a2 2 0 0 0 0 3.837V17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5.1a2 2 0 0 0 0-3.837Z" />
    <path d="M2 15h20" />
    <path d="M6 19v-3" /><path d="M10 19v-3" /><path d="M14 19v-3" /><path d="M18 19v-3" />
  </>),
  // hard-drive
  disk: (s = 14) => svg(s, <>
    <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    <path d="M22 12H2" />
    <path d="M6 16h.01" /><path d="M10 16h.01" />
  </>),
  // box
  box: (s = 14) => svg(s, <>
    <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
    <path d="m3.3 7 8.7 5 8.7-5" />
    <path d="M12 22V12" />
  </>),
  // layers
  layers: (s = 14) => svg(s, <>
    <path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z" />
    <path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12" />
    <path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17" />
  </>),
  // check
  check: (s = 12) => svg(s, <path d="M20 6 9 17l-5-5" />),
  // lock
  lock: (s = 12) => svg(s, <>
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </>),
  // circle
  circle: (s = 12) => svg(s, <circle cx="12" cy="12" r="9" />),
  // mail
  mail: (s = 12) => svg(s, <>
    <rect x="2" y="4" width="20" height="16" rx="2" />
    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
  </>),
  // credit-card
  card: (s = 12) => svg(s, <>
    <rect x="2" y="5" width="20" height="14" rx="2" />
    <path d="M2 10h20" />
  </>),
  // wallet
  wallet: (s = 12) => svg(s, <>
    <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
    <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
  </>),
};

// ── small presentational pieces ────────────────────────────────────────────
type Stat = { icon: React.ReactNode; value: string; unit: string };

// One ceiling: icon, number, unit. Hairline only, no fill, so a row of these
// reads as a spec strip rather than a row of buttons.
function StatChip({ icon, value, unit }: Stat) {
  return (
    <span className="frame inline-flex items-center gap-1.5 px-2 py-1">
      <span className="text-zinc-600">{icon}</span>
      <span className="text-[12px] text-zinc-200 tabular-nums">{value}</span>
      <span className="text-[11px] text-zinc-500">{unit}</span>
    </span>
  );
}

// A labelled strip of chips. The label is the whole point: "per sandbox" and
// "org-wide" are different ceilings and must never blur into one row.
function StatRow({ label, stats }: { label: string; stats: Stat[] }) {
  if (!stats.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5">
      <span className="w-[76px] shrink-0 text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      {stats.map((s) => <StatChip key={s.unit} {...s} />)}
    </div>
  );
}

function PlanFrame({ children }: { children: React.ReactNode }) {
  return <div className="frame p-4 mb-4 bg-zinc-950/40">{children}</div>;
}

function PlanLabel() {
  return <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">plan</div>;
}

// ── panel ──────────────────────────────────────────────────────────────────
export function PlanPanel({ api, canManage, authedAt }: PlanPanelProps) {
  const [status, setStatus] = useState<TierStatus | null>(null);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    // Members never reach the endpoint: the server 403s them, so asking would
    // only log a denial and show them an error for a card they can't see.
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
    <PlanFrame>
      <PlanLabel />
      <div className="text-[12px] text-amber-400/90">
        Plan details unavailable right now.{' '}
        <button type="button" onClick={() => setRetry((n) => n + 1)} className="underline text-amber-300">retry</button>
      </div>
    </PlanFrame>
  );

  if (!status) return (
    <div className="frame p-4 mb-4 bg-zinc-950/40 fade-in">
      <span className="skeleton skel-line block" style={{ width: '40px', marginBottom: '0.6rem' }} />
      <span className="skeleton skel-value block" style={{ width: '90px', marginBottom: '0.9rem' }} />
      <div className="space-y-1.5">
        {[0, 1].map((row) => (
          <div key={row} className="flex items-center gap-1.5">
            <span className="skeleton skel-line block" style={{ width: '64px' }} />
            {[0, 1, 2].map((i) => (
              <span key={i} className="skeleton block" style={{ width: '84px', height: '1.75rem' }} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );

  const { enabled, managed, currentTier, limits, ladder, next, signals } = status;
  const showProgress = enabled && managed && Array.isArray(ladder);
  const rungs: TierRung[] = Array.isArray(ladder) ? ladder : [];
  // The per-rung bundle is a newer, optional field. Show the resource columns
  // only when at least one rung actually carries one.
  const showRungLimits = rungs.some((r) => !!r.limits);

  const keep = (stats: (Stat | null)[]): Stat[] => stats.filter((s): s is Stat => s !== null);
  const stat = (icon: React.ReactNode, value: string | null, unit: string): Stat | null =>
    value == null ? null : { icon, value, unit };

  const perBox = keep([
    stat(Icon.cpu(), fmtInt(limits?.maxCpu), 'vCPU'),
    stat(Icon.ram(), fmtGiB(limits?.maxRamMb), 'GiB RAM'),
    stat(Icon.disk(), fmtInt(limits?.maxDiskGb), 'GB disk'),
  ]);
  const orgWide = keep([
    stat(Icon.cpu(), fmtInt(limits?.poolCpu), 'vCPU'),
    stat(Icon.ram(), fmtGiB(limits?.poolRamMb), 'GiB RAM'),
    stat(Icon.disk(), fmtInt(limits?.poolDiskGb), 'GB disk'),
    stat(Icon.box(), fmtInt(limits?.inflight), 'sandboxes in flight'),
    stat(Icon.layers(), fmtInt(limits?.templates), 'templates'),
  ]);

  return (
    <PlanFrame>
      <div className="mb-3">
        <PlanLabel />
        <div className="flex items-center gap-2">
          <span className="text-2xl text-zinc-100 leading-none">{tierLabel(currentTier)}</span>
          {showProgress && <span className="badge b-mut">automatic</span>}
        </div>
      </div>

      {/* Ceilings, split by what they govern. One sandbox can be this big; the
          org as a whole can run this much. Both, always labelled. */}
      <div className="space-y-1.5">
        <StatRow label="per sandbox" stats={perBox} />
        <StatRow label="org-wide" stats={orgWide} />
      </div>

      {/* Manual / enterprise / internal org: the tier does not move on its own.
          Say that, and show no ladder, no next rung, no upgrade language. */}
      {!managed && (
        <div className="text-[12px] text-zinc-500 mt-3 pt-3 border-t border-zinc-900">
          This plan is managed directly and does not change automatically.
        </div>
      )}

      {/* Automatic upgrades switched off deployment-wide: the server sends no
          ladder at all, so the tier table below cannot render. Say so instead of
          showing nothing, which reads as a missing feature rather than an
          operator setting. Deliberately no upgrade language: with the flag off,
          nothing here would ever fire. */}
      {managed && !enabled && (
        <div className="text-[12px] text-zinc-500 mt-3 pt-3 border-t border-zinc-900">
          Automatic tier upgrades are switched off on this deployment, so this plan does not
          change on its own and there is no tier ladder to show.
        </div>
      )}

      {showProgress && (
        <>
          {rungs.length > 0 && (
            <div className="mt-4 pt-4 border-t border-zinc-900">
              <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">tiers</div>
              <div className="frame overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-zinc-900 text-[10px] uppercase tracking-wider text-zinc-600">
                      <th scope="col" className="font-normal px-2.5 py-1.5">tier</th>
                      {showRungLimits && <th scope="col" className="font-normal px-2.5 py-1.5">org-wide</th>}
                      {showRungLimits && <th scope="col" className="font-normal px-2.5 py-1.5">per sandbox</th>}
                      {/* w-full on the last column: the others then hug their
                          content instead of the tier column eating the slack. */}
                      <th scope="col" className="font-normal px-2.5 py-1.5 w-full">unlocks at</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900">
                    {[...rungs].sort((a, b) => Number(a.rank) - Number(b.rank)).map((r) => {
                      const tone = r.current ? 'text-zinc-300' : 'text-zinc-500';
                      return (
                        <tr key={r.tier} className={r.current ? 'bg-brand-500/[0.06]' : undefined}>
                          <td className="px-2.5 py-1.5 whitespace-nowrap">
                            <span className="inline-flex items-center gap-1.5">
                              <span className={r.met ? 'text-emerald-400' : 'text-zinc-700'} title={r.met ? 'requirements met' : 'not unlocked yet'}>
                                {r.met ? Icon.check() : Icon.lock()}
                              </span>
                              <span className={'text-[12px] ' + (r.current ? 'text-zinc-100' : r.met ? 'text-zinc-400' : 'text-zinc-500')}>
                                {tierLabel(r.tier)}
                              </span>
                              {r.current && (
                                <span className="text-[9px] uppercase tracking-wider text-brand-400">current</span>
                              )}
                            </span>
                          </td>
                          {showRungLimits && (
                            <td className={'px-2.5 py-1.5 whitespace-nowrap text-[11px] tabular-nums ' + tone}>
                              {bundleLine(r.limits, 'pool')}
                            </td>
                          )}
                          {showRungLimits && (
                            <td className={'px-2.5 py-1.5 whitespace-nowrap text-[11px] tabular-nums ' + tone}>
                              {bundleLine(r.limits, 'box')}
                            </td>
                          )}
                          <td className="px-2.5 py-1.5 whitespace-nowrap text-[11px] text-zinc-500">
                            {rungRequires(r)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="mt-4">
            {next ? (
              <>
                <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">unlock {tierLabel(next.tier)}</div>
                {next.missing.length ? (
                  <div className="space-y-1">
                    {next.missing.map((m, i) => (
                      <div key={i} className="flex items-center gap-2 text-[12px] text-zinc-400">
                        <span className="text-zinc-700">{Icon.circle()}</span>
                        {m}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-[12px] text-emerald-400">
                    <span>{Icon.check()}</span>
                    You qualify for {tierLabel(next.tier)}. It applies on the next sync.
                  </div>
                )}
              </>
            ) : (
              <div className="text-[12px] text-zinc-500">You are on the highest tier.</div>
            )}
          </div>

          {/* Signals the ladder is judged on. State is in the words, not only
              in the colour, so one icon per item is enough. */}
          {signals && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 text-[11px]">
              <span className={'inline-flex items-center gap-1.5 ' + (signals.emailVerified ? 'text-emerald-400' : 'text-zinc-600')}>
                {Icon.mail()} {signals.emailVerified ? 'email verified' : 'email not verified'}
              </span>
              <span className={'inline-flex items-center gap-1.5 ' + (signals.hasCard ? 'text-emerald-400' : 'text-zinc-600')}>
                {Icon.card()} {signals.hasCard ? 'card on file' : 'no card on file'}
              </span>
              <span className="inline-flex items-center gap-1.5 text-zinc-500 tabular-nums">
                {Icon.wallet()} {fmtUsd(signals.cashPaidUsd)} paid to date
              </span>
            </div>
          )}
        </>
      )}
    </PlanFrame>
  );
}

export default PlanPanel;
