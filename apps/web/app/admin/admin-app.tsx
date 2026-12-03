// @ts-nocheck — verbatim port of apps/web/admin.html (~2000 LOC of htm
// templates + untyped React). Strict types come in the redesign pass.
'use client';

// Admin panel — 1:1 port of apps/web/admin.html. Same lift-and-rewrite as
// dashboard: CDN ESM imports → npm; tagged-template htm preserved; createRoot
// boot dropped because Next.js mounts the default-exported component.
//
// Terminal and chart dependencies load only when their views open.

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/exhaustive-deps, react/no-unescaped-entities, @next/next/no-html-link-for-pages */

import { PlatinumSelect } from '@/components/platinum-select';
import { Button as UiButton } from '@/components/ui/button';
import { Dialog as UiDialog, DialogContent as UiDialogContent } from '@/components/ui/overlay';
import { Input as UiInput, Textarea as UiTextarea } from '@/components/ui/field';
import { Frame } from '@/components/ui/data';
import { Alert as UiAlert } from '@/components/ui/feedback';
import { adminHostPath, regionGrantPatch } from './region-access-client';
import { groupHostsByDatacenter } from './datacenter-groups';
import React, { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo } from 'react';
import htm from 'htm';
import PtLogo from '@/components/pt-logo';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { useAnchoredDialog } from '@/components/use-anchored-dialog';
import dynamic from 'next/dynamic';
import {
  Play,
  Pause,
  Camera,
  GitFork,
  Archive,
  Trash as Trash2,
  Terminal as TerminalIcon,
  X,
  HardDrives as Server,
  Cube as Box,
  Package as FileBox,
  Pulse as Activity,
  ClipboardText as ClipboardList,
  SignOut as LogOut,
  ArrowClockwise as RefreshCw,
  TrendUp as TrendingUp,
  CaretRight as ChevronRight,
  Cpu,
  Memory as MemoryStick,
  HardDrive,
  Gauge,
  Warning as AlertTriangle,
  WarningCircle as AlertCircle,
  CheckCircle as CheckCircle2,
  Users,
  ShieldSlash as ShieldOff,
  SlidersHorizontal,
  Truck,
  MagnifyingGlass as Search,
  Sun,
  Moon,
  Monitor,
  Envelope as Mail,
  PaperPlaneTilt as Send,
  CopySimple as Copy,
  Plus,
  ArrowCounterClockwise as RotateCcw,
  CreditCard,
  Square,
  Scroll as ScrollText,
  UserPlus,
  FlowArrow as Workflow,
} from '@phosphor-icons/react';
import './cache-statistics.css';
import { DateTimePicker } from '@/components/date-picker';
import { NumberField, reportInvalidFields } from '@/components/ui/number-input';
import {
  cacheDeviceBlocked,
  cacheDeviceCeilingGiB,
  cacheDeviceConfirmPhrase,
  cacheDeviceIsBlank,
  cacheDeviceIsMd,
  cacheDeviceMemberIds,
  cacheDeviceMemberLines as cacheDeviceMemberLinesWith,
  cacheDeviceMembers,
  cacheDeviceSignatureLabel,
} from '@/lib/cache-device';
import { casTierShares, formatCasTierPct } from '@/lib/cas-tier-stats';
import { bucketLabels, classRows, fmtDuration, fmtPct, histogram, HIT_LABELS, nodeHeadline } from '@/lib/l2-insight';
import { patchOrgOverride } from './org-override-client';
import { PANEL_BACKOFF_MS, tripsPanelBackoff } from './admin-backoff';
import { ptxpStartInstructions, searchPtxpOrgs, setPtxpOrg } from './ptxp-beta-client';
import UserAgentsView from './admin-user-agents';
import CardLinksView from './admin-card-links';
import ReferralPayoutsView from './admin-referral-payouts';
import GrowthView from './admin-growth';
import RunnersAdminView from './admin-runners';

// Heavy tools are fetched only when their view or dialog is opened.
const LazyTerminalModal = React.lazy(() => import('./admin-terminal'));
const LazySpawnSandboxModal = React.lazy(() => import('@/components/spawn-sandbox-modal').then(m => ({ default: m.SpawnSandboxModal })));
const RevenueChart = dynamic(() => import('./admin-charts').then(m => m.RevenueChart), { ssr: false });
const InferenceChart = dynamic(() => import('./admin-charts').then(m => m.InferenceChart), { ssr: false });
const LatencyChart = dynamic(() => import('./admin-charts').then(m => m.LatencyChart), { ssr: false });
const UsageChart = dynamic(() => import('./admin-charts').then(m => m.UsageChart), { ssr: false });

const html = htm.bind(React.createElement as any) as any;

// Chart palette flips with the resolved theme. recharts takes color *props*,
// not utility classes, so the .pt-light CSS ramp can't reach it — App provides
// the resolved theme via context and each chart reads it, so a theme toggle
// recolors the charts reactively.
const ChartThemeCtx = React.createContext('dark');
const chartTheme = (t) => t === 'light'
  ? { grid: '#e4e4e7', axis: '#52525b', ttBg: '#ffffff', ttBorder: '#e4e4e7', ttLabel: '#52525b', cursor: 'rgba(0,0,0,0.04)', spark: '#52525b' }
  : { grid: '#27272a', axis: '#a1a1aa', ttBg: '#18181b', ttBorder: '#27272a', ttLabel: '#a1a1aa', cursor: 'rgba(255,255,255,0.05)', spark: 'rgba(232,232,236,0.65)' };


const BUILD = 'v8 · 2026-06-19 · org tiers + per-org limits editor';

// ── auth ─────────────────────────────────────────────────────────────────
// Admin panel auth is Google OAuth only — Better Auth `pt.session_token`
// cookie (domain=.platinum.dev) issued by /api/auth/sign-in/social. The
// backend then enforces bauth_user.role='admin' on /internal/admin/*.
// The `token` prop threaded through components is a vestigial placeholder
// (COOKIE_SENTINEL) — apiFetch always uses credentials:'include', no Bearer.
// Note: the host-agent still uses ADMIN_TOKEN bearer auth on the wire — that
// path lives in the backend, not in this UI.
const COOKIE_SENTINEL = '__cookie__';

// Single fetch chokepoint for the whole admin panel. Two flood/abuse defenses
// live here so NO component bug can hammer the backend or get the user's IP
// rate-limited (and, if rate-limited anyway, the panel backs off + self-heals
// instead of sustaining the block — the 2026-06-02 stale-tab-flood incident):
//   1. In-flight dedup of identical GETs — a render/interval loop firing the
//      same GET collapses to ONE request instead of thousands.
//   2. Circuit breaker — if the server/edge tells us to back off (429/403/503,
//      e.g. a Vercel firewall block), stop sending for a cooldown rather than
//      hammering; the open circuit lets the block expire, then auto-resumes.
const _apiInflight = new Map<string, Promise<Response>>();
let _apiBackoffUntil = 0;
async function apiFetch(path, _token, opts = {}) {
  if (Date.now() < _apiBackoffUntil) {
    return new Response(JSON.stringify({ error: 'panel backing off — server rate-limited; retrying shortly' }),
      { status: 503, headers: { 'content-type': 'application/json' } });
  }
  const method = (opts.method || 'GET').toUpperCase();
  const run = () => fetch(path, {
    ...opts,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  }).then((r) => {
    if (tripsPanelBackoff(r.status, r.headers.get('content-type'))) _apiBackoffUntil = Date.now() + PANEL_BACKOFF_MS;
    return r;
  });
  // Only dedup idempotent GETs (mutations must always run).
  if (method !== 'GET') return run();
  const key = 'GET ' + path;
  const inflight = _apiInflight.get(key);
  if (inflight) return inflight.then((r) => r.clone());
  const p = run().finally(() => _apiInflight.delete(key));
  _apiInflight.set(key, p);
  return p.then((r) => r.clone());
}
async function apiJSON(path, token, opts = {}) {
  const r = await apiFetch(path, token, opts);
  // 401 → surface to the caller (the auth probe shows the sign-in screen).
  // Admin auth is cookie-based (COOKIE_SENTINEL); there is no client-side
  // token store to clear here.
  if (r.status === 401) { window.dispatchEvent(new Event('pt:admin-unauthorized')); throw new Error('401'); }
  if (!r.ok) throw new Error(`${r.status} ${await r.text().catch(() => '')}`);
  return r.json();
}

// ── primitives ───────────────────────────────────────────────────────────
// Delegates to the shared components/ui Button so admin buttons match the
// dashboard exactly. Admin's variant names map onto the Button's; ghost and
// size="sm" are the 32px Button, everything else the 36px default.
const Btn = ({ variant = 'subtle', size = 'md', className = '', ...p }) => {
  const v = { primary: 'primary', subtle: 'secondary', ghost: 'ghost', danger: 'danger', accent: 'secondary' }[variant] || 'secondary';
  const s = size === 'sm' || v === 'ghost' ? 'sm' : 'md';
  return html`<${UiButton} variant=${v} size=${s} className=${className} ...${p} />`;
};

// Delegates to the shared icon Button (ghost, or danger-ghost for tone="danger");
// success/primary add a tailwind text-colour on top for the host enable/promote rows.
const IconBtn = ({ icon: Icon, label, onClick, tone = 'default', disabled, loading }) => {
  const toneCls = { default: '', primary: '!text-zinc-200', danger: '', success: '!text-emerald-400 hover:!text-emerald-200' }[tone] || '';
  return html`
    <${UiButton} variant=${tone === 'danger' ? 'danger-ghost' : 'ghost'} size="sm" icon
      title=${label} aria-label=${label} disabled=${disabled || loading} onClick=${onClick}
      className=${toneCls}>
      ${loading ? html`<${Spinner} />` : html`<${Icon} className="w-3.5 h-3.5" strokeWidth=${1.5} />`}
    <//>`;
};

const Spinner = () => html`<svg className="animate-spin h-3.5 w-3.5 text-zinc-400 inline-block" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-25"/>
  <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="3" className="opacity-75"/></svg>`;

// ── skeleton loading blocks — dimension-matched placeholders so admin screens
// SETTLE instead of "load and jump". CSS primitives live in globals.css
// (.skeleton / .skel-line / .skel-badge / .skel-btn / .skel-value / .skel-chart
// / .fade-in). Golden rule: keep the real <thead>/search/pager rendered; only
// the <tbody> swaps loading→skeleton→data so the header never shifts. For full
// -page spinner views use SkelTable/SkelStatRow so the shell renders unconditionally.
const SkelLine = ({ w = 100, cls = '' }) =>
  html`<span class=${`skeleton skel-line ${cls}`} style=${{ width: typeof w === 'number' ? w + 'px' : w }}></span>`;
const SkelBadge = ({ w = 34 }) => html`<span class="skeleton skel-badge" style=${{ width: w + 'px' }}></span>`;
const SkelBtns = ({ n = 3 }) => html`<span class="inline-flex">
  ${Array.from({ length: n }, (_, i) => html`<span key=${i} class="skeleton skel-btn"></span>`)}
</span>`;
// SkelRows: n skeleton <tr> mirroring a .data-table row. cols = array of
// { w?, type?: 'line'|'badge'|'btns', n?, num?, cls? }. Goes INSIDE a real <tbody>.
const SkelRows = ({ cols, n = 12 }) => html`${Array.from({ length: n }, (_, r) => html`
  <tr key=${'sk' + r} class="fade-in">
    ${cols.map((c, i) => html`<td key=${i} class=${(c.cls || '') + (c.num ? ' text-right' : '')}>
      ${c.type === 'badge' ? html`<${SkelBadge} w=${c.w || 34} />`
        : c.type === 'btns' ? html`<${SkelBtns} n=${c.n || 3} />`
        : html`<span class="inline-flex" style=${c.num ? { width: '100%', justifyContent: 'flex-end' } : null}>
            <${SkelLine} w=${c.w || 100} /></span>`}
    </td>`)}
  </tr>`)}`;
// SkelTable: full shell incl. its own <thead> from a labels array — for full-page
// spinner sites so the whole `<Spinner/> loading…` div becomes a non-jumping table.
const SkelTable = ({ heads, cols, n = 10 }) => html`
  <div class="table-scroll"><table class="w-full text-xs data-table">
    <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
      ${heads.map((hd, i) => html`<th key=${i}>${hd}</th>`)}
    </tr></thead>
    <tbody class="divide-y divide-zinc-900"><${SkelRows} cols=${cols} n=${n} /></tbody>
  </table></div>`;
const SkelStat = () => html`<${Frame} className="p-3 fade-in">
  <${SkelLine} w=${80} cls="!h-2 mb-2 opacity-70" />
  <span class="skeleton skel-value block" style=${{ width: '90px' }}></span>
  <div class="mt-2"><${SkelLine} w=${60} cls="opacity-60" /></div>
<//>`;
// Column counts are looked up from a literal map rather than interpolated into
// the class string: Tailwind's JIT can't see a runtime `grid-cols-${n}`, and an
// inline gridTemplateColumns can't carry breakpoints — which is what a skeleton
// needs, since the row it stands in for (CapacityView's stat row) is itself
// 2-up on a phone and 6-up on a desktop. A skeleton that doesn't match its real
// layout re-introduces exactly the load-and-jump it exists to prevent.
const SKEL_ROW_COLS = {
  6: 'grid-cols-2 md:grid-cols-3 lg:grid-cols-6',
  4: 'grid-cols-2 md:grid-cols-4',
  3: 'grid-cols-1 sm:grid-cols-3',
  2: 'grid-cols-2',
  1: 'grid-cols-1',
};
const SkelStatRow = ({ n = 6, cols = 6 }) => html`
  <div class=${'grid gap-2 ' + (SKEL_ROW_COLS[cols] || 'grid-cols-2 md:grid-cols-4')}>
    ${Array.from({ length: n }, (_, i) => html`<${SkelStat} key=${i} />`)}
  </div>`;
const SkelChart = ({ height = 240 }) =>
  html`<div class="skeleton skel-chart fade-in" style=${{ height: height + 'px', width: '100%' }}></div>`;

// ── design-system dialogs ──────────────────────────────────────────────────
// On-brand replacements for native window.confirm / prompt / alert — the bare
// browser popups looked off-brand and couldn't carry the design system. A
// single <DialogHost/> (mounted at the App root) renders the active dialog;
// call sites use these promise-based helpers so they read almost 1:1 with the
// natives they replace:
//   if (!(await uiConfirm({ title, body }))) return;   // was: confirm(...)
//   await uiAlert({ title, body, tone: 'danger' });    // was: alert(...)
//   const v = await uiPrompt({ title, label });        // was: prompt(...)
//   const body = await uiDrain({ label });             // the rich drain flow
// Only one dialog is shown at a time (last open wins) — admin flows are strictly
// sequential (click → confirm → fire), so a queue would be over-engineering.
let _dlgSeq = 0;
const _dlgListeners = new Set();
let _dlgCurrent = null;
function _dlgSet(s) { _dlgCurrent = s; _dlgListeners.forEach((l) => l(s)); }
function _dlgOpen(kind, props) {
  return new Promise((resolve) => _dlgSet({ id: ++_dlgSeq, kind, props: props || {}, resolve }));
}
function _dlgResolve(id, value) {
  if (_dlgCurrent && _dlgCurrent.id === id) { const r = _dlgCurrent.resolve; _dlgSet(null); r(value); }
}
const uiConfirm = (props) => _dlgOpen('confirm', props); // → Promise<boolean>
const uiAlert   = (props) => _dlgOpen('alert', props);   // → Promise<void>
const uiPrompt  = (props) => _dlgOpen('prompt', props);  // → Promise<string|null>
const uiDrain   = (props) => _dlgOpen('drain', props);   // → Promise<object|null>
const uiSuspend = (props) => _dlgOpen('suspend', props); // → Promise<object|null>

// "1440" → "1d", "90" → "1h 30m" — humanises the drain restart deadline.
const fmtMins = (m) => {
  const n = parseInt(m, 10) || 0;
  if (n < 60) return `${n}m`;
  const h = Math.floor(n / 60), mm = n % 60;
  if (h < 24) return mm ? `${h}h ${mm}m` : `${h}h`;
  const d = Math.floor(h / 24), hh = h % 24;
  return hh ? `${d}d ${hh}h` : `${d}d`;
};

// Tone → icon-chip + accent classes, shared across every dialog kind.
const DLG_TONE = {
  neutral: 'text-zinc-300 border-zinc-700 bg-zinc-800/40',
  success: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
  danger:  'text-red-400 border-red-500/30 bg-red-500/10',
  warn:    'text-amber-400 border-amber-500/30 bg-amber-500/10',
};

// Dialog shell — dimmed/blurred backdrop + centered panel with a tone-coloured
// icon chip, title/subtitle, scrollable body and pinned footer. (Distinct from
// the older `Modal` chrome above, which the terminal/spawn flows use.) Esc or
// click-outside dismisses.
// Every admin dialog: the shared Dialog (components/ui/overlay) with its header, scrolling body panel and footer bar.
// Escape and a click outside close it; it traps focus and hands it back. `icon` and `tone` are kept for callers;
// the tone shows in the footer's buttons (a destructive confirm is the danger button).
const DialogShell = ({ onClose, title, subtitle, children, footer, wide }) => html`
  <${UiDialog} open=${true} onOpenChange=${(open) => { if (!open) onClose?.(); }}>
    <${UiDialogContent} title=${title} description=${subtitle || undefined} actions=${footer || undefined}
      className=${wide ? 'max-w-[560px]' : 'max-w-[440px]'}>
      <div class="text-[13px] text-zinc-400 leading-relaxed">${children}</div>
    <//>
  <//>`;

// Free-text prompt replacement (Promise<string|null>).
const PromptDialog = ({ title, subtitle, label, body, defaultValue, placeholder, confirmLabel, onClose }) => {
  const [v, setV] = useState(defaultValue ?? '');
  const submit = () => onClose(v);
  const footer = html`<${React.Fragment}>
    <${UiButton} variant="ghost" onClick=${() => onClose(null)}>Cancel<//>
    <${UiButton} variant="primary" onClick=${submit}>${confirmLabel || 'OK'}<//>
  <//>`;
  return html`
    <${DialogShell} onClose=${() => onClose(null)} icon=${SlidersHorizontal} tone="neutral"
      title=${title} subtitle=${subtitle} footer=${footer}>
      ${body && html`<div class="whitespace-pre-line mb-3">${body}</div>`}
      ${label && html`<div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">${label}</div>`}
      <input autoFocus value=${v} placeholder=${placeholder || ''}
        onInput=${(e) => setV(e.target.value)}
        onKeyDown=${(e) => { if (e.key === 'Enter') submit(); }}
        class="w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-zinc-200/30" />
    <//>`;
};

// The host-drain flow — was a stacked native prompt() chain ("type lazy/now/
// sched"). Now selectable mode cards + inline deadline/reason inputs for the
// scheduled case. Returns the /drain request body, or null on cancel.
const DRAIN_MODES = [
  { id: 'lazy',      title: 'Lazy drain',           blurb: 'Stopped units evacuate; running units drain as they idle. Seamless, slow.',                          icon: Pause },
  { id: 'now',       title: 'Drain now',            blurb: 'Also stop running units now so they evacuate immediately (brief cold-cycle each).',                   icon: Truck },
  { id: 'scheduled', title: 'Postpone with notice', blurb: 'Users see a restart notice; running units auto-restart (and resume elsewhere) at a deadline you set.', icon: AlertTriangle },
];
const DrainDialog = ({ label, onClose }) => {
  const [mode, setMode] = useState('lazy');
  const [mins, setMins] = useState('1440');
  const [reason, setReason] = useState('scheduled host maintenance');
  const submit = () => {
    if (mode === 'scheduled') onClose({ mode: 'scheduled', deadline_minutes: parseInt(mins, 10) || 1440, reason: reason.trim() || 'scheduled host maintenance' });
    else onClose({ mode });
  };
  const footer = html`<${React.Fragment}>
    <${UiButton} variant="ghost" onClick=${() => onClose(null)}>Cancel<//>
    <${UiButton} variant="primary" onClick=${submit}>Drain host<//>
  <//>`;
  return html`
    <${DialogShell} onClose=${() => onClose(null)} icon=${Truck} tone="success" wide=${true}
      title="Drain host for maintenance" subtitle=${label} footer=${footer}>
      <${React.Fragment}>
      <div class="text-[12px] text-zinc-400 mb-3">Choose how compute units evacuate this host:</div>
      <div class="space-y-2">
        ${DRAIN_MODES.map((m) => {
          const active = mode === m.id;
          return html`
            <button key=${m.id} type="button" onClick=${() => setMode(m.id)}
              class=${`w-full text-left flex items-start gap-3 px-3 py-2.5 border transition-colors ${active ? 'border-emerald-500/50 bg-emerald-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700 bg-black/[0.02]'}`}>
              <div class=${`shrink-0 mt-0.5 w-5 h-5 inline-flex items-center justify-center border ${active ? 'border-emerald-400 text-emerald-400' : 'border-zinc-700 text-zinc-600'}`}>
                <${m.icon} className="w-3 h-3" strokeWidth=${1.5} />
              </div>
              <div class="min-w-0">
                <div class=${`text-[12px] ${active ? 'text-emerald-300' : 'text-zinc-200'}`}>${m.title}</div>
                <div class="text-[11px] text-zinc-500 leading-snug mt-0.5">${m.blurb}</div>
              </div>
            </button>`;
        })}
      </div>
      ${mode === 'scheduled' && html`
        <div class="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-zinc-900 pt-3">
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Restart deadline (min)</div>
            <input value=${mins} inputMode="numeric" placeholder="30"
              onInput=${(e) => setMins(e.target.value.replace(/[^0-9]/g, ''))}
              class="w-full bg-black border border-zinc-800 focus:border-zinc-300 px-2.5 py-1.5 text-xs font-mono text-right outline-none focus:ring-1 focus:ring-zinc-200/30" />
            <div class="text-[10px] text-zinc-600 mt-1">Notice shows for ${fmtMins(mins)}.</div>
          </div>
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Reason shown to users</div>
            <input value=${reason} placeholder="kernel security update"
              onInput=${(e) => setReason(e.target.value)}
              class="w-full bg-black border border-zinc-800 focus:border-zinc-300 px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-zinc-200/30" />
          </div>
        </div>`}
      <//>
    <//>`;
};

// Suspending an org: a reversible freeze (no new spend, no mutations) with a
// mandatory reason and a mandatory end date. Modelled on DrainDialog rather than
// a uiPrompt chain because three stacked prompts for one action is exactly the
// off-brand flow those helpers were introduced to replace.
//
// There is no "forever" option on purpose: the API requires an expiry so a
// suspension always lifts itself, and an org you never intend to unfreeze should
// be deleted instead.
const SUSPEND_WINDOWS = [
  { id: '1',  title: '24 hours',  blurb: 'A pause to get attention. Lifts itself tomorrow.' },
  { id: '7',  title: '7 days',    blurb: 'A real freeze while something gets resolved.' },
  { id: '30', title: '30 days',   blurb: 'Long hold. Consider deletion if it will not come back.' },
];
const SuspendDialog = ({ label, onClose }) => {
  const [days, setDays] = useState('7');
  const [reason, setReason] = useState('');
  const [grace, setGrace] = useState('');
  const submit = () => {
    const r = reason.trim();
    if (!r) return;                                  // reason is required server-side
    const expiresAt = new Date(Date.now() + (parseInt(days, 10) || 7) * 86400000).toISOString();
    // Empty grace means "leave running sandboxes alone", which is the default and
    // the safe answer. A typed 0 is a real value (stop them on the next cycle).
    const g = grace.trim() === '' ? undefined : parseInt(grace, 10);
    onClose({ reason: r, expiresAt, ...(g === undefined || Number.isNaN(g) ? {} : { cleanupGraceHours: g }) });
  };
  const footer = html`<${React.Fragment}>
    <${UiButton} variant="ghost" onClick=${() => onClose(null)}>Cancel<//>
    <${UiButton} variant="danger" disabled=${!reason.trim()} onClick=${submit}>Suspend org<//>
  <//>`;
  return html`
    <${DialogShell} onClose=${() => onClose(null)} icon=${AlertTriangle} tone="danger" wide=${true}
      title="Suspend organization" subtitle=${label} footer=${footer}>
      <${React.Fragment}>
      <div class="text-[12px] text-zinc-400 mb-3">
        Blocks new sandboxes and every change for this org. Data is kept and running sandboxes keep running.
      </div>
      <div class="space-y-2">
        ${SUSPEND_WINDOWS.map((w) => {
          const active = days === w.id;
          return html`
            <button key=${w.id} type="button" onClick=${() => setDays(w.id)}
              class=${`w-full text-left flex items-start gap-3 px-3 py-2.5 border transition-colors ${active ? 'border-red-500/50 bg-red-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700 bg-black/[0.02]'}`}>
              <div class=${`shrink-0 mt-0.5 w-5 h-5 inline-flex items-center justify-center border ${active ? 'border-red-400 text-red-400' : 'border-zinc-700 text-zinc-600'}`}>
                <${AlertTriangle} className="w-3 h-3" strokeWidth=${1.5} />
              </div>
              <div class="min-w-0">
                <div class=${`text-[12px] ${active ? 'text-red-300' : 'text-zinc-200'}`}>${w.title}</div>
                <div class="text-[11px] text-zinc-500 leading-snug mt-0.5">${w.blurb}</div>
              </div>
            </button>`;
        })}
      </div>
      <div class="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-zinc-900 pt-3">
        <div>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Reason (required, shown to the org)</div>
          <input autoFocus value=${reason} placeholder="payment dispute under review"
            onInput=${(e) => setReason(e.target.value)}
            class="w-full bg-black border border-zinc-800 focus:border-zinc-300 px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-zinc-200/30" />
        </div>
        <div>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Cleanup grace (hours, optional)</div>
          <input value=${grace} inputMode="numeric" placeholder="leave blank"
            onInput=${(e) => setGrace(e.target.value.replace(/[^0-9]/g, ''))}
            class="w-full bg-black border border-zinc-800 focus:border-zinc-300 px-2.5 py-1.5 text-xs font-mono text-right outline-none focus:ring-1 focus:ring-zinc-200/30" />
          <div class="text-[10px] text-zinc-600 mt-1">
            ${grace.trim() === ''
              ? 'Running sandboxes are left alone.'
              : `Running sandboxes are STOPPED after ${grace}h suspended. Never deleted.`}
          </div>
        </div>
      </div>
      <//>
    <//>`;
};

// Shared confirm/alert layout (icon + message + buttons). `requireType` adds a
// type-to-confirm gate for destructive actions: the primary button stays
// disabled until the operator types the exact phrase (e.g. "delete"), so a
// stray click or held Enter can't fire an irreversible action by accident.
const ConfirmDialog = ({ kind, props: p, onClose }) => {
  const isAlert = kind === 'alert';
  const needType = !isAlert && !!p.requireType;
  const [typed, setTyped] = useState('');
  const matched = !needType || typed.trim().toLowerCase() === String(p.requireType).toLowerCase();
  const tone = p.tone || (isAlert ? 'warn' : 'success');
  const Icon = p.icon || (tone === 'danger' ? AlertTriangle : isAlert ? AlertCircle : CheckCircle2);
  const fire = () => { if (matched) onClose(true); };
  const footer = isAlert
    ? html`<${React.Fragment}>
        <${UiButton} variant="primary" autoFocus onClick=${() => onClose(undefined)}>OK<//>
      <//>`
    : html`<${React.Fragment}>
        <${UiButton} variant="secondary" onClick=${() => onClose(false)}>${p.cancelLabel || 'Cancel'}<//>
        <${UiButton} variant=${tone === 'danger' ? 'danger' : 'primary'} disabled=${!matched}
          autoFocus=${!needType} onClick=${fire}>${p.confirmLabel || 'Confirm'}<//>
      <//>`;
  return html`
    <${DialogShell} onClose=${() => onClose(isAlert ? undefined : false)} icon=${Icon} tone=${tone}
      title=${p.title} subtitle=${p.subtitle} footer=${footer}>
      <${React.Fragment}>
        ${p.body && html`<div class="whitespace-pre-line">${p.body}</div>`}
        ${needType && html`
          <div class="mt-3.5">
            <div class="text-[11px] text-zinc-500 mb-1.5">Type <span class="font-mono text-zinc-200 select-none">${p.requireType}</span> to confirm</div>
            <input autoFocus value=${typed} placeholder=${p.requireType} spellCheck=${false} autoComplete="off"
              onInput=${(e) => setTyped(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') fire(); }}
              class="w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-2.5 py-1.5 text-xs font-mono outline-none focus:ring-1 focus:ring-zinc-200/30" />
          </div>`}
      <//>
    <//>`;
};

// Single mount point — subscribes to the dialog store and renders whatever is
// open. prompt + drain have their own components above; everything else is a
// confirm/alert handled by ConfirmDialog.
const DialogHost = () => {
  const [d, setD] = useState(_dlgCurrent);
  useEffect(() => {
    const l = (s) => setD(s);
    _dlgListeners.add(l);
    setD(_dlgCurrent);
    return () => { _dlgListeners.delete(l); };
  }, []);
  if (!d) return null;
  const close = (v) => _dlgResolve(d.id, v);
  if (d.kind === 'drain')  return html`<${DrainDialog}  key=${d.id} ...${d.props} onClose=${close} />`;
  if (d.kind === 'suspend') return html`<${SuspendDialog} key=${d.id} ...${d.props} onClose=${close} />`;
  if (d.kind === 'prompt') return html`<${PromptDialog} key=${d.id} ...${d.props} onClose=${close} />`;
  return html`<${ConfirmDialog} key=${d.id} kind=${d.kind} props=${d.props} onClose=${close} />`;
};

// Maps the rich admin state vocabulary onto the 5 shared badge colours
// (globals.css .b-*): green=healthy, amber=in-flight, red=fault, blue=archived/
// installing, grey=idle. Same palette the dashboard uses → one visual language.
const stateColour = (state) => ({
  running: 'b-run', ready: 'b-run', done: 'b-run', completed: 'b-run',
  stopped: 'b-mut',
  archived: 'b-arch', installing: 'b-arch',
  provisioning: 'b-stop', starting: 'b-stop', stopping: 'b-stop', resuming: 'b-stop',
  unarchiving: 'b-stop', pending: 'b-stop', in_progress: 'b-stop', verifying: 'b-stop', draining: 'b-stop',
  awaiting_inventory: 'b-stop', awaiting_plan: 'b-stop',
  degraded: 'b-err', offline: 'b-err', removed: 'b-mut',
  'failed-start': 'b-err', failed: 'b-err', lost: 'b-err', quarantined: 'b-err', error: 'b-err',
}[state] || 'b-mut');
const Badge = ({ state, children }) => html`<span class=${`badge ${stateColour(state)}`}>${children ?? state}</span>`;

const Card = ({ className = '', title, action, children }) => html`
  <${Frame} className=${className}>
    ${title && html`
      <div class="flex items-center justify-between px-3 py-2 border-b border-zinc-800">
        <span class="text-[11px] uppercase tracking-wider text-zinc-500">${title}</span>
        ${action}
      </div>`}
    ${children}
  <//>`;

// Shared modal chrome (globals.css .modal-*). wide bumps the 640px shell to
// 768px. TerminalModal + SpawnSandboxModal render their own chrome and do NOT
// use this — keep it that way (the xterm body must not live in .modal-body).
const Modal = ({ title, onClose, children, wide }) => {
  const shellRef = useRef(null);
  useAnchoredDialog(shellRef);
  return html`
  <div class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-2 sm:p-6"
    onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref=${shellRef} class="modal-shell" style=${wide ? { maxWidth: '768px' } : undefined}>
      <div class="modal-head">
        <span class="text-[11px] uppercase tracking-wider text-zinc-400">${title}</span>
        <${UiButton} onClick=${onClose} variant="ghost" size="sm" icon aria-label="Close">
          <${X} className="w-3.5 h-3.5" strokeWidth=${1.5} />
        <//>
      </div>
      <div class="modal-body">${children}</div>
    </div>
  </div>`;
};

const ModalLoading = ({ title, onClose }) => {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return html`<${Modal} title=${title} onClose=${onClose}>
    <div role="status" class="p-4 text-xs text-zinc-500"><${Spinner} /> loading…</div>
  <//>`;
};
const SpawnSandboxModal = (props) => html`
  <${React.Suspense} fallback=${html`<${ModalLoading} title="new compute unit" onClose=${props.onClose} />`}>
    <${LazySpawnSandboxModal} ...${props} />
  <//>`;

const Field = ({ label, hint, children }) => html`
  <label class="block mb-3">
    <div class="label">${label}</div>
    ${children}
    ${hint && html`<div class="text-[10px] text-zinc-600 mt-1">${hint}</div>`}
  </label>`;

const Input = ({ className = '', ...p }) => html`<${UiInput} className=${className} ...${p} />`;

const Select = ({ className = '', children, ...p }) => html`<${PlatinumSelect} className=${`input ${className}`} ...${p}>${children}<//>`;

// ── hooks ─────────────────────────────────────────────────────────────────
const useInterval = (fn, ms) => {
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => {
    // A zero interval used to flood the API. Hidden pages do not poll, and a
    // slow response must finish before the next scheduled poll can run.
    if (!Number.isFinite(ms) || ms <= 0) return;
    let running = false;
    const tick = async () => {
      if (document.hidden || running) return;
      running = true;
      try { await ref.current(); }
      finally { running = false; }
    };
    const visibility = () => { if (!document.hidden) void tick(); };
    const timer = setInterval(tick, ms);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [ms]);
};
// One GET per token and URL at a time across the whole panel. Two mounted views
// that read the same URL used to send it twice, 0.3 s apart (prod 2026-11-09:
// the capacity alert bar and the overview's capacity plan; the sidebar's stuck
// badge and the commands view). A mount or a poll joins a request for the same
// key that is already in flight. A refresh or reload() never joins one: it
// follows a write, and a request that started before the write can answer with
// the state before it. Joined views share one parsed object: `data` is read-only.
const sharedGets = new Map();
const sharedGet = (key, path, token, fresh) => {
  const running = sharedGets.get(key);
  if (running && !fresh) return running;
  const request = apiJSON(path, token);
  sharedGets.set(key, request);
  const done = () => { if (sharedGets.get(key) === request) sharedGets.delete(key); };
  request.then(done, done);
  return request;
};
const useFetch = (path, token, ms) => {
  const key = path ? `${token}:${path}` : null;
  const [result, setResult] = useState({ key: null, data: null, err: null, loading: false });
  const requestRef = useRef(0);
  const inflightRef = useRef(null);
  // `fresh` is any argument: reload(true) or the pt:admin-refresh event. The
  // mount and the interval call load() bare.
  const load = useCallback((fresh) => {
    if (!path) return Promise.resolve();
    if (inflightRef.current && !fresh) return inflightRef.current;
    const request = ++requestRef.current;
    const pending = (async () => {
    try {
      const data = await sharedGet(key, path, token, !!fresh);
      if (request !== requestRef.current) return;
      setResult({ key, data, err: null, loading: false });
    } catch (e) {
      if (request !== requestRef.current) return;
      setResult(previous => ({ key, data: previous.key === key ? previous.data : null, err: e.message, loading: false }));
    } finally {
      if (request === requestRef.current) inflightRef.current = null;
    }
    })();
    inflightRef.current = pending;
    return pending;
  }, [path, token, key]);
  useEffect(() => {
    void load();
    window.addEventListener('pt:admin-refresh', load);
    // A tab/filter change must invalidate the previous request before it can
    // overwrite the new page, including after this component unmounts.
    return () => { requestRef.current++; inflightRef.current = null; window.removeEventListener('pt:admin-refresh', load); };
  }, [load]);
  useInterval(load, path ? ms : 0);
  const reload = useCallback(() => load(true), [load]);
  const current = result.key === key ? result : { data: null, err: null, loading: !!path };
  return { data: current.data, err: current.err, loading: current.loading, reload };
};

// ── shared pager + paginated fetch hook ──────────────────────────────────
// Three total states, not two, because the server can no longer always afford an
// exact count (see boundedCount in api/admin.ts):
//
//   exact           → "1–50 of 1,573",  page 1 / 32
//   capped          → "1–50 of 10,000+", page 1        — last page unknowable
//   lower bound     → "1–50 of 51+",     page 1        — no count was computed
//
// `has_more` is authoritative for the next button in every state: it comes from
// an over-fetch, not from the total, so it stays correct past the cap. Deriving
// it from a capped total is what made the next button live forever.
//
// `rows` is passed so the range end is the real last row on this page rather
// than offset+limit, which over-reports on a short final page.
const Pager = ({ total, offset, limit, has_more, rows = null, totalExact = true, onOffset, onLimit, sizes = [25, 50, 100, 200] }) => {
  const known = total !== null && total !== undefined;
  const onPage = rows === null || rows === undefined ? limit : rows;
  // A zero-row page is empty at every offset. This matters after records are
  // deleted between page requests, and for a manually entered stale offset:
  // offset 40,000 with zero rows must not render the inverted "40,001–40,000".
  // The total clause preserves the fallback for callers that omit `rows`.
  const empty = onPage === 0 || (known && total === 0);
  const start = empty ? 0 : offset + 1;
  const end   = offset + onPage;
  const page  = Math.floor(offset / limit) + 1;
  // Only claim a page count when the total is both known and not saturated —
  // otherwise "page 3 / 1" is arithmetic the data cannot support.
  const pages = known && totalExact ? Math.max(1, Math.ceil(total / limit)) : null;
  const rangeLabel = empty
    ? 'no rows'
    : `${start.toLocaleString()}–${end.toLocaleString()}` +
      (known ? ` of ${total.toLocaleString()}${totalExact ? '' : '+'}` : '');
  return html`
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 border-t border-zinc-800 text-[11px]">
      <div class="text-zinc-500 tabular-nums">
        ${rangeLabel}
      </div>
      <div class="flex items-center gap-2 sm:gap-3 ml-auto">
        <span class="text-zinc-600 hidden sm:inline">size</span>
        <${PlatinumSelect} value=${limit} onChange=${e => onLimit(parseInt(e.target.value))} aria-label="rows per page"
                className="bg-black border border-zinc-800 px-1.5 py-0.5 text-[11px]">
          ${sizes.map(s => html`<option key=${s} value=${s}>${s}</option>`)}
        <//>
        <span class="text-zinc-600 tabular-nums sm:ml-2 whitespace-nowrap"><span class="hidden sm:inline">page </span>${page}${pages === null ? '' : ` / ${pages}`}</span>
        <button onClick=${() => onOffset(Math.max(0, offset - limit))} disabled=${offset === 0}
                class="border border-zinc-800 px-2 py-1 sm:py-0.5 hover:bg-zinc-900 disabled:opacity-30 disabled:cursor-default">‹ prev</button>
        <button onClick=${() => has_more && onOffset(offset + limit)} disabled=${!has_more}
                class="border border-zinc-800 px-2 py-1 sm:py-0.5 hover:bg-zinc-900 disabled:opacity-30 disabled:cursor-default">next ›</button>
      </div>
    </div>`;
};

const useDebounced = (value, ms = 300) => {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
};

const EMPTY_PAGE = { rows: [], total: 0, has_more: false };
const usePaginated = (baseUrl, token, { limit, offset, q, extra }, pollMs = 0) => {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (q) params.set('q', q);
  for (const [k, v] of Object.entries(extra || {})) if (v !== undefined && v !== '' && v !== 'all') params.set(k, String(v));
  const result = useFetch(`${baseUrl}?${params}`, token, pollMs);
  return { ...result, data: result.data ?? EMPTY_PAGE };
};

// ── helpers ──────────────────────────────────────────────────────────────
const ageStr = (ts) => {
  if (!ts) return '—';
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) return '—';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s/60)}m`;
  if (s < 86400) return `${Math.round(s/3600)}h`;
  return `${Math.round(s/86400)}d`;
};
const timeStr = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 19) : '—';
};
// One source of truth for the utilization/saturation colour ramp (>85 red,
// >70 amber, else emerald) shared by capacity, host bars and host cards.
// Thresholds match PT_HOST_CPU_REFUSE_PCT (85). Pass {nullClass} for "no signal".
// Money as people read it: "−$149.34", "$3,801.47"; four places only below a
// dollar ("$0.3816"), where cents would round real inference revenue to $0.00.
const fmtUsd = (n) => {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  const d = abs >= 1 || abs === 0 ? 2 : 4;
  return (v < 0 ? '−' : '') + '$' + abs.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
};
// Counts past ten thousand read compact ("11.6B tokens"); smaller ones exact.
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const fmtCount = (n) => {
  const v = Number(n) || 0;
  return Math.abs(v) >= 10_000 ? COMPACT.format(v) : v.toLocaleString('en-US', { maximumFractionDigits: 0 });
};

const pctColor = (pct, { nullClass = 'text-zinc-600' } = {}) =>
  pct == null ? nullClass
  : pct > 85 ? 'text-red-400'
  : pct > 70 ? 'text-amber-400'
  : 'text-emerald-400';

// ── LOGIN ────────────────────────────────────────────────────────────────
// Google OAuth only. The admin-role gate is enforced on the backend
// (bauth_user.role='admin' check inside authBetterAuth → /internal/* gate).
// Bearer-token paste was removed 2026-05-23 — host-agent still uses
// ADMIN_TOKEN on the wire, but humans always go through Google.
const API_BASE = ''; // same-origin — Caddy routes /api/auth/* + /internal/* to bun
const Login = ({ hint }) => {
  const [err, setErr] = useState(hint || '');
  const [busy, setBusy] = useState(false);
  const oauthGoogle = async () => {
    setBusy(true); setErr('');
    try {
      const r = await fetch(API_BASE + '/api/auth/sign-in/social', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'google', callbackURL: window.location.origin + '/_admin/' }),
      });
      const j = await r.json();
      if (j?.url) { window.location.href = j.url; return; }
      setErr(j?.message || j?.error || 'oauth init failed');
    } catch (e) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  return html`
    <div class="min-h-screen grid-bg flex items-center justify-center px-4">
      <div class="w-full max-w-sm border border-zinc-800 bg-[#0a0a0a]">
        <div class="px-4 py-3 border-b border-zinc-800 flex items-center gap-2 text-zinc-100">
          <${PtLogo} />
          <span class="text-[10px] text-zinc-400 uppercase tracking-wider ml-auto">admin</span>
        </div>
        <div class="p-5">
          <p class="text-[11px] text-zinc-400 mb-4">Operator panel — staff only.</p>
          <${Btn} variant="primary" size="lg" onClick=${oauthGoogle} className="w-full" disabled=${busy}>
            ${busy ? html`<${Spinner} /><span class="ml-2">redirecting…</span>` : 'continue with Google'}
          <//>
          <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mt-3 text-center" />
        </div>
        <div class="px-4 py-2 border-t border-zinc-800 text-[10px] text-zinc-400 tracking-wider">${BUILD}</div>
      </div>
    </div>`;
};

// ── DASHBOARD STATS ──────────────────────────────────────────────────────
const Stat = ({ label, value, sub }) => html`
  <${Frame} className="px-3 py-3">
    <div class="label">${label}</div>
    <div class="text-2xl mt-1 tabular-nums">${value}</div>
    <div class="text-[10px] text-zinc-600 mt-0.5">${sub}</div>
  <//>`;

// ── HOSTS ────────────────────────────────────────────────────────────────
// Host action buttons — enable / drain / quarantine / delete.
// Hits /v1/admin/hosts/:id/state for state changes, DELETE for removal.
// State machine (host-agent + scheduler enforce these):
//   verifying    → set by /register for new bootstrap-token hosts;
//                  host-agent flips → ready after self-test
//   ready        → scheduler places sandboxes here
//   draining     → scheduler skips; existing sandboxes keep running
//   quarantined  → scheduler skips; operator must promote back to ready
//   lost         → set by reconciler after 5 min of no heartbeat (auto-recovers
//                  on next heartbeat). Not directly settable.
// Per-host L2 regional-cache canary toggle. POST /v1/admin/hosts/:id/regional-cache
// sets hosts.regional_cache_enabled (a dedicated column, not metadata — the
// heartbeat merges host-asserted JSON into metadata and would clobber a
// CP-authoritative control bit). This is the advanced, one-host-at-a-time path;
// the cache-nodes tab's "enable l2 on all <region> hosts" banner is the fast path.
const HostL2Toggle = ({ host, token, onAction }) => {
  const [busy, setBusy] = useState(false);
  const on = !!host.regionalCacheEnabled;
  const toggle = async () => {
    setBusy(true);
    try {
      const r = await apiFetch(adminHostPath(host, '/regional-cache'), token, {
        method: 'POST', body: JSON.stringify({ enabled: !on }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { await uiAlert({ title: 'l2 cache toggle failed', subtitle: host.id, body: j?.error || `${r.status}`, tone: 'danger' }); return; }
      onAction?.(`${host.id.slice(0, 24)} → l2 ${on ? 'disabled' : 'enabled'}`);
    } finally { setBusy(false); }
  };
  return html`
    <${UiButton} variant="ghost" size="sm" icon onClick=${toggle} disabled=${busy}
      title=${on ? 'l2 regional cache on for this host — click to disable' : 'l2 regional cache off for this host — click to enable'}
      aria-label=${on ? 'l2 regional cache on for this host — click to disable' : 'l2 regional cache off for this host — click to enable'}
      className=${on ? '!text-emerald-400 hover:!text-emerald-200' : ''}>
      ${busy ? html`<${Spinner} />` : html`<span class="text-[9px] font-semibold tracking-wide">L2</span>`}
    <//>`;
};

// Host pool (apps/api/src/hostPools.ts). PATCH /v1/admin/hosts/:id/pool.
// 'general' is the shared fleet; any other name is a DEDICATED pool that only
// creates naming it (e.g. the CI runners' `pool: 'fast'`) are placed into. Moving a
// host never evicts the sandboxes already on it — it changes where NEW work goes.
const HostPoolButton = ({ host, token, onAction }) => {
  const [busy, setBusy] = useState(false);
  const cur = host.pool || 'general';
  const change = async () => {
    const next = await uiPrompt({
      title: 'Move host to another pool?',
      subtitle: host.id,
      body: "'general' = the shared fleet. Any other name is a DEDICATED pool: only sandboxes created with that pool land there, and ordinary sandboxes never do.\n\nSandboxes already on the host stay put; this changes where new work goes.",
      label: 'pool',
      defaultValue: cur,
      placeholder: 'general',
      confirmLabel: 'Set pool',
    });
    if (next == null) return;
    const pool = String(next).trim().toLowerCase();
    if (!pool || pool === cur) return;
    setBusy(true);
    try {
      const r = await apiFetch(adminHostPath(host, '/pool'), token, { method: 'PATCH', body: JSON.stringify({ pool }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { await uiAlert({ title: 'pool change failed', subtitle: host.id, body: j?.error || `${r.status}`, tone: 'danger' }); return; }
      onAction?.(`${host.id.slice(0, 24)} → pool ${j.pool}${j.resident_sandboxes ? ` (${j.resident_sandboxes} resident sandboxes stay)` : ''}`);
    } finally { setBusy(false); }
  };
  return html`
    <${UiButton} variant="ghost" size="sm" icon onClick=${change} disabled=${busy}
      title=${`host pool: ${cur} — click to change`} aria-label=${`host pool: ${cur} — click to change`}
      className=${cur !== 'general' ? '!text-violet-400 hover:!text-violet-200' : ''}>
      ${busy ? html`<${Spinner} />` : html`<span class="text-[9px] font-semibold tracking-wide">POOL</span>`}
    <//>`;
};

const HostActions = ({ host, token, onAction }) => {
  const [busy, setBusy] = useState(null);
  const setState = async (state, opts = {}) => {
    const label = host.id.slice(0, 24);
    if (opts.confirm && !(await uiConfirm({
      title: state === 'quarantined' ? 'Quarantine this host?' : `Force host ${state}?`,
      subtitle: host.id,
      body: opts.warning || '',
      confirmLabel: state === 'quarantined' ? 'Quarantine' : state.charAt(0).toUpperCase() + state.slice(1),
      tone: state === 'quarantined' ? 'warn' : 'success',
      requireType: state === 'quarantined' ? 'quarantine' : undefined,
    }))) return;
    setBusy(state);
    try {
      const r = await fetch(adminHostPath(host, '/state'), {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state }),
      });
      if (!r.ok) {
        const txt = await r.text();
        await uiAlert({ title: 'Set state failed', subtitle: host.id, body: `state=${state}: ${r.status} ${txt}`, tone: 'danger' });
      } else {
        onAction?.(`${label} → ${state}`);
      }
    } finally { setBusy(null); }
  };
  // Drain for maintenance/reboot, SEAMLESSLY (POST /hosts/:id/drain). Sets the
  // host draining; the reconciler cold-migrates STOPPED compute units off to a
  // compatible peer as they appear — invisible to users (they auto-resume on the
  // new host on next access). Ephemeral units auto-stop, so the host empties on
  // its own; running ones drain as they idle. force=true also stops running
  // units now so they evacuate immediately (cold-resume elsewhere). No live
  // migration → no user-visible blip.
  const evacuate = async () => {
    const label = host.id.slice(0, 24);
    const body = await uiDrain({ label: host.id });
    if (!body) return;
    setBusy('evacuate');
    try {
      const r = await fetch(adminHostPath(host, '/drain'), {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        const run = (j.running_remaining || []).length;
        const tail = j.mode === 'scheduled'
          ? `, ${(j.notified || []).length} notified (restart ${j.restart_after ? new Date(j.restart_after * 1000).toLocaleString() : '?'})`
          : j.mode === 'now' ? ', running force-stopped' : ', running drain as idle';
        onAction?.(`${label} draining [${j.mode}]: ${j.stopped_evacuating || 0} stopped evacuating, ${run} running${tail}${j.compatible_targets?.length ? '' : ' — NO compatible target!'}`);
      } else {
        await uiAlert({ title: 'Drain failed', subtitle: host.id, body: `${r.status} ${j.error || ''}`, tone: 'danger' });
      }
    } finally { setBusy(null); }
  };
  const remove = async () => {
    const label = host.id.slice(0, 24);
    if (!(await uiConfirm({
      title: 'Delete this host?',
      subtitle: host.id,
      body: "Irreversible. The host's row + apiKey are removed from the DB. Any compute units still on it must be drained first or the delete will be refused.",
      confirmLabel: 'Delete host',
      tone: 'danger',
      requireType: 'delete',
    }))) return;
    setBusy('delete');
    try {
      const r = await fetch(adminHostPath(host), { method: 'DELETE', credentials: 'include' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) await uiAlert({ title: 'Delete failed', subtitle: host.id, body: `${r.status} ${j.error || ''}${j.sandbox_count ? ` (${j.sandbox_count} compute unit(s) — drain first)` : ''}`, tone: 'danger' });
      else onAction?.(`${label} deleted`);
    } finally { setBusy(null); }
  };
  // Build the set of available actions based on current state.
  const st = host.state;
  return html`
    <div class="flex items-center gap-0.5">
      ${st !== 'ready' && st !== 'lost' && html`
        <${IconBtn} icon=${Play} label=${st === 'verifying' ? 'force ready (skip self-test)' : 'enable (scheduler will place compute units)'} tone="success" loading=${busy === 'ready'} onClick=${() => setState('ready', {confirm: st === 'verifying', warning: 'self-test has not signalled ready yet. Force only if you trust this host.'})} />
      `}
      ${st === 'ready' && html`
        <${IconBtn} icon=${Pause} label="drain (existing compute units keep running, no new placements)" loading=${busy === 'draining'} onClick=${() => setState('draining')} />
      `}
      ${(st === 'ready' || st === 'draining') && html`
        <${IconBtn} icon=${Truck} label="offload ALL compute units off this host (drain → lazy / now / scheduled-with-notice)" loading=${busy === 'evacuate'} onClick=${evacuate} />
      `}
      ${st !== 'quarantined' && st !== 'verifying' && html`
        <${IconBtn} icon=${ShieldOff ?? Trash2} label="quarantine (operator must re-enable)" loading=${busy === 'quarantined'} onClick=${() => setState('quarantined', {confirm: true, warning: 'Scheduler stops placing compute units here. Operator must re-enable manually.'})} />
      `}
      <${HostL2Toggle} host=${host} token=${token} onAction=${onAction} />
      <${HostPoolButton} host=${host} token=${token} onAction=${onAction} />
      <${IconBtn} icon=${Trash2} label="delete host (irreversible)" tone="danger" loading=${busy === 'delete'} onClick=${remove} />
    </div>`;
};

// macOS-style storage panel — stacked bar + click-to-expand per-category
// breakdown. Reads from host.metadata.diskUsage (shipped every ~30 s by
// host-agent presence.go scanDiskUsage). Falls back to a one-line text
// hint when the heartbeat hasn't carried diskUsage yet (older host-agents
// or fresh host that hasn't sent its 6th tick).
//
// Categories come pre-ordered from the host-agent. Colour assignment is
// stable + indexed by position so a new category that gets added later
// gets a deterministic colour without changing existing ones.
const STORAGE_COLORS = [
  'bg-red-500',     // templates    — biggest, most-changing
  'bg-orange-500',  // cas-chunks
  'bg-yellow-500',  // vms          — per-sandbox disks (reflinked, so usually small)
  'bg-blue-500',    // snapshots
  'bg-emerald-500', // volumes
  'bg-cyan-500',    // builds
  'bg-zinc-100',  // logs
];
const STORAGE_TEXT = [
  'text-red-300', 'text-orange-300', 'text-yellow-300', 'text-blue-300',
  'text-emerald-300', 'text-cyan-300', 'text-zinc-200',
];
const STORAGE_DOT = [
  '●', // ●  — same dot for every category, color carries the meaning
];

// Templates detail rows for the click-to-expand inside the storage panel.
// Re-uses host.metadata.templatePresence which the host-agent already
// ships, so no new heartbeat field.
const StorageTemplatesDetail = ({ host }) => {
  const tpls = host?.metadata?.templatePresence?.templates ?? [];
  if (!tpls.length) return html`<div class="text-[10px] text-zinc-600 px-3 py-2">no templates materialized</div>`;
  const sorted = [...tpls].sort((a, b) => (b.sizeBytes||0) - (a.sizeBytes||0));
  return html`
    <div class="px-3 py-1.5 space-y-0.5">
      ${sorted.map(t => html`
        <div key=${t.name} class="flex justify-between text-[10px]">
          <span class=${`truncate ${t.hasRootfs ? 'text-zinc-300' : 'text-zinc-600 italic'}`} title=${t.name}>
            ${t.hasRootfs ? '●' : '○'} ${t.name}
          </span>
          <span class="tabular-nums text-zinc-500 shrink-0">${fmtBytes(t.sizeBytes || 0)}</span>
        </div>`)}
    </div>`;
};

// CAS chunks detail — just count + bytes from templatePresence (host-agent
// reports both alongside the templates list).
const StorageChunksDetail = ({ host }) => {
  const tp = host?.metadata?.templatePresence;
  if (!tp) return html`<div class="text-[10px] text-zinc-600 px-3 py-2">no chunk stats</div>`;
  return html`
    <div class="px-3 py-1.5 space-y-0.5 text-[10px]">
      <div class="flex justify-between"><span class="text-zinc-500">chunks cached</span><span class="text-zinc-300 tabular-nums">${(tp.casChunksCount ?? 0).toLocaleString()}</span></div>
      <div class="flex justify-between"><span class="text-zinc-500">bytes</span><span class="text-zinc-300 tabular-nums">${fmtBytes(tp.casChunksBytes ?? 0)}</span></div>
      <div class="flex justify-between"><span class="text-zinc-500">avg chunk</span><span class="text-zinc-300 tabular-nums">${tp.casChunksCount ? fmtBytes((tp.casChunksBytes ?? 0) / tp.casChunksCount) : '—'}</span></div>
    </div>`;
};

const HostStoragePanel = ({ host }) => {
  const [expanded, setExpanded] = useState(null);  // category name or null
  const du = host?.metadata?.diskUsage;
  if (!du || !du.fsTotalBytes) {
    return html`<div class="text-[10px] text-zinc-600 mt-2">storage breakdown not reported yet (host-agent < 30 s post-restart, or older version)</div>`;
  }
  // AUTHORITATIVE total = real statvfs used (fsTotal - fsAvail). This is the
  // ONLY honest disk figure and is always ≤ capacity by definition.
  //
  // Per-category `bytes` are host-agent `du`-per-dir sizes = LOGICAL/apparent
  // bytes. Every per-sandbox rootfs.ext4 is `cp --reflink`'d from the shared
  // cas-chunks store, so the same physical blocks are counted 2–3× across the
  // vms/cas-chunks/templates categories. Their sum (catSum) therefore routinely
  // EXCEEDS the real disk (observed 6.5T vms + 2.8T cas + 1.7T tpl on a 6.8T
  // disk). We must NOT present that sum as if it composed the disk.
  //
  // Honest presentation: headline = real statvfs used/total (below). The
  // per-category bars are explicitly labelled "logical (reflink-shared)" and
  // scaled against the CATEGORY SUM (not disk capacity) so the bar shows the
  // relative composition of the logical footprint without ever implying the
  // categories fit inside the disk. No fabricated "other" residual — it was
  // meaningless once categories are logical (catSum can already exceed used).
  const totalUsed = du.fsTotalBytes - du.fsAvailBytes;
  const cats = du.categories ?? [];
  const catSum = cats.reduce((s, c) => s + (c.bytes || 0), 0);
  const logicalExceedsDisk = catSum > totalUsed;
  // Bar denominator: the logical category sum (so segments sum to 100% of the
  // logical footprint, never overflowing). Guard divide-by-zero on a fresh host.
  const barTotal = catSum || 1;

  // Build the segments for the stacked bar in display order. No synthetic
  // "other" — the honest system-overhead figure lives in the headline gap
  // (real used − catSum can be negative under reflink, so it's not a segment).
  const segments = cats.map((c, i) => ({
    name: c.name, bytes: c.bytes || 0, count: c.count || 0,
    cls: STORAGE_COLORS[i % STORAGE_COLORS.length],
    txt: STORAGE_TEXT[i % STORAGE_TEXT.length],
  }));

  const renderDetail = (name) => {
    if (name === 'templates')  return html`<${StorageTemplatesDetail} host=${host} />`;
    if (name === 'cas-chunks') return html`<${StorageChunksDetail}    host=${host} />`;
    // For the others, host-agent doesn't yet ship a per-item breakdown.
    // Show the category total + filecount as a compact summary so the
    // operator still gets actionable info from the click.
    const seg = segments.find(s => s.name === name);
    if (!seg) return null;
    return html`
      <div class="px-3 py-1.5 space-y-0.5 text-[10px]">
        <div class="flex justify-between"><span class="text-zinc-500">logical bytes</span><span class="text-zinc-300 tabular-nums">${fmtBytes(seg.bytes)}</span></div>
        ${seg.count ? html`<div class="flex justify-between"><span class="text-zinc-500">files</span><span class="text-zinc-300 tabular-nums">${seg.count.toLocaleString()}</span></div>` : null}
        <div class="text-zinc-600">apparent (du) size — reflink-shared blocks are counted here AND in their source category, so this over-states the disk it actually occupies.</div>
        ${name === 'vms'        ? html`<div class="text-zinc-600">per-compute-unit disk. XFS reflinks: most of these bytes are shared with templates/${"<"}id${">"}/rootfs.ext4 — physically near-zero unique.</div>` : null}
        ${name === 'snapshots'  ? html`<div class="text-zinc-600">cloud-hypervisor memory snapshots + manifest files per snapshotted compute unit.</div>` : null}
        ${name === 'builds'     ? html`<div class="text-zinc-600">template build scratch + the invm-agent binary shipped by install.sh.</div>` : null}
        ${name === 'logs'       ? html`<div class="text-zinc-600">per-compute-unit stdout/stderr captures + chunked log archives.</div>` : null}
      </div>`;
  };

  return html`
    <div class="mt-3 border-t border-zinc-900 pt-3 space-y-2">
      <!-- Header: AUTHORITATIVE real-disk figure (statvfs). Always ≤ capacity. -->
      <div class="flex items-center justify-between text-[10px]">
        <span class="text-zinc-500">storage <span class="text-zinc-600">(${du.dataRoot})</span></span>
        <span class="text-zinc-300 tabular-nums">${fmtBytes(totalUsed)} of ${fmtBytes(du.fsTotalBytes)} used <span class="text-zinc-600">(df)</span></span>
      </div>

      <!-- Logical-breakdown sub-label: the per-category bars below are du-apparent
           (reflink-shared) bytes, NOT physical — they can sum past the disk. -->
      <div class="flex items-center justify-between text-[9px] text-zinc-600">
        <span>by category — logical, reflink-shared</span>
        <span class="tabular-nums">${fmtBytes(catSum)} apparent${logicalExceedsDisk ? html` · <span class="text-amber-600/80">${(catSum / (totalUsed || 1)).toFixed(1)}× disk (shared blocks counted 2–3×)</span>` : null}</span>
      </div>

      <!-- Stacked bar — scaled to the CATEGORY SUM (logical), so it never overflows
           and shows composition of the logical footprint, not fit-inside-disk. -->
      <div class="flex h-2 w-full overflow-hidden bg-zinc-900">
        ${segments.filter(s => s.bytes > 0).map(s => html`
          <div key=${s.name}
               class=${`${s.cls} hover:brightness-125 cursor-pointer transition`}
               style=${{ width: `${Math.max(0.5, (s.bytes / barTotal) * 100)}%` }}
               title=${`${s.name}: ${fmtBytes(s.bytes)} logical (${((s.bytes / barTotal) * 100).toFixed(1)}% of category sum)`}
               onClick=${() => setExpanded(expanded === s.name ? null : s.name)} />`)}
      </div>

      <!-- Legend + per-category breakdown -->
      <div class="grid grid-cols-1 gap-0">
        ${segments.map(s => html`
          <div key=${s.name}>
            <button class=${`w-full flex items-center justify-between py-0.5 text-[10px] hover:bg-zinc-950 transition ${expanded === s.name ? 'bg-zinc-950' : ''}`}
                    onClick=${() => setExpanded(expanded === s.name ? null : s.name)}>
              <span class="flex items-center gap-1.5 min-w-0">
                <span class=${`inline-block h-2 w-2 ${s.cls} shrink-0`}/>
                <span class=${`${expanded === s.name ? s.txt : 'text-zinc-400'} truncate`}>${s.name}</span>
                ${s.count ? html`<span class="text-zinc-600 tabular-nums">${s.count.toLocaleString()}</span>` : null}
                <span class=${`shrink-0 ${ChevronRight ? '' : ''} ${expanded === s.name ? 'rotate-90' : ''} transition-transform`}>
                  <${ChevronRight} className="w-3 h-3 text-zinc-600" strokeWidth=${1.5} />
                </span>
              </span>
              <span class="text-zinc-500 tabular-nums shrink-0">${fmtBytes(s.bytes)}</span>
            </button>
            ${expanded === s.name && html`
              <div class="border-l-2 border-zinc-800 ml-1 my-1">
                ${renderDetail(s.name)}
              </div>`}
          </div>`)}
      </div>
    </div>`;
};

// "Behind" = not running any build that is current for the deployed tree. The
// one rule both the per-host badge and the region roll bar count with.
const isHostBehind = (h, newest, currentSet) => {
  const set = Array.isArray(currentSet) ? currentSet : [];
  return !!h.agentVersion && (
    set.length ? !set.includes(h.agentVersion.replace(/^git:/, '')) && !set.includes(h.agentVersion)
               : !!newest && h.agentVersion !== newest);
};

// Region-wide roll. One bar per public region, the button always in the same
// place at its right edge. The server decides the list (POST /hosts/roll-region
// dry_run) and the dialog shows exactly that list before anything runs; the
// dispatch needs the region typed back. deploy-hosts then rolls the hosts one
// at a time, health-gated, stopping at the first failure.
const REGION_ROLL_POLL_MS = 15_000;
const RegionRollBar = ({ region, hosts, newest, currentSet, onAction }) => {
  const routed = hosts.some((h) => h.publicRegion);
  const path = (p) => `/v1/admin/hosts${p}${routed ? `?region=${encodeURIComponent(region)}` : ''}`;
  const behind = hosts.filter((h) => h.state === 'ready' && isHostBehind(h, h.controlPlaneSourceVersion ?? newest, h.hostSourceVersions ?? currentSet)).length;
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState(null);   // { via, id, url, status, conclusion, count }

  // Follow a dispatched run until it completes.
  useEffect(() => {
    if (!run || run.status === 'completed') return;
    let dead = false;
    const t = setInterval(async () => {
      const r = await fetch(path(`/roll-runs/${run.via}/${run.id}`), { credentials: 'include' }).catch(() => null);
      const j = r && r.ok ? await r.json().catch(() => null) : null;
      if (!dead && j) setRun((cur) => cur && cur.id === run.id ? { ...cur, status: j.status, conclusion: j.conclusion, url: j.url || cur.url } : cur);
    }, REGION_ROLL_POLL_MS);
    return () => { dead = true; clearInterval(t); };
  }, [run?.id, run?.status]);

  const post = (body) => fetch(path('/roll-region'), {
    method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ region, ...body }),
  }).then(async (r) => ({ ok: r.ok, status: r.status, j: await r.json().catch(() => ({})) }));

  const start = async () => {
    setBusy(true);
    try {
      const pre = await post({ dry_run: true });
      if (!pre.ok) { await uiAlert({ title: 'Could not plan the roll', subtitle: region, body: pre.j.error || `${pre.status}`, tone: 'danger' }); return; }
      const list = pre.j.hosts || [];
      const skipped = pre.j.skipped || [];
      if (!list.length) {
        await uiAlert({ title: `Nothing to roll in ${region}`, subtitle: region,
          body: skipped.length ? `Skipped:\n${skipped.map((s) => `  ${s.host_id.slice(0, 24)}  ${s.reason}`).join('\n')}` : 'Every ready host is already current.', tone: 'neutral' });
        return;
      }
      const lane = pre.j.lane ? `${pre.j.lane.environment} (${pre.j.lane.ref})` : 'unknown';
      const typed = await uiPrompt({
        title: `Roll ${list.length} host${list.length === 1 ? '' : 's'} in ${region}?`,
        subtitle: `lane ${lane}`,
        body: [
          'One at a time, least busy first. Each host is health-checked before the next starts; the roll stops at the first failure. VMs keep running across each restart.',
          '',
          ...list.map((h, i) => `  ${i + 1}. ${h.host_id.slice(0, 24)}  ${h.agent_version || '—'}  · ${h.running_sandboxes} running`),
          ...(skipped.length ? ['', 'Skipped:', ...skipped.map((s) => `  ${s.host_id.slice(0, 24)}  ${s.reason}`)] : []),
          ...(pre.j.version_known ? [] : ['', 'The current build is unknown here, so no host was skipped as current.']),
        ].join('\n'),
        label: `Type ${region} to confirm`,
        placeholder: region,
        confirmLabel: `Roll ${list.length} host${list.length === 1 ? '' : 's'}`,
      });
      if (typed == null) return;
      if (typed.trim() !== region) { await uiAlert({ title: 'Region name did not match', subtitle: region, body: 'Nothing was rolled.', tone: 'warn' }); return; }
      const res = await post({ confirm: region });
      if (!res.ok) {
        await uiAlert({ title: 'Roll not started', subtitle: region, body: [res.j.error || `${res.status}`, res.j.manual ? `\nRun instead:\n${res.j.manual}` : ''].join(''), tone: res.status === 409 ? 'warn' : 'danger' });
        return;
      }
      setRun({ ...res.j.run, count: (res.j.hosts || []).length });
      onAction?.(`${region}: rolling ${(res.j.hosts || []).length} hosts · ${res.j.run?.url || ''}`);
    } finally { setBusy(false); }
  };

  const inFlight = run && run.status !== 'completed';
  const status = !run ? null
    : inFlight ? html`<span class="text-amber-400">rolling ${run.count} host${run.count === 1 ? '' : 's'}…</span>`
      : run.conclusion === 'success' ? html`<span class="text-emerald-400">roll finished</span>`
        : html`<span class="text-red-400">roll ${run.conclusion || 'failed'}</span>`;

  return html`
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-zinc-800 bg-zinc-950/40">
      <div class="text-[11px] text-zinc-300 font-medium">${region}</div>
      <div class="text-[10px] text-zinc-500 tabular-nums">
        ${hosts.length} host${hosts.length === 1 ? '' : 's'} · ${behind ? html`<span class="text-amber-400">${behind} behind</span>` : 'all current'}
      </div>
      ${status && html`<div class="text-[10px]">${status}${run.url && html`<span> · <a href=${run.url} target="_blank" rel="noopener noreferrer" class="underline text-zinc-400 hover:text-zinc-200">run</a></span>`}</div>`}
      <${Btn} size="sm" variant=${behind ? 'primary' : 'subtle'} className="ml-auto" onClick=${start} disabled=${busy || inFlight}
        title="Roll every behind host in this region, one at a time">
        ${busy ? 'planning…' : inFlight ? 'rolling…' : behind ? `Update ${behind} host${behind === 1 ? '' : 's'}` : 'Update region'}
      <//>
    </div>`;
};

// One host card. Clean, low-clutter layout: identity + state, a PROMINENT agent
// version with a drift/"update" flag, compact cpu/ram, the action row
// (offload/drain/update/…), and the storage breakdown COLLAPSED behind a toggle
// (it used to render in full on every card — the main source of clutter). Uses
// the shared `frame`/`badge` classes + the existing Badge/IconBtn/HostActions so
// it matches the user dashboard's look and reuses one set of primitives.
const HostCard = ({ h, token, onAction, newest, currentSet }) => {
  const [showStorage, setShowStorage] = useState(false);
  const cpuPct = h.cpuTotal ? Math.round(100 * h.cpuAllocated / h.cpuTotal) : 0;
  const ramPct = h.ramTotalMb ? Math.round(100 * h.ramAllocatedMb / h.ramTotalMb) : 0;
  const beat = h.lastHeartbeat && (Date.now() - new Date(h.lastHeartbeat).getTime() < 60_000);
  const ver = h.agentVersion || '—';
  // "behind" = this host is NOT running any build that is current for the
  // deployed source tree.
  //
  // currentSet is [last host-touching commit .. HEAD] from deploy-bundle.sh:
  // every commit after the last host-touching one ships byte-identical host
  // binaries, so matching ANY of them means there is nothing to roll. Falls back
  // to the single sourceVersion when an older CP doesn't publish the set.
  //
  // Two earlier versions of this were wrong in opposite directions: a MAJORITY
  // VOTE of fleet versions (two stale hosts outvoted the one host on main, so the
  // up-to-date machine was the one flagged), then an exact match against
  // sourceVersion (which bumps on every CP-only deploy, flagging the whole fleet).
  const behind = isHostBehind(h, newest, currentSet);
  const realPct = h.metadata?.cpu_used_pct;
  const realMem = h.metadata?.mem_used_pct;
  const stealPct = h.metadata?.cpu_steal_pct ?? 0;
  const [rolling, setRolling] = useState(false);
  // One-click roll: fire the health-gated deploy-hosts workflow for THIS host
  // (0-downtime — KillMode=process keeps the VMs alive across the agent
  // restart). Falls back to the manual `gh` command if the CP has no GH token.
  const rollHost = async () => {
    const label = h.id.slice(0, 18);
    if (!(await uiConfirm({
      title: 'Roll host-agent to latest build?',
      subtitle: h.id,
      body: 'Health-gated + 0-downtime (the VMs survive the restart). Runs the deploy-hosts GitHub Action.',
      confirmLabel: 'Update host',
      tone: 'success',
    }))) return;
    setRolling(true);
    try {
      const r = await fetch(adminHostPath(h, '/roll'), { method: 'POST', credentials: 'include' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) onAction?.(`${label} → rolling (deploy-hosts dispatched) · watch: ${j.runs_url || 'GitHub Actions'}`);
      else if (r.status === 503 && j.manual) { onAction?.(`${label}: one-click not configured — run: ${j.manual}`); await uiAlert({ title: 'One-click roll not configured', subtitle: h.id, body: `Needs a GH token on the control plane. Run this instead:\n\n${j.manual}`, tone: 'warn' }); }
      else await uiAlert({ title: 'Roll failed', subtitle: h.id, body: `${r.status} ${j.error || ''}${j.detail ? `\n${j.detail}` : ''}`, tone: 'danger' });
    } finally { setRolling(false); }
  };
  return html`
    <${Frame} key=${h.id} className="bg-black/[0.02] p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs text-zinc-200 truncate" title=${h.id}>${h.id.slice(0, 24)}</div>
          <div class="text-[10px] text-zinc-500 mt-0.5 flex min-w-0 gap-1">
            <span class="truncate min-w-0">${[h.zone && h.zone !== h.region ? h.zone : null, h.family].filter(Boolean).join(' · ') || '—'}</span>
            ${h.publicIp && html`<span class="shrink-0">· <button type="button" onClick=${() => copyToClipboard(h.publicIp)}
              class="font-mono text-zinc-400 hover:text-zinc-200"
              title=${`${h.publicIp}${h.internalIp ? ` · internal ${h.internalIp}` : ''} — click to copy`}>${h.publicIp}</button></span>`}
          </div>
          ${h.pool && h.pool !== 'general'
            ? html`<div class="text-[10px] text-violet-300 mt-0.5" title="dedicated host pool — only sandboxes created with this pool are placed here">pool ${h.pool}</div>`
            : null}
          ${/* runner kinds the host advertised on heartbeat — what the scheduler
               gates a runtime's placement on. Absent means an agent older than
               the field, which the CP treats as microvm-only. */
            Array.isArray(h.metadata?.runnerKinds) && h.metadata.runnerKinds.length
              ? html`<div class="text-[10px] text-zinc-500 mt-0.5" title="runner kinds advertised on heartbeat — the scheduler places a runtime only where its runner is">runs ${h.metadata.runnerKinds.join(' · ')}</div>`
              : null}
        </div>
        <${Badge} state=${beat ? h.state : 'lost'}>${beat ? h.state : 'no hb'}<//>
      </div>
      ${h.state === 'installing' && h.metadata?.installStage && html`<div class="text-[10px] text-cyan-300 mt-1 font-mono">→ ${h.metadata.installStage}</div>`}

      <div class="mt-2 flex items-center justify-between gap-2 text-[11px]">
        <span class="text-zinc-500">version <span class="font-mono text-zinc-300">${ver}</span></span>
        ${behind
          ? html`<button onClick=${rollHost} disabled=${rolling} class="badge b-stop hover:bg-amber-950/40 disabled:opacity-50" title="fleet version drift — roll this host to update (0-downtime)">${rolling ? '… rolling' : '↑ update'}</button>`
          : (h.agentVersion
            ? html`<button onClick=${rollHost} disabled=${rolling} class="text-[10px] text-emerald-600 hover:text-emerald-300 disabled:opacity-50" title="re-roll this host to the latest build (0-downtime)">${rolling ? '… rolling' : '✓ current'}</button>`
            : null)}
      </div>

      <div class="mt-2 space-y-1.5 text-[11px]">
        <div>
          <div class="flex justify-between text-zinc-500"><span><${Cpu} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>cpu sold</span><span class="tabular-nums">${h.cpuAllocated}/${h.cpuTotal}</span></div>
          <div class="h-1 mt-1 bg-zinc-900"><div class="h-full bg-zinc-400" style=${{width:`${cpuPct}%`}}/></div>
        </div>
        ${realPct != null && html`
        <div>
          <div class="flex justify-between text-zinc-500"><span><${Gauge} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>cpu real</span><span class="tabular-nums">${realPct.toFixed(0)}%${stealPct >= 5 ? ` · ${stealPct.toFixed(0)}% steal` : ''}</span></div>
          <div class="h-1 mt-1 bg-zinc-900 flex"><div class=${`h-full ${realPct >= 85 ? 'bg-red-500' : realPct >= 60 ? 'bg-amber-500' : 'bg-emerald-500'}`} style=${{width:`${Math.max(0, realPct - stealPct)}%`}}/>${stealPct >= 1 && html`<div class="h-full bg-zinc-500" style=${{width:`${stealPct}%`}} title="hypervisor steal"/>`}</div>
        </div>`}
        <div>
          <div class="flex justify-between text-zinc-500"><span><${MemoryStick} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>ram sold</span><span class="tabular-nums">${(h.ramAllocatedMb/1024).toFixed(1)}/${(h.ramTotalMb/1024).toFixed(1)}g</span></div>
          <div class="h-1 mt-1 bg-zinc-900"><div class="h-full bg-emerald-500" style=${{width:`${ramPct}%`}}/></div>
        </div>
        ${/* MEASURED memory, the twin of "cpu real" above. Until this shipped the
              card showed sold RAM and nothing else, so a host the scheduler was
              refusing on memory looked identical to an idle one. Absent (agent
              not yet rolled) hides the row rather than drawing a 0% bar. The
              85/60 bands mirror the cpu bar above and are a WARNING, not the
              refuse line — this card has no threshold plumbed to it; the
              capacity tab is the one that draws the live gate. */
          realMem != null && html`
        <div>
          <div class="flex justify-between text-zinc-500"><span><${MemoryStick} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>ram real</span><span class="tabular-nums">${realMem.toFixed(0)}%</span></div>
          <div class="h-1 mt-1 bg-zinc-900"><div class=${`h-full ${realMem >= 85 ? 'bg-red-500' : realMem >= 60 ? 'bg-amber-500' : 'bg-emerald-500'}`} style=${{width:`${realMem}%`}}/></div>
        </div>`}
      </div>

      <div class="mt-3 flex items-center justify-between gap-2">
        <span class="text-[10px] text-zinc-600">${ageStr(h.lastHeartbeat)} ago</span>
        <div class="flex items-center gap-0.5">
          <${HostActions} host=${h} token=${token} onAction=${onAction} />
          <${IconBtn} icon=${HardDrive} label=${showStorage ? 'hide storage' : 'storage'} onClick=${() => setShowStorage(v => !v)} />
        </div>
      </div>
      ${showStorage && html`<${HostStoragePanel} host=${h} />`}
    <//>`;
};

const DatacenterHeading = ({ group }) => html`
  <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 px-3 py-3 border-b border-zinc-800 bg-zinc-950/30">
    <div class="flex items-center gap-2.5 min-w-0">
      <${Server} className="w-3.5 h-3.5 text-zinc-500 shrink-0" strokeWidth=${1.5} />
      <div>
        <h3 class="text-xs text-zinc-200 font-medium">${group.datacenter}</h3>
        <div class="text-[10px] text-zinc-500 mt-0.5">datacenter · region ${group.region}</div>
      </div>
    </div>
    <div class="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-zinc-500 tabular-nums">
      <span><span class="text-zinc-300">${group.hosts.length}</span> host${group.hosts.length === 1 ? '' : 's'} · <span class=${group.ready === group.hosts.length ? 'text-emerald-500' : 'text-amber-400'}>${group.ready} ready</span></span>
      <span>RAM sold <span class="text-zinc-300">${(group.ramAllocatedMb / 1024).toFixed(0)} / ${(group.ramTotalMb / 1024).toFixed(0)} GiB</span></span>
      <span>CPU sold <span class="text-zinc-300">${group.cpuAllocated} / ${group.cpuTotal}</span></span>
    </div>
  </div>`;

// regionHosts: the unfiltered fleet. The roll bar rolls a whole region on the
// server whatever pool tab is showing, so its count must cover every pool.
const HostsView = ({ hosts, regionHosts = hosts, token, onAction, sourceVersion, hostSourceVersions }) => {
  if (!hosts?.length) return html`<div class="p-6 text-center text-xs text-zinc-500">No hosts.</div>`;
  // "Current" = the agent build the CP actually serves (PT_SOURCE_VERSION), NOT
  // the fleet's most common version.
  //
  // The old majority vote inverted the moment stale hosts outnumbered fresh
  // ones: on 2026-08-05 two hosts 11 commits behind outvoted the one host on
  // main, so the ONLY up-to-date machine was the one flagged "↑ update" — and
  // the two that genuinely needed rolling looked current. Popularity is not
  // recency. Fall back to the vote only if an older CP reports no source
  // version, so the badge degrades rather than disappearing mid-deploy.
  // A host is CURRENT if its build is any of the shas that ship identical host
  // binaries for this tree — [last host-touching commit .. HEAD], published by
  // deploy-bundle.sh. Comparing to sourceVersion alone flagged the whole fleet
  // after every CP-only deploy, which is the same cry-wolf failure as the
  // majority vote this replaced.
  const currentSet = Array.isArray(hostSourceVersions) ? hostSourceVersions.filter(Boolean) : [];
  let newest = sourceVersion || '';
  if (!newest) {
    const vc = {};
    hosts.forEach(h => { if (h.agentVersion) vc[h.agentVersion] = (vc[h.agentVersion] || 0) + 1; });
    newest = Object.entries(vc).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  }
  const groups = groupHostsByDatacenter(hosts);
  return html`<div class="divide-y divide-zinc-800">
    ${groups.map((group, i) => html`<${React.Fragment} key=${group.key}>
      ${(i === 0 || groups[i - 1].region !== group.region) && html`<${RegionRollBar}
        region=${group.region} hosts=${regionHosts.filter((h) => (h.publicRegion || h.region || 'unassigned') === group.region)}
        newest=${newest} currentSet=${currentSet} onAction=${onAction} />`}
      <section aria-label=${`Datacenter ${group.datacenter} · ${group.region}`}>
        <${DatacenterHeading} group=${group} />
        ${group.hosts.length <= 12 ? html`
          <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 p-2">
            ${group.hosts.map(h => html`<${HostCard} key=${h.id} h=${h} token=${token} onAction=${onAction} newest=${h.controlPlaneSourceVersion ?? newest} currentSet=${h.hostSourceVersions ?? currentSet} />`)}
          </div>` : html`<${HostsTable} hosts=${group.hosts} token=${token} onAction=${onAction} />`}
      </section>
    <//>`)}
  </div>`;
};

// Table view for high-host-count clusters. Same data as the card view but
// the storage panel lives in a per-row expander rather than always-visible.
const HostsTable = ({ hosts, token, onAction }) => {
  const [openId, setOpenId] = useState(null);
  return html`
    <div class="table-scroll">
    <table class="w-full text-xs data-table">
      <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
        <th></th>
        <th>id</th><th>zone · family</th><th>state</th>
        <th>cpu</th><th>ram</th><th>disk</th><th>heartbeat</th><th>agent</th><th></th>
      </tr></thead>
      <tbody class="divide-y divide-zinc-900">${hosts.map(h => html`
        <${React.Fragment} key=${h.id}>
          <tr>
            <td>
              <button class="text-zinc-500 hover:text-zinc-200" onClick=${() => setOpenId(openId === h.id ? null : h.id)}>
                <${ChevronRight} className=${`w-3.5 h-3.5 transition-transform ${openId === h.id ? 'rotate-90' : ''}`} strokeWidth=${1.5}/>
              </button>
            </td>
            <td class="text-zinc-300">${h.id.slice(0, 24)}</td>
            <td class="text-zinc-400">${[h.zone && h.zone !== h.region ? h.zone : null, h.family].filter(Boolean).join(' · ') || '—'}</td>
            <td><${Badge} state=${h.state} /></td>
            <td class="tabular-nums">${h.cpuAllocated}/${h.cpuTotal}</td>
            <td class="tabular-nums">${(h.ramAllocatedMb/1024).toFixed(1)}/${(h.ramTotalMb/1024).toFixed(1)}g</td>
            <td class="tabular-nums">${h.diskAllocatedGb}/${h.diskTotalGb}g</td>
            <td class="text-zinc-500">${ageStr(h.lastHeartbeat)}</td>
            <td class="text-zinc-600 font-mono">${h.agentVersion || ''}</td>
            <td><${HostActions} host=${h} token=${token} onAction=${onAction} /></td>
          </tr>
          ${openId === h.id && html`
            <tr class="bg-zinc-950/30">
              <td></td>
              <td colSpan="9" class="pb-3"><${HostStoragePanel} host=${h} /></td>
            </tr>`}
        <//>`)}</tbody></table></div>`;
};

// ── SANDBOXES ────────────────────────────────────────────────────────────
const SandboxRow = ({ s, token, onAction, onShell }) => {
  const [busy, setBusy] = useState(null);
  const do_ = async (op, opts = {}) => {
    if (opts.confirm && !(await uiConfirm({
      title: `${op.charAt(0).toUpperCase() + op.slice(1)} this compute unit?`,
      subtitle: s.id,
      confirmLabel: op.charAt(0).toUpperCase() + op.slice(1),
      tone: op === 'delete' ? 'danger' : 'success',
    }))) return;
    setBusy(op);
    let path = `/v1/sandboxes/${s.id}`, method = 'POST';
    if (op === 'delete') method = 'DELETE';
    else if (op !== 'snapshot') path += '/' + op;
    else path += '/snapshot';
    try {
      const r = await apiFetch(path, token, { method });
      if (!r.ok) await uiAlert({ title: `${op} failed`, subtitle: s.id, body: `${r.status} ${await r.text()}`, tone: 'danger' });
    } finally { setBusy(null); onAction?.(); }
  };
  const canShell = s.state === 'running' && s.internalIp;
  return html`
    <tr class="border-b border-zinc-900">
      <td class="py-1.5 px-3 text-zinc-300">${s.id.slice(0, 28)}</td>
      <td class="text-zinc-500">${s.orgId.slice(0, 12)}</td>
      <td><${Badge} state=${s.state} /></td>
      <td class="text-zinc-300 tabular-nums text-[11px]">${s.cpu}c·${(s.ramMb/1024).toFixed(1)}g${s.gpus?`·${s.gpus}gpu`:''}</td>
      <td class="text-violet-300 font-mono text-[11px]" title="the Worker this cell boots from (runtime cell)">${s.worker || '—'}</td>
      <td class="text-zinc-300 text-[11px]">${s.internalIp || '—'}</td>
      <td class="text-zinc-500 text-[11px]">${ageStr(s.createdAt)}</td>
      <td class="px-3">
        <div class="flex items-center gap-0.5 justify-end">
          <${IconBtn} icon=${TerminalIcon} label=${canShell ? 'open shell' : 'shell needs running compute unit + ip'} disabled=${!canShell} tone="primary" onClick=${() => onShell?.(s)} />
          ${s.state === 'running' && html`
            <${IconBtn} key="pause" icon=${Pause}  label="pause"    loading=${busy === 'pause'}    onClick=${() => do_('pause')} />
            <${IconBtn} key="snapshot" icon=${Camera} label="snapshot" loading=${busy === 'snapshot'} onClick=${() => do_('snapshot')} />
            <${IconBtn} key="fork" icon=${GitFork} label="fork"    loading=${busy === 'fork'}     tone="primary" onClick=${() => do_('fork')} />
          `}
          ${s.state === 'stopped' && html`
            <${IconBtn} key="resume" icon=${Play}    label="resume"  loading=${busy === 'resume'}  tone="success" onClick=${() => do_('resume')} />
            <${IconBtn} key="archive" icon=${Archive} label="archive" loading=${busy === 'archive'} onClick=${() => do_('archive')} />
          `}
          ${s.state === 'archived' && html`
            <${IconBtn} icon=${Play} label="unarchive" loading=${busy === 'start'} tone="success" onClick=${() => do_('start')} />
          `}
          <${IconBtn} icon=${Trash2} label="delete" tone="danger" loading=${busy === 'delete'} onClick=${() => do_('delete', {confirm: true})} />
        </div>
      </td>
    </tr>`;
};

const SandboxesView = ({ data, token, onAction, onShell, onCreate }) => {
  const [filter, setFilter] = useState('all');
  const list = data?.sandboxes || [];
  const filtered = filter === 'all' ? list : list.filter(s => s.state === filter);
  const counts = useMemo(() => list.reduce((a, s) => { a[s.state] = (a[s.state] || 0) + 1; return a; }, {}), [list]);
  const filters = ['all', 'running', 'stopped', 'archived', 'provisioning', 'failed-start'];

  return html`
    <div>
      <div class="flex flex-wrap items-center gap-2 p-3 border-b border-zinc-800">
        <div class="flex items-center gap-1 flex-wrap">
          ${filters.map(f => html`
            <button key=${f} onClick=${() => setFilter(f)}
              class=${`px-2 py-1 text-[11px] border transition ${filter===f ? 'border-zinc-300/60 bg-zinc-100/10 text-zinc-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'}`}>
              ${f}${f !== 'all' && counts[f] !== undefined ? html`<span class="ml-1 text-zinc-500">${counts[f]}</span>` : ''}
            </button>`)}
        </div>
        <div class="flex-1"></div>
      </div>
      ${filtered.length === 0
        ? html`<div class="p-8 text-center text-xs text-zinc-500">${list.length === 0 ? 'no compute units yet. click "new compute unit" or POST /v1/sandboxes.' : `nothing in '${filter}' state.`}</div>`
        : html`
          <div class="table-scroll">
            <table class="w-full text-xs data-table">
              <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                <th>id</th><th>org</th><th>state</th><th>spec</th><th>worker</th><th>ip</th><th>age</th><th class="text-right">actions</th>
              </tr></thead>
              <tbody class="divide-y divide-zinc-900">${filtered.map(s => html`<${SandboxRow} key=${s.id} s=${s} token=${token} onAction=${onAction} onShell=${onShell} />`)}</tbody>
            </table>
          </div>`}
    </div>`;
};

// ── NEW SANDBOX modal ────────────────────────────────────────────────────
// Thin adapter — the form itself lives in the shared module so the user
// dashboard and operator panel render identical UI from one source. Here
// we only adapt the call shape (apiFetch + cookie auth → apiPost) and
// load the regions list the modal needs.
const NewSandboxModal = ({ token, templates, onClose, onCreated }) => {
  const [regions, setRegions] = useState([]);
  useEffect(() => {
    apiFetch('/v1/regions', token).then(r => r.ok ? r.json() : []).then(setRegions).catch(() => {});
  }, [token]);

  // The shared modal expects `apiPost(path, body) => json`. On non-2xx
  // we surface the server's `error` field (the canonical shape for our
  // 4xx responses) so the modal's inline error reads "size_mb exceeds
  // per-org cap of 8192 MB" instead of the raw response body string.
  const apiPost = async (path, body) => {
    const r = await apiFetch(path, token, { method: 'POST', body: JSON.stringify(body) });
    let j;
    try { j = await r.json(); } catch { j = null; }
    if (!r.ok) throw new Error(j?.error ?? `${r.status}`);
    return j;
  };

  // React.createElement directly instead of htm template literals — the
  // shared module is built with createElement, so passing it through htm
  // would add a hop for nothing.
  return React.createElement(SpawnSandboxModal, {
    open: true,
    onClose,
    onCreated,
    apiPost,
    templates,
    regions,
    gpuEnabled: true,  // admins can request GPU on any spawn (backend gates)
  });
};

// ── TEMPLATES ────────────────────────────────────────────────────────────
const NewTemplateModal = ({ token, onClose, onCreated }) => {
  const [name, setName] = useState('');
  const [image, setImage] = useState('ubuntu:22.04');
  const [entrypoint, setEntrypoint] = useState('');
  const [cpu, setCpu] = useState(1);
  const [ram, setRam] = useState(512);
  const [disk, setDisk] = useState(2);
  const [sizeMb, setSizeMb] = useState(1024);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    const r = await apiFetch('/v1/templates/from-image', token, {
      method: 'POST',
      body: JSON.stringify({
        name, image,
        entrypoint: entrypoint || undefined,
        default_cpu: cpu, default_ram_mb: ram, default_disk_gb: disk,
        size_mb: sizeMb,
      }),
    });
    const j = await r.json();
    setBusy(false);
    if (!r.ok) { setErr(j.error || `${r.status}`); return; }
    onCreated?.(j); onClose();
  };
  return html`
    <${Modal} title="new template (from docker image)" onClose=${onClose} wide=${true}>
      <form onSubmit=${submit}>
        <${Field} label="template name" hint="lowercase, e.g. pt-python — used in client SDKs to reference this template">
          <${Input} required value=${name} onInput=${(e) => setName(e.target.value)} placeholder="pt-python" />
        <//>
        <${Field} label="docker image" hint='must include a pinned tag (e.g. "ubuntu:22.04") or a digest (e.g. "@sha256:..."). ":latest" is rejected'>
          <${Input} required value=${image} onInput=${(e) => setImage(e.target.value)} placeholder="ubuntu:22.04 · python:3.13-slim · postgres:16-alpine" />
        <//>
        <${Field} label="entrypoint (optional)" hint='shell command to run as the user app inside the compute unit. defaults to "sleep infinity" if omitted; for postgres/redis images this auto-discovers from CMD/ENTRYPOINT'>
          <${Input} value=${entrypoint} onInput=${(e) => setEntrypoint(e.target.value)} placeholder="sleep infinity" />
        <//>
        <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1 mt-4">resources</div>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-1">
          <${Field} label="cpu"><${NumberField} min="1" max="16" value=${cpu} onChange=${(e) => setCpu(+e.target.value)} /><//>
          <${Field} label="ram (mb)"><${NumberField} min="128" step="128" value=${ram} onChange=${(e) => setRam(+e.target.value)} /><//>
          <${Field} label="disk (gb)"><${NumberField} min="1" max="100" value=${disk} onChange=${(e) => setDisk(+e.target.value)} /><//>
          <${Field} label="rootfs build size (mb)" hint="how big the ext4 we mkfs is"><${NumberField} min="128" step="128" value=${sizeMb} onChange=${(e) => setSizeMb(+e.target.value)} /><//>
        </div>
        <p class="text-[10px] text-zinc-600 mt-2 mb-3">
          we'll <span class="text-zinc-400">podman pull</span> the image on a healthy host, extract the rootfs, inject our in-vm agent + kernel modules, and register the template. Build runs async — the templates tab will flip from "building" to "ready" (or "failed" with logs).
        </p>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
        <div class="flex gap-2 justify-end">
          <${Btn} variant="ghost" onClick=${onClose} type="button">cancel<//>
          <${Btn} variant="primary" type="submit" disabled=${busy}>${busy ? html`<${Spinner} /><span class="ml-2">queueing build…</span>` : 'build →'}<//>
        </div>
      </form>
    <//>`;
};

// ── ADD HOST · BOOTSTRAP TOKEN ──────────────────────────────────────────
// Mints a single-use htok_… token + shows the install command an operator
// runs on a fresh Ubuntu bare-metal box. The box self-registers via the
// token and shows up in the hosts grid within ~5 s. Mirrors the dashboard's
// AddHostModal — same backend.
// The pools a new host can join from here. 'general' is the default and is
// what the API assumes when no pool is sent.
const HOST_POOLS = ['general', 'fast'];
const NewHostModal = ({ token, onClose, onMinted }) => {
  const [label, setLabel] = useState('');
  const [region, setRegion] = useState('');
  const [pool, setPool] = useState('general');
  const [ttl, setTtl] = useState(3600);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [minted, setMinted] = useState(null);
  const submit = async (e) => {
    e?.preventDefault?.(); setBusy(true); setErr('');
    const body = { ttl_seconds: +ttl };
    if (label.trim())  body.label  = label.trim();
    if (region.trim()) body.region = region.trim();
    if (pool !== 'general') body.pool = pool;
    const r = await apiFetch('/v1/admin/hosts/bootstrap-tokens', token, { method: 'POST', body: JSON.stringify(body) });
    const j = await r.json(); setBusy(false);
    if (!r.ok) { setErr(j.error || `${r.status}`); return; }
    setMinted(j);
  };
  const copy = (s) => navigator.clipboard?.writeText(s);
  if (minted) return html`
    <${Modal} title="bootstrap token · run on the new host" onClose=${() => { onMinted?.(); }} wide=${true}>
      <div class="text-[11px] text-amber-300/80 bg-amber-950/30 border border-amber-900/60 p-2 mb-3">
        ⚠ copy this now — token plaintext is shown once. closing forfeits it.
      </div>
      <${Field} label="install command (paste on the new box as root)">
        <div class="relative">
          <textarea readonly class="w-full bg-zinc-950 border border-zinc-800 text-zinc-200 text-[11px] font-mono p-2 h-24 resize-none" onClick=${(e) => e.target.select()}>${minted.install_command}</textarea>
          <button onClick=${() => copy(minted.install_command)} class="absolute top-1 right-1 text-[10px] text-zinc-400 hover:text-zinc-100 bg-zinc-900 px-2 py-0.5 border border-zinc-800">copy</button>
        </div>
      <//>
      ${minted.pool && minted.pool !== 'general' && html`<div class="text-[11px] text-violet-300 mb-2">this host joins the dedicated pool <span class="font-mono">${minted.pool}</span> on its first register.</div>`}
      <div class="text-[10px] text-zinc-500 mb-3">
        bootstrap token: <span class="text-zinc-300 font-mono">${minted.token_returned_once}</span> ·
        expires ${new Date(minted.expires_at).toLocaleString()}.
        the installer clones the repo, runs <span class="text-zinc-400">infra/01-bootstrap.sh</span> +
        <span class="text-zinc-400">03-network.sh</span> + <span class="text-zinc-400">ch/install.sh</span>,
        builds the host-agent, writes <span class="text-zinc-400">/etc/platinum/host.env</span>, starts systemd.
      </div>
      <div class="flex justify-end">
        <${Btn} variant="primary" onClick=${() => onMinted?.()}>done<//>
      </div>
    <//>`;
  return html`
    <${Modal} title="add host · mint bootstrap token" onClose=${onClose}>
      <form onSubmit=${submit}>
        <${Field} label="label (optional)" hint="shown in the bootstrap-tokens list">
          <${Input} value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="us-east-1 expansion" />
        <//>
        <${Field} label="region hint (optional)" hint="just a label here; the new host registers with its own region from infra/01-bootstrap.sh">
          <${Input} value=${region} onInput=${(e) => setRegion(e.target.value)} placeholder="eu-west" />
        <//>
        <${Field} label="host pool" hint="general = the shared fleet. fast is a DEDICATED pool: only sandboxes created with that pool land on this host">
          <${Select} value=${pool} onChange=${(e) => setPool(e.target.value)}>
            ${HOST_POOLS.map((p) => html`<option key=${p} value=${p}>${p}<//>`)}
          <//>
        <//>
        <${Field} label="token lifetime (seconds, 60–86400)">
          <${NumberField} min="60" max="86400" value=${ttl} onChange=${(e) => setTtl(+e.target.value)} />
        <//>
        <p class="text-[10px] text-zinc-600 mt-2 mb-3">
          single-use. mint → copy install command → run on new box as root. host self-registers.
        </p>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
        <div class="flex gap-2 justify-end">
          <${Btn} variant="ghost" onClick=${onClose} type="button">cancel<//>
          <${Btn} variant="primary" type="submit" disabled=${busy}>${busy ? html`<${Spinner} /><span class="ml-2">minting…</span>` : 'mint token'}<//>
        </div>
      </form>
    <//>`;
};

// ── BUY SCALEWAY HOST ────────────────────────────────────────────────────
// Stub UI that hits the planned endpoint. Backend currently returns 501 +
// the design doc reference (docs/SCALEWAY-INTEGRATION.md). Once the backend
// lands, this form is already wired.
const ScalewayProvisionModal = ({ token, onClose }) => {
  const [zone, setZone] = useState('fr-par-2');
  const [commercialType, setCt] = useState('EM-B130E-NVMe-64G');
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [resp, setResp] = useState(null);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    const r = await apiFetch('/v1/admin/hosts/providers/scaleway/provision', token, {
      method: 'POST',
      body: JSON.stringify({ zone, commercial_type: commercialType, scaleway_api_key: key, label: label || undefined }),
    });
    const j = await r.json(); setBusy(false);
    if (r.status === 501) { setResp(j); return; }
    if (!r.ok) { setErr(j.error || `${r.status}`); return; }
    setResp(j);
  };
  return html`
    <${Modal} title="provision scaleway bare-metal host" onClose=${onClose} wide=${true}>
      <form onSubmit=${submit}>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
          <${Field} label="zone">
            <${PlatinumSelect} value=${zone} onChange=${(e) => setZone(e.target.value)} className="w-full bg-zinc-950 border border-zinc-800 px-2 py-1 text-xs">
              ${['fr-par-1','fr-par-2','fr-par-3','nl-ams-1','nl-ams-2','pl-waw-1','pl-waw-2','pl-waw-3'].map(z => html`<option key=${z} value=${z}>${z}</option>`)}
            <//>
          <//>
          <${Field} label="commercial_type" hint="scaleway offer name">
            <${Input} value=${commercialType} onInput=${(e) => setCt(e.target.value)} placeholder="EM-B130E-NVMe-64G" />
          <//>
        </div>
        <${Field} label="scaleway secret_key (SCW_SECRET_KEY)" hint="we encrypt this at rest with the CP signing key">
          <${Input} type="password" value=${key} onInput=${(e) => setKey(e.target.value)} placeholder="••••••••-••••-••••-••••-••••••••••••" />
        <//>
        <${Field} label="label (optional)">
          <${Input} value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="us-east-1 expansion" />
        <//>
        <p class="text-[10px] text-zinc-600 mt-2 mb-3">
          flow: cp encrypts your scaleway key per-org · POST baremetal/v1/zones/&lt;zone&gt;/servers
          with cloud-init that runs /install.sh + a freshly-minted bootstrap token ·
          polls until status=ready (~3–8 min) · host self-registers.
          full design in <span class="text-zinc-400">docs/SCALEWAY-INTEGRATION.md</span>.
        </p>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
        ${resp && html`
          <div class="border border-amber-900/60 bg-amber-950/20 text-amber-200 text-[11px] p-2 mb-3">
            <div class="font-medium mb-1">${resp.error || 'response'}</div>
            <pre class="font-mono text-[10px] whitespace-pre-wrap text-amber-300/80">${JSON.stringify(resp.planned_shape || resp, null, 2)}</pre>
            ${resp.flow && html`<div class="text-[10px] text-zinc-400 mt-2">flow: ${resp.flow.join(' → ')}</div>`}
          </div>`}
        <div class="flex gap-2 justify-end">
          <${Btn} variant="ghost" onClick=${onClose} type="button">close<//>
          <${Btn} variant="primary" type="submit" disabled=${busy || !key}>${busy ? html`<${Spinner} /><span class="ml-2">provisioning…</span>` : 'provision →'}<//>
        </div>
      </form>
    <//>`;
};

// ── HOSTS TAB WRAPPER (adds the action buttons over HostsView) ──────────
const HostsTab = ({ hosts, token, onAddHost, onScaleway, sourceVersion, hostSourceVersions }) => {
  const [toast, setToast] = useState(null);
  const [rebalancing, setRebalancing] = useState(false);
  // Dedicated pools (e.g. fast) get their own tab so they are never read as
  // part of the shared fleet. 'general' first, then the rest by name.
  const poolOf = (h) => h.pool || 'general';
  const counts = {};
  (hosts || []).forEach((h) => { counts[poolOf(h)] = (counts[poolOf(h)] || 0) + 1; });
  const pools = Object.entries(counts).sort(([a], [b]) => (a === 'general' ? -1 : b === 'general' ? 1 : a.localeCompare(b)));
  const [poolPick, setPool] = useState('general');
  const pool = counts[poolPick] ? poolPick : (pools[0]?.[0] || 'general');
  const shown = pools.length > 1 ? (hosts || []).filter((h) => poolOf(h) === pool) : hosts;
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Level the fleet's disk NOW, instead of waiting for the reconciler's slow
  // continuous pass. The two moments an operator wants this: right after adding
  // a host (it starts empty and would otherwise only receive NEW placements, so
  // it stays empty for as long as the existing sandboxes live), and right after
  // a drain (which piles every evacuated sandbox onto whichever host had the
  // lowest CPU at that moment).
  //
  // Only STOPPED sandboxes with S3 snapshots move, so this is invisible to
  // users — they cold-resume on the new host on next access. Running sandboxes
  // are never touched.
  const rebalance = async () => {
    // Show what WOULD happen before doing anything — the fleet's current disk
    // gradient is the whole basis for the decision, so the operator should see
    // it rather than trust a button.
    const preview = await apiJSON('/v1/admin/rebalance', token, {
      method: 'POST', body: JSON.stringify({ dry_run: true }),
    }).catch(() => null);
    if (!preview) { await uiAlert({ title: 'Rebalance', body: 'could not read fleet state', tone: 'danger' }); return; }

    const lines = (preview.fleet || []).map((h) =>
      `  ${String(h.ip || h.host_id).padEnd(16)} ${String(h.disk_pct).padStart(3)}% disk · ${h.movable_sandboxes} movable${h.cordoned ? ' · CORDONED' : ''}${h.state === 'draining' ? ' · draining' : ''}`).join('\n');
    if (!(await uiConfirm({
      title: 'Rebalance the fleet?',
      subtitle: preview.would_move ? `${preview.would_move}  (spread ${preview.spread_pct}pp)` : `spread ${preview.spread_pct}pp — nothing to do`,
      body: `Moves STOPPED sandboxes from the fullest host to the emptiest. Invisible to users: they cold-resume on the new host on next access. Running sandboxes are never touched.\n\n${lines}`,
      confirmLabel: 'Rebalance now',
    }))) return;

    setRebalancing(true);
    try {
      // force: the operator asked explicitly, so skip the automatic pass's
      // patience (its trigger threshold and cooldown). It does NOT skip safety —
      // the server still refuses an incompatible pair or a target that is not
      // meaningfully emptier.
      const j = await apiJSON('/v1/admin/rebalance', token, {
        method: 'POST', body: JSON.stringify({ force: true }),
      });
      setToast(j.moved ? `rebalance: ${j.reason}` : `rebalance: nothing moved — ${j.reason}`);
    } catch (e) {
      await uiAlert({ title: 'Rebalance failed', body: String(e?.message || e), tone: 'danger' });
    } finally { setRebalancing(false); }
  };

  return html`
    <div>
      <div class="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-zinc-800">
        <div class="text-[11px] text-zinc-500 sm:mr-auto">
          ${hosts?.length || 0} host${(hosts?.length || 0) === 1 ? '' : 's'} ·
          adding capacity: <span class="text-zinc-400">+ add host</span> mints a one-time install token to paste on a fresh bare-metal box;
          <span class="text-zinc-400">buy scaleway</span> provisions one for you.
        </div>
        <${Btn} variant="ghost" onClick=${rebalance} disabled=${rebalancing}>
          ${rebalancing ? 'rebalancing…' : 'rebalance disk'}
        <//>
        <${Btn} variant="ghost"   onClick=${onScaleway}>buy scaleway host<//>
        <${Btn} variant="primary" onClick=${onAddHost}>+ add host<//>
      </div>
      ${toast && html`<div class="border-b border-zinc-700/40 bg-zinc-900/40 px-3 py-1.5 text-[11px] text-zinc-100">${toast}</div>`}
      ${pools.length > 1 && html`
        <div class="flex flex-wrap items-center gap-x-5 gap-y-1 px-3 pt-2.5 border-b border-zinc-800 text-xs" role="tablist" aria-label="Host pool">
          ${pools.map(([p, n]) => html`
            <button key=${p} role="tab" aria-selected=${pool === p} onClick=${() => setPool(p)}
              title=${p === 'general' ? 'the shared fleet: every ordinary sandbox lands here' : `dedicated pool: only sandboxes created with pool '${p}' land here`}
              class=${'pb-2 border-b transition-colors ' + (pool === p ? (p === 'general' ? 'border-emerald-400 text-zinc-100' : 'border-violet-400 text-violet-200') : 'border-transparent text-zinc-500 hover:text-zinc-200')}>
              ${p === 'general' ? 'general' : html`pool ${p}`} <span class="tabular-nums text-zinc-500">${n}</span>
            </button>`)}
          <div class="ml-auto pb-2 text-[10px] text-zinc-500">
            ${pool === 'general' ? 'shared fleet' : html`<span class="text-violet-300">dedicated</span>: only sandboxes created with pool ${pool} land here`}
          </div>
        </div>`}
      <${HostsView} hosts=${shown} regionHosts=${hosts} token=${token} onAction=${setToast} sourceVersion=${sourceVersion} hostSourceVersions=${hostSourceVersions} />
    </div>`;
};

// ── REGIONAL L2 CACHE NODES ─────────────────────────────────────────────
// Cache nodes are deliberately separate from compute hosts: they serve only
// immutable CAS chunks and are never scheduler candidates. S3 remains the
// durable origin, so a disabled, stale, or failed node is a cache miss rather
// than a data-loss event.
const cachePct = (used, capacity) => {
  const u = Number(used || 0), c = Number(capacity || 0);
  return c > 0 && Number.isFinite(u) && Number.isFinite(c)
    ? Math.max(0, Math.min(100, Math.round(u / c * 100)))
    : null;
};
const copyToClipboard = (value) => navigator.clipboard?.writeText(value);
const CACHE_NODE_MAX_GIB = Math.floor(32_000_000_000_000 / 1024 ** 3);

// Hit rate deserves more care than a raw percentage. A REGIONAL cache with
// fewer enrolled hosts than the compute fleet is a strict subset of one
// host's own local cache and structurally can never hit — 0.0% across tens
// of thousands of reads is an expected, designed-in state there, not a
// broken node. So `requests === 0` (nothing observed yet) and `hits === 0`
// with real traffic both read as "unproven" — muted, distinct from a healthy
// non-zero rate, but deliberately NOT styled as an error. Non-zero splits
// low (amber — earning something, room to grow) from healthy (emerald) so a
// genuine regression still stands out.
const cacheHitRate = (hits, misses) => {
  const h = Number(hits || 0), m = Number(misses || 0), requests = h + m;
  const pct = requests > 0 ? (h / requests) * 100 : null;
  const tier = pct === null ? 'none' : pct === 0 ? 'unproven' : pct < 30 ? 'low' : 'healthy';
  return { hits: h, misses: m, requests, pct, tier };
};
const CACHE_HIT_TEXT = { none: 'text-zinc-600', unproven: 'text-zinc-400', low: 'text-amber-400', healthy: 'text-emerald-400' };
const CACHE_HIT_BAR  = { none: 'bg-zinc-700', unproven: 'bg-zinc-500', low: 'bg-amber-500', healthy: 'bg-emerald-500' };

const CacheNodeUpdate = ({ node, token, behind }) => {
  const [receipt, setReceipt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { data: status, err: progressError } = useFetch(
    receipt ? `/v1/admin/cache-nodes/${encodeURIComponent(node.id)}/rolls/${receipt.correlation}` : null,
    token, receipt ? 10000 : 0,
  );
  const update = async () => {
    if (!(await uiConfirm({
      title: 'Update this cache node?', subtitle: node.label,
      body: 'Installs the latest build from this environment’s release branch. Cached data stays on disk. While the service restarts and rebuilds its index, reads may fall back to S3 and resumes may be slower.',
      confirmLabel: 'Update cache node', tone: 'warn',
    }))) return;
    setBusy(true); setError('');
    try {
      const r = await apiFetch(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}/roll`, token, { method: 'POST' });
      const result = await r.json();
      if (!r.ok) {
        if (result.correlation) setReceipt(result); // Unknown dispatch outcome: track before allowing a retry.
        throw new Error(result.error || 'Cache update failed');
      }
      setReceipt(result);
    } catch (e) { setError(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  const running = receipt && status?.state !== 'completed';
  return html`<span class="inline-flex flex-wrap items-center gap-2 text-xs">
    <button class=${behind ? 'badge b-stop disabled:opacity-50' : 'text-[10px] text-emerald-600 hover:text-emerald-300 disabled:opacity-50'} onClick=${update} disabled=${busy || running || node.state !== 'ready'}
      title=${node.state !== 'ready' ? 'Only ready cache nodes can be updated' : behind ? 'Update cache-agent for this environment' : 'Already on a current build; re-install the latest anyway'}>
      ${busy ? 'Starting…' : running ? 'Update in progress…' : behind ? 'Update' : '✓ current'}
    </button>
    ${receipt && html`<a href=${status?.runs_url || receipt.runs_url} target="_blank" rel="noopener noreferrer" class="underline">View deployment</a>`}
    ${status?.state === 'completed' && html`<span role="status">${status.conclusion === 'success' ? 'Deployment succeeded' : `Deployment ${status.conclusion || 'finished without success'}`}</span>`}
    ${(error || progressError) && html`<span role="alert" class="text-red-400">${error || progressError}</span>`}
  </span>`;
};

const CacheNodeActions = ({ node, token, onChanged, onEdit, behind }) => {
  const [busy, setBusy] = useState('');
  const mutate = async (path, opts, success) => {
    setBusy(success);
    try {
      const r = await apiFetch(path, token, opts);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        await uiAlert({ title: 'Cache node action failed', subtitle: node.label, body: j?.error || `${r.status}`, tone: 'danger' });
        return;
      }
      onChanged?.();
    } catch (e) {
      await uiAlert({ title: 'Cache node action failed', subtitle: node.label, body: String(e?.message || e), tone: 'danger' });
    } finally { setBusy(''); }
  };
  const drain = async () => {
    if (!(await uiConfirm({
      title: 'Drain this cache node?', subtitle: node.endpoint,
      body: 'New cache placement will stop using this node. Existing entries remain disposable; compute hosts fall through to another cache node or S3.',
      confirmLabel: 'Drain cache node', tone: 'warn',
    }))) return;
    await mutate(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}`, {
      method: 'PATCH', body: JSON.stringify({ state: 'draining' }),
    }, 'draining');
  };
  const enable = async () => {
    if (!(await uiConfirm({
      title: 'Return this cache node to service?', subtitle: node.endpoint,
      body: 'Only do this after its storage and network checks pass.', confirmLabel: 'Mark ready',
    }))) return;
    await mutate(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}`, {
      method: 'PATCH', body: JSON.stringify({ state: 'ready' }),
    }, 'ready');
  };
  const disable = async () => {
    if (!(await uiConfirm({
      title: 'Disable this cache node?', subtitle: node.endpoint,
      body: 'This revokes the node control-plane credential and removes it from service. Cache data is disposable; durable CAS objects stay in S3.',
      confirmLabel: 'Disable node', tone: 'danger', requireType: 'disable',
    }))) return;
    await mutate(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}/disable`, {
      method: 'POST', body: JSON.stringify({}),
    }, 'disabled');
  };
  const remove = async () => {
    if (!(await uiConfirm({
      title: 'Delete this cache-node record?', subtitle: node.endpoint,
      body: 'This removes the registry record and revokes its control-plane credential. It does not erase disks on the remote server.',
      confirmLabel: 'Delete record', tone: 'danger', requireType: 'delete',
    }))) return;
    await mutate(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}`, { method: 'DELETE' }, 'deleted');
  };
  return html`
    <span class="inline-flex flex-wrap items-center justify-end gap-2">
      <${CacheNodeUpdate} node=${node} token=${token} behind=${behind} />
      ${node.state !== 'disabled' && html`<${IconBtn} icon=${SlidersHorizontal} label="edit cache-node label and placement weight" onClick=${() => onEdit?.(node)} disabled=${!!busy} />`}
      ${node.state === 'draining' && html`<${IconBtn} icon=${Play} label="return cache node to service" tone="success" onClick=${enable} disabled=${!!busy} loading=${busy === 'ready'} />`}
      ${node.state === 'ready' && html`<${IconBtn} icon=${Pause} label="drain cache node" onClick=${drain} disabled=${!!busy} loading=${busy === 'draining'} />`}
      ${node.state !== 'disabled' && html`<${IconBtn} icon=${ShieldOff} label="disable cache node" tone="danger" onClick=${disable} disabled=${!!busy} loading=${busy === 'disabled'} />`}
      <${IconBtn} icon=${Trash2} label="delete cache-node record" tone="danger" onClick=${remove} disabled=${!!busy} loading=${busy === 'deleted'} />
    </span>`;
};

const EditCacheNodeModal = ({ node, token, onClose, onSaved }) => {
  const [label, setLabel] = useState(node.label);
  const [weight, setWeight] = useState(node.weight);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // The raise ceiling the CP will enforce, recomputed from the same numbers it
  // uses: 70% of the node's reported free space plus what the cache already
  // holds. Without a filesystem_available_bytes in the last heartbeat the CP
  // refuses the raise, so the input is not offered at all.
  const currentBytes = Number(node.capacity_bytes) || 0;
  const availBytes = Number(node.metadata?.filesystem_available_bytes);
  const ceilingBytes = Number.isFinite(availBytes)
    ? Math.floor((availBytes + (Number(node.used_bytes) || 0)) * 0.7) : null;
  const minRaiseGiB = Math.floor(currentBytes / 1024 ** 3) + 1;
  const maxRaiseGiB = ceilingBytes === null ? null : Math.floor(ceilingBytes / 1024 ** 3);
  const canRaise = maxRaiseGiB !== null && maxRaiseGiB >= minRaiseGiB;
  const [capacityGiB, setCapacityGiB] = useState('');
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      // The raise goes first: it is the change with a ceiling the box can
      // refuse, and an operator who has to retype a number should not have
      // had the label saved out from under the failed attempt.
      if (canRaise && String(capacityGiB).trim() !== '') {
        const r = await apiFetch(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}/capacity`, token, {
          method: 'POST', body: JSON.stringify({ capacity_bytes: Math.floor(Number(capacityGiB) * 1024 ** 3) }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      }
      const r = await apiFetch(`/v1/admin/cache-nodes/${encodeURIComponent(node.id)}`, token, {
        method: 'PATCH', body: JSON.stringify({ label: label.trim(), weight: Number(weight) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      onSaved?.();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally { setBusy(false); }
  };
  return html`
    <${Modal} title="edit cache-node placement" onClose=${onClose}>
      <form onSubmit=${submit}>
        <${Field} label="label"><${Input} required value=${label} onInput=${(e) => setLabel(e.target.value)} /><//>
        <${Field} label="placement weight" hint="relative capacity/throughput weight; topology changes on the next compute-host discovery refresh">
          <${NumberField} required min="1" max="10000" value=${weight} onChange=${(e) => setWeight(+e.target.value)} />
        <//>
        ${canRaise ? html`
          <${Field} label="raise capacity (GiB)" hint=${`now ${(currentBytes / 1024 ** 3).toFixed(1)} GiB · max ${maxRaiseGiB} GiB (70% of this node's free space). leave blank to keep it. the node picks the new budget up on a heartbeat — nothing is evicted.`}>
            <${NumberField} min=${minRaiseGiB} max=${maxRaiseGiB} step="1" placeholder="unchanged" value=${capacityGiB} onChange=${(e) => setCapacityGiB(e.target.value)} />
          <//>` : html`
          <p class="text-[10px] text-zinc-600 mb-3">Capacity cannot be raised right now: this node has not reported its free space recently enough for the control plane to validate a new budget.</p>`}
        <p class="text-[10px] text-zinc-600 mb-3">Region and endpoint are enrollment attestations and cannot be edited. Capacity can be raised (never lowered) up to 70% of the node's free space.</p>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
        <div class="flex gap-2 justify-end"><${Btn} variant="ghost" type="button" onClick=${onClose}>cancel<//><${Btn} variant="primary" type="submit" disabled=${busy}><${BusyLabel} busy=${busy} idle="save" working="saving…" /><//></div>
      </form>
    <//>`;
};

// Discovery-mode mint: label/region/ttl only. Topology (endpoint + capacity)
// is deliberately NOT collected here — it is bound later at plan approval,
// an audited admin action, from what the box actually reports. A stolen
// enrollment token must never be able to steer an attacker endpoint into
// region topology, because compute hosts background-PUT encoded CAS bytes
// (rootfs + memory dumps) to these endpoints.
const NewCacheNodeModal = ({ token, onClose, onMinted }) => {
  const [label, setLabel] = useState('');
  const [region, setRegion] = useState('fr-par');
  const [ttl, setTtl] = useState(86400);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [minted, setMinted] = useState(null);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      const r = await apiFetch('/v1/admin/cache-nodes/bootstrap-tokens', token, {
        method: 'POST',
        body: JSON.stringify({ label: label.trim(), region: region.trim(), ttl_seconds: Number(ttl) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      setMinted(j);
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };
  // install_command comes back from the CP verbatim — never rebuilt here.
  // Rendering a client-assembled command is exactly the "fill in the flags
  // yourself" footgun this flow replaces.
  if (minted) return html`
    <${Modal} title="cache-node enrollment · token shown once" onClose=${() => onMinted?.()} wide=${true}>
      <div class="text-[11px] text-amber-300/80 bg-amber-950/30 border border-amber-900/60 p-2 mb-3">
        copy this now — token plaintext is shown once. closing forfeits it.
      </div>
      <${Field} label="one-time enrollment token">
        <div class="relative">
          <textarea readOnly spellCheck=${false} value=${minted.token_returned_once} class="w-full bg-zinc-950 border border-zinc-800 text-zinc-200 text-[11px] font-mono p-2 pr-16 h-16 resize-none" onClick=${(e) => e.target.select()} />
          <button type="button" onClick=${() => copyToClipboard(minted.token_returned_once)} class="absolute top-1 right-1 text-[10px] text-zinc-400 hover:text-zinc-100 bg-zinc-900 px-2 py-0.5 border border-zinc-800">copy</button>
        </div>
      <//>
      <${Field} label="install command (paste on the new box as root)" hint="the token is asked for interactively at a hidden prompt — it never lands in argv, an env file, or shell history.">
        <div class="relative">
          <textarea readOnly spellCheck=${false} value=${minted.install_command} class="w-full bg-zinc-950 border border-zinc-800 text-zinc-200 text-[11px] font-mono p-2 pr-16 h-28 resize-none" onClick=${(e) => e.target.select()} />
          <button type="button" onClick=${() => copyToClipboard(minted.install_command)} class="absolute top-1 right-1 text-[10px] text-zinc-400 hover:text-zinc-100 bg-zinc-900 px-2 py-0.5 border border-zinc-800">copy</button>
        </div>
      <//>
      <div class="text-[10px] text-zinc-500 mb-3">
        node <span class="font-mono text-zinc-300">${minted.node_id}</span> · expires ${new Date(minted.expires_at).toLocaleString()} ·
        the box probes its disks and NICs read-only, posts the inventory, and prints "safe to close this terminal" — no disk is touched
        until you pick one in the cache-nodes list below.
      </div>
      <div class="flex justify-end"><${Btn} variant="primary" onClick=${() => onMinted?.()}>done<//></div>
    <//>`;
  return html`
    <${Modal} title="add cache node" onClose=${onClose}>
      <form onSubmit=${submit}>
        <${Field} label="label" hint="operator-facing name">
          <${Input} required value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="par2-sata-cache-01" />
        <//>
        <${Field} label="region" hint="cache lookup stays within this region">
          <${Input} required value=${region} onInput=${(e) => setRegion(e.target.value)} placeholder="fr-par" />
        <//>
        <${Field} label="token lifetime (seconds)" hint="60–604800; single-use">
          <${NumberField} required min="60" max="604800" value=${ttl} onChange=${(e) => setTtl(+e.target.value)} />
        <//>
        <p class="text-[10px] text-zinc-600 mt-1 mb-3">
          the box reports its disks and network interfaces after install. endpoint and capacity are picked from that report, not typed here or on the box.
        </p>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
        <div class="flex gap-2 justify-end">
          <${Btn} variant="ghost" onClick=${onClose} type="button">cancel<//>
          <${Btn} variant="primary" type="submit" disabled=${busy}><${BusyLabel} busy=${busy} idle="mint enrollment token" working="minting…" /><//>
        </div>
      </form>
    <//>`;
};

// ── DISK PICKER · plan approval ──────────────────────────────────────────
// The crux of the flow: this is the ONE place topology (endpoint + capacity
// + which disk) gets bound to a node, and it's an audited admin click, not a
// self-reported field from the box. Every "blocked" reason below is derived
// client-side from the raw inventory the box posted — there is no
// server-computed status field to trust or not trust.
const CACHE_DEFAULT_PORT = 8082;

// The picker's pure decisions — which rows are blocked and why, what the
// confirm dialog states, what the admin types back, what the capacity field is
// prefilled with — live in lib/cache-device.ts so they can be tested without
// rendering this app. Each one mirrors a refusal the control plane makes at
// approval and the box makes again before it formats anything.
const cacheDeviceType = (d) => {
  if (cacheDeviceIsMd(d)) {
    const parents = cacheDeviceMembers(d).map((m) => String(m?.parent_disk || ''));
    const kind = parents.length && parents.every((p) => p.startsWith('nvme')) ? 'nvme' : (d.rotational ? 'hdd' : 'ssd');
    return `md · ${kind}`;
  }
  return d.rotational ? 'hdd' : (String(d.name || '').startsWith('nvme') ? 'nvme' : 'ssd');
};
// What the operator needs to recognise the array by: the disks it is made of.
const cacheDeviceMemberLabel = (d) => {
  const members = cacheDeviceMembers(d);
  if (!members.length) return '—';
  return members.map((m) => `${m?.name || '?'} (${m?.parent_disk || '?'})`).join(', ');
};
// cacheDeviceMemberLines takes fmtBytes rather than importing it, so the lib
// stays free of app helpers.
const cacheDeviceMemberLines = (d) => cacheDeviceMemberLinesWith(d, fmtBytes);
const cacheDeviceContents = (d) => cacheDeviceIsBlank(d)
  ? 'blank — no filesystem'
  : `${d.fstype || d.partition_table} — has data, ${d.mounted_at ? 'mounted' : 'not mounted'}`;

// Exactly one row gets `recommended`: the largest eligible blank
// non-rotational disk. This only removes guesswork on the common case — the
// admin still clicks a row, nothing auto-selects itself.
const cacheRecommendedDevice = (devices) => {
  const candidates = devices.filter((d) => !cacheDeviceBlocked(d) && cacheDeviceIsBlank(d) && !d.rotational);
  if (!candidates.length) return null;
  return candidates.reduce((best, d) => (Number(d.size_bytes) > Number(best.size_bytes) ? d : best), candidates[0]);
};

// Real bare metal never has a blank disk to offer — every disk is a RAID1
// member carrying the OS. "use existing storage" (a directory under an
// already-mounted filesystem) is the path that actually works there, so it's
// the primary option; see contract addendum. 50 GiB free is the floor below
// which a cache node isn't worth standing up.
const CACHE_FS_MIN_AVAIL_BYTES = 50 * 1024 ** 3;
const cacheFsBlocked = (f) => {
  if (f.read_only) return 'read-only';
  if (Number(f.avail_bytes) < CACHE_FS_MIN_AVAIL_BYTES) return 'not enough free space';
  return null;
};
// `data_root` mirrors what the control plane's directory-mode validation
// requires: an absolute dedicated subdirectory under the chosen mount, never
// the mount point itself. Fixed, not typed — nothing else is touched.
const cacheDirDataRoot = (mount) => `${String(mount || '').replace(/\/+$/, '')}/var/platinum/cache-l2`;
const cacheRecommendedFilesystem = (filesystems) => {
  const candidates = filesystems.filter((f) => !cacheFsBlocked(f));
  if (!candidates.length) return null;
  return candidates.reduce((best, f) => (Number(f.avail_bytes) > Number(best.avail_bytes) ? f : best), candidates[0]);
};

const DiskPickerModal = ({ token, tokenId, nodeId, inventory, inventorySourceIp, inventoryReportedAt, onClose, onPlanned }) => {
  const devices = inventory?.devices || [];
  const filesystems = inventory?.filesystems || [];
  const addresses = (inventory?.addresses || []).filter((a) => a.private);
  const recommended = useMemo(() => cacheRecommendedDevice(devices), [inventory]);
  // Recommended only lands on a filesystem when there's no blank disk to
  // recommend instead — see addendum: "recommended goes on the blank disk"
  // when one's eligible, otherwise it goes on the best filesystem.
  const recommendedFs = useMemo(() => (recommended ? null : cacheRecommendedFilesystem(filesystems)), [inventory, recommended]);
  const [selectedId, setSelectedId] = useState(recommended?.by_id || null);
  const selected = devices.find((d) => d.by_id === selectedId) || null;
  const [capacityGiB, setCapacityGiB] = useState(() => recommended ? cacheDeviceCeilingGiB(recommended) : null);
  const [ip, setIp] = useState(() => addresses.find((a) => a.address === inventorySourceIp)?.address || addresses[0]?.address || '');
  const [port, setPort] = useState(CACHE_DEFAULT_PORT);
  const [weight, setWeight] = useState(100);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const [selectedFsMount, setSelectedFsMount] = useState(recommendedFs?.mount || null);
  const selectedFs = filesystems.find((f) => f.mount === selectedFsMount) || null;
  const dataRoot = selectedFs ? cacheDirDataRoot(selectedFs.mount) : '';
  const dirMaxGiB = selectedFs ? Math.floor((Number(selectedFs.avail_bytes) * 0.7) / 1024 ** 3) : null;
  const [dirCapacityGiB, setDirCapacityGiB] = useState(() => recommendedFs ? Math.floor((Number(recommendedFs.avail_bytes) * 0.6) / 1024 ** 3) : null);
  const [dirIp, setDirIp] = useState(() => addresses.find((a) => a.address === inventorySourceIp)?.address || addresses[0]?.address || '');
  const [dirPort, setDirPort] = useState(CACHE_DEFAULT_PORT);
  const [dirWeight, setDirWeight] = useState(100);
  const [dirBusy, setDirBusy] = useState(false);
  const [dirErr, setDirErr] = useState('');

  useEffect(() => {
    if (selected) setCapacityGiB(cacheDeviceCeilingGiB(selected));
  }, [selectedId]);

  useEffect(() => {
    if (selectedFs) setDirCapacityGiB(Math.floor((Number(selectedFs.avail_bytes) * 0.6) / 1024 ** 3));
  }, [selectedFsMount]);

  const ageSec = Math.max(0, Math.round((Date.now() - new Date(inventoryReportedAt).getTime()) / 1000));

  const submitDirectory = async () => {
    if (!selectedFs || !dirIp) return;
    const ok = await uiConfirm({
      title: 'Enrol this cache node?',
      body: `no disk is formatted. the cache lives in a directory on ${selectedFs.mount} and is capped at ${dirCapacityGiB} GiB.\ncache data is disposable; S3 remains authoritative.`,
      confirmLabel: 'Enrol',
      tone: 'success',
    });
    if (!ok) return;
    setDirBusy(true); setDirErr('');
    try {
      const r = await apiFetch(`/v1/admin/cache-nodes/enrollments/${encodeURIComponent(tokenId)}/plan`, token, {
        method: 'POST',
        body: JSON.stringify({
          target_kind: 'directory',
          mount: selectedFs.mount,
          data_root: dataRoot,
          endpoint: `https://${dirIp}:${Number(dirPort)}`,
          capacity_bytes: Math.floor(Number(dirCapacityGiB) * 1024 ** 3),
          weight: Number(dirWeight),
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setDirErr(j?.error || `${r.status}`); return; }
      onPlanned?.();
    } catch (e) {
      setDirErr(String(e?.message || e));
    } finally {
      setDirBusy(false);
    }
  };

  const submit = async () => {
    if (!selected || !ip) return;
    const isMd = cacheDeviceIsMd(selected);
    const memberIds = cacheDeviceMemberIds(selected);
    // What the admin has to type back: the device and its size, both of which
    // are read off this dialog and off the box, and neither of which the
    // control plane supplies on their behalf.
    const confirmPhrase = cacheDeviceConfirmPhrase(selected);
    // Every member enumerated by name, size, parent disk, model and serial —
    // this is the last screen before those disks are erased, and an array id
    // alone does not tell anyone WHICH hardware is about to go.
    const memberDetail = isMd
      ? `\n\nmembers, all of which are erased:\n${cacheDeviceMemberLines(selected).map((l) => `  · ${l}`).join('\n')}`
      : '';
    const ok = await uiConfirm({
      title: isMd ? 'Format this array?' : 'Format this disk?',
      subtitle: isMd
        ? `${selected.name} · ${fmtBytes(Number(selected.size_bytes))} · ${selected.by_id}`
        : `${selected.name} · ${fmtBytes(Number(selected.size_bytes))} · ${selected.model || '—'} · ${selected.serial || selected.wwn}`,
      body: isMd
        ? `mkfs erases everything on ${selected.name} and on every disk it is made of.\ncurrently: ${cacheDeviceSignatureLabel(selected)}.${memberDetail}\n\nthe plan is single-use and pinned to this array's uuid, size and member disks — the box\nrefuses on any drift. cache data is disposable; S3 remains authoritative.`
        : `mkfs erases everything on ${selected.name}.\ncurrently: ${cacheDeviceSignatureLabel(selected)}.\n\nthe plan is single-use and pinned to this disk's serial, wwn and size — the box refuses\non any drift. cache data is disposable; S3 remains authoritative.`,
      confirmLabel: 'Format + enroll',
      tone: 'danger',
      requireType: confirmPhrase,
    });
    if (!ok) return;
    setBusy(true); setErr('');
    try {
      const r = await apiFetch(`/v1/admin/cache-nodes/enrollments/${encodeURIComponent(tokenId)}/plan`, token, {
        method: 'POST',
        body: JSON.stringify({
          device_by_id: selected.by_id,
          device_serial: selected.serial || '',
          device_wwn: selected.wwn || '',
          device_size_bytes: Number(selected.size_bytes),
          device_model: selected.model || '',
          ...(isMd ? { device_members: memberIds } : {}),
          endpoint: `https://${ip}:${Number(port)}`,
          capacity_bytes: Math.floor(Number(capacityGiB) * 1024 ** 3),
          weight: Number(weight),
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      onPlanned?.();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return html`
    <${Modal} title="choose storage · ${nodeId}" onClose=${onClose} wide=${true}>
      <p class="text-[11px] text-zinc-500 mb-3">reported by the box ${ageSec}s ago</p>

      <div class="text-[11px] uppercase tracking-wider text-zinc-300 mb-1.5">use existing storage — nothing is formatted</div>
      <div class="table-scroll mb-1 border border-zinc-800">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>filesystem</th><th>size</th><th>free</th><th>type</th><th>status</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${filesystems.length === 0 && html`<tr><td colSpan="5" class="text-center text-zinc-500 py-4">no filesystems reported</td></tr>`}
            ${filesystems.map((f) => {
              const blocked = cacheFsBlocked(f);
              const isRecommended = !!recommendedFs && f.mount === recommendedFs.mount;
              const isSelected = !!selectedFsMount && selectedFsMount === f.mount;
              return html`
                <tr key=${f.mount}
                  onClick=${() => !blocked && setSelectedFsMount(f.mount)}
                  class=${`${blocked ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer hover:bg-zinc-900/60'} ${isSelected ? 'bg-zinc-900' : ''}`}>
                  <td class="text-zinc-200 font-mono">${f.mount}${f.is_root ? html`<span class="text-zinc-600"> (root)</span>` : ''}</td>
                  <td class="text-zinc-400 tabular-nums">${fmtBytes(Number(f.size_bytes))}</td>
                  <td class="text-zinc-400 tabular-nums">${fmtBytes(Number(f.avail_bytes))}</td>
                  <td class="text-zinc-400">${f.fstype}</td>
                  <td>${isRecommended
                    ? html`<${Badge} state="ready">recommended<//>`
                    : blocked
                      ? html`<${Badge} state="failed">blocked · ${blocked}<//>`
                      : html`<${Badge} state="eligible">eligible<//>`}
                  </td>
                </tr>`;
            })}
          </tbody>
        </table>
      </div>
      <p class="text-[11px] text-zinc-500 mb-3">the cache lives in a directory on this filesystem. no disk is erased. capped at 70% of free space.</p>

      ${selectedFs ? html`
        <${React.Fragment}>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-3">
            <${Field} label="cache budget (GiB)" hint=${`disposable byte limit. max ${dirMaxGiB} GiB (70% of free space on ${selectedFs.mount}).`}>
              <${NumberField} required min="1" max=${dirMaxGiB} step="1" value=${dirCapacityGiB ?? ''} onChange=${(e) => setDirCapacityGiB(+e.target.value)} />
            <//>
            <${Field} label="placement weight" hint="relative capacity/throughput weight">
              <${NumberField} required min="1" max="10000" value=${dirWeight} onChange=${(e) => setDirWeight(+e.target.value)} />
            <//>
          </div>
          <${Field} label="cache directory" hint="created for the cache; nothing else is touched.">
            <${Input} readOnly value=${dataRoot} className="font-mono text-zinc-500 bg-zinc-950/50 cursor-not-allowed" />
          <//>
          <div class="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-x-3">
            <${Field} label="private endpoint" hint="must be reachable from compute hosts. preselected: the address on the fleet's subnet.">
              <${Select} required value=${dirIp} onChange=${(e) => setDirIp(e.target.value)}>
                ${addresses.length === 0 && html`<option value="">no private address reported<//>`}
                ${addresses.map((a) => html`<option key=${a.address} value=${a.address}>${a.address} · ${a.iface}<//>`)}
              <//>
            <//>
            <${Field} label="port">
              <${NumberField} required min="1" max="65535" value=${dirPort} onChange=${(e) => setDirPort(+e.target.value)} style=${{ width: '6rem' }} />
            <//>
          </div>
        <//>` : html`<p class="text-[11px] text-zinc-500 mb-3">select a filesystem above to continue.</p>`}

      <${InlineError} msg=${dirErr} busy=${dirBusy} className="text-red-400 text-[11px] mb-3" />
      <div class="flex gap-2 justify-end mb-5">
        <${Btn} variant="primary" onClick=${submitDirectory} disabled=${dirBusy || !selectedFs || !dirIp}>
          <${BusyLabel} busy=${dirBusy} idle=${selectedFs ? `use ${selectedFs.mount} + enroll →` : 'select a filesystem'} working="enrolling…" />
        <//>
      </div>

      <div class="text-[11px] uppercase tracking-wider text-zinc-600 mb-1.5 pt-3 border-t border-zinc-900">format a whole device</div>
      <p class="text-[11px] text-zinc-500 mb-3">pick the disk or md array that will hold the cache. everything on it is erased. an array's members may share physical disks with the OS — only the block devices the OS actually uses are refused.</p>
      <div class="table-scroll mb-3 border border-zinc-800">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>device</th><th>size</th><th>type</th><th>model / members</th><th>contents</th><th>status</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${devices.length === 0 && html`<tr><td colSpan="6" class="text-center text-zinc-500 py-4">no devices reported</td></tr>`}
            ${devices.map((d) => {
              const blocked = cacheDeviceBlocked(d);
              const isRecommended = !!recommended && d.by_id === recommended.by_id;
              const isSelected = !!selectedId && selectedId === d.by_id;
              return html`
                <tr key=${d.by_id || d.name}
                  title=${cacheDeviceIsMd(d)
                    ? `${d.by_id} · members ${cacheDeviceMemberLabel(d)}`
                    : `serial ${d.serial || '—'} · wwn ${d.wwn || '—'}`}
                  onClick=${() => !blocked && setSelectedId(d.by_id)}
                  class=${`${blocked ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer hover:bg-zinc-900/60'} ${isSelected ? 'bg-zinc-900' : ''}`}>
                  <td class="text-zinc-200 font-mono">${d.name}</td>
                  <td class="text-zinc-400 tabular-nums">${fmtBytes(Number(d.size_bytes))}</td>
                  <td class="text-zinc-400">${cacheDeviceType(d)}</td>
                  <td class="text-zinc-400 truncate max-w-[220px]"
                    title=${cacheDeviceIsMd(d) ? cacheDeviceMemberLabel(d) : d.model}>
                    ${cacheDeviceIsMd(d) ? cacheDeviceMemberLabel(d) : (d.model || '—')}
                  </td>
                  <td class="text-zinc-400">${cacheDeviceContents(d)}</td>
                  <td>${isRecommended
                    ? html`<${Badge} state="ready">recommended<//>`
                    : blocked
                      ? html`<${Badge} state="failed">blocked · ${blocked}<//>`
                      : html`<${Badge} state="eligible">eligible<//>`}
                  </td>
                </tr>`;
            })}
          </tbody>
        </table>
      </div>

      ${selected && !cacheDeviceIsBlank(selected) && html`
        <div class="text-[11px] text-amber-300/80 bg-amber-950/30 border border-amber-900/60 p-2 mb-3">
          ${selected.name} already carries a ${cacheDeviceSignatureLabel(selected)} — this is an earlier enrollment of ours that
          died before it finished, so the box re-adopts the filesystem instead of formatting it again. anything else
          carrying a signature is refused here; clear it on the box with <span class="font-mono">wipefs -a /dev/${selected.name}</span> first.
        </div>`}

      ${selected && cacheDeviceIsMd(selected) && html`
        <div class="text-[11px] text-zinc-400 bg-zinc-900/60 border border-zinc-800 p-2 mb-3">
          ${selected.name} is an md array. the plan pins it by its array uuid, its size, and the ids of the
          devices its members are, so a member swapped between now and the apply is a refusal rather than a
          silent format. every one of these disks is erased:
          <ul class="mt-1.5 font-mono text-zinc-300">
            ${cacheDeviceMemberLines(selected).map((line) => html`<li key=${line}>· ${line}</li>`)}
            ${cacheDeviceMemberLines(selected).length === 0 && html`<li>· no members reported</li>`}
          </ul>
        </div>`}

      ${selected ? html`
        <${React.Fragment}>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-3">
            <${Field} label="cache budget (GiB)" hint=${`disposable byte limit — prefilled to the whole of ${selected.name}, which is the number to accept: the box formats this device for the cache alone, measures the real filesystem after mounting it, and clamps the budget to what mkfs actually left`}>
              <${NumberField} required min="1" max=${CACHE_NODE_MAX_GIB} step="1" value=${capacityGiB ?? ''} onChange=${(e) => setCapacityGiB(+e.target.value)} />
            <//>
            <${Field} label="placement weight" hint="relative capacity/throughput weight">
              <${NumberField} required min="1" max="10000" value=${weight} onChange=${(e) => setWeight(+e.target.value)} />
            <//>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-x-3">
            <${Field} label="private endpoint" hint="must be reachable from compute hosts. preselected: the address on the fleet's subnet.">
              <${Select} required value=${ip} onChange=${(e) => setIp(e.target.value)}>
                ${addresses.length === 0 && html`<option value="">no private address reported<//>`}
                ${addresses.map((a) => html`<option key=${a.address} value=${a.address}>${a.address} · ${a.iface}<//>`)}
              <//>
            <//>
            <${Field} label="port">
              <${NumberField} required min="1" max="65535" value=${port} onChange=${(e) => setPort(+e.target.value)} style=${{ width: '6rem' }} />
            <//>
          </div>
        <//>` : html`<p class="text-[11px] text-zinc-500 mb-3">select an eligible disk above to continue.</p>`}

      <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px] mb-3" />
      <div class="flex gap-2 justify-end">
        <${Btn} variant="danger" onClick=${submit} disabled=${busy || !selected || !ip}>
          <${BusyLabel} busy=${busy} idle=${selected ? `format ${selected.name} + enroll →` : 'select a disk'} working="enrolling…" />
        <//>
      </div>

      <div class="flex gap-2 justify-end mt-3 pt-3 border-t border-zinc-900">
        <${Btn} variant="ghost" onClick=${onClose} type="button">cancel<//>
      </div>
    <//>`;
};

// Pending enrollments (unused, unexpired bootstrap-token rows) are
// synthesized into the same GET /cache-nodes list as registered nodes — see
// contract. A row is pending iff its state is one of these four; registered
// cache_nodes.state values ('ready' | 'draining' | 'disabled') never collide
// with them.
const CACHE_PENDING_STATES = new Set(['awaiting_inventory', 'awaiting_plan', 'installing', 'failed']);

// Card twin of the old pending-enrollment row. Every field the row carried
// survives: label + node id, region, derived state badge, install-stage
// line, journalctl hint while installing, the failed/fingerprint-drift
// detail, the inventory source ip + age, agent version, and the choose-disk
// / re-mint / discard actions. Same "frame" chrome as a registered node's
// card — the badge and body content carry the pending-ness, not a different
// shell.
const PendingCacheNodeCard = ({ row, token, onChanged, onChooseDisk, onRemint }) => {
  const [busy, setBusy] = useState(false);
  const expired = !!row.expires_at && new Date(row.expires_at).getTime() < Date.now();
  const discard = async () => {
    if (!(await uiConfirm({
      title: 'Discard this enrollment token?', subtitle: row.label || row.node_id,
      body: 'Removes the pending row. If the box is still running the installer, its next poll will fail.',
      confirmLabel: 'Discard', tone: 'danger',
    }))) return;
    setBusy(true);
    try {
      const r = await apiFetch(`/v1/admin/cache-nodes/bootstrap-tokens/${encodeURIComponent(row.token_id)}`, token, { method: 'DELETE' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); await uiAlert({ title: 'discard failed', subtitle: row.label || row.node_id, body: j?.error || `${r.status}`, tone: 'danger' }); return; }
      onChanged?.();
    } finally { setBusy(false); }
  };
  // The apply-failure detail field's exact name on the wire isn't nailed down
  // by the contract (no dedicated column — see migration list), so read
  // whichever of these the server actually sends rather than betting on one.
  const detail = row.install_detail || row.detail || row.install_stage || '';
  const fingerprintDrift = row.state === 'failed' && /fingerprint/i.test(detail);
  return html`
    <${Frame} key=${row.token_id || row.id} className="bg-black/[0.02] p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs text-zinc-200 truncate" title=${row.label}>${row.label || '—'}</div>
          <div class="text-[9px] text-zinc-600 font-mono truncate" title=${row.node_id}>${row.node_id}</div>
        </div>
        <${Badge} state=${row.state}>${String(row.state).replace(/_/g, ' ')}<//>
      </div>
      <div class="mt-1 text-[10px] text-zinc-500">${row.region}</div>

      ${row.install_stage && html`<div class="text-[10px] text-cyan-300 mt-2 font-mono">→ ${row.install_stage}</div>`}
      ${row.state === 'installing' && html`<div class="text-[9px] text-zinc-600 mt-0.5">stuck? on the box: <span class="font-mono text-zinc-500">journalctl -u platinum-cache-enroll -f</span></div>`}
      ${row.state === 'failed' && html`
        <div class="text-[10px] text-red-400/90 mt-2 border border-red-900/50 bg-red-950/30 px-1.5 py-1">
          ${fingerprintDrift
            ? 'device fingerprint changed since the plan was approved — the box refused to format it. re-run the installer on the box to post a fresh inventory, then choose a disk again.'
            : (detail || 'the box reported a failed apply.')}
        </div>`}

      <div class="mt-2 space-y-1 text-[11px] text-zinc-500">
        <div title=${row.inventory_reported_at || ''}>
          ${row.inventory_source_ip
            ? html`source <span class="font-mono text-zinc-300">${row.inventory_source_ip}</span> · ${ageStr(row.inventory_reported_at)} ago`
            : 'no inventory reported yet'}
        </div>
        <div>agent <span class="font-mono text-zinc-300">${row.inventory?.agent_version || '—'}</span></div>
        ${expired && html`<div class="text-amber-400/90">enrollment token expired</div>`}
      </div>

      <div class="mt-3 flex items-center justify-end gap-1.5">
        ${row.state === 'awaiting_plan' && html`<${Btn} variant="primary" size="sm" onClick=${() => onChooseDisk?.(row)}>choose disk<//>`}
        ${expired && html`<${Btn} variant="subtle" size="sm" onClick=${onRemint}>re-mint<//>`}
        <${IconBtn} icon=${Trash2} label="discard enrollment token" tone="danger" loading=${busy} onClick=${discard} />
      </div>
    <//>`;
};

// A node's FAULT, which is not the same question as its freshness badge.
//
// The freshness badge answers "did this node beat in the last 30 seconds",
// which goes amber during any restart — normal, and not worth an operator's
// attention. A fault is the node telling us something is wrong that will not
// fix itself: its storage guard could not re-prove the filesystem, its disk
// turned unhealthy, it refused to serve a budget its disk cannot hold, or it
// is running a smaller object index than it was configured for. Rendering
// both through one badge is how "briefly restarting" and "its array did not
// reassemble" came to look identical.
//
// The control plane decides which one applies (cacheNodeFault); this is only
// the wording and the colour.
const CACHE_FAULT = {
  stale: { label: 'no heartbeat', tone: 'red', hint: 'this node has been silent for over five minutes — it is out of host topology and serving nothing' },
  storage_guard: { label: 'storage guard', tone: 'red', hint: 'the node could not re-prove its data filesystem after a boot' },
  disk: { label: 'disk unhealthy', tone: 'red', hint: 'the node reported ENOSPC, EROFS or EIO on its cache filesystem' },
  refusing: { label: 'refusing to serve', tone: 'red', hint: 'the node refused its configured budget: it does not fit the filesystem it was pointed at' },
  index_limited: { label: 'index limited', tone: 'amber', hint: 'the filesystem has too few inodes for the configured object index, so the node lowered it — serving correctly, just smaller' },
};
const CACHE_FAULT_CLASS = {
  red: 'border-red-900/50 bg-red-950/30 text-red-400',
  amber: 'border-amber-900/50 bg-amber-950/30 text-amber-400',
};

// Card twin of HostCard — same frame, same metric-bar language. Every column
// the old wide table carried survives here: label + node id, region,
// endpoint, state, weight, capacity/used (a bar, like host ram/cpu sold),
// hit rate (its own colour tier — see cacheHitRate), errors (a red banner
// the instant it's non-zero, calm grey at 0), heartbeat age, agent version,
// and the same actions cluster.
const CacheNodeCard = ({ node, token, onChanged, onEdit, newest, currentSet }) => {
  // The cache-agent is built from hosts/host-agent, so the host set (every
  // commit since the last hosts/ change) decides "current" here too.
  const behind = isHostBehind({ agentVersion: node.agent_version }, newest, currentSet);
  const pct = cachePct(node.used_bytes, node.capacity_bytes);
  const displayState = node.state === 'ready' && !node.healthy ? 'stale' : node.state;
  const badgeState = node.healthy ? node.state : (node.state === 'ready' ? 'failed' : node.state);
  const { hits, misses, tier: hitTier, pct: hitPct } = cacheHitRate(node.metadata?.hit_count, node.metadata?.miss_count);
  const hitLabel = hitPct === null ? 'no reads yet' : hitTier === 'unproven' ? `${hitPct.toFixed(1)}% · no hits yet` : `${hitPct.toFixed(1)}%`;
  const errors = Number(node.metadata?.error_count || 0);
  const objects = Number(node.metadata?.object_count || 0);
  const evictions = Number(node.metadata?.eviction_count || 0);
  const fault = CACHE_FAULT[node.fault];
  const freeInodes = Number(node.metadata?.filesystem_free_inodes || 0);
  const minFree = Number(node.metadata?.min_free_bytes || 0);
  // Headroom is what this node can still take before its own floor stops it,
  // which is the number that matters and is not the same as free space: the
  // store refuses to spend the last min_free_bytes of the filesystem whatever
  // its budget says.
  const available = Number(node.metadata?.filesystem_available_bytes || 0);
  const headroom = available > 0 ? Math.max(0, available - minFree) : null;
  return html`
    <${Frame} key=${node.id} className="bg-black/[0.02] p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs text-zinc-200 truncate" title=${node.label}>${node.label}</div>
          <div class="text-[9px] text-zinc-600 font-mono truncate" title=${node.id}>${node.id}</div>
        </div>
        <${Badge} state=${badgeState}>${displayState}<//>
      </div>
      <div class="mt-1 text-[10px] text-zinc-500 truncate" title=${node.endpoint}>
        ${node.region} · <span class="font-mono">${node.endpoint}</span>
      </div>
      ${fault && html`
        <div class=${`mt-2 flex items-center gap-1 border px-1.5 py-1 text-[10px] ${CACHE_FAULT_CLASS[fault.tone]}`} title=${fault.hint}>
          <${AlertTriangle} className="w-3 h-3 shrink-0" strokeWidth=${1.5}/>
          <span class="truncate">${fault.label}</span>
          ${node.topology_depooled && html`<span class="ml-auto shrink-0 opacity-80">depooled</span>`}
        </div>`}

      <div class="mt-2 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>agent <span class="font-mono text-zinc-300">${node.agent_version || '—'}</span></span>
        <span>weight <span class="font-mono text-zinc-300">${node.weight}</span></span>
      </div>
      <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>objects <span class="font-mono text-zinc-300 tabular-nums">${objects.toLocaleString()}</span></span>
        <span>evictions <span class="font-mono text-zinc-300 tabular-nums">${evictions.toLocaleString()}</span></span>
      </div>
      <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span title="free bytes minus the floor the node refuses to spend">headroom <span class="font-mono text-zinc-300 tabular-nums">${headroom === null ? '—' : fmtBytes(headroom)}</span></span>
        <span title=${`the node holds back ${minFree ? fmtBytes(minFree) : 'a floor'} of this filesystem whatever its budget says`}>floor <span class="font-mono text-zinc-300 tabular-nums">${minFree ? fmtBytes(minFree) : '—'}</span></span>
      </div>
      <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span title="0 means this filesystem does not account inodes, not that none are left">free inodes <span class="font-mono text-zinc-300 tabular-nums">${freeInodes ? freeInodes.toLocaleString() : '—'}</span></span>
        <span>index <span class="font-mono text-zinc-300 tabular-nums">${node.metadata?.index_limited_by ? String(node.metadata.index_limited_by) : 'configured'}</span></span>
      </div>

      <div class="mt-2 space-y-1.5 text-[11px]">
        <div>
          <div class="flex justify-between text-zinc-500">
            <span><${HardDrive} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>used</span>
            <span class="tabular-nums" title=${`${objects.toLocaleString()} objects · ${evictions.toLocaleString()} evictions`}>
              ${fmtBytes(Number(node.used_bytes))} / ${fmtBytes(Number(node.capacity_bytes))}${pct === null ? '' : ` · ${pct}%`}
            </span>
          </div>
          <div class="h-1 mt-1 bg-zinc-900"><div class="h-full bg-cyan-500" style=${{ width: `${pct ?? 0}%` }}/></div>
        </div>

        <div>
          <div class="flex justify-between text-zinc-500">
            <span><${TrendingUp} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>hit rate</span>
            <span class=${`tabular-nums font-medium ${CACHE_HIT_TEXT[hitTier]}`} title=${`${hits.toLocaleString()} hits · ${misses.toLocaleString()} misses`}>${hitLabel}</span>
          </div>
          <div class="h-1 mt-1 bg-zinc-900"><div class=${`h-full ${CACHE_HIT_BAR[hitTier]}`} style=${{ width: `${hitPct ?? 0}%` }}/></div>
        </div>

        ${errors > 0
          ? html`<div class="flex items-center justify-between gap-2 border border-red-900/50 bg-red-950/30 px-1.5 py-1 text-red-400">
              <span class="flex items-center gap-1"><${AlertTriangle} className="w-3 h-3" strokeWidth=${1.5}/>errors</span>
              <span class="tabular-nums font-semibold">${errors.toLocaleString()}</span>
            </div>`
          : html`<div class="flex justify-between text-zinc-600">
              <span><${AlertTriangle} className="w-3 h-3 inline mr-1" strokeWidth=${1.5}/>errors</span>
              <span class="tabular-nums">0</span>
            </div>`}
      </div>

      <div class="mt-3 flex items-center justify-between gap-2">
        <span class=${`text-[10px] ${node.healthy ? 'text-emerald-500' : 'text-zinc-600'}`} title=${node.last_heartbeat || ''}>
          ${node.last_heartbeat ? `${ageStr(node.last_heartbeat)} ago` : 'never'}
        </span>
        <${CacheNodeActions} node=${node} token=${token} onChanged=${onChanged} onEdit=${onEdit} behind=${behind} />
      </div>
    <//>`;
};

// Loading placeholder matching CacheNodeCard's shape, dimension-matched so
// the grid SETTLES instead of loading-then-jumping (same rule as SkelTable).
const SkelCacheNodeCard = () => html`
  <${Frame} className="bg-black/[0.02] p-3 fade-in">
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0 flex-1"><${SkelLine} w=${120} cls="mb-1" /><${SkelLine} w=${160} cls="opacity-60" /></div>
      <${SkelBadge} />
    </div>
    <div class="mt-3"><${SkelLine} w="100%" cls="opacity-70" /></div>
    <div class="mt-3 space-y-2">
      <${SkelLine} w="100%" /><${SkelLine} w="100%" /><${SkelLine} w="100%" />
    </div>
    <div class="mt-3 flex items-center justify-between">
      <${SkelLine} w=${50} cls="opacity-60" /><${SkelBtns} n=${4} />
    </div>
  <//>`;

// Where compute hosts' CAS chunks were served from over a window, from the
// host-agents' own per-chunk attribution (GET /v1/admin/cache-nodes/tier-stats).
// This is the only place L2 timeouts show up: the cache node never sees a read
// the client abandoned or the circuit breaker skipped, so its error counter
// stays at 0 while those chunks quietly come from S3 instead.
const CAS_TIER_BAR = { l1: 'cas-source-l1', l2: 'cas-source-l2', s3: 'cas-source-s3', trash: 'cas-source-trash' };
const CAS_TIER_SHORT_LABEL = { l1: 'L1', l2: 'L2', s3: 'S3', trash: 'Trash' };
const CAS_TIER_TONE_TEXT = { ok: 'text-zinc-300', warn: 'text-amber-400', bad: 'text-red-400' };
const CasTierBar = ({ shares, compact = false }) => html`
  <div role="img" aria-label=${shares.tiers.map((t) => `${t.label}: ${formatCasTierPct(t.pct)}`).join(', ')}
    class=${`cas-tier-bar flex w-full overflow-hidden bg-zinc-900 ${compact ? 'h-2' : 'h-8'}`}>
    ${shares.tiers.filter((t) => t.count > 0).map((t) => html`
      <div key=${t.key} class=${`cas-tier-segment ${CAS_TIER_BAR[t.key]}`}
           style=${{ width: `${t.pct}%` }}
           title=${`${t.label}: ${t.count.toLocaleString()} chunks (${formatCasTierPct(t.pct)})`}>
        ${!compact && html`<span class="cas-tier-label" aria-hidden="true">${CAS_TIER_SHORT_LABEL[t.key]}</span>`}
      </div>`)}
  </div>`;

const CasTierPanel = ({ token }) => {
  const [win, setWin] = useState('24h');
  const { data, err, loading } = useFetch(`/v1/admin/cache-nodes/tier-stats?window=${win}`, token, 30000);
  const shares = data ? casTierShares(data.totals) : null;
  const hostRows = data?.hosts || [];
  const reporting = hostRows.filter((h) => h.reporting);
  const l2 = shares?.l2;
  const outcome = (label, o, tone = 'text-zinc-300') => html`
    <div class="py-5 px-5 sm:px-6">
      <div class="text-xs text-zinc-400">${label}</div>
      <div class=${`text-2xl tabular-nums mt-3 ${tone}`}>${formatCasTierPct(o.pct)}</div>
      <div class="text-xs text-zinc-500 tabular-nums mt-2">${o.count.toLocaleString()}</div>
    </div>`;

  return html`
    <div class="cas-statistics p-5 sm:p-8">
      <div class="flex flex-wrap items-start justify-between gap-5 mb-8">
        <div>
          <h3 class="text-sm text-zinc-200">Chunk sources</h3>
          <p class="text-xs leading-relaxed text-zinc-500 mt-2 max-w-md">Where compute hosts fetched chunks, including reads that fell back to S3.</p>
        </div>
        <${Frame} className="inline-flex overflow-hidden shrink-0" role="group" aria-label="Statistics window">
          ${[['24h', '24h'], ['7d', '7d']].map(([k, l], i) => html`
            <button key=${k} onClick=${() => setWin(k)} aria-pressed=${win === k} class=${'px-4 py-2 text-xs leading-5 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:-outline-offset-2 ' + (i > 0 ? 'border-l border-zinc-800 ' : '') + (win === k ? 'bg-emerald-500/10 text-emerald-300' : 'text-zinc-400 hover:text-zinc-100 hover:bg-black/[0.04]')}>${l}</button>`)}
        <//>
      </div>
      ${err ? html`<div class="py-6 text-red-400 text-sm">${err}</div>` :
        loading && !data ? html`<div class="py-6"><${SkelLine} w=${100} /></div>` :
        reporting.length === 0 ? html`<div class="py-12 text-center text-zinc-500 text-sm">no host reports chunk sources yet. hosts start reporting once their agent is rolled.</div>` :
        shares.served === 0 ? html`<div class="py-12 text-center text-zinc-500 text-sm">no chunks served in the last ${win}.</div>` : html`
        <div class="space-y-8">
          <div>
            <div class="flex flex-wrap items-baseline gap-x-3 gap-y-2 mb-5 text-sm">
              <span class="text-zinc-400">Chunks served</span>
              <span class="text-zinc-100 tabular-nums">${shares.served.toLocaleString()}</span>
              <span class="text-xs text-zinc-500 sm:ml-auto">${reporting.length} of ${hostRows.length} hosts reporting</span>
            </div>
            <${CasTierBar} shares=${shares} />
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-5 mt-5">
              ${shares.tiers.map((t) => html`
                <div key=${t.key}>
                  <div class="flex items-center gap-2 text-xs text-zinc-300">
                    <span class=${`inline-block w-3 h-3 shrink-0 ${CAS_TIER_BAR[t.key]}`}></span>${t.label}
                  </div>
                  <div class="text-lg text-zinc-200 tabular-nums mt-2">${formatCasTierPct(t.pct)}</div>
                  <div class="text-xs text-zinc-500 tabular-nums mt-1">${t.count.toLocaleString()} chunks</div>
                </div>`)}
            </div>
            <div class="flex flex-wrap gap-x-6 gap-y-2 mt-6 text-xs text-zinc-500 tabular-nums leading-relaxed">
              <span>L2 fetched <span class="text-zinc-300">${fmtBytes(Number(data.totals.bytes_l2 || 0))}</span></span>
              <span>S3 fetched <span class="text-zinc-300">${fmtBytes(Number(data.totals.bytes_s3 || 0))}</span></span>
              <span>${shares.zeroed.toLocaleString()} zero chunks skipped</span>
            </div>
            ${(() => {
              const t = data.totals;
              const row = (label, parts) => {
                const shown = parts.filter(([, v]) => Number(v || 0) > 0);
                return shown.length > 0 && html`<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500 tabular-nums">
                  <span class="text-zinc-400">${label}</span>
                  ${shown.map(([k, v]) => html`<span key=${k}>${k} <span class="text-zinc-300">${Number(v).toLocaleString()}</span></span>`)}
                </div>`;
              };
              return html`<div class="space-y-2 mt-4">
                ${row('S3 chunks by class', [['template', t.s3_template], ['snapshot memory', t.s3_snap_mem], ['snapshot rootfs', t.s3_snap_rootfs]])}
                ${row('S3 chunks by cause', [['create', t.s3_create], ['resume', t.s3_resume], ['move', t.s3_fetch], ['prewarm', t.s3_prewarm], ['warmer', t.s3_warm], ['other', t.s3_other]])}
                ${row('S3 snapshot chunks by age', [['<1d', t.s3_snap_under_1d], ['1-3d', t.s3_snap_1_to_3d], ['>3d', t.s3_snap_over_3d]])}
              </div>`;
            })()}
          </div>

          <div class="border-t border-zinc-800 pt-7">
            <div class="flex flex-wrap items-baseline justify-between gap-2 mb-4">
              <h3 class="text-sm text-zinc-200">L2 reads</h3>
              <span class="text-xs text-zinc-500 tabular-nums">${l2.attempts.toLocaleString()} requests</span>
            </div>
            ${l2.attempts === 0 ? html`<div class="text-[11px] text-zinc-600">no L2 requests in this window</div>` : html`
            <div class="cas-statistics-outcomes grid grid-cols-2 sm:grid-cols-4 border border-zinc-800 divide-zinc-800">
              ${outcome('hit', l2.hits, 'text-emerald-400')}
              ${outcome('miss', l2.misses)}
              ${outcome('timeout → S3', l2.timeouts, CAS_TIER_TONE_TEXT[l2.fallthroughTone])}
              ${outcome('error / breaker → S3', l2.errors, CAS_TIER_TONE_TEXT[l2.fallthroughTone])}
            </div>`}
          </div>

          <div class="border-t border-zinc-800 pt-7">
            <h3 class="text-sm text-zinc-200 mb-4">By host</h3>
            <div class="table-scroll"><table class="w-full text-xs data-table cas-statistics-table">
            <thead class="text-zinc-500"><tr class="text-left">
              <th>host</th><th class="w-40">sources</th><th>L1</th><th>L2</th><th>S3</th>
              <th>L2 requests</th><th>L2 → S3</th><th>last sample</th>
            </tr></thead>
            <tbody class="divide-y divide-zinc-900">${hostRows.map((h) => {
              const hs = casTierShares(h);
              const pct = (k) => formatCasTierPct(hs.tiers.find((t) => t.key === k).pct);
              const hostCell = html`
                <td class="text-zinc-300">
                  ${h.id.slice(0, 24)}
                  <div class="text-[11px] text-zinc-500 mt-1.5">${h.region}/${h.zone}</div>
                </td>`;
              if (!h.reporting) return html`
              <tr key=${h.id} class="opacity-60">
                ${hostCell}
                <td colSpan=${7} class="text-zinc-600">No chunk-source data reported</td>
              </tr>`;
              return html`
              <tr key=${h.id}>
                ${hostCell}
                <td>${hs.served > 0 ? html`<${CasTierBar} shares=${hs} compact=${true} />` : html`<span class="text-zinc-600">idle</span>`}</td>
                <td class="tabular-nums">${pct('l1')}</td>
                <td class="tabular-nums">${pct('l2')}</td>
                <td class="tabular-nums">${pct('s3')}</td>
                <td class="tabular-nums text-zinc-400">${hs.l2.attempts.toLocaleString()}</td>
                <td class=${`tabular-nums ${CAS_TIER_TONE_TEXT[hs.l2.fallthroughTone]}`}>${formatCasTierPct(hs.l2.fallthroughPct)}</td>
                <td class="text-zinc-500">${h.last_sample_at ? `${ageStr(h.last_sample_at)} ago` : 'none in window'}</td>
              </tr>`;
            })}</tbody>
          </table></div></div>
        </div>`}
    </div>`;
};


// What each L2 node holds (GET /v1/admin/cache-nodes/insight): the node's own
// sampled profile, the CAS sweep's verdict on which sampled chunks nothing
// references, and how many of them compute hosts already hold in L1.
const L2Histogram = ({ title, rows, empty = 'nothing yet' }) => html`
  <div>
    <div class="text-xs text-zinc-400 mb-4">${title}</div>
    ${rows.every((r) => r.bytes === 0) ? html`<div class="h-28 flex items-center text-xs text-zinc-600">${empty}</div>` : html`<div class="flex items-end gap-1.5 h-28" role="img" aria-label=${`${title}: ${rows.map((r) => `${r.label} ${fmtPct(r.pct)}`).join(', ')}`}>
      ${rows.map((r) => html`
        <div key=${r.label} class="flex-1 min-w-0 h-full flex flex-col justify-end" title=${`${r.label}: ${fmtBytes(r.bytes)} (${fmtPct(r.pct)})`}>
          <div class="text-[10px] text-zinc-500 tabular-nums text-center mb-1">${r.pct >= 0.5 ? fmtPct(r.pct) : ''}</div>
          <div class="cas-source-l2 l2-col" style=${{ height: `${Math.max(r.pct, r.bytes > 0 ? 1 : 0)}%` }}></div>
        </div>`)}
    </div>
    <div class="flex gap-1.5 mt-2">
      ${rows.map((r) => html`<div key=${r.label} class="flex-1 min-w-0 text-[10px] text-zinc-500 text-center truncate">${r.label}</div>`)}
    </div>`}
  </div>`;

const L2Stat = ({ label, value, sub, tone = 'text-zinc-100', hint }) => html`
  <div class="py-5 px-5 sm:px-6" title=${hint || ''}>
    <div class="text-xs text-zinc-400">${label}</div>
    <div class=${`text-2xl tabular-nums mt-3 ${tone}`}>${value}</div>
    ${sub && html`<div class="text-xs text-zinc-500 tabular-nums mt-2">${sub}</div>`}
  </div>`;

const L2ContentsPanel = ({ token }) => {
  const { data, err, loading } = useFetch('/v1/admin/cache-nodes/insight', token, 60000);
  const nodes = data?.nodes || [];
  const [pick, setPick] = useState(null);
  const node = nodes.find((n) => n.id === pick) || nodes.find((n) => n.profile) || nodes[0];
  if (err) return html`<div class="p-8 text-red-400 text-sm">${err}</div>`;
  if (loading && !data) return html`<div class="p-8"><${SkelLine} w=${100} /></div>`;
  if (!node) return html`<div class="py-16 text-center text-zinc-500 text-sm">no cache nodes.</div>`;
  const p = node.profile;
  const h = nodeHeadline(node);
  const labels = p ? bucketLabels(p.age_edges_s) : [];
  const warnIf = (v, at) => (v !== null && v >= at ? 'text-amber-400' : 'text-zinc-100');
  return html`
    <div class="cas-statistics p-5 sm:p-8">
      <div class="flex flex-wrap items-start justify-between gap-5 mb-8">
        <div>
          <h3 class="text-sm text-zinc-200">What L2 holds</h3>
          <p class="text-xs leading-relaxed text-zinc-500 mt-2 max-w-md">Sampled on the node every 5 minutes${node.sampled_at ? html`, last <span class="tabular-nums">${ageStr(node.sampled_at)}</span> ago` : ''}.</p>
        </div>
        ${nodes.length > 1 && html`
        <${Frame} className="inline-flex overflow-hidden shrink-0 max-w-full overflow-x-auto" role="group" aria-label="Cache node">
          ${nodes.map((n, i) => html`
            <button key=${n.id} onClick=${() => setPick(n.id)} aria-pressed=${n.id === node.id} class=${'px-4 py-2 text-xs leading-5 whitespace-nowrap transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:-outline-offset-2 ' + (i > 0 ? 'border-l border-zinc-800 ' : '') + (n.id === node.id ? 'bg-emerald-500/10 text-emerald-300' : 'text-zinc-400 hover:text-zinc-100 hover:bg-black/[0.04]')}>${n.label}</button>`)}
        <//>`}
      </div>
      ${!p ? html`<div class="py-12 text-center text-zinc-500 text-sm">this node has not reported its contents yet. it starts once its agent is rolled.</div>` : html`
      <div class="space-y-8">
        <div class="cas-statistics-outcomes l2-headline grid grid-cols-2 sm:grid-cols-4 border border-zinc-800">
          <${L2Stat} label="never read" value=${fmtPct(h.neverReadPct)} tone=${warnIf(h.neverReadPct, 50)}
            sub=${h.neverReadPct === null ? 'everything predates the last node restart' : `${fmtBytes(p.unread_bytes)} not served once`}
            hint=${h.unknownHistoryPct ? `${fmtPct(h.unknownHistoryPct)} of bytes predate the node's last restart and are left out` : ''} />
          <${L2Stat} label="dead" value=${fmtPct(h.deadPct)} tone=${warnIf(h.deadPct, 20)}
            sub=${node.dead ? `no live manifest, checked ${ageStr(node.dead_checked_at)} ago` : 'after the next CAS sweep'} />
          <${L2Stat} label=${node.l1.full ? 'already in every L1' : 'in all responding hosts'} value=${fmtPct(h.inAllL1Pct)} tone=${warnIf(h.inAllL1Pct, 30)}
            sub=${node.l1.hosts ? `${node.l1.hosts} of ${node.l1.expected} hosts answered · ${fmtPct(h.inAnyL1Pct)} in at least one` : 'waiting for hosts to answer'} />
          <${L2Stat} label="retention" value=${h.retentionS === null ? '—' : h.retentionS === Infinity ? `>${fmtDuration(p.age_edges_s[p.age_edges_s.length - 1])}` : `~${fmtDuration(h.retentionS)}`}
            sub=${`median age at eviction · LRU tail idle ${fmtDuration(p.lru_idle_s)}`} />
        </div>

        <div class="flex flex-wrap gap-x-6 gap-y-2 text-xs text-zinc-500 tabular-nums leading-relaxed">
          <span>fill <span class="text-zinc-300">${fmtPct(h.fillPct)}</span> of ${fmtBytes(node.capacity_bytes)}</span>
          <span><span class="text-zinc-300">${p.entries.toLocaleString()}</span> objects</span>
          ${h.writtenPerH !== null && html`<span>written <span class="text-zinc-300">${fmtBytes(h.writtenPerH)}/h</span></span>`}
          ${h.servedPerH !== null && html`<span>served <span class="text-zinc-300">${fmtBytes(h.servedPerH)}/h</span></span>`}
          ${h.evictionsPerH !== null && html`<span>evicting <span class="text-zinc-300">${Math.round(h.evictionsPerH).toLocaleString()}/h</span></span>`}
          ${h.turnoverPerDay !== null && html`<span>rewrites capacity <span class="text-zinc-300">${h.turnoverPerDay.toFixed(2)}×/day</span></span>`}
          <span>evicted before any read <span class="text-zinc-300">${fmtPct(h.evictedUnreadPct)}</span></span>
          ${node.vol_bytes_share !== null && html`<span>volume blocks <span class="text-zinc-300">${fmtPct(node.vol_bytes_share * 100)}</span></span>`}
        </div>

        <div class="border-t border-zinc-800 pt-7 grid grid-cols-1 md:grid-cols-2 gap-x-10 gap-y-8">
          <${L2Histogram} title="Age since written" rows=${histogram(p.age_bytes, labels)} />
          <${L2Histogram} title="Idle since last read" rows=${histogram(p.idle_bytes, labels)} />
        </div>
        <div class="border-t border-zinc-800 pt-7 grid grid-cols-1 md:grid-cols-2 gap-x-10 gap-y-8">
          <${L2Histogram} title="Times served" rows=${histogram(p.hit_bytes, HIT_LABELS)} empty="unknown: every object predates the node's last restart" />
          <${L2Histogram} title="Age at eviction" rows=${histogram(p.evict_age_bytes, labels)} empty="no evictions since the node started" />
        </div>
        ${p.eviction && html`
        <div class="border-t border-zinc-800 pt-7">
          <div class="flex flex-wrap items-baseline justify-between gap-2 mb-4">
            <h3 class="text-sm text-zinc-200">Eviction by rank</h3>
            <span class=${'text-xs tabular-nums ' + (p.eviction.evicting_live ? 'text-amber-400' : 'text-zinc-500')}>
              ${p.eviction.evicting_live ? 'evicting live data: add a node' : 'no live data evicted recently'}
              · liveset ${p.eviction.liveset_age_s < 0 ? 'none' : `${fmtDuration(p.eviction.liveset_age_s)} old`}
            </span>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-xs tabular-nums">
              <thead><tr class="text-zinc-500 text-left">
                <th class="font-normal py-1 pr-4">rank (first evicted first)</th><th class="font-normal py-1 pr-4 text-right">held</th>
                <th class="font-normal py-1 pr-4 text-right">objects</th><th class="font-normal py-1 pr-4 text-right">evictions</th>
                <th class="font-normal py-1 text-right">evicted</th>
              </tr></thead>
              <tbody>${p.eviction.ranks.map((r) => html`
                <tr key=${r.rank} class="border-t border-zinc-800 text-zinc-300">
                  <td class="py-1.5 pr-4">${r.rank}</td><td class="py-1.5 pr-4 text-right">${fmtBytes(r.bytes)}</td>
                  <td class="py-1.5 pr-4 text-right">${r.entries.toLocaleString()}</td>
                  <td class=${'py-1.5 pr-4 text-right ' + (['moved', 'live', 'template'].includes(r.rank) && r.evictions > 0 ? 'text-amber-400' : '')}>${r.evictions.toLocaleString()}</td>
                  <td class="py-1.5 text-right">${fmtBytes(r.evicted_bytes)}</td>
                </tr>`)}</tbody>
            </table>
          </div>
        </div>`}
        ${classRows(node).length > 0 && html`
        <div class="border-t border-zinc-800 pt-7">
          <h3 class="text-sm text-zinc-200 mb-4">By chunk class</h3>
          <div class="overflow-x-auto">
            <table class="w-full text-xs tabular-nums">
              <thead><tr class="text-zinc-500 text-left">
                <th class="font-normal py-1 pr-4">class</th><th class="font-normal py-1 pr-4 text-right">held</th>
                <th class="font-normal py-1 pr-4 text-right">share</th><th class="font-normal py-1 pr-4 text-right">never read</th>
                <th class="font-normal py-1 pr-4 text-right">dead</th><th class="font-normal py-1 text-right">evicted</th>
              </tr></thead>
              <tbody>${classRows(node).map((r) => html`
                <tr key=${r.class} class="border-t border-zinc-800 text-zinc-300">
                  <td class="py-1.5 pr-4">${r.class}</td><td class="py-1.5 pr-4 text-right">${fmtBytes(r.bytes)}</td>
                  <td class="py-1.5 pr-4 text-right">${fmtPct(r.sharePct)}</td><td class="py-1.5 pr-4 text-right">${fmtPct(r.neverReadPct)}</td>
                  <td class="py-1.5 pr-4 text-right">${fmtPct(r.deadPct)}</td><td class="py-1.5 text-right">${fmtBytes(r.evictedBytes)}</td>
                </tr>`)}</tbody>
            </table>
          </div>
        </div>`}
      </div>`}
    </div>`;
};

// Native dialog supplies focus containment, Escape dismissal, and focus return.
const CacheStatisticsModal = ({ token, onClose }) => {
  const dialogRef = useRef(null);
  const [view, setView] = useState('sources');
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return html`
    <dialog ref=${dialogRef} aria-labelledby="cache-statistics-title"
      class="cache-statistics-modal m-auto p-0 border-0 bg-transparent text-inherit backdrop:bg-black/80"
      style=${{ width: 'calc(100% - 2rem)', maxWidth: '1120px', maxHeight: 'calc(100dvh - 2rem)' }}
      onCancel=${(e) => { e.preventDefault(); onClose(); }}
      onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="modal-shell" style=${{ maxWidth: 'none', maxHeight: 'calc(100dvh - 2rem)' }}>
        <div class="modal-head" style=${{ padding: '1.25rem 2rem' }}>
          <div class="flex items-center gap-6 min-w-0">
            <h2 id="cache-statistics-title" class="text-sm text-zinc-200 shrink-0">Cache statistics</h2>
            <div class="flex gap-4 text-xs" role="tablist" aria-label="Cache statistics view">
              ${[['sources', 'Chunk sources'], ['contents', 'L2 contents']].map(([k, l]) => html`
                <button key=${k} role="tab" aria-selected=${view === k} onClick=${() => setView(k)}
                  class=${'pb-0.5 border-b transition-colors ' + (view === k ? 'border-emerald-400 text-zinc-100' : 'border-transparent text-zinc-500 hover:text-zinc-200')}>${l}</button>`)}
            </div>
          </div>
          <${UiButton} onClick=${onClose} variant="ghost" size="sm" icon aria-label="Close cache statistics">
            <${X} className="w-3.5 h-3.5" strokeWidth=${1.5} />
          <//>
        </div>
        <div class="overflow-y-auto min-h-0">${view === 'sources' ? html`<${CasTierPanel} token=${token} />` : html`<${L2ContentsPanel} token=${token} />`}</div>
      </div>
    </dialog>`;
};

const CacheNodesTab = ({ token, onAdd, hosts, sourceVersion, hostSourceVersions }) => {
  const { data, err, loading, reload } = useFetch('/v1/admin/cache-nodes', token, 5000);
  const rows = data?.nodes || [];
  const [editing, setEditing] = useState(null);
  const [planning, setPlanning] = useState(null);
  const [showStatistics, setShowStatistics] = useState(false);
  const isPending = (row) => CACHE_PENDING_STATES.has(row.state);
  const registered = rows.filter((r) => !isPending(r));

  // Ready-but-dark: a node with nothing region-wide serving it yet. Per-host
  // toggles are the advanced path (HostActions); this banner is the fast one.
  const readyRegions = [...new Set(registered.filter((n) => n.state === 'ready').map((n) => n.region))];
  const l2OnRegions = new Set((hosts || []).filter((h) => h.regionalCacheEnabled).map((h) => h.region));
  const darkRegions = readyRegions.filter((rg) => !l2OnRegions.has(rg));

  const enableRegion = async (rg) => {
    if (!(await uiConfirm({
      title: `Enable l2 on all ${rg} hosts?`,
      body: 'Flips the canary column on every compute host in this region. A host with no reachable cache node just falls through to S3.',
      confirmLabel: `Enable l2 on all ${rg} hosts`,
    }))) return;
    const r = await apiFetch('/v1/admin/hosts/regional-cache', token, {
      method: 'POST', body: JSON.stringify({ region: rg, enabled: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { await uiAlert({ title: 'enable l2 failed', subtitle: rg, body: j?.error || `${r.status}`, tone: 'danger' }); return; }
    reload();
  };

  return html`
    <div>
      <div class="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-zinc-800">
        <div class="text-[11px] text-zinc-500 sm:mr-auto">
          ${registered.length} registered · immutable CAS only · disposable L2 · S3 remains authoritative
          <div class="text-[9px] text-zinc-600 mt-0.5">endpoint and capacity are bound when you choose a disk, not typed on the box</div>
        </div>
        <${Btn} variant="ghost" onClick=${reload} disabled=${loading}><${RefreshCw} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} />refresh<//>
        <${Btn} className="cache-statistics-trigger" onClick=${() => setShowStatistics(true)} aria-haspopup="dialog" aria-expanded=${showStatistics}><${TrendingUp} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} />cache statistics<//>
        <${Btn} variant="primary" onClick=${onAdd}><${Plus} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} />add cache node<//>
      </div>
      ${darkRegions.map((rg) => html`
        <div key=${rg} class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-zinc-800 bg-amber-950/20">
          <span class="text-[11px] text-amber-300/90">cache node ready — l2 is off on all compute hosts <span class="text-zinc-500">(${rg})</span></span>
          <${Btn} variant="primary" size="sm" onClick=${() => enableRegion(rg)}>enable l2 on all ${rg} hosts<//>
        </div>`)}
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && rows.length === 0 ? html`
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 p-2">
          ${Array.from({ length: 6 }, (_, i) => html`<${SkelCacheNodeCard} key=${i} />`)}
        </div>` :
        rows.length === 0 ? html`<div class="p-8 text-center text-zinc-500 text-xs">no regional cache nodes. click "add cache node" — the box reports its disks and you pick one here.</div>` : html`
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 p-2">
          ${rows.map((row) => isPending(row)
            ? html`<${PendingCacheNodeCard} key=${row.token_id || row.id} row=${row} token=${token} onChanged=${reload} onChooseDisk=${setPlanning} onRemint=${onAdd} />`
            : html`<${CacheNodeCard} key=${row.id} node=${row} token=${token} onChanged=${reload} onEdit=${setEditing} newest=${sourceVersion} currentSet=${hostSourceVersions} />`)}
        </div>`}
      ${showStatistics && html`<${CacheStatisticsModal} token=${token} onClose=${() => setShowStatistics(false)} />`}
      ${editing && html`<${EditCacheNodeModal} node=${editing} token=${token} onClose=${() => setEditing(null)} onSaved=${() => { setEditing(null); reload(); }} />`}
      ${planning && html`<${DiskPickerModal} token=${token} tokenId=${planning.token_id} nodeId=${planning.node_id ?? planning.id} inventory=${planning.inventory} inventorySourceIp=${planning.inventory_source_ip} inventoryReportedAt=${planning.inventory_reported_at} onClose=${() => setPlanning(null)} onPlanned=${() => { setPlanning(null); reload(); }} />`}
    </div>`;
};

// ── COMMANDS / AUDIT / BILLING ───────────────────────────────────────────
// CommandsTab — full host-command log: search + status filter + a "stuck >2m"
// quick-filter (the old standalone 'stuck' tab) + pagination.
const CommandsTab = ({ token }) => {
  const [q, setQ]               = useState('');
  const dq                      = useDebounced(q, 300);
  const [status, setStatus]     = useState('all');
  const [stuckOnly, setStuckOnly] = useState(false);
  const [limit, setLimit]       = useState(50);
  const [offset, setOffset]     = useState(0);
  useEffect(() => { setOffset(0); }, [dq, status, limit, stuckOnly]);
  const { data, err, loading } = usePaginated('/internal/admin/commands.json', token,
    { limit, offset, q: dq, extra: { status: status === 'all' ? '' : status } },
    dq ? 0 : 5000);
  // 'stuck >2m' quick-filter = the dedicated stuck.json (pending/in_progress
  // host-commands older than 2 min) — what the old standalone 'stuck' tab showed.
  const stuck = useFetch('/internal/admin/stuck.json', token, 15000);
  const stuckRows = Array.isArray(stuck.data) ? stuck.data : [];
  const rows = stuckOnly ? stuckRows : data.rows;
  const busy = stuckOnly ? (stuck.loading && !stuck.data) : (loading && data.rows.length === 0);
  const e = stuckOnly ? stuck.err : err;
  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
        <div class="search-wrap flex-1 max-w-md min-w-[240px]">
          <${Search} />
          <${UiInput} value=${q} onChange=${e => setQ(e.target.value)} disabled=${stuckOnly}
                 placeholder="search op · compute · host · error…" className="disabled:opacity-40" />
        </div>
        <${PlatinumSelect} value=${status} onChange=${e => setStatus(e.target.value)} disabled=${stuckOnly} className="input disabled:opacity-40" style=${{ width: 'auto' }}>
          ${['all', 'pending', 'in_progress', 'done', 'failed'].map(s => html`<option key=${s} value=${s}>${s}</option>`)}
        <//>
        <button onClick=${() => setStuckOnly(v => !v)} title="show only host-commands stuck >2m"
          class=${`badge ${stuckOnly ? 'b-err' : 'b-mut'}`} style=${{ height: 'var(--ctl-h)', display: 'inline-flex', alignItems: 'center', padding: '0 .6rem', cursor: 'pointer' }}>
          stuck >2m${stuckRows.length ? ` · ${stuckRows.length}` : ''}
        </button>
      </div>
      ${e ? html`<div class="p-4 text-red-400 text-xs">${e}</div>` :
        busy ? html`<${SkelTable} heads=${['time', 'op', 'compute', 'host', 'status', 'error']} cols=${[{ w: 80, num: true }, { w: 120, cls: 'font-mono' }, { w: 160, cls: 'font-mono' }, { w: 90, cls: 'font-mono' }, { type: 'badge' }, { w: 200 }]} n=${16} />` :
        rows.length === 0 ? html`<div class=${`p-6 text-center text-xs ${stuckOnly ? 'text-emerald-400/70' : 'text-zinc-500'}`}>${stuckOnly ? 'no stuck commands · every dispatch resolved' : 'no commands match.'}</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>time</th><th>op</th><th>compute</th><th>host</th><th>status</th><th>error</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${rows.map(c => html`
            <tr key=${c.id}>
              <td class="text-zinc-500 tabular-nums">${stuckOnly ? `${ageStr(c.createdAt)} ago` : timeStr(c.createdAt)}</td>
              <td class="text-zinc-200 font-mono">${c.op}</td>
              <td class="text-zinc-400 font-mono">${c.sandboxId?.slice(0, 22) || '—'}</td>
              <td class="text-zinc-400 font-mono">${c.hostId?.slice(0, 12) || '—'}</td>
              <td>
                <${Badge} state=${c.status} />
                ${/* A build's elapsed time alone can't tell "working" from "wedged" —
                      a healthy template build runs ~5 min (p50 292s, max 497s). The
                      phase plus seconds-since-last-output does tell you: a live build
                      sits near 0s and a stalled one climbs. Only rendered when the
                      join produced something, so non-build rows are untouched. */
                  c.progressPhase && c.status === 'in_progress' ? html`
                  <div class="text-[10px] text-zinc-500 mt-0.5 whitespace-nowrap">
                    ${c.progressPhase}
                    ${typeof c.progressIdleS === 'number' ? html`
                      <span class=${c.progressIdleS > 120 ? 'text-amber-400' : 'text-zinc-600'}>
                        · ${c.progressIdleS > 120 ? `silent ${c.progressIdleS}s` : `live ${c.progressIdleS}s`}
                      </span>` : ''}
                  </div>` : ''}
              </td>
              <td class="text-red-400">${c.errorMessage || ''}</td>
            </tr>`)}</tbody>
        </table></div>`}
      ${!stuckOnly && html`<${Pager} total=${data.total} offset=${offset} limit=${limit}
                totalExact=${data.total_exact !== false} rows=${data.rows?.length}
                has_more=${data.has_more} onOffset=${setOffset} onLimit=${setLimit} />`}
    </div>`;
};

// SandboxesTab — paginated full-fleet sandbox listing for admin
const SandboxesTab = ({ token, onShell, onCreate }) => {
  const [q, setQ]             = useState('');
  const dq                    = useDebounced(q, 300);
  const [state, setState]     = useState('all');
  const [limit, setLimit]     = useState(50);
  const [offset, setOffset]   = useState(0);
  useEffect(() => { setOffset(0); }, [dq, state, limit]);
  const { data, err, loading, reload } = usePaginated('/internal/admin/sandboxes.json', token,
    { limit, offset, q: dq, extra: { state: state === 'all' ? '' : state } }, 5000);
  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
        <div class="search-wrap flex-1 max-w-md min-w-[240px]">
          <${Search} />
          <${UiInput} value=${q} onChange=${e => setQ(e.target.value)}
                 placeholder="search id · template · ip · org…" />
        </div>
        <${PlatinumSelect} value=${state} onChange=${e => setState(e.target.value)} className="input" style=${{ width: 'auto' }}>
          ${['all', 'running', 'stopped', 'starting', 'provisioning', 'failed-start', 'archived'].map(s =>
            html`<option key=${s} value=${s}>${s}</option>`)}
        <//>
        ${onCreate && html`<${UiButton} onClick=${onCreate} variant="primary" className="ml-auto">+ create<//>`}
      </div>
      <${SandboxesView} data=${{ sandboxes: data.rows }} token=${token} onAction=${reload} onShell=${onShell} onCreate=${onCreate} />
      <${Pager} total=${data.total} offset=${offset} limit=${limit}
                totalExact=${data.total_exact !== false} rows=${data.rows?.length}
                has_more=${data.has_more} onOffset=${setOffset} onLimit=${setLimit} />
    </div>`;
};

const AuditView = ({ token }) => {
  const [q, setQ]         = useState('');
  const dq                = useDebounced(q, 300);
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  useEffect(() => { setOffset(0); }, [dq, limit]);
  // 30s, not 5s. Each unfiltered poll re-runs the page query over audit_events
  // (222k rows on prod). At 5s an open tab issued 720 requests an hour; at 30s
  // it issues 120. A substring search cannot use the current B-tree indexes, so
  // filtered results load once and never repeat that scan on a timer.
  const { data, err, loading } = usePaginated('/internal/admin/audit.json', token,
    { limit, offset, q: dq }, dq ? 0 : 30000);
  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
        <div class="search-wrap flex-1 max-w-md min-w-0">
          <${Search} />
          <${UiInput} value=${q} onChange=${e => setQ(e.target.value)}
                 placeholder="search action · resource · org · ip…" />
        </div>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && data.rows.length === 0 ? html`<${SkelTable} heads=${['time', 'action', 'resource', 'org', 'ip']} cols=${[{ w: 60, cls: 'font-mono' }, { w: 140 }, { w: 140, cls: 'font-mono' }, { w: 100, cls: 'font-mono' }, { w: 120, cls: 'font-mono' }]} n=${20} />` :
        data.rows.length === 0 ? html`<div class="p-6 text-center text-xs text-zinc-500">no audit events match.</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>time</th><th>action</th><th>resource</th><th>org</th><th>ip</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${data.rows.map((e, i) => html`
            <tr key=${i}>
              <td class="text-zinc-500 tabular-nums">${timeStr(e.createdAt)}</td>
              <td class="text-zinc-200 font-mono">${e.action}</td>
              <td class="text-zinc-400 font-mono">${e.resourceId || ''}</td>
              <td class="text-zinc-500 font-mono">${e.orgId?.slice(0, 14) || ''}</td>
              <td class="text-zinc-600 font-mono">${e.ip || ''}</td>
            </tr>`)}</tbody>
        </table></div>`}
      <${Pager} total=${data.total} offset=${offset} limit=${limit}
                totalExact=${data.total_exact !== false} rows=${data.rows?.length}
                has_more=${data.has_more} onOffset=${setOffset} onLimit=${setLimit} />
    </div>`;
};

// EventsView — fleet-wide host_events timeline. Drives the on-call playbook:
//   - failed_start / restore_retry / restore_failed_terminal → spawn/failover health
//   - host_lost / host_recovered                              → fleet health
//   - disk_pressure_archive / phantom_reaped                  → host pressure
//   - restore_stale_backup                                    → data-loss-risk warning
// Filters: kind, severity, time window. Polls every 5 s.
const EVENT_KINDS = [
  '', 'cmd_failed', 'failed_start', 'ch_died', 'self_test_fail',
  'phantom_reaped', 'disk_pressure_archive', 'invm_unreachable',
  'warm_pool_fail', 'host_lost', 'host_recovered',
  'restore_retry', 'restore_failed_terminal', 'restore_stale_backup',
];
const SEVERITY_COLORS = { error: 'text-red-400', warn: 'text-amber-300', info: 'text-zinc-400' };

const EventsView = ({ token }) => {
  const [kind, setKind]       = useState('');
  const [severity, setSev]    = useState('');
  const [sinceHours, setHrs]  = useState(24);
  const params = new URLSearchParams({ since_hours: String(sinceHours), limit: '200' });
  if (kind)     params.set('kind', kind);
  if (severity) params.set('severity', severity);
  const { data, err, loading } = useFetch(`/internal/admin/events?${params}`, token, 5000);
  const rows = Array.isArray(data) ? data : [];
  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3 text-[12px]">
        <${PlatinumSelect} value=${kind} onChange=${e => setKind(e.target.value)} className="input" style=${{ width: 'auto' }}>
          ${EVENT_KINDS.map(k => html`<option key=${k} value=${k}>${k || 'all kinds'}</option>`)}
        <//>
        <${PlatinumSelect} value=${severity} onChange=${e => setSev(e.target.value)} className="input" style=${{ width: 'auto' }}>
          <option value="">all severity</option>
          <option value="error">error</option>
          <option value="warn">warn</option>
          <option value="info">info</option>
        <//>
        <${PlatinumSelect} value=${sinceHours} onChange=${e => setHrs(parseFloat(e.target.value))} className="input" style=${{ width: 'auto' }}>
          <option value=${1}>last 1h</option>
          <option value=${6}>last 6h</option>
          <option value=${24}>last 24h</option>
          <option value=${72}>last 3d</option>
          <option value=${168}>last 7d</option>
        <//>
        <span class="text-zinc-600">${rows.length} event${rows.length === 1 ? '' : 's'}</span>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && rows.length === 0 ? html`<${SkelTable} heads=${['time', 'sev', 'kind', 'host', 'compute', 'message']} cols=${[{ w: 60, cls: 'font-mono' }, { type: 'badge', w: 40 }, { w: 100 }, { w: 150, cls: 'font-mono' }, { w: 150, cls: 'font-mono' }, { w: 300 }]} n=${16} />` :
        rows.length === 0 ? html`<div class="p-6 text-center text-xs text-zinc-500">no events match.</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>time</th><th>sev</th><th>kind</th>
            <th>host</th><th>compute</th><th>message</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${rows.map((e, i) => html`
            <tr key=${i} class="align-top">
              <td class="text-zinc-500 tabular-nums whitespace-nowrap">${timeStr(e.ts)}</td>
              <td class=${`font-mono ${SEVERITY_COLORS[e.severity] ?? 'text-zinc-400'}`}>${e.severity}</td>
              <td class="text-zinc-200 font-mono">${e.kind}</td>
              <td class="text-zinc-500 font-mono">${(e.host_id || '').slice(0, 20)}</td>
              <td class="text-zinc-500 font-mono">${(e.sandbox_id || '').slice(0, 20)}</td>
              <td class="text-zinc-300">${e.message}</td>
            </tr>`)}</tbody>
        </table></div>`}
    </div>`;
};

// ── THE ONE SWITCH ───────────────────────────────────────────────────────
// Which system is authoritative for metering and billing. One flip, two
// positions, and it tells the truth about the second one.
//
// In Phase 1 the OpenMeter integration is observe-only: usage is exported
// AFTER native settlement has already priced and debited it, only the requests
// meter has a producer, and nothing reads the aggregator for a balance, an
// invoice or a limit. So the server refuses `openmeter` at write time and this
// control renders the OpenMeter position as unavailable, with the server's own
// reason underneath rather than a generic "disabled".
//
// It is deliberately the SAME control that will carry a later phase: the state
// comes from the server's availability list, not from a constant here, so when
// the aggregator can be authoritative the position simply becomes selectable.
// Nothing about the control, the key, or its audit trail changes with it.
const MeteringSourceSwitch = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/billing/metering-source', token, 30000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  if (loading && !data) return html`<div class="border border-zinc-800 p-4 mb-4"><${SkelLine} w=${260} /></div>`;
  if (err) return html`<div class="border border-zinc-800 p-4 mb-4 text-xs text-red-400">metering source: ${err}</div>`;
  const d = data || {};
  const source = d.source || 'native';
  const available = Array.isArray(d.available) ? d.available : ['native'];
  const locked = d.locked !== false;
  const ex = d.export || {};
  const rec = ex.reconcile || {};

  const choose = async (next) => {
    if (next === source || busy) return;
    if (!available.includes(next)) return;
    const ok = await uiConfirm({
      title: 'Change the metering source?',
      subtitle: d.key || 'billing.metering_source',
      body: `Billing and metering move from ${source} to ${next}, fleet-wide, within ~20s.`,
      tone: 'warn', confirmLabel: 'Switch', requireType: next,
    });
    if (!ok) return;
    setBusy(true); setMsg(null);
    try {
      const r = await apiFetch('/internal/admin/config/' + encodeURIComponent(d.key || 'billing.metering_source'), token, {
        method: 'PUT', body: JSON.stringify({ value: next }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      setMsg({ ok: true, text: 'metering source → ' + next });
      reload?.();
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };

  // Two positions and a knob that slides between them. `aria-checked` carries
  // the OpenMeter side so a screen reader gets the same two-state reading a
  // sighted operator does, and `aria-disabled` carries the lock.
  const on = source === 'openmeter';
  const pos = (name, label, usable) => html`<button
    key=${name}
    role="radio"
    aria-checked=${source === name}
    aria-disabled=${!usable || busy}
    disabled=${!usable || busy}
    title=${usable ? '' : (d.lockedReason || '')}
    onClick=${() => choose(name)}
    class=${'relative z-10 px-3 py-1 text-[11px] tracking-wide transition-colors '
      + (source === name ? 'text-zinc-950'
         : usable ? 'text-zinc-400 hover:text-zinc-200 cursor-pointer'
         : 'text-zinc-600 cursor-not-allowed')}>${label}</button>`;

  return html`
    <div class="border border-zinc-800 p-4 mb-4">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div>
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">metering + billing source</div>
          <div class="text-zinc-300 text-xs mt-0.5">Which system prices, debits and enforces.</div>
        </div>
        <div class="relative inline-flex items-stretch border border-zinc-700 bg-zinc-900" role="radiogroup"
             aria-label="Metering and billing source"
             style=${{ opacity: busy ? 0.6 : 1 }}>
          <!-- the knob: one element that slides, so the two positions read as
               one switch rather than as two buttons that happen to be adjacent -->
          <div aria-hidden="true" class="absolute inset-y-0 left-0 bg-brand-500 transition-transform duration-200"
               style=${{ width: '50%', transform: on ? 'translateX(100%)' : 'translateX(0)' }}></div>
          ${pos('native', 'Native', available.includes('native'))}
          ${pos('openmeter', 'OpenMeter', available.includes('openmeter'))}
        </div>
        ${locked && html`<div class="text-[11px] text-amber-400/90" style=${{ maxWidth: '38rem' }}>
          ${d.lockedReason || 'OpenMeter cannot be authoritative in this build.'}
        </div>`}
      </div>

      <!-- What the shadow export is DOING, so "observe-only" is a state an
           operator can see rather than a claim they have to take on faith. -->
      <div class="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
        <span class=${'badge ' + (ex.samplerRunning ? 'b-run' : 'b-mut')}>sampler ${ex.samplerRunning ? 'running' : 'stopped'}</span>
        <span class=${'badge ' + (d.shadow?.captureEnabled ? 'b-run' : 'b-mut')}>capture ${d.shadow?.captureEnabled ? 'on' : 'off'}</span>
        <span class=${'badge ' + (d.shadow?.deliveryEnabled ? 'b-run' : 'b-mut')}>delivery ${d.shadow?.deliveryEnabled ? 'on' : 'off'}</span>
        <span class=${'badge ' + (d.shadow?.reconcileEnabled ? 'b-run' : 'b-mut')}>reconcile ${d.shadow?.reconcileEnabled ? 'on' : 'off'}</span>
        <span class="text-zinc-500">meters ${(d.shadow?.meters || []).join(', ') || 'none'}</span>
        <span class="text-zinc-600">·</span>
        <span class="text-zinc-500 tabular-nums">pending ${Number(ex.pending || 0).toLocaleString()}${ex.pendingCapped ? '+' : ''}</span>
        <span class="text-zinc-500 tabular-nums">oldest ${Number(ex.oldestPendingSec || 0)}s</span>
        ${Number(ex.quarantined || 0) > 0 && html`<span class="badge b-stop">quarantined ${ex.quarantined}</span>`}
        ${ex.shedding && html`<span class="badge b-stop">shedding at ceiling</span>`}
        <span class="text-zinc-600">·</span>
        <span class="text-zinc-500 tabular-nums">
          reconcile ${Number(rec.lastSuccessAgeSec ?? -1) < 0 ? 'never run' : Number(rec.lastSuccessAgeSec) + 's ago'}
          ${rec.totals ? ` · ${rec.totals.match} match / ${rec.totals.mismatch} mismatch / ${rec.totals.gap} gap / ${rec.totals.pending} pending` : ''}
        </span>
        ${rec.totals && rec.totals.mismatch > 0 && html`<span class="badge b-stop">parity disagrees</span>`}
      </div>
      ${msg && html`<div class=${"mt-3 text-xs px-3 py-1.5 rounded " + (msg.ok ? "bg-emerald-900/30 text-emerald-300" : "bg-red-900/30 text-red-300")}>${msg.text}</div>`}
    </div>`;
};

const BillingView = ({ token }) => {
  // 5 min, not 30 s. This is a 24-hour revenue aggregate over billing_events
  // (999 MB on prod) — it does not meaningfully change inside a 30-second
  // window, and polling it at that rate from an open tab was recomputing the
  // whole day's GROUP BY 120 times an hour. The server also caches and
  // single-flights it now (analyticsCache.ts); this halves the work again.
  const { data, err, loading } = useFetch('/internal/admin/billing.json?hours=24', token, 300000);
  if (loading && !data) return html`<div>
    <${MeteringSourceSwitch} token=${token} />
    <${SkelTable} heads=${['org', 'cpu·s', 'ram·mb·s', 'requests', 'usd']} cols=${[{ w: 180, cls: 'font-mono' }, { w: 80, num: true }, { w: 100, num: true }, { w: 60, num: true }]} n=${12} />
  </div>`;
  if (err) return html`<div class="p-4 text-red-400 text-xs">${err}</div>`;
  const rows = data || [];
  return html`
    <div>
      <${MeteringSourceSwitch} token=${token} />
      <div class="px-3 py-2 border-b border-zinc-800 text-[11px] text-zinc-500">last 24 h · all orgs</div>
      ${rows.length === 0
        ? html`<div class="p-8 text-center text-xs text-zinc-500">no billing events recorded yet.</div>`
        : html`
          <div class="table-scroll">
          <table class="w-full text-xs data-table">
            <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
              <th>org</th><th>cpu·s</th><th>ram·mb·s</th><th>requests</th><th>usd</th>
            </tr></thead>
            <tbody class="divide-y divide-zinc-900">${rows.map((b, i) => html`
              <tr key=${i}>
                <td class="text-zinc-300 font-mono">${(b.orgId || b.org_id || '').slice(0, 24)}</td>
                <td class="tabular-nums text-zinc-300">${Number(b.cpuSeconds || b.cpu_seconds || 0).toLocaleString()}</td>
                <td class="tabular-nums text-zinc-300">${Number(b.ramMbSeconds || b.ram_mb_seconds || 0).toLocaleString()}</td>
                <td class="tabular-nums text-zinc-300">${Number(b.requests || 0).toLocaleString()}</td>
                <td class="tabular-nums text-emerald-300">$${(Number(b.microsTotal || b.micros_total || 0)/1_000_000).toFixed(6)}</td>
              </tr>`)}</tbody></table></div>`}
    </div>`;
};

// ── TERMINAL modal ───────────────────────────────────────────────────────
const TerminalModal = (props) => html`
  <${React.Suspense} fallback=${html`<${ModalLoading} title="terminal" onClose=${props.onClose} />`}>
    <${LazyTerminalModal} ...${props} />
  <//>`;

// ── CAPACITY ─────────────────────────────────────────────────────────────
// Cluster capacity dashboard. The one operators look at to answer "do we
// need to buy more hosts?". Three layers:
//   1. Recommendation banner — 🟢 / 🟡 / 🔴 + one-line reason
//   2. Numbers — CPU%, RAM%, hosts ready, running, pool, headroom, fails/h
//   3. Per-host utilization bars + 24-h sandbox-creation sparkline +
//      recent no-capacity rejections
//
// All numbers come from /internal/admin/capacity.json which is recomputed
// per request (cheap queries, no caching). Polled every 5 s here.

const fmtBytesMB = (mb) => {
  if (!mb && mb !== 0) return '—';
  if (mb < 1024) return mb.toFixed(0) + ' MiB';
  if (mb < 1024 * 1024) return (mb / 1024).toFixed(1) + ' GiB';
  return (mb / 1024 / 1024).toFixed(2) + ' TiB';
};

const RecBanner = ({ rec }) => {
  if (!rec) return null;
  const tone = {
    ok:       { cls: 'border-emerald-700/40 bg-emerald-950/30 text-emerald-300', Icon: CheckCircle2,   tag: 'allocation headroom available' },
    consider: { cls: 'border-amber-700/40   bg-amber-950/30   text-amber-300',   Icon: AlertTriangle,  tag: 'review placement' },
    buy_now:  { cls: 'border-red-700/40     bg-red-950/30     text-red-300',     Icon: AlertCircle,    tag: 'allocation headroom exhausted' },
  }[rec.action] || { cls: 'border-zinc-800 bg-black text-zinc-400', Icon: AlertCircle, tag: rec.action };
  return html`
    <div class=${`flex flex-wrap items-center gap-x-3 gap-y-1 border px-4 py-3 ${tone.cls}`}>
      <${tone.Icon} className="w-4 h-4 shrink-0" strokeWidth=${1.5} />
      <div class="text-[11px] uppercase tracking-wider font-medium">${tone.tag}</div>
      <div class="text-xs opacity-80">${rec.reason || ''}</div>
    </div>`;
};

const Sparkline = ({ points }) => {
  const ct = chartTheme(React.useContext(ChartThemeCtx));
  if (!points?.length) return html`<div class="text-[11px] text-zinc-600">no data yet</div>`;
  // 24 buckets — pad missing hours with zero so the line covers a full day.
  const now = new Date();
  const hours = [];
  for (let i = 23; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 3600_000);
    t.setMinutes(0, 0, 0);
    const key = t.toISOString().slice(0, 13);
    const hit = points.find(p => new Date(p.hour).toISOString().startsWith(key));
    hours.push({ t, n: hit?.n || 0 });
  }
  const max = Math.max(1, ...hours.map(h => h.n));
  const w = 100 / hours.length;
  return html`<div>
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="w-full h-16">
      ${hours.map((h, i) => {
        const bh = max ? (h.n / max) * 28 : 0;
        return html`<rect key=${i} x=${i * w} y=${30 - bh} width=${w - 0.5} height=${bh} fill=${ct.spark} />`;
      })}
    </svg>
    <div class="flex justify-between text-[9px] text-zinc-600 mt-1 px-0.5">
      <span>24h ago</span><span>peak ${max}/h</span><span>now</span>
    </div>
  </div>`;
};

// One row per host: RAM and CPU, sold and real, each a short bar and a number.
// Colour shifts amber → red as a host nears saturation, so the eye lands on the
// worst host first. (Was a tall card per host: 8 hosts filled a screen.)
const miniBar = (pct, color, text, title) => html`<div class="flex items-center gap-2 min-w-[150px]" title=${title || ''}>
  <div class="w-16 h-1.5 bg-zinc-900 shrink-0"><div class=${`h-full ${color}`} style=${{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }} /></div>
  <span class="tabular-nums text-zinc-300">${text}</span>
</div>`;
const HostBars = ({ hosts, memRefusePct }) => {
  if (!hosts?.length) return html`<div class="p-6 text-center text-xs text-zinc-500">no live hosts</div>`;
  return html`<div class="table-scroll"><table class="w-full text-[11px] data-table">
    <thead class="text-zinc-500"><tr class="text-left">
      <th>host</th><th>RAM sold</th><th>RAM real</th><th>CPU sold</th><th>CPU real</th><th class="text-right">state</th>
    </tr></thead>
    <tbody class="divide-y divide-zinc-900">
      ${hosts.map(h => {
        const ramPct = h.ramTotalMb ? Math.round(100 * h.ramAllocatedMb / h.ramTotalMb) : 0;
        const cpuPct = h.cpuTotal ? Math.round(100 * h.cpuAllocated / h.cpuTotal) : 0;
        // Measured in the heartbeat; NULL until the host-agent reports it (shown as n/a, never 0).
        const realPct = typeof h.cpuUsedPct === 'number' ? h.cpuUsedPct : null;
        const realMem = typeof h.memUsedPct === 'number' ? h.memUsedPct : null;
        const beat = h.lastHeartbeat && (Date.now() - new Date(h.lastHeartbeat).getTime() < 60_000);
        // Against the LIVE refuse gate the scheduler enforces, not a hardcoded line.
        const memGate = h.memRefusePct ?? memRefusePct;
        const memRefused = realMem != null && memGate != null && realMem >= memGate;
        const tone = (v) => (v == null ? 'bg-zinc-700' : v > 85 ? 'bg-red-500' : v > 70 ? 'bg-amber-500' : 'bg-emerald-500');
        const limit = h.ramLimitMb != null ? `new-placement limit ${(h.ramLimitMb / 1024).toFixed(1)} GiB · ${(h.ramHeadroomMb / 1024).toFixed(1)} GiB left` : '';
        return html`<tr key=${h.id}>
          <td><div class="text-zinc-300 font-mono" title=${h.id}>${h.id.slice(0, 22)}</div>
            <div class="text-[10px] text-zinc-600">${[h.zone && h.zone !== h.region ? h.zone : null, h.family].filter(Boolean).join(' · ') || '—'}</div></td>
          <td>${miniBar(ramPct, tone(ramPct), `${ramPct}% · ${(h.ramAllocatedMb / 1024).toFixed(0)}/${(h.ramTotalMb / 1024).toFixed(0)} GiB`, limit)}</td>
          <td>${miniBar(realMem, memRefused ? 'bg-red-500' : memGate != null && realMem > memGate - 15 ? 'bg-amber-500' : tone(realMem == null ? null : 0),
            realMem == null ? 'n/a' : `${realMem.toFixed(0)}%${memRefused ? ' · refused' : ''}`, memGate != null ? `refuse gate ${memGate}%` : '')}</td>
          <td>${miniBar(cpuPct, cpuPct > 85 ? 'bg-red-500' : cpuPct > 70 ? 'bg-amber-500' : 'bg-zinc-400', `${cpuPct}% · ${h.cpuAllocated}/${h.cpuTotal}`)}</td>
          <td>${miniBar(realPct, tone(realPct), realPct == null ? 'n/a' : `${realPct.toFixed(0)}% · ld ${h.load1?.toFixed(1) ?? '—'}`)}</td>
          <td class="text-right whitespace-nowrap"><${Badge} state=${beat ? h.state : 'lost'}>${beat ? h.state : 'no hb'}<//>
            <div class="text-[10px] text-zinc-600 mt-0.5">${ageStr(h.lastHeartbeat)}</div></td>
        </tr>`;
      })}
    </tbody>
  </table></div>`;
};

// ── CAPACITY PLAN ───────────────────────────────────────────────────────
// The demand side next to the supply above: what every org is allowed (its
// finite tier pool), what it used over 7 days, the sum of the limits sold
// against the hosts that exist, and how many hosts of which shape to buy.
// /internal/admin/capacity-plan.json (capacityPlan.ts). Prod 2026-11-02: one
// org's unlimited pool took 1.3 TB of the shared fleet and nothing said so.
const gib = (mb) => (mb == null ? '—' : `${Math.round(mb / 1024).toLocaleString()} GB`);
const resText = (r) => (r ? `${r.cpu.toLocaleString()} vCPU · ${gib(r.ramMb)}` : '—');
const PLAN_TONE = {
  ok:       { cls: 'border-emerald-700/40 bg-emerald-950/30 text-emerald-300', Icon: CheckCircle2, tag: 'enough capacity' },
  buy:      { cls: 'border-amber-700/40 bg-amber-950/30 text-amber-300', Icon: AlertTriangle, tag: 'plan a host' },
  critical: { cls: 'border-red-700/40 bg-red-950/30 text-red-300', Icon: AlertCircle, tag: 'over capacity' },
  no_data:  { cls: 'border-zinc-800 bg-black text-zinc-400', Icon: AlertCircle, tag: 'no samples yet' },
};

// On every admin tab: a one-line bar ONLY when a pool is critical right now
// (allocated at the critical share of supply). A planning signal ("buy a host
// for next week") lives on the overview, not on every page: the bar used to
// show "OVER CAPACITY · 5 hosts to buy" at 27% RAM sold (2026-11-09), and an
// alarm that is always on is read as noise.
const CapacityAlertBar = ({ token, onOpen }) => {
  const { data } = useFetch('/internal/admin/capacity-plan.json?regions=all', token, 120000);
  const hot = (data?.plans || []).flatMap((p) => (p.pools || []).filter((x) => x.status === 'critical').map((x) => ({ ...x, region: p.region })));
  if (!hot.length) return null;
  return html`<div role="status" class="px-3 py-1.5 text-[11px] border-b border-red-800/50 bg-red-950/40 text-red-300">
    <button onClick=${onOpen} class="w-full text-left flex items-center gap-2">
      <${AlertCircle} className="w-3.5 h-3.5 shrink-0" strokeWidth=${1.5} />
      <span class="font-medium uppercase tracking-wider">over capacity</span>
      <span class="truncate opacity-90">${hot.map((x) => `${x.region}/${x.pool} ${x.utilization_now_pct}% allocated`).join(' · ')} · open the capacity plan</span>
    </button>
  </div>`;
};

const FINDING_TONE = { critical: 'text-red-300', warning: 'text-amber-300', info: 'text-zinc-400' };

// ── sold vs used (hostUsage.ts, /internal/admin/host-usage.json) ─────────
// The numbers an overcommit decision reads: of the RAM a pool has SOLD, how
// much the guests hold resident; how close the worst host came to the lines
// where placement refuses and tenants stall; the RAM ratio the measurements
// support beside the one configured. Sampled every 5 minutes, kept 400 days.
const USAGE_WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d'], [2160, '90 d']];
const usagePct = (v) => (v == null ? '—' : `${v}%`);
const usageRatio = (v) => (v == null ? '—' : `${v}×`);
const usageResidency = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const HostUsageView = ({ token }) => {
  const [hours, setHours] = useState(168);
  const { data, err, loading } = useFetch(`/internal/admin/host-usage.json?regions=all&hours=${hours}`, token, 60000);
  const theme = React.useContext(ChartThemeCtx);
  const ct = chartTheme(theme);
  const fmtTs = (iso) => {
    const d = new Date(iso);
    return hours <= 48
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };
  const windowPicker = html`<div class="flex gap-1" role="group" aria-label="Usage window">
    ${USAGE_WINDOWS.map(([h, label]) => html`<button key=${h} type="button" aria-pressed=${hours === h}
      class=${'px-1.5 py-0.5 text-[11px] border ' + (hours === h ? 'border-zinc-500 text-zinc-200' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300')}
      onClick=${() => setHours(h)}>${label}</button>`)}
  </div>`;
  if (loading && !data) return html`<${SkelChart} height=${160} />`;
  if (err) return html`<div class="p-3 text-red-400 text-xs border border-red-900/50">sold vs used: ${err}</div>`;
  if (!data) return null;
  const refuse = data.thresholds?.host_ram_refuse_pct;
  const sliceRefuse = data.thresholds?.vm_slice_refuse_pct;
  return html`<div class="space-y-2" aria-label="Sold vs used">
    ${(data.unavailableRegions || []).length > 0 && html`<div role="status" class="border border-amber-700 p-3 text-xs text-amber-400">
      Sold vs used incomplete: ${data.unavailableRegions.map((r) => `${r.region} (${r.error})`).join(', ')}.
    </div>`}
    ${!data.pools.length && html`<${Card} title="sold vs used" action=${windowPicker}>
      <div class="p-6 text-center text-xs text-zinc-500">no samples in this window yet · the planner writes one row per host every 5 minutes</div>
    <//>`}
    ${data.pools.map((p) => {
      const s = p.summary;
      const chart = p.series.map((x) => ({ ts: x.ts, physical: x.ram_physical_mb / 1024, sold: x.ram_sold_mb / 1024, used: x.ram_used_mb / 1024 }));
      const headroom = s.supported_ram_ratio != null && s.supported_ram_ratio > s.configured_ram_ratio;
      const hosts = data.hosts.filter((h) => h.region === p.region && h.pool === p.pool);
      return html`<${Card} key=${`${p.region}/${p.pool}`} title=${`sold vs used · ${p.region} · ${p.pool} · ${p.hosts_now} host${p.hosts_now === 1 ? '' : 's'}`} action=${windowPicker}>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-px bg-zinc-800 border-b border-zinc-800 text-[11px]">
          <div class="bg-zinc-950 px-3 py-2"><div class="text-zinc-500">guest RAM resident, of sold</div>
            <div class="text-lg tabular-nums">${usageResidency(s.residency_p50)}</div>
            <div class="text-zinc-600 tabular-nums">p95 ${usageResidency(s.residency_p95)} · worst VM ${usageResidency(s.vm_residency_max)}</div></div>
          <div class="bg-zinc-950 px-3 py-2"><div class="text-zinc-500">RAM ratio: configured → supported</div>
            <div class=${'text-lg tabular-nums ' + (s.supported_ram_ratio == null ? '' : headroom ? 'text-emerald-400' : 'text-amber-400')}>${usageRatio(s.configured_ram_ratio)} → ${usageRatio(s.supported_ram_ratio)}</div>
            <div class="text-zinc-600 tabular-nums">sold now ${usageRatio(s.ram_sold_ratio_now)} of physical · non-guest p95 ${usagePct(s.non_vm_pct_p95)}</div></div>
          <div class="bg-zinc-950 px-3 py-2"><div class="text-zinc-500">worst host memory · refuse ${usagePct(refuse)}</div>
            <div class=${'text-lg tabular-nums ' + pctColor(s.host_mem_used_pct_max)}>${usagePct(s.host_mem_used_pct_max)}</div>
            <div class="text-zinc-600 tabular-nums">VM slice max ${usagePct(s.slice_pct_max)} · stall ${usagePct(sliceRefuse)}</div></div>
          <div class="bg-zinc-950 px-3 py-2"><div class="text-zinc-500">CPU: sold of advertised → measured</div>
            <div class="text-lg tabular-nums">${s.cpu_sold_ratio_now == null ? '—' : `${Math.round(s.cpu_sold_ratio_now * 100)}%`} → ${usagePct(s.cpu_used_pct_p95)}</div>
            <div class="text-zinc-600 tabular-nums">host p95 · max ${usagePct(s.cpu_used_pct_max)} · ratio ${usageRatio(s.configured_cpu_ratio)}</div></div>
        </div>
        <div class="px-2 pt-2"><${UsageChart} data=${chart} ct=${ct} theme=${theme} fmtTs=${fmtTs} /></div>
        <div class="px-3 pb-2 text-[10px] text-zinc-600"><span class="text-zinc-500">dashed: physical · gold: sold · solid: resident in guests</span> · ${s.samples} points · ${data.step_seconds >= 3600 ? `${data.step_seconds / 3600} h` : `${data.step_seconds / 60} min`} steps · supported ratio = (refuse ${usagePct(refuse)} − non-guest p95) ÷ residency p95</div>
        ${hosts.length > 0 && html`<div class="table-scroll border-t border-zinc-800">
        <table class="w-full text-[11px] data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>host</th><th>physical</th><th>sold</th><th>resident</th><th>VM p50 / p90 / max</th><th>host mem</th><th>VM slice</th><th>CPU</th><th>VMs</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${hosts.map((h) => html`<tr key=${h.host_id}>
              <td class="font-mono text-zinc-300">${h.host_id}<div class="text-[10px] text-zinc-600" title="free page reporting: which cold boots return freed guest memory (off, root-volume boots, all boots)">free pages: ${h.free_page_reporting ?? '—'}</div></td>
              <td class="tabular-nums">${gib(h.ram_physical_mb)}</td>
              <td class="tabular-nums">${gib(h.ram_sold_mb)}</td>
              <td class="tabular-nums">${gib(h.vm_used_mb)}<div class="text-[10px] text-zinc-600">${usageResidency(h.residency)} of ${gib(h.vm_declared_mb)}</div></td>
              <td class="tabular-nums text-zinc-400">${usageResidency(h.residency_p50)} / ${usageResidency(h.residency_p90)} / ${usageResidency(h.residency_max)}</td>
              <td class=${'tabular-nums ' + pctColor(h.mem_used_pct)}>${usagePct(h.mem_used_pct)}</td>
              <td class=${'tabular-nums ' + pctColor(h.slice_pct)}>${usagePct(h.slice_pct)}</td>
              <td class=${'tabular-nums ' + pctColor(h.cpu_used_pct)}>${usagePct(h.cpu_used_pct)}<div class="text-[10px] text-zinc-600">${h.vm_cpu_cores ?? '—'} of ${h.cpu_sold} vCPU sold</div></td>
              <td class="tabular-nums text-zinc-400">${h.running} running${h.stopped ? html`<div class="text-[10px] text-zinc-600">${h.stopped} stopped · ${h.vm_sampled} sampled</div>` : html`<div class="text-[10px] text-zinc-600">${h.vm_sampled} sampled</div>`}</td>
            </tr>`)}
          </tbody>
        </table>
        </div>`}
      <//>`;
    })}
  </div>`;
};

const CapacityPlanView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/capacity-plan.json?regions=all', token, 60000);
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  if (loading && !data) return html`<${SkelChart} height=${120} />`;
  if (err) return html`<div class="p-3 text-red-400 text-xs border border-red-900/50">capacity plan: ${err}</div>`;
  if (!data) return null;
  const applySuggested = async (o) => {
    const ok = await uiConfirm({
      title: `Set ${o.name || o.org_id}'s pool`,
      body: `Total ${o.suggested_cap.cpu} vCPU · ${gib(o.suggested_cap.ramMb)} RAM · ${o.suggested_cap.diskGb} GB disk (7-day peak × 1.35). `
        + `Today: ${resText(o.cap)}. Creates past the new pool get 429 pool_exceeded.`,
    });
    if (!ok) return;
    setBusy(o.org_id); setMsg(null);
    try {
      await patchOrgOverride(apiFetch, token, o.org_id, { set: {
        maxTotalCpu: o.suggested_cap.cpu, maxTotalRamMb: o.suggested_cap.ramMb, maxTotalDiskGb: o.suggested_cap.diskGb,
      } });
      setMsg({ ok: true, text: `${o.name || o.org_id}: pool set · applies within ~20 s, the plan refreshes in 5 min` });
      await reload();
    } catch (e) { setMsg({ ok: false, text: `${o.name || o.org_id}: ${e.message}` }); }
    finally { setBusy(null); }
  };
  return html`<div class="space-y-2" aria-label="Capacity plan">
    ${msg && html`<div class=${'text-xs px-3 py-1.5 ' + (msg.ok ? 'bg-emerald-900/30 text-emerald-300' : 'bg-red-900/30 text-red-300')}>${msg.text}</div>`}
    ${(data.unavailableRegions || []).length > 0 && html`<div role="status" class="border border-amber-700 p-3 text-xs text-amber-400">
      Capacity plan incomplete: ${data.unavailableRegions.map((r) => `${r.region} (${r.error})`).join(', ')}.
    </div>`}
    ${(data.plans || []).map((plan) => {
      const tone = PLAN_TONE[plan.status] || PLAN_TONE.no_data;
      const toBuy = plan.pools.filter((p) => p.hosts_to_buy > 0);
      // Pool status and its reason are in the table below; findings add only what the table does not say.
      const notes = (plan.findings || []).filter((f) => !f.key.startsWith('pool_buy:') && !f.key.startsWith('pool_critical:'));
      const active = plan.orgs.filter((o) => o.now.ramMb > 0 || o.denials_1h > 0 || o.peak_cap_pct >= 80);
      return html`<${Card} key=${plan.region} title=${`capacity plan · ${plan.region} · last ${plan.window_days} days`}>
        <div class=${`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 ${tone.cls}`}>
          <${tone.Icon} className="w-4 h-4 shrink-0" strokeWidth=${1.5} />
          <div class="text-[11px] uppercase tracking-wider font-medium">${tone.tag}</div>
          <div class="text-xs opacity-80">${toBuy.length
            ? toBuy.map((p) => `${p.pool}: ${p.hosts_to_buy} × ${p.host_shape ? `${p.host_shape.cpu} vCPU · ${gib(p.host_shape.ramMb)}` : 'host'}`).join(' · ')
            : plan.status === 'critical' ? 'allocation is at the critical share of supply now' : 'no host to buy'}</div>
          <div class="text-[11px] opacity-70 ml-auto tabular-nums">${plan.overbooking.ram}× RAM sold vs supply</div>
        </div>
        <div class="table-scroll">
        <table class="w-full text-[11px] data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>pool</th><th>hosts</th><th>supply</th><th>allocated now</th><th>peak (capped)</th><th>peak (as used)</th><th>required</th><th>buy</th><th>full in</th><th>status</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${plan.pools.map((p) => html`<tr key=${p.pool}>
              <td class="font-mono text-zinc-300">${p.pool}</td>
              <td class="tabular-nums">${p.hosts}${p.host_shape && html`<div class="text-[10px] text-zinc-600">${p.host_shape.cpu} vCPU · ${gib(p.host_shape.ramMb)}</div>`}</td>
              <td class="tabular-nums">${resText(p.supply)}</td>
              <td class="tabular-nums"><span class=${pctColor(p.utilization_now_pct)}>${p.utilization_now_pct}%</span><div class="text-[10px] text-zinc-600">${resText(p.allocated_now)}</div></td>
              <td class="tabular-nums">${resText(p.demand.peak)}<div class="text-[10px] text-zinc-600">p95 ${resText(p.demand.p95)}</div></td>
              <td class="tabular-nums text-zinc-500">${resText(p.demand.peak_uncapped)}</td>
              <td class="tabular-nums">${resText(p.required)}</td>
              <td class=${'tabular-nums ' + (p.hosts_to_buy ? 'text-amber-300' : 'text-zinc-500')}>${p.hosts_to_buy}</td>
              <td class="tabular-nums text-zinc-400">${p.days_to_full == null ? '—' : `${p.days_to_full} d`}</td>
              <td title=${p.reason}><span class=${(PLAN_TONE[p.status] || PLAN_TONE.no_data).cls.split(' ').filter((c) => c.startsWith('text-')).join(' ')}>${p.status}</span></td>
            </tr>`)}
          </tbody>
        </table>
        </div>
        ${notes.length > 0 && html`<details class="border-t border-zinc-800">
          <summary class="px-3 py-2 text-[11px] text-zinc-400 cursor-pointer select-none">${notes.length} note${notes.length === 1 ? '' : 's'}</summary>
          <ul class="px-3 pb-2 space-y-1" aria-label="Capacity findings">
            ${notes.map((f) => html`<li key=${f.key} class=${'text-[11px] ' + (FINDING_TONE[f.severity] || 'text-zinc-400')}>${f.message}</li>`)}
            <li class="text-[11px] text-zinc-500">Limits sold ${resText(plan.committed)} against supply ${resText(plan.supply)}. A new org gets ${resText(plan.signup_pool)}; no org may hold more than its share of the region.</li>
          </ul>
        </details>`}
        <details class="border-t border-zinc-800">
          <summary class="px-3 py-2 text-[11px] text-zinc-400 cursor-pointer select-none">orgs · limit vs use · ${active.length} using compute${plan.orgs.length > active.length ? ` of ${plan.orgs.length}` : ''}</summary>
        <div class="table-scroll">
        <table class="w-full text-[11px] data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>org</th><th>tier</th><th>pool (enforced)</th><th>now</th><th>p95</th><th>peak</th><th>peak / limit</th><th>refused 1 h</th><th>suggested pool</th><th></th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${active.map((o) => html`<tr key=${o.org_id}>
              <td><div class="text-zinc-200">${o.name || '—'}</div><div class="font-mono text-[10px] text-zinc-600">${o.org_id}</div></td>
              <td class="font-mono text-zinc-400">${o.tier || 'default'}</td>
              <td class="tabular-nums">${resText(o.cap)}<div class="text-[10px] text-zinc-600">${o.cap.diskGb.toLocaleString()} GB disk${o.clamped ? html`<span> · <span class="text-amber-300" title=${`tier/override: ${resText(o.configured_cap)}; region share ceiling: ${resText(o.share_ceiling)}`}>held to region share</span></span>` : ''}</div></td>
              <td class="tabular-nums">${resText(o.now)}</td>
              <td class="tabular-nums">${resText(o.p95)}</td>
              <td class="tabular-nums">${resText(o.peak)}</td>
              <td class=${'tabular-nums ' + pctColor(o.peak_cap_pct)}>${o.peak_cap_pct}%</td>
              <td class=${'tabular-nums ' + (o.denials_1h ? 'text-amber-300' : 'text-zinc-600')}>${o.denials_1h}</td>
              <td class="tabular-nums text-zinc-400">${resText(o.suggested_cap)}</td>
              <td class="text-right"><${UiButton} variant="secondary"
                disabled=${busy === o.org_id} onClick=${() => applySuggested(o)}>${busy === o.org_id ? '…' : 'set pool'}<//></td>
            </tr>`)}
            ${!active.length && html`<tr><td colspan="10" class="text-center text-zinc-600 py-3">no org is using compute in this region now</td></tr>`}
          </tbody>
        </table>
        </div>
        </details>
      <//>`;
    })}
  </div>`;
};

// Retries of one refused create arrive as a burst of identical rows (the CI runners' CI
// runners: 15 in a minute). One row per (org, shape, pool, reasons), newest first,
// with the count, the time span and the source IPs.
const groupRejections = (rows) => {
  const m = new Map();
  for (const r of rows || []) {
    const reasons = [...new Set((r.excludedHosts || []).map((h) => h.reason))].sort().join(',');
    const k = [r.orgId, r.resourceId, r.pool, r.poolFallback, reasons].join('|');
    const g = m.get(k);
    if (!g) m.set(k, { ...r, count: 1, firstAt: r.createdAt, ips: r.ip ? [r.ip] : [] });
    else {
      g.count++;
      if (new Date(r.createdAt) < new Date(g.firstAt)) g.firstAt = r.createdAt;
      if (new Date(r.createdAt) > new Date(g.createdAt)) g.createdAt = r.createdAt;
      if (r.ip && !g.ips.includes(r.ip)) g.ips.push(r.ip);
    }
  }
  return [...m.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
};

const CapacityView = ({ token }) => {
  const { data, err, loading } = useFetch('/internal/admin/capacity.json?regions=all', token, 5000);
  if (loading && !data) return html`<div class="fade-in space-y-3">
    <${SkelStatRow} n=${6} cols=${6} />
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-2"><${SkelChart} height=${200} /><${SkelChart} height=${200} /></div>
    <${SkelTable} heads=${['when', 'org', 'shape', 'region', 'reason']} cols=${[{ w: 90 }, { w: 140, cls: 'font-mono' }, { w: 100 }, { w: 80 }, { w: 200 }]} n=${6} />
  </div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data) return null;
  const { cluster: cc, hosts, recent_no_capacity: nc, hourly_created, recommendation } = data;
  const rejectionSummary = data.rejection_summary;
  // A refusal whose caller pinned a dedicated pool with pool_fallback 'none'
  // is that pool being full, not the fleet: the caller declined the general
  // hosts. the CI runners do it on purpose (fast 4 vCPU first, then 2 vCPU
  // on general ~0.3 s later), so counting them here raised the amber banner
  // hundreds of times a day over hosts that were 70% free.
  const optedOut = rejectionSummary?.last_5_min_opted_out || 0;
  const recentFailures = (rejectionSummary?.last_5_min || 0) - optedOut;
  const datacenters = groupHostsByDatacenter(hosts);
  const incomplete = !!data.unavailableRegions?.length;
  // Real CPU% averaged across hosts (from /proc/stat in heartbeat). Distinct
  // from `cpu_pct` (declared-vCPU / advertised), this measures actual saturation.
  const realCpu = cc.cpu_used_pct_avg;
  const realMem = cc.mem_used_pct_avg;
  const memPeak = cc.mem_used_pct_max;
  // Capacity already counts states. Keep this optional during a rolling API
  // upgrade instead of fetching all inventory just for one subtitle.
  const st = data.stats;
  const provisioning = st ? (st.provisioning || 0) + (st.starting || 0) + (st.resuming || 0) + (st.unarchiving || 0) : null;

  return html`
    <div class="space-y-3">
      ${incomplete && html`<div role="status" class="border border-amber-700 p-3 text-xs text-amber-400">
        Regional capacity incomplete: ${data.unavailableRegions.map(r => r.region + ' (' + r.error + ')').join(', ')}. Totals include responding regions only.
      </div>`}
      ${/* Only when placement headroom is gone NOW. "Headroom available" next to the
            plan's own status was a second, contradicting verdict on one screen. */''}
      ${recommendation?.action === 'buy_now' ? html`<${RecBanner} rec=${recommendation} />` : null}
      ${recentFailures > 0 && html`<div role="status" class="border border-amber-700 px-3 py-2 text-xs text-amber-400">
        ${recentFailures}${rejectionSummary.last_5_min_exact ? '' : '+'} create(s) refused for capacity in the last 5 minutes · reasons in the table below
      </div>`}

      <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-2">
        <${Stat} label="RAM sold"    value=${html`<span class=${pctColor(cc.ram_pct)}>${cc.ram_pct}%</span>`} sub=${`${(cc.ram_allocated_mb/1024).toFixed(0)} / ${(cc.ram_total_mb/1024).toFixed(0)} GiB`} />
        ${/* The tile that did not exist: RAM was sold-only up here while CPU had
              both, which is the same asymmetry the placement gate had. Headlines
              the PEAK, unlike the CPU tile next to it — refusal is per-host, so
              a fleet average stays calm while one host is already unplaceable,
              and the peak is the number that predicts the first refusal. */''}
        <${Stat} label="RAM real"    value=${html`<span class=${pctColor(memPeak)}>${memPeak == null ? '—' : `${Math.round(memPeak)}%`}</span>`} sub=${memPeak == null ? 'host-agent has no mem_used_pct' : `busiest host · avg ${realMem ?? '—'}% · ${cc.mem_refuse_pct == null ? 'regional gates' : `gate ${cc.mem_refuse_pct}%`}`} />
        <${Stat} label="CPU sold"    value=${html`<span class=${pctColor(cc.cpu_pct)}>${cc.cpu_pct}%</span>`} sub=${`${cc.cpu_allocated} / ${cc.cpu_total} vCPU sold`} />
        <${Stat} label="CPU real"    value=${html`<span class=${pctColor(realCpu)}>${realCpu == null ? '—' : `${realCpu}%`}</span>`} sub=${realCpu == null ? 'host-agent <heartbeat-old' : `peak ${cc.cpu_used_pct_max ?? '—'}%`} />
        <${Stat} label="hosts"        value=${cc.hosts_total} sub=${`${cc.hosts_ready} ready`} />
        <${Stat} label="running"      value=${cc.running_sbx} sub=${provisioning === null ? 'provisioning unavailable' : provisioning ? `+${provisioning} provisioning` : 'compute units'} />
        <${Stat} label="CPU/RAM slots" value=${cc.headroom_std ?? '—'} sub=${cc.headroom_std == null ? 'regional standard sizes differ' : `× ${cc.std_ram_mb} MiB / ${cc.std_cpu} vCPU · other placement gates apply`} />
      </div>

      <${Card} title="compute units created · last 24h">
        <div class="px-3 py-2"><${Sparkline} points=${hourly_created} /></div>
      <//>

      <div>
        <${Card} title="hosts">
          <div class="divide-y divide-zinc-800">
            ${datacenters.map(group => html`<section key=${group.key} aria-label=${`Datacenter ${group.datacenter} · ${group.region}`}>
              <${DatacenterHeading} group=${group} />
              <${HostBars} hosts=${group.hosts} memRefusePct=${cc.mem_refuse_pct} />
            </section>`)}
            ${!datacenters.length && html`<div class="p-6 text-center text-xs text-zinc-500">no live hosts</div>`}
          </div>
        <//>
      </div>

      <${CapacityPlanView} token=${token} />

      <${HostUsageView} token=${token} />

      <${Card} title="recent 'no capacity' rejections · last hour">
        <div aria-label="Placement rejection history" class="px-3 py-2 text-[11px] text-zinc-500">
          ${rejectionSummary ? `${rejectionSummary.last_hour}${rejectionSummary.last_hour_exact ? '' : '+'} rejected attempts in the last hour · ` : ''}newest 50 shown${optedOut > 0 ? ` · ${optedOut} in the last 5 min pinned a full dedicated pool with no fallback (not a fleet shortage)` : ''}
        </div>
        ${(nc || []).length === 0
          ? html`<div class="p-4 text-[11px] text-zinc-600">no recorded no-capacity rejections in the last hour</div>`
          : html`
            <div class="table-scroll">
            <table class="w-full text-[11px]">
              <thead><tr class="text-left text-zinc-500 border-b border-zinc-800">
                <th class="py-1.5 px-3">when (UTC)</th><th class="text-right pr-3">×</th><th>org</th><th>requested shape</th><th class="px-3">recorded reason</th><th class="px-3">source IP</th>
              </tr></thead>
              <tbody>${groupRejections(nc).map((r, i) => html`
                <tr key=${i} class="border-b border-zinc-900">
                  <td class="py-1 px-3 text-zinc-500 tabular-nums whitespace-nowrap">${new Date(r.createdAt).toISOString().slice(11,19)}${r.count > 1 ? html`<span class="text-zinc-700"> – ${new Date(r.firstAt).toISOString().slice(11,19)}</span>` : ''}</td>
                  <td class="text-right pr-3 tabular-nums text-zinc-300">${r.count}</td>
                  <td class="font-mono text-zinc-400">${(r.orgId || '').slice(0, 18)}</td>
                  <td class="font-mono text-amber-400">${r.resourceId || ''}${r.pool ? html`<span class="text-violet-300"> · pool ${r.pool}${r.poolFallback === 'none' ? ' · no fallback' : ''}</span>` : ''}</td>
                  <td class="px-3 text-zinc-400">${r.excludedHosts?.length ? html`<details>
                    <summary>${[...new Set(r.excludedHosts.map(h => h.reason))].join(', ')}</summary>
                    ${r.excludedHosts.map(h => html`<div key=${h.host_id} class="py-1 font-mono text-[10px]">${h.host_id}: ${h.reason}${h.ram_limit_mb != null ? ` · RAM ${(h.ram_allocated_mb/1024).toFixed(1)} / ${(h.ram_limit_mb/1024).toFixed(1)} GiB limit` : ''}</div>`)}
                  </details>` : 'reason not recorded'}</td>
                  <td class="text-zinc-500">${r.ips.join(', ')}</td>
                </tr>`)}
              </tbody>
            </table></div>`}
      <//>
    </div>`;
};

// ── Region strip — how many running sandboxes sit in each region ──────────
// Server already folds datacenters -> public regions; we only colour + draw.
const REGION_COLORS = {
  'us-east': '#60a5fa', 'us': '#60a5fa',
  'eu-west': '#34d399', 'eu': '#34d399',
  'staging': '#fbbf24', 'stg': '#fbbf24',
  'unknown': '#71717a',
};
const REGION_FALLBACK = ['#a78bfa', '#f472b6', '#fb923c', '#22d3ee', '#a3e635'];
const regionColor = (r) => {
  if (REGION_COLORS[r]) return REGION_COLORS[r];
  let h = 0; const s = String(r);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return REGION_FALLBACK[h % REGION_FALLBACK.length];
};
const regionShort = (r) => ({ 'us-east': 'us', 'eu-west': 'eu', 'staging': 'stg', 'unknown': '?' })[r] || r;
// Merge region rows across orgs (for the cluster-wide strip) keeping it sorted.
const mergeRegions = (list) => {
  const m = new Map();
  for (const r of list || []) {
    const cur = m.get(r.region) || { region: r.region, running: 0, cpu: 0, ram: 0 };
    cur.running += Number(r.running) || 0; cur.cpu += Number(r.cpu) || 0; cur.ram += Number(r.ram) || 0;
    m.set(r.region, cur);
  }
  return [...m.values()].sort((a, b) => b.running - a.running);
};
// A thin proportional bar + per-region count chips. One line of signal, no box.
const RegionStrip = ({ regions, width = 120, cap = 4 }) => {
  const all = (regions || []).filter(r => Number(r.running) > 0);
  if (!all.length) return '';
  const total = all.reduce((s, r) => s + Number(r.running), 0);
  const shown = all.slice(0, cap);
  const restRun = all.slice(cap).reduce((s, r) => s + Number(r.running), 0);
  return html`
    <div class="mt-1 space-y-1" style=${{ maxWidth: width + 'px' }}>
      <div class="flex h-1 overflow-hidden rounded-sm bg-zinc-800" style=${{ width: width + 'px' }}>
        ${all.map(r => html`<div key=${r.region} title=${`${r.region} · ${r.running} running · ${r.cpu} vCPU`} style=${{ width: (Number(r.running) / total * 100).toFixed(2) + '%', background: regionColor(r.region) }}></div>`)}
      </div>
      <div class="flex flex-wrap gap-x-1.5 gap-y-0.5 text-[9px] leading-none text-zinc-400 whitespace-normal">
        ${shown.map(r => html`<span key=${r.region} class="whitespace-nowrap" title=${`${r.region} · ${r.cpu} vCPU · ${fmtBytesMB(r.ram)} RAM`}><span style=${{ color: regionColor(r.region) }}>●</span> ${regionShort(r.region)} <span class="text-zinc-300">${r.running}</span></span>`)}
        ${restRun ? html`<span class="whitespace-nowrap text-zinc-600">+${all.length - cap} ${restRun}</span>` : ''}
      </div>
    </div>`;
};

// ── TOP ORGS — who's driving load right now ──────────────────────────────
const TopOrgsView = ({ token }) => {
  const { data, err, loading } = useFetch('/internal/admin/top-orgs.json', token, 10000);
  const [sortKey, setSortKey] = useState('running');
  const [sortDir, setSortDir] = useState('desc');
  if (loading && !data) return html`<${SkelTable} heads=${['org', 'lifecycle', 'created', 'live compute', 'sandbox storage', 'templates']} cols=${[{ w: 220 }, { w: 150 }, { w: 100 }, { w: 130 }, { w: 160 }, { w: 200 }]} n=${8} />`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data?.length) return html`<div class="p-6 text-center text-xs text-zinc-500">no orgs with activity yet</div>`;

  const sortOptions = [
    ['running', 'running'], ['stopped', 'stopped'], ['archived', 'archived'], ['failed', 'failed'],
    ['created1h', 'created · 1h'], ['created24h', 'created · 24h'],
    ['ramMbLive', 'live RAM'], ['cpuLive', 'live CPU'], ['logicalDiskGb', 'logical disk'],
    ['snapshotManifestBytes', 'snapshot manifests'], ['readyTemplates', 'ready templates'],
    ['readyTemplateSourceBytes', 'template source'], ['inactiveReadyTemplates7d', 'inactive · 7d'],
    ['inactiveReadyTemplates30d', 'inactive · 30d'], ['neverUsedReadyTemplates', 'never used'],
    ['safeInactiveReadyTemplates7d', 'safe inactive · 7d'],
    ['safeInactiveReadyTemplateSourceBytes', 'safe inactive source'],
  ];
  const n = (o, k) => Number(o?.[k] ?? 0);
  const rows = [...data].sort((a, b) => {
    const d = n(a, sortKey) - n(b, sortKey);
    return (sortDir === 'asc' ? d : -d) || String(a.orgName || a.orgSlug || a.orgId).localeCompare(String(b.orgName || b.orgSlug || b.orgId));
  });
  const totals = data.reduce((a, o) => ({
    running: a.running + n(o, 'running'), ram: a.ram + n(o, 'ramMbLive'), cpu: a.cpu + n(o, 'cpuLive'),
    disk: a.disk + n(o, 'logicalDiskGb'), templates: a.templates + n(o, 'readyTemplates'),
    templateBytes: a.templateBytes + n(o, 'readyTemplateSourceBytes'), safe: a.safe + n(o, 'safeInactiveReadyTemplates7d'),
    safeBytes: a.safeBytes + n(o, 'safeInactiveReadyTemplateSourceBytes'),
  }), { running: 0, ram: 0, cpu: 0, disk: 0, templates: 0, templateBytes: 0, safe: 0, safeBytes: 0 });
  const clusterRegions = mergeRegions(data.flatMap(o => o.regions || []));
  return html`
    <div class="space-y-2">
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <${Stat} label="live compute" value=${`${totals.running} running`} sub=${`${totals.cpu} vCPU · ${fmtBytesMB(totals.ram)} RAM`} />
        <${Stat} label="sandbox allocation" value=${`${totals.disk} GiB`} sub="logical disk · not physical usage" />
        <${Stat} label="ready templates" value=${totals.templates} sub=${`${fmtBytes(totals.templateBytes)} source bytes`} />
        <${Stat} label="safe inactive · 7d" value=${totals.safe} sub=${`${fmtBytes(totals.safeBytes)} source · zero live refs`} />
      </div>
      ${clusterRegions.length ? html`
      <div class="flex items-center gap-3 px-1">
        <span class="text-[10px] uppercase tracking-wider text-zinc-600">running by region</span>
        <${RegionStrip} regions=${clusterRegions} width=${200} cap=${6} />
      </div>` : ''}
      <${UiAlert} variant="warning" actions=${html`<div class="flex items-center gap-1 shrink-0">
          <span class="text-zinc-600">sort</span>
          <${PlatinumSelect} className="bg-zinc-950 border border-zinc-800 px-2 py-1 text-zinc-300" value=${sortKey} onChange=${e => setSortKey(e.target.value)}>
            ${sortOptions.map(([key, label]) => html`<option key=${key} value=${key}>${label}</option>`)}
          <//>
          <button class="border border-zinc-800 px-2 py-1 text-zinc-400 hover:text-zinc-200" onClick=${() => setSortDir(d => d === 'desc' ? 'asc' : 'desc')} title="toggle sort direction">${sortDir === 'desc' ? '↓' : '↑'}</button>
        </div>`}>
        Disk is logical allocation. Template bytes are source sizes. CAS chunks are deduplicated, so sums are not physical usage or guaranteed reclaim.
      <//>
      <div class="table-scroll">
      <table class="w-full text-[11px] data-table">
        <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
          <th>org</th><th>lifecycle</th><th>created</th><th>live compute</th><th>sandbox storage</th><th>ready templates</th>
        </tr></thead>
        <tbody class="divide-y divide-zinc-900">${rows.map(o => html`
          <tr key=${o.orgId}>
            <td class="text-zinc-300">
              <div class="truncate max-w-[240px]">${o.orgName || o.orgSlug || html`<span class="text-zinc-600">(no name)</span>`}</div>
              <div class="font-mono text-[9px] text-zinc-600 truncate max-w-[240px]" title=${o.orgId}>${o.orgId}</div>
            </td>
            <td class="tabular-nums whitespace-nowrap">
              <div><span class="text-emerald-400">${n(o, 'running')} run</span> · ${n(o, 'stopped')} stop</div>
              <div class="text-zinc-600">${n(o, 'archived')} arch · <span class=${n(o, 'failed') ? 'text-red-400' : ''}>${n(o, 'failed')} fail</span></div>
            </td>
            <td class="tabular-nums whitespace-nowrap"><div>${n(o, 'created1h')} · 1h</div><div class="text-zinc-600">${n(o, 'created24h')} · 24h</div></td>
            <td class="tabular-nums whitespace-nowrap"><div>${n(o, 'cpuLive')} vCPU</div><div class="text-zinc-600">${fmtBytesMB(n(o, 'ramMbLive'))} RAM</div><${RegionStrip} regions=${o.regions} /></td>
            <td class="tabular-nums whitespace-nowrap"><div>${n(o, 'logicalDiskGb')} GiB <span class="text-zinc-700">logical</span></div><div class="text-zinc-600">${fmtBytes(n(o, 'snapshotManifestBytes'))} snap manifests</div></td>
            <td class="tabular-nums whitespace-nowrap">
              <div>${n(o, 'readyTemplates')} · ${fmtBytes(n(o, 'readyTemplateSourceBytes'))} <span class="text-zinc-700">source</span></div>
              <div class="text-zinc-600">inactive ${n(o, 'inactiveReadyTemplates7d')}/7d · ${n(o, 'inactiveReadyTemplates30d')}/30d · ${n(o, 'neverUsedReadyTemplates')} never</div>
              <div class=${n(o, 'safeInactiveReadyTemplates7d') ? 'text-amber-400' : 'text-zinc-700'}>safe ${n(o, 'safeInactiveReadyTemplates7d')} · ${fmtBytes(n(o, 'safeInactiveReadyTemplateSourceBytes'))} source</div>
            </td>
          </tr>`)}
        </tbody>
      </table></div>
    </div>`;
};

// ── ORGS — feature flags (currently just gpu_enabled) ───────────────────
const OrgsView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/orgs.json', token, 15000);
  const { data: regionData, err: regionErr } = useFetch('/internal/admin/regions.json', token, 0);
  const [busyOrgId, setBusyOrgId] = useState(null);
  const [q, setQ] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  // Workers (the `cell` runtime) for one org: limits.org_overrides[org].cell.
  const setWorkers = async (org, enabled) => {
    if (!(await uiConfirm({
      title: enabled ? 'Enable Workers?' : 'Disable Workers?',
      subtitle: `${org.name || org.id} · ${org.id}`,
      body: enabled
        ? 'This org can deploy Workers and create cells. A cell runs on a host alongside its own org only, but celld is not built for hostile tenants: enable orgs you trust.'
        : 'Workers disappear for this org: no new cells, /v1/workers answers 404 and its storage credentials stop working. Cells already running keep running, and nothing is deleted.',
      confirmLabel: enabled ? 'Enable' : 'Disable',
      tone: enabled ? 'success' : 'danger',
    }))) return;
    setBusyOrgId(org.id + ':workers');
    try {
      await patchOrgOverride(apiFetch, token, org.id, { set: { cell: enabled } });
      await reload?.();
    } catch (e) {
      await uiAlert({ title: 'Workers change failed', subtitle: org.id, body: e.message, tone: 'danger' });
    } finally { setBusyOrgId(null); }
  };
  const setRegion = async (org, region, enabled) => {
    setBusyOrgId(org.id + ':region:' + region);
    try {
      await patchOrgOverride(apiFetch, token, org.id,
        regionGrantPatch(org.regionGrants || [], region, regionData?.homeRegion, enabled));
      await reload?.();
    } catch (e) {
      await uiAlert({ title: 'Region access update failed', subtitle: org.id, body: e.message, tone: 'danger' });
    } finally { setBusyOrgId(null); }
  };
  const toggle = async (org, suffix, enabled) => {
    setBusyOrgId(org.id + ':' + suffix);
    try {
      const r = await apiFetch('/internal/admin/orgs/' + org.id + '/' + suffix, token, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      reload?.();
    } catch (e) {
      await uiAlert({ title: 'Toggle failed', subtitle: org.id, body: e.message, tone: 'danger' });
    } finally {
      setBusyOrgId(null);
    }
  };

  // Suspend / unsuspend. Suspending collects a reason + window (and an optional
  // cleanup grace) in one dialog; lifting is a single confirm, because it is the
  // safe direction and an operator undoing a mistake shouldn't have to fill in a
  // form to do it.
  const setSuspended = async (org, suspend) => {
    let body = null;
    if (suspend) {
      body = await uiSuspend({ label: org.name || org.id });
      if (!body) return;
    } else if (!(await uiConfirm({
      title: 'Lift suspension?',
      subtitle: org.name || org.id,
      body: 'The org can create sandboxes and make changes again immediately.',
    }))) return;
    setBusyOrgId(org.id + ':suspend');
    try {
      const r = await apiFetch('/internal/admin/orgs/' + org.id + '/' + (suspend ? 'suspend' : 'unsuspend'), token, {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
      reload?.();
    } catch (e) {
      await uiAlert({ title: suspend ? 'Suspend failed' : 'Unsuspend failed', subtitle: org.id, body: e.message, tone: 'danger' });
    } finally {
      setBusyOrgId(null);
    }
  };

  // Purge an org's storage: DRY-RUN first (shows the plan), then confirm →
  // real run. Frees disk on the hosts (template.evict + sandbox.delete + cas.gc),
  // not just the slow deprecate→hourly-reaper path. includeRunning is off — only
  // stopped/archived sandboxes are touched by default.
  const purge = async (org) => {
    setBusyOrgId(org.id + ':purge');
    try {
      // 1) dry run
      const plan = await apiJSON('/internal/admin/orgs/' + org.id + '/purge-storage', token, {
        method: 'POST', body: JSON.stringify({ dryRun: true }),
      });
      // The only-ready-template guard returns 409 with a code (apiJSON throws on
      // non-2xx). Surface it as a hint to name a keeper.
      const t = plan?.templates?.purge_count ?? 0;
      const s = plan?.sandboxes?.purge_count ?? 0;
      const bytes = plan?.estimated_bytes?.total ?? 0;
      const hosts = Object.keys(plan?.per_host || {}).length;
      if (t === 0 && s === 0) {
        await uiAlert({ title: 'Nothing to purge', subtitle: org.name || org.id, body: 'No non-running sandboxes or purgeable templates for this org.', tone: 'neutral' });
        return;
      }
      const kept = plan?.templates?.kept_for_live_refs || [];
      const ok = await uiConfirm({
        title: 'Purge org storage?',
        subtitle: org.name || org.id,
        body:
          `This will DEPRECATE ${t} template(s) and DELETE ${s} non-running sandbox(es), then free the disk on ${hosts} host(s) ` +
          `(template.evict + sandbox.delete + cas.gc). Estimated reclaim: ~${fmtBytes(bytes)}.` +
          (kept.length ? `\n\n${kept.length} template(s) kept (still referenced by live sandboxes).` : '') +
          `\n\nRunning sandboxes are NOT touched. This cannot be undone.`,
        tone: 'danger',
        confirmLabel: 'Purge storage',
      });
      if (!ok) return;
      // 2) real run
      const res = await apiJSON('/internal/admin/orgs/' + org.id + '/purge-storage', token, {
        method: 'POST', body: JSON.stringify({ dryRun: false }),
      });
      const ex = res?.executed || {};
      await uiAlert({
        title: 'Purge queued',
        subtitle: org.name || org.id,
        body: `${ex.templates_deprecated ?? 0} template(s) deprecated, ${ex.sandboxes_deleted ?? 0} sandbox(es) deleted, ` +
              `${ex.host_commands_enqueued ?? 0} host command(s) enqueued. Disk frees as hosts drain their queue — watch the Commands tab.`,
        tone: 'success',
      });
      reload?.();
    } catch (e) {
      const msg = String(e?.message || e);
      // The 409 keeper guard body comes through the thrown error text.
      const hint = msg.includes('only') && msg.includes('ready')
        ? '\n\nTip: this org would be left with no bootable template. Purge individual templates first, or this needs keepTemplateIds (not yet wired in the UI).'
        : '';
      await uiAlert({ title: 'Purge failed', subtitle: org.id, body: msg + hint, tone: 'danger' });
    } finally {
      setBusyOrgId(null);
    }
  };
  if (loading && !data) return html`<${SkelTable} heads=${['org', 'name', 'kind', 'active', 'gpus in use', 'gpu access', 'workers', 'billable', 'access', 'purge']} cols=${[{ w: 120, cls: 'font-mono' }, { w: 150 }, { w: 80 }, { w: 50, num: true }, { w: 60, num: true }, { type: 'badge', w: 50 }, { type: 'badge', w: 50 }, { type: 'badge', w: 50 }, { type: 'badge', w: 50 }]} n=${8} />`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data?.length) return html`<div class="p-6 text-center text-xs text-zinc-500">no orgs</div>`;
  // Archived (soft-deleted) orgs hold nothing to toggle: hidden unless asked for.
  const needle = q.trim().toLowerCase();
  const archivedN = data.filter((o) => o.archived).length;
  const rows = data.filter((o) => (showArchived || !o.archived)
    && (!needle || o.id.toLowerCase().includes(needle) || (o.name || '').toLowerCase().includes(needle)));
  return html`<div>
    <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
      <div class="search-wrap flex-1 max-w-md min-w-[240px]">
        <${Search} />
        <${UiInput} value=${q} onChange=${(e) => setQ(e.target.value)} placeholder="search org · id…" />
      </div>
      <span class="text-[11px] text-zinc-500 tabular-nums">${rows.length} of ${data.length}</span>
      ${archivedN > 0 && html`<button class="text-[11px] text-zinc-500 hover:text-zinc-200" onClick=${() => setShowArchived(!showArchived)}>
        ${showArchived ? 'hide' : 'show'} ${archivedN} archived</button>`}
    </div>
    <div class="table-scroll">
    <table class="w-full text-xs data-table [&_.badge]:whitespace-nowrap">
      <!-- the last two columns are the internal/billable toggle and a purge
           button; they were labelled "revenue" and "storage", which described
           neither what they show nor what clicking them does. -->
      <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
        <th>org</th><th>name</th><th>kind</th>
        <th>active</th><th>gpus in use</th><th>gpu access</th><th>workers</th><th>regions</th><th>billable</th><th>access</th><th>purge</th>
      </tr></thead>
      <tbody class="divide-y divide-zinc-900">${rows.map(o => html`
        <tr key=${o.id} class=${o.archived ? 'opacity-50' : ''}>
          <td class="font-mono text-zinc-300">${o.id}</td>
          <td class="text-zinc-200">${o.name || '—'}${o.archived ? html` <span class="text-[10px] text-zinc-500">archived</span>` : ''}</td>
          <td class="text-zinc-500">${o.personal ? 'personal' : 'team'}</td>
          <td class="tabular-nums text-zinc-400">${o.activeSandboxes ?? 0}</td>
          <td class="tabular-nums text-zinc-400">${o.gpusInUse ?? 0}</td>
          <td>
            <button
              class=${'badge ' + (o.gpuEnabled ? 'b-run' : 'b-mut')}
              style=${{ cursor: 'pointer', opacity: busyOrgId === o.id + ':gpu-enabled' ? 0.5 : 1 }}
              disabled=${busyOrgId === o.id + ':gpu-enabled'}
              onClick=${() => toggle(o, 'gpu-enabled', !o.gpuEnabled)}
            >${busyOrgId === o.id + ':gpu-enabled' ? '…' : (o.gpuEnabled ? 'enabled · disable' : 'disabled · enable')}</button>
          </td>
          <td>
            <button
              class=${'badge ' + (o.cellRuntime ? 'b-run' : 'b-mut')}
              style=${{ cursor: 'pointer', opacity: busyOrgId === o.id + ':workers' ? 0.5 : 1 }}
              disabled=${!!busyOrgId} aria-pressed=${!!o.cellRuntime}
              onClick=${() => setWorkers(o, !o.cellRuntime)}
            >${busyOrgId === o.id + ':workers' ? '…' : (o.cellRuntime ? 'enabled · disable' : 'disabled · enable')}</button>
          </td>
          <td>
            <div class="flex flex-wrap gap-1" aria-label=${'Region access for ' + (o.name || o.id)}>
              ${regionData?.regions?.map(r => r.key === regionData.homeRegion
                ? html`<span key=${r.key} class="badge b-run" title="Home region — always enabled">${r.key} · default</span>`
                : html`<button key=${r.key} class=${'badge ' + (o.regionGrants?.includes(r.key) ? 'b-run' : 'b-mut')}
                    disabled=${!!busyOrgId} aria-pressed=${!!o.regionGrants?.includes(r.key)}
                    title=${r.label + ' — grants new placement when regional capacity is ready'}
                    onClick=${() => setRegion(o, r.key, !o.regionGrants?.includes(r.key))}
                  >${r.key} · ${busyOrgId === o.id + ':region:' + r.key ? '…' : o.regionGrants?.includes(r.key) ? 'disable' : 'enable'}</button>`)}
              ${!regionData && html`<span class="text-zinc-500">${regionErr ? 'region access unavailable' : 'loading regions…'}</span>`}
            </div>
          </td>
          <td>
            <button
              class=${'badge ' + (o.internal ? 'border-brand-700 text-brand-400' : 'b-mut')}
              style=${{ cursor: 'pointer', opacity: busyOrgId === o.id + ':internal' ? 0.5 : 1 }}
              disabled=${busyOrgId === o.id + ':internal'}
              onClick=${() => toggle(o, 'internal', !o.internal)}
              title="internal orgs are excluded from finance revenue and shown as internal spend"
            >${busyOrgId === o.id + ':internal' ? '…' : (o.internal ? 'internal · make billable' : 'billable · make internal')}</button>
          </td>
          <td>
            <button
              class=${'badge ' + (o.suspended ? 'b-err' : 'b-mut')}
              style=${{ cursor: 'pointer', opacity: busyOrgId === o.id + ':suspend' ? 0.5 : 1 }}
              disabled=${busyOrgId === o.id + ':suspend'}
              onClick=${() => setSuspended(o, !o.suspended)}
              title=${o.suspended
                ? `suspended: ${o.suspensionReason || '—'} · lifts ${o.suspensionExpiresAt ? new Date(o.suspensionExpiresAt).toLocaleString() : '—'}`
                : 'freeze this org: no new sandboxes and no changes, reversibly. data and running sandboxes are kept'}
            >${busyOrgId === o.id + ':suspend' ? '…' : (o.suspended ? 'suspended · lift' : 'active · suspend')}</button>
          </td>
          <td>
            <button
              class="text-[11px] text-red-400/70 hover:text-red-300 whitespace-nowrap"
              style=${{ cursor: 'pointer', opacity: busyOrgId === o.id + ':purge' ? 0.5 : 1 }}
              disabled=${busyOrgId === o.id + ':purge'}
              onClick=${() => purge(o)}
              title="dry-run first, then confirm: deprecate this org's templates + delete non-running sandboxes AND free the disk on the hosts (template.evict + sandbox.delete + cas.gc)"
            >${busyOrgId === o.id + ':purge' ? '…' : 'purge storage'}</button>
          </td>
        </tr>`)}
        ${!rows.length && html`<tr><td colspan="11" class="text-center text-zinc-600 py-4">no org matches</td></tr>`}
      </tbody>
    </table></div>
  </div>`;
};

// ── ORGS — tiers + per-org limits ──────────────────────────────────────────
// Operator UI over limits.tiers + limits.org_overrides. A tier bundles
// {sandboxes,inflight,templates}; an org is assigned a tier (or explicit custom
// numbers). Effective caps mirror orgLimits() in config.ts: an explicit number on
// the org entry wins, else its tier supplies it, else the global default. Saves
// are whole-object PUTs to /internal/admin/config/<key> — the same validated +
// audited path the Settings config editor uses.
// [field, label] — the tier + org-override tables render one column per entry. Count
// caps (how MANY) + per-sandbox spec caps (how BIG one sandbox may be: maxCpu vCPU /
// maxRamMb MB / maxDiskGb GB). A blank cell falls back to the global default. There is
// NO sandbox-count field: the max sandbox count is derived from the aggregate pool ÷
// the per-sandbox min (set via the pool + limits.min_* config keys).
// The aggregate pool (total vCPU / RAM / disk an org may hold allocated at
// once) is always finite: the server refuses 0 and resolves every org to a
// positive cap (config.ts orgPoolLimits). The Capacity page sets these against
// the hosts that exist.
const CAP_FIELDS = [
  ['inflight', 'in-flight'], ['templates', 'templates'],
  ['maxCpu', 'max vCPU'], ['maxRamMb', 'max RAM·MB'], ['maxDiskGb', 'max disk·GB'],
  ['maxTotalCpu', 'total vCPU'], ['maxTotalRamMb', 'total RAM·MB'], ['maxTotalDiskGb', 'total disk·GB'],
];

// ── one org's volume limits: tier value vs override, editable per field ──
// A blank override uses the tier. 0 means unlimited where the field allows it.
const VOL_LIMIT_ROWS = [
  { f: 'volMaxCount', label: 'volumes', unlimited: true, hint: '0 = unlimited' },
  { f: 'volMaxStoredGiB', label: 'stored GiB', unlimited: true, hint: 'all volumes, history included · 0 = unlimited' },
  { f: 'volMaxGiB', label: 'GiB per volume', hint: 'the size volumes grow to: 10, 50, 100, 250, 500 or 1024; above the tier on free, set stored GiB too' },
  { f: 'volMaxMountsPerSandbox', label: 'mounts per sandbox', hint: 'at most 8' },
  { f: 'volCommitsPerMinute', label: 'commits per minute' },
];
const fmtVolLimit = (v) => (v === null || v === undefined ? 'unlimited' : Number(v).toLocaleString());

const OrgVolumeLimits = ({ token, orgId, onSaved }) => {
  const { data, err, loading, reload } = useFetch(orgId ? `/internal/admin/orgs/${encodeURIComponent(orgId)}/volume-limits` : null, token, 0);
  const [draft, setDraft] = useState({});
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  useEffect(() => { setDraft({}); setMsg(null); }, [orgId]);
  if (!orgId) return null;
  if (loading && !data) return html`<div class="text-xs text-zinc-500 px-1 py-2">loading…</div>`;
  if (err) return html`<div class="text-xs text-red-400 px-1 py-2">${err}</div>`;
  if (!data) return null;
  const ov = data.override || {};
  const save = async (f, set, unset) => {
    setBusy(f); setMsg(null);
    try {
      await patchOrgOverride(apiFetch, token, orgId, { set, unset });
      setDraft((d) => { const n = { ...d }; delete n[f]; return n; });
      await reload();
      onSaved?.();
    } catch (e) { setMsg(e.message); }
    finally { setBusy(null); }
  };
  return html`
    <div class="space-y-1">
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 text-[11px] text-zinc-500">
        <span>tier <span class="font-mono text-zinc-300">${data.tier}</span></span>
        <span>${data.used.volumes.toLocaleString()} volumes · ${fmtBytes(data.used.stored_bytes)} stored</span>
      </div>
      <div class="table-scroll">
      <table class="w-full text-xs data-table">
        <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
          <th>limit</th><th>tier</th><th>override</th><th>effective</th><th></th>
        </tr></thead>
        <tbody class="divide-y divide-zinc-900">
          ${VOL_LIMIT_ROWS.map(({ f, label, unlimited, hint }) => {
            const has = Object.hasOwn(ov, f);
            const value = Object.hasOwn(draft, f) ? draft[f] : (has ? String(ov[f]) : '');
            const dirty = value !== (has ? String(ov[f]) : '');
            const valid = value === '' || (/^\d+$/.test(value) && (unlimited || Number(value) > 0));
            return html`
              <tr key=${f} class="group">
                <td class="text-zinc-300">${label}${hint && html`<div class="text-[10px] text-zinc-600">${hint}</div>`}</td>
                <td class="tabular-nums text-zinc-500">${fmtVolLimit(data.tier_defaults[f])}</td>
                <td>
                  <${NumberField} min=${unlimited ? '0' : '1'} style=${{ width: '7rem' }}
                    placeholder="tier"
                    value=${value}
                    onChange=${(e) => setDraft((d) => ({ ...d, [f]: e.target.value }))} />
                </td>
                <td class=${'tabular-nums ' + (has ? 'text-zinc-100' : 'text-zinc-400')}>${fmtVolLimit(data.effective[f])}</td>
                <td class="text-right whitespace-nowrap">
                  ${dirty && html`<${UiButton} variant="primary"
                    disabled=${!valid || busy === f}
                    onClick=${() => value === '' ? save(f, {}, [f]) : save(f, { [f]: Number(value) }, [])}>${busy === f ? '…' : 'Set'}<//>`}
                  ${!dirty && has && html`<button class="text-[11px] text-zinc-600 hover:text-zinc-300 opacity-0 group-hover:opacity-100 focus:opacity-100"
                    disabled=${busy === f} onClick=${() => save(f, {}, [f])}>reset</button>`}
                </td>
              </tr>`;
          })}
        </tbody>
      </table>
      </div>
      ${msg && html`<div class="text-[11px] text-red-400 px-1">${msg}</div>`}
    </div>`;
};

const OrgTiersView = ({ token }) => {
  const { data: cfgData, err, loading } = useFetch('/internal/admin/config.json', token, 0);
  const { data: orgsData } = useFetch('/internal/admin/orgs.json', token, 0);
  const cfg = cfgData?.config || [];
  const getCfg = (k) => cfg.find((c) => c.key === k);
  const defaults = {
    inflight:  Number(getCfg('limits.org_max_inflight')?.value ?? 10),
    templates: Number(getCfg('limits.org_max_templates')?.value ?? 10),
    maxCpu:    Number(getCfg('limits.org_max_cpu')?.value ?? 2),
    maxRamMb:  Number(getCfg('limits.org_max_ram_mb')?.value ?? 2048),
    maxDiskGb: Number(getCfg('limits.org_max_disk_gb')?.value ?? 10),
    maxTotalCpu:    Number(getCfg('limits.org_max_total_cpu')?.value ?? 32),
    maxTotalRamMb:  Number(getCfg('limits.org_max_total_ram_mb')?.value ?? 65536),
    maxTotalDiskGb: Number(getCfg('limits.org_max_total_disk_gb')?.value ?? 320),
  };
  const orgsById = {};
  (orgsData || []).forEach((o) => { orgsById[o.id] = o; });

  const [tiers, setTiers] = useState(null);  // draft of limits.tiers
  const [ovr, setOvr]     = useState(null);  // draft of limits.org_overrides
  const [busy, setBusy]   = useState(null);
  const [msg, setMsg]     = useState(null);
  const [addOrg, setAddOrg]   = useState('');
  const [addTier, setAddTier] = useState('');
  const [volOrg, setVolOrg]   = useState('');

  useEffect(() => {
    if (!cfgData) return;
    // Built-in tiers always exist (the server falls back to their code default),
    // so a stored map saved before one was added still lists it.
    // Per tier, the stored fields over the built-in bundle: the server resolves
    // a field the stored tier leaves out from the built-in tier, so the editor
    // must show (and save) that value, not the small global default.
    if (tiers === null) {
      const def = getCfg('limits.tiers')?.default || {};
      const val = getCfg('limits.tiers')?.value || {};
      const merged = {};
      for (const name of new Set([...Object.keys(def), ...Object.keys(val)])) merged[name] = { ...(def[name] || {}), ...(val[name] || {}) };
      setTiers(merged);
    }
    if (ovr === null)   setOvr(getCfg('limits.org_overrides')?.value || {});
  }, [cfgData]);

  if ((loading && !cfgData) || tiers === null || ovr === null)
    return html`<div class="fade-in space-y-4">
      <${SkelTable} heads=${['tier', 'in-flight', 'templates']} cols=${[{ w: 100 }, { w: 80, num: true }, { w: 80, num: true }]} n=${3} />
      <${SkelTable} heads=${['org', 'tier', 'in-flight', 'templates']} cols=${[{ w: 140, cls: 'font-mono' }, { w: 100 }, { w: 80, num: true }, { w: 80, num: true }]} n=${4} />
    </div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;

  const tierNames = Object.keys(tiers);
  const builtInTiers = new Set(Object.keys(getCfg('limits.tiers')?.default || {}));
  const resolveCaps = (entry) => {
    if (!entry) return defaults;
    const base = (entry.tier && tiers[entry.tier]) ? tiers[entry.tier] : {};
    const pick = (k) => {
      const e = Number(entry[k]); if (Number.isFinite(e) && e > 0) return e;
      const t = Number(base[k]);  if (Number.isFinite(t) && t > 0) return t;
      return defaults[k];
    };
    return Object.fromEntries(CAP_FIELDS.map(([field]) => [field, pick(field)]));
  };

  const putKey = async (key, value, label) => {
    setBusy(key); setMsg(null);
    try {
      const r = await apiFetch('/internal/admin/config/' + encodeURIComponent(key), token, { method: 'PUT', body: JSON.stringify({ value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      setMsg({ ok: true, text: label + ' saved · applies fleet-wide within ~20s' });
    } catch (e) { setMsg({ ok: false, text: label + ': ' + e.message }); }
    finally { setBusy(null); }
  };
  const patchOrg = async (orgId, set, unset, label) => {
    setBusy('orgOverride'); setMsg(null);
    try {
      const j = await patchOrgOverride(apiFetch, token, orgId, { set, unset });
      setOvr((current) => { const next = { ...current }; if (j.entry) next[orgId] = j.entry; else delete next[orgId]; return next; });
      setMsg({ ok: true, text: label + ' saved · applies fleet-wide within ~20s' });
      return true;
    } catch (e) { setMsg({ ok: false, text: label + ': ' + e.message }); return false; }
    finally { setBusy(null); }
  };

  // tier definitions
  const setTierField = (tier, field, val) => setTiers((m) => ({ ...m, [tier]: { ...m[tier], [field]: val === '' ? undefined : Number(val) } }));
  const addTierRow = async () => {
    const name = ((await uiPrompt({ title: 'New tier', label: 'name (e.g. team, scale)' })) || '').trim();
    if (!name) return;
    if (tiers[name]) { await uiAlert({ title: 'Tier exists', body: `"${name}" is already defined`, tone: 'warn' }); return; }
    setTiers((m) => ({ ...m, [name]: { ...defaults } }));
  };
  const removeTier = (name) => setTiers((m) => { const n = { ...m }; delete n[name]; return n; });

  // org assignments
  const sandboxFields = CAP_FIELDS.map(([field]) => field);
  const setOvrTier = async (orgId, tier) => {
    const entry = ovr[orgId] || {};
    if (tier === '__custom__') {
      const caps = resolveCaps(entry);
      await patchOrg(orgId, { ...caps }, ['tier'], 'custom org limits');
      return;
    }
    // A tier assignment owns the sandbox caps. Remove only those fields so
    // explicit custom numbers no longer shadow the chosen tier, while grants,
    // Local/Shared limits, and unknown future fields survive untouched.
    await patchOrg(orgId, { tier }, sandboxFields, 'organization tier');
  };
  const setOvrFieldDraft = (orgId, field, val) => setOvr((current) => ({
    ...current,
    [orgId]: { ...(current[orgId] || {}), [field]: val === '' ? undefined : Number(val) },
  }));
  const saveOvrField = async (orgId, field, val) => {
    if (val === '') await patchOrg(orgId, {}, [field], 'organization limit');
    else await patchOrg(orgId, { [field]: Number(val) }, [], 'organization limit');
  };
  const removeOvr = async (orgId) => await patchOrg(orgId, {}, ['tier', ...sandboxFields], 'organization assignment reset');
  const addOvrRow = () => {
    if (!addOrg) return;
    const t = addTier || tierNames[0];
    void patchOrg(addOrg, t ? { tier: t } : { ...defaults }, [], 'organization assignment');
    setAddOrg('');
  };
  const unassigned = (orgsData || []).filter((o) => !ovr[o.id]);

  return html`
    <div class="space-y-6">
      ${msg && html`<div class=${"text-xs px-3 py-1.5 rounded " + (msg.ok ? "bg-emerald-900/30 text-emerald-300" : "bg-red-900/30 text-red-300")}>${msg.text}</div>`}

      <div>
        <div class="flex flex-wrap items-center gap-2 mb-2 px-1 md:pl-4">
          <div class="text-[11px] uppercase tracking-wider text-zinc-400">tier definitions</div>
          <span class="text-[10px] text-zinc-600">caps each tier grants · blank = fall back to default</span>
          <${UiButton} variant="secondary" className="ml-auto" onClick=${addTierRow}>+ tier<//>
          <${UiButton} variant="secondary" disabled=${busy === 'limits.tiers'} onClick=${(ev) => { if (!reportInvalidFields(ev.currentTarget.parentElement?.nextElementSibling)) putKey('limits.tiers', tiers, 'tiers'); }}>save tiers<//>
        </div>
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>tier</th>${CAP_FIELDS.map(([, lbl]) => html`<th key=${lbl}>${lbl}</th>`)}<th></th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            <tr class="text-zinc-500">
              <td class="font-mono">default</td>
              ${CAP_FIELDS.map(([f]) => html`<td key=${f} class="tabular-nums">${defaults[f]}</td>`)}
              <td class="text-[10px] text-zinc-600">global · edit in Settings</td>
            </tr>
            ${tierNames.map((name) => html`
              <tr key=${name}>
                <td class="font-mono text-zinc-200">${name}</td>
                ${CAP_FIELDS.map(([f]) => html`
                  <td key=${f}><${NumberField} min="1" style=${{ width: '5.5rem' }} value=${tiers[name]?.[f] ?? ''} onChange=${(e) => setTierField(name, f, e.target.value)} /></td>`)}
                <td class="text-right">${builtInTiers.has(name)
                  ? html`<span class="text-[10px] text-zinc-700">built-in</span>`
                  : html`<button class="text-[11px] text-zinc-600 hover:text-red-300" onClick=${() => removeTier(name)}>remove</button>`}</td>
              </tr>`)}
          </tbody>
        </table>
        </div>
      </div>

      <div>
        <div class="flex flex-wrap items-center gap-2 mb-2 px-1 md:pl-4">
          <div class="text-[11px] uppercase tracking-wider text-zinc-400">org assignments</div>
          <span class="text-[10px] text-zinc-600">orgs not listed use the default tier</span>
          <span class="ml-auto text-[10px] text-zinc-600">changes save atomically per organization</span>
        </div>
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>org</th><th>tier</th>${CAP_FIELDS.map(([, lbl]) => html`<th key=${lbl}>${lbl}</th>`)}<th>running</th><th></th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">
            ${Object.keys(ovr).map((orgId) => {
              const entry = ovr[orgId] || {};
              const isCustom = !entry.tier;
              const caps = resolveCaps(entry);
              const org = orgsById[orgId];
              return html`
                <tr key=${orgId}>
                  <td class="font-mono text-zinc-300">
                    <div>${orgId}</div>
                    ${org?.name && html`<div class="text-[10px] text-zinc-600">${org.name}</div>`}
                  </td>
                  <td>
                    <${Select} style=${{ width: '8rem' }} value=${entry.tier || '__custom__'} onChange=${(e) => setOvrTier(orgId, e.target.value)}>
                      ${tierNames.map((t) => html`<option key=${t} value=${t}>${t}</option>`)}
                      <option value="__custom__">custom</option>
                    <//>
                  </td>
                  ${CAP_FIELDS.map(([f]) => html`
                    <td key=${f}>
                      ${isCustom
                        ? html`<${NumberField} min="1" style=${{ width: '5.5rem' }} value=${entry[f] ?? ''}
                            onChange=${(ev) => setOvrFieldDraft(orgId, f, ev.target.value)}
                            onBlur=${(ev) => { if (ev.target.checkValidity()) saveOvrField(orgId, f, ev.target.value); else ev.target.reportValidity(); }} />`
                        : html`<span class="tabular-nums text-zinc-400">${caps[f]}</span>`}
                    </td>`)}
                  <td class="tabular-nums text-zinc-500">${org?.activeSandboxes ?? '—'}</td>
                  <td class="text-right"><button class="text-[11px] text-zinc-600 hover:text-red-300" onClick=${() => removeOvr(orgId)}>reset assignment</button></td>
                </tr>`;
            })}
            ${!Object.keys(ovr).length && html`<tr><td colspan=${CAP_FIELDS.length + 4} class="text-center text-zinc-600 py-3">no per-org overrides — every org uses the default tier</td></tr>`}
          </tbody>
        </table>
        </div>
        <div class="flex flex-wrap items-center gap-2 mt-2 px-1">
          <${Select} className="max-w-full" style=${{ width: '16rem' }} value=${addOrg} onChange=${(e) => setAddOrg(e.target.value)}>
            <option value="">add org…</option>
            ${unassigned.map((o) => html`<option key=${o.id} value=${o.id}>${o.name ? `${o.name} · ` : ''}${o.id}</option>`)}
          <//>
          <${Select} style=${{ width: '8rem' }} value=${addTier || tierNames[0] || ''} onChange=${(e) => setAddTier(e.target.value)}>
            ${tierNames.map((t) => html`<option key=${t} value=${t}>${t}</option>`)}
          <//>
          <${UiButton} variant="secondary" disabled=${!addOrg} onClick=${addOvrRow}>add<//>
        </div>
      </div>

      <div>
        <div class="flex flex-wrap items-center gap-2 mb-2 px-1 md:pl-4">
          <div class="text-[11px] uppercase tracking-wider text-zinc-400">volume limits</div>
          <span class="text-[10px] text-zinc-600">an org override wins over its tier</span>
          <${Select} className="max-w-full ml-auto" style=${{ width: '16rem' }} value=${volOrg} onChange=${(e) => setVolOrg(e.target.value)}>
            <option value="">choose org…</option>
            ${(orgsData || []).map((o) => html`<option key=${o.id} value=${o.id}>${o.name ? `${o.name} · ` : ''}${o.id}</option>`)}
          <//>
        </div>
        <${OrgVolumeLimits} token=${token} orgId=${volOrg}
          onSaved=${() => apiJSON('/internal/admin/config.json', token).then((j) => setOvr((j?.config || []).find((c) => c.key === 'limits.org_overrides')?.value || {})).catch(() => {})} />
      </div>

      <div class="text-[10px] text-zinc-600 px-1">effective cap per field = explicit number on the org › its tier › global default · changes apply fleet-wide within ~20s · every write is validated + audited</div>
    </div>`;
};

// ── TOPOLOGY VIEW ────────────────────────────────────────────────────────
// Template-first: each template is one row showing what matters operationally
// — usage (live + lifetime sandboxes), storage kind (chunked CAS vs legacy
// host-pinned), and per-host presence collapsed to a short tag bar. The
// previous design (host × template matrix) was visually noisy + buried the
// real signal (which templates need migration, which are unused dead weight).
//
// Action column gives the operator two one-click fixes for the two states
// that show up as bugs in the matrix:
//   - "chunkify" for legacy templates (uploads to S3 + makes any-host)
//   - "delete"   for ready templates with zero live sandboxes (deprecate)
//
// Health summary at the top is the at-a-glance "are we healthy?" — counts
// of chunked-OK, legacy-needs-migration, deprecated-clutter.

const STATUS_PRESENT = '◉'; // rootfs.ext4 materialized — sub-second spawn
const STATUS_WARM    = '◐'; // chunks cached, no rootfs — ~800 ms cold materialize then spawn
const STATUS_ABSENT  = '·'; // nothing local — full S3 fetch on next spawn

const fmtBytes = (n) => {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024**2) return (n/1024).toFixed(1) + ' KiB';
  if (n < 1024**3) return (n/1024**2).toFixed(1) + ' MiB';
  if (n < 1024**4) return (n/1024**3).toFixed(2) + ' GiB';
  return (n/1024**4).toFixed(2) + ' TiB';
};

// Derive per-host presence by template dir name (parsed from rootfsPath).
// Returns array aligned with the hosts array, each entry one of:
//   'rootfs' — full rootfs.ext4 materialized locally (sub-second spawn)
//   'warm'   — chunks pre-fetched in cas-chunks/ but no rootfs yet
//              (~800 ms materialize then sub-second spawn)
//   'absent' — neither rootfs nor warmed chunks (full S3 fetch on next spawn)
// One index per topology.json response (keyed by its hosts array), not a scan of
// every host's presence list for every template on every render. The tab asks
// three times per template per render (row, classifyTemplate, coverage), and
// prod 2026-11-09 had 1,413 templates × 7 hosts × up to 1,286 presence entries:
// ~40M comparisons per render, which the 3 s poll repeated.
const _presenceIndexes = new WeakMap();
const presenceIndex = (hosts) => {
  let index = _presenceIndexes.get(hosts);
  if (!index) {
    index = hosts.map(h => {
      const entries = h?.metadata?.templatePresence?.templates ?? [];
      const warmed = h?.metadata?.warmedTemplates;
      return {
        rootfs: new Set(entries.filter(e => e?.hasRootfs).map(e => e.name)),
        warm: new Set(Array.isArray(warmed) ? warmed : []),
      };
    });
    _presenceIndexes.set(hosts, index);
  }
  return index;
};
const templatePresenceByHost = (template, hosts) => {
  const rootfsPath = template.rootfsPath || '';
  const m = rootfsPath.match(/\/templates\/([^/]+)\/rootfs\.ext4$/);
  const dirName = m ? m[1] : null;
  return presenceIndex(hosts).map(p => {
    if (!dirName) return 'absent';
    if (p.rootfs.has(dirName)) return 'rootfs';
    if (p.warm.has(template.id)) return 'warm';
    return 'absent';
  });
};

const ageStr2 = (iso) => {
  if (!iso) return '—';
  const d = Math.max(0, Date.now() - new Date(iso).getTime());
  const m = Math.floor(d / 60000);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  return Math.floor(h / 24) + 'd';
};

// Health classification per template — the operator sees this colour first.
//   ok            chunked, manifest set, S3-reachable from any host
//   needs_chunk   ready legacy (no manifestS3Key) — every cross-host spawn risks fail-start
//   unused        ready but zero live sandboxes — safe to deprecate
//   missing       ready but file isn't on ANY reporting host AND not in S3 — broken (latent)
const classifyTemplate = (t, hosts) => {
  const presence = templatePresenceByHost(t, hosts);
  const anyRootfs = presence.some(p => p === 'rootfs');
  if (!anyRootfs && !t.manifestS3Key) return { tag: 'missing', tone: 'red', label: 'file missing on every host, no S3 fallback' };
  if (t.manifestS3Key) return { tag: 'ok', tone: 'emerald', label: 'chunked + S3-distributed' };
  if ((t.liveSbx ?? 0) === 0) return { tag: 'unused', tone: 'zinc', label: 'no live compute units — deletable' };
  return { tag: 'needs_chunk', tone: 'amber', label: 'legacy, host-pinned — chunkify to fix' };
};

// Map presence state → glyph + Tailwind class for the per-host cell.
const PRESENCE_STYLE = {
  rootfs: { sym: STATUS_PRESENT, cls: 'text-emerald-400 bg-emerald-950/30', tip: 'rootfs present — sub-second spawn' },
  warm:   { sym: STATUS_WARM,    cls: 'text-cyan-300 bg-cyan-950/30',       tip: 'chunks pre-warmed — ~800 ms materialize on next spawn' },
  absent: { sym: STATUS_ABSENT,  cls: 'text-zinc-600 bg-zinc-950/30',       tip: 'nothing local — full S3 fetch on next spawn' },
};

const ToneCls = {
  emerald: { bar: 'bg-emerald-500/70', text: 'text-emerald-400', dot: 'bg-emerald-500' },
  amber:   { bar: 'bg-amber-500/70',   text: 'text-amber-400',   dot: 'bg-amber-500' },
  red:     { bar: 'bg-red-500/70',     text: 'text-red-400',     dot: 'bg-red-500' },
  zinc:    { bar: 'bg-zinc-700',       text: 'text-zinc-500',    dot: 'bg-zinc-600' },
  purple:  { bar: 'bg-zinc-100/70',  text: 'text-zinc-200',  dot: 'bg-zinc-100' },
};

// Shared column track for the templates table header AND every row. Each row is
// its own independent CSS grid (not one shared grid), so any content-sized track
// (`auto`/`min-content`) resolves to a DIFFERENT width per row — the header had
// empty action/kind cells while data rows have buttons, so the flexible `fr`
// columns absorbed different leftover space and nothing lined up. Every non-`fr`
// track is therefore a fixed width: leftover is now identical across all rows,
// so the two `fr` columns resolve the same and the header sits over its data.
const TPL_GRID_COLS = '6px minmax(0,1.4fr) 80px minmax(80px,1fr) 56px 56px 56px 132px 124px';

// Per-template row. The whole information density of the previous matrix
// view collapses to one line each.
const TemplateRow = ({ tpl, hosts, token, onAction }) => {
  const presence = templatePresenceByHost(tpl, hosts);
  const cls = classifyTemplate(tpl, hosts);
  const tone = ToneCls[cls.tone];
  const live  = tpl.liveSbx ?? 0;
  const total = tpl.totalSbx ?? 0;
  const sizeStr = tpl.totalSizeBytes ? fmtBytes(tpl.totalSizeBytes) : (tpl.image ? '' : '?');
  const lastUsed = tpl.lastUsedAt ? ageStr2(tpl.lastUsedAt) : '—';

  const onChunkify = async () => {
    if (!(await uiConfirm({ title: 'Chunkify template?', subtitle: `${tpl.name} v${tpl.version}`, body: 'Uploads its rootfs to S3 so any host can spawn it.', confirmLabel: 'Chunkify', tone: 'success' }))) return;
    try {
      const r = await apiJSON(`/internal/admin/templates/${tpl.id}/chunkify`, token, { method: 'POST' });
      onAction(`Chunkify queued for ${tpl.name} on ${r.host_id?.slice(0,18) ?? '?'}.`);
    } catch (e) {
      onAction(`Chunkify failed: ${e.message}`);
    }
  };
  const onDelete = async () => {
    if (!(await uiConfirm({ title: 'Deprecate template?', subtitle: `${tpl.name} v${tpl.version}`, body: 'Soft-delete only — historical compute units keep working.', confirmLabel: 'Deprecate', tone: 'danger' }))) return;
    try {
      const r = await fetch(`/v1/templates/${tpl.id}`, { method: 'DELETE', credentials: 'include' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `${r.status}`);
      onAction(`Deprecated ${tpl.name}.`);
    } catch (e) {
      onAction(`Deprecate failed: ${e.message}`);
    }
  };

  return html`
    <div class="grid items-center gap-2 px-3 py-1.5 text-[10px] hover:bg-zinc-950 border-l-2 border-l-transparent" style=${{ gridTemplateColumns: TPL_GRID_COLS }}>
      <span class=${`h-3 w-1 ${tone.dot}`} title=${cls.label}></span>
      <div class="min-w-0 flex items-center gap-2">
        <span class="text-zinc-200 truncate" title=${tpl.id}>${tpl.name}</span>
        <span class="text-zinc-600 text-[9px] tabular-nums shrink-0">v${tpl.version}</span>
        ${tpl.orgId ? html`<span class="text-zinc-600 text-[8px] tabular-nums shrink-0">${tpl.orgId.slice(0,14)}</span>` : html`<span class="text-zinc-200 text-[8px] uppercase tracking-wider shrink-0">global</span>`}
      </div>
      <span class=${`text-[8px] uppercase tracking-wider tabular-nums ${tone.text}`}>${tpl.manifestS3Key ? 'cas' : 'legacy'}</span>
      <div class="min-w-0 flex items-center gap-1 text-[9px]">
        ${hosts.map((h,i) => {
          const st = PRESENCE_STYLE[presence[i]] || PRESENCE_STYLE.absent;
          return html`
            <span key=${h.id} class=${`px-1 py-0.5 tabular-nums ${st.cls}`}
              title=${`${h.publicIp}: ${st.tip}`}>
              ${h.publicIp.split('.').slice(-1)[0]} ${st.sym}
            </span>`;
        })}
      </div>
      <span class="text-zinc-300 tabular-nums text-right">${live}</span>
      <span class="text-zinc-600 tabular-nums text-right">${total}</span>
      <span class="text-zinc-600 tabular-nums text-right">${sizeStr}</span>
      <span class="text-zinc-500 text-[9px] truncate">last ${lastUsed} · age ${ageStr2(tpl.createdAt)}</span>
      <div class="flex items-center gap-1 shrink-0 justify-end">
        ${!tpl.manifestS3Key && live > 0 && html`
          <button onClick=${onChunkify} class="text-[9px] px-2 py-0.5 border border-amber-700/50 text-amber-400 hover:bg-amber-950/30">chunkify</button>`}
        ${!tpl.manifestS3Key && live === 0 && html`
          <button onClick=${onChunkify} class="text-[9px] px-2 py-0.5 border border-zinc-800 text-zinc-500 hover:bg-zinc-900 hover:text-amber-400">chunkify</button>`}
        ${live === 0 && html`
          <button onClick=${onDelete} class="text-[9px] px-2 py-0.5 border border-zinc-800 text-zinc-500 hover:bg-red-950/30 hover:text-red-400">delete</button>`}
      </div>
    </div>`;
};

const TopologyView = ({ token, onCreate, navigate }) => {
  // 30 s, the server's cache TTL for the template counts (TOPOLOGY_TEMPLATES_TTL_MS).
  // It was 3 s: prod 2026-11-09, one open tab fetched 260 kB (1.85 MB of JSON)
  // 20 times a minute while template presence changes on a scale of minutes.
  const { data, err, loading } = useFetch('/internal/admin/topology.json', token, 30000);
  const [toast, setToast] = useState(null);
  const [filter, setFilter] = useState('active'); // active | all | needs-attention
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);
  if (loading && !data) return html`<div class="fade-in space-y-3">
    <${SkelStatRow} n=${6} cols=${6} />
    <${SkelTable} heads=${['', 'name', 'kind', 'hosts', 'live', 'total', 'size', 'used/age']} cols=${[{ w: 20 }, { w: 150 }, { type: 'badge', w: 60 }, { w: 200 }, { w: 50, num: true }, { w: 50, num: true }, { w: 80 }, { w: 100 }]} n=${12} />
  </div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data) return null;
  const { hosts, templates, activity, s3 } = data;

  // Classify everything once so the summary header + the filter agree.
  const tagged = (templates ?? []).map(t => ({ ...t, _cls: classifyTemplate(t, hosts) }));
  const sum = tagged.reduce((acc, t) => { acc[t._cls.tag] = (acc[t._cls.tag] ?? 0) + 1; return acc; }, {});
  const totalLiveSbx = tagged.reduce((acc, t) => acc + (t.liveSbx ?? 0), 0);
  const totalCasBytes = hosts.reduce((acc, h) => acc + (h.metadata?.templatePresence?.casChunksBytes || 0), 0);

  // Coverage roll-up: for each chunked template, count how many hosts have
  // it in rootfs vs warm vs absent. Drives the "fully covered" indicator at
  // the top — green when every chunked template is rootfs OR warm on every
  // host (= every spawn is at worst ~800 ms).
  let fullyCoveredChunked = 0;
  for (const t of tagged) {
    if (t._cls.tag !== 'ok') continue;
    const p = templatePresenceByHost(t, hosts);
    if (p.every(s => s === 'rootfs' || s === 'warm')) fullyCoveredChunked++;
  }

  let visible = tagged;
  if (filter === 'active') visible = tagged.filter(t => (t.liveSbx ?? 0) > 0 || t._cls.tag === 'needs_chunk' || t._cls.tag === 'missing');
  if (filter === 'needs-attention') visible = tagged.filter(t => t._cls.tag === 'needs_chunk' || t._cls.tag === 'missing');

  // Sort: missing first, then needs_chunk, then ok by liveSbx desc, then unused.
  const order = { missing: 0, needs_chunk: 1, ok: 2, unused: 3 };
  visible = [...visible].sort((a, b) => {
    if (order[a._cls.tag] !== order[b._cls.tag]) return order[a._cls.tag] - order[b._cls.tag];
    return (b.liveSbx ?? 0) - (a.liveSbx ?? 0);
  });

  const FilterBtn = ({ id, label, count }) => html`
    <button onClick=${() => setFilter(id)}
      class=${`text-[10px] px-2 py-1 border ${filter===id ? 'border-zinc-300 text-zinc-100 bg-zinc-100/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200 hover:border-zinc-700'}`}>
      ${label} <span class="text-zinc-600 tabular-nums">${count}</span>
    </button>`;

  return html`
    <div class="p-3 space-y-3">
      ${toast && html`<div class="border border-zinc-700/40 bg-zinc-900/40 px-3 py-1.5 text-[11px] text-zinc-100">${toast}</div>`}

      <!-- Cluster health header -->
      <div class="border border-zinc-800 bg-black p-3 grid gap-3 items-center grid-cols-2 sm:grid-cols-3 lg:grid-cols-[minmax(0,1.4fr)_auto_auto_auto_auto_auto]">
        <div class="min-w-0 col-span-2 sm:col-span-3 lg:col-span-1">
          <div class="text-[11px] text-zinc-200 font-medium">cluster topology</div>
          <div class="text-[9px] text-zinc-600 font-mono truncate">S3: ${s3.endpoint || '—'}/${s3.bucket || '—'}/${s3.prefix || ''}</div>
        </div>
        <div class="text-center"><div class=${`text-sm tabular-nums ${ToneCls.emerald.text}`}>${fullyCoveredChunked}/${sum.ok ?? 0}</div><div class="text-[9px] text-zinc-600 uppercase">warm-everywhere</div></div>
        <div class="text-center"><div class=${`text-sm tabular-nums ${ToneCls.emerald.text}`}>${sum.ok ?? 0}</div><div class="text-[9px] text-zinc-600 uppercase">chunked ok</div></div>
        <div class="text-center"><div class=${`text-sm tabular-nums ${ToneCls.amber.text}`}>${sum.needs_chunk ?? 0}</div><div class="text-[9px] text-zinc-600 uppercase">needs chunk</div></div>
        <div class="text-center"><div class=${`text-sm tabular-nums ${ToneCls.red.text}`}>${sum.missing ?? 0}</div><div class="text-[9px] text-zinc-600 uppercase">file missing</div></div>
        <div class="text-center"><div class=${`text-sm tabular-nums ${ToneCls.zinc.text}`}>${sum.unused ?? 0}</div><div class="text-[9px] text-zinc-600 uppercase">unused</div></div>
      </div>

      <!-- Hosts: one-line summary + deep-link (full host mgmt lives in Fleet › Hosts) -->
      <${Frame} interactive render=${html`<button />`} onClick=${() => navigate?.('fleet', 'hosts')}
        className="w-full px-3 py-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-left">
        <${Server} className="w-3 h-3 text-zinc-500 shrink-0" strokeWidth=${1.5}/>
        <span class="text-[11px] text-zinc-200">${hosts.length} hosts</span>
        <span class="text-[9px] text-zinc-600 tabular-nums">${totalLiveSbx} live sbx · ${fmtBytes(totalCasBytes)} cas cached</span>
        <span class="ml-auto text-[10px] text-brand-400">manage hosts →</span>
      <//>

      <!-- Templates table — the actual content -->
      <${Frame}>
        <div class="border-b border-zinc-900 px-3 py-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <${FileBox} className="w-3 h-3 text-zinc-500 shrink-0" strokeWidth=${1.5}/>
          <span class="text-[11px] text-zinc-200">templates · ${visible.length}/${tagged.length}</span>
          <div class="flex flex-wrap gap-1 sm:ml-auto items-center">
            <${FilterBtn} id="needs-attention" label="needs attention" count=${(sum.needs_chunk ?? 0) + (sum.missing ?? 0)} />
            <${FilterBtn} id="active"          label="active"          count=${tagged.filter(t => (t.liveSbx ?? 0) > 0 || t._cls.tag !== 'unused').length} />
            <${FilterBtn} id="all"             label="all (ready)"     count=${tagged.length} />
            ${onCreate && html`<button onClick=${onCreate} class="text-[10px] px-2 py-1 border border-zinc-700 text-zinc-200 hover:border-zinc-500 sm:ml-1">+ new template</button>`}
          </div>
        </div>
        <!-- The row track list is mostly fixed px, so below md the whole body
             (header + rows) scrolls sideways as one block — scrolling the header
             away from its columns is what makes a wide table unreadable. -->
        <div class="table-scroll">
          <div class="grid-scroll-body">
            <!-- Column header -->
            <div class="grid items-center gap-2 px-3 py-1.5 text-[8px] text-zinc-600 uppercase tracking-wider border-b border-zinc-900" style=${{ gridTemplateColumns: TPL_GRID_COLS }}>
              <span></span>
              <span>name · version</span>
              <span>kind</span>
              <span>hosts (xff IP last octet)</span>
              <span class="text-right">live</span>
              <span class="text-right">total</span>
              <span class="text-right">size</span>
              <span>used / age</span>
              <span></span>
            </div>
            ${visible.length === 0 ? html`<div class="px-3 py-6 text-[10px] text-zinc-600 text-center">no templates in this view</div>` : null}
            ${visible.map(t => html`<${TemplateRow} key=${t.id} tpl=${t} hosts=${hosts} token=${token} onAction=${m => setToast(m)} />`)}
          </div>
        </div>
      <//>

      <!-- Activity: deep-link to the full log (Observability › Commands) -->
      <${Frame} interactive render=${html`<button />`} onClick=${() => navigate?.('observability', 'commands')}
        className="w-full px-3 py-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-left">
        <${Activity} className="w-3 h-3 text-zinc-500 shrink-0" strokeWidth=${1.5}/>
        <span class="text-[11px] text-zinc-200">recent activity</span>
        <span class="text-[9px] text-zinc-600">${(activity || []).length} events · last 6h</span>
        <span class="ml-auto text-[10px] text-brand-400">view commands →</span>
      <//>

      <div class="text-[9px] text-zinc-600 px-3 space-y-0.5">
        <div>
          template health: <span class=${ToneCls.emerald.text}>■</span> chunked OK ·
          <span class=${ToneCls.amber.text}>■</span> legacy needs chunkify ·
          <span class=${ToneCls.red.text}>■</span> file missing (broken) ·
          <span class=${ToneCls.zinc.text}>■</span> ready but unused
        </div>
        <div>
          per-host presence: <span class="text-emerald-400">${STATUS_PRESENT}</span> rootfs (sub-second spawn) ·
          <span class="text-cyan-300">${STATUS_WARM}</span> chunks pre-warmed (~800 ms cold) ·
          <span class="text-zinc-600">${STATUS_ABSENT}</span> not local (full S3 fetch)
        </div>
        <div>polls every 3 s · presence + warmer heartbeat every 30 s.</div>
      </div>
    </div>`;
};

// ── BILLING BLAST RADIUS (shared by the config gate + the credits view) ──
// GET /internal/admin/billing/blast-radius answers "who does enforcement hit
// right now". Field names are the backend's to choose, so read tolerantly and
// render '—' rather than NaN when a key is missing. A 403 (non-admin) or an
// older control plane must never block the dialog — it degrades to "unavailable".
const KEY_BILLING_MODE = 'billing.mode';
const BILLING_MODES = {
  off: 'Nothing is metered. Time spent off is never billed later.',
  shadow: 'Everything is metered (compute, disk, volumes, snapshots, requests). No balance is touched.',
  live: 'Balances are debited, requests 402 at $0, sandboxes stop after 60 min negative. Auto top-up and promo codes are on.',
};
const fetchBlastRadius = async (token) => {
  try { return await apiJSON('/internal/admin/billing/blast-radius', token); }
  catch (e) { return { _err: String(e?.message || e) || 'unavailable' }; }
};
// Only accept real numbers / numeric strings — an array under the same key would
// coerce to 0 and quietly under-report the blast radius.
const brNum = (o, keys) => {
  for (const k of keys) {
    const raw = o?.[k];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  }
  return null;
};
// counts are over the FULL population; would_block / already_negative are lists
// capped at ?limit (…_truncated says so).
const brPick = (b, keys) => brNum(b?.counts, keys) ?? brNum(b, keys) ?? brNum(b?.totals, keys);
const brOrgsBlocked = (b) => brPick(b, ['would_block', 'orgs_blocked', 'blocked_orgs']);
const brRunningSbx  = (b) => brPick(b, ['running_sandboxes', 'sandboxes_running']);
const brNegOrgs     = (b) => brPick(b, ['already_negative', 'orgs_negative']);
const brNoAccount   = (b) => brPick(b, ['no_credit_account']);
const brGraceMin    = (b) => brNum(b?.enforcement, ['grace_minutes']) ?? brNum(b, ['grace_minutes']);
const brRows = (b) => {
  const arr = Array.isArray(b?.would_block) ? b.would_block : (Array.isArray(b) ? b : (b?.orgs || b?.rows));
  return Array.isArray(arr) ? arr : [];
};
const brNegRows = (b) => (Array.isArray(b?.already_negative) ? b.already_negative : []);
const brOrgId   = (o) => o?.org_id || o?.orgId || o?.id || '';
const brBalUsd  = (o) => {
  const v = brNum(o, ['balance_usd', 'balanceUsd']);
  if (v != null) return v;
  const m = brNum(o, ['balance_micros', 'balanceMicros']);
  return m == null ? null : m / 1_000_000;
};
const brRunning = (o) => brNum(o, ['running_sandboxes', 'runningSandboxes', 'running', 'active_sandboxes', 'activeSandboxes']);
const usdStr = (n, d = 2) => (n == null ? '—' : (n < 0 ? '−$' : '$') + Math.abs(Number(n)).toFixed(d));
const numStr = (n) => (n == null ? '—' : Number(n).toLocaleString());
// Confirm dialogs quote the value being written. A json key (limits.tiers,
// placement.regions) serialises to hundreds of characters on one line, which
// would blow out the dialog — quote it, but bounded.
const shortJson = (v) => {
  const s = JSON.stringify(v);
  if (s == null) return String(v);
  return s.length > 400 ? s.slice(0, 400) + '… (truncated)' : s;
};

// ── RUNTIME CONFIG ───────────────────────────────────────────────────────
// Live tweak of pricing / overcommit threshold / feature flags. Backed by
// GET/PUT/DELETE /internal/admin/config[.json|/:key] (app_config table). Every
// write is server-validated (type + bounds) and audited; the UI mirrors the
// bounds and confirms pricing changes (financially sensitive). source=db means
// overridden; reset (DELETE) reverts to the code default.
//
// Editors: boolean → toggle, json → validated textarea, string → text input,
// everything else → number. Billing is six keys here (billing.mode,
// billing.trial_credit_usd, flags.tier_auto_upgrade and the egress, template
// build and snapshot prices); the other prices and every billing rail are code
// constants, and the rows billing.mode owns are not listed.
const ConfigView = ({ token }) => {
  // 15s refresh (NOT 0 — useInterval does setInterval(fn, ms), and 0 floods the
  // API). Edits-in-progress are kept in `edits`, so a refresh never clobbers a
  // field being typed.
  const { data, err, loading, reload } = useFetch('/internal/admin/config.json', token, 15000);
  const [edits, setEdits] = useState({});
  const [openDesc, setOpenDesc] = useState({});
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  // Category chip + free-text filter. The only excluded key is the protected
  // per-org overrides map, which has its own atomic editor above.
  const [cat, setCat] = useState('__all__');
  const [query, setQuery] = useState('');
  const cfg = (data?.config || []).filter((item) => item.key !== 'limits.org_overrides');

  // Mutations go through apiFetch (relative path + cookie auth) — the web-next
  // helper. There is no base-URL const in this panel, so a raw fetch that
  // prefixes one would throw at click time. Enforced by admin-ui-guards.test.ts.

  const put = async (item, value) => {
    // Every billing knob gets a confirm; billing.mode also gets type-to-confirm,
    // and going live shows the blast radius first.
    const key = item.key;
    const modeChange = key === KEY_BILLING_MODE;
    if (modeChange && !Object.hasOwn(BILLING_MODES, value)) return;
    if (item.category === 'billing') {
      let title = 'Change billing config?';
      let body = `Set ${key} = ${shortJson(value)}`;
      let tone = 'warn';
      if (modeChange && value === 'live') {
        title = 'Take billing live?';
        tone = 'danger';
        const br = await fetchBlastRadius(token);
        const graceMin = brGraceMin(br);
        const pastGrace = brNegRows(br).filter((o) => o?.past_grace === true).length;
        const radius = br?._err
          ? `Blast radius unavailable (${br._err}). Proceed only if you already know the impact.`
          : 'Blast radius right now:\n'
            + `  · ${numStr(brOrgsBlocked(br))} org(s) blocked immediately (balance at or below $0)\n`
            + `  · ${numStr(brRunningSbx(br))} running sandbox(es) inside those orgs\n`
            + `  · ${numStr(brNegOrgs(br))} org(s) already negative${pastGrace ? `, ${pastGrace} of them past the grace window` : ''}\n`
            + `  · ${numStr(brNoAccount(br))} of the blocked orgs have no credit account at all\n`
            + `  · ${numStr(brPick(br, ['topups_paused']))} auto top-up(s) would charge at once, so they are paused until the customer re-enables\n`
            + `  · ${numStr(brPick(br, ['promotions_open']))} promo campaign(s) become redeemable`;
        body = 'Balances start being debited and spend-increasing requests are refused at $0, for every org except admins and internal orgs.\n\n'
          + radius
          + `\n\nRunning sandboxes are STOPPED after ${graceMin == null ? 'the grace window' : graceMin + ' minutes'} negative, never deleted.`;
      } else if (modeChange && value === 'off') {
        title = 'Stop metering?';
        body = `${item.value} → off.\n\n${BILLING_MODES.off}${item.value === 'live' ? '\n\nEnforcement stops too: nothing is debited and no request is refused for a low balance.' : ''}`;
      } else if (modeChange) {
        title = item.value === 'live' ? 'Stop enforcing billing?' : 'Start metering?';
        body = `${item.value} → shadow.\n\n${BILLING_MODES.shadow}${item.value === 'live' ? '\n\nAlready-stopped sandboxes are not restarted. Auto top-up and promo codes switch off.' : ''}`;
      }
      const ok = await uiConfirm({
        title, subtitle: key, body, tone,
        confirmLabel: 'Apply',
        requireType: modeChange ? value : undefined,
      });
      if (!ok) return;
    }
    setBusy(item.key); setMsg(null);
    try {
      const r = await apiFetch('/internal/admin/config/' + encodeURIComponent(item.key), token, {
        method: 'PUT', body: JSON.stringify({ value }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      setMsg({ ok: true, text: item.key + ' → ' + (item.secret ? '(secret updated)' : JSON.stringify(value))
        + (j.topups_suspended ? ` · paused ${j.topups_suspended} auto top-up(s) that would have charged at once` : '') });
      setEdits(e => { const n = { ...e }; delete n[item.key]; return n; });
      reload?.();
    } catch (e) { setMsg({ ok: false, text: item.key + ': ' + e.message }); }
    finally { setBusy(null); }
  };
  const reset = async (item) => {
    if (!(await uiConfirm({ title: 'Revert to default?', subtitle: item.key, body: item.secret ? `Remove the stored ${item.key} and fall back to the deployment default?` : `Revert ${item.key} to default ${JSON.stringify(item.default)}?`, confirmLabel: 'Revert', tone: 'warn' }))) return;
    setBusy(item.key); setMsg(null);
    try {
      const r = await apiFetch('/internal/admin/config/' + encodeURIComponent(item.key), token, { method: 'DELETE' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      setMsg({ ok: true, text: item.key + ' reset to default' });
      setEdits(e => { const n = { ...e }; delete n[item.key]; return n; });
      reload?.();
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    finally { setBusy(null); }
  };

  if (loading && !data) return html`<div class="fade-in space-y-5">
    ${Array.from({ length: 3 }, (_, i) => html`<div key=${i}>
      <${SkelLine} w=${120} cls="mb-3" />
      <${SkelTable} heads=${['key', 'description', 'value', 'default', '']} cols=${[{ w: 180, cls: 'font-mono' }, { w: 220 }, { w: 100 }, { w: 150, cls: 'font-mono' }, { type: 'btns', n: 2, cls: 'text-right' }]} n=${5} />
    </div>`)}
  </div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  // limits.org_overrides is deliberately absent: it must use the atomic
  // per-organization editor above, never a stale whole-map write.
  // Categories come from the API, never a hard-coded list: a new config
  // category must never be able to make its keys unreachable in this panel.
  const cats = [...new Set(cfg.map(c => c.category))];
  const needle = query.trim().toLowerCase();
  // Search spans EVERY category, so a key you can name is one type away no
  // matter which chip is selected.
  const matches = (item) => !needle
    || item.key.toLowerCase().includes(needle)
    || String(item.description || '').toLowerCase().includes(needle);
  const visibleCats = needle
    ? cats.filter((cat) => cfg.some((c) => c.category === cat && matches(c)))
    : (cat === '__all__' ? cats : cats.filter((c) => c === cat));
  const hitCount = cfg.filter(matches).length;

  return html`
    <div class="space-y-4">
      ${msg && html`<div class=${"text-xs px-3 py-1.5 rounded " + (msg.ok ? "bg-emerald-900/30 text-emerald-300" : "bg-red-900/30 text-red-300")}>${msg.text}</div>`}

      <div class="flex flex-col gap-2 sticky top-0 z-10 bg-zinc-950/95 backdrop-blur-sm py-2 -mt-2">
        <div class="flex items-center gap-2">
          <${UiInput} type="search" value=${query} placeholder="filter by key or description…" spellcheck=${false}
            style=${{ width: '100%', maxWidth: '24rem' }}
            onInput=${(e) => setQuery(e.target.value)} />
          ${needle && html`<span class="text-[11px] text-zinc-500 whitespace-nowrap">${hitCount} match${hitCount === 1 ? '' : 'es'}</span>`}
          ${needle && html`<button class="text-[11px] text-zinc-500 hover:text-zinc-300" onClick=${() => setQuery('')}>clear</button>`}
        </div>
        <div class="tabs-scroll flex items-stretch gap-1">
          <button class=${'px-2.5 py-1 text-[11px] whitespace-nowrap shrink-0 border transition-colors '
            + (cat === '__all__' && !needle ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300')}
            onClick=${() => { setCat('__all__'); setQuery(''); }}>all · ${cfg.length}</button>
          ${cats.map((c) => html`<button key=${c}
            class=${'px-2.5 py-1 text-[11px] whitespace-nowrap shrink-0 border transition-colors '
              + (cat === c && !needle ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300')}
            onClick=${() => { setCat(c); setQuery(''); }}>${c} · ${cfg.filter((i) => i.category === c).length}</button>`)}
        </div>
      </div>
      ${needle && hitCount === 0 && html`<div class="text-xs text-zinc-500 px-1 py-6 text-center">No config key matches “${query}”.</div>`}
      ${visibleCats.map(catName => html`
        <div key=${catName}>
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1 px-1">${catName}</div>
          <!-- is-prose: the key column carries a sentence of description, so this
               one gets a plain min-width floor and wraps, not max-content. -->
          <div class="table-scroll is-prose">
          <table class="w-full text-xs"><tbody>
            ${cfg.filter(c => c.category === catName && matches(c)).map(item => {
              const draft = edits[item.key];
              const changed = draft !== undefined;
              const cur = changed ? draft : item.value;
              // json edits live in `edits` as TEXT so a half-typed object survives
              // the 15s refresh (same rule as every other field here); the save
              // button stays disabled until it parses.
              const jsonText = item.type === 'json'
                ? (changed ? draft : JSON.stringify(item.value ?? null, null, 2))
                : '';
              let jsonErr = null;
              if (item.type === 'json' && changed) {
                try { JSON.parse(draft); } catch (e) { jsonErr = String(e?.message || e); }
              }
              const jsonRows = Math.min(14, Math.max(3, String(jsonText).split('\n').length));
              return html`
                <tr key=${item.key} class="border-b border-zinc-900 align-top">
                  <td class="py-2 px-3 w-2/5">
                    <div class="font-mono text-zinc-200">${item.key}</div>
                    ${/* Two lines until clicked: 188 keys with 5-8 line descriptions made this a 22,000 px page. */''}
                    <div class=${'text-zinc-600 text-[11px] cursor-pointer ' + (openDesc[item.key] ? '' : 'line-clamp-2')}
                      title=${openDesc[item.key] ? '' : 'click to read all'}
                      onClick=${() => setOpenDesc((o) => ({ ...o, [item.key]: !o[item.key] }))}>${item.description}</div>
                  </td>
                  <td class="px-3 py-2">
                    ${item.key === KEY_BILLING_MODE
                      ? html`<div class="flex flex-col gap-2" style=${{ minWidth: '16rem' }}>
                          <div class="flex items-center gap-2">
                            <${PlatinumSelect} aria-label="Billing mode" className="input font-mono" style=${{ width: '10rem' }}
                              value=${cur ?? ''} disabled=${busy === item.key}
                              onChange=${e => setEdits(s => ({ ...s, [item.key]: e.target.value }))}>
                              ${Object.keys(BILLING_MODES).map(mode => html`<option key=${mode} value=${mode}>${mode}</option>`)}
                            <//>
                            ${changed && cur !== item.value && html`<${UiButton} variant="secondary"
                              disabled=${!Object.hasOwn(BILLING_MODES, cur) || busy === item.key}
                              onClick=${() => put(item, String(cur))}>set<//>`}
                          </div>
                          <div class="text-[11px] text-zinc-500">${BILLING_MODES[cur] || ''}</div>
                        </div>`
                      : item.type === 'boolean'
                      ? html`<button
                          class=${'badge ' + (cur ? 'b-run' : 'b-mut')}
                          style=${{ cursor: 'pointer', opacity: busy === item.key ? 0.5 : 1 }}
                          disabled=${busy === item.key}
                          onClick=${() => put(item, !item.value)}>
                          ${cur ? 'enabled' : 'disabled'}
                        </button>`
                      : item.type === 'json'
                      ? html`<div class="flex flex-col gap-1" style=${{ minWidth: '20rem' }}>
                          <${UiTextarea} rows=${jsonRows} spellcheck=${false} value=${jsonText}
                           
                            style=${{ width: '100%', height: 'auto', lineHeight: 1.45, whiteSpace: 'pre' }}
                            onInput=${e => setEdits(s => ({ ...s, [item.key]: e.target.value }))} />
                          ${jsonErr && html`<div class="text-[10px] text-red-400">not valid JSON · ${jsonErr}</div>`}
                          <div class="flex items-center gap-2">
                            <${UiButton} variant="secondary"
                              disabled=${!changed || !!jsonErr || busy === item.key}
                              onClick=${() => put(item, JSON.parse(draft))}>save<//>
                            ${changed && html`<button class="text-[11px] text-zinc-500 hover:text-zinc-300"
                              onClick=${() => setEdits(s => { const n = { ...s }; delete n[item.key]; return n; })}>discard edit</button>`}
                          </div>
                        </div>`
                      : item.secret
                      ? html`<div class="flex items-center gap-2">
                          <${UiInput} type="password" autocomplete="off" spellcheck=${false} value=${changed ? draft : ''}
                            placeholder=${item.set ? 'set (type to replace)' : 'not set'}
                            style=${{ width: '16rem' }}
                            onInput=${e => setEdits(s => ({ ...s, [item.key]: e.target.value }))} />
                          <${UiButton} variant="secondary"
                            disabled=${!changed || draft === '' || busy === item.key}
                            onClick=${() => put(item, String(draft))}>save<//>
                        </div>`
                      : item.type === 'string'
                      ? html`<div class="flex items-center gap-2">
                          <${UiInput} type="text" spellcheck=${false} value=${cur ?? ''}
                            style=${{ width: '16rem' }}
                            onInput=${e => setEdits(s => ({ ...s, [item.key]: e.target.value }))} />
                          <${UiButton} variant="secondary"
                            disabled=${!changed || busy === item.key}
                            onClick=${() => put(item, String(draft))}>save<//>
                        </div>`
                      : html`<div class="flex items-center gap-2">
                          <${NumberField} value=${cur} min=${item.min} max=${item.max} step="any" style=${{ width: '9rem' }}
                            onChange=${e => setEdits(s => ({ ...s, [item.key]: e.target.value }))} />
                          <${UiButton} variant="secondary"
                            disabled=${!changed || busy === item.key}
                            onClick=${() => put(item, Number(draft))}>save<//>
                        </div>`}
                  </td>
                  <td class=${'px-3 py-2 text-zinc-500 ' + (item.type === 'json' ? 'max-w-[14rem] truncate' : 'whitespace-nowrap')}
                      title=${JSON.stringify(item.default)}>
                    ${item.secret
                      ? (item.set ? 'secret · set' : 'secret · not set')
                      : `default ${JSON.stringify(item.default)}${item.min !== undefined ? ' · ' + item.min + '–' + item.max : ''}`}
                  </td>
                  <td class="px-3 py-2">
                    <span class=${'badge ' + (item.source === 'db' ? 'b-stop' : 'b-mut')}>${item.source}</span>
                  </td>
                  <td class="px-3 py-2 text-right">
                    ${item.source === 'db' && html`<button class="text-[11px] text-zinc-500 hover:text-zinc-300" disabled=${busy === item.key} onClick=${() => reset(item)}>reset</button>`}
                  </td>
                </tr>`;
            })}
          </tbody></table>
          </div>
        </div>`)}
      <div class="text-[10px] text-zinc-600 px-1">changes apply fleet-wide within ~20s · every write is server-validated + audited · prices and billing rails are set in code</div>
    </div>`;
};

// ── BILLING · enforcement blast radius + per-org credit adjustments ────────
// Read:  GET /internal/admin/billing/blast-radius   (who enforcement hits now)
//        GET /internal/admin/orgs/:id/credits       (balance + recent ledger)
// Write: POST /internal/admin/orgs/:id/credits {amount_usd, reason}
// The reason is REQUIRED here because the write lands in an audited ledger and
// changes a real balance; a negative amount deducts and asks for type-to-confirm.
const BillingCreditsView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/billing/blast-radius', token, 0);
  const [orgId, setOrgId] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [acct, setAcct] = useState(null);
  const [acctErr, setAcctErr] = useState('');
  const rows = brRows(data);
  // Idempotency key per FORM CONTENT: a double-click, or a retry after a lost
  // response, collapses into one adjustment instead of paying twice. Editing any
  // field mints a new key (a deliberate second adjustment). Charset matches the
  // server's ^[A-Za-z0-9:_.-]+$.
  const keyRef = useRef({ sig: '', key: '' });
  const idemKey = (sig) => {
    if (keyRef.current.sig !== sig) {
      keyRef.current = { sig, key: 'admin-ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) };
    }
    return keyRef.current.key;
  };

  const loadOrg = async (id) => {
    setAcct(null); setAcctErr('');
    if (!id) return;
    try { setAcct(await apiJSON('/internal/admin/orgs/' + encodeURIComponent(id) + '/credits', token)); }
    catch (e) { setAcctErr(String(e?.message || e)); }
  };
  const select = (id) => { setOrgId(id); loadOrg(id); };

  const submit = async () => {
    const id = String(orgId).trim();
    const amt = Number(String(amount).trim());
    if (!id) { await uiAlert({ title: 'No org selected', body: 'Enter or pick an org id first.', tone: 'warn' }); return; }
    if (!Number.isFinite(amt) || amt === 0) {
      await uiAlert({ title: 'Enter an amount', body: 'A non-zero dollar amount is required. A negative amount deducts.', tone: 'warn' });
      return;
    }
    if (String(reason).trim().length < 3) {
      await uiAlert({ title: 'Reason required', body: 'This adjustment is audited. Say why it is being made.', tone: 'warn' });
      return;
    }
    const grant = amt > 0;
    const ok = await uiConfirm({
      title: grant ? 'Grant credits?' : 'Deduct credits?',
      subtitle: id,
      body: `${grant ? 'Grant' : 'Deduct'} $${Math.abs(amt).toFixed(2)} ${grant ? 'to' : 'from'} ${id}.\n\n`
        + `Reason: ${String(reason).trim()}\n\nThis changes a real balance and writes an audited ledger row.`,
      tone: grant ? 'success' : 'danger',
      confirmLabel: grant ? 'Grant' : 'Deduct',
      requireType: grant ? undefined : 'deduct',
    });
    if (!ok) return;
    setSaving(true);
    try {
      const res = await apiJSON('/internal/admin/orgs/' + encodeURIComponent(id) + '/credits', token, {
        method: 'POST',
        body: JSON.stringify({
          amount_usd: amt,
          reason: String(reason).trim(),
          idempotency_key: idemKey(`${id}|${amt}|${String(reason).trim()}`),
        }),
      });
      // applied:false means this exact key already landed — the balance did NOT
      // move again. Say so rather than let it read as a second adjustment.
      await uiAlert({
        title: res?.applied === false ? 'Already applied' : (grant ? 'Credits granted' : 'Credits deducted'),
        subtitle: id,
        body: res?.applied === false
          ? 'This adjustment was already applied, so the balance is unchanged.\n\n'
            + `Balance: ${usdStr(brNum(res, ['balance_usd']))}`
          : `${usdStr(brNum(res, ['amount_usd']))} applied.\n\nBalance: ${usdStr(brNum(res, ['balance_usd']))}`,
        tone: res?.applied === false ? 'warn' : 'success',
      });
      setAmount(''); setReason('');
      await loadOrg(id);
      reload?.();
    } catch (e) {
      await uiAlert({ title: 'Adjustment failed', subtitle: id, body: String(e?.message || e), tone: 'danger' });
    } finally { setSaving(false); }
  };

  const balUsd = acct == null ? null
    : (brNum(acct, ['balance_usd', 'balanceUsd']) ?? (brNum(acct, ['balance_micros', 'balanceMicros']) == null ? null : brNum(acct, ['balance_micros', 'balanceMicros']) / 1_000_000));
  const ledger = Array.isArray(acct?.ledger) ? acct.ledger : [];

  return html`
    <div class="space-y-4">
      <!-- blast radius -->
      <div>
        <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 mb-1">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">enforcement blast radius</div>
          <div class="text-[10px] text-zinc-600">
            ${numStr(brOrgsBlocked(data))} org(s) blocked · ${numStr(brRunningSbx(data))} running sandbox(es) · ${numStr(brNegOrgs(data))} already negative
            ${data?.enforcement ? html`<span class="ml-2">· flag ${data.enforcement.flag_on ? 'ON' : 'off'}${data.enforcement.allowlist_scoped ? ` · scoped to ${numStr(brNum(data.enforcement, ['allowlist_size']))}` : ''} · grace ${numStr(brGraceMin(data))}m</span>` : null}
          </div>
          <button class="ml-auto text-[10px] text-zinc-500 hover:text-zinc-200" onClick=${() => reload?.()}>refresh</button>
        </div>
        ${loading && !data
          ? html`<${SkelTable} heads=${['org', 'name', 'balance', 'running', 'negative for', '']} cols=${[{ w: 140, cls: 'font-mono' }, { w: 140 }, { w: 70, num: true }, { w: 50, num: true }, { w: 110 }, { type: 'btns', n: 1, cls: 'text-right' }]} n=${6} />`
          : err
            ? html`<div class="p-4 text-red-400 text-xs">${err} · blast radius unavailable (platform admin only).</div>`
            : rows.length === 0
              ? html`<div class="p-6 text-center text-xs text-zinc-500">
                  no orgs would be blocked right now${brOrgsBlocked(data) == null ? ' (or this control plane does not report the list yet)' : ''}.
                </div>`
              : html`<div class="table-scroll"><table class="w-full text-xs data-table">
                  <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                    <th>org</th><th>name</th><th>balance</th><th>running</th><th>negative for</th><th></th>
                  </tr></thead>
                  <tbody class="divide-y divide-zinc-900">${rows.map((o, i) => html`
                    <tr key=${brOrgId(o) || i}>
                      <td class="font-mono text-zinc-300">${brOrgId(o) || '—'}</td>
                      <td class="text-zinc-200">
                        ${o.name || '—'}
                        ${o.no_credit_account === true ? html`<span class="badge b-mut ml-1.5" title="no credit_accounts row, reads as $0">no account</span>` : null}
                        ${o.auto_topup_enabled === true ? html`<span class="badge b-run ml-1.5" title="auto top-up is on for this org">auto</span>` : null}
                      </td>
                      <td class=${'tabular-nums ' + ((brBalUsd(o) ?? 0) < 0 ? 'text-red-400' : 'text-zinc-300')}>${usdStr(brBalUsd(o))}</td>
                      <td class="tabular-nums text-zinc-400">${numStr(brRunning(o))}</td>
                      <td class="text-zinc-500">
                        ${o.negative_since ? ageStr(o.negative_since) : '—'}
                        ${o.past_grace === true ? html`<span class="badge b-err ml-1.5" title="running sandboxes get STOPPED (never deleted) on the next reconciler pass">past grace</span>` : null}
                      </td>
                      <td class="text-right">
                        <button class="text-[11px] text-zinc-400 hover:text-zinc-100 border border-zinc-800 px-2 py-0.5"
                          onClick=${() => select(brOrgId(o))}>credits</button>
                      </td>
                    </tr>`)}
                  </tbody></table>
                  ${data?.would_block_truncated === true ? html`<div class="px-3 py-2 text-[10px] text-zinc-600 border-t border-zinc-900">
                    list capped at ${numStr(brNum(data, ['limit']))} rows · the counts above cover every org
                  </div>` : null}
                </div>`}
      </div>

      <!-- per-org credit adjustment -->
      <${Frame} className="p-3">
        <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">adjust credits</div>
        <div class="flex flex-wrap items-end gap-2">
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">org id</div>
            <${UiInput} value=${orgId} placeholder="org_…" spellcheck=${false}
              style=${{ width: '16rem' }}
              onInput=${e => setOrgId(e.target.value)}
              onBlur=${() => loadOrg(String(orgId).trim())} />
          </div>
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">amount usd</div>
            <${NumberField} value=${amount} step="any" placeholder="25" prefix="$" style=${{ width: '10rem' }}
              onChange=${e => setAmount(e.target.value)} />
          </div>
          <div class="flex-1" style=${{ minWidth: '14rem' }}>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">reason (required)</div>
            <${UiInput} value=${reason} placeholder="goodwill credit · incident 2026-07-25"
              style=${{ width: '100%' }}
              onInput=${e => setReason(e.target.value)} />
          </div>
          <${UiButton} variant="secondary" disabled=${saving} onClick=${submit}>
            ${saving ? 'applying…' : 'apply'}
          <//>
        </div>
        <div class="text-[10px] text-zinc-600 mt-2">positive grants, negative deducts · audited · the balance changes immediately</div>

        ${acctErr && html`<div class="mt-3 text-xs text-red-400">${acctErr}</div>`}
        ${acct && html`
          <div class="mt-3 border-t border-zinc-900 pt-3">
            <div class="flex flex-wrap items-baseline gap-3">
              <div class="text-[10px] uppercase tracking-wider text-zinc-500">balance</div>
              <div class=${'text-lg tabular-nums ' + ((balUsd ?? 0) < 0 ? 'text-red-400' : 'text-zinc-100')}>${usdStr(balUsd)}</div>
              ${acct.org?.name ? html`<div class="text-[11px] text-zinc-400">${acct.org.name}</div>` : null}
              ${acct.org?.internal === true ? html`<span class="badge b-mut" title="internal orgs are exempt from enforcement">internal</span>` : null}
              ${acct.negative_since && html`<div class="text-[10px] text-red-400">
                negative for ${ageStr(acct.negative_since)}${acct.grace_deadline ? ` · stops at ${timeStr(acct.grace_deadline)} UTC` : ''}
              </div>`}
              ${acct.enforcement && html`<div class="text-[10px] text-zinc-500">
                enforcement ${acct.enforcement.live_for_org ? 'LIVE for this org' : (acct.enforcement.flag_on ? 'flag on, not in scope for this org' : 'off fleet-wide')}
              </div>`}
              ${acct.auto_topup?.enabled === true ? html`<span class="badge b-run" title=${'threshold $' + (acct.auto_topup.threshold_usd ?? '?') + ' · amount $' + (acct.auto_topup.amount_usd ?? '?')}>auto top-up on</span>` : null}
              ${acct.auto_topup?.suspended_reason ? html`<span class="badge b-err" title=${String(acct.auto_topup.suspended_reason)}>top-up paused</span>` : null}
            </div>
            ${ledger.length === 0
              ? html`<div class="text-xs text-zinc-500 mt-2">no ledger rows for this org yet.</div>`
              : html`<div class="table-scroll mt-2"><table class="w-full text-xs data-table">
                  <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                    <th>when</th><th>type</th><th>amount</th><th>reason</th>
                  </tr></thead>
                  <tbody class="divide-y divide-zinc-900">${ledger.slice(0, 15).map((r, i) => {
                    const amt = brNum(r, ['amount_usd', 'amountUsd']) ?? (brNum(r, ['amount_micros', 'amountMicros']) == null ? null : brNum(r, ['amount_micros', 'amountMicros']) / 1_000_000);
                    return html`<tr key=${r.id || i}>
                      <td class="text-zinc-500 whitespace-nowrap">${r.created_at || r.createdAt ? ageStr(r.created_at || r.createdAt) + ' ago' : '—'}</td>
                      <td class="text-zinc-400">${r.type || r.kind || '—'}</td>
                      <td class=${'tabular-nums ' + ((amt ?? 0) < 0 ? 'text-zinc-300' : 'text-emerald-300')}>${usdStr(amt, 4)}</td>
                      <td class="text-zinc-500">${r.reason || r.description || '—'}</td>
                    </tr>`;
                  })}</tbody></table></div>`}
          </div>`}
      <//>
    </div>`;
};

// ── PAYMENTS · REFUNDS — every inbound charge, and the lever to send it back ──
//
// Read:  GET  /internal/admin/payments                (list, all orgs, filterable)
//        GET  /internal/admin/payments/:id            (detail + LIVE Stripe + consequences)
// Write: POST /internal/admin/payments/:pi/refund     (idempotency key REQUIRED)
//        POST /internal/admin/orgs/:id/tier/reclaim   (one-way: only ever lowers)
//        POST /internal/admin/orgs/:id/auto-topup/suspend|resume
//
// The screen is built around one idea: a refund is never just a refund. It claws
// back credit (possibly past zero, which starts the reaper's grace clock), it can
// strand an org on a tier its signals no longer earn, and — if it reverses an auto
// top-up — it can hand the sweep a below-threshold balance and an armed card,
// which re-charges the customer within the next cycle. So the result of a refund
// is not a toast; it is a panel showing all three, each with its own undo.

const centsUsd = (c, d = 2) => (c == null ? '—'
  : (Number(c) < 0 ? '−$' : '$') + Math.abs(Number(c) / 100).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const microsUsd = (m, d = 2) => (m == null ? '—'
  : (Number(m) < 0 ? '−$' : '$') + Math.abs(Number(m) / 1_000_000).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));

const PAY_STATE_BADGE = {
  settled: 'b-run', partially_refunded: 'b-stop', refunded: 'b-mut', disputed: 'b-err',
};
const PAY_STATE_LABEL = {
  settled: 'settled', partially_refunded: 'part. refunded', refunded: 'refunded', disputed: 'disputed',
};
const PayStateBadge = ({ state }) => html`
  <span class=${`badge ${PAY_STATE_BADGE[state] || 'b-mut'}`}>${PAY_STATE_LABEL[state] || state}</span>`;

// A labelled figure. `tone` colours the number, never the label — the eye should
// land on the amount that is unusual, not on a wall of coloured text.
const PayStat = ({ label, value, sub, tone = 'text-zinc-100' }) => html`
  <${Frame} className="p-2.5">
    <div class="text-[10px] uppercase tracking-wider text-zinc-500">${label}</div>
    <div class=${`text-base tabular-nums mt-0.5 ${tone}`}>${value}</div>
    ${sub && html`<div class="text-[10px] text-zinc-600 mt-0.5">${sub}</div>`}
  <//>`;

// One consequence of a refund: what happened, and the button that undoes it.
const ConsequenceCard = ({ icon: Icon, label, tone = 'neutral', headline, detail, action }) => html`
  <${Frame} className="p-2.5 flex flex-col gap-1.5">
    <div class="flex items-center gap-1.5">
      <div class=${`w-5 h-5 inline-flex items-center justify-center border ${DLG_TONE[tone] || DLG_TONE.neutral}`}>
        <${Icon} className="w-3 h-3" strokeWidth=${1.5} />
      </div>
      <div class="text-[10px] uppercase tracking-wider text-zinc-500">${label}</div>
    </div>
    <div class="text-[12px] text-zinc-200 leading-snug">${headline}</div>
    ${detail && html`<div class="text-[10px] text-zinc-500 leading-relaxed">${detail}</div>`}
    ${action && html`<div class="mt-auto pt-1">${action}</div>`}
  <//>`;

// The three things a clawback knocks over, each with its revert. Rendered inside
// the detail modal after a refund AND standalone on any payment, because the
// tier gap and the top-up risk exist whether or not this session caused them.
const ConsequencesPanel = ({ c, token, orgId, onChanged }) => {
  const [busy, setBusy] = useState('');
  if (!c) return null;
  const at = c.auto_topup || {};
  const tier = c.tier || {};

  const reclaim = async () => {
    const ok = await uiConfirm({
      title: 'Reclaim this tier?',
      subtitle: orgId,
      body: `${orgId} sits on ${tier.currentTier} but currently qualifies for ${tier.qualifiesTier ?? 'free'}.\n\n`
        + 'This lowers the org to what its signals earn right now. It can only ever LOWER a tier — '
        + 'if the org qualifies for what it holds, nothing happens.',
      tone: 'danger', confirmLabel: 'Reclaim', requireType: 'reclaim',
    });
    if (!ok) return;
    setBusy('tier');
    try {
      const res = await apiJSON(`/internal/admin/orgs/${encodeURIComponent(orgId)}/tier/reclaim`, token, {
        method: 'POST', body: JSON.stringify({ reason: 'refund issued — reclaiming to qualification' }),
      });
      await uiAlert({
        title: res?.status === 'reclaimed' ? 'Tier reclaimed' : 'Nothing to reclaim',
        subtitle: orgId,
        body: res?.status === 'reclaimed'
          ? `${res.fromTier} → ${res.toTier}. The new limits apply immediately.`
          : `No change: ${res?.reason || 'the org still qualifies for its current tier'}.`,
        tone: res?.status === 'reclaimed' ? 'success' : 'warn',
      });
      onChanged?.();
    } catch (e) {
      await uiAlert({ title: 'Reclaim failed', subtitle: orgId, body: String(e?.message || e), tone: 'danger' });
    } finally { setBusy(''); }
  };

  const topup = async (mode) => {
    if (mode === 'suspend') {
      const ok = await uiConfirm({
        title: 'Suspend auto top-up?',
        subtitle: orgId,
        body: 'The sweep stops charging this org\'s card. Their settings (threshold, amount, card) are left '
          + 'untouched, so resuming restores the exact previous behaviour.',
        tone: 'warn', confirmLabel: 'Suspend',
      });
      if (!ok) return;
    }
    setBusy('topup');
    try {
      await apiJSON(`/internal/admin/orgs/${encodeURIComponent(orgId)}/auto-topup/${mode}`, token, {
        method: 'POST',
        body: JSON.stringify(mode === 'suspend' ? { reason: 'suspended by admin after a refund' } : {}),
      });
      onChanged?.();
    } catch (e) {
      await uiAlert({ title: 'Auto top-up change failed', subtitle: orgId, body: String(e?.message || e), tone: 'danger' });
    } finally { setBusy(''); }
  };

  const negative = (c.balance_micros ?? 0) < 0;

  // TIER. Three distinct states, and the difference matters: the engine fixes
  // some gaps on its own, and telling an operator to click a button for one of
  // those is how a panel teaches people to ignore it.
  const tierCard = !tier.managed
    ? { tone: 'neutral', headline: 'Manual or internal org', detail: tier.reason || 'the auto-tier engine never touches this org', action: null }
    : tier.overTier
      ? {
          tone: tier.wouldAutoReclaim ? 'warn' : 'danger',
          headline: `Holding ${tier.currentTier}, qualifies for ${tier.qualifiesTier ?? 'free'}`,
          detail: tier.wouldAutoReclaim
            ? 'Every gate is open, so the next sweep reclaims this automatically. Click only to do it now.'
            : `Nothing will fix this on its own — ${!tier.enabled ? 'the tier engine is off fleet-wide'
                : tier.mode !== 'enforce' ? 'the engine is in observe mode' : 'billing.tier_reclaim is off'}.`,
          action: html`<${UiButton} variant="danger" disabled=${busy === 'tier'} onClick=${reclaim}>
            ${busy === 'tier' ? 'reclaiming…' : 'reclaim tier'}<//>`,
        }
      : { tone: 'success', headline: `On ${tier.currentTier}, and still earns it`, detail: null, action: null };

  // AUTO TOP-UP. `will_recharge` is flag-gated; `would_recharge_if_enabled` is
  // the org's own configuration. An armed org held back only by the fleet flag
  // is still a charge waiting to happen, so it gets a warning, not a green tick.
  const topupCard = at.suspended
    ? {
        tone: 'warn', headline: 'Suspended',
        detail: at.suspended_reason || 'the circuit breaker is tripped',
        action: html`<${UiButton} variant="secondary" disabled=${busy === 'topup'} onClick=${() => topup('resume')}>
          ${busy === 'topup' ? 'working…' : 're-arm'}<//>`,
      }
    : at.will_recharge || at.would_recharge_if_enabled
      ? {
          tone: at.will_recharge ? 'danger' : 'warn',
          headline: at.will_recharge
            ? `Will re-charge ${centsUsd((at.amount_usd ?? 0) * 100)} on the next sweep`
            : 'Armed and under threshold',
          detail: at.will_recharge
            ? `Balance is under the ${centsUsd((at.threshold_usd ?? 0) * 100)} threshold with a card on file — the customer sees this refund and a fresh identical charge.`
            : at.note,
          action: html`<${UiButton} variant="danger" disabled=${busy === 'topup'} onClick=${() => topup('suspend')}>
            ${busy === 'topup' ? 'working…' : 'suspend top-up'}<//>`,
        }
      : { tone: 'neutral', headline: at.enabled ? 'No re-charge due' : 'Off for this org', detail: at.note, action: null };

  return html`
    <div class="grid gap-2 grid-cols-1 sm:grid-cols-3">
      <${ConsequenceCard} icon=${Gauge} label="balance"
        tone=${negative ? 'danger' : 'neutral'}
        headline=${microsUsd(c.balance_micros)}
        detail=${negative
          ? `Negative since ${ageStr(c.negative_since)} ago · sandboxes STOP at ${timeStr(c.grace_deadline)} UTC (${c.grace_minutes}m grace)`
          : 'wallet is in credit'} />
      <${ConsequenceCard} icon=${TrendingUp} label="tier" ...${tierCard} />
      <${ConsequenceCard} icon=${CreditCard} label="auto top-up" ...${topupCard} />
    </div>`;
};

// The refund form. Lives inline in the detail modal rather than in a nested
// dialog, because the operator needs the Stripe figures above it while typing an
// amount — and because the typed confirmation belongs on the LAST step, not this one.
const RefundForm = ({ payment, stripe, token, onDone, onCancel }) => {
  const refundable = stripe?.refundable_cents ?? null;
  const [amount, setAmount] = useState('');            // blank == everything refundable
  const [reason, setReason] = useState('');
  const [stripeReason, setStripeReason] = useState('requested_by_customer');
  const [suspend, setSuspend] = useState(payment.type === 'topup');
  const [busy, setBusy] = useState(false);

  // One key per FORM CONTENT: a double-click or a retry after a lost response
  // collapses into one refund; editing any field mints a new key (a deliberate
  // second refund). Charset matches the server's ^[A-Za-z0-9:_.-]+$.
  const keyRef = useRef({ sig: '', key: '' });
  const idemKey = (sig) => {
    if (keyRef.current.sig !== sig) {
      keyRef.current = { sig, key: 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) };
    }
    return keyRef.current.key;
  };

  const amt = String(amount).trim() === '' ? null : Number(String(amount).trim());
  const amtCents = amt == null ? refundable : Math.round(amt * 100);
  const overLimit = refundable != null && amtCents != null && amtCents > refundable;
  const badAmount = amt != null && (!Number.isFinite(amt) || amt <= 0);

  const submit = async () => {
    if (badAmount) { await uiAlert({ title: 'Enter a valid amount', body: 'Leave it blank to refund everything still refundable, or enter a positive dollar amount.', tone: 'warn' }); return; }
    if (overLimit) { await uiAlert({ title: 'Amount is too large', body: `Stripe reports ${centsUsd(refundable)} still refundable on this payment.`, tone: 'warn' }); return; }
    if (String(reason).trim().length < 3) { await uiAlert({ title: 'Reason required', body: 'This refund is audited and the reason is stored on the Stripe refund. Say why.', tone: 'warn' }); return; }

    const ok = await uiConfirm({
      title: `Refund ${centsUsd(amtCents)}?`,
      subtitle: payment.payment_intent,
      body: `${centsUsd(amtCents)} goes back to ${payment.org_name || payment.org_id}.\n\n`
        + `Reason: ${String(reason).trim()}\n\n`
        + 'This moves REAL money at Stripe and immediately claws back the credit it bought — '
        + 'the wallet may go negative.'
        + (suspend ? '\n\nAuto top-up will also be suspended for this org.' : ''),
      tone: 'danger', confirmLabel: 'Refund', requireType: 'refund',
    });
    if (!ok) return;

    setBusy(true);
    try {
      const res = await apiJSON(`/internal/admin/payments/${encodeURIComponent(payment.payment_intent)}/refund`, token, {
        method: 'POST',
        body: JSON.stringify({
          ...(amt == null ? {} : { amount_usd: amt }),
          reason: String(reason).trim(),
          stripe_reason: stripeReason,
          suspend_auto_topup: suspend,
          idempotency_key: idemKey(`${payment.payment_intent}|${amtCents}|${String(reason).trim()}|${suspend}`),
        }),
      });
      onDone(res);
    } catch (e) {
      // An INDETERMINATE failure is not a failure — the refund may well have gone
      // through. Retrying is the right move, but ONLY under the same key: a new
      // one would issue a second real refund. The form keeps its key as long as
      // the fields are untouched, so "try again" is literally correct here.
      const msg = String(e?.message || e);
      const indeterminate = msg.includes('stripe_indeterminate') || msg.includes('did not complete');
      await uiAlert({
        title: indeterminate ? 'Refund outcome unknown' : 'Refund failed',
        subtitle: payment.payment_intent,
        body: indeterminate
          ? `${msg}\n\nPress Refund again WITHOUT editing any field — that reuses the same key, checks Stripe, and finishes the job either way.`
          : msg,
        tone: indeterminate ? 'warn' : 'danger',
      });
    } finally { setBusy(false); }
  };

  return html`
    <${Frame} className="p-3 space-y-2.5">
      <div class="text-[11px] uppercase tracking-wider text-zinc-500">issue a refund</div>
      <div class="flex flex-wrap items-end gap-2">
        <div>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">amount usd</div>
          <${NumberField} step="0.01" min="0" value=${amount} prefix="$"
            placeholder=${refundable == null ? 'full' : (refundable / 100).toFixed(2)}
            invalid=${!!(overLimit || badAmount)}
            style=${{ width: '11rem' }} onChange=${e => setAmount(e.target.value)} />
        </div>
        <div>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">stripe reason</div>
          <${PlatinumSelect} value=${stripeReason} className="input" style=${{ width: '13rem' }}
            onChange=${e => setStripeReason(e.target.value)}>
            <option value="requested_by_customer">requested by customer</option>
            <option value="duplicate">duplicate</option>
            <option value="fraudulent">fraudulent</option>
          <//>
        </div>
        <div class="flex-1" style=${{ minWidth: '15rem' }}>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">reason (required, audited)</div>
          <${UiInput} value=${reason} placeholder="customer cancelled — ticket #1234"
            style=${{ width: '100%' }} onInput=${e => setReason(e.target.value)} />
        </div>
      </div>
      <label class="flex items-center gap-2 text-[11px] text-zinc-400 cursor-pointer select-none">
        <input type="checkbox" checked=${suspend} onChange=${e => setSuspend(e.target.checked)} />
        <span>suspend auto top-up for this org</span>
        ${payment.type === 'topup' && html`<span class="badge b-stop">recommended — this IS a top-up</span>`}
      </label>
      <div class="text-[10px] text-zinc-600">
        ${refundable == null
          ? 'Stripe could not be reached, so the refundable amount is unknown — the server will refuse rather than refund blind.'
          : `${centsUsd(refundable)} still refundable · blank amount refunds all of it`}
      </div>
      <div class="flex items-center gap-2 pt-0.5">
        <${UiButton} variant="danger" disabled=${busy || refundable === 0} onClick=${submit}>
          ${busy ? 'refunding…' : 'refund'}
        <//>
        <${UiButton} variant="secondary" disabled=${busy} onClick=${onCancel}>cancel<//>
      </div>
    <//>`;
};

// The drill-down. One live Stripe read sits behind this screen; everything else
// is our own record. `drift` is the payoff — a refund issued in the Stripe
// dashboard whose webhook never landed shows up here instead of staying
// invisible until someone reconciles the books by hand.
const PaymentDetail = ({ id, token, onClose, onMutated }) => {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [result, setResult] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await apiJSON(`/internal/admin/payments/${encodeURIComponent(id)}`, token)); setErr(''); }
    catch (e) { setErr(String(e?.message || e)); }
    finally { setLoading(false); }
  }, [id, token]);
  useEffect(() => { load(); }, [load]);

  const p = data?.payment;
  const s = data?.stripe;
  const drift = data?.drift;
  const refundable = s?.refundable_cents ?? null;

  const afterRefund = async (res) => {
    setResult(res);
    setShowForm(false);
    await load();
    onMutated?.();
  };

  const body = html`
    <div class="space-y-3">
      ${loading && !data ? html`<div class="p-6 text-center text-xs text-zinc-500"><${Spinner} /> loading payment…</div>` : null}
      ${err ? html`<div class="p-3 text-xs text-red-400">${err}</div>` : null}
      ${p && html`<${React.Fragment}>

        <!-- headline figures -->
        <div class="grid gap-2 grid-cols-2 lg:grid-cols-4">
          <${PayStat} label="charged" value=${centsUsd(p.cash_cents)}
            sub=${p.type === 'topup' ? 'auto top-up' : (p.pack_id || 'credit purchase')} />
          <${PayStat} label="credit granted" value=${microsUsd(p.credit_micros)}
            sub=${p.cash_cents && p.credit_micros > p.cash_cents * 10_000 ? 'includes a pack bonus' : null}
            tone="text-emerald-300" />
          <${PayStat} label="refunded" value=${centsUsd(p.refunded_cents)}
            sub=${p.clawed_back_micros ? `${microsUsd(p.clawed_back_micros)} of credit clawed back` : 'nothing yet'}
            tone=${p.refunded_cents > 0 ? 'text-amber-300' : 'text-zinc-500'} />
          <${PayStat} label="refundable now" value=${refundable == null ? '—' : centsUsd(refundable)}
            sub=${s?.ok === false ? 'Stripe unreachable' : 'live from Stripe'}
            tone=${refundable ? 'text-zinc-100' : 'text-zinc-500'} />
        </div>

        <!-- identity -->
        <${Frame} className="p-2.5 text-[11px] space-y-1">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <${PayStateBadge} state=${p.state} />
            <span class="text-zinc-300">${p.org_name || '—'}</span>
            <span class="font-mono text-zinc-500">${p.org_id}</span>
            <span class="text-zinc-600 ml-auto">${ageStr(p.created_at)} ago</span>
          </div>
          <div class="grid gap-x-4 gap-y-0.5 text-[10px] font-mono text-zinc-600 grid-cols-1 sm:grid-cols-2 break-all">
            ${p.payment_intent && html`<div>pi · <span class="text-zinc-400">${p.payment_intent}</span></div>`}
            ${p.checkout_session && html`<div>cs · <span class="text-zinc-400">${p.checkout_session}</span></div>`}
            ${p.order_id && html`<div>order · <span class="text-zinc-400">${p.order_id}</span></div>`}
            ${p.attempt_id && html`<div>attempt · <span class="text-zinc-400">${p.attempt_id}</span></div>`}
          </div>
        <//>

        <!-- the reconciliation check: Stripe's number vs ours -->
        ${drift && html`
          <${Frame} className="p-2.5 border-amber-500/40">
            <div class="flex items-start gap-2">
              <${AlertTriangle} className="w-3.5 h-3.5 text-amber-400 mt-0.5 shrink-0" strokeWidth=${1.5} />
              <div class="text-[11px] leading-relaxed">
                <div class="text-amber-300">Stripe and this ledger disagree by ${centsUsd(Math.abs(drift.delta_cents))}.</div>
                <div class="text-zinc-500 mt-0.5">
                  Stripe says ${centsUsd(drift.stripe_refunded_cents)} refunded; we recorded ${centsUsd(drift.local_refunded_cents)}.
                  ${drift.delta_cents > 0
                    ? ' A refund was almost certainly issued in the Stripe dashboard and its webhook never landed — the credit was never clawed back.'
                    : ' We clawed back more than Stripe refunded. Check for a hand-written ledger adjustment.'}
                </div>
              </div>
            </div>
          <//>`}

        <!-- what a refund did / would knock over -->
        ${result && html`
          <${Frame} className=${`p-2.5 ${result.applied ? 'border-emerald-500/40' : 'border-amber-500/40'}`}>
            <div class="flex items-start gap-2">
              <${result.applied ? CheckCircle2 : AlertCircle} className=${`w-3.5 h-3.5 mt-0.5 shrink-0 ${result.applied ? 'text-emerald-400' : 'text-amber-400'}`} strokeWidth=${1.5} />
              <div class="text-[11px] leading-relaxed">
                <div class=${result.applied ? 'text-emerald-300' : 'text-amber-300'}>
                  ${result.applied
                    ? `${centsUsd(result.amount_cents)} refunded${result.state === 'pending' ? ' — Stripe has not settled it yet' : ''}.`
                    // The server distinguishes "already issued" from "failed,
                    // use a new key", so show ITS message rather than a single
                    // catch-all that would be wrong for one of them.
                    : (result.message || 'No second refund was issued.')}
                </div>
                ${result.resumed && html`<div class="text-[10px] text-amber-300/80 mt-0.5">
                  finished an earlier attempt that was claimed but never completed — no duplicate was created
                </div>`}
                <div class="text-zinc-500 mt-0.5">
                  ${result.refund_id ? html`<span class="font-mono">${result.refund_id}</span> · ` : null}
                  ${result.clawback?.applied ? 'credit clawed back' : result.state === 'pending'
                    ? 'the credit clawback lands when Stripe settles it'
                    : (result.clawback?.error ? `clawback FAILED: ${result.clawback.error}` : 'no clawback applied')}
                  ${result.auto_topup_suspended ? ' · auto top-up suspended' : ''}
                </div>
              </div>
            </div>
          <//>`}

        <div>
          <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1.5 px-0.5">
            ${result ? 'what this refund knocked over' : 'org state'}
          </div>
          <${ConsequencesPanel} c=${data.consequences} token=${token} orgId=${p.org_id}
            onChanged=${() => { load(); onMutated?.(); }} />
        </div>

        <!-- refund -->
        ${showForm
          ? html`<${RefundForm} payment=${p} stripe=${s} token=${token}
                   onDone=${afterRefund} onCancel=${() => setShowForm(false)} />`
          : html`
            <div class="flex items-center gap-2">
              <${UiButton} variant="danger" disabled=${!data.stripe_configured || !p.payment_intent || refundable === 0}
                onClick=${() => setShowForm(true)}>
                <${RotateCcw} className="w-3 h-3 inline-block mr-1 -mt-0.5" strokeWidth=${1.5} /> refund…
              <//>
              <span class="text-[10px] text-zinc-600">
                ${!data.stripe_configured ? 'billing is not configured on this control plane'
                  : !p.payment_intent ? 'no PaymentIntent recorded — refund it in the Stripe dashboard'
                  : refundable === 0 ? 'nothing left to refund'
                  // null ≠ 0: Stripe could not be read at all. Saying "— still
                  // refundable" here reads as "nothing left", which is the
                  // opposite of the truth.
                  : refundable == null ? `Stripe unreachable${s?.error ? ` (${s.error})` : ''} — the refundable amount is unknown`
                  : `${centsUsd(refundable)} still refundable`}
              </span>
            </div>`}

        <!-- history -->
        ${(data.clawbacks?.length > 0) && html`
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1 px-0.5">clawbacks against this payment</div>
            <div class="table-scroll">
            <table class="w-full text-xs data-table">
              <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                <th>when</th><th>type</th><th>credit</th><th>cash</th><th>by</th><th>reason</th>
              </tr></thead>
              <tbody class="divide-y divide-zinc-900">${data.clawbacks.map((r, i) => html`
                <tr key=${r.id || i}>
                  <td class="text-zinc-500 whitespace-nowrap">${ageStr(r.created_at)} ago</td>
                  <td class="text-zinc-400">${r.type}${r.kind ? ` · ${r.kind}` : ''}</td>
                  <td class="tabular-nums text-zinc-300">${microsUsd(r.amount_micros, 4)}</td>
                  <td class="tabular-nums text-zinc-400">${centsUsd(r.cash_delta_cents)}</td>
                  <td class="text-zinc-600">${r.actor_type || '—'}</td>
                  <td class="text-zinc-500">${r.reason || r.description || '—'}</td>
                </tr>`)}
              </tbody></table>
            </div>
          </div>`}

        ${(data.refund_requests?.length > 0) && html`
          <div>
            <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1 px-0.5">refunds issued from this panel</div>
            <div class="table-scroll">
            <table class="w-full text-xs data-table">
              <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                <th>when</th><th>amount</th><th>state</th><th>refund id</th><th>reason</th>
              </tr></thead>
              <tbody class="divide-y divide-zinc-900">${data.refund_requests.map((r, i) => html`
                <tr key=${r.id || i}>
                  <td class="text-zinc-500 whitespace-nowrap">${ageStr(r.created_at)} ago</td>
                  <td class="tabular-nums text-zinc-300">${centsUsd(r.amount_cents)}</td>
                  <td><${Badge} state=${r.state === 'succeeded' ? 'done' : r.state === 'failed' ? 'failed' : 'pending'}>${r.state}<//></td>
                  <td class="font-mono text-zinc-600">${r.stripe_refund_id || '—'}</td>
                  <td class="text-zinc-500">${r.failure_message || r.reason || '—'}</td>
                </tr>`)}
              </tbody></table>
            </div>
          </div>`}
      <//>`}
    </div>`;

  return html`
    <div class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-2 sm:p-6"
      onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="modal-shell" style=${{ maxWidth: '940px' }}>
        <div class="modal-head">
          <span class="text-[11px] uppercase tracking-wider text-zinc-400">
            payment ${p ? `· ${centsUsd(p.cash_cents)}` : ''}
          </span>
          <${UiButton} onClick=${onClose} variant="ghost" size="sm" icon aria-label="Close"><${X} className="w-3.5 h-3.5" strokeWidth=${1.5} /><//>
        </div>
        <div class="modal-body">${body}</div>
      </div>
    </div>`;
};

const PAY_TYPES  = [['all', 'all types'], ['purchase', 'purchases'], ['topup', 'auto top-ups']];
const PAY_STATES = [['all', 'all states'], ['settled', 'settled'], ['partially_refunded', 'partially refunded'],
                    ['refunded', 'refunded'], ['disputed', 'disputed']];

const PaymentsView = ({ token }) => {
  const [limit, setLimit]   = useState(50);
  const [offset, setOffset] = useState(0);
  const [qRaw, setQRaw]     = useState('');
  const [type, setType]     = useState('all');
  const [state, setState]   = useState('all');
  const [open, setOpen]     = useState(null);
  const q = useDebounced(qRaw, 300);
  const { data, err, loading, reload } = usePaginated('/internal/admin/payments', token,
    { limit, offset, q, extra: { type, state } });
  const rows = data?.rows || [];

  const setFilter = (fn) => (v) => { fn(v); setOffset(0); };

  return html`
    <div>
      <div class="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-zinc-800">
        <div class="relative">
          <${Search} className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 text-zinc-600" strokeWidth=${1.5} />
          <${UiInput} value=${qRaw} placeholder="org, name, pi_…, cs_…, order" spellcheck=${false}
            className="pl-7" style=${{ width: '20rem' }}
            onInput=${e => { setQRaw(e.target.value); setOffset(0); }} />
        </div>
        <!-- .input is width:100%, so these must be pinned or each select eats a
             whole toolbar row and pushes the table off the first screen. -->
        <${PlatinumSelect} value=${type} className="input" style=${{ width: '10rem' }}
          onChange=${e => setFilter(setType)(e.target.value)}>
          ${PAY_TYPES.map(([v, l]) => html`<option key=${v} value=${v}>${l}</option>`)}
        <//>
        <${PlatinumSelect} value=${state} className="input" style=${{ width: '13rem' }}
          onChange=${e => setFilter(setState)(e.target.value)}>
          ${PAY_STATES.map(([v, l]) => html`<option key=${v} value=${v}>${l}</option>`)}
        <//>
        ${data?.stripe_configured === false && html`
          <span class="badge b-err" title="STRIPE_SECRET_KEY is unset on this control plane">refunds unavailable</span>`}
        <button class="ml-auto text-[10px] text-zinc-500 hover:text-zinc-200" onClick=${reload}>refresh</button>
      </div>

      ${loading && !rows.length
        ? html`<${SkelTable}
            heads=${['when', 'org', 'type', 'charged', 'credit', 'refunded', 'state', '']}
            cols=${[{ w: 60 }, { w: 150 }, { w: 60 }, { w: 60, num: true }, { w: 60, num: true }, { w: 60, num: true }, { type: 'badge' }, { type: 'btns', n: 1, cls: 'text-right' }]}
            n=${8} />`
        : err
          ? html`<div class="p-4 text-red-400 text-xs">${err} · payments unavailable (platform admin only).</div>`
          : rows.length === 0
            ? html`<div class="p-8 text-center text-xs text-zinc-500">
                no payments match${q || type !== 'all' || state !== 'all' ? ' these filters' : ' yet'}.
              </div>`
            : html`<div class="table-scroll"><table class="w-full text-xs data-table">
                <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
                  <th>when</th><th>org</th><th>type</th>
                  <th class="text-right">charged</th><th class="text-right">credit</th><th class="text-right">refunded</th>
                  <th>state</th><th></th>
                </tr></thead>
                <tbody class="divide-y divide-zinc-900">${rows.map((r) => html`
                  <tr key=${r.ledger_id} class="hover:bg-zinc-900/40 cursor-pointer"
                      onClick=${() => setOpen(r.payment_intent || r.ledger_id)}>
                    <td class="text-zinc-500 whitespace-nowrap" title=${String(r.created_at)}>${ageStr(r.created_at)} ago</td>
                    <td class="min-w-0">
                      <div class="text-zinc-200 truncate" style=${{ maxWidth: '15rem' }}>${r.org_name || '—'}</div>
                      <div class="text-[10px] font-mono text-zinc-600 truncate" style=${{ maxWidth: '15rem' }}>${r.org_id}</div>
                    </td>
                    <td class="text-zinc-400">
                      ${r.type === 'topup' ? 'top-up' : 'purchase'}
                      ${r.admin_refunds > 0 ? html`<span class="badge b-arch ml-1" title="refunded from this panel">panel</span>` : null}
                    </td>
                    <td class="text-right tabular-nums text-zinc-200">${centsUsd(r.cash_cents)}</td>
                    <td class="text-right tabular-nums text-zinc-400" title=${`net after clawbacks: ${microsUsd(r.net_credit_micros)}`}>
                      ${microsUsd(r.credit_micros)}
                    </td>
                    <td class=${'text-right tabular-nums ' + (r.refunded_cents > 0 ? 'text-amber-300' : 'text-zinc-700')}>
                      ${r.refunded_cents > 0 ? centsUsd(r.refunded_cents) : '—'}
                    </td>
                    <td><${PayStateBadge} state=${r.state} /></td>
                    <td class="text-right">
                      <${ChevronRight} className="w-3.5 h-3.5 text-zinc-600 inline-block" strokeWidth=${1.5} />
                    </td>
                  </tr>`)}
                </tbody></table>
              </div>`}

      <${Pager} total=${data?.total || 0} offset=${offset} limit=${limit} has_more=${data?.has_more}
        rows=${data?.rows?.length}
        onOffset=${setOffset} onLimit=${(n) => { setLimit(n); setOffset(0); }} />

      ${open && html`<${PaymentDetail} id=${open} token=${token}
        onClose=${() => setOpen(null)} onMutated=${reload} />`}
    </div>`;
};

// ── PROMOTIONS — campaign codes that grant one-time account credit ────────
// Read:  GET /internal/admin/promotions                    (list, every status)
//        GET /internal/admin/promotions/:id/redemptions     (who redeemed it)
// Write: POST  /internal/admin/promotions                   (create)
//        POST  /internal/admin/promotions/:id/disable        (irreversible — confirm)
// There is no delete: a promotion is retired via disable only, so the audit
// trail (which org redeemed what, for how much) always resolves to a real row.
const usdCommas = (n, d = 2) => {
  const v = Number(n);
  return Number.isFinite(v) ? (v < 0 ? '−$' : '$') + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
};
const fmtPromoDate = (v) => {
  if (!v) return '—';
  const d = new Date(String(v).replace(' ', 'T'));
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
};
// Promotion status isn't in stateColour's vocabulary (it knows sandbox/host
// states) — alias onto ones that already carry the right colour, same trick
// as INVITE_BADGE_ALIAS above: active=green, scheduled=blue, exhausted=amber,
// expired/disabled=muted.
const PROMO_BADGE_ALIAS = {
  active:    'running',
  scheduled: 'archived',
  exhausted: 'pending',
  expired:   'stopped',
  disabled:  'stopped',
};

// Expandable per-row detail — fetched lazily, only while its row is open, so
// loading the list never fans out into N detail queries.
const PromoRedemptions = ({ token, promo }) => {
  const { data, err, loading } = useFetch(`/internal/admin/promotions/${encodeURIComponent(promo.id)}/redemptions`, token, 0);
  const rows = Array.isArray(data?.redemptions) ? data.redemptions : [];
  if (loading && !data) return html`<div class="px-3 py-3"><${Spinner} /></div>`;
  if (err) return html`<div class="px-3 py-3 text-red-400 text-[11px]">${err}</div>`;
  if (rows.length === 0) return html`<div class="px-3 py-3 text-[11px] text-zinc-500">no redemptions yet.</div>`;
  return html`
    <div class="px-3 pb-3 table-scroll">
      <table class="w-full text-[11px] data-table">
        <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
          <th>org</th><th>amount</th><th>redeemed</th><th>credit</th>
        </tr></thead>
        <tbody class="divide-y divide-zinc-900">${rows.map((r, i) => html`
          <tr key=${r.id ?? i}>
            <td class="text-zinc-300">${r.org_name || r.org_id || '—'}</td>
            <td class="tabular-nums text-emerald-300">${usdCommas(r.amount_usd)}</td>
            <td class="text-zinc-500 whitespace-nowrap">${r.redeemed_at ? ageStr(r.redeemed_at) + ' ago' : '—'}</td>
            <td class="text-zinc-500 whitespace-nowrap tabular-nums">${r.expired_at
              ? `expired · ${usdCommas(r.expired_usd ?? 0)} unspent taken back`
              : r.expires_at ? `expires ${new Date(r.expires_at).toLocaleString()}` : 'never expires'}</td>
          </tr>`)}
        </tbody>
      </table>
    </div>`;
};

// New-campaign form. codeMode toggles auto-generated vs. a custom code (server
// 409s a duplicate custom code — surfaced here, not guessed client-side).
// "Maximum exposure" is a pure client preview (credit × cap); the server's
// exposure_max_usd on the saved row is the source of truth once it comes back.
const CreatePromotionModal = ({ token, onClose, onCreated }) => {
  const [name, setName] = useState('');
  const [creditUsd, setCreditUsd] = useState('');
  const [codeMode, setCodeMode] = useState('auto');   // 'auto' | 'custom'
  const [code, setCode] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [maxRedemptions, setMaxRedemptions] = useState('');
  const [notes, setNotes] = useState('');
  const [enabled, setEnabled] = useState(true);
  // The credit's life after each claim (blank = never expires), the offer it
  // belongs to (one per person across every code in the group), and whether it
  // is a printed code with a claim page at platinum.dev/<code>.
  const [ttlDays, setTtlDays] = useState('7');
  const [claimGroup, setClaimGroup] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const creditNum = Number(creditUsd);
  const capNum = Number(maxRedemptions);
  const exposureUsd = Number.isFinite(creditNum) && creditNum > 0 && Number.isFinite(capNum) && capNum > 0
    ? creditNum * capNum : null;

  const submit = async () => {
    setErr('');
    const nm = name.trim();
    if (!nm) return setErr('name the campaign');
    if (!Number.isFinite(creditNum) || creditNum <= 0) return setErr('credit amount must be a dollar amount above $0');
    if (codeMode === 'custom' && !code.trim()) return setErr('enter a custom code, or switch to auto-generate');
    if (!startsAt) return setErr('set a start date/time');
    if (!endsAt) return setErr('set an expiry date/time');
    const startIso = new Date(startsAt).toISOString();
    const endIso = new Date(endsAt).toISOString();
    if (!Number.isFinite(new Date(startIso).getTime()) || !Number.isFinite(new Date(endIso).getTime())) return setErr('start/expiry must be valid dates');
    if (new Date(endIso).getTime() <= new Date(startIso).getTime()) return setErr('expiry must be after the start');
    if (!Number.isFinite(capNum) || capNum < 1 || !Number.isInteger(capNum)) return setErr('max redemptions must be a whole number of at least 1');
    const ttlNum = ttlDays.trim() === '' ? null : Number(ttlDays);
    if (ttlNum !== null && (!Number.isFinite(ttlNum) || ttlNum <= 0)) return setErr('credit lifetime must be a number of days above 0, or blank for never');
    if (isPublic && codeMode !== 'custom') return setErr('a public code is printed: give it a custom code');

    const body = {
      name: nm,
      credit_usd: creditNum,
      starts_at: startIso,
      ends_at: endIso,
      max_redemptions: capNum,
      enabled,
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      ...(codeMode === 'custom' ? { code: code.trim().toUpperCase() } : {}),
      ...(ttlNum !== null ? { credit_ttl_days: ttlNum } : {}),
      ...(claimGroup.trim() ? { claim_group: claimGroup.trim().toLowerCase() } : {}),
      public: isPublic,
    };
    setBusy(true);
    try {
      const r = await apiFetch('/internal/admin/promotions', token, { method: 'POST', body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(j?.code === 'code_taken' ? 'That code is already taken.' : (j?.error || `${r.status}`));
        return;
      }
      onCreated?.(j?.promotion);
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return html`
    <${Modal} title="new promotion" onClose=${onClose}>
      <div class="p-5 space-y-4 text-xs">
        <${Field} label="internal campaign name">
          <${Input} value=${name} onChange=${(e) => setName(e.target.value)} placeholder="Summer 2026 launch" autoFocus />
        <//>
        <${Field} label="credit amount (usd)">
          <div class="relative" style=${{ width: '140px' }}>
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">$</span>
            <${NumberField} min="0" step="1" value=${creditUsd}
              onChange=${(e) => setCreditUsd(e.target.value)} placeholder="25"
              className="tabular-nums" style=${{ paddingLeft: '1.4rem', width: '100%' }} />
          </div>
        <//>
        <${Field} label="code">
          <div class="flex gap-1 text-[11px] mb-2">
            <button onClick=${() => setCodeMode('auto')}
              class=${`px-2 py-1 border ${codeMode === 'auto' ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}>auto-generate</button>
            <button onClick=${() => setCodeMode('custom')}
              class=${`px-2 py-1 border ${codeMode === 'custom' ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}>custom</button>
          </div>
          ${codeMode === 'custom'
            ? html`<${Input} value=${code} onChange=${(e) => setCode(e.target.value.toUpperCase())} placeholder="SUMMER25" className="font-mono" />`
            : html`<div class="text-[11px] text-zinc-500">a code is generated on save.</div>`}
        <//>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <${Field} label="starts">
            <${DateTimePicker} value=${startsAt} onChange=${setStartsAt}
              placeholder="pick a start" aria-label="promotion start" />
          <//>
          <${Field} label="expires">
            <${DateTimePicker} value=${endsAt} onChange=${setEndsAt}
              placeholder="pick an expiry" aria-label="promotion expiry" align="end" />
          <//>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <${Field} label="credit lifetime (days)" hint="after each claim; blank = never expires">
            <${NumberField} min="0" step="1" value=${ttlDays}
              onChange=${(e) => setTtlDays(e.target.value)} placeholder="7"
              className="tabular-nums" style=${{ width: '140px' }} />
          <//>
          <${Field} label="claim group" hint="codes in one group = one offer per person">
            <${Input} value=${claimGroup} onChange=${(e) => setClaimGroup(e.target.value.toLowerCase())}
              placeholder="field-kit-01" className="font-mono" />
          <//>
        </div>
        <label class="flex items-center gap-2.5 cursor-pointer select-none">
          <button type="button" onClick=${() => setIsPublic((v) => !v)}
            class=${'badge ' + (isPublic ? 'b-run' : 'b-mut')}>${isPublic ? 'public' : 'private'}</button>
          <span class="text-zinc-500">${isPublic
            ? html`printed code: claim page at <span class="font-mono text-zinc-300">platinum.dev/${(code || 'CODE').toLowerCase()}</span>, 4+ chars`
            : 'typed into Billing → promo code; refusals stay uniform'}</span>
        </label>
        <${Field} label="max total redemptions">
          <${NumberField} min="1" step="1" value=${maxRedemptions}
            onChange=${(e) => setMaxRedemptions(e.target.value)} placeholder="500"
            className="tabular-nums" style=${{ width: '140px' }} />
        <//>
        <${Frame} className="px-3 py-2 flex items-baseline justify-between">
          <span class="text-[11px] uppercase tracking-wider text-zinc-500">maximum exposure</span>
          <span class="tabular-nums text-zinc-100">${exposureUsd == null ? '—' : usdCommas(exposureUsd)}</span>
        <//>
        <${Field} label="internal notes" hint="not shown to customers">
          <${UiTextarea} value=${notes} onChange=${(e) => setNotes(e.target.value)} rows="2"
            style=${{ width: '100%', height: 'auto' }} />
        <//>
        <label class="flex items-center gap-2.5 cursor-pointer select-none">
          <button type="button" onClick=${() => setEnabled((v) => !v)}
            class=${'badge ' + (enabled ? 'b-run' : 'b-mut')}>${enabled ? 'enabled' : 'disabled'}</button>
          <span class="text-zinc-500">live for redemption immediately once saved (when enabled)</span>
        </label>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px]" />
        <div class="flex justify-end gap-2 pt-1">
          <${Btn} variant="subtle" onClick=${onClose} disabled=${busy}>cancel<//>
          <${Btn} variant="primary" onClick=${submit} disabled=${busy}>
            ${busy ? html`<${Spinner} />` : 'create promotion'}
          <//>
        </div>
      </div>
    <//>`;
};

const PromotionsView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/promotions', token, 15000);
  const [creating, setCreating] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [busyId, setBusyId] = useState('');
  const rows = Array.isArray(data?.promotions) ? data.promotions : [];

  const copyCode = (p) => { if (p.code) navigator.clipboard?.writeText(p.code); };

  const disable = async (p) => {
    if (!(await uiConfirm({
      title: 'Disable this promotion?', subtitle: p.name || p.code,
      body: `${p.code || 'This code'} stops accepting redemptions immediately. There is no re-enable — this cannot be undone.`,
      confirmLabel: 'Disable', tone: 'danger',
    }))) return;
    setBusyId(p.id);
    try {
      const r = await apiFetch(`/internal/admin/promotions/${encodeURIComponent(p.id)}/disable`, token, { method: 'POST' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); await uiAlert({ title: 'disable failed', body: j?.error || `${r.status}`, tone: 'danger' }); }
    } finally { setBusyId(''); reload(); }
  };

  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
        <div class="text-[11px] text-zinc-500">${rows.length ? `${rows.length} promotion(s)` : ''}</div>
        <div class="ml-auto">
          <${Btn} variant="primary" onClick=${() => setCreating(true)}>
            <${Plus} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} /> new promotion
          <//>
        </div>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && rows.length === 0 ? html`<${SkelTable} heads=${['', 'code', 'credit', 'window', 'redeemed', 'exposure', 'status', 'actions']} cols=${[{ w: 20 }, { w: 100, cls: 'font-mono' }, { w: 60, num: true }, { w: 140 }, { w: 70, num: true }, { w: 150, num: true }, { type: 'badge' }, { type: 'btns', n: 2, cls: 'text-right' }]} n=${6} />` :
        rows.length === 0 ? html`<div class="p-6 text-center text-zinc-500 text-xs">no promotions yet. create one to get started.</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th></th><th>code</th><th>credit</th><th>window</th><th>redeemed</th><th>exposure</th><th>status</th><th class="text-right pr-3">actions</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${rows.map((p) => html`
            <${React.Fragment} key=${p.id}>
              <tr>
                <td>
                  <button class="text-zinc-500 hover:text-zinc-200" onClick=${() => setExpandedId(expandedId === p.id ? null : p.id)}>
                    <${ChevronRight} className=${`w-3.5 h-3.5 transition-transform ${expandedId === p.id ? 'rotate-90' : ''}`} strokeWidth=${1.5}/>
                  </button>
                </td>
                <td class="font-mono text-zinc-200">${p.code || '—'}
                  <div class="text-[10px] text-zinc-500 font-sans">${[
                    p.public ? 'public' : null,
                    p.credit_ttl_seconds ? `credit ${Math.round(p.credit_ttl_seconds / 86400 * 10) / 10} d` : 'credit never expires',
                    p.claim_group ? `group ${p.claim_group}` : null,
                  ].filter(Boolean).join(' · ')}</div></td>
                <td class="tabular-nums text-zinc-300">${usdCommas(p.credit_usd)}</td>
                <td class="text-zinc-400 whitespace-nowrap">${fmtPromoDate(p.starts_at)} to ${fmtPromoDate(p.ends_at)}</td>
                <td class="tabular-nums text-zinc-400">${numStr(p.redemption_count)}/${numStr(p.max_redemptions)}</td>
                <td class="tabular-nums text-zinc-400">${usdCommas(p.exposure_used_usd)} / ${usdCommas(p.exposure_max_usd)}</td>
                <td><${Badge} state=${PROMO_BADGE_ALIAS[p.status] || 'stopped'}>${p.status || '—'}<//></td>
                <td class="text-right pr-2 whitespace-nowrap">
                  <${IconBtn} icon=${Copy} label="copy code" onClick=${() => copyCode(p)} disabled=${!p.code} />
                  <${IconBtn} icon=${ShieldOff ?? Trash2} label="disable" tone="danger" onClick=${() => disable(p)}
                    disabled=${busyId === p.id || p.status === 'disabled'} loading=${busyId === p.id} />
                </td>
              </tr>
              ${expandedId === p.id ? html`
                <tr class="bg-zinc-950/30">
                  <td></td>
                  <td colSpan="7" class="pb-1">
                    ${p.notes ? html`<div class="px-3 pt-2 text-[11px] text-zinc-500">note: ${p.notes}</div>` : null}
                    <${PromoRedemptions} token=${token} promo=${p} />
                  </td>
                </tr>` : null}
            <//>`)}
          </tbody>
        </table></div>`}
      ${creating ? html`<${CreatePromotionModal} token=${token} onClose=${() => setCreating(false)}
        onCreated=${() => { setCreating(false); reload(); }} />` : null}
    </div>`;
};

// ── AUTOMATIC TIER GRANTS — org auto-tier ladder audit trail ───────────────
// Read:  GET  /internal/admin/tiers?limit=50              (recent grants, all orgs, newest first)
// Write: POST /internal/admin/tiers/orgs/:id/reevaluate     (re-run the evaluator for one org)
// There is no "set tier" here — evaluateOrg() only reconciles an org to whatever
// it currently qualifies for right now, so reevaluate can never grant a tier the
// org's own signals don't support (same posture as tierAdmin.ts on the server).
// mode='observe' rows are DRY-RUN decisions (billing.tier_upgrade_mode=observe)
// logged for visibility only — nothing moved; mode='enforce' rows are real
// transitions. Badge reuses the shared running/archived colours: enforce=green
// (it happened), observe=blue (it was only logged).
const fmtCents = (c) => '$' + (Number(c || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// snapshot is the signal state AT the moment of the grant (tierUpgrade.ts
// applyTier) — not live data, so it can (correctly) disagree with an org's
// CURRENT signals after e.g. a later chargeback.
const tierSnapshotSummary = (s) => {
  if (!s || typeof s !== 'object') return '—';
  const bits = [];
  if (typeof s.emailVerified === 'boolean') bits.push(s.emailVerified ? 'email ✓' : 'email ✗');
  if (typeof s.hasCard === 'boolean') bits.push(s.hasCard ? 'card ✓' : 'card ✗');
  if (s.cashCumCents != null) bits.push(fmtCents(s.cashCumCents) + ' paid');
  return bits.length ? bits.join(' · ') : '—';
};

const TiersView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/tiers?limit=50', token, 15000);
  const [busyId, setBusyId] = useState('');
  const rows = Array.isArray(data?.grants) ? data.grants : [];

  const reevaluate = async (orgId) => {
    if (!orgId || busyId) return;
    setBusyId(orgId);
    try {
      const r = await apiFetch(`/internal/admin/tiers/orgs/${encodeURIComponent(orgId)}/reevaluate`, token, { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { await uiAlert({ title: 'reevaluate failed', body: j?.error || `${r.status}`, tone: 'danger' }); return; }
      await uiAlert({
        title: j.changed ? 'tier updated' : 'no change',
        body: `org is now on ${j.status?.currentTier ?? '—'}`,
        tone: j.changed ? 'success' : 'neutral',
      });
    } finally { setBusyId(''); reload(); }
  };

  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex items-center gap-3">
        <div class="text-[11px] text-zinc-500">${rows.length ? `${rows.length} recent grant(s)` : ''}</div>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && rows.length === 0 ? html`<${SkelTable} heads=${['org', 'from → to', 'rank', 'mode', 'signals', 'when', 'actions']} cols=${[{ w: 140 }, { w: 110 }, { w: 40, num: true }, { type: 'badge' }, { w: 160 }, { w: 60 }, { type: 'btns', n: 1, cls: 'text-right' }]} n=${8} />` :
        rows.length === 0 ? html`<div class="p-6 text-center text-zinc-500 text-xs">no automatic tier grants yet.</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>org</th><th>from → to</th><th class="text-right">rank</th><th>mode</th><th>signals</th><th>when</th><th class="text-right pr-3">actions</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${rows.map((g) => html`
            <tr key=${g.id ?? (g.org_id + String(g.created_at))}>
              <td class="text-zinc-200 truncate" style=${{ maxWidth: '160px' }} title=${g.org_id}>${g.org_name || g.org_id || '—'}</td>
              <td class="text-zinc-300 capitalize whitespace-nowrap">${g.from_tier || 'free'} → ${g.to_tier}</td>
              <td class="tabular-nums text-zinc-400 text-right">${numStr(g.rank)}</td>
              <td><${Badge} state=${g.mode === 'enforce' ? 'running' : 'archived'}>${g.mode || '—'}<//></td>
              <td class="text-zinc-500 whitespace-nowrap">${tierSnapshotSummary(g.snapshot)}</td>
              <td class="text-zinc-500 whitespace-nowrap">${ageStr(g.created_at)} ago</td>
              <td class="text-right pr-2">
                <${IconBtn} icon=${RefreshCw} label="reevaluate this org" onClick=${() => reevaluate(g.org_id)}
                  disabled=${!g.org_id || (busyId && busyId !== g.org_id)} loading=${busyId === g.org_id} />
              </td>
            </tr>`)}
          </tbody>
        </table></div>`}
    </div>`;
};

// ── SHELL with SIDEBAR ───────────────────────────────────────────────────
// Tiny incident signal in the sidebar: count of host-commands stuck >2m. Renders
// nothing when healthy, a red count when something's wedged (the old standalone
// 'stuck' tab is now this badge + a filter on Observability › Commands).
const StuckBadge = ({ token }) => {
  const { data } = useFetch('/internal/admin/stuck.json', token, 30000);
  const n = Array.isArray(data) ? data.length : 0;
  if (!n) return null;
  return html`<span class="ml-auto badge b-err" style=${{ padding: '0 4px', fontSize: '9px' }} title=${`${n} host-command(s) stuck >2m`}>${n}</span>`;
};

// Grouped, low-clutter nav: 6 sections (was 14 flat tabs). A section with `subs`
// reveals an inline sub-tab list when it's active; `bottom` pins it under a
// divider at the foot of the sidebar (Settings).
// ── FINANCE · pricing vs competitor + profitability ───────────────────────
// Read-only model: revenue (billing_events) vs infra cost (hosts burn), plus a
// "target" column modeling price at a fixed factor of the competitor reference.
// Prices, the reference and the factor are all set in code (config.ts BILLING_POLICY).
const ProfitabilityView = ({ token }) => {
  const ct = chartTheme(React.useContext(ChartThemeCtx));
  // The server reads the hourly usage rollup (adminRollups.ts) and serves up to
  // 30 days. Every label below uses the window it echoes (window_hours).
  const [hours, setHours] = useState(24);
  const { data, err, loading, reload } = useFetch('/internal/admin/profitability.json?hours=' + hours, token, 0);
  const [hostPrice, setHostPrice] = useState({});
  const [savingHost, setSavingHost] = useState(null);
  const usd = (n) => fmtUsd(n);
  const num = (n, d = 0) => (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: d });
  const mColor = (m) => (m >= 50 ? 'text-emerald-400' : m >= 0 ? 'text-amber-400' : 'text-red-400');
  if (loading && !data) return html`<div class="fade-in space-y-3">
    <${SkelChart} height=${240} />
    <${SkelStatRow} n=${4} cols=${4} />
    <${SkelTable} heads=${['host', 'sku', 'cpu', 'ram', '$/hr', 'margin']} cols=${[{ w: 160, cls: 'font-mono' }, { w: 120 }, { w: 50, num: true }, { w: 70, num: true }, { w: 70, num: true }, { w: 60, num: true }]} n=${4} />
  </div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data) return null;
  const p = data.pricing, cost = data.cost, pnl = data.pnl;
  const cur = pnl.current, tgt = pnl.target;
  const intl = data.internal || { spend_usd: 0, org_count: 0, orgs: [] };
  // margin is meaningless when there's ~no external revenue (near-zero denominator
  // blows the % up) — show a dash instead of a nonsense number like -322277%.
  const mpct = (d) => ((d && d.revenue_usd) || 0) < 1 ? '—' : num(d.margin_pct, 1) + '%';
  // Label the window the SERVER actually used (it echoes window_hours), never the
  // one we asked for. The two differ whenever the request is clamped, and every
  // figure on this page is denominated in the served window.
  const servedHours = data?.window_hours ?? hours;
  const winLabel = servedHours === 24 ? '24h' : servedHours % 24 === 0 ? `${servedHours / 24}d` : `${servedHours}h`;
  const saveHost = async (id) => {
    const v = parseFloat(hostPrice[id]);
    if (!(v >= 0)) return;
    setSavingHost(id);
    try { await apiFetch('/v1/admin/hosts/' + encodeURIComponent(id) + '/pricing', token, { method: 'PATCH', body: JSON.stringify({ pricePerHourCents: Math.round(v * 100) }) }); setHostPrice((s) => ({ ...s, [id]: '' })); reload(); }
    catch (e) { /* circuit breaker surfaces it */ } finally { setSavingHost(null); }
  };
  // segmented control — dashboard chrome (crisp white active segment).
  const seg = (opts, val, on) => html`
    <${Frame} className="inline-flex bg-black/40 overflow-hidden">
      ${opts.map(([k, l], i) => html`<button key=${k} onClick=${() => on(k)} class=${'px-3 py-1 text-[12px] leading-5 transition-colors ' + (i > 0 ? 'border-l border-zinc-800 ' : '') + (val === k ? 'bg-violet-600 text-white' : 'text-zinc-400 hover:text-zinc-100 hover:bg-black/[0.04]')}>${l}</button>`)}
    <//>`;
  const chart = (data.series && data.series.points || []).map((pt) => ({
    label: data.series.bucket === 'hour' ? new Date(pt.bucket).toISOString().slice(11, 16) + 'Z' : new Date(pt.bucket).toISOString().slice(5, 10),
    revenue: Number(pt.revenue_usd) || 0,
  }));
  const costLine = (data.series && data.series.infra_cost_per_bucket_usd) || 0;
  const bar = (label, value, pct, color) => html`
    <div class="flex items-center gap-3">
      <div class="w-16 shrink-0 text-[11px] text-zinc-500">${label}</div>
      <div class="flex-1 h-4 bg-zinc-900 overflow-hidden"><div class=${'h-full ' + color} style=${{ width: pct + '%' }}></div></div>
      <div class="w-20 shrink-0 text-right text-[12px] tabular-nums text-zinc-300">${value}</div>
    </div>`;
  const ladder = (resource, unit, compV, curV, tgtV, pct) => {
    const w = (v) => Math.max(1.5, (compV ? v / compV : 0) * 100);
    return html`
      <div class="py-3.5 border-t border-zinc-800/60 first:border-t-0 first:pt-0">
        <div class="flex items-baseline justify-between mb-2.5">
          <span class="text-[13px] text-zinc-200">${resource}<span class="text-zinc-600 text-[11px]"> /${unit}</span></span>
          <span class="text-[11px] text-zinc-500">platinum <span class="text-zinc-300">${num(pct)}%</span> of competitor</span>
        </div>
        <div class="space-y-2">
          ${bar('competitor', usd(compV), w(compV), 'bg-zinc-600')}
          ${bar('current', usd(curV), w(curV), 'bg-zinc-400')}
          ${bar('target', usd(tgtV), w(tgtV), 'bg-brand-500')}
        </div>
      </div>`;
  };
  const gridCards = [
    ['revenue · ' + winLabel, usd(cur.revenue_usd), 'external orgs · at current rates'],
    ['infra cost · ' + winLabel, usd(cur.infra_cost_usd), usd(cost.burn_usd_per_month) + '/mo burn'],
    ['competitor-equivalent', usd(pnl.competitor_equivalent_revenue_usd), 'same usage on a competitor'],
    ['cost / vCPU·hr', usd(cost.cost_per_vcpu_hour_usd), num(cost.capacity.vcpu) + ' vCPU capacity'],
  ];
  // One P&L table: today's prices next to the modeled target (factor × competitor).
  const pnlRow = (label, f, cls = 'text-zinc-400') => html`<tr class="border-b border-zinc-900">
    <td class="py-2 text-zinc-500">${label}</td>
    <td class=${'py-2 text-right tabular-nums ' + cls}>${f(cur)}</td>
    <td class=${'py-2 text-right tabular-nums ' + cls}>${f(tgt)}</td>
  </tr>`;
  return html`
    <div class="space-y-6">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        ${seg([[24, '24h'], [168, '7d'], [720, '30d']], hours, setHours)}
        ${data.usage_covered_from && new Date(data.usage_covered_from).getTime() > Date.now() - servedHours * 3600_000 + 3600_000
          ? html`<span class="sm:ml-auto text-[11px] text-amber-400/80 tabular-nums">usage history starts ${new Date(data.usage_covered_from).toISOString().slice(0, 10)}: this window sums fewer hours than its label</span>`
          : ''}
      </div>

      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5 flex flex-wrap items-baseline gap-4">
        <div>
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">profit · ${winLabel}</div>
          <div class=${'text-4xl tabular-nums ' + mColor(cur.margin_pct)}>${usd(cur.profit_usd)}</div>
        </div>
        <div class="ml-auto text-right">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">margin</div>
          <div class=${'text-2xl tabular-nums ' + mColor(cur.margin_pct)}>${mpct(cur)}</div>
        </div>
      <//>

      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-5">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">revenue history</div>
          <div class="text-[10px] text-zinc-600">bars = billed revenue / ${data.series && data.series.bucket || 'day'} · <span class="text-red-400/80">line = infra cost</span></div>
        </div>
        <div style=${{ width: '100%', height: 240 }}>
          ${chart.length ? html`<${RevenueChart} chart=${chart} ct=${ct} costLine=${costLine} />
          ` : html`<div class="h-full flex items-center justify-center text-zinc-600 text-[12px]">no billed usage in this window</div>`}
        </div>
      <//>

      <${Frame} className="grid grid-cols-2 md:grid-cols-4 gap-px bg-zinc-900">
        ${gridCards.map(([label, big, sub]) => html`
          <div key=${label} class="bg-black px-4 py-3.5">
            <div class="text-[11px] uppercase tracking-wider text-zinc-500">${label}</div>
            <div class="text-2xl text-zinc-100 mt-1 tabular-nums">${big}</div>
            <div class="text-[10px] text-zinc-600 mt-0.5">${sub}</div>
          </div>`)}
      <//>

      ${data.inference ? html`
      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5 flex flex-wrap items-baseline gap-x-8 gap-y-2">
        <div class="text-[11px] uppercase tracking-wider text-zinc-500 basis-full">inference · ${winLabel} · external orgs</div>
        <div><div class="text-[10px] text-zinc-600">revenue</div><div class="text-xl tabular-nums">${usd(data.inference.revenue_usd)}</div></div>
        <div><div class="text-[10px] text-zinc-600">upstream cost</div><div class="text-xl tabular-nums text-zinc-400">${usd(-data.inference.upstream_cost_usd)}</div></div>
        <div><div class="text-[10px] text-zinc-600">margin</div><div class=${'text-xl tabular-nums ' + mColor(data.inference.margin_pct)}>${usd(data.inference.margin_usd)} <span class="text-[13px]">${data.inference.revenue_usd > 0 ? num(data.inference.margin_pct, 1) + '%' : '—'}</span></div></div>
      <//>` : ''}

      ${intl.orgs && intl.orgs.length ? html`
      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5">
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-3">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">internal spend · ${winLabel}</div>
          <div class="text-[10px] text-zinc-600">excluded from revenue · valued at current rates</div>
        </div>
        <div class="flex items-baseline gap-3 mb-4">
          <div class="text-3xl tabular-nums text-zinc-100">${usd(intl.spend_usd)}</div>
          <div class="text-[11px] text-zinc-500">across ${intl.orgs.length} internal org${intl.orgs.length === 1 ? '' : 's'}</div>
        </div>
        <div class="space-y-1.5">
          ${intl.orgs.slice(0, 8).map(o => html`
            <div key=${o.org_id} class="flex items-baseline justify-between text-[12px] gap-3">
              <span class="text-zinc-400 truncate">${o.name || o.org_id}</span>
              <span class="tabular-nums text-zinc-300 shrink-0">${usd(o.spend_usd)}</span>
            </div>`)}
        </div>
      <//>` : ''}

      <${Frame} className="p-4 sm:p-5">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-4">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">pricing · competitor vs platinum <span class="text-zinc-600">($/hr)</span></div>
          <div class="text-[12px] text-zinc-600 tabular-nums">target = ${p.factor.toFixed(2)} × competitor</div>
        </div>
        ${ladder('vCPU', 'hr', p.usd_per_hour.competitor.cpu, p.usd_per_hour.current.cpu, p.usd_per_hour.target.cpu, p.pct_of_competitor.cpu)}
        ${ladder('RAM', 'GiB·hr', p.usd_per_hour.competitor.ram, p.usd_per_hour.current.ram, p.usd_per_hour.target.ram, p.pct_of_competitor.ram)}
        ${ladder('storage', 'GB·hr', p.usd_per_hour.competitor.storage, p.usd_per_hour.current.storage, p.usd_per_hour.target.storage, p.pct_of_competitor.storage)}
      <//>

      <${Frame} className="p-4 sm:p-5">
        <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-3">P&L · ${winLabel}</div>
        <table class="w-full text-[13px]">
          <thead><tr class="border-b border-zinc-800 text-[10px] uppercase tracking-wider text-zinc-500">
            <th class="py-2 text-left font-normal"></th>
            <th class="py-2 text-right font-normal">at current prices</th>
            <th class="py-2 text-right font-normal">at target prices · modeled</th>
          </tr></thead>
          <tbody>
            ${pnlRow('revenue', (d) => usd(d.revenue_usd), 'text-zinc-200')}
            ${pnlRow('infra cost', (d) => usd(-d.infra_cost_usd))}
            ${cur.inference_upstream_cost_usd ? pnlRow('inference upstream cost', (d) => usd(-d.inference_upstream_cost_usd)) : ''}
            ${pnlRow('profit', (d) => html`<span class=${'font-semibold ' + mColor(d.margin_pct)}>${usd(d.profit_usd)}</span>`, 'text-zinc-200')}
            ${pnlRow('margin', (d) => html`<span class=${mColor(d.margin_pct)}>${mpct(d)}</span>`)}
          </tbody>
        </table>
      <//>

      <${Frame} className="p-4 sm:p-5">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-1">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">infra cost · per host</div>
          <div class="text-[10px] text-zinc-600">set real $/hr — feeds the P&L above</div>
        </div>
        <div class="text-[11px] text-zinc-600 mb-4">unpriced hosts use the <span class="text-zinc-400">$${num(cost.fallback_host_usd_per_hour, 2)}/hr</span> fallback (set in code)</div>
        <div class="divide-y divide-zinc-900">
          ${(data.hosts || []).map((h) => html`
            <div key=${h.id} class="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
              <div class="min-w-0 flex-1 basis-full sm:basis-0">
                <div class="text-[13px] text-zinc-200 truncate">${h.sku || h.id}${h.region ? html` <span class="text-zinc-600 text-[11px]">${h.region}</span>` : ''}</div>
                <div class="text-[11px] text-zinc-500">${num(h.vcpu)} vCPU · ${num(h.ram_gib)} GiB · ${num(h.disk_gb)} GB${h.state !== 'ready' ? html` · <span class="text-amber-400">${h.state}</span>` : ''}</div>
              </div>
              <div class="text-right shrink-0 w-24">
                <div class="text-[10px] uppercase tracking-wider text-zinc-600">current</div>
                <div class=${'text-[13px] tabular-nums ' + (h.price_per_hour_usd > 0 ? 'text-zinc-200' : 'text-amber-400')}>${h.price_per_hour_usd > 0 ? usd(h.price_per_hour_usd) + '/hr' : 'unpriced'}</div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span class="text-zinc-600 text-[12px]">$</span>
                <input class="w-20 bg-zinc-950 border border-zinc-700 px-2 py-1 text-[12px] tabular-nums text-right" placeholder=${h.price_per_hour_usd > 0 ? h.price_per_hour_usd.toFixed(2) : '0.00'} value=${hostPrice[h.id] ?? ''} onInput=${(e) => setHostPrice((s) => ({ ...s, [h.id]: e.target.value }))} />
                <span class="text-zinc-600 text-[11px]">/hr</span>
                <button class="px-2.5 py-1 bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-40" disabled=${savingHost === h.id || (hostPrice[h.id] ?? '') === ''} onClick=${() => saveHost(h.id)}>${savingHost === h.id ? '…' : 'set'}</button>
              </div>
            </div>`)}
          ${(data.hosts || []).length === 0 ? html`<div class="py-3 text-zinc-600 text-[12px]">no live hosts</div>` : ''}
        </div>
      <//>
    </div>`;
};

// ── INVITES ────────────────────────────────────────────────────────────────
// Beta admission panel. Admin picks an existing org (or types a new one) and
// an email; backend creates the bauth_invitation row and Mailtraps the invite.
// Expected pending count is small (dozens, not thousands) so no aggressive
// polling — 15s refresh keeps the tab live without burning quota.

// Client-side "expired" derivation — the API keeps expired invites in
// status='pending' until an admin acts, so the badge is computed on the fly.
const inviteEffectiveStatus = (inv) => {
  if (inv.status === 'pending' && inv.expiresAt && new Date(inv.expiresAt).getTime() < Date.now()) return 'expired';
  return inv.status;
};
// Map invite states onto the existing stateColour() palette so badges match
// the rest of the panel: pending=amber, accepted=green, expired=red, revoked=mut.
const INVITE_BADGE_ALIAS = {
  pending:  'pending',      // b-stop (amber)
  accepted: 'done',         // b-run  (green)
  expired:  'failed',       // b-err  (red)
  cancelled:'stopped',      // b-mut  (grey)
  rejected: 'stopped',      // b-mut  (grey)
};

const InviteRoleSelect = ({ value, onChange }) => html`
  <${Select} value=${value} onChange=${(e) => onChange(e.target.value)} style=${{ width: 'auto' }}>
    <option value="member">member</option>
    <option value="admin">admin</option>
  <//>`;

// Combobox: search existing orgs OR type a new org name to create on submit.
// Uses /internal/admin/orgs/search?q= (added alongside the invite endpoints).
const OrgPicker = ({ token, mode, setMode, orgId, setOrgId, orgName, setOrgName }) => {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 200);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (mode !== 'existing') return;
    setLoading(true);
    apiJSON(`/internal/admin/orgs/search?q=${encodeURIComponent(dq)}&limit=20`, token)
      .then((r) => setRows(Array.isArray(r) ? r : []))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, [dq, mode, token]);
  const selected = rows.find((r) => r.id === orgId);
  return html`
    <div class="space-y-2">
      <div class="flex gap-1 text-[11px]">
        <button onClick=${() => setMode('existing')}
          class=${`px-2 py-1 border ${mode === 'existing' ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}>existing org</button>
        <button onClick=${() => setMode('new')}
          class=${`px-2 py-1 border ${mode === 'new' ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}>+ new org</button>
      </div>
      ${mode === 'existing' ? html`
        <div class="search-wrap">
          <${Search} />
          <${UiInput} value=${q} onChange=${(e) => setQ(e.target.value)} placeholder="search orgs by name or slug…" />
        </div>
        <div class="border border-zinc-800 max-h-56 overflow-y-auto divide-y divide-zinc-900">
          ${loading ? html`<div class="p-3 text-center"><${Spinner} /></div>` :
            rows.length === 0 ? html`<div class="p-3 text-[11px] text-zinc-500 text-center">no orgs match</div>` :
            rows.map((r) => html`
              <button key=${r.id} onClick=${() => setOrgId(r.id)}
                class=${`w-full text-left px-3 py-2 flex items-center justify-between text-[11px] transition ${orgId === r.id ? 'bg-brand-500/10 text-brand-400' : 'text-zinc-300 hover:bg-zinc-900'}`}>
                <span class="truncate">${r.name} <span class="text-zinc-600">· ${r.slug}</span></span>
                ${orgId === r.id ? html`<${CheckCircle2} className="w-3 h-3" strokeWidth=${1.5} />` : null}
              </button>`)}
        </div>
        ${selected ? html`<div class="text-[10px] text-zinc-500 tracking-wider uppercase">selected: <span class="text-zinc-300">${selected.name}</span> <span class="font-mono">${selected.id}</span></div>` : null}
      ` : html`
        <${Input} value=${orgName} onChange=${(e) => setOrgName(e.target.value)}
          placeholder="new org name (e.g. Acme Inc)" autoFocus />
        <div class="text-[10px] text-zinc-500">a fresh org is created with you as its owner; the invitee joins with the role above on accept.</div>
      `}
    </div>`;
};

const InviteCreateModal = ({ token, onClose, onCreated }) => {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [mode, setMode] = useState('existing');
  const [orgId, setOrgId] = useState('');
  const [orgName, setOrgName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [ok, setOk]   = useState(null);
  const submit = async () => {
    setErr('');
    const e = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return setErr('invalid email');
    if (mode === 'existing' && !orgId) return setErr('pick an org (or switch to "+ new org")');
    if (mode === 'new' && !orgName.trim()) return setErr('name the new org');
    const body = { email: e, role, ...(mode === 'existing' ? { orgId } : { orgName: orgName.trim() }) };
    setBusy(true);
    try {
      const r = await apiFetch('/internal/admin/invites', token, { method: 'POST', body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      setOk(j);
      onCreated?.();
    } catch (e) { setErr(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };
  if (ok) return html`
    <${Modal} title="invite created" onClose=${onClose}>
      <div class="p-5 space-y-3 text-xs">
        <div class="flex items-start gap-2 text-emerald-400">
          <${CheckCircle2} className="w-4 h-4 mt-[1px]" strokeWidth=${1.5} />
          <div>
            ${ok.emailed
              ? html`<div>emailed to <span class="text-zinc-200">${ok.email}</span>.</div>`
              : ok.emailSkipped
                ? html`<div>invite saved (mail provider not configured — share the link).</div>`
                : html`<div>invite saved (email send failed — share the link).</div>`}
            ${ok.orgCreated ? html`<div class="text-zinc-500 mt-1">new org created · <span class="font-mono">${ok.orgId}</span></div>` : null}
            ${ok.deduped ? html`<div class="text-amber-400 mt-1">already-pending invite reused (dedup).</div>` : null}
          </div>
        </div>
        <div class="border border-zinc-800 p-3 space-y-1.5">
          <div class="text-[10px] text-zinc-500 uppercase tracking-wider">accept link</div>
          <div class="font-mono text-[11px] text-zinc-300 break-all">${ok.acceptUrl}</div>
          <button onClick=${() => { navigator.clipboard?.writeText(ok.acceptUrl); }}
            class="text-[11px] text-brand-400 hover:text-brand-300 inline-flex items-center gap-1">
            <${Copy} className="w-3 h-3" strokeWidth=${1.5} /> copy
          </button>
        </div>
        <div class="flex justify-end gap-2 pt-1">
          <${Btn} variant="subtle" onClick=${onClose}>close<//>
        </div>
      </div>
    <//>`;
  return html`
    <${Modal} title="new invite" onClose=${onClose}>
      <div class="p-5 space-y-4 text-xs">
        <${Field} label="email">
          <${Input} type="email" value=${email} onChange=${(e) => setEmail(e.target.value)}
            placeholder="person@example.com" autoFocus />
        <//>
        <${Field} label="role in org">
          <${InviteRoleSelect} value=${role} onChange=${setRole} />
        <//>
        <${Field} label="destination org">
          <${OrgPicker} token=${token} mode=${mode} setMode=${setMode}
            orgId=${orgId} setOrgId=${setOrgId} orgName=${orgName} setOrgName=${setOrgName} />
        <//>
        <${InlineError} msg=${err} busy=${busy} className="text-red-400 text-[11px]" />
        <div class="flex justify-end gap-2 pt-1">
          <${Btn} variant="subtle" onClick=${onClose} disabled=${busy}>cancel<//>
          <${Btn} variant="primary" onClick=${submit} disabled=${busy}>
            ${busy ? html`<${Spinner} />` : html`<${Send} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} />`}
            send invite
          <//>
        </div>
      </div>
    <//>`;
};

const InvitesTab = ({ token }) => {
  const [statusFilter, setStatusFilter] = useState('pending');
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const [busyRow, setBusyRow] = useState('');
  useEffect(() => { setOffset(0); }, [dq, statusFilter, limit]);
  const { data, err, loading, reload } = usePaginated('/internal/admin/invites', token,
    { limit, offset, q: dq, extra: { status: statusFilter === 'all' || statusFilter === 'expired' ? '' : statusFilter } }, 15000);
  // "expired" is a client-side derived view — the API stores expired invites as
  // status='pending' with expires_at in the past.
  const filteredRows = statusFilter === 'expired'
    ? (data.rows || []).filter((r) => inviteEffectiveStatus(r) === 'expired')
    : (data.rows || []);
  const totalForPager = statusFilter === 'expired' ? filteredRows.length : data.total;

  const resend = async (inv) => {
    setBusyRow(inv.id);
    try {
      const r = await apiFetch(`/internal/admin/invites/${encodeURIComponent(inv.id)}/resend`, token, { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) await uiAlert({ title: 'resend failed', body: j?.error || `${r.status}`, tone: 'danger' });
      else await uiAlert({ title: 'resent', body: j.emailed ? `emailed to ${inv.email}` : 'email skipped (provider not configured — share the link)', tone: 'success' });
    } finally { setBusyRow(''); reload(); }
  };
  const revoke = async (inv) => {
    if (!(await uiConfirm({
      title: 'revoke invite?', subtitle: inv.email,
      body: `${inv.email} will no longer be able to accept this invite. This does NOT remove them if they've already accepted.`,
      confirmLabel: 'revoke', tone: 'danger',
    }))) return;
    setBusyRow(inv.id);
    try {
      const r = await apiFetch(`/internal/admin/invites/${encodeURIComponent(inv.id)}`, token, { method: 'DELETE' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); await uiAlert({ title: 'revoke failed', body: j?.error || `${r.status}`, tone: 'danger' }); }
    } finally { setBusyRow(''); reload(); }
  };
  const copyLink = (inv) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = `${origin}/dashboard?invite=${inv.id}`;
    navigator.clipboard?.writeText(url);
  };

  const STATES = ['all', 'pending', 'accepted', 'expired', 'cancelled'];
  return html`
    <div>
      <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
        <div class="search-wrap flex-1 max-w-md min-w-[240px]">
          <${Search} />
          <${UiInput} value=${q} onChange=${(e) => setQ(e.target.value)}
                 placeholder="search email…" />
        </div>
        <div class="flex gap-1">
          ${STATES.map((s) => html`
            <button key=${s} onClick=${() => setStatusFilter(s)}
              class=${`px-2 py-1 text-[11px] border ${statusFilter === s ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}>
              ${s}
            </button>`)}
        </div>
        <div class="ml-auto">
          <${Btn} variant="primary" onClick=${() => setCreating(true)}>
            <${Plus} className="w-3 h-3 inline-block mr-1" strokeWidth=${1.5} /> new invite
          <//>
        </div>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && (data.rows || []).length === 0 ? html`<${SkelTable} heads=${['email', 'org', 'role', 'status', 'expires', 'invited by', 'actions']} cols=${[{ w: 180 }, { w: 120, cls: 'font-mono' }, { w: 60 }, { type: 'badge' }, { w: 90 }, { w: 140 }, { type: 'btns', n: 2, cls: 'text-right' }]} n=${12} />` :
        filteredRows.length === 0 ? html`<div class="p-6 text-center text-zinc-500 text-xs">no invites match.</div>` : html`
        <div class="table-scroll">
        <table class="w-full text-xs data-table">
          <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
            <th>email</th><th>org</th><th>role</th><th>status</th><th>expires</th><th>invited by</th><th class="text-right pr-3">actions</th>
          </tr></thead>
          <tbody class="divide-y divide-zinc-900">${filteredRows.map((inv) => {
            const eff = inviteEffectiveStatus(inv);
            const pending = eff === 'pending';
            return html`
            <tr key=${inv.id}>
              <td class="text-zinc-200">${inv.email}</td>
              <td class="text-zinc-400">
                <div class="truncate">${inv.orgName || inv.organizationId}</div>
                ${inv.orgSlug ? html`<div class="text-[10px] text-zinc-600 font-mono">${inv.orgSlug}</div>` : null}
              </td>
              <td class="text-zinc-400">${inv.role ?? 'member'}</td>
              <td><${Badge} state=${INVITE_BADGE_ALIAS[eff] || 'stopped'}>${eff}<//></td>
              <td class="text-zinc-500 tabular-nums">${pending ? ageStr(inv.expiresAt) : (eff === 'expired' ? 'expired' : '—')}</td>
              <td class="text-zinc-500 truncate max-w-[180px]" title=${inv.inviterEmail}>${inv.inviterName || inv.inviterEmail || '—'}</td>
              <td class="text-right pr-2 whitespace-nowrap">
                <${IconBtn} icon=${Copy}    label="copy accept link" onClick=${() => copyLink(inv)} disabled=${busyRow === inv.id} />
                <${IconBtn} icon=${RefreshCw} label="resend email"    onClick=${() => resend(inv)}   disabled=${!pending || busyRow === inv.id} loading=${busyRow === inv.id} />
                <${IconBtn} icon=${Trash2}  label="revoke"            tone="danger" onClick=${() => revoke(inv)} disabled=${!pending || busyRow === inv.id} />
              </td>
            </tr>`;
          })}</tbody>
        </table></div>`}
      ${statusFilter !== 'expired' && html`<${Pager} total=${totalForPager} offset=${offset} limit=${limit}
        rows=${data.rows?.length}
        has_more=${data.has_more} onOffset=${setOffset} onLimit=${setLimit} />`}
      ${creating ? html`<${InviteCreateModal} token=${token} onClose=${() => setCreating(false)}
        onCreated=${() => { setCreating(false); reload(); }} />` : null}
    </div>`;
};

// ── metrics ──────────────────────────────────────────────────────────────
// Daily avg + p99 per host-command op (GET /internal/admin/metrics.json). Each
// op row expands into its two halves: queue wait (created → picked) and time
// on the host (picked → finished), so a slow day says WHERE it was slow.
const METRIC_OPS = [
  ['sandbox.create',              'Create'],
  ['sandbox.start',               'Start / resume'],
  ['sandbox.stop',                'Stop'],
  ['sandbox.archive',             'Archive'],
  ['sandbox.unarchive',           'Unarchive'],
  ['sandbox.snapshot',            'Snapshot'],
  ['sandbox.clone',               'Clone'],
  ['sandbox.backup',              'Backup'],
  ['sandbox.restore_from_backup', 'Restore from backup'],
  ['sandbox.delete',              'Delete'],
  ['template.build_from_image',   'Template build · image'],
  ['template.build_from_spec',    'Template build · spec'],
  ['template.build_from_context', 'Template build · context'],
  ['template.build_from_git',     'Template build · git'],
  ['volume.create',               'Volume create'],
  ['volume.attach',               'Volume attach'],
  ['volume.detach',               'Volume detach'],
];
const METRIC_LABEL = Object.fromEntries(METRIC_OPS);
const METRIC_RANK = Object.fromEntries(METRIC_OPS.map(([op], i) => [op, i]));

const fmtLatency = (ms) => {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
};
const fmtMetricDay = (d) => new Date(d + 'T00:00:00Z')
  .toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

// Every UTC day in the window, oldest first, so a quiet day is a gap the line
// bridges rather than a day that silently vanishes from the x-axis.
const metricDays = (days) => {
  const today = new Date();
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    out.push(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10));
  }
  return out;
};

const MetricChart = ({ data, avgKey, p99Key }) => {
  const theme = React.useContext(ChartThemeCtx);
  return html`<div style=${{ width: '100%', height: 110 }}>
    <${LatencyChart} data=${data} avgKey=${avgKey} p99Key=${p99Key}
      theme=${theme} ct=${chartTheme(theme)} fmtMetricDay=${fmtMetricDay} fmtLatency=${fmtLatency} />
  </div>`;
};

const MetricRow = ({ title, sub, data, avgKey, p99Key, onClick, open }) => {
  const latest = [...data].reverse().find((p) => p.n > 0);
  const failed = latest?.failed || 0;
  return html`
    <div class=${'grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,5fr)] gap-x-6 gap-y-2 px-4 py-4 border-b border-zinc-800 '
      + (onClick ? 'cursor-pointer hover:bg-zinc-900/40' : '')} onClick=${onClick}>
      <div class="min-w-0 self-center">
        <div class=${'text-[14px] text-zinc-100 flex items-center gap-1.5 ' + (sub ? 'pl-4' : '')}>
          ${onClick ? html`<${ChevronRight} size=${13} className=${'text-zinc-500 transition-transform ' + (open ? 'rotate-90' : '')} />` : html`<span class="text-zinc-500">↳</span>`}
          <span class="truncate">${title}</span>
        </div>
        <div class=${'text-[12px] text-zinc-500 mt-1 tabular-nums ' + (sub ? 'pl-9' : 'pl-5')}>
          ${latest
            ? html`<span>${fmtMetricDay(latest.day)} · avg ${fmtLatency(latest[avgKey])} · p99 ${fmtLatency(latest[p99Key])} · ${latest.n} sample${latest.n === 1 ? '' : 's'}${!sub && failed ? html`<span> · <span class="text-red-400">${failed} failed</span></span>` : null}</span>`
            : 'no samples in window'}
        </div>
      </div>
      <${MetricChart} data=${data} avgKey=${avgKey} p99Key=${p99Key} />
    </div>`;
};

const MetricsView = ({ token }) => {
  // 7 days by default: host_commands keeps about a week, and the stored daily
  // rows (adminRollups.ts) grow the longer windows from the first deploy on.
  const [days, setDays] = useState(7);
  const [open, setOpen] = useState({});
  const { data, err, loading } = useFetch(`/internal/admin/metrics.json?days=${days}`, token, 60_000);
  const series = useMemo(() => {
    const win = metricDays(days);
    return (data?.ops || [])
      .map((o) => {
        const byDay = Object.fromEntries(o.points.map((p) => [p.day, p]));
        return { op: o.op, data: win.map((day) => byDay[day] || { day, n: 0, failed: 0 }) };
      })
      .sort((a, b) => (METRIC_RANK[a.op] ?? 999) - (METRIC_RANK[b.op] ?? 999) || a.op.localeCompare(b.op));
  }, [data, days]);
  return html`
    <div>
      <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-zinc-800 text-[12px]">
        <div class="flex items-center gap-4 text-zinc-400">
          <span class="flex items-center gap-1.5"><span class="inline-block w-2.5 h-2.5 bg-zinc-100"></span>avg</span>
          <span class="flex items-center gap-1.5"><span class="inline-block w-2.5 h-2.5" style=${{ background: '#a8902f' }}></span>p99</span>
          <span class="text-zinc-600">host command created → finished · daily, UTC · dedicated-pool traffic excluded</span>
        </div>
        <${PlatinumSelect} value=${days} onChange=${(e) => setDays(parseInt(e.target.value))} className="input" style=${{ width: 'auto' }}>
          <option value=${7}>last 7d</option>
          <option value=${30}>last 30d</option>
          <option value=${90}>last 90d</option>
        <//>
      </div>
      ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>` :
        loading && !data ? html`<div class="p-4 space-y-3">${[0, 1, 2, 3].map((i) => html`<${SkelChart} key=${i} height=${110} />`)}</div>` :
        series.length === 0 ? html`<div class="p-6 text-center text-xs text-zinc-500">no finished commands in this window.</div>` :
        series.map((s) => html`
          <div key=${s.op}>
            <${MetricRow} title=${METRIC_LABEL[s.op] || s.op} data=${s.data} avgKey="avgMs" p99Key="p99Ms"
              open=${!!open[s.op]} onClick=${() => setOpen((o) => ({ ...o, [s.op]: !o[s.op] }))} />
            ${open[s.op] ? html`
              <${MetricRow} sub title="queue (created → picked)" data=${s.data} avgKey="queueAvgMs" p99Key="queueP99Ms" />
              <${MetricRow} sub title="host (picked → done)" data=${s.data} avgKey="runAvgMs" p99Key="runP99Ms" />` : null}
          </div>`)}
    </div>`;
};

// ── INFERENCE · every named-model request, by upstream ─────────────────────
// Reads /internal/admin/inference.json (api/adminInference.ts): one row per
// request in inference_requests. Upstream identity is internal — it is shown
// here and nowhere a customer can see. The capacity panel is THIS node's
// live in-flight count; utilization is busy time / window, all nodes.
// Workers: every Worker with a cell, worst first, as celld itself reports each
// cell (host-agent cellstate.go → /internal/admin/workers.json). The sandboxes
// page for Workers: search, flag filter, paging, and a row opens the Worker —
// its cells with their actions and logs, its versions, its cells' host events.
const WORKER_FLAGS = ['flagged', 'split across hosts', 'stale report', 'celld unreachable', 'version skew', 'unbalanced',
  'memory pressure', 'failed handoffs', 'objects waiting', 'cells failed to start'];
const wTh = 'px-3 py-2 text-left text-[10px] uppercase tracking-wider text-zinc-500 font-normal';
const wTd = 'px-3 py-2 text-[12px] text-zinc-300 tabular-nums align-top whitespace-nowrap';
const wAge = (s) => (s == null ? 'never' : s < 120 ? s + 's' : s < 7200 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h');
const wFlag = (f) => html`<span key=${f} class=${'badge mr-1 ' + (/unreachable|split|failed/.test(f) ? 'b-err' : 'b-stop')}>${f}</span>`;
const wTable = (heads, rows, empty) => html`
  <div class="overflow-x-auto"><table class="w-full">
    <thead><tr class="border-b border-zinc-800">${heads.map((h) => html`<th key=${h} class=${wTh}>${h}</th>`)}</tr></thead>
    <tbody>${rows.length ? rows : html`<tr><td colSpan=${heads.length} class="px-3 py-6 text-center text-[12px] text-zinc-600">${empty}</td></tr>`}</tbody>
  </table></div>`;

const WorkerCellRow = ({ c, token, onAction, onLogs }) => {
  const [busy, setBusy] = useState(null);
  const s = c.celld || {};
  const act = async (op) => {
    if (op === 'delete' && !(await uiConfirm({ title: 'Delete this cell?', subtitle: c.id, confirmLabel: 'Delete', tone: 'danger' }))) return;
    setBusy(op);
    try {
      const r = await apiFetch(`/v1/sandboxes/${c.id}${op === 'delete' ? '' : '/' + op}`, token, { method: op === 'delete' ? 'DELETE' : 'POST' });
      if (!r.ok) await uiAlert({ title: `${op} failed`, subtitle: c.id, body: `${r.status} ${await r.text()}`, tone: 'danger' });
    } finally { setBusy(null); onAction?.(); }
  };
  return html`<tr class="border-b border-zinc-900">
    <td class=${wTd + ' font-mono'}>${c.id}</td>
    <td class=${wTd}><${Badge} state=${c.state} />${c.errorMessage ? html`<div class="text-[11px] text-red-400 max-w-[220px] truncate" title=${c.errorMessage}>${c.errorMessage}</div>` : ''}</td>
    <td class=${wTd + ' font-mono'} title=${c.hostId ?? ''}>${c.hostId ? c.hostId.slice(0, 13) + '…' : '—'}<div class="text-[11px] text-zinc-600">${c.internalIp ?? ''} · ${c.cpu}c·${(c.ramMb / 1024).toFixed(1)}g</div></td>
    <td class=${wTd + ' font-mono'}>${s.version ?? '—'}${s.draining ? html`<span class="text-amber-400"> +${s.draining} draining</span>` : ''}</td>
    <td class=${wTd}>${s.owned ?? '—'} <span class="text-zinc-600">· ${s.residents ?? '—'} in memory</span></td>
    <td class=${wTd}>${s.rssBytes == null ? '—' : fmtBytes(s.rssBytes)}${s.pressured ? html`<span class="text-red-400"> pressured</span>` : ''}<div class="text-[11px] text-zinc-600">${s.cpuPct == null ? '' : s.cpuPct + '% cpu'}</div></td>
    <td class=${wTd}>${s.handedOff ?? '—'} · ${s.rebalanced ?? '—'} · ${s.shed ?? '—'}${(s.handoffFailed || 0) + (s.rebalanceFailed || 0) ? html`<span class="text-red-400"> ${s.handoffFailed + s.rebalanceFailed} failed</span>` : ''}</td>
    <td class=${wTd}>${s.websockets ?? '—'}</td>
    <td class=${wTd}>${c.ok === false ? html`<span class="text-red-400">${c.error}</span>` : wAge(c.ageS)}</td>
    <td class=${wTd + ' text-right whitespace-nowrap'}>
      <${IconBtn} icon=${ScrollText} label="celld logs" onClick=${() => onLogs(c.id)} />
      ${c.state === 'running' ? html`<${IconBtn} icon=${Square} label="stop" loading=${busy === 'stop'} onClick=${() => act('stop')} />`
        : html`<${IconBtn} icon=${Play} label="start" tone="success" loading=${busy === 'start'} onClick=${() => act('start')} />`}
      <${IconBtn} icon=${Trash2} label="delete" tone="danger" loading=${busy === 'delete'} onClick=${() => act('delete')} />
    </td>
  </tr>`;
};

const WorkerLogs = ({ id, token }) => {
  const [source, setSource] = useState('celld');
  const { data, err } = useFetch(`/v1/sandboxes/${id}/logs?source=${source}&tail=300`, token, 10000);
  return html`<${Frame} className="bg-black/40 p-3">
    <div class="flex items-center gap-3 mb-2 text-[11px] text-zinc-500">
      <span class="font-mono">${id}</span>
      ${['celld', 'boot'].map((s) => html`<button key=${s} onClick=${() => setSource(s)} class=${source === s ? 'text-violet-300' : 'hover:text-zinc-200'}>${s}</button>`)}
      ${data?.truncated ? html`<span>last 300 lines</span>` : ''}
    </div>
    <pre class="text-[11px] leading-4 text-zinc-300 max-h-80 overflow-auto whitespace-pre-wrap">${err ? err : (data?.lines || []).join('\n') || '(no lines)'}</pre>
  <//>`;
};

const WorkerDetail = ({ w, token }) => {
  const [logs, setLogs] = useState(null);
  const { data, err, reload } = useFetch(`/internal/admin/workers.json?org=${encodeURIComponent(w.orgId)}&worker=${encodeURIComponent(w.worker ?? '')}`, token, 10000);
  if (err) return html`<div class="p-4 text-red-400 text-xs">${err}</div>`;
  if (!data) return html`<div class="p-4 text-zinc-500 text-xs">loading…</div>`;
  const vs = data.versions;
  // width 0 + min-width 100%: fill the row without widening the Workers table;
  // the tables inside scroll on their own.
  return html`<div class="p-4 space-y-5 bg-white/[0.02]" style=${{ width: 0, minWidth: '100%' }}>
    ${wTable(['cell', 'state', 'host · ip · shape', 'version', 'objects owned', 'RSS', 'out · rebal · shed', 'ws', 'report', ''],
      data.cells.map((c) => html`<${WorkerCellRow} key=${c.id} c=${c} token=${token} onAction=${reload} onLogs=${(id) => setLogs(logs === id ? null : id)} />`), 'no cells')}
    ${logs && html`<${WorkerLogs} id=${logs} token=${token} />`}
    <div class="grid lg:grid-cols-2 gap-5">
      <div>
        <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">versions${vs?.active ? html`<span> · live <span class="font-mono normal-case">${vs.active}</span></span>` : ''}</div>
        ${vs == null ? html`<div class="text-[12px] text-zinc-600">the org root has no versions</div>` : vs.error ? html`<div class="text-[12px] text-red-400">${vs.error}</div>`
          : wTable(['version', 'script', 'uploaded', 'bytes'], vs.versions.slice(0, 20).map((v) => html`<tr key=${v.version} class="border-b border-zinc-900">
              <td class=${wTd + ' font-mono'}>${v.version}${v.active ? html`<span class="badge b-run ml-1">live</span>` : ''}</td>
              <td class=${wTd + ' font-mono'}>${v.script_name ?? '—'}</td>
              <td class=${wTd}>${ageStr(v.uploaded_at)}</td>
              <td class=${wTd}>${v.bytes == null ? '—' : fmtBytes(v.bytes)}</td></tr>`), 'nothing deployed')}
      </div>
      <div>
        <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">host events · its cells</div>
        ${wTable(['when', 'sev', 'kind', 'cell', 'message'], (data.events || []).map((e, i) => html`<tr key=${i} class="border-b border-zinc-900">
          <td class=${wTd}>${ageStr(e.ts)}</td><td class=${wTd}><${Badge} state=${e.severity === 'error' ? 'error' : e.severity === 'warn' ? 'pending' : 'stopped'}>${e.severity}<//></td>
          <td class=${wTd}>${e.kind}</td><td class=${wTd + ' font-mono text-[11px]'}>${e.sandboxId}</td>
          <td class=${wTd + ' max-w-[360px] truncate'} title=${e.message}>${e.message}</td></tr>`), 'no host events')}
      </div>
    </div>
  </div>`;
};

const WorkersView = ({ token }) => {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const [flag, setFlag] = useState('all');
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState(null);
  useEffect(() => { setOffset(0); }, [dq, flag, limit]);
  const { data, err, loading } = usePaginated('/internal/admin/workers.json', token, { limit, offset, q: dq, extra: { flag } }, 15000);
  const t = data.totals;
  const key = (w) => w.orgId + '/' + (w.worker ?? '');
  return html`<div>
    ${t && html`<div class="p-3 grid grid-cols-2 md:grid-cols-5 gap-3 border-b border-zinc-800">
      <${Stat} label="workers" value=${t.workers} sub=${`${t.flagged} flagged`} />
      <${Stat} label="cells running" value=${t.cells.running ?? 0} sub=${Object.entries(t.cells).filter(([s]) => s !== 'running').map(([s, n]) => `${n} ${s}`).join(' · ') || 'none other'} />
      <${Stat} label="objects owned" value=${t.owned.toLocaleString()} sub="Durable Objects, KV, D1, queues" />
      <${Stat} label="in memory" value=${t.residents.toLocaleString()} sub="resident right now" />
      <${Stat} label="websockets" value=${t.websockets.toLocaleString()} sub="held by cells" />
    </div>`}
    <div class="p-3 border-b border-zinc-800 flex flex-wrap items-center gap-3">
      <div class="search-wrap flex-1 max-w-md min-w-[240px]">
        <${Search} />
        <${UiInput} value=${q} onChange=${(e) => setQ(e.target.value)} placeholder="search worker · org…" />
      </div>
      <${PlatinumSelect} value=${flag} onChange=${(e) => setFlag(e.target.value)} className="input" style=${{ width: 'auto' }}>
        ${['all', ...WORKER_FLAGS].map((f) => html`<option key=${f} value=${f}>${f}</option>`)}
      <//>
    </div>
    ${err ? html`<div class="p-6 text-red-400 text-xs">${err}</div>` : loading && !data.rows.length
      ? html`<${SkelTable} heads=${['worker', 'cells', 'objects', 'flags']} cols=${[{ w: 220 }, { w: 80 }, { w: 120 }, { w: 240 }]} n=${6} />`
      : html`<div class="overflow-x-auto"><table class="w-full">
          <thead><tr class="border-b border-zinc-800">${['', 'worker', 'cells', 'objects owned · min–max', 'in memory', 'websockets', 'peak RSS', 'version', 'oldest report', 'flags'].map((h) => html`<th key=${h} class=${wTh}>${h}</th>`)}</tr></thead>
          <tbody>${data.rows.length ? data.rows.map((w) => html`<${React.Fragment} key=${key(w)}>
            <tr onClick=${() => setOpen(open === key(w) ? null : key(w))} class="border-b border-zinc-900 cursor-pointer hover:bg-white/[0.03]">
              <td class=${wTd}><${ChevronRight} className=${`w-3.5 h-3.5 transition-transform ${open === key(w) ? 'rotate-90' : ''}`} strokeWidth=${1.5} /></td>
              <td class=${wTd}><span class="font-mono">${w.worker ?? '(org root)'}</span><div class="text-[11px] text-zinc-600">${w.orgName ?? w.orgId}</div></td>
              <td class=${wTd}>${w.running}/${w.cells}${w.hosts.length > 1 ? ` · ${w.hosts.length} hosts` : ''}<div class="text-[11px] text-zinc-600">${Object.entries(w.states).filter(([s]) => s !== 'running').map(([s, n]) => `${n} ${s}`).join(' · ')}</div></td>
              <td class=${wTd}>${w.owned}${w.ownedMin == null ? '' : html`<span class="text-zinc-600"> · ${w.ownedMin}–${w.ownedMax}</span>`}</td>
              <td class=${wTd}>${w.residents}</td>
              <td class=${wTd}>${w.websockets}</td>
              <td class=${wTd}>${w.rssMaxPct == null ? '—' : w.rssMaxPct + '%'}</td>
              <td class=${wTd + ' font-mono'}>${w.versions.join(', ') || '—'}</td>
              <td class=${wTd}>${w.running ? wAge(w.oldestReportS) : '—'}</td>
              <td class=${wTd}>${w.flags.length ? w.flags.map(wFlag) : html`<span class="text-zinc-600">ok</span>`}</td>
            </tr>
            ${open === key(w) && html`<tr><td colSpan="10" class="p-0"><${WorkerDetail} w=${w} token=${token} /></td></tr>`}<//>`)
          : html`<tr><td colSpan="10" class="px-3 py-6 text-center text-[12px] text-zinc-600">${dq || flag !== 'all' ? 'no Worker matches' : 'no Worker has a cell'}</td></tr>`}</tbody>
        </table></div>`}
    <${Pager} total=${data.total} offset=${offset} limit=${limit} totalExact=${data.total_exact !== false} rows=${data.rows?.length}
              has_more=${data.has_more} onOffset=${setOffset} onLimit=${setLimit} />
  </div>`;
};

const InferenceAdminView = ({ token }) => {
  const ct = chartTheme(React.useContext(ChartThemeCtx));
  const [hours, setHours] = useState(24);
  const { data, err, loading } = useFetch('/internal/admin/inference.json?hours=' + hours, token, 15000);
  // Cents for anything a dollar or more; four places only below a dollar.
  const usd = (n) => fmtUsd(n);
  const num = (n, d = 0) => (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: d });
  const pct = (n, d = 1) => ((Number(n) || 0) * 100).toFixed(d) + '%';
  const ms = (n) => (n == null ? '—' : Number(n) >= 1000 ? (Number(n) / 1000).toFixed(2) + ' s' : Math.round(Number(n)) + ' ms');
  const mColor = (m) => (m >= 30 ? 'text-emerald-400' : m >= 0 ? 'text-amber-400' : 'text-red-400');
  const seg = (opts, val, on) => html`
    <${Frame} className="inline-flex bg-black/40 overflow-hidden">
      ${opts.map(([k, l], i) => html`<button key=${k} onClick=${() => on(k)} class=${'px-3 py-1 text-[12px] leading-5 transition-colors ' + (i > 0 ? 'border-l border-zinc-800 ' : '') + (val === k ? 'bg-violet-600 text-white' : 'text-zinc-400 hover:text-zinc-100 hover:bg-black/[0.04]')}>${l}</button>`)}
    <//>`;
  if (loading && !data) return html`<div class="fade-in space-y-3"><${SkelChart} height=${220} /><${SkelStatRow} n=${6} cols=${6} /></div>`;
  if (err) return html`<div class="p-6 text-red-400 text-xs">${err}</div>`;
  if (!data) return null;
  const t = data.totals;
  // The window the server SERVED (it clamps to 1–720 h), never the one requested.
  const served = data?.hours ?? hours;
  const winLabel = served === 1 ? '1h' : served % 24 === 0 ? `${served === 24 ? '24h' : served / 24 + 'd'}` : `${served}h`;
  const ups = [...new Set((data.series || []).flatMap((p) => Object.keys(p.by_upstream || {})))].sort();
  const palette = ['#7c3aed', '#0ea5e9', '#f59e0b', '#10b981', '#ef4444', '#a1a1aa', '#ec4899'];
  const chart = (data.series || []).map((p) => ({
    label: data.bucket === 'hour' ? new Date(p.start).toISOString().slice(11, 16) + 'Z' : new Date(p.start).toISOString().slice(5, 10),
    ...Object.fromEntries(ups.map((u) => [u, (p.by_upstream || {})[u] || 0])),
    failed: p.not_served || 0,
  }));
  const th = 'px-3 py-2 text-left text-[10px] uppercase tracking-wider text-zinc-500 font-normal';
  const thr = th + ' text-right';
  const td = 'px-3 py-2 text-[12px] text-zinc-300';
  const tdr = td + ' text-right tabular-nums';
  const table = (heads, rows, empty) => html`
    <div class="overflow-x-auto">
      <table class="w-full">
        <thead><tr class="border-b border-zinc-800">${heads.map((h, i) => html`<th key=${h} class=${i ? thr : th}>${h}</th>`)}</tr></thead>
        <tbody>${rows.length ? rows : html`<tr><td colspan=${heads.length} class="px-3 py-6 text-center text-[12px] text-zinc-600">${empty}</td></tr>`}</tbody>
      </table>
    </div>`;
  const margin = (r) => (r.charge_usd > 0 ? ((r.charge_usd - r.upstream_cost_usd) / r.charge_usd) * 100 : 0);
  const tiles = [
    ['requests · ' + winLabel, num(t.requests), `${num(t.served)} served · ${num(t.aborted)} aborted`],
    ['error rate', pct(t.error_rate), `${num(t.failed)} failed · ${num(t.request_errors)} bad requests`],
    ['failover rate', pct(t.failover_rate), `${num(t.failed_over)} served after a failover`],
    ['tokens', fmtCount(t.input_tokens + t.cached_input_tokens + t.output_tokens), `in ${fmtCount(t.input_tokens)} · cached ${fmtCount(t.cached_input_tokens)} · out ${fmtCount(t.output_tokens)}`],
    ['time to first token', ms(t.ttft_p50_ms), `p95 ${ms(t.ttft_p95_ms)}`],
    ['upstream cost', usd(t.upstream_cost_usd), 'what the upstreams cost us'],
  ];
  // Rollup freshness (adminRollups.ts): rebuilt every 5 minutes; after a deploy
  // the history fills back to 30 days in the background.
  const asOf = data.as_of ? new Date(data.as_of) : null;
  const windowStart = Date.now() - served * 3600_000;
  const filling = data.covered_from && new Date(data.covered_from).getTime() > windowStart + 3600_000;
  const cap = data.capacity || { live: [], configured: [] };
  const live = new Map((cap.live || []).map((l) => [l.upstream, l]));
  const capRows = [...new Set([...(cap.configured || []).map((c) => c.upstream), ...(cap.live || []).map((l) => l.upstream)])].map((u) => {
    const l = live.get(u) || { inFlight: 0, peak: 0, capacity: null };
    const conf = (cap.configured || []).find((c) => c.upstream === u);
    const capacity = conf ? conf.capacity : l.capacity;
    const used = capacity ? Math.min(100, (l.inFlight / capacity) * 100) : null;
    const hist = (data.upstreams || []).find((x) => x.upstream === u);
    return html`<tr key=${u} class="border-b border-zinc-900">
      <td class=${td}><span class="font-mono">${u}</span>${conf ? html`<span class="ml-1.5 text-zinc-600 text-[11px]">${conf.models.join(', ')}</span>` : ''}</td>
      <td class=${tdr}>${num(l.inFlight)}</td>
      <td class=${tdr}>${num(l.peak)}</td>
      <td class=${tdr}>${capacity ?? '∞'}</td>
      <td class=${tdr}>${used == null ? '—' : html`<div class="flex items-center justify-end gap-2"><div class="w-20 h-1.5 bg-zinc-800 overflow-hidden"><div class=${'h-full ' + (used >= 90 ? 'bg-emerald-500' : 'bg-violet-500')} style=${{ width: used + '%' }}></div></div>${num(used)}%</div>`}</td>
      <td class=${tdr}>${hist ? num(hist.avg_concurrency, 3) : '—'}</td>
      <td class=${tdr}>${hist ? num(hist.peak_minute_concurrency, 1) : '—'}</td>
    </tr>`;
  });
  return html`
    <div class="space-y-6">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        ${seg([[24, '24h'], [168, '7d'], [720, '30d']], hours, setHours)}
        <span class="sm:ml-auto text-[11px] text-zinc-500 tabular-nums">${asOf ? `as of ${asOf.toISOString().slice(11, 16)} UTC` : 'building the first rollup…'}${filling ? ` · history from ${new Date(data.covered_from).toISOString().slice(0, 10)}, still filling` : ''}</span>
      </div>

      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5 flex flex-wrap items-baseline gap-x-8 gap-y-3">
        <div>
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">charged · ${winLabel} · all orgs</div>
          <div class="text-4xl tabular-nums text-zinc-100">${usd(t.charge_usd)}</div>
        </div>
        <div>
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">margin over upstream cost</div>
          <div class=${'text-2xl tabular-nums ' + mColor(t.margin_pct)}>${usd(t.margin_usd)} <span class="text-[14px]">${t.charge_usd > 0 ? num(t.margin_pct, 1) + '%' : '—'}</span></div>
        </div>
        ${data.pnl ? html`<div class="sm:ml-auto text-right">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500 mb-1">billed · external orgs only</div>
          <div class="text-[13px] tabular-nums text-zinc-300">${usd(data.pnl.revenue_usd)} revenue · ${usd(-data.pnl.upstream_cost_usd)} cost</div>
          <div class=${'text-[13px] tabular-nums ' + mColor(data.pnl.margin_pct)}>${usd(data.pnl.margin_usd)} · ${data.pnl.revenue_usd > 0 ? num(data.pnl.margin_pct, 1) + '%' : '—'}</div>
        </div>` : ''}
      <//>

      <${Frame} className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-px bg-zinc-900">
        ${tiles.map(([label, big, sub]) => html`
          <div key=${label} class="bg-black px-4 py-3.5">
            <div class="text-[11px] uppercase tracking-wider text-zinc-500">${label}</div>
            <div class="text-2xl text-zinc-100 mt-1 tabular-nums">${big}</div>
            <div class="text-[10px] text-zinc-600 mt-0.5">${sub}</div>
          </div>`)}
      <//>

      <${Frame} className="bg-zinc-950/40 p-4 sm:p-5">
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-5">
          <div class="text-[11px] uppercase tracking-wider text-zinc-500">requests by upstream</div>
          <div class="text-[10px] text-zinc-600">per ${data.bucket} · <span class="text-red-400/80">red = not served</span></div>
        </div>
        <div style=${{ width: '100%', height: 220 }}>
          ${t.requests ? html`<${InferenceChart} chart=${chart} ct=${ct} ups=${ups} palette=${palette} />` : html`<div class="h-full flex items-center justify-center text-zinc-600 text-[12px]">no inference requests in this window</div>`}
        </div>
      <//>

      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500">upstreams · ${winLabel}</div>
        ${table(['upstream', 'share', 'requests', 'tokens', 'revenue', 'cost', 'margin', 'ttft p50 / p95', 'total p50 / p95', 'concurrency avg / peak'],
          (data.upstreams || []).map((u) => html`<tr key=${u.upstream} class="border-b border-zinc-900">
            <td class=${td}><span class="font-mono">${u.upstream}</span></td>
            <td class=${tdr}>${pct(u.share)}</td><td class=${tdr}>${num(u.requests)}</td><td class=${tdr}>${fmtCount(u.tokens)}</td>
            <td class=${tdr}>${usd(u.charge_usd)}</td><td class=${tdr}>${usd(u.upstream_cost_usd)}</td>
            <td class=${tdr + ' ' + mColor(margin(u))}>${num(margin(u), 1)}%</td>
            <td class=${tdr}>${ms(u.ttft_p50)} / ${ms(u.ttft_p95)}</td><td class=${tdr}>${ms(u.total_p50)} / ${ms(u.total_p95)}</td>
            <td class=${tdr}>${num(u.avg_concurrency, 1)} / ${num(u.peak_minute_concurrency, 1)}</td>
          </tr>`), 'no served requests')}
      <//>

      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500">models · ${winLabel}</div>
        ${table(['model', 'requests', 'not served', 'failed over', 'input', 'cached', 'output', 'revenue', 'margin', 'ttft p50 / p95'],
          (data.models || []).map((m) => html`<tr key=${m.model} class="border-b border-zinc-900">
            <td class=${td}><span class="font-mono">${m.model}</span></td>
            <td class=${tdr}>${num(m.requests)}</td><td class=${tdr}>${num(m.not_served)}</td><td class=${tdr}>${num(m.failed_over)}</td>
            <td class=${tdr}>${fmtCount(m.input_tokens)}</td><td class=${tdr}>${fmtCount(m.cached_input_tokens)}</td><td class=${tdr}>${fmtCount(m.output_tokens)}</td>
            <td class=${tdr}>${usd(m.charge_usd)}</td><td class=${tdr + ' ' + mColor(margin(m))}>${num(margin(m), 1)}%</td>
            <td class=${tdr}>${ms(m.ttft_p50)} / ${ms(m.ttft_p95)}</td>
          </tr>`), 'no requests')}
      <//>

      ${(cap.configured || []).length ? html`
      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 flex flex-wrap items-baseline justify-between gap-2">
          <span class="text-[11px] uppercase tracking-wider text-zinc-500">capacity · own GPUs fill first, overflow to the vendor chain</span>
          <span class="text-[10px] text-zinc-600">in-flight + peak: node ${cap.node} · utilization: busy time over ${winLabel}, all nodes</span>
        </div>
        ${table(['upstream', 'in flight', 'peak', 'capacity / node', 'used now', 'avg concurrency', 'peak minute'], capRows,
          'no upstream has served on this node yet')}
        ${(cap.configured || []).length ? '' : html`<div class="px-3 py-2 border-t border-zinc-900 text-[11px] text-zinc-600">no own GPUs configured — add one with PT_INFERENCE_SELF_UPSTREAMS (docs/internal/inference-router.md)</div>`}
      <//>
      ` : ''}

      <${Frame}>
          <div class="px-3 py-2 border-b border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500">errors · requests not served</div>
          ${table(['class', 'http', 'count'], (data.errors || []).map((e, i) => html`<tr key=${i} class="border-b border-zinc-900">
            <td class=${td}>${(e.error_class || '—').replace('_', ' ')}</td><td class=${tdr}>${e.http_status}</td><td class=${tdr}>${num(e.n)}</td></tr>`), 'no errors')}
        <//>

      <${Frame} render=${html`<details />`}>
        <summary class="px-3 py-2 text-[11px] uppercase tracking-wider text-zinc-500 cursor-pointer select-none">diagnostics · breakers, time to first token, failovers</summary>
        <div class="space-y-3 p-3 border-t border-zinc-800">
      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 flex flex-wrap items-baseline justify-between gap-2">
          <span class="text-[11px] uppercase tracking-wider text-zinc-500">circuit breakers · a failing upstream is skipped, then probed</span>
          <span class="text-[10px] text-zinc-600">node ${(data.breakers || {}).node || '—'} · opens after 5 consecutive or ≥50% of ≥10 failures in 30 s · cooldown 30 s → 5 min</span>
        </div>
        ${table(['upstream', 'model', 'state', 'since', 'reopens', 'consecutive', 'last 30 s', 'last failure'],
          ((data.breakers || {}).breakers || []).map((b) => html`<tr key=${b.upstream + b.model} class="border-b border-zinc-900">
            <td class=${td}><span class="font-mono">${b.upstream}</span></td><td class=${td}><span class="font-mono">${b.model}</span></td>
            <td class=${td + ' ' + (b.state === 'closed' ? 'text-emerald-400' : b.state === 'open' ? 'text-red-400' : 'text-amber-400')}>${b.state.replace('_', '-')}</td>
            <td class=${tdr}>${new Date(b.since).toLocaleTimeString()}</td><td class=${tdr}>${b.reopens_at ? new Date(b.reopens_at).toLocaleTimeString() : '—'}</td>
            <td class=${tdr}>${num(b.consecutive_failures)}</td><td class=${tdr}>${num(b.window_failures)} / ${num(b.window_requests)}</td>
            <td class=${td}>${b.last_failure || '—'}</td></tr>`), 'no upstream has served on this node yet')}
        ${((data.breakers || {}).transitions || []).length ? html`<div class="px-3 py-2 border-t border-zinc-900 text-[11px] text-zinc-500 space-y-0.5">
          ${(data.breakers.transitions || []).slice(0, 10).map((t, i) => html`<div key=${i}><span class="tabular-nums text-zinc-600">${new Date(t.at).toLocaleTimeString()}</span> <span class="font-mono">${t.key}</span> ${t.from} → ${t.to} <span class="text-zinc-600">${t.reason}</span></div>`)}
        </div>` : ''}
      <//>

      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 flex flex-wrap items-baseline justify-between gap-2">
          <span class="text-[11px] uppercase tracking-wider text-zinc-500">where time to first token goes · ms from arrival, p50 / p90</span>
          <span class="text-[10px] text-zinc-600">proxy = middleware + parse + gate + prep · upstream = headers + peek</span>
        </div>
        ${table(['upstream', 'requests', 'proxy middleware', 'parse', 'gate', 'prep', 'upstream headers', 'first frame', 'ttft'],
          (data.phases || []).map((p) => html`<tr key=${p.upstream} class="border-b border-zinc-900">
            <td class=${td}><span class="font-mono">${p.upstream}</span></td><td class=${tdr}>${num(p.n)}</td>
            ${['middleware', 'parse', 'gate', 'prep', 'upstreamHeaders', 'peek', 'ttft'].map((k) => html`<td key=${k} class=${tdr}>${num(p[k + '_p50'], 1)} / ${num(p[k + '_p90'], 1)}</td>`)}
          </tr>`), 'no timed requests in this window')}
      <//>

        <${Frame}>
          <div class="px-3 py-2 border-b border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500">failover reasons · attempts that did not serve</div>
          ${table(['upstream', 'outcome', 'status', 'count'], (data.failovers || []).map((f, i) => html`<tr key=${i} class="border-b border-zinc-900">
            <td class=${td}><span class="font-mono">${f.upstream}</span></td><td class=${tdr}>${f.outcome.replace('_', ' ')}</td>
            <td class=${tdr}>${f.status ?? '—'}</td><td class=${tdr}>${num(f.n)}</td></tr>`), 'no failovers')}
        <//>
        </div>
      <//>

      <${Frame}>
        <div class="px-3 py-2 border-b border-zinc-800 text-[11px] uppercase tracking-wider text-zinc-500">top orgs · ${winLabel}</div>
        ${table(['org', 'requests', 'tokens', 'revenue', 'cost'], (data.orgs || []).map((o) => html`<tr key=${o.org_id} class="border-b border-zinc-900">
          <td class=${td}>${o.name || html`<span class="font-mono">${o.org_id}</span>`}</td><td class=${tdr}>${num(o.requests)}</td>
          <td class=${tdr}>${fmtCount(o.tokens)}</td><td class=${tdr}>${usd(o.charge_usd)}</td><td class=${tdr}>${usd(o.upstream_cost_usd)}</td></tr>`), 'no requests')}
      <//>
    </div>`;
};

// ── orgs · internal beta: PTXP ─────────────────────────────────────────────
// PTXP is an internal beta, on per org (limits.org_overrides[org].ptxp, written
// field-by-field by /internal/admin/ptxp — apps/api src/api/ptxpAdmin.ts, which
// audits every change). An org that is not marked internal (orgs · flags) is
// enabled only after a second, explicit "external beta" confirmation.
const PtxpBetaView = ({ token }) => {
  const { data, err, loading, reload } = useFetch('/internal/admin/ptxp/orgs', token, 30000);
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const [found, setFound] = useState({ q: '', orgs: [], err: null });
  const [busy, setBusy] = useState('');
  const [started, setStarted] = useState(null);
  const searchSeq = useRef(0);
  const search = useCallback(async (text) => {
    const seq = ++searchSeq.current;
    try {
      const orgs = await searchPtxpOrgs(apiFetch, token, text);
      if (seq === searchSeq.current) setFound({ q: text, orgs, err: null });
    } catch (e) {
      if (seq === searchSeq.current) setFound({ q: text, orgs: [], err: e.message });
    }
  }, [token]);
  useEffect(() => { search(dq); }, [dq, search]);

  const label = (o) => o.name || o.slug || o.id;
  const toggle = async (o, enable) => {
    if (!(await uiConfirm({
      title: enable ? 'Enable PTXP (internal beta)?' : 'Disable PTXP?',
      subtitle: `${label(o)} · ${o.id}`,
      body: enable
        ? `Every member of this org (${o.members}) will see PTXP: /ptxp, the installer and the ptxp CLI. Nothing else about the org changes.`
        : 'PTXP disappears for every member of this org: /ptxp and the installer answer 404 and the ptxp CLI refuses to start. Their boxes and volumes are kept.',
      confirmLabel: enable ? 'Enable' : 'Disable',
      tone: enable ? 'success' : 'danger',
    }))) return;
    setBusy(o.id);
    try {
      let r = await setPtxpOrg(apiFetch, token, o.id, enable);
      if (r.needsExternal) {
        if (!(await uiConfirm({
          title: 'Enable as an EXTERNAL beta?',
          subtitle: `${label(r.org)} · ${r.org.id}`,
          body: 'This org is not marked internal (orgs · flags). PTXP is an internal beta: enabling it here shows PTXP to people outside Kortix. The audit log records it as an external beta.',
          confirmLabel: 'Enable external beta',
          tone: 'danger',
          requireType: 'external',
        }))) return;
        r = await setPtxpOrg(apiFetch, token, o.id, true, { external: true });
      }
      setStarted(enable && !r.needsExternal && r.org.ptxp ? r.org : null);
      reload();
      search(dq);
    } catch (e) {
      await uiAlert({ title: 'PTXP change failed', subtitle: o.id, body: e.message, tone: 'danger' });
    } finally { setBusy(''); }
  };

  const kind = (o) => html`<span class=${'badge ' + (o.internal ? 'b-run' : 'b-err')}
    title=${o.internal ? 'marked internal (orgs · flags)' : 'not marked internal: an external beta'}>${o.internal ? 'internal' : 'external'}</span>`;
  const row = (o) => html`<tr key=${o.id}>
    <td class="font-mono text-zinc-300">${o.id}</td>
    <td class="text-zinc-200">${o.name || '—'}</td>
    <td class="font-mono text-zinc-500">${o.slug || '—'}</td>
    <td class="tabular-nums text-zinc-400">${o.members}</td>
    <td class="text-zinc-500">${o.created_at ? new Date(o.created_at).toLocaleDateString() : 'org not found'}</td>
    <td>${kind(o)}</td>
    <td class="text-right pr-3">
      <button class=${'badge ' + (o.ptxp ? 'b-run' : 'b-mut')} style=${{ cursor: 'pointer', opacity: busy === o.id ? 0.5 : 1 }}
        disabled=${!!busy} aria-pressed=${o.ptxp} onClick=${() => toggle(o, !o.ptxp)}
      >${busy === o.id ? '…' : o.ptxp ? 'on · disable' : 'off · enable'}</button>
    </td>
  </tr>`;
  const table = (orgs, empty) => orgs.length ? html`<div class="table-scroll"><table class="w-full text-xs data-table">
      <thead class="bg-zinc-950 text-zinc-500"><tr class="text-left">
        <th>org</th><th>name</th><th>slug</th><th>members</th><th>created</th><th>beta</th><th class="text-right pr-3">ptxp</th>
      </tr></thead>
      <tbody class="divide-y divide-zinc-900">${orgs.map(row)}</tbody>
    </table></div>` : html`<div class="p-4 text-xs text-zinc-500">${empty}</div>`;
  const how = started && ptxpStartInstructions(window.location.origin);

  return html`<div>
    <div class="p-3 border-b border-zinc-800 text-xs text-zinc-500">
      Internal beta. PTXP is ${data?.default_enabled ? html`<span class="text-amber-400">ON for every org by default</span>` : 'off for every org'} except the ones enabled here.
      Every change is in the audit log (ptxp.org_enabled / ptxp.org_disabled).
    </div>
    ${how && html`<div role="status" class="m-3 border border-emerald-700 p-3 text-xs text-zinc-300 space-y-1.5">
      <div><span class="text-emerald-400">PTXP is on for ${label(started)}.</span> Tell its members how to start: sign in and open <span class="font-mono">${how.page}</span>, or run, with their own API key in PLATINUM_API_KEY:</div>
      <div class="flex items-center gap-2"><code class="font-mono text-zinc-200 break-all">${how.install}</code>
        <${Btn} size="sm" onClick=${() => navigator.clipboard?.writeText(how.install)}><${Copy} className="w-3 h-3 inline-block" strokeWidth=${1.5} /><//></div>
    </div>`}
    <div class="px-3 pt-3 text-[11px] uppercase tracking-wide text-zinc-500">enabled</div>
    ${err ? html`<div class="p-4 text-red-400 text-xs">${err}</div>`
      : loading && !data ? html`<div class="p-4 text-xs text-zinc-500">loading…</div>`
      : table(data?.orgs || [], 'no org has PTXP')}
    <div class="p-3 border-t border-zinc-800 mt-3">
      <div class="search-wrap max-w-md">
        <${Search} />
        <${UiInput} value=${q} onChange=${(e) => setQ(e.target.value)}
          placeholder="find an org: id, slug, name or member email…" aria-label="find an org" />
      </div>
    </div>
    ${found.err ? html`<div class="p-4 text-red-400 text-xs">${found.err}</div>`
      : dq.trim() ? table(found.orgs, 'no org matches') : null}
  </div>`;
};

const SETTINGS_SUBS = [
  { id: 'runtime', label: 'runtime config', hint: 'flags · limits · pricing' },
];

const NAV = [
  { id: 'overview',      label: 'overview',      icon: Gauge },
  { id: 'fleet',         label: 'fleet',         icon: Server, subs: [
    { id: 'hosts',     label: 'hosts' },
    { id: 'cache-nodes', label: 'cache nodes' },
    { id: 'templates', label: 'templates' },
    { id: 'workers', label: 'workers' },
  ] },
  { id: 'workloads',     label: 'compute units', icon: Box },
  { id: 'metrics',       label: 'metrics',       icon: Activity },
  { id: 'inference',     label: 'inference',     icon: Cpu },
  { id: 'orgs',          label: 'orgs',          icon: Users, subs: [
    { id: 'activity',    label: 'activity' },
    { id: 'invites',     label: 'invites' },
    { id: 'tiers',       label: 'tiers · limits' },
    { id: 'flags',       label: 'flags' },
    { id: 'billing',     label: 'billing' },
    { id: 'credits',     label: 'credits · enforcement' },
    { id: 'payments',    label: 'payments · refunds' },
    { id: 'referral-payouts', label: 'referral payouts' },
    { id: 'promotions',  label: 'promotions' },
    { id: 'card-links',  label: 'card links' },
    { id: 'ptxp',        label: 'internal beta · ptxp' },
    // NOTE: id is 'tier-grants', not 'tiers' — 'tiers' is already taken by the
    // manual per-org tier/limits editor above (OrgTiersView, label 'tiers ·
    // limits'). This tab is the read-only AUTOMATIC tier-upgrade grant log.
    { id: 'tier-grants', label: 'auto-tiers' },
  ] },
  { id: 'observability', label: 'observability', icon: ClipboardList, subs: [
    { id: 'commands',  label: 'commands' },
    { id: 'events',    label: 'events' },
    { id: 'audit',     label: 'audit' },
    { id: 'user-agents', label: 'user agents' },
  ] },
  // New users, whether they came back, how they got credit, and every campaign
  // (promotion codes + mailed-card QR links). Tables only (admin-growth.tsx).
  { id: 'growth',        label: 'growth',        icon: UserPlus, subs: [
    { id: 'signups',   label: 'signups' },
    { id: 'campaigns', label: 'campaigns' },
  ] },
  // The CI runners across every org: live VMs, the queue, spawn failures,
  // webhook health and usage per org (admin-runners.tsx).
  { id: 'runners',       label: 'runners',       icon: Workflow, subs: [
    { id: 'live', label: 'live' },
    { id: 'orgs', label: 'orgs · usage' },
    { id: 'abuse', label: 'abuse' },
    { id: 'cache', label: 'cache storage' },
  ] },
  { id: 'finance',       label: 'finance',       icon: TrendingUp },
  { id: 'settings',      label: 'settings',      icon: SlidersHorizontal, bottom: true, subs: [
    { id: 'runtime',        label: 'runtime config' },
  ] },
];

// ── URL hash ↔ nav state ─────────────────────────────────────────────────
// The nav used to live purely in React state with nothing tying it to the
// URL, so a refresh on e.g. fleet/cache-nodes dumped you straight back on
// overview. Hash (not a router) because this route is `dynamic(..., { ssr:
// false })` — Next never re-routes or re-renders the page on a hash change,
// so this can't fight the app router — and it comes with refresh-survival,
// working back/forward, and a bookmarkable/shareable tab for free. Shape:
// '#section' or '#section/sub'.
const hashFor = (sectionId, subId) => `#${sectionId}${subId ? '/' + subId : ''}`;

// Parse + validate a raw location.hash against NAV. A garbage hash — unknown
// section, a sub that belongs to a different section, or outright junk like
// '#nonsense/xyz' or a bad %-escape — must fall back cleanly (unknown
// section → overview, unknown sub → that section's first sub) rather than
// blank the panel. Never throws.
const parseHash = (raw) => {
  let clean = (raw || '').replace(/^#/, '');
  try { clean = decodeURIComponent(clean); } catch { /* malformed escape — fall through on the raw string */ }
  const [sectionId, subId] = clean.split('/');
  const sec = NAV.find((n) => n.id === sectionId) || NAV[0];
  const subs = sec.subs || [];
  const sub = subs.find((s) => s.id === subId) ? subId : (subs[0]?.id ?? null);
  return { tab: sec.id, sub };
};

const Shell = ({ token, onLogout, theme, onSetTheme }) => {
  // Seeded straight from the URL hash rather than a fixed 'overview' default
  // plus a correcting effect — ssr:false means window is always there by the
  // time this runs, so there's no SSR mismatch to dodge, and seeding here
  // means no one-frame flash of overview before snapping to the real tab.
  const [tab, setTab] = useState(() => parseHash(typeof window !== 'undefined' ? window.location.hash : '').tab);
  const [sub, setSub] = useState(() => parseHash(typeof window !== 'undefined' ? window.location.hash : '').sub);
  const [navOpen, setNavOpen] = useState(false);  // mobile: the rail is a drawer
  const [shellTarget, setShellTarget] = useState(null);
  const [showNewSbx, setShowNewSbx] = useState(false);
  const [showNewTpl, setShowNewTpl] = useState(false);
  const [showAddHost,  setShowAddHost]  = useState(false);
  const [showAddCache, setShowAddCache] = useState(false);
  const [showScaleway, setShowScaleway] = useState(false);
  // Most sections own their data. Fleet inventory must not gate Settings,
  // paginated lists, charts, or even the navigation itself.
  const needsHosts = tab === 'fleet' && (sub === 'hosts' || sub === 'cache-nodes');
  const { data, err, loading } = useFetch(needsHosts ? '/internal/admin/overview.json?regions=all&view=hosts' : null, token, 5000);
  const templateList = useFetch(showNewSbx ? '/internal/admin/overview.json?regions=all&view=templates' : null, token, 0);
  const reload = () => window.dispatchEvent(new Event('pt:admin-refresh'));
  const logoutRef = useRef(onLogout);
  useEffect(() => { logoutRef.current = onLogout; }, [onLogout]);
  useEffect(() => {
    const unauthorized = () => logoutRef.current();
    window.addEventListener('pt:admin-unauthorized', unauthorized);
    return () => window.removeEventListener('pt:admin-unauthorized', unauthorized);
  }, []);

  // Identity chip — Better Auth session is the only auth path for the panel UI.
  const [identity, setIdentity] = useState(null);
  useEffect(() => {
    fetch('/api/auth/get-session', { credentials: 'include' })
      .then(r => r.ok ? r.json() : null)
      .then(s => setIdentity(s?.user ? { email: s.user.email, name: s.user.name } : null))
      .catch(() => setIdentity(null));
  }, []);

  // Escape closes the mobile nav drawer — same reflex as every dialog here.
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  // Normalize the URL once on mount: a bare '/admin' has no hash at all, and
  // an old bookmark or a hand-typed hash might not match any section — both
  // get rewritten to whatever { tab, sub } was actually seeded above.
  // replaceState, not a location.hash assignment (which pushes): landing on
  // the page must not itself become a history entry, or Back would just
  // bounce between the raw and normalized URL instead of leaving the panel.
  useEffect(() => {
    const normalized = hashFor(tab, sub);
    if (window.location.hash !== normalized) history.replaceState(null, '', normalized);
  }, []);

  // Back/forward: the browser changes location.hash on its own, so pick the
  // section/sub back up from it. This is the other half of navigate() below
  // — between the two, the hash and { tab, sub } never drift apart.
  useEffect(() => {
    const onHashChange = () => {
      const { tab: t, sub: s } = parseHash(window.location.hash);
      setTab(t);
      setSub(s);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // section + active sub-tab → which view renders. Sub-tabs are conditionally
  // rendered (never CSS-hidden) so only the active view polls.
  const section = NAV.find((n) => n.id === tab) || NAV[0];
  const subs = section.subs || [];
  const activeSub = subs.find((s) => s.id === sub) ? sub : (subs[0]?.id ?? null);
  // Deep-link helper used by the sidebar + cross-screen links (e.g. topology →
  // hosts) and both sub-tab strips below. Switching section resets to its
  // first sub-tab unless one is named. Also pushes the hash — that's the
  // actual fix for "refresh on cache-nodes dumps you back on overview", and
  // it's what gives Back/Forward a real trail to walk.
  const navigate = (sectionId, subId) => {
    const sec = NAV.find((n) => n.id === sectionId);
    const resolvedSub = subId || sec?.subs?.[0]?.id || null;
    setTab(sectionId);
    setSub(resolvedSub);
    setNavOpen(false);   // mobile: the drawer got you here, get out of the way
    const h = hashFor(sectionId, resolvedSub);
    if (window.location.hash !== h) window.location.hash = h;
  };

  const Body = () => {
    switch (tab) {
      case 'overview':  return html`<${CapacityView} token=${token} />`;
      case 'fleet':
        if (needsHosts && loading && !data) return html`<${SkelTable} heads=${['host', 'state', 'CPU', 'RAM']} cols=${[{ w: 180 }, { w: 70 }, { w: 90 }, { w: 90 }]} n=${6} />`;
        if (needsHosts && err && !data) return html`<div role="alert" class="p-6 text-red-400 text-xs">${err}</div>`;
        if (activeSub === 'templates') return html`<${TopologyView} token=${token} onCreate=${() => setShowNewTpl(true)} navigate=${navigate} />`;
        if (activeSub === 'workers') return html`<${Card} title="workers · what celld reports for every cell"><${WorkersView} token=${token} /><//>`;
        if (activeSub === 'cache-nodes') return html`<${Card} title="regional L2 cache nodes"><${CacheNodesTab} token=${token} hosts=${data?.hosts || []} sourceVersion=${data?.sourceVersion || ''} hostSourceVersions=${data?.hostSourceVersions || []} onAdd=${() => setShowAddCache(true)} /><//>`;
        return html`<${Card} title="hosts"><${HostsTab} hosts=${data?.hosts || []} sourceVersion=${data?.sourceVersion || ''} hostSourceVersions=${data?.hostSourceVersions || []} token=${token} onAddHost=${() => setShowAddHost(true)} onScaleway=${() => setShowScaleway(true)} /><//>`;
      case 'workloads': return html`<${Card} title="compute units · all orgs"><${SandboxesTab} token=${token} onShell=${setShellTarget} onCreate=${() => setShowNewSbx(true)} /><//>`;
      case 'orgs':
        if (activeSub === 'invites') return html`<${Card} title="beta invites · admin"><${InvitesTab} token=${token} /><//>`;
        if (activeSub === 'tiers')   return html`<${Card} title="orgs · tiers + per-org limits"><${OrgTiersView} token=${token} /><//>`;
        if (activeSub === 'flags')   return html`<${Card} title="orgs · billing + feature flags"><${OrgsView} token=${token} /><//>`;
        if (activeSub === 'billing') return html`<${Card} title="billing · per-org usage, last 24h"><${BillingView} token=${token} /><//>`;
        if (activeSub === 'credits') return html`<${Card} title="credits · enforcement blast radius + per-org adjustments"><${BillingCreditsView} token=${token} /><//>`;
        if (activeSub === 'payments') return html`<${Card} title="payments · every inbound charge, refundable in place"><${PaymentsView} token=${token} /><//>`;
        if (activeSub === 'promotions') return html`<${Card} title="promotions · campaign codes"><${PromotionsView} token=${token} /><//>`;
        if (activeSub === 'card-links') return html`<${Card} title="card links · QR cards and who opened them"><${CardLinksView} token=${token} apiFetch=${apiFetch} uiConfirm=${uiConfirm} /><//>`;
        if (activeSub === 'referral-payouts') return html`<${Card} title="referral payouts · PayPal and bank requests, credits granted"><${ReferralPayoutsView} token=${token} apiFetch=${apiFetch} uiConfirm=${uiConfirm} /><//>`;
        if (activeSub === 'ptxp') return html`<${Card} title="internal beta · PTXP"><${PtxpBetaView} token=${token} /><//>`;
        if (activeSub === 'tier-grants') return html`<${Card} title="orgs · automatic tier upgrade grants"><${TiersView} token=${token} /><//>`;
        return html`<${Card} title="orgs · most-active first"><${TopOrgsView} token=${token} /><//>`;
      case 'observability':
        if (activeSub === 'events') return html`<${Card} title="host events · failures, recoveries, restores"><${EventsView} token=${token} /><//>`;
        if (activeSub === 'audit')  return html`<${Card} title="audit log"><${AuditView} token=${token} /><//>`;
        if (activeSub === 'user-agents') return html`<${Card} title="user agents · raw client headers"><${UserAgentsView} token=${token} apiJSON=${apiJSON} Pager=${Pager} /><//>`;
        return html`<${Card} title="host commands · all hosts"><${CommandsTab} token=${token} /><//>`;
      case 'growth':
        if (activeSub === 'campaigns') return html`<${Card} title="campaigns · promo codes + mailed cards"><${GrowthView} key="campaigns" token=${token} view="campaigns" apiJSON=${apiJSON} /><//>`;
        return html`<${Card} title="signups · new users, came back, paid or promo"><${GrowthView} key="signups" token=${token} view="signups" apiJSON=${apiJSON} /><//>`;
      case 'runners':
        if (activeSub === 'cache') return html`<${Card} title="runners · shared cache storage, durable and not yet uploaded"><${RunnersAdminView} key="cache" token=${token} view="cache" apiFetch=${apiFetch} uiPrompt=${uiPrompt} /><//>`;
        if (activeSub === 'abuse') return html`<${Card} title="runners · abuse flags and refused fork pull requests"><${RunnersAdminView} key="abuse" token=${token} view="abuse" apiFetch=${apiFetch} uiPrompt=${uiPrompt} /><//>`;
        if (activeSub === 'orgs') return html`<${Card} title="runners · usage per org"><${RunnersAdminView} key="orgs" token=${token} view="orgs" apiFetch=${apiFetch} uiPrompt=${uiPrompt} /><//>`;
        return html`<${Card} title="runners · live VMs, queue, spawn failures, webhook health"><${RunnersAdminView} key="live" token=${token} view="live" apiFetch=${apiFetch} uiPrompt=${uiPrompt} /><//>`;
      case 'metrics':   return html`<${Card} title="metrics · op latency, avg + p99"><${MetricsView} token=${token} /><//>`;
      case 'finance':   return html`<${Card} title="finance · pricing vs competitor + profitability"><${ProfitabilityView} token=${token} /><//>`;
      case 'inference': return html`<${Card} title="inference · every request, by upstream, model and org"><${InferenceAdminView} token=${token} /><//>`;
      case 'settings': {
        // One page, one section per sub, reachable horizontally. The sidebar and the
        // mobile strip already route these (NAV.settings.subs); this strip is
        // what makes them reachable on desktop without hunting the rail, and it
        // shares the same navigate() so the hash stays deep-linkable.
        // Keep this fallback aligned with SETTINGS_SUBS[0] and NAV.settings.subs[0],
        // or landing on #settings shows one tab while another reads as active.
        const current = SETTINGS_SUBS.find((s) => s.id === activeSub)?.id ?? SETTINGS_SUBS[0].id;
        return html`<div class="space-y-4">
          <div class="hidden md:flex tabs-scroll items-stretch gap-1 border-b border-zinc-800 pb-px">
            ${SETTINGS_SUBS.map((s) => html`
              <button key=${s.id} onClick=${() => navigate('settings', s.id)}
                title=${s.hint}
                class=${'px-3 py-2 text-xs whitespace-nowrap shrink-0 border-b-2 -mb-px transition-colors '
                  + (current === s.id
                    ? 'border-brand-500 text-brand-400'
                    : 'border-transparent text-zinc-500 hover:text-zinc-200')}>
                ${s.label}
              </button>`)}
          </div>
          ${current === 'runtime'        && html`<${Card} title="runtime config · billing · overcommit · feature flags"><${ConfigView} token=${token} /><//>`}
        </div>`;
      }
      default:          return html`<div class="p-6 text-zinc-500 text-xs">unknown section: ${tab}</div>`;
    }
  };

  // One sidebar entry: a section button + (when active and sectioned) its inline
  // sub-tab list. Active treatment mirrors the user dashboard (brand accent).
  // Rows are taller below md (py-2.5 vs py-1.5) — the desktop rail is a dense
  // pointer target, the drawer is a thumb target.
  const navItem = (n) => {
    const active = tab === n.id;
    return html`
      <div key=${n.id}>
        <button onClick=${() => navigate(n.id)}
          class=${`w-full px-4 py-2.5 md:py-1.5 text-xs flex items-center gap-2.5 transition border-l-2 ${active ? 'bg-brand-500/10 border-brand-500 text-brand-400' : 'border-transparent text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'}`}>
          <${n.icon} className="w-3.5 h-3.5 shrink-0" strokeWidth=${1.5} />
          <span>${n.label}</span>
          ${n.id === 'observability' && html`<${StuckBadge} token=${token} />`}
        </button>
        ${active && n.subs && html`
          <div class="pb-1">
            ${n.subs.map((s) => html`
              <button key=${s.id} onClick=${() => navigate(tab, s.id)}
                class=${`w-full pl-10 pr-4 py-2 md:py-1 text-[11px] text-left flex items-center gap-2 transition ${activeSub === s.id ? 'text-brand-400' : 'text-zinc-500 hover:text-zinc-200'}`}>
                <span class=${`w-1 h-1 rounded-full shrink-0 ${activeSub === s.id ? 'bg-brand-400' : 'bg-zinc-700'}`}></span>
                <span>${s.label}</span>
              </button>`)}
          </div>`}
      </div>`;
  };

  return html`
    <div class="h-screen flex overflow-hidden">
      <!-- Mobile scrim. Always mounted so the drawer can fade rather than pop;
           pointer-events-none while closed keeps it out of the way. -->
      <div onClick=${() => setNavOpen(false)} aria-hidden="true"
        class=${'fixed inset-0 z-40 bg-black/60 md:hidden transition-opacity duration-200 '
          + (navOpen ? 'opacity-100' : 'opacity-0 pointer-events-none')}></div>

      <!-- sidebar — a static rail at md+, an overlay drawer below it. Always
           mounted (never conditionally rendered) so it can slide both ways and
           so its poll clock / sign-out stay in the tree. -->
      <aside class=${'w-64 md:w-52 border-r border-zinc-800 bg-zinc-950 flex flex-col flex-shrink-0 h-screen overflow-y-auto '
          + 'fixed inset-y-0 left-0 z-50 transition-transform duration-200 ease-out will-change-transform '
          + (navOpen ? 'translate-x-0 ' : '-translate-x-full ')
          + 'md:static md:z-auto md:translate-x-0 md:transition-none'}>
        <div class="px-4 h-11 flex items-center border-b border-zinc-800 gap-2 flex-shrink-0 text-zinc-100">
          <${PtLogo} />
          <span class="text-zinc-600">·</span>
          <span class="text-[10px] text-zinc-600 uppercase tracking-wider">admin · fleet</span>
          <button onClick=${() => setNavOpen(false)} aria-label="Close navigation"
            class="md:hidden ml-auto -mr-1 w-8 h-8 inline-flex items-center justify-center text-zinc-500 hover:text-zinc-100">
            <${X} className="w-4 h-4" strokeWidth=${1.5} />
          </button>
        </div>
        <nav class="flex-1 py-2 overflow-y-auto">
          ${NAV.filter((n) => !n.bottom).map(navItem)}
        </nav>
        <div class="border-t border-zinc-900 py-1">
          ${NAV.filter((n) => n.bottom).map(navItem)}
        </div>
        <div class="border-t border-zinc-800 p-3 space-y-1.5">
          <!-- Identity lives here as well as in the header: below lg the header
               has no room for an email address, and "who am I signed in as" is
               not something an operator panel should ever hide. -->
          ${identity?.email && html`
            <div class="lg:hidden pb-1.5 mb-0.5 border-b border-zinc-900">
              <div class="text-[9px] uppercase tracking-wider text-zinc-600">signed in as</div>
              <div class="text-[10px] text-zinc-300 truncate" title=${identity.email}>${identity.email}</div>
            </div>`}
          <div class="flex items-center gap-2 text-[10px] text-zinc-600">
            <span class="w-1.5 h-1.5 bg-emerald-500"></span>
            <span class="tabular-nums">${data?.now?.slice(11, 19) || ''}</span>
            <span class="ml-auto">${needsHosts ? '5s poll' : 'current section'}</span>
          </div>
          <button onClick=${reload} class="w-full text-[10px] text-zinc-500 hover:text-zinc-200 flex items-center gap-1.5 px-1 py-1 md:py-0">
            <${RefreshCw} className="w-3 h-3" strokeWidth=${1.5} /> refresh
          </button>
          <button onClick=${onLogout} class="w-full text-[10px] text-zinc-500 hover:text-zinc-200 flex items-center gap-1.5 px-1 py-1 md:py-0">
            <${LogOut} className="w-3 h-3" strokeWidth=${1.5} /> sign out
          </button>
          <div class="text-[9px] text-zinc-600 tracking-wider mt-2">${BUILD}</div>
        </div>
      </aside>

      <!-- main — the only thing that scrolls -->
      <main class="flex-1 min-w-0 grid-bg h-screen overflow-y-auto">
        <div class="px-2 md:px-4 h-11 flex items-center border-b border-zinc-800 gap-2 sticky top-0 z-30 bg-zinc-950/95 backdrop-blur-sm">
          <button onClick=${() => setNavOpen(true)} aria-label="Open navigation"
            class="md:hidden -ml-1 w-9 h-9 shrink-0 inline-flex items-center justify-center text-zinc-400 hover:text-zinc-100">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="3" x2="21" y1="6" y2="6" /><line x1="3" x2="21" y1="12" y2="12" /><line x1="3" x2="21" y1="18" y2="18" />
            </svg>
          </button>
          <span class="text-zinc-500 hidden sm:inline">$</span>
          <span class="text-[13px] sm:text-sm text-zinc-200 truncate min-w-0">pt ${tab}${activeSub ? ` ${activeSub}` : ''}</span>
          <span class="text-[10px] text-zinc-600 caret hidden sm:inline"></span>
          <div class="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
            <${Frame} className="inline-flex overflow-hidden" role="group" aria-label="Color theme">
              ${[['light', Sun], ['system', Monitor], ['dark', Moon]].map(([m, Icon]) => html`
                <button key=${m} onClick=${() => onSetTheme(m)} title=${'Theme: ' + m} aria-label=${'Theme: ' + m} aria-pressed=${theme === m}
                  class=${'px-1.5 py-1 transition-colors ' + (theme === m ? 'bg-violet-600 text-white' : 'text-zinc-500 hover:text-zinc-200')}>
                  <${Icon} className="w-3.5 h-3.5" strokeWidth=${1.5} />
                </button>`)}
            <//>
            ${identity?.email && html`
              <span key="identity-label" class="text-[11px] text-zinc-500 hidden xl:inline">signed in as</span>
              <span key="identity-email" class="text-[11px] text-zinc-200 tabular-nums hidden lg:inline max-w-[220px] truncate" title=${identity.email}>${identity.email}</span>
            `}
            <button onClick=${onLogout} title="sign out" aria-label="sign out"
              class="text-[11px] text-zinc-300 hover:text-red-300 border border-zinc-800 hover:border-red-500/40 px-2 py-1 flex items-center gap-1.5 transition">
              <${LogOut} className="w-3 h-3" strokeWidth=${1.5} /><span class="hidden sm:inline">sign out</span>
            </button>
          </div>
        </div>

        <${CapacityAlertBar} token=${token} onOpen=${() => navigate('overview')} />

        <!-- Sub-tabs below md. They live in the drawer too, but a drawer
             round-trip per sub-tab is not a workable way to move between
             'billing' and 'credits'; this strip is thumb-reachable and scrolls
             sideways when the labels overrun the width. -->
        ${subs.length > 0 && html`
          <div class="md:hidden tabs-scroll flex items-stretch gap-1 px-2 py-1.5 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur-sm sticky top-11 z-20">
            ${subs.map((s) => html`
              <button key=${s.id} onClick=${() => navigate(tab, s.id)}
                class=${'px-2.5 py-1.5 text-[11px] whitespace-nowrap shrink-0 border transition-colors '
                  + (activeSub === s.id ? 'border-brand-500 text-brand-400 bg-brand-500/10' : 'border-zinc-800 text-zinc-500')}>
                ${s.label}
              </button>`)}
          </div>`}

        <div class="p-2 sm:p-3">
          ${needsHosts && !!data?.unavailableRegions?.length && html`<div role="status" class="mb-3 border border-amber-700 p-3 text-xs text-amber-400">
            Regional inventory incomplete: ${data.unavailableRegions.map(r => r.region + ' (' + r.error + ')').join(', ')}. Showing responding regions.
          </div>`}
          ${err && data && needsHosts && html`<div role="alert" class="mb-3 text-xs text-amber-400">Inventory refresh failed: ${err}. Showing the last response.</div>`}
          ${Body()}
        </div>
      </main>

      ${shellTarget && html`<${TerminalModal} sandbox=${shellTarget} token=${token} onClose=${() => setShellTarget(null)} />`}
      ${showNewSbx && (templateList.data
        ? html`<${NewSandboxModal} token=${token} templates=${templateList.data.templates} onClose=${() => setShowNewSbx(false)} onCreated=${reload} />`
        : html`<${Modal} title="new compute unit" onClose=${() => setShowNewSbx(false)}>
            ${templateList.err ? html`<div role="alert" class="text-xs text-red-400">${templateList.err}</div><${Btn} onClick=${templateList.reload}>retry<//>` : html`<div class="text-xs text-zinc-500"><${Spinner} /> loading templates…</div>`}
          <//>`)}
      ${showNewTpl && html`<${NewTemplateModal} token=${token} onClose=${() => setShowNewTpl(false)} onCreated=${reload} />`}
      ${showAddHost && html`<${NewHostModal} token=${token} onClose=${() => setShowAddHost(false)} onMinted=${() => { setShowAddHost(false); reload(); }} />`}
      ${showAddCache && html`<${NewCacheNodeModal} token=${token} onClose=${() => setShowAddCache(false)} onMinted=${() => { setShowAddCache(false); reload(); }} />`}
      ${showScaleway && html`<${ScalewayProvisionModal} token=${token} onClose=${() => setShowScaleway(false)} />`}
    </div>`;
};

// ── ROOT ─────────────────────────────────────────────────────────────────
// Probe /internal/admin/regions.json with cookie only. 200 → signed in as
// admin → render Shell. 403 → signed in but not admin → Login with hint.
// 401 / network err → Login.
const App = () => {
  const [authed, setAuthed] = useState(false);
  const [validating, setValidating] = useState(true);
  const [hint, setHint] = useState('');
  // Theme: 'light' | 'system' | 'dark'. First-time default = 'system' (new-user
  // order system → dark → light: follow the OS; if the OS preference can't be
  // read, fall back to dark, never light). A stored pt-theme always wins.
  //
  // State starts at the SSR-stable defaults ('system' + assume-dark) so the
  // server pass and the first client (hydration) render agree. Reading
  // localStorage/matchMedia in the useState initializer would diverge from the
  // server's render and corrupt hydration (it froze the toggle's DOM state).
  // A mount effect then reads the stored preference + live OS setting; the authed
  // shell is gated behind the async admin-probe, so the theme resolves before it
  // paints (no real-world flash).
  const [theme, setThemeState] = useState('system');
  const [systemDark, setSystemDark] = useState(true);
  useEffect(() => {
    try {
      const stored = localStorage.getItem('pt-theme');
      if (stored === 'light' || stored === 'dark' || stored === 'system') setThemeState(stored);
    } catch {}
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(mq.matches);
    const onChange = (e) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const setTheme = (mode) => {
    setThemeState(mode);
    try { localStorage.setItem('pt-theme', mode); } catch {}
  };
  const resolvedTheme = theme === 'light' ? 'light' : theme === 'dark' ? 'dark' : (systemDark ? 'dark' : 'light');
  // Keep the pre-paint boot class (set by the layout script) in sync with the
  // live theme so the body never flashes dark on refresh; removed on unmount.
  // Only while probing or signed in: the sign-in card is dark-only (bg-[#0a0a0a]),
  // and html.pt-boot-light flips the zinc ramp under it. On prod a light-scheme
  // visitor got a white page and the wordmark at #1f1f23 on #0a0a0a (1.2:1).
  // The dashboard gates the same class the same way (sessionAuthed !== false).
  useEffect(() => {
    try { document.documentElement.classList.toggle('pt-boot-light', resolvedTheme === 'light' && (validating || authed)); } catch {}
    return () => { try { document.documentElement.classList.remove('pt-boot-light'); } catch {} };
  }, [resolvedTheme, validating, authed]);
  useEffect(() => {
    (async () => {
      // The auth probe only needs the admin gate's verdict (401 / 403 / 200), so
      // it asks the cheapest route behind it. It used to fetch the full
      // overview.json, which Shell then fetched AGAIN (?regions=all) before
      // painting anything: two copies of the panel's heaviest read in series
      // on every cold load (prod 2026-10-15: overview.json p50 2.1 s, p90 12 s).
      const r = await apiFetch('/internal/admin/regions.json', '').catch(() => null);
      if (r && r.ok) { setAuthed(true); setValidating(false); return; }
      if (r && r.status === 403) setHint('Signed in, but this account is not a platform admin.');
      setValidating(false);
    })();
  }, []);
  const logout = async () => {
    try { await fetch(API_BASE + '/api/auth/sign-out', { method: 'POST', credentials: 'include' }); } catch {}
    setAuthed(false);
  };
  if (validating) return html`<div class="min-h-screen flex items-center justify-center text-zinc-500"><${Spinner} /></div>`;
  if (!authed) return html`<${Login} hint=${hint} />`;
  // Light theme is scoped to the authed app (toggle lives in the header); the
  // sign-in + loading screens stay dark. DialogHost sits inside the scope so its
  // uiConfirm/uiAlert dialogs match the current theme.
  return React.createElement(ChartThemeCtx.Provider, { value: resolvedTheme }, html`<div class=${resolvedTheme === 'light' ? 'pt-light' : ''}>
    <${Shell} key="shell" token=${COOKIE_SENTINEL} onLogout=${logout} theme=${theme} onSetTheme=${setTheme} />
    <${DialogHost} key="dialogs" />
  </div>`);
};


export default App;
