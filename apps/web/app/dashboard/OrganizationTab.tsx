'use client';

// Organization tab — the typed, JSX home for everything org-scoped: the active
// org header, your access level, members/roles, invites, and quota cards.
// Switching orgs lives ONLY in the sidebar account dropdown — this page just
// shows the active org. Deliberately a standalone strict-TS component (the surrounding
// dashboard/page.tsx is the legacy @ts-nocheck createElement port); it reuses
// the shared design-system CSS classes (frame / btn-* / input / modal-*) rather
// than the untyped JS primitives, and receives api/me/toast/confirm as props so
// it stays decoupled from that file.

import { PlatinumSelect } from '@/components/platinum-select';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { AddIcon } from '@/components/add-icon';
import React, { useCallback, useEffect, useState } from 'react';
import { Check, CopySimple as Copy } from '@phosphor-icons/react';
import { DatePicker } from '@/components/date-picker';
import { Avatar } from './Avatar';
import { PlanPanel } from './PlanPanel';

// ── shared shapes (mirror what page.tsx already provides) ──────────────────
export type OrgApi = {
  get: (path: string, opts?: unknown) => Promise<any>;
  // The third arg is page.tsx's per-call options (e.g. `{ quiet: true }` to
  // suppress the automatic error toast); it was missing from this signature.
  post: (path: string, body?: unknown, opts?: unknown) => Promise<any>;
  patch: (path: string, body?: unknown) => Promise<any>;
  put: (path: string, raw?: unknown) => Promise<any>;
  del: (path: string) => Promise<any>;
};

export type OrgSummary = {
  id: string;
  name: string;
  slug?: string;
  role: 'owner' | 'admin' | 'member' | string;
  personal?: boolean;
};

export type OrgMe = {
  user?: { id: string; email: string; name?: string | null; image?: string | null } | null;
  orgRole?: 'owner' | 'admin' | 'member';
  activeOrgId?: string;
  orgs?: OrgSummary[];
} | null;

export type OrgToast = {
  info: (msg: string, ttl?: number) => void;
  success: (msg: string, ttl?: number) => void;
  error: (msg: string, ttl?: number) => void;
};

// Matches page.tsx confirm() — string shorthand or an options object; resolves
// true when the user confirms.
export type OrgConfirm = (opts: string | {
  title?: string;
  subtitle?: string;
  body?: string;
  danger?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}) => Promise<boolean>;

export type OrgMember = {
  userId: string;
  role: 'owner' | 'admin' | 'member' | string;
  createdAt?: string;
  user?: { id: string; email: string; name?: string | null; image?: string | null } | null;
};

export type OrgInvite = {
  id: string;
  email: string;
  role: 'admin' | 'member' | string | null;
  status?: 'pending' | 'accepted' | 'rejected' | 'cancelled' | string;
  expiresAt?: string;
};

// An invitation addressed to the CURRENT user (the inbox side), joined with the
// org name + inviter identity by GET /v1/auth/orgs/invites/received.
export type ReceivedInvite = {
  id: string;
  orgId: string;
  orgName: string;
  orgSlug?: string | null;
  role: 'admin' | 'member' | string | null;
  status?: string;
  expiresAt?: string;
  inviterName?: string | null;
  inviterEmail?: string | null;
};

export type OrgQuotaField = { used: number; cap: number };
export type OrgQuota = {
  tier: string | null;
  // Set while the org is suspended (a reversible admin freeze). null otherwise.
  // Rides on the quota payload because that's already fetched on this page.
  suspended?: { reason: string; expiresAt: string } | null;
  // Sandbox count is DERIVED (pool ÷ per-sandbox min); cap null = unlimited (enterprise).
  sandboxes: { used: number; cap: number | null };
  inflight: OrgQuotaField;
  templates: OrgQuotaField;
  // Max size of ONE sandbox this org's tier allows (display-only).
  perSandbox?: { maxCpu: number; maxRamMb: number; maxDiskGb: number };
  // Aggregate resource pool: total vCPU/RAM/disk in use vs the org's pool (cap null = unlimited).
  pool?: {
    cpu: { used: number; cap: number | null };
    ramMb: { used: number; cap: number | null };
    diskGb: { used: number; cap: number | null };
  };
};

export type OrganizationTabProps = {
  api: OrgApi;
  me: OrgMe;
  toast: OrgToast;
  confirm: OrgConfirm;
  authedAt?: number;
  onAuthedAtBump?: () => void;
  onRefreshMe?: () => void;
  // A platform admin (me.role === 'admin') is billing-capable everywhere else in
  // the dashboard, so they may read the plan even when their org role is member.
  // Optional: the tab works unchanged when the caller does not pass it.
  platformAdmin?: boolean;
  // Which slice to render. 'organization' (default) = active org + quota +
  // create/join. 'members' = the members roster + invites. Members got its own
  // sidebar tab; both views share this component's data-loading + handlers.
  view?: 'organization' | 'members';
};

export type InviteResult = {
  id: string;
  email: string;
  role: string;
  acceptUrl?: string;
  emailed?: boolean;
};

// Descriptive (not granular) permissions — the backend models coarse roles, so
// the picker explains what each role can do rather than offering scopes.
const ROLE_OPTIONS: { value: 'member' | 'admin'; title: string; blurb: string }[] = [
  { value: 'member', title: 'Member', blurb: 'Create and manage sandboxes, templates, and keys. Can see the team but not change it.' },
  { value: 'admin',  title: 'Admin',  blurb: 'Everything a member can do, plus invite, remove, and manage other members.' },
];

