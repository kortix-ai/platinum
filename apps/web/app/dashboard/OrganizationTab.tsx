'use client';

// The Organization page (/dashboard#organization): the active organization as grouped settings rows, the same
// layout as the Account page (AccountTab.tsx SettingsGroup / SettingsRow, styles in shell.css). Groups: General
// (name, ID, your role), Usage (the resource pool), Plan (PlanPanel.tsx), Members (people and pending invites in
// one list), Compliance (the DPA, owners and admins), Danger zone (leave, delete). Switching organizations lives in the sidebar switcher only.
// A strict-TS component: page.tsx is the @ts-nocheck createElement port, so api/me/toast/confirm come in as props.

import { AddIcon } from '@/components/add-icon';
import { Button } from '@/components/ui/button';
import { Alert as UiAlert, Badge } from '@/components/ui/feedback';
import { Dialog, DialogContent, Tooltip } from '@/components/ui/overlay';
import { Field, Input } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { GpuPips, NvidiaLogo, meterValue } from '@/components/gpu';
import React, { useCallback, useEffect, useState } from 'react';
import { ArrowSquareOut, Check, CopySimple as Copy, EnvelopeSimple, PencilSimple, Trash } from '@phosphor-icons/react';
import { DatePicker } from '@/components/date-picker';
import { DPA_SIGN_URL, LEGAL_EMAIL } from '@/lib/legal';
import { Avatar } from './Avatar';
import { SettingsGroup, SettingsRow } from './AccountTab';
import { NextLimitRow, PlanPanel, tierLabel, useTierStatus } from './PlanPanel';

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
  features?: { gpuEnabled?: boolean };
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
    // Absent from a server that has no GPU limit yet.
    gpus?: { used: number; cap: number | null };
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
const roleLabel = (r: string | null | undefined) => {
  const v = String(r ?? 'member');
  return v.charAt(0).toUpperCase() + v.slice(1);
};
const shortDate = (iso?: string) => iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';

// An icon-only action: the icon is the control, the tooltip and aria-label name it.
function IconAction({ label, onClick, danger = false, disabled = false, children }: {
  label: string; onClick: () => void; danger?: boolean; disabled?: boolean; children: React.ReactNode;
}) {
  return (
    <Tooltip content={label}>
      <Button variant={danger ? 'danger-ghost' : 'ghost'} size="sm" icon aria-label={label} onClick={onClick} disabled={disabled}>
        {children}
      </Button>
    </Tooltip>
  );
}

// A group whose label row also carries an action (Members + "Add member").
function GroupHead({ id, label, count, action }: { id: string; label: string; count?: number; action?: React.ReactNode }) {
  return (
    <div className="dx-sgroup-head">
      <h2 className="dx-sgroup-label" id={`sg-${id}`}>
        {label}{count ? <>{' '}<span className="dx-sgroup-count">{count}</span></> : null}
      </h2>
      {action}
    </div>
  );
}

function OrganizationIdRow({ id, toast }: { id: string; toast: OrgToast }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(id); setCopied(true); }
    catch { toast.error('Could not copy the organization ID. Select it and copy it by hand.'); }
  };
  return (
    <SettingsRow title="Organization ID" description="Used by the API and the CLI">
      <Input value={id} readOnly aria-label="Organization ID" className="dx-srow-input dx-org-id" onFocus={(e) => e.currentTarget.select()} />
      <IconAction label={copied ? 'Copied' : 'Copy organization ID'} onClick={() => void copy()}>
        {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </IconAction>
    </SettingsRow>
  );
}

