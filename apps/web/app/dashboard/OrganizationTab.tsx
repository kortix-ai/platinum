'use client';

// Organization tab — the typed, JSX home for everything org-scoped: the active
// org header + switcher, your access level, members/roles, invites, and quota
// cards. Deliberately a standalone strict-TS component (the surrounding
// dashboard/page.tsx is the legacy @ts-nocheck createElement port); it reuses
// the shared design-system CSS classes (frame / btn-* / input / modal-*) rather
// than the untyped JS primitives, and receives api/me/toast/confirm as props so
// it stays decoupled from that file.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar';

// ── shared shapes (mirror what page.tsx already provides) ──────────────────
export type OrgApi = {
  get: (path: string, opts?: unknown) => Promise<any>;
  post: (path: string, body?: unknown) => Promise<any>;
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

export type OrgQuotaField = { used: number; cap: number };
export type OrgQuota = {
  tier: string | null;
  sandboxes: OrgQuotaField;
  inflight: OrgQuotaField;
  templates: OrgQuotaField;
};

export type OrganizationTabProps = {
  api: OrgApi;
  me: OrgMe;
  toast: OrgToast;
  confirm: OrgConfirm;
  authedAt?: number;
  onAuthedAtBump?: () => void;
  onRefreshMe?: () => void;
  onSwitchOrg: (orgId: string) => void;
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
  { value: 'member', title: 'Member', blurb: 'Create and manage compute units, templates, and keys. Can see the team but not change it.' },
  { value: 'admin',  title: 'Admin',  blurb: 'Everything a member can do, plus invite, remove, and manage other members.' },
];

// ── small presentational helpers ───────────────────────────────────────────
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
// Segmented tick meter: used ticks filled (violet, red near the ceiling), the
// rest a dim track. For small caps (≤ MAX) each tick is one unit; for larger
// caps the ticks scale proportionally so the bar never gets too dense.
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
          className={'h-3.5 flex-1 rounded-[2px] ' + (i < filled ? (hot ? 'bg-red-500' : 'bg-violet-500') : 'bg-zinc-800')}
        />
      ))}
    </div>
  );
}

// When `field` is undefined (quota still loading or the fetch failed) it shows a
// neutral "—" placeholder rather than a misleading "0 / 0".
function QuotaCell({ label, field }: { label: string; field?: OrgQuotaField }) {
  const has = !!field;
  const used = field?.used ?? 0;
  const cap = field?.cap ?? 0;
  return (
    <div className="frame px-3 py-3 bg-zinc-950/40">
      <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-1 flex items-baseline gap-1">
        {has ? (
          <>
            <span className="text-[20px] text-zinc-100 tabular-nums">{used}</span>
            <span className="text-[12px] text-zinc-600 tabular-nums">/ {cap}</span>
          </>
        ) : (
          <span className="text-[20px] text-zinc-600 tabular-nums">—</span>
        )}
      </div>
      <div className="mt-2">
        <SegmentBar used={used} cap={cap} />
      </div>
    </div>
  );
}