// The banner glows only for invites the user hasn't opened yet. We remember
// which invite ids have been "seen" in localStorage (keyed per user, so two
// accounts on one browser don't share state) — opening the panel marks all
// current invites seen, and the glow stays off across reloads until a genuinely
// new invite id appears.
const seenInvitesKey = (uid?: string) => `pt.invites.seen.${uid ?? 'anon'}`;
function loadSeenInvites(uid?: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(seenInvitesKey(uid));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch { return new Set(); }
}
function saveSeenInvites(uid: string | undefined, ids: Set<string>) {
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem(seenInvitesKey(uid), JSON.stringify([...ids])); } catch { /* quota / private mode — glow just re-fires, harmless */ }
}

// ── small presentational helpers ───────────────────────────────────────────
function OrganizationId({ id, toast }: { id: string; toast: OrgToast }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);

  async function copyId() {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
    } catch {
      toast.error('Could not copy organization ID. Select and copy it manually.');
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-zinc-400">
      <span>Organization ID:</span>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <code className="min-w-0 break-all select-all">{id}</code>
        <button
          type="button"
          className="btn-ghost shrink-0 p-1.5"
          onClick={() => void copyId()}
          aria-label="Copy organization ID"
          title="Copy organization ID"
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        </button>
        <span role="status" className="text-[11px]">{copied ? 'Copied' : ''}</span>
      </div>
    </div>
  );
}

function Card({ label, right, children }: {
  label?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="frame p-4 mb-4 bg-zinc-950/40">
      {(label || right) && (
        <div className="flex items-center justify-between mb-3">
          {label && <div className="text-[11px] uppercase tracking-wider text-zinc-500">{label}</div>}
          {right}
        </div>
      )}
      {children}
    </div>
  );
}

// One quota cell — "used / cap" with a thin usage bar (red near the ceiling).
// Segmented tick meter: used ticks filled (grayscale platinum; turns red only as
// a functional over-limit warning near the ceiling), the rest a dim track. Sharp
// corners + no decorative colour, per the design system. For small caps (≤ MAX)
// each tick is one unit; for larger caps the ticks scale proportionally so the
// bar never gets too dense.
function SegmentBar({ used, cap }: { used: number; cap: number }) {
  const MAX = 30;
  const segs = cap > 0 ? Math.min(cap, MAX) : MAX;
  const ratio = cap > 0 ? Math.min(1, used / cap) : 0;
  const filled = used > 0 ? Math.max(1, Math.round(ratio * segs)) : 0;
  const hot = ratio >= 0.9;
  return (
    <div className="flex gap-[3px]" aria-hidden="true">
      {Array.from({ length: segs }).map((_, i) => (
        <span
          key={i}
          className={'h-3.5 flex-1 ' + (i < filled ? (hot ? 'bg-red-400' : 'bg-zinc-300') : 'bg-zinc-800')}
        />
      ))}
    </div>
  );
}

// One RESOURCE limit row — label · used/limit bar · value. Horizontal so the three
// pool limits (vCPU/Memory/Storage) read as a compact list. The resource pool IS the
// only governor, so ONLY these get a bar; counts (sandboxes/templates) are plain text
// below. cap null/0 → "unlimited" (enterprise), no bar. has=false → skeleton.
function ResourceRow({ label, used, cap, unit, has }: {
  label: string;
  used: number;
  cap: number | null;
  unit?: string;
  has: boolean;
}) {
  const capped = cap != null && cap > 0;
  const suffix = unit ? ` ${unit}` : '';
  return (
    <div className="flex items-center gap-3">
      <span className="w-16 shrink-0 text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      <div className="flex-1 min-w-0">
        {!has
          ? <span className="skeleton fade-in block" style={{ height: '0.875rem' }} />
          : capped ? <SegmentBar used={used} cap={cap!} /> : <div className="h-3.5" />}
      </div>
      <span className="w-28 shrink-0 text-right text-[11px] tabular-nums text-zinc-400">
        {has ? (capped ? `${used} / ${cap}${suffix}` : `${used}${suffix} · unlimited`) : ''}
      </span>
    </div>
  );
}

// A small framed chip — neutral by default, accent for the caller's own role.
// Inline editor for a pending invite: role and expiry, saved with one PATCH.
// The picker is bounded to [today, today + 7d] because the server caps a new
// expiry at the same TTL a fresh invite gets — better to make the out-of-range
// date unpickable than to explain a 400 afterwards.
//
// `iso()` is UTC-based (toISOString) ON PURPOSE here, unlike the local-time
// formatting in lib/date-value.ts: save() sends `${date}T23:59:59.000Z`, so the
// bound has to be measured on the same UTC axis as the payload. Formatting it
// locally would let a user west of UTC pick a date whose 23:59:59Z has already
// passed, which the server rejects as a non-future expiry. <DatePicker> treats
// min/max as opaque YYYY-MM-DD strings and compares them lexically, so passing
// these through changes nothing.
function InviteEditor({ invite, busy, onSave, onCancel }: {
  invite: OrgInvite;
  busy: boolean;
  onSave: (patch: { role?: string; expiresAt?: string }) => void;
  onCancel: () => void;
}) {
  const [role, setRole] = useState(String(invite.role ?? 'member'));
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const today = new Date();
  const maxDate = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
  const [date, setDate] = useState(invite.expiresAt ? iso(new Date(invite.expiresAt)) : iso(maxDate));

  const save = () => {
    const patch: { role?: string; expiresAt?: string } = {};
    if (role !== String(invite.role ?? 'member')) patch.role = role;
    // Send end-of-day so picking "today" doesn't resolve to a midnight already
    // in the past, which the server would reject as a non-future expiry.
    const picked = new Date(`${date}T23:59:59.000Z`);
    if (!invite.expiresAt || picked.getTime() !== new Date(invite.expiresAt).getTime()) {
      patch.expiresAt = picked.toISOString();
    }
    if (!patch.role && !patch.expiresAt) { onCancel(); return; }
    onSave(patch);
  };

  return (
    <span className="flex items-center gap-1.5">
      <PlatinumSelect
        value={role}
        onChange={(e) => setRole(e.target.value)}
        aria-label="Invite role"
        className="input !h-auto py-0 px-1 text-[11px]"
      >
        <option value="member">member</option>
        <option value="admin">admin</option>
      </PlatinumSelect>
      {/* clearable={false}: an expiry is required here — save() would build
          `new Date('T23:59:59.000Z')` from an empty value and throw on
          .toISOString(). Nothing else in this editor offers a "no expiry". */}
      <DatePicker
        compact
        clearable={false}
        value={date}
        min={iso(today)}
        max={iso(maxDate)}
        onChange={setDate}
        aria-label="Invite expiry"
        className="!h-auto py-0 px-1 text-[11px]"
      />
      <button onClick={save} disabled={busy} className="btn-primary text-[11px] py-0 px-1.5 disabled:opacity-40">
        {busy ? '…' : 'save'}
      </button>
      <button onClick={onCancel} disabled={busy} className="btn-ghost text-[11px] py-0 px-1">cancel</button>
    </span>
  );
}

