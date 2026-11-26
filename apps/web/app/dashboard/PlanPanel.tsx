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
import { Check, Circle, CreditCard, Cpu, Cube, Envelope, HardDrive, Lock, Memory, Stack, Wallet } from '@phosphor-icons/react';
import { Frame } from '@/components/ui/data';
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

// ── icons: Phosphor, the site's one icon set. Neutral tone only: an icon here labels a number, it never carries
// meaning by colour. `Icon.cpu(14)` keeps the old call shape.
const ph = (C: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>, d: number) => {
  function PlanIcon(s = d) { return <C size={s} aria-hidden />; }
  return PlanIcon;
};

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
  cpu: ph(Cpu, 14),
  ram: ph(Memory, 14),
  disk: ph(HardDrive, 14),
  box: ph(Cube, 14),
  layers: ph(Stack, 14),
  check: ph(Check, 12),
  lock: ph(Lock, 12),
  circle: ph(Circle, 12),
  mail: ph(Envelope, 12),
  card: ph(CreditCard, 12),
  wallet: ph(Wallet, 12),
};

// ── small presentational pieces ────────────────────────────────────────────
type Stat = { icon: React.ReactNode; value: string; unit: string };

// One ceiling: icon, number, unit. Hairline only, no fill, so a row of these
// reads as a spec strip rather than a row of buttons.
function StatChip({ icon, value, unit }: Stat) {
  return (
    <Frame render={<span />} className="inline-flex items-center gap-1.5 px-2 py-1">
      <span className="text-zinc-600">{icon}</span>
      <span className="text-[12px] text-zinc-200 tabular-nums">{value}</span>
      <span className="text-[11px] text-zinc-500">{unit}</span>
    </Frame>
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
  return <Frame className="p-4 mb-4 bg-zinc-950/40">{children}</Frame>;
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
    <Frame className="p-4 mb-4 bg-zinc-950/40 fade-in">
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
    </Frame>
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
          {showProgress && <Badge>automatic</Badge>}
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
              <Frame className="overflow-x-auto">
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
              </Frame>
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