// Name: owners edit it in place (saves on Enter or blur, Escape restores); everyone else reads it.
function OrganizationNameRow({ org, canEdit, api, toast, onRefreshMe }: {
  org: OrgSummary; canEdit: boolean; api: OrgApi; toast: OrgToast; onRefreshMe?: () => void;
}) {
  const [name, setName] = useState(org.name);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setName(org.name); }, [org.id, org.name]);
  const trimmed = name.trim();
  const submit = async () => {
    if (busy || !trimmed || trimmed === org.name) { if (!trimmed) setName(org.name); return; }
    setBusy(true);
    try {
      // The better-auth organization plugin: it carries the permission check and the reserved-metadata guard.
      await api.post('/api/auth/organization/update', { organizationId: org.id, data: { name: trimmed } });
      toast.success('Organization renamed');
      onRefreshMe?.();   // the sidebar reads the name from /me
    } catch (e: any) {
      toast.error(String(e?.message || e));
      setName(org.name);
    } finally { setBusy(false); }
  };
  return (
    <SettingsRow title="Name" description={org.personal ? 'Your personal organization' : undefined}>
      {canEdit
        ? <Input value={name} aria-label="Organization name" className="dx-srow-input" maxLength={80} disabled={busy}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void submit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') setName(org.name);
            }} />
        : <span className="dx-srow-value">{org.name}</span>}
    </SettingsRow>
  );
}

// One pool limit: a thin used/limit bar and the figure. Red only near the ceiling, as a warning.
// cap null or 0 = no limit (enterprise): no bar, just the figure.
function MeterRow({ label, used, cap, unit, has }: {
  label: string; used: number; cap: number | null; unit?: string; has: boolean;
}) {
  const capped = cap != null && cap > 0;
  const ratio = capped ? Math.min(1, used / cap!) : 0;
  const suffix = unit ? ` ${unit}` : '';
  return (
    <SettingsRow title={label}>
      {!has
        ? <span className="skeleton block" style={{ width: '200px', height: '0.875rem' }} />
        : (
          <span className="dx-meter" data-hot={ratio >= 0.9 ? '' : undefined}>
            {capped && (
              <span className="dx-meter-track" role="meter" aria-label={label} aria-valuenow={Math.min(used, cap!)} {...meterValue(used, cap!)}>
                <span className="dx-meter-fill" style={{ width: `${ratio * 100}%` }} />
              </span>
            )}
            <span className="dx-meter-value">{capped ? `${used} / ${cap}${suffix}` : `${used}${suffix}, no limit`}</span>
          </span>
        )}
    </SettingsRow>
  );
}

// The org's GPUs, one block each. Only for an org with GPU access or one still using GPUs, and only once the server
// says what is used. A limit too long to count at a glance, or none, reads as the other rows do.
const MAX_PIPS = 16;
export function GpuMeterRow({ access, gpus }: { access: boolean; gpus?: { used: number; cap: number | null } }) {
  if (!gpus || (!access && !(gpus.used > 0))) return null;
  const { used, cap } = gpus;
  if (!cap || cap > MAX_PIPS) return <MeterRow label="GPUs" has used={used} cap={cap} />;
  return (
    <SettingsRow title={<span className="inline-flex items-center gap-2"><NvidiaLogo />GPUs</span>}>
      <span className="dx-meter" data-hot={used >= cap ? '' : undefined}>
        <GpuPips used={used} cap={cap} />
        <span className="dx-meter-value">{used} / {cap}</span>
      </span>
    </SettingsRow>
  );
}

// Inline editor for a pending invite: role and expiry, saved with one PATCH.
// The picker is bounded to [today, today + 7d] because the server caps a new
// expiry at the same TTL a fresh invite gets.
//
// `iso()` is UTC-based (toISOString) ON PURPOSE: save() sends `${date}T23:59:59.000Z`,
// so the bound is measured on the same UTC axis as the payload. Formatting it
// locally would let a user west of UTC pick a date whose 23:59:59Z has already
// passed, which the server rejects as a non-future expiry.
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
    // End of day, so picking "today" doesn't resolve to a midnight already past.
    const picked = new Date(`${date}T23:59:59.000Z`);
    if (!invite.expiresAt || picked.getTime() !== new Date(invite.expiresAt).getTime()) {
      patch.expiresAt = picked.toISOString();
    }
    if (!patch.role && !patch.expiresAt) { onCancel(); return; }
    onSave(patch);
  };

  return (
    <>
      <Select value={role} onValueChange={setRole} aria-label="Invite role" className="dx-org-role"
        options={[{ value: 'member', label: 'Member' }, { value: 'admin', label: 'Admin' }]} />
      {/* clearable={false}: an expiry is required; save() cannot build a date from an empty value. */}
      <DatePicker compact clearable={false} value={date} min={iso(today)} max={iso(maxDate)} onChange={setDate} aria-label="Invite expiry" />
      <Button variant="accent" size="sm" onClick={save} loading={busy}>Save</Button>
      <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
    </>
  );
}