function Chip({ children, accent = false }: { children: React.ReactNode; accent?: boolean }) {
  return (
    <span className={
      'frame px-2 py-0.5 text-[10px] uppercase tracking-wider ' +
      (accent ? 'text-brand-400 border-brand-700' : 'text-zinc-300')
    }>
      {children}
    </span>
  );
}

// ── invite popup ────────────────────────────────────────────────────────────
// Email + descriptive role picker. On success: if the server emailed the invite
// we toast + close; otherwise we fall back to a copy-link panel (email infra is
// optional — see apps/api/src/email/client.ts).
function InviteModal({ orgName, emailEnabled, onSubmit, onClose, toast }: {
  orgName: string;
  emailEnabled: boolean;
  onSubmit: (email: string, role: 'admin' | 'member') => Promise<InviteResult>;
  onClose: () => void;
  toast: OrgToast;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [result, setResult] = useState<InviteResult | null>(null);

  // Right-side drawer (standardised with New-sandbox / New-template) — slides in
  // on mount, out on close. Matches the .drawer-* transition timing (480ms).
  // Only the EXIT is state-driven: a mounted panel is already in its open
  // position and animates itself in (see .drawer-panel in globals.css).
  const [closing, setClosing] = useState(false);
  const closedRef = React.useRef(false);
  const close = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    setClosing(true);
    setTimeout(() => onClose(), 480);
  }, [onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [close]);

  // For the in-browser copy link, prefer the current origin so a teammate gets a
  // link to the host the admin is actually on (the server's acceptUrl is built
  // from PT_PUBLIC_APP_ORIGIN, which may be unset/prod in dev). The emailed link
  // still uses the server value.
  const acceptUrl = (result && typeof window !== 'undefined')
    ? `${window.location.origin}/dashboard?invite=${result.id}`
    : (result?.acceptUrl ?? '');

  const submit = async () => {
    const addr = email.trim();
    if (!addr || busy) return;
    setBusy(true); setErr('');
    try {
      const r = await onSubmit(addr, role);
      if (r.emailed) { toast.success(`Invitation emailed to ${addr}`); close(); return; }
      setResult(r); // email disabled / not sent → show the copy-link fallback
    } catch (ex: any) {
      setErr(String(ex?.message || ex));
    } finally { setBusy(false); }
  };

  return (
    <>
      <div className={`drawer-backdrop ${closing ? 'drawer-out' : ''}`} onClick={close} />
      <div
        className={`drawer-panel ${closing ? 'drawer-out' : ''}`}
        style={{ maxWidth: '440px' }}
        role="dialog"
        aria-modal="true"
        aria-label="Invite a member"
      >
        <div className="drawer-head">
          <div>
            <div className="text-zinc-100 text-[16px] font-medium">Invite a member</div>
            <div className="text-zinc-500 text-[12px] mt-0.5">to {orgName}</div>
          </div>
          <button onClick={close} className="btn-ghost text-[18px]" aria-label="close">×</button>
        </div>
        <div className="drawer-body">
          {result ? (
            <div className="flex flex-col gap-2">
              <div className="text-[12px] text-zinc-400">
                Share this invite link with <span className="text-zinc-200">{result.email}</span>. They sign in with that address to join as {result.role}.
              </div>
              <code className="frame bg-black text-zinc-100 text-[12px] px-2 py-1 break-all">{acceptUrl}</code>
              <div className="flex gap-2">
                <button className="btn-secondary" onClick={() => { navigator.clipboard?.writeText(acceptUrl); toast.success('Invite link copied'); }}>copy link</button>
                <button className="btn-ghost" onClick={close}>done</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <span className="label">email</span>
                <input
                  autoFocus
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
                  placeholder="teammate@example.com"
                  className="input"
                />
                <span className="text-[11px] text-zinc-600">
                  {emailEnabled
                    ? 'We’ll email them an invite link to join.'
                    : 'You’ll get a shareable invite link.'}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                <span className="label">role</span>
                {ROLE_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    onClick={() => setRole(o.value)}
                    className={'frame text-left px-3 py-2 ' + (role === o.value ? 'border-brand-600 bg-brand-500/5' : 'frame-hover')}
                  >
                    <div className="flex items-center gap-2">
                      <span className={'inline-block w-2 h-2 ' + (role === o.value ? 'bg-brand-500' : 'bg-zinc-700')} />
                      <span className="text-[13px] text-zinc-100">{o.title}</span>
                    </div>
                    <div className="text-[12px] text-zinc-500 mt-1 leading-relaxed">{o.blurb}</div>
                  </button>
                ))}
              </div>
              <InlineError msg={err} busy={busy} className="frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2" />
            </div>
          )}
        </div>
        {!result && (
          <div className="drawer-foot">
            <button className="btn-ghost" onClick={close} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={submit} disabled={!email.trim() || busy}><BusyLabel busy={busy} idle="Send invite" working="…" /></button>
          </div>
        )}
      </div>
    </>
  );
}