// A small framed chip — neutral by default, accent for the caller's own role.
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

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
      if (r.emailed) { toast.success(`Invitation emailed to ${addr}`); onClose(); return; }
      setResult(r); // email disabled / not sent → show the copy-link fallback
    } catch (ex: any) {
      setErr(String(ex?.message || ex));
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6 dlg-fade" onClick={onClose}>
      <div className="modal-shell dlg-pop" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="text-zinc-100 text-[15px]">Invite a member</div>
            <div className="text-zinc-500 text-[12px] mt-0.5">to {orgName}</div>
          </div>
          <button onClick={onClose} className="btn-ghost text-[18px]" aria-label="close">×</button>
        </div>
        <div className="modal-body">
          {result ? (
            <div className="flex flex-col gap-2">
              <div className="text-[12px] text-zinc-400">
                Share this invite link with <span className="text-zinc-200">{result.email}</span>. They sign in with that address to join as {result.role}.
              </div>
              <code className="frame bg-black text-zinc-100 text-[12px] px-2 py-1 break-all">{acceptUrl}</code>
              <div className="flex gap-2">
                <button className="btn-secondary" onClick={() => { navigator.clipboard?.writeText(acceptUrl); toast.success('Invite link copied'); }}>copy link</button>
                <button className="btn-ghost" onClick={onClose}>done</button>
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
              {err && <div className="frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2">{err}</div>}
            </div>
          )}
        </div>
        {!result && (
          <div className="modal-foot">
            <button className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={submit} disabled={!email.trim() || busy}>{busy ? '…' : 'Send invite'}</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function OrganizationTab({ api, me, toast, confirm, authedAt, onAuthedAtBump, onRefreshMe, onSwitchOrg, view = 'organization' }: OrganizationTabProps) {
  const showMembers = view === 'members';
  const showOrg = view === 'organization';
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
  const myUserId = me?.user?.id;
  // NOTE: we deliberately do NOT gate invites on the "personal" flag. That flag
  // is a slug-shape heuristic (name-xxxxxx) that ALSO matches user-created orgs,
  // so gating on it wrongly hid "+ Add member" for every org. Owner/admin can
  // invite into any org they manage.
  const canInvite = isOwnerOrAdmin;

  const [quota, setQuota] = useState<OrgQuota | null>(null);
  const [quotaErr, setQuotaErr] = useState(false);
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const orgMenuRef = useRef<HTMLDivElement | null>(null);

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

  // Close the org switcher on click-outside / Escape.
  useEffect(() => {
    if (!orgMenuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (orgMenuRef.current && !orgMenuRef.current.contains(e.target as Node)) setOrgMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOrgMenuOpen(false); };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onClick); document.removeEventListener('keydown', onKey); };
  }, [orgMenuOpen]);

  const [newOrgName, setNewOrgName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [joinMsg, setJoinMsg] = useState('');

  const [members, setMembers] = useState<OrgMember[]>([]);
  const [invites, setInvites] = useState<OrgInvite[]>([]);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);

  // Per-member spend caps (owner/admin only). userLimits maps userId → spend/cap;
  // capInputs holds the editable $ value per row; orgCap/allocated drive the
  // "$X of $Y allocated" hint and mirror the server's over-allocation validation.
  const [userLimits, setUserLimits] = useState<Record<string, { limit_usd: number | null; period_spend_usd: number }>>({});
  const [capInputs, setCapInputs] = useState<Record<string, string>>({});
  const [capBusy, setCapBusy] = useState<string>('');
  const [orgCapUsd, setOrgCapUsd] = useState<number | null>(null);
  const [allocatedUsd, setAllocatedUsd] = useState(0);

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
    })) { refreshMembers(); return; }   // refresh resets the <select> back
    try {
      await api.patch('/v1/auth/orgs/members/' + userId, { role });
      refreshMembers();
    } catch (e: any) { toast.error(String(e?.message || e)); }
  }, [api, confirm, refreshMembers, toast]);

  const removeMember = useCallback(async (userId: string, email?: string | null) => {
    const self = userId === myUserId;
    const ok = await confirm(self
      ? { title: 'Leave this organization?', body: 'You can be re-invited later by any owner or admin.', confirmLabel: 'Leave', danger: true }
      : { title: `Remove ${email ?? 'this member'}?`, body: 'They lose access to every compute unit + key scoped to this org.', confirmLabel: 'Remove', danger: true });
    if (!ok) return;
    try { await api.del('/v1/auth/orgs/members/' + userId); }
    catch (e: any) { toast.error(String(e?.message || e)); return; }
    if (self) { window.location.href = '/dashboard'; return; }
    refreshMembers();
  }, [api, confirm, myUserId, refreshMembers, toast]);

  const revokeInvite = useCallback(async (id: string) => {
    if (!await confirm({ title: 'Revoke invite?', body: 'The invitee can no longer accept this code.', confirmLabel: 'Revoke', danger: true })) return;
    try { await api.del('/v1/auth/orgs/invites/' + id); refreshInvites(); }
    catch (e: any) { toast.error(String(e?.message || e)); }
  }, [api, confirm, refreshInvites, toast]);

  // Per-member spend caps — owner/admin only (the endpoint 403s otherwise).
  const refreshUserLimits = useCallback(() => {
    if (!isOwnerOrAdmin) return;
    api.get('/v1/billing/user-limits', { quiet: true }).then((r: any) => {
      const map: Record<string, { limit_usd: number | null; period_spend_usd: number }> = {};
      const inputs: Record<string, string> = {};
      for (const m of (r.members || [])) {
        map[m.user_id] = { limit_usd: m.limit_usd, period_spend_usd: m.period_spend_usd };
        inputs[m.user_id] = m.limit_usd == null ? '' : String(m.limit_usd);
      }
      setUserLimits(map); setCapInputs(inputs);
      setOrgCapUsd(r.org_limit_usd ?? null);
      setAllocatedUsd(r.total_allocated_usd ?? 0);
    }).catch(() => {});
  }, [api, isOwnerOrAdmin]);
  useEffect(() => { refreshUserLimits(); }, [refreshUserLimits, authedAt]);

  const saveCap = useCallback(async (userId: string) => {
    const raw = (capInputs[userId] ?? '').trim();
    if (raw !== '' && !(Number(raw) >= 0)) { toast.error('enter a non-negative dollar amount'); return; }
    const limit_usd = raw === '' ? null : Number(raw);
    setCapBusy(userId);
    try {
      await api.put('/v1/billing/user-limits/' + userId, JSON.stringify({ limit_usd }));
      toast.success(limit_usd == null ? 'Cap cleared' : 'Cap set');
      refreshUserLimits();
    } catch { /* api.put already surfaced the server error as a toast */ }
    finally { setCapBusy(''); }
  }, [api, capInputs, refreshUserLimits, toast]);

  // Custom stepper (the native number spinners are hidden via `.no-spinner`).
  // Steps by $1, never below 0.
  const stepCap = useCallback((userId: string, delta: number) => {
    setCapInputs((prev) => {
      const next = Math.max(0, (Number(prev[userId] ?? '') || 0) + delta);
      return { ...prev, [userId]: String(next) };
    });
  }, []);

  // POSTs the invite; returns the created row (id + acceptUrl + emailed) so the
  // modal can either confirm "emailed" or fall back to a copy link. Throws on
  // failure so the modal can show it inline.
  const submitInvite = useCallback(async (email: string, role: 'admin' | 'member'): Promise<InviteResult> => {
    const r = await api.post('/v1/auth/orgs/members/invite', { email, role });
    refreshInvites();
    return r as InviteResult;
  }, [api, refreshInvites]);

  const createOrg = useCallback(async () => {
    const name = newOrgName.trim();
    if (!name) return;
    try {
      const r = await api.post('/v1/auth/orgs', { name });
      setNewOrgName('');
      if (r?.id) {
        try { await api.post('/v1/auth/orgs/switch', { orgId: r.id }); } catch { /* stays on current org */ }
        toast.success(`Switched to ${r.name}`);
        onAuthedAtBump?.();
      }
    } catch { /* useApi already toasted */ }
  }, [api, newOrgName, toast, onAuthedAtBump]);

  const joinOrg = useCallback(async () => {
    // Accept a raw code or a pasted share link (?invite=inv_…).
    const m = joinCode.match(/[?&]invite=([^&\s]+)/) || joinCode.match(/\b(inv_[A-Za-z0-9]+)\b/);
    const code = (m ? m[1] : joinCode).trim();
    if (!code) return;
    setJoinMsg('');
    try {
      const r = await api.post('/v1/auth/orgs/invites/accept', { code });
      setJoinMsg(`Joined ${r.orgName ?? r.orgId} as ${r.role}.`);
      setJoinCode('');
      onAuthedAtBump?.();
    } catch (e: any) {
      setJoinMsg('Failed: ' + String(e?.message || e));
    }
  }, [api, joinCode, onAuthedAtBump]);

  return (
    <>
      {/* Header — active org switcher + your access + quota */}
      {showOrg && (
      <Card>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">Active organization</div>
            {/* Org switcher — popover, no page reload. */}
            <div className="relative inline-block" ref={orgMenuRef}>
              <button
                onClick={() => setOrgMenuOpen((v) => !v)}
                className="frame frame-hover px-3 py-1.5 flex items-center gap-2 text-left"
              >
                <span className="text-[16px] text-zinc-100 truncate max-w-[18rem]">{activeOrg?.name ?? '—'}</span>
                {activeOrg?.personal && <span className="text-[10px] text-zinc-600 uppercase tracking-wider">personal</span>}
                <span className="text-zinc-500 text-[12px] ml-1">{orgMenuOpen ? '▾' : '▸'}</span>
              </button>
              {orgMenuOpen && (
                <div className="absolute z-20 left-0 mt-1 min-w-[16rem] frame bg-zinc-950 py-1 text-[13px] shadow-lg">
                  {orgs.map((o) => (
                    <button
                      key={o.id}
                      onClick={() => { setOrgMenuOpen(false); if (o.id !== me?.activeOrgId) onSwitchOrg(o.id); }}
                      className="w-full text-left px-3 py-1.5 flex items-center justify-between hover:bg-zinc-900"
                    >
                      <span className="truncate">
                        <span className="text-zinc-200">{o.name}</span>
                        {o.personal && <span className="ml-2 text-[10px] text-zinc-600 uppercase">personal</span>}
                      </span>
                      {o.id === me?.activeOrgId
                        ? <span className="text-brand-500 ml-2">●</span>
                        : <span className="text-zinc-600 text-[10px] uppercase ml-2">{o.role}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[10px] uppercase tracking-wider text-zinc-600">your access</span>
            <Chip accent>{myRole}</Chip>
          </div>
        </div>

        {/* Quota — current usage vs this org's tier caps */}
        <div className="mt-4 pt-4 border-t border-zinc-900">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] uppercase tracking-wider text-zinc-500">Usage &amp; limits</span>
            {quota?.tier
              ? <Chip>{quota.tier} tier</Chip>
              : quotaErr
                ? <span className="text-[11px] text-red-400/80">couldn’t load usage</span>
                : !quota && <span className="text-[11px] text-zinc-600">loading…</span>}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <QuotaCell label="Compute units" field={quota?.sandboxes} />
            <QuotaCell label="Templates" field={quota?.templates} />
          </div>
        </div>
      </Card>
      )}

      {/* Members roster + role management */}
      {showMembers && (
      <Card
        label={`Members${members.length ? ` · ${members.length}` : ''}`}
        right={canInvite
          ? <button onClick={() => setInviteOpen(true)} className="btn-primary text-[12px]">+ Add member</button>
          : <span className="text-[11px] text-zinc-600">read-only</span>}
      >
        <div className="space-y-1">
          {members.length === 0
            ? <div className="text-[12px] text-zinc-600 italic">No members loaded yet.</div>
            : members.map((m) => {
                const self = m.userId === myUserId;
                const canManage = isOwnerOrAdmin || self;
                return (
                  <div key={m.userId} className="flex items-center justify-between text-[13px] py-1">
                    <div className="min-w-0 flex items-center gap-2">
                      <Avatar user={m.user} size={24} className="frame" />
                      <span className="text-zinc-100 truncate">{m.user?.name || m.user?.email || m.userId.slice(0, 12) + '…'}</span>
                      {m.user?.name && <span className="text-[11px] text-zinc-600 truncate">{m.user.email}</span>}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isOwner && !self
                        ? (
                          <select
                            value={m.role}
                            onChange={(e) => changeRole(m.userId, e.target.value)}
                            className="input !h-auto py-0 px-1 text-[11px]"
                          >
                            <option value="member">member</option>
                            <option value="admin">admin</option>
                            <option value="owner">owner</option>
                          </select>
                        )
                        : <Chip accent={self}>{m.role}</Chip>}
                      {/* Per-member monthly spend cap (owner/admin view). Owners
                          aren't capped (they manage billing) → show $—. */}
                      {isOwnerOrAdmin && (
                        m.role === 'owner'
                          ? <span className="text-[11px] text-zinc-600 tabular-nums" title="owners aren't capped">$—</span>
                          : (
                            <span className="flex items-stretch gap-1.5 h-[26px]">
                              {/* spent this period / cap */}
                              {userLimits[m.userId] && (
                                <span className="self-center whitespace-nowrap text-[10px] text-zinc-600 tabular-nums" title="spent this period">
                                  ${userLimits[m.userId].period_spend_usd.toFixed(2)}&nbsp;/
                                </span>
                              )}
                              {/* $ input + custom stepper, hairline-grouped as one control */}
                              <span className="flex items-stretch border border-zinc-800 bg-black focus-within:border-zinc-500 transition-colors">
                                <span className="relative flex items-center">
                                  <span className="absolute left-2 text-zinc-500 text-[11px] pointer-events-none">$</span>
                                  <input
                                    type="number" min="0" step="1"
                                    value={capInputs[m.userId] ?? ''}
                                    placeholder="no cap"
                                    onChange={(e) => setCapInputs((prev) => ({ ...prev, [m.userId]: e.target.value }))}
                                    onKeyDown={(e) => { if (e.key === 'Enter') saveCap(m.userId); }}
                                    className="no-spinner bg-transparent text-zinc-100 text-[11px] w-[58px] pl-4 pr-1 outline-none border-0"
                                  />
                                </span>
                                <span className="flex flex-col border-l border-zinc-800 divide-y divide-zinc-800">
                                  <button
                                    type="button" tabIndex={-1} aria-label="increase cap"
                                    onClick={() => stepCap(m.userId, 1)}
                                    className="flex-1 px-1 flex items-center justify-center text-[7px] leading-none text-zinc-500 hover:text-zinc-100 hover:bg-zinc-900 transition-colors"
                                  >▲</button>
                                  <button
                                    type="button" tabIndex={-1} aria-label="decrease cap"
                                    onClick={() => stepCap(m.userId, -1)}
                                    className="flex-1 px-1 flex items-center justify-center text-[7px] leading-none text-zinc-500 hover:text-zinc-100 hover:bg-zinc-900 transition-colors"
                                  >▼</button>
                                </span>
                              </span>
                              <button
                                onClick={() => saveCap(m.userId)}
                                disabled={capBusy === m.userId}
                                className="btn-ghost text-[11px] text-zinc-400 hover:text-zinc-200 self-center"
                              >
                                {capBusy === m.userId ? '…' : 'Set'}
                              </button>
                            </span>
                          )
                      )}
                      {canManage && (
                        <button
                          onClick={() => removeMember(m.userId, m.user?.email)}
                          className="btn-ghost text-[12px] text-red-400 hover:text-red-300"
                        >
                          {self ? 'leave' : 'remove'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
        </div>
        {isOwnerOrAdmin && (
          <div className="text-[11px] text-zinc-600 mt-2">
            Per-member monthly spend cap.{' '}
            {orgCapUsd != null
              ? <>${allocatedUsd.toFixed(2)} of the org's ${orgCapUsd.toFixed(2)} limit allocated across members.</>
              : <>Set an org usage limit under Billing to bound the total.</>}
          </div>
        )}
      </Card>
      )}

      {/* Pending / past invites (owner & admin only) */}
      {showMembers && isOwnerOrAdmin && invites.length > 0 && (
        <Card label="Invites">
          <div className="space-y-1">
            {invites.map((i) => (
              <div key={i.id} className="flex items-center justify-between text-[12px] py-0.5">
                <div className="min-w-0 flex items-center gap-2">
                  <span className="text-zinc-300 truncate">{i.email}</span>
                  <span className="text-zinc-600">{i.role ?? 'member'}</span>
                  <span className="text-[10px] text-zinc-500 uppercase tracking-wider">{i.status || 'pending'}</span>
                </div>
                {i.status === 'pending' && (
                  <button onClick={() => revokeInvite(i.id)} className="btn-ghost text-[12px] text-red-400 hover:text-red-300">revoke</button>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Create + join orgs. Switching between orgs is handled by the org menu
          in the sidebar, so the per-org switch list that used to live here is
          dropped — this card now just creates or joins. */}
      {showOrg && (
      <Card label="Your organizations">
        <div className="text-[12px] text-zinc-600 mb-3">
          You belong to {orgs.length} organization{orgs.length === 1 ? '' : 's'}. Switch between them from the org menu in the sidebar.
        </div>
        <div className="flex gap-2 mb-2">
          <input
            value={newOrgName}
            onChange={(e) => setNewOrgName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') createOrg(); }}
            placeholder="New organization name"
            className="flex-1 input"
          />
          <button onClick={createOrg} disabled={!newOrgName.trim()} className="btn-secondary">create</button>
        </div>
        <div className="flex gap-2 pt-2 border-t border-zinc-900 mt-2">
          <input
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') joinOrg(); }}
            placeholder="Paste an invite link or code to join an org"
            className="flex-1 input"
          />
          <button onClick={joinOrg} disabled={!joinCode.trim()} className="btn-secondary">join</button>
        </div>
        {joinMsg && (
          <div className={'text-[12px] mt-1 ' + (joinMsg.startsWith('Failed') ? 'text-red-400' : 'text-zinc-400')}>
            {joinMsg}
          </div>
        )}
      </Card>
      )}

      {inviteOpen && (
        <InviteModal
          orgName={activeOrg?.name ?? 'this organization'}
          emailEnabled={emailEnabled}
          onSubmit={submitInvite}
          onClose={() => setInviteOpen(false)}
          toast={toast}
        />
      )}
    </>
  );
}

export default OrganizationTab;