// ── invite dialog ───────────────────────────────────────────────────────────
// Email + role. On success: if the server emailed the invite we toast + close;
// otherwise we show the link to share (email infra is optional, see
// apps/api/src/email/client.ts).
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

  // For the copy link, prefer the current origin so a teammate gets a link to
  // the host the admin is on (the server's acceptUrl is built from
  // PT_PUBLIC_APP_ORIGIN, which may be unset in dev). The email uses the server value.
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
      setResult(r);
    } catch (ex: any) {
      setErr(String(ex?.message || ex));
    } finally { setBusy(false); }
  };

  const copyLink = () => { navigator.clipboard?.writeText(acceptUrl); toast.success('Invite link copied'); };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {result ? (
        <DialogContent title="Share the invite link" className="max-w-[460px]"
          description={<>Send it to {result.email}. They sign in with that address to join {orgName} as {result.role}.</>}
          actions={<>
            <Button variant="secondary" onClick={onClose}>Done</Button>
            <Button variant="accent" onClick={copyLink}>Copy link</Button>
          </>}>
          <Input value={acceptUrl} readOnly aria-label="Invite link" className="dx-org-id" onFocus={(e) => e.currentTarget.select()} />
        </DialogContent>
      ) : (
        <DialogContent title="Invite a member" description={`To ${orgName}`} className="max-w-[460px]"
          actions={<>
            <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button variant="accent" onClick={submit} disabled={!email.trim()} loading={busy}>Send invite</Button>
          </>}>
          <form className="dx-card-fields" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <Field label="Email" error={err || undefined}
              help={emailEnabled ? 'We email them a link to join.' : 'You get a link to share with them.'}>
              <Input autoFocus type="email" value={email} placeholder="name@company.com" autoComplete="off"
                onChange={(e) => { setEmail(e.target.value); setErr(''); }} />
            </Field>
            <Field label="Role" help={ROLE_OPTIONS.find((o) => o.value === role)?.blurb}>
              <Select value={role} onValueChange={(v) => setRole(v as 'member' | 'admin')}
                options={ROLE_OPTIONS.map((o) => ({ value: o.value, label: o.title }))} />
            </Field>
            <button type="submit" hidden aria-hidden tabIndex={-1} />
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}

// ── received-invites dialog ─────────────────────────────────────────────────
// Lists every organization that invited the current user, with Join / Decline per row.
function ReceivedInvitesModal({ invites, busyId, onJoin, onDecline, onClose }: {
  invites: ReceivedInvite[];
  busyId: string;
  onJoin: (inv: ReceivedInvite) => void;
  onDecline: (inv: ReceivedInvite) => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent title="Your invitations" className="max-w-[460px]">
        {invites.length === 0 ? (
          <p className="dx-srow-desc">No pending invitations.</p>
        ) : (
          <div className="dx-org-invites">
            {invites.map((inv) => {
              const busy = busyId === inv.id;
              const inviter = inv.inviterName || inv.inviterEmail || 'a teammate';
              return (
                <div key={inv.id} className="dx-srow">
                  <div className="dx-srow-text">
                    <div className="dx-srow-title">{inv.orgName}</div>
                    <p className="dx-srow-desc">Invited by {inviter} as {(inv.role ?? 'member')}</p>
                  </div>
                  <div className="dx-srow-control">
                    <Button variant="ghost" size="sm" onClick={() => onDecline(inv)} disabled={busy}>Decline</Button>
                    <Button variant="accent" size="sm" onClick={() => onJoin(inv)} loading={busy}>Join</Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function OrganizationTab({ api, me, toast, confirm, authedAt, onAuthedAtBump, onRefreshMe, platformAdmin, view = 'organization' }: OrganizationTabProps) {
  // One page: General, Usage, Plan, Members, Compliance, Danger zone. The `view` prop is vestigial (Members lost its own
  // nav item); deep-links to #members render the same page.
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
  // The plan (GET /v1/billing/tier), loaded once for the Usage group's next-limit row and the Plan panel.
  // Members never fire it: the server 403s them.
  const tier = useTierStatus(api, canViewPlan, authedAt);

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
    catch (e: any) {
      toast.error(String(e?.message || e));
      // It was accepted or declined since the list was read, so the row is out of date.
      if (e?.body?.code === 'invite_not_pending') refreshInvites();
    }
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

  // ── delete (owner only) ───────────────────────────────────────────────────
  // Rename and delete go through the better-auth organization plugin rather than a /v1 route: it carries the
  // permission check, the reserved-metadata assertion, and the soft-delete hook that writes a tombstone.
  const [deleteBusy, setDeleteBusy] = useState(false);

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

  const gb = (mb: number) => Math.round(mb / 1024);
  const perSandboxLine = quota?.perSandbox
    ? `${quota.perSandbox.maxCpu} vCPU, ${gb(quota.perSandbox.maxRamMb)} GB RAM, ${quota.perSandbox.maxDiskGb} GB disk`
    : null;

  return (
    <div className="dx-settings dx-org">
      {/* Invitations addressed to you, from other organizations. "New" marks ones not opened yet. */}
      {pendingInviteCount > 0 && (
        <div className="dx-sgroup-card">
          <SettingsRow
            title={<span className="dx-org-title">
              {pendingInviteCount === 1 && received[0]
                ? `${received[0].orgName} invited you to join`
                : `${pendingInviteCount} organizations invited you to join`}
              {hasNewInvites && <Badge tone="info" variant="outline">New</Badge>}
            </span>}>
            <Button variant="secondary" size="sm" onClick={openInvitesPanel}
              aria-label={`Review ${pendingInviteCount} organization invitation${pendingInviteCount === 1 ? '' : 's'}`}>
              Review
            </Button>
          </SettingsRow>
        </div>
      )}

      {/* A suspended org 403s every write, so say why and until when. */}
      {quota?.suspended && (
        <UiAlert variant="destructive" title="Organization suspended">
          {quota.suspended.reason}{' '}
          No new sandboxes or changes until {new Date(quota.suspended.expiresAt).toLocaleString()}.
          Anything already running keeps running. Contact support if this looks wrong.
        </UiAlert>
      )}

      {/* Switching organizations lives in the sidebar switcher; this page is the active one. */}
      {activeOrg && (
        <SettingsGroup id="general" label="General">
          <OrganizationNameRow org={activeOrg} canEdit={isOwner} api={api} toast={toast} onRefreshMe={onRefreshMe} />
          <OrganizationIdRow key={activeOrg.id} id={activeOrg.id} toast={toast} />
          <SettingsRow title="Your role">
            <span className="dx-srow-value">{roleLabel(myRole)}</span>
          </SettingsRow>
        </SettingsGroup>
      )}

      {/* Usage against the org's resource pool. The pool is the only limit, so only it gets a bar;
          the sandbox count is bounded by pool ÷ per-sandbox size, not a cap of its own. */}
      <SettingsGroup id="usage" label="Usage">
        {quotaErr ? (
          <SettingsRow title="Usage" error="Couldn’t load usage. Reload the page to try again." />
        ) : (
          <>
            <MeterRow label="vCPU" has={!!quota?.pool} used={quota?.pool?.cpu.used ?? 0} cap={quota?.pool?.cpu.cap ?? null} />
            <MeterRow label="Memory" has={!!quota?.pool} unit="GB"
              used={gb(quota?.pool?.ramMb.used ?? 0)}
              cap={quota?.pool?.ramMb.cap != null ? gb(quota.pool.ramMb.cap) : null} />
            <MeterRow label="Storage" has={!!quota?.pool} unit="GB" used={quota?.pool?.diskGb.used ?? 0} cap={quota?.pool?.diskGb.cap ?? null} />
            <GpuMeterRow access={!!me?.features?.gpuEnabled} gpus={quota?.pool?.gpus} />
            {/* Owners and admins: the next pool and what is still missing for it. Nothing for members.
                The email requirement is the owner's own, so only an owner gets the Verify email action. */}
            {canViewPlan && <NextLimitRow status={tier.status} viewerIsOwner={isOwner} />}
            {quota && (
              <>
                <SettingsRow title="Sandboxes">
                  <span className="dx-srow-value dx-num">{quota.sandboxes.used}</span>
                </SettingsRow>
                <MeterRow label="Templates" has used={quota.templates.used} cap={quota.templates.cap} />
              </>
            )}
          </>
        )}
      </SettingsGroup>

      {/* Plan: owners and admins get the full panel (tier, ceilings, ladder). Members can't read
          /v1/billing/tier, so they get the tier and the per-sandbox size from the quota payload. */}
      {canViewPlan
        ? <PlanPanel api={api} canManage={canViewPlan} authedAt={authedAt} tier={tier} />
        : quota && (quota.tier || perSandboxLine) && (
          <SettingsGroup id="plan" label="Plan">
            {quota.tier && <SettingsRow title="Tier"><span className="dx-srow-value">{tierLabel(quota.tier)}</span></SettingsRow>}
            {perSandboxLine && <SettingsRow title="Largest sandbox"><span className="dx-srow-value">{perSandboxLine}</span></SettingsRow>}
          </SettingsGroup>
        )}

      {/* Members and pending invites in one list. */}
      <section className="dx-sgroup" aria-labelledby="sg-members">
        <GroupHead id="members" label="Members" count={members.length}
          action={canInvite && <Button variant="accent" size="sm" onClick={() => setInviteOpen(true)}><AddIcon />Invite</Button>} />
        <div className="dx-sgroup-card">
          {members.length === 0 && <div className="dx-srow"><p className="dx-srow-desc">No members yet.</p></div>}
          {members.map((m) => {
            const self = m.userId === myUserId;
            const display = m.user?.name || m.user?.email || m.userId.slice(0, 12) + '…';
            return (
              <div key={m.userId} className="dx-srow">
                <div className="dx-person">
                  <Avatar user={m.user} size={32} className="frame" />
                  <div className="dx-person-text">
                    <div className="dx-srow-title dx-org-title">
                      <span className="dx-truncate">{display}</span>
                      {self && <Badge variant="outline">You</Badge>}
                    </div>
                    {m.user?.name && <p className="dx-srow-desc dx-truncate">{m.user.email}</p>}
                  </div>
                </div>
                <div className="dx-srow-control">
                  {isOwner && !self
                    ? <Select value={m.role} onValueChange={(v) => changeRole(m.userId, v)} className="dx-org-role"
                        aria-label={`Role of ${m.user?.name || m.user?.email || 'member'}`}
                        options={[{ value: 'member', label: 'Member' }, { value: 'admin', label: 'Admin' }, { value: 'owner', label: 'Owner' }]} />
                    : <span className="dx-srow-value">{roleLabel(m.role)}</span>}
                  {isOwnerOrAdmin && !self && (
                    <IconAction label={`Remove ${display}`} danger onClick={() => removeMember(m.userId, m.user?.email)}>
                      <Trash size={16} aria-hidden />
                    </IconAction>
                  )}
                </div>
              </div>
            );
          })}
          {isOwnerOrAdmin && invites.map((i) => {
            const pending = (i.status || 'pending') === 'pending';
            const editing = editingInvite === i.id;
            return (
              <div key={i.id} className="dx-srow">
                <div className="dx-person">
                  <span className="dx-person-ghost" aria-hidden>{i.email.charAt(0).toUpperCase()}</span>
                  <div className="dx-person-text">
                    <div className="dx-srow-title dx-org-title">
                      <span className="dx-truncate">{i.email}</span>
                      <Badge variant="outline">{pending ? 'Invited' : roleLabel(i.status)}</Badge>
                    </div>
                    {!editing && (
                      <p className="dx-srow-desc">
                        {roleLabel(i.role)}{pending && i.expiresAt ? `, expires ${shortDate(i.expiresAt)}` : ''}
                      </p>
                    )}
                  </div>
                </div>
                {pending && (
                  <div className="dx-srow-control">
                    {editing
                      ? <InviteEditor invite={i} busy={editBusy} onSave={(p) => updateInvite(i.id, p)} onCancel={() => setEditingInvite('')} />
                      : <>
                          <IconAction label="Edit invite" onClick={() => setEditingInvite(i.id)}><PencilSimple size={16} aria-hidden /></IconAction>
                          <IconAction label="Revoke invite" danger onClick={() => revokeInvite(i.id)}><Trash size={16} aria-hidden /></IconAction>
                        </>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* The DPA is signed for the organization, so owners and admins see it. Signing is optional and happens on
          Kortix's own Documenso through the template's public direct link (lib/legal.ts); the signer downloads the
          signed copy there. Until the link exists, the row offers an email to legal instead. */}
      {activeOrg && isOwnerOrAdmin && (
        <SettingsGroup id="compliance" label="Compliance">
          <SettingsRow title="Data processing addendum (DPA)"
            description={DPA_SIGN_URL ? 'Optional. Sign it online, then download your signed copy.' : `Optional. Email ${LEGAL_EMAIL} to request the DPA.`}>
            {DPA_SIGN_URL
              ? <Button variant="secondary" size="sm" {...({ render: <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer" /> } as object)}
                  aria-label="Sign the DPA (opens in a new tab)">
                  <ArrowSquareOut size={14} aria-hidden /> Sign the DPA
                </Button>
              : <Button variant="secondary" size="sm" {...({ render: <a href={`mailto:${LEGAL_EMAIL}?subject=${encodeURIComponent('Platinum DPA')}`} /> } as object)}>
                  <EnvelopeSimple size={14} aria-hidden /> Email legal
                </Button>}
          </SettingsRow>
        </SettingsGroup>
      )}

      {/* Leave is for everyone: nobody should need the owner's say-so to walk out. The last owner
          is blocked (it would orphan the org), which also keeps you in your personal org.
          Delete is owner-only and never the last org, or the session lands where every write 410s. */}
      {activeOrg && (
        <SettingsGroup id="danger" label="Danger zone">
          <SettingsRow title="Leave organization"
            description={isLastOwner
              ? 'You are the last owner. Make someone else an owner first.'
              : 'You lose access to its sandboxes, and your API keys for it are revoked.'}>
            <Button variant="danger" size="sm" onClick={leaveOrg} disabled={isLastOwner} loading={leaveBusy}>Leave</Button>
          </SettingsRow>
          {isOwner && (
            <SettingsRow title="Delete organization"
              description={orgs.length <= 1
                ? 'You need at least one other organization before deleting this one.'
                : 'Deactivates it for everyone. Billing and audit records are kept.'}>
              <Button variant="danger" size="sm" onClick={deleteOrg} disabled={orgs.length <= 1} loading={deleteBusy}>Delete</Button>
            </SettingsRow>
          )}
        </SettingsGroup>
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

      {invitesPanelOpen && (
        <ReceivedInvitesModal
          invites={received}
          busyId={joinBusyId}
          onJoin={acceptReceived}
          onDecline={declineReceived}
          onClose={() => setInvitesPanelOpen(false)}
        />
      )}
    </div>
  );
}

export default OrganizationTab;