// ── received-invites panel ──────────────────────────────────────────────────
// Opened from the glowing banner. Lists every org the current user has been
// invited to — who invited them, what role — with Join / Decline per row.
function ReceivedInvitesModal({ invites, busyId, onJoin, onDecline, onClose }: {
  invites: ReceivedInvite[];
  busyId: string;
  onJoin: (inv: ReceivedInvite) => void;
  onDecline: (inv: ReceivedInvite) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6 dlg-fade" onClick={onClose}>
      <div className="modal-shell dlg-pop" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460 }}>
        <div className="modal-head">
          <div>
            <div className="text-zinc-100 text-[15px]">Your invitations</div>
            <div className="text-zinc-500 text-[12px] mt-0.5">Organizations that invited you to join</div>
          </div>
          <button onClick={onClose} className="btn-ghost text-[18px]" aria-label="close">×</button>
        </div>
        <div className="modal-body">
          {invites.length === 0 ? (
            <div className="text-[13px] text-zinc-500 py-4 text-center">You’re all caught up — no pending invitations.</div>
          ) : (
            <div className="space-y-2">
              {invites.map((inv) => {
                const busy = busyId === inv.id;
                const inviter = inv.inviterName || inv.inviterEmail || 'a teammate';
                return (
                  <div key={inv.id} className="frame p-3 bg-zinc-950/40">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[14px] text-zinc-100 truncate">{inv.orgName}</div>
                        <div className="text-[12px] text-zinc-500 truncate mt-0.5">
                          Invited by {inviter} · as {inv.role ?? 'member'}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          onClick={() => onDecline(inv)}
                          disabled={busy}
                          className="btn-ghost text-[12px] text-zinc-400 hover:text-zinc-200"
                        >
                          Decline
                        </button>
                        <button
                          onClick={() => onJoin(inv)}
                          disabled={busy}
                          className="invite-cta"
                        >
                          {busy ? 'Joining…' : 'Join'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function OrganizationTab({ api, me, toast, confirm, authedAt, onAuthedAtBump, onRefreshMe, platformAdmin, view = 'organization' }: OrganizationTabProps) {
  // Organization is now one consolidated page: org header + usage, members
  // roster + invites, and create/join — all shown together. The `view` prop is
  // vestigial (Members lost its own nav item); deep-links to #members render
  // the same combined page.
  const showMembers = true;
  const showOrg = true;
  // Reconcile the identity snapshot every time this tab is opened. `me.orgs` is a
  // one-shot fetch that only otherwise refreshes on login / own org-switch, so an
  // org you were removed from by someone else lingers in "Your organizations"
  // until you act on it. Refetching /me on mount drops those stale rows on view.
  useEffect(() => { onRefreshMe?.(); }, [onRefreshMe]);

  const orgs = me?.orgs ?? [];
  const activeOrg = orgs.find((o) => o.id === me?.activeOrgId) ?? null;
  const myRole = me?.orgRole ?? activeOrg?.role ?? 'member';
  const isOwner = myRole === 'owner';
  const isOwnerOrAdmin = myRole === 'owner' || myRole === 'admin';
  // Who may read the plan. GET /v1/billing/tier is owner/admin on the server, and
  // a platform admin passes that gate too. Members get no plan card at all.
  const canViewPlan = isOwnerOrAdmin || !!platformAdmin;
  const myUserId = me?.user?.id;
  // NOTE: we deliberately do NOT gate invites on the "personal" flag. That flag
  // is a slug-shape heuristic (name-xxxxxx) that ALSO matches user-created orgs,
  // so gating on it wrongly hid "+ Add member" for every org. Owner/admin can
  // invite into any org they manage.
  const canInvite = isOwnerOrAdmin;

  const [quota, setQuota] = useState<OrgQuota | null>(null);
  const [quotaErr, setQuotaErr] = useState(false);

  // Quota = current usage vs the org's tier caps (display-only). Track the error
  // separately from "still loading" so a failed/missing endpoint shows a real
  // error rather than masquerading as zero quota.
  useEffect(() => {
    let cancelled = false;
    // Reset to loading so an org switch shows "—/loading" rather than the
    // previous org's numbers while the refetch is in flight.
    setQuota(null); setQuotaErr(false);
    api.get('/v1/auth/orgs/quota', { quiet: true })
      .then((q: OrgQuota) => { if (!cancelled) { setQuota(q); setQuotaErr(false); } })
      .catch(() => { if (!cancelled) { setQuota(null); setQuotaErr(true); } });
    return () => { cancelled = true; };
  }, [api, authedAt]);


  const [members, setMembers] = useState<OrgMember[]>([]);
  const [invites, setInvites] = useState<OrgInvite[]>([]);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);

  // ── invitations addressed to ME (the inbox side) ──────────────────────────
  // Drives the glowing banner + the review panel. `received` is the live list;
  // `seenIds` tracks which the user has already looked at (glow = there's at
  // least one unseen invite).
  const [received, setReceived] = useState<ReceivedInvite[]>([]);
  const [invitesPanelOpen, setInvitesPanelOpen] = useState(false);
  const [joinBusyId, setJoinBusyId] = useState('');
  const [seenIds, setSeenIds] = useState<Set<string>>(new Set());
  useEffect(() => { setSeenIds(loadSeenInvites(myUserId)); }, [myUserId]);

  // `receivedCount` is the cheap poll: the banner only ever needed a number, and
  // the full list drags in an org + inviter join per row. The list is fetched
  // alongside it because the banner also names the single-invite case, but the
  // count is what the banner's visibility keys on, so the two are requested
  // together and the count wins on disagreement (it is the same predicate,
  // server-side, so they only disagree across a race).
  const [receivedCount, setReceivedCount] = useState(0);
  const refreshReceived = useCallback(() => {
    if (!myUserId) { setReceived([]); setReceivedCount(0); return; }
    api.get('/v1/auth/orgs/invites/received/count', { quiet: true })
      .then((r: { count?: number }) => setReceivedCount(Number(r?.count ?? 0)))
      .catch(() => setReceivedCount(0));
    api.get('/v1/auth/orgs/invites/received', { quiet: true })
      .then((r: ReceivedInvite[]) => setReceived(Array.isArray(r) ? r : []))
      .catch(() => setReceived([]));
  }, [api, myUserId]);
  useEffect(() => { refreshReceived(); }, [refreshReceived, authedAt]);

  const hasNewInvites = received.some((inv) => !seenIds.has(inv.id));
  // Falls back to the list length if the count request itself failed, so a
  // transient error on the cheap call can't hide invitations the user has.
  const pendingInviteCount = receivedCount || received.length;

  // Mirrors the server's last-owner guard so the Leave affordance is disabled
  // with a reason rather than 409ing on click. Derived from the roster the page
  // already loads; the server check is the one that actually decides.
  const isLastOwner = isOwner && members.filter((m) => m.role === 'owner').length <= 1;

  // Opening the panel = the user has seen everything currently pending → stop
  // the glow and persist that so it stays quiet until a new invite arrives.
  const openInvitesPanel = useCallback(() => {
    setInvitesPanelOpen(true);
    const next = new Set(received.map((i) => i.id));
    setSeenIds(next);
    saveSeenInvites(myUserId, next);
  }, [received, myUserId]);

  const acceptReceived = useCallback(async (inv: ReceivedInvite) => {
    setJoinBusyId(inv.id);
    try {
      const r = await api.post('/v1/auth/orgs/invites/accept', { code: inv.id });
      toast.success(`Joined ${r?.orgName ?? inv.orgName}`);
      setReceived((prev) => prev.filter((x) => x.id !== inv.id));
      onAuthedAtBump?.();   // server made it the active org — refresh sidebar + /me
    } catch (e: any) {
      toast.error(String(e?.message || e));
    } finally { setJoinBusyId(''); }
  }, [api, toast, onAuthedAtBump]);

  const declineReceived = useCallback(async (inv: ReceivedInvite) => {
    if (!await confirm({
      title: `Decline invitation to ${inv.orgName}?`,
      body: 'You can be re-invited later by any owner or admin.',
      confirmLabel: 'Decline',
    })) return;
    setJoinBusyId(inv.id);
    try {
      await api.post('/v1/auth/orgs/invites/' + inv.id + '/decline', {});
      setReceived((prev) => prev.filter((x) => x.id !== inv.id));
      toast.info('Invitation declined');
    } catch (e: any) {
      toast.error(String(e?.message || e));
    } finally { setJoinBusyId(''); }
  }, [api, confirm, toast]);

  // Whether invites are actually emailed (Resend configured) vs. shown as a
  // copy link. Public config endpoint; failure → assume link-only.
  useEffect(() => {
    let cancelled = false;
    api.get('/v1/auth/config', { quiet: true })
      .then((c: any) => { if (!cancelled) setEmailEnabled(!!c?.emailEnabled); })
      .catch(() => { if (!cancelled) setEmailEnabled(false); });
    return () => { cancelled = true; };
  }, [api]);

  const refreshMembers = useCallback(() => {
    api.get('/v1/auth/orgs/members').then(setMembers).catch(() => setMembers([]));
  }, [api]);
  const refreshInvites = useCallback(() => {
    if (!isOwnerOrAdmin) { setInvites([]); return; }
    api.get('/v1/auth/orgs/invites').then(setInvites).catch(() => setInvites([]));
  }, [api, isOwnerOrAdmin]);
  useEffect(() => { refreshMembers(); refreshInvites(); }, [refreshMembers, refreshInvites, authedAt]);

  const changeRole = useCallback(async (userId: string, role: string) => {
    // Promoting to owner is a high-privilege, hard-to-reverse grant (owners can
    // manage billing, members, and remove other owners) — confirm first.
    if (role === 'owner' && !await confirm({
      title: 'Make this member an owner?',
      body: 'Owners can manage billing, members, and other owners. This is hard to undo.',
      confirmLabel: 'Make owner', danger: true,
    })) { refreshMembers(); return; }   // refresh resets the <PlatinumSelect> back
    try {
      await api.patch('/v1/auth/orgs/members/' + userId, { role });
      refreshMembers();
    } catch (e: any) { toast.error(String(e?.message || e)); }
  }, [api, confirm, refreshMembers, toast]);

  // Walk out of the active org. Distinct from removeMember below even for your
  // own row: DELETE /orgs/members/:userId is owner/admin-gated, so a plain
  // member "leaving" through it just got a 403. POST /orgs/leave is the
  // self-service door.
  const [leaveBusy, setLeaveBusy] = useState(false);
  const leaveOrg = useCallback(async () => {
    if (!await confirm({
      title: `Leave ${activeOrg?.name ?? 'this organization'}?`,
      body: 'You lose access to its sandboxes, and your API keys for it are revoked. An owner or admin can re-invite you later.',
      confirmLabel: 'Leave', danger: true,
    })) return;
    setLeaveBusy(true);
    try {
      await api.post('/v1/auth/orgs/leave', {});
      window.location.href = '/dashboard';
    } catch (e: any) {
      toast.error(String(e?.message || e));
      setLeaveBusy(false);
    }
  }, [api, confirm, activeOrg?.name, toast]);

  const removeMember = useCallback(async (userId: string, email?: string | null) => {
    // Your own row routes to the leave endpoint: same intent, but the one that
    // a member is actually allowed to call.
    if (userId === myUserId) return leaveOrg();
    if (!await confirm({
      title: `Remove ${email ?? 'this member'}?`,
      body: 'They lose access to every sandbox and key in this organization.',
      confirmLabel: 'Remove', danger: true,
    })) return;
    try { await api.del('/v1/auth/orgs/members/' + userId); }
    catch (e: any) { toast.error(String(e?.message || e)); return; }
    refreshMembers();
  }, [api, confirm, myUserId, leaveOrg, refreshMembers, toast]);

  const revokeInvite = useCallback(async (id: string) => {
    if (!await confirm({ title: 'Revoke invite?', body: 'The invitee can no longer accept this code.', confirmLabel: 'Revoke', danger: true })) return;
    try { await api.del('/v1/auth/orgs/invites/' + id); refreshInvites(); }
    catch (e: any) { toast.error(String(e?.message || e)); }
  }, [api, confirm, refreshInvites, toast]);

  // Editing a pending invite in place, rather than revoke-and-resend: the accept
  // link the recipient already has stays valid, and no second email goes out for
  // what is usually a corrected role.
  const [editingInvite, setEditingInvite] = useState<string>('');
  const [editBusy, setEditBusy] = useState(false);
  const updateInvite = useCallback(async (id: string, patch: { role?: string; expiresAt?: string }) => {
    setEditBusy(true);
    try {
      await api.patch('/v1/auth/orgs/invites/' + id, patch);
      setEditingInvite('');
      refreshInvites();
    } catch (e: any) {
      toast.error(String(e?.message || e));
    } finally { setEditBusy(false); }
  }, [api, refreshInvites, toast]);

  // POSTs the invite; returns the created row (id + acceptUrl + emailed) so the
  // modal can either confirm "emailed" or fall back to a copy link. Throws on
  // failure so the modal can show it inline.
  const submitInvite = useCallback(async (email: string, role: 'admin' | 'member'): Promise<InviteResult> => {
    const r = await api.post('/v1/auth/orgs/members/invite', { email, role });
    refreshInvites();
    return r as InviteResult;
  }, [api, refreshInvites]);

  // Create org now lives in the sidebar org-switcher; joining is via a shared
  // invite link handled on load — so the old createOrg/joinOrg handlers are gone.

  // ── rename / delete (owner only) ──────────────────────────────────────────
  // Both go through the better-auth organization plugin rather than a /v1 route:
  // the plugin already carries the guards we want (permission check, the
  // reserved-metadata assertion, and the soft-delete hook that writes the
  // tombstone instead of dropping the row).
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const startRename = useCallback(() => {
    setDraftName(activeOrg?.name ?? '');
    setRenaming(true);
  }, [activeOrg?.name]);

  const submitRename = useCallback(async () => {
    const name = draftName.trim();
    if (!activeOrg || !name || name === activeOrg.name) { setRenaming(false); return; }
    setRenameBusy(true);
    try {
      await api.post('/api/auth/organization/update', {
        organizationId: activeOrg.id,
        data: { name },
      });
      setRenaming(false);
      toast.success('Organization renamed');
      onRefreshMe?.();          // sidebar + header read the name from /me
    } catch (e: any) {
      toast.error(String(e?.message || e));
    } finally { setRenameBusy(false); }
  }, [api, activeOrg, draftName, toast, onRefreshMe]);

  const deleteOrg = useCallback(async () => {
    if (!activeOrg) return;
    // Deleting the only org would strand the session with nowhere to land, so
    // the button is disabled in that case and this is just belt-and-braces.
    const others = orgs.filter((o) => o.id !== activeOrg.id);
    if (others.length === 0) {
      toast.error('You need at least one other organization before deleting this one');
      return;
    }
    if (!await confirm({
      title: `Delete ${activeOrg.name}?`,
      body: 'The organization is deactivated immediately: it stops billing and no one can use it or its sandboxes again. Its billing and audit records are retained, so this is not an erasure. You cannot undo this.',
      confirmLabel: 'Delete organization',
      danger: true,
    })) return;
    setDeleteBusy(true);
    try {
      // 200 + { archived: true } is the documented success shape — the plugin's
      // delete hook throws APIError('OK') to stop the hard row delete, so this
      // resolves rather than rejecting.
      await api.post('/api/auth/organization/delete', { organizationId: activeOrg.id });
      // The session still points at the org we just archived, where every write
      // 410s. Move to another one before refreshing, or the dashboard comes back
      // up inside a dead tenant.
      await api.post('/v1/auth/orgs/switch', { orgId: others[0].id }, { quiet: true });
      toast.success(`${activeOrg.name} deleted`);
      onAuthedAtBump?.();
    } catch (e: any) {
      toast.error(String(e?.message || e));
    } finally { setDeleteBusy(false); }
  }, [api, activeOrg, orgs, confirm, toast, onAuthedAtBump]);

  return (
    <>
      {/* Glowing invitations banner — appears whenever the current user has
          pending invites to other orgs. Glows platinum-purple while there are
          unseen invites; opening the panel settles it. Shown on every org view
          (Organization + Members) so it's not missable. */}
      {pendingInviteCount > 0 && (
        <button
          type="button"
          onClick={openInvitesPanel}
          aria-label={`Review ${pendingInviteCount} organization invitation${pendingInviteCount === 1 ? '' : 's'}`}
          className={'invite-banner w-full flex items-center justify-between gap-4 px-4 py-2.5 mb-4 text-left' + (hasNewInvites ? ' is-new' : '')}
        >
          <span className="flex items-center gap-3 min-w-0">
            <span className="invite-pip">{pendingInviteCount}</span>
            <span className="text-[13px] truncate">
              {pendingInviteCount === 1 && received[0]
                ? `${received[0].orgName} invited you to join`
                : `You have ${pendingInviteCount} pending invitations`}
            </span>
          </span>
          <span className="invite-cta shrink-0">Review →</span>
        </button>
      )}

      {/* Suspension notice. A suspended org 403s every write, so the tenant is
          told why and until when in-product rather than having to read it out of
          an error body. Sits above the org card because it explains everything
          below it. */}
      {showOrg && quota?.suspended && (
        <div className="frame border-red-900/60 bg-red-950/20 px-4 py-3 mb-4">
          <div className="text-[11px] uppercase tracking-wider text-red-400/90 mb-1">Organization suspended</div>
          <div className="text-[13px] text-zinc-200">{quota.suspended.reason}</div>
          <div className="text-[11px] text-zinc-500 mt-1">
            No new sandboxes or changes until {new Date(quota.suspended.expiresAt).toLocaleString()}.
            Anything already running keeps running. Contact support if this looks wrong.
          </div>
        </div>
      )}

      {/* Header — active org + your access + quota. Switching orgs still happens
          in the sidebar account dropdown only; renaming, leaving and deleting the
          active org live here. */}
      {showOrg && (
      <Card>
        <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
          <div className="min-w-0 max-w-full">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">Active organization</div>
            {renaming ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => { e.preventDefault(); void submitRename(); }}
              >
                <input
                  autoFocus
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Escape') setRenaming(false); }}
                  maxLength={80}
                  aria-label="Organization name"
                  className="input text-[15px] py-0.5 max-w-[18rem]"
                />
                <button type="submit" disabled={renameBusy || !draftName.trim()} className="btn-primary text-[12px]">
                  {renameBusy ? 'Saving…' : 'Save'}
                </button>
                <button type="button" onClick={() => setRenaming(false)} className="btn-ghost text-[12px]">Cancel</button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[16px] text-zinc-100 truncate max-w-full sm:max-w-[18rem]">{activeOrg?.name ?? '—'}</span>
                {activeOrg?.personal && <span className="text-[10px] text-zinc-600 uppercase tracking-wider">personal</span>}
                {isOwner && activeOrg && (
                  <button onClick={startRename} className="btn-ghost text-[12px] text-zinc-400 hover:text-zinc-200">rename</button>
                )}
              </div>
            )}
            {activeOrg && <OrganizationId key={activeOrg.id} id={activeOrg.id} toast={toast} />}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[10px] uppercase tracking-wider text-zinc-600">your access</span>
            <Chip accent>{myRole}</Chip>
          </div>
        </div>

        {/* Quota — current usage vs this org's tier caps. This block owns USAGE
            only. The tier itself (and its ceilings) belongs to the plan card
            below, so the tier chip shows here only for people who don't get
            that card: otherwise the same tier would be stated twice, three
            lines apart. */}
        <div className="mt-4 pt-4 border-t border-zinc-900">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] uppercase tracking-wider text-zinc-500">Usage</span>
            {quotaErr
              ? <span className="text-[11px] text-red-400/80">couldn’t load usage</span>
              : canViewPlan
                ? null
                : quota?.tier
                  ? <Chip>{quota.tier} tier</Chip>
                  : !quota && <span className="skeleton skel-line" style={{ width: '64px', height: '1.1rem', display: 'inline-block', verticalAlign: 'middle' }} />}
          </div>
          {/* The resource POOL is the only limit — every running sandbox draws from
              vCPU / Memory / Storage, so only these get a used/limit bar. Counts
              (sandboxes/templates) + per-sandbox size are plain text below: a sandbox
              count is NOT a limit (it's bounded by pool ÷ per-sandbox size). */}
          <div className="space-y-1.5">
            <ResourceRow label="vCPU"    has={!!quota?.pool} used={quota?.pool?.cpu.used ?? 0} cap={quota?.pool?.cpu.cap ?? null} />
            <ResourceRow label="Memory"  has={!!quota?.pool} unit="GB"
              used={Math.round((quota?.pool?.ramMb.used ?? 0) / 1024)}
              cap={quota?.pool?.ramMb.cap != null ? Math.round(quota.pool.ramMb.cap / 1024) : null} />
            <ResourceRow label="Storage" has={!!quota?.pool} unit="GB" used={quota?.pool?.diskGb.used ?? 0} cap={quota?.pool?.diskGb.cap ?? null} />
          </div>
          {quota && (
            <div className="mt-3 pt-3 border-t border-zinc-900/60 space-y-1 text-[11px] text-zinc-500 tabular-nums">
              <div>
                <span className="text-zinc-300">{quota.sandboxes.used}</span> sandboxes
                {' · '}<span className="text-zinc-300">{quota.templates.used}/{quota.templates.cap}</span> templates
              </div>
              {/* Per-sandbox ceilings are a PLAN fact, so the plan card states
                  them for anyone who sees it. Members have no plan card, so
                  they get the line here instead. */}
              {quota.perSandbox && !canViewPlan && (
                <div>up to {quota.perSandbox.maxCpu} vCPU · {Math.round(quota.perSandbox.maxRamMb / 1024)} GB · {quota.perSandbox.maxDiskGb} GB each</div>
              )}
            </div>
          )}
        </div>

        {/* Leave — available to everyone, because being unable to walk out of an
            org without asking its owner is not a state anyone should be in. The
            last owner is blocked (it would orphan the org), and that is also
            what keeps you inside your own personal org.

            Sits above Delete deliberately: leaving is the far commoner intent,
            and the two read as a pair — leave takes you out, delete takes the
            org out for everyone. */}
        {activeOrg && (
          <div className="mt-4 pt-4 border-t border-zinc-900 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-wider text-zinc-500">Leave organization</div>
              <div className="text-[11px] text-zinc-600 mt-0.5">
                {isLastOwner
                  ? 'You are the last owner. Make someone else an owner first.'
                  : 'You lose access to its sandboxes, and your API keys for it are revoked.'}
              </div>
            </div>
            <button
              onClick={leaveOrg}
              disabled={leaveBusy || isLastOwner}
              className="btn-ghost text-[12px] text-red-400 hover:text-red-300 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {leaveBusy ? 'Leaving…' : 'Leave'}
            </button>
          </div>
        )}

        {/* Delete — owner only, and never the last org: archiving the one org
            you're left in would park the session somewhere every write 410s. */}
        {isOwner && activeOrg && (
          <div className="mt-4 pt-4 border-t border-zinc-900 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-wider text-zinc-500">Delete organization</div>
              <div className="text-[11px] text-zinc-600 mt-0.5">
                {orgs.length <= 1
                  ? 'You need at least one other organization before deleting this one.'
                  : 'Deactivates it for everyone. Billing and audit records are retained.'}
              </div>
            </div>
            <button
              onClick={deleteOrg}
              disabled={deleteBusy || orgs.length <= 1}
              className="btn-ghost text-[12px] text-red-400 hover:text-red-300 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {deleteBusy ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        )}
      </Card>
      )}

      {/* Plan — the org's tier, its ceilings, and the ladder above it. Sits
          directly under the active-org card because both describe the same
          thing: what this organization IS. Renders nothing for members (the
          endpoint is owner/admin only and is never called for them). */}
      {showOrg && <PlanPanel api={api} canManage={canViewPlan} authedAt={authedAt} />}

      {/* Members roster + role management */}
      {showMembers && (
      <Card
        label={`Members${members.length ? ` · ${members.length}` : ''}`}
        right={canInvite
          ? <button onClick={() => setInviteOpen(true)} className="btn-primary text-[12px]"><AddIcon />Add member</button>
          : <span className="text-[11px] text-zinc-600">read-only</span>}
      >
        <div className="frame overflow-x-auto">
          <table className="w-full data-table">
            <thead className="bg-zinc-950 text-zinc-500">
              <tr>
                <th className="text-left">member</th>
                <th className="text-right">manage</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {members.length === 0
                ? <tr><td colSpan={2} className="py-8 text-center text-zinc-500">No members yet.</td></tr>
                : members.map((m) => {
                const self = m.userId === myUserId;
                const canManage = isOwnerOrAdmin || self;
                return (
                  <tr key={m.userId}>
                    <td>
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar user={m.user} size={24} className="frame" />
                        <span className="text-zinc-100 truncate">{m.user?.name || m.user?.email || m.userId.slice(0, 12) + '…'}</span>
                        {m.user?.name && <span className="text-[11px] text-zinc-600 truncate">{m.user.email}</span>}
                      </div>
                    </td>
                    <td className="text-right">
                      <div className="flex items-center justify-end gap-2">
                      {isOwner && !self
                        ? (
                          <PlatinumSelect
                            value={m.role}
                            onChange={(e) => changeRole(m.userId, e.target.value)}
                            aria-label={`Role of ${m.user?.name || m.user?.email || 'member'}`}
                            className="input !h-auto py-0 px-1 text-[11px]"
                          >
                            <option value="member">member</option>
                            <option value="admin">admin</option>
                            <option value="owner">owner</option>
                          </PlatinumSelect>
                        )
                        : <Chip accent={self}>{m.role}</Chip>}
                      {canManage && (
                        <button
                          onClick={() => removeMember(m.userId, m.user?.email)}
                          className="btn-ghost text-[12px] text-red-400 hover:text-red-300"
                        >
                          {self ? 'leave' : 'remove'}
                        </button>
                      )}
                      </div>
                    </td>
                  </tr>
                );
                })}
            </tbody>
          </table>
        </div>
      </Card>
      )}

      {/* Pending / past invites (owner & admin only) */}
      {showMembers && isOwnerOrAdmin && invites.length > 0 && (
        <Card label="Invites">
          <div className="space-y-1">
            {invites.map((i) => (
              <div key={i.id} className="flex items-center justify-between gap-2 text-[12px] py-0.5">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="text-zinc-300 truncate">{i.email}</span>
                  {editingInvite === i.id
                    ? <InviteEditor invite={i} busy={editBusy} onSave={(p) => updateInvite(i.id, p)} onCancel={() => setEditingInvite('')} />
                    : <>
                        <span className="text-zinc-600">{i.role ?? 'member'}</span>
                        <span className="text-[10px] text-zinc-500 uppercase tracking-wider">{i.status || 'pending'}</span>
                        {i.expiresAt && i.status === 'pending' && (
                          <span className="text-[10px] text-zinc-600">expires {new Date(i.expiresAt).toLocaleDateString()}</span>
                        )}
                      </>}
                </div>
                {i.status === 'pending' && editingInvite !== i.id && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button onClick={() => setEditingInvite(i.id)} className="btn-ghost text-[12px] text-zinc-400 hover:text-zinc-200">edit</button>
                    <button onClick={() => revokeInvite(i.id)} className="btn-ghost text-[12px] text-red-400 hover:text-red-300">revoke</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Create org moved to the sidebar org-switcher ("+ Create organization").
          Joining is via a shared invite link (?invite= on load) — no join UI here. */}

      {inviteOpen && (
        <InviteModal
          orgName={activeOrg?.name ?? 'this organization'}
          emailEnabled={emailEnabled}
          onSubmit={submitInvite}
          onClose={() => setInviteOpen(false)}
          toast={toast}
        />
      )}

      {invitesPanelOpen && (
        <ReceivedInvitesModal
          invites={received}
          busyId={joinBusyId}
          onJoin={acceptReceived}
          onDecline={declineReceived}
          onClose={() => setInvitesPanelOpen(false)}
        />
      )}
    </>
  );
}

export default OrganizationTab;
