// @ts-nocheck — verbatim port of apps/web/dashboard.html (~3400 LOC of
// untyped React.createElement). Strict types come in the redesign pass.
'use client';

// Dashboard — 1:1 port of apps/web/dashboard.html. All app logic is the
// original client-side React (React.createElement style, no JSX) lifted
// verbatim. CDN ESM imports are rewritten to npm; the createRoot bootstrap
// is dropped because Next.js mounts the default-exported component.

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/exhaustive-deps, react/no-unescaped-entities, @next/next/no-html-link-for-pages */

import { PlatinumSelect } from '@/components/platinum-select';
import { ModelLogo, ModelLabel, InternalBadge } from '@/components/model-logo';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { useAnchoredDialog } from '@/components/use-anchored-dialog';
import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { SpawnSandboxModal } from '@/components/spawn-sandbox-modal';
import { DatePicker } from '@/components/date-picker';
import { ToastHost } from '@/components/toast-host';
import { toast } from '@/lib/toast';
import PtLogo from '@/components/pt-logo';
import { PaneTabs } from '@/components/pane-tabs';
import { useIsMobile } from '@/lib/use-is-mobile';
import { stateBadgeClass, stateDotColour } from '@/lib/sandbox-state';
import { browserWebSocketOrigin } from '@/lib/runtime-origin';
import { OrganizationTab } from './OrganizationTab';
import { AppsTab } from './AppsTab';
import { BrowsersTab } from './BrowsersTab';   // EXPERIMENTAL browsers — gated on me.features.browsersEnabled
import { RunnersTab, RunnersNav } from './RunnersTab';     // gated on me.features.runnersEnabled (runners.enabled + a runner GitHub App)
import { WorkersTab, CellLogs, detailTabs, resolveDetailTab } from './WorkersTab';
import { activePromoCredit } from '@/lib/promo-credit';
import { fullName } from '@/lib/person-name';
import { storedRefCode } from '@/lib/referral';
import { ReferralsTab } from './ReferralsTab';
import { SandboxVolumes, VolumesTab } from './VolumesTab';   // persistent volumes — gated on me.features.volumes   // the folder a cell boots from — active version and the cells to restart   // EXPERIMENTAL apps — gated on me.features.appsEnabled (removable with the feature)
import { Avatar } from './Avatar';
import LaunchPane from './_launch/launch-pane';
import { Button as UiButton } from '@/components/ui/button';
import { GoogleIcon } from '@/components/icons/google';
import { Field as UiField, Input as UiInput, InputGroup as UiInputGroup } from '@/components/ui/field';
import { Eye, EyeOff } from 'lucide-react';
import '@/components/ui/ui.css';
import './login.css';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';

const h = React.createElement as any;
// Where an email-verification link returns: absolute and fragment-free (the
// relative-callback allowlist has no '#'; see useVerificationMail below).
// Sent here from another page (?next=, e.g. a promo claim page at /<code>): the
// verification link returns THERE, flagged ?verified=1, so the visitor lands on
// the step they were on instead of the dashboard tab that sent the mail.
const verifyReturnUrl = (tab = 'billing') => {
  const next = safeNext();
  if (next) return `${location.origin}${next}${next.includes('?') ? '&' : '?'}verified=1`;
  return `${location.origin}/dashboard?verified=1&tab=${tab}`;
};
// Fired on window when the org's balance changes in this tab (a redeemed promo),
// so the out-of-credits banner re-reads it instead of waiting for its poll.
const BALANCE_CHANGED = 'pt:balance-changed';

// ── skeleton loading blocks — dimension-matched placeholders so screens SETTLE
// instead of "load and jump". CSS primitives live in globals.css (.skeleton /
// .skel-line / .skel-badge / .skel-btn / .skel-value / .skel-chart / .fade-in).
// Golden rule: keep the real <thead>/search/pager rendered; only the <tbody>
// swaps loading→skeleton→data, so the header never shifts.
const SkelLine = (w, style) => h('span', {
  className: 'skeleton skel-line',
  style: { width: typeof w === 'number' ? w + 'px' : w, ...(style || {}) },
});
const SkelBadge = (w = 34) => h('span', { className: 'skeleton skel-badge', style: { width: w + 'px' } });
const SkelBtns = (n = 2) => h('span', { className: 'inline-flex' },
  ...Array.from({ length: n }, (_, i) => h('span', { key: i, className: 'skeleton skel-btn' })));
// SkelRows(cols, n): n skeleton <tr> mirroring a .data-table row. cols is an
// array of { w?, type?: 'line'|'badge'|'btns', n?, num?, cls? } — one per column.
// Row height == a loaded row because the <td> keeps its .data-table padding and
// a .skel-line is text-height. colSpan is implicit in cols.length.
const SkelRows = (cols, n = 8) =>
  Array.from({ length: n }, (_, r) =>
    h('tr', { key: 'sk' + r, className: 'fade-in' },
      ...cols.map((c, i) => h('td', { key: i, className: (c.cls || '') + (c.num ? ' text-right' : '') },
        c.type === 'badge' ? SkelBadge(c.w || 34)
        : c.type === 'btns' ? SkelBtns(c.n || 2)
        : h('span', { className: 'inline-flex', style: c.num ? { width: '100%', justifyContent: 'flex-end' } : null }, SkelLine(c.w || 100)),
      ))));
const SkelStat = (labelW = 90, valueW = 130) => h('div', { className: 'fade-in' },
  SkelLine(labelW, { height: '0.6rem', marginBottom: '0.5rem', opacity: 0.7 }),
  h('span', { className: 'skeleton skel-value block', style: { width: valueW + 'px' } }));
const SkelCard = () => h('div', { className: 'frame p-3 flex items-center justify-between fade-in' },
  h('div', { className: 'space-y-2' }, SkelLine(160), SkelLine(220, { opacity: 0.7 })),
  SkelBtns(2));
const SkelChart = (height = 240) => h('div', { className: 'skeleton skel-chart fade-in', style: { height: height + 'px', width: '100%' } });
// Remember each table's last row count (localStorage) so its loading skeleton
// shows ~the number of rows the data will fill — the loading→loaded swap then
// doesn't settle by a row or two, with no empty-space reservation. rowMemo reads
// the remembered count (clamped 1..24, default on first load); remRows(key, n, x)
// records n during the loaded render and returns x so it can wrap the .map().
const rowMemo = (key, def = 6) => { try { const n = parseInt(localStorage.getItem('pt-r-' + key)); return n > 0 ? Math.min(24, n) : def; } catch { return def; } };
const remRows = (key, n, ret) => { try { if (n >= 0) localStorage.setItem('pt-r-' + key, String(Math.max(1, Math.min(24, n)))); } catch {} return ret; };

// Chart palette flips with the resolved theme. recharts takes color *props*,
// not utility classes, so the .pt-light CSS ramp can't reach it — App provides
// the resolved theme via context and each chart reads it, so a theme toggle
// recolors the charts reactively.
const ChartThemeCtx = React.createContext('dark');
const chartTheme = (t) => t === 'light'
  ? { grid: '#e4e4e7', axis: '#52525b', ttBg: '#ffffff', ttBorder: '#e4e4e7', ttLabel: '#52525b', cursor: 'rgba(0,0,0,0.04)' }
  : { grid: '#27272a', axis: '#a1a1aa', ttBg: '#18181b', ttBorder: '#27272a', ttLabel: '#a1a1aa', cursor: 'rgba(255,255,255,0.05)' };


// Cookie-only auth. The legacy localStorage paste-token flow is gone — real
// users sign in with email + password (cookie); SDK / CLI use API keys
// minted under Account, never the dashboard. clearToken() stays as a no-op
// shim so we don't have to chase its references through the file.
const clearToken = () => { try { localStorage.removeItem('pt_org_token'); } catch {} };

const API = ''; // same-origin
// Closed-beta access requests from the sign-in screen.
const stateColour = stateBadgeClass;

// Volumes are on when the control plane has object storage and the org is not
// switched off. volV1Enabled is the same value under the name a control plane
// served before `volumes`.
const volumesOn = (me) => !!(me?.features?.volumes ?? me?.features?.volV1Enabled);

function fmtBytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
  if (n < 1024 ** 3) return (n / 1024 / 1024).toFixed(1) + ' MiB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
}
// "How long ago". A date still ahead reads 0s ago: use fmtLedgerWhen for those.
function fmtDate(d) {
  if (!d) return '';
  const t = new Date(d);
  const now = Date.now();
  // Floor at 0. A timestamp can legitimately land in the future: last_used_at
  // is stamped by the HOST that leased the credential, and a host clock a few
  // seconds ahead of the viewer's browser would otherwise render "-4s ago".
  const dt = Math.max(0, (now - t) / 1000);
  if (dt < 60)  return Math.floor(dt) + 's ago';
  if (dt < 3600) return Math.floor(dt/60) + 'm ago';
  if (dt < 86400) return Math.floor(dt/3600) + 'h ago';
  return Math.floor(dt/86400) + 'd ago';
}

// ── shared pager ────────────────────────────────────────────────
// Renders prev/next + "showing X–Y of Z" + a page-size dropdown. Consumed by
// every paginated list. State (offset, limit) lives in the parent.
function Pager({ total, offset, limit, has_more, onOffset, onLimit, sizes = [25, 50, 100, 200] }) {
  const start = total === 0 ? 0 : offset + 1;
  const end   = Math.min(offset + limit, total);
  const page  = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  const prev = () => onOffset(Math.max(0, offset - limit));
  const next = () => has_more && onOffset(offset + limit);
  return h('div', { className: 'flex items-center justify-between gap-3 mt-3 text-[12px]' },
    h('div', { className: 'text-zinc-500 tabular-nums' },
      total === 0 ? 'no rows' : `${start.toLocaleString()}–${end.toLocaleString()} of ${total.toLocaleString()}`,
    ),
    h('div', { className: 'flex items-center gap-3' },
      h('div', { className: 'text-zinc-600' }, 'page size'),
      h(PlatinumSelect, {
        'aria-label': 'Rows per page', value: limit, onChange: e => onLimit(parseInt(e.target.value)),
        className: 'frame bg-black px-1.5 py-0.5 text-[12px]',
      }, sizes.map(s => h('option', { key: s, value: s }, s))),
      h('div', { className: 'text-zinc-600 tabular-nums ml-3' }, `page ${page} / ${pages}`),
      h('button', {
        onClick: prev, disabled: offset === 0,
        className: 'frame frame-hover px-2.5 py-1 text-[12px] disabled:opacity-30 disabled:cursor-default',
      }, '‹ prev'),
      h('button', {
        onClick: next, disabled: !has_more,
        className: 'frame frame-hover px-2.5 py-1 text-[12px] disabled:opacity-30 disabled:cursor-default',
      }, 'next ›'),
    ),
  );
}

// Debounce hook — for search inputs so we don't fire a request per keystroke.
function useDebounced(value, ms = 300) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

// ── sortable table ──────────────────────────────────────────────
// Click a SortTh once → desc, again → asc, again → off (back to page order).
// Sort is applied client-side to the current page only — server-side pagination
// is preserved. Per-column getters let you sort by computed values without
// flattening the row first.
function useSorted(rows, defaultKey = null, defaultDir = null) {
  const [sort, setSort] = useState({ key: defaultKey, dir: defaultDir });
  const onSort = useCallback((key) => {
    setSort(s => {
      if (s.key !== key) return { key, dir: 'desc' };
      if (s.dir === 'desc') return { key, dir: 'asc' };
      return { key: null, dir: null }; // third click clears
    });
  }, []);
  const sorted = useMemo(() => {
    if (!sort.key || !sort.dir) return rows;
    const cp = rows.slice();
    cp.sort((a, b) => {
      const va = typeof sort.key === 'function' ? sort.key(a) : a?.[sort.key];
      const vb = typeof sort.key === 'function' ? sort.key(b) : b?.[sort.key];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return va - vb;
      return String(va).localeCompare(String(vb), undefined, { numeric: true });
    });
    if (sort.dir === 'desc') cp.reverse();
    return cp;
  }, [rows, sort.key, sort.dir]);
  return { sorted, sort, onSort };
}

function SortTh({ sort, onSort, k, label, align = 'left', className = '' }) {
  const active = sort.key === k && sort.dir;
  const arrow  = active ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ' ';
  const cls = `text-${align} cursor-pointer select-none hover:text-zinc-200 ${active ? 'text-zinc-300' : ''} ${className}`;
  return h('th', { className: cls, onClick: () => onSort(k), title: 'click to sort' },
    label,
    h('span', { className: `text-zinc-600 ${active ? 'text-brand-400' : ''}` }, arrow),
  );
}

// Client-side pagination. Slices an already-sorted list to the current page.
// `resetKey` (e.g. the active sort) snaps back to page 1 when it changes so a
// re-sort doesn't strand you on a now-empty page. Page is clamped to range.
function usePaged(rows, defaultSize = 25, resetKey = null) {
  const [size, setSizeRaw] = useState(defaultSize);
  const [page, setPage] = useState(1);
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const cur = Math.min(page, pages);
  useEffect(() => { setPage(1); }, [resetKey, size]);
  const slice = useMemo(() => rows.slice((cur - 1) * size, cur * size), [rows, cur, size]);
  return { slice, page: cur, pages, total, size, setSize: setSizeRaw, setPage };
}

function TablePager({ page, pages, total, size, setSize, setPage, noun = 'item', nounPlural = null }) {
  if (total <= 10) return null; // no chrome when everything fits on the smallest page
  const label = total === 1 ? noun : (nounPlural || noun + 's');
  const nav = (glyph, to, disabled) => h('button', {
    onClick: () => !disabled && setPage(to), disabled, title: `page ${to}`,
    className: 'icon-btn !w-7 !h-7 ' + (disabled ? 'opacity-30 pointer-events-none' : ''),
  }, glyph);
  return h('div', { className: 'flex flex-wrap items-center gap-x-4 gap-y-2 mt-3 text-[12px] text-zinc-500' },
    h('div', { className: 'flex items-center gap-3' },
      h(PlatinumSelect, {
        'aria-label': 'Rows per page', value: size, onChange: e => setSize(Number(e.target.value)),
        className: 'input text-[12px]',
        style: { width: 'auto', height: '28px', lineHeight: '26px', paddingTop: 0, paddingBottom: 0 },
      }, [10, 25, 50, 100].map(n => h('option', { key: n, value: n }, `${n} / page`))),
      h('span', { className: 'tabular-nums whitespace-nowrap' }, `${total.toLocaleString()} ${label}`),
    ),
    h('div', { className: 'flex items-center gap-2 ml-auto' },
      h('span', { className: 'tabular-nums whitespace-nowrap' }, `Page ${page} of ${pages}`),
      h('div', { className: 'flex items-center gap-0.5' },
        nav('«', 1, page <= 1),
        nav('‹', page - 1, page <= 1),
        nav('›', page + 1, page >= pages),
        nav('»', pages, page >= pages),
      ),
    ),
  );
}

// ── reusable bits ──────────────────────────────────────────────────
const SearchIcon = () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
  h('circle', { cx: 11, cy: 11, r: 7 }),
  h('path', { d: 'm21 21-4.3-4.3' }),
);
function SearchInput({ value, onChange, placeholder, className = '', onKeyDown, disabled = false }) {
  return h('div', { className: `search-wrap ${className}` + (disabled ? ' opacity-45' : '') },
    h(SearchIcon),
    h('input', {
      value, onChange: e => onChange(e.target.value), placeholder, className: 'input',
      onKeyDown, disabled,
      ...(disabled ? { style: { cursor: 'not-allowed' } } : {}),
    }),
  );
}
function Modal({ title, subtitle, onClose, children, footer, wide = false }) {
  // Document-level Escape — the previous onKeyDown on the div needed focus
  // (which the div didn't have, so Escape silently did nothing).
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  // PORTALLED TO <body>, and that is load-bearing rather than tidiness.
  //
  // `position: fixed` resolves against the nearest ancestor that establishes a
  // containing block — any transform, filter, backdrop-filter, perspective,
  // contain, or will-change among them. The sidebar <aside> carries
  // `transition-transform … will-change-transform` (it slides on mobile), so a
  // Modal rendered from the org switcher inside it was positioned against the
  // SIDEBAR, not the viewport: `inset-0` meant the sidebar's box, and "Create
  // organization" came out as a cramped ~200px column overlapping the nav
  // instead of a centred dialog.
  //
  // Portalling makes that impossible for every caller, not just this one — the
  // next modal opened from inside any transformed subtree cannot regress it.
  const body = typeof document !== 'undefined' ? document.body : null;
  const shellRef = useRef(null);
  useAnchoredDialog(shellRef);
  const overlay = h('div', {
    // z-[70] sits ABOVE the drawer (.drawer-backdrop z-60 / .drawer-panel z-61 in
    // globals.css). A confirm() opened from INSIDE the drawer (Snapshots delete/
    // restore, Ports revoke, Settings delete) goes through this Modal. At the old
    // z-50 it rendered behind the drawer: invisible, unclickable, so clicking the
    // action silently did nothing ("delete isn't working"). Keep it above the drawer.
    className: 'fixed inset-0 z-[70] bg-black/80 flex items-center justify-center p-6',
    // Close ONLY when the backdrop itself is clicked — not when a click bubbles
    // up from inside. stopPropagation on the shell isn't enough: a footer button
    // that unmounts itself (e.g. the wizard's "continue →" calling setStep) drops
    // React's synthetic bubble, leaking the click to here and closing the modal.
    onClick: e => { if (e.target === e.currentTarget) onClose?.(); },
  },
    h('div', {
      ref: shellRef,
      onClick: e => e.stopPropagation(),
      className: 'modal-shell',
      style: wide ? { maxWidth: '900px' } : {},
    },
      h('div', { className: 'modal-head' },
        h('div', null,
          h('div', { className: 'text-zinc-100 text-[15px]' }, title),
          subtitle && h('div', { className: 'text-zinc-500 text-[12px] mt-0.5' }, subtitle),
        ),
        h('button', { onClick: onClose, className: 'drawer-x', 'aria-label': 'close' }, '×'),
      ),
      h('div', { className: 'modal-body' }, children),
      footer && h('div', { className: 'modal-foot' }, footer),
    ),
  );
  return body ? createPortal(overlay, body) : overlay;
}
// Right-side sliding drawer — the standard surface for create/edit flows.
// Slides in on the iOS/Vaul sheet curve (see .drawer-* in globals.css). The enter
// is entirely CSS's; this handles the exit (slide out, THEN unmount) so the parent
// just mounts/unmounts <Drawer> on an `open` flag; `onClose` fires after the
// slide-out finishes. Esc + backdrop-click close; body scroll locked while open.
function Drawer({ title, subtitle, onClose, children, footer, width, flush, actions }) {
  // Only the EXIT is state-driven. A mounted panel is already in its open
  // position (see .drawer-panel in globals.css) and animates itself in, so
  // nothing about reaching the drawer depends on a frame being scheduled.
  const [closing, setClosing] = useState(false);
  const closed = useRef(false);
  const close = useCallback(() => {
    if (closed.current) return;
    closed.current = true;
    setClosing(true);
    setTimeout(() => onClose?.(), 480);   // matches the .drawer-* transition
  }, [onClose]);
  useEffect(() => {
    // Escape belongs to the topmost layer: with a Modal open over the drawer
    // (a confirm or preview), it closes the Modal only.
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.modal-shell')) close(); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [close]);
  return h(React.Fragment, null,
    h('div', { className: `drawer-backdrop ${closing ? 'drawer-out' : ''}`, onClick: close }),
    h('div', {
      className: `drawer-panel ${closing ? 'drawer-out' : ''}`,
      style: width ? { maxWidth: width } : {},
      role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : undefined,
    },
      h('div', { className: 'drawer-head' },
        h('div', null,
          h('div', { className: 'text-zinc-100 text-[16px] font-medium' }, title),
          subtitle && h('div', { className: 'text-zinc-500 text-[12px] mt-0.5' }, subtitle),
        ),
        // actions: optional icon buttons that sit left of the close button
        actions ? h('div', { className: 'flex items-center gap-1' }, actions,
          h('button', { onClick: close, className: 'drawer-x', 'aria-label': 'close' }, '×'))
          : h('button', { onClick: close, className: 'drawer-x', 'aria-label': 'close' }, '×'),
      ),
      h('div', { className: flush ? 'drawer-body-flush' : 'drawer-body' }, children),
      footer && h('div', { className: 'drawer-foot' }, footer),
    ),
  );
}
// ── Reusable design-system primitives ────────────────────────────────────
// Compose these — don't hand-roll one-off controls. Used across drawers/modals.
// (Segmented already exists above — reuse it: options [{ key, label }].)

// Labeled form field with optional hint. Wraps any control (input, Segmented…).
function Field({ label, hint, children, className = '' }) {
  return h('div', { className: `mb-5 ${className}` },
    label && h('label', { className: 'block text-[13px] text-zinc-300 mb-2' }, label),
    children,
    hint && h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, hint),
  );
}

// Inline callout. tone: 'info' | 'warn' | 'success'.
function Callout({ tone = 'info', title, children }) {
  const T = {
    info:    { fg: '#93c5fd', bd: 'rgba(59,130,246,.35)', bg: 'rgba(37,99,235,.08)', icon: 'ⓘ' },
    warn:    { fg: '#fcd34d', bd: 'rgba(245,158,11,.35)', bg: 'rgba(217,119,6,.08)', icon: '⚠' },
    success: { fg: '#6ee7b7', bd: 'rgba(16,185,129,.35)', bg: 'rgba(5,150,105,.08)', icon: '✓' },
  }[tone] || {};
  return h('div', { className: 'frame p-3', style: { background: T.bg, borderColor: T.bd } },
    h('div', { className: 'flex items-start gap-2.5' },
      h('span', { style: { color: T.fg }, className: 'text-[13px] leading-5 shrink-0' }, T.icon),
      h('div', { className: 'min-w-0' },
        title && h('div', { className: 'text-[13px] mb-0.5', style: { color: T.fg } }, title),
        h('div', { className: 'text-[12px] text-zinc-400 leading-relaxed' }, children),
      ),
    ),
  );
}

// Small status/label pill. tone: 'neutral' | 'red' | 'amber' | 'green' | 'blue'.
function Badge({ tone = 'neutral', children, title }) {
  const T = {
    neutral: 'text-zinc-400 border-zinc-700',
    red:     'text-red-300 border-red-900',
    amber:   'text-amber-300 border-amber-900',
    green:   'text-emerald-300 border-emerald-900',
    blue:    'text-blue-300 border-blue-900',
  }[tone] || '';
  return h('span', { title, className: `inline-flex items-center px-1.5 py-0.5 text-[10px] tracking-wide border ${T}` }, children);
}

async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// ── confirm modal ─────────────────────────────────────────────────
// Drop-in replacement for window.confirm() — returns a Promise<boolean>.
// Native confirm() is jarring (system-default styling, blocks every event
// loop, looks unstyled). This uses our Modal infra + supports a "danger"
// variant for destructive actions (red Confirm button) plus an optional
// "type the resource name to confirm" guard for high-stakes deletes.
//
// Usage:
//   if (!await confirm({ title: 'Delete sandbox?', danger: true })) return;
//   if (!await confirm({ title: 'Drop database?', body: 'Type DROP to confirm',
//                        confirmWord: 'DROP', danger: true })) return;
//   // In-modal action: the modal runs it on confirm and STAYS OPEN on failure,
//   // rendering the error inline (a transient banner outside the modal gets
//   // wiped by list polls within seconds — unreadable). Resolves true only
//   // after the action succeeds.
//   await confirm({ title: 'Delete?', danger: true, action: () => api.del(url) });
const _confirmSubs = new Set();
let _confirmSeq = 0;
function confirm(opts) {
  // Accept a string shorthand: confirm("Delete?")
  if (typeof opts === 'string') opts = { title: opts };
  return new Promise((resolve) => {
    const id = ++_confirmSeq;
    _confirmSubs.forEach(fn => fn({ type: 'open', id, opts, resolve }));
  });
}
function ConfirmHost() {
  const [active, setActive] = useState(null);   // {id, opts, resolve}
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);          // opts.action in flight
  const [actionErr, setActionErr] = useState('');   // opts.action failure, shown in-modal
  useEffect(() => {
    const sub = (e) => {
      // For a free-text prompt (opts.input), seed the field with its default so
      // the user edits in place; otherwise start empty (confirmWord path).
      if (e.type === 'open') { setTyped(e.opts?.input?.defaultValue ?? ''); setBusy(false); setActionErr(''); setActive(e); }
    };
    _confirmSubs.add(sub);
    return () => { _confirmSubs.delete(sub); };
  }, []);
  if (!active) return null;
  const { opts, resolve } = active;
  // Free-text prompt mode: opts.input = { label, placeholder, defaultValue,
  // validate(value)=>errorString|null }. The confirm button is gated on the
  // validator passing, and the trimmed value is passed to opts.action / resolve.
  const inputErr = opts.input?.validate ? opts.input.validate(typed) : null;
  const inputOk  = !opts.input || !inputErr;
  // Case-insensitive: the label is styled `uppercase`, so users naturally type
  // the word as DISPLAYED — a lowercase resource name then never matched and
  // the confirm button sat silently disabled (no request ever fired).
  const wordOk = !opts.confirmWord || typed.trim().toLowerCase() === String(opts.confirmWord).toLowerCase();
  const close = (val) => { setActive(null); resolve(val); };
  const danger = !!opts.danger;
  // No action → classic confirm: resolve immediately. With action → run it
  // while the modal is up; failure keeps the modal open with the error inline
  // so the user can actually read it (and retry or cancel).
  const onConfirm = async () => {
    // Pass the trimmed input value (if any) to the action / resolution so a
    // prompt can return what the user typed.
    const val = opts.input ? typed.trim() : undefined;
    if (!opts.action) return close(opts.input ? val : true);
    setBusy(true); setActionErr('');
    try { await opts.action(val); close(opts.input ? val : true); }
    catch (e) { setActionErr(String(e?.message || e)); setBusy(false); }
  };
  return h(Modal, {
    title: opts.title || 'Confirm',
    subtitle: opts.subtitle,
    onClose: () => { if (!busy) close(false); },
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-ghost', disabled: busy, onClick: () => close(false) }, opts.cancelLabel || 'Cancel'),
      h('button', {
        className: danger ? 'btn-danger' : 'btn-primary',
        disabled: !wordOk || !inputOk || busy,
        onClick: onConfirm,
      }, h(BusyLabel, { busy: busy, idle: opts.confirmLabel || (danger ? 'Delete' : 'Confirm'), working: '…' })),
    ),
  },
    opts.body && h('div', { className: 'text-[13px] text-zinc-300 whitespace-pre-line' }, opts.body),
    opts.input && h('div', { className: 'mt-4 flex flex-col gap-1' },
      opts.input.label && h('span', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, opts.input.label),
      opts.input.options
        ? h(PlatinumSelect, {
            autoFocus: true,
            value: typed,
            onChange: e => setTyped(e.target.value),
            className: 'input',
          }, opts.input.options.map(option => h('option', {
            key: option.value,
            value: option.value,
            disabled: !!option.disabled,
          }, option.label)))
        : h('input', {
            autoFocus: true,
            value: typed,
            placeholder: opts.input.placeholder,
            maxLength: opts.input.maxLength,
            onChange: e => setTyped(e.target.value),
            // opts.input.selection = [start, end]: preselect part of the default
            // (a rename selects the name, not the folder or the extension).
            onFocus: opts.input.selection ? e => { try { e.target.setSelectionRange(...opts.input.selection); } catch {} } : undefined,
            onKeyDown: e => { if (e.key === 'Enter' && inputOk && !busy) onConfirm(); },
            className: 'input',
          }),
      // An empty field keeps the button disabled but is not an error yet:
      // nobody has typed anything to be wrong about.
      inputErr && typed !== '' && h('span', { className: 'text-[11px] text-red-400' }, inputErr),
      opts.input.hint && (!inputErr || typed === '') && h('span', { className: 'text-[11px] text-zinc-600' }, opts.input.hint),
    ),
    opts.confirmWord && h('div', { className: 'mt-4 flex flex-col gap-1' },
      h('span', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' },
        // normal-case: show the word VERBATIM — the parent span is `uppercase`,
        // which displayed lowercase names as caps and misled the user's typing.
        'Type ', h('code', { className: 'text-zinc-300 normal-case' }, opts.confirmWord), ' to confirm'),
      h('input', {
        autoFocus: true,
        value: typed, onChange: e => setTyped(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter' && wordOk && !busy) onConfirm(); },
        className: 'input',
      }),
    ),
    h(InlineError, { msg: actionErr, busy, className: 'mt-4 frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 whitespace-pre-line' }),
  );
}

function CopyButton({ value, label = 'copy' }) {
  const [hit, setHit] = useState(false);
  return h('button', {
    onClick: async () => { if (await copyToClipboard(value)) { setHit(true); setTimeout(() => setHit(false), 1200); } },
    className: 'btn-ghost text-[11px]',
    title: 'copy to clipboard',
  }, hit ? '✓ copied' : label);
}

// Public API URL the user's SDK / CLI should hit. Browser is on the apex
// (or a www subdomain); SDK uses api.<root>. Fallback to current origin
// when there's no clear "apex → api" mapping (dev boxes, localhost).
function publicApiUrl() {
  try {
    const u = new URL(window.location.href);
    if (u.hostname.startsWith('api.')) return u.origin;                            // already API
    if (u.hostname.startsWith('www.')) return u.origin.replace(/\/\/www\./, '//api.');
    // apex domain → prepend api.
    if (u.hostname.split('.').length >= 2 && !u.hostname.includes('localhost')) {
      return `${u.protocol}//api.${u.hostname}${u.port ? ':' + u.port : ''}`;
    }
    return u.origin;
  } catch { return ''; }
}

// Code block with a copy button on top-right. Used in onboarding panels —
// keeps the eye on the code, copy on hover/click.
function CodeBlock({ code, lang }) {
  return h('div', { className: 'relative' },
    h('div', { className: 'absolute top-2 right-2' }, h(CopyButton, { value: code, label: 'copy' })),
    h('pre', { className: 'frame bg-black text-[12px] text-zinc-200 px-3 py-2 overflow-x-auto whitespace-pre' },
      h('code', { 'data-lang': lang }, code)),
  );
}

// Inference tab: open models over an OpenAI-compatible API, one Platinum price
// per model, zero data retention on every request. The
// catalog is GET /v1/inference/models: every model this org may use, private
// ones it was granted included (marked Internal). Each shows its MAKER's logo
// (components/model-logo.tsx: DeepSeek, Z.ai, Kortix...), as the ids already
// name the maker; nothing here names an upstream vendor that serves it, a
// region or the failover chain — that is Platinum's business, not the
// caller's. Orgs without the inference override see the early-access state.

// Session handoff to the API Keys tab: open its create drawer with only the
// inference scope selected. One-shot; read and cleared by ApiKeys.
const KEY_PRESET = 'pt.apikeys.preset';

const fmtTokens = (n) => n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : `${Math.round(n / 1024)}k`;
// At least 2 decimals, up to 4 when the price needs them: $0.60, $0.003, $0.15.
const fmtPrice = (usd) => { const t = usd.toFixed(4).replace(/0+$/, ''); const d = t.split('.')[1] || ''; return '$' + (d.length < 2 ? usd.toFixed(2) : t); };
const fmtCost = (usd) => usd === 0 ? '$0' : usd < 0.01 ? '$' + usd.toFixed(6).replace(/0+$/, '') : '$' + usd.toFixed(2);

// Only an org whose `inference` override is false sees this: Inference is on
// for every org by default.
function InferenceOff() {
  return h('div', { className: 'max-w-3xl frame p-6' },
    h('div', { className: 'text-[18px] text-zinc-100 mb-2' }, 'Inference is turned off for this organization'),
    h('p', { className: 'text-[13px] text-zinc-400 leading-relaxed mb-4 max-w-xl' },
      'Contact us to turn it back on.'),
    h('a', { href: '/contact', className: 'btn-primary inline-block' }, 'Contact us'),
  );
}

const INFERENCE_402 = 'Add credits to use Inference.';

function Inference({ api, authedAt }) {
  const apiUrl = publicApiUrl();
  const [models, setModels] = useState(null);       // null = loading
  const [usage, setUsage] = useState(null);
  const [selected, setSelected] = useState('');
  const [example, setExample] = useState('py');     // py | ts | curl
  const [usageTick, setUsageTick] = useState(0);    // bumped after a playground run
  const [period, setPeriod] = useState(24 * 7);     // hours: 24 | 168 | 720
  const [account, setAccount] = useState(null);     // null = unknown or no billing access
  useEffect(() => {
    let live = true;
    api.get('/v1/billing/account', { quiet: true })
      .then(a => { if (live) setAccount(a); })
      .catch(() => {});
    return () => { live = false; };
  }, [authedAt, usageTick]);
  useEffect(() => {
    let live = true;
    api.get(`/v1/inference/usage?hours=${period}`, { quiet: true })
      .then(u => { if (live) setUsage(u); })
      .catch(() => { if (live) setUsage(x => x || { models: [], series: [], totals: null }); });
    return () => { live = false; };
  }, [authedAt, usageTick, period]);
  useEffect(() => {
    let live = true;
    api.get('/v1/inference/models', { quiet: true })
      .then(r => { if (!live) return; const named = (r?.data || []).filter(m => m.owned_by === 'platinum'); setModels(named); setSelected(s => s || named[0]?.id || ''); })
      .catch(() => { if (live) setModels([]); });
    return () => { live = false; };
  }, [authedAt]);

  const id = selected || 'deepseek-v4.1-flash';
  const t = usage?.totals || { requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  const modelOf = (mid) => models?.find(m => m.id === mid) || { id: mid };
  const nameOf = (mid) => modelOf(mid).name || mid;

  const py = `from openai import OpenAI

client = OpenAI(
    base_url="${apiUrl}/v1/inference",
    api_key="pt_live_...",  # a key with the "inference" scope
)
r = client.chat.completions.create(
    model="${id}",
    messages=[{"role": "user", "content": "Hello"}],
)
print(r.choices[0].message.content)`;
  const ts = `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${apiUrl}/v1/inference",
  apiKey: process.env.PT_API_KEY, // a key with the "inference" scope
});
const r = await client.chat.completions.create({
  model: "${id}",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(r.choices[0].message.content);`;
  const curl = `curl ${apiUrl}/v1/inference/chat/completions \\
  -H "Authorization: Bearer $PT_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${id}","messages":[{"role":"user","content":"Hello"}]}'`;
  const tab = (k, label) => h('button', {
    key: k, onClick: () => setExample(k),
    className: 'px-2 py-0.5 text-[11px] uppercase tracking-wider transition ' +
      (example === k ? 'text-zinc-100 border-b border-brand-500' : 'text-zinc-500 hover:text-zinc-300'),
  }, label);
  const createKey = () => {
    try { sessionStorage.setItem(KEY_PRESET, 'inference'); } catch {}
    window.location.hash = 'apikeys';
  };
  const modelSelect = models && models.length > 0 && h(PlatinumSelect, {
    value: id, onChange: e => setSelected(e.target.value), className: 'input', style: { width: 'auto' }, 'aria-label': 'Model',
  }, models.map(m => h('option', { key: m.id, value: m.id }, h(ModelLabel, { model: m }))));

  const periodBtn = (hrs, label) => h('button', {
    key: hrs, onClick: () => setPeriod(hrs),
    className: 'px-2 py-0.5 text-[11px] uppercase tracking-wider transition ' +
      (period === hrs ? 'text-zinc-100 border-b border-brand-500' : 'text-zinc-500 hover:text-zinc-300'),
  }, label);
  const n = (v) => usage ? v.toLocaleString() : null;
  return h('div', { className: 'max-w-5xl space-y-6' },
    // Usage at a glance
    h('div', null,
      h('div', { className: 'flex items-center justify-between gap-3 mb-2 flex-wrap' },
        h('div', { className: 'flex items-center gap-3' },
          h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, 'Usage'),
          account && h('div', { className: 'text-[12px] text-zinc-400' },
            'Credit balance ',
            h('span', { className: Number(account.balance_usd) <= 0 ? 'text-red-300' : 'text-zinc-200' }, '$' + Number(account.balance_usd || 0).toFixed(2)),
            ' · ', h('a', { href: '#billing', className: 'underline hover:text-zinc-200' }, 'Add credits'))),
        h('div', { className: 'flex items-center gap-1 border-b border-zinc-900' },
          periodBtn(24, '24h'), periodBtn(24 * 7, '7d'), periodBtn(24 * 30, '30d'))),
      h('div', { className: 'grid grid-cols-2 lg:grid-cols-5 gap-px bg-zinc-900 frame' },
        h(BillingStat, { label: 'Requests', value: n(t.requests) }),
        h(BillingStat, { label: 'Input tokens', value: n(t.input_tokens) }),
        h(BillingStat, { label: 'Cached tokens', value: n(t.cached_input_tokens) }),
        h(BillingStat, { label: 'Output tokens', value: n(t.output_tokens) }),
        h(BillingStat, { label: 'Cost', value: usage ? fmtCost(t.cost_usd) : null, tone: 'text-brand-400', className: 'col-span-2 lg:col-span-1' })),
      h(InferenceUsageChart, { usage }),
      usage?.models?.length > 0 && h('div', { className: 'frame mt-2 overflow-x-auto' },
        h('table', { className: 'data-table w-full text-[12px]' },
          h('thead', null, h('tr', null,
            h('th', null, 'Model'), h('th', { className: 'text-right' }, 'Requests'), h('th', { className: 'text-right hidden sm:table-cell' }, 'Input'),
            h('th', { className: 'text-right hidden sm:table-cell' }, 'Cached'), h('th', { className: 'text-right' }, 'Output'), h('th', { className: 'text-right' }, 'Cost'))),
          h('tbody', null, usage.models.map(u => h('tr', { key: u.model },
            h('td', { className: 'text-zinc-200' },
              h('span', { className: 'inline-flex items-center gap-2' }, h(ModelLogo, { model: modelOf(u.model), size: 16 }), nameOf(u.model))),
            h('td', { className: 'text-right tabular-nums' }, u.requests.toLocaleString()),
            h('td', { className: 'text-right tabular-nums hidden sm:table-cell' }, u.input_tokens.toLocaleString()),
            h('td', { className: 'text-right tabular-nums hidden sm:table-cell' }, u.cached_input_tokens.toLocaleString()),
            h('td', { className: 'text-right tabular-nums' }, u.output_tokens.toLocaleString()),
            h('td', { className: 'text-right tabular-nums text-zinc-200' }, fmtCost(u.cost_usd)))))))),
    // Models
    h('div', null,
      h('div', { className: 'flex items-baseline justify-between gap-3 mb-2 flex-wrap' },
        h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, 'Models'),
        h('div', { className: 'text-[11px] text-zinc-500' }, 'Zero data retention on every request · one price at all hours, per 1M tokens')),
      models == null
        ? h('div', { className: 'frame divide-y divide-zinc-900' }, [0, 1].map(i => h('div', { key: i, className: 'px-4 py-4 fade-in' }, SkelLine(i ? 180 : 240))))
        : models.length === 0
          ? h('div', { className: 'frame p-4 text-[13px] text-zinc-500' }, 'No models are available right now.')
          : h('div', { className: 'frame divide-y divide-zinc-900' }, models.map(m => h(InferenceModelRow, { key: m.id, m })))),
    // Quickstart
    h('div', { className: 'frame p-4' },
      h('div', { className: 'flex items-center justify-between gap-3 mb-3 flex-wrap' },
        h('div', { className: 'flex items-center gap-3 flex-wrap' },
          h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, 'Quickstart'),
          modelSelect),
        h('div', { className: 'flex items-center gap-1 border-b border-zinc-900' },
          tab('py', 'python'), tab('ts', 'typescript'), tab('curl', 'curl'))),
      h(CodeBlock, { code: example === 'py' ? py : example === 'ts' ? ts : curl, lang: example === 'py' ? 'python' : example === 'ts' ? 'ts' : 'bash' }),
      h('div', { className: 'flex items-center justify-between gap-3 mt-3 flex-wrap' },
        h('div', { className: 'text-[11px] text-zinc-500' },
          'OpenAI-compatible: any OpenAI SDK works with this base URL. Needs a key with the ',
          h('code', { className: 'text-zinc-400' }, 'inference'), ' scope.'),
        h('button', { className: 'btn-ghost text-[12px]', onClick: createKey }, 'Create an inference key'))),
    // Playground
    // Metering is written just after the response ends: refetch a moment later.
    models && models.length > 0 && h(InferencePlayground, { models, model: id, onModel: setSelected, onRan: () => setTimeout(() => setUsageTick(t => t + 1), 1500) }),
  );
}

// Requests per bucket (hour for 24h, day otherwise) as bars; hover shows the
// bucket's requests, tokens and cost. Plain divs: the dashboard has no chart lib.
function InferenceUsageChart({ usage }) {
  const series = usage?.series || [];
  if (!usage) return h('div', { className: 'frame mt-2 h-28 fade-in' });
  const max = Math.max(1, ...series.map(d => d.requests));
  const label = (iso) => usage.bucket === 'hour'
    ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
  return h('div', { className: 'frame mt-2 px-4 pt-3 pb-2' },
    h('div', { className: 'flex items-end gap-px h-24', role: 'img', 'aria-label': `Requests per ${usage.bucket}` },
      series.map(d => h('div', {
        key: d.start, className: 'flex-1 min-w-0 h-full flex items-end group relative',
        title: `${label(d.start)} · ${d.requests} req · ${(d.input_tokens + d.cached_input_tokens + d.output_tokens).toLocaleString()} tok · ${fmtCost(d.cost_usd)}`,
      }, h('div', {
        className: (d.requests ? 'bg-brand-500/70 group-hover:bg-brand-400' : 'bg-zinc-800') + ' w-full',
        style: { height: d.requests ? `${Math.max(4, (d.requests / max) * 100)}%` : '2px' },
      })))),
    h('div', { className: 'flex justify-between text-[10px] text-zinc-600 mt-1.5 tabular-nums' },
      h('span', null, series[0] ? label(series[0].start) : ''),
      h('span', null, `requests per ${usage.bucket} · max ${max.toLocaleString()}`),
      h('span', null, series.length ? label(series[series.length - 1].start) : '')));
}

function InferenceModelRow({ m }) {
  const p = m.pricing || {};
  const efforts = m.reasoning_efforts || [];
  const vision = (m.modalities?.input || []).includes('image');
  // Audio models are priced per hour of audio or per 1M characters, not per token.
  const stt = p.audio_hour != null, tts = p.characters_million != null;
  const chip = (text, title) => h('span', { title, className: 'text-[10px] uppercase tracking-wider text-zinc-400 border border-zinc-800 px-1.5 py-0.5' }, text);
  // Label above value, fixed columns: the five numbers line up row to row.
  const cell = (label, value) => h('div', { className: 'min-w-0' },
    h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 whitespace-nowrap' }, label),
    h('div', { className: 'text-[13px] text-zinc-200 tabular-nums mt-0.5' }, value));
  return h('div', { className: 'px-4 py-3.5 grid gap-3 lg:grid-cols-[minmax(0,18rem)_1fr_auto] lg:items-center', 'data-model-row': m.id },
    h('div', { className: 'min-w-0' },
      h('div', { className: 'flex items-center gap-2 min-w-0' },
        h(ModelLogo, { model: m, size: 20 }),
        h('div', { className: 'text-[14px] text-zinc-100 truncate', title: m.name || m.id }, m.name || m.id),
        m.private && h(InternalBadge)),
      h('div', { className: 'flex items-center gap-1.5 min-w-0 pl-7' },
        h('code', { className: 'text-[11px] text-zinc-500 truncate' }, m.id),
        h(CopyButton, { value: m.id, label: 'copy' }))),
    stt || tts
      ? h('div', { className: 'grid grid-cols-3 sm:grid-cols-5 gap-x-4 gap-y-2' },
          cell('Kind', stt ? 'Speech to text' : 'Text to speech'),
          stt ? cell('Per hour', fmtPrice(p.audio_hour || 0)) : cell('Per 1M chars', fmtPrice(p.characters_million || 0)),
          stt && p.min_seconds ? cell('Minimum', `${p.min_seconds} s`) : null)
      : h('div', { className: 'grid grid-cols-3 sm:grid-cols-5 gap-x-4 gap-y-2' },
          cell('Context', fmtTokens(m.context_length || 0)),
          cell('Max out', fmtTokens(m.max_output_tokens || 0)),
          cell('Input', fmtPrice(p.input || 0)),
          cell('Cached', fmtPrice(p.cached_input || 0)),
          cell('Output', fmtPrice(p.output || 0))),
    h('div', { className: 'flex flex-wrap items-center gap-1.5 lg:justify-end' },
      m.zdr && chip('ZDR', 'Zero data retention: prompts and outputs are never stored or used for training'),
      !stt && !tts && chip('Tools'),
      vision && chip('Vision'),
      efforts.length > 0 && chip('Reasoning', 'reasoning_effort: ' + efforts.join(', '))),
  );
}

// Try a model in the browser. Same-origin /v1 with the session cookie, streamed;
// the usage chunk carries Platinum's price for the request (usage.cost, USD).
function InferencePlayground({ models, model, onModel, onRan }) {
  const [prompt, setPrompt] = useState('Explain what a microVM is in two sentences.');
  const [out, setOut] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [stats, setStats] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ctl = useRef(null);
  const run = async () => {
    if (busy || !prompt.trim()) return;
    setBusy(true); setOut(''); setReasoning(''); setStats(null); setErr('');
    const started = performance.now();
    let first = null;
    ctl.current = new AbortController();
    try {
      const r = await fetch(API + '/v1/inference/chat/completions', {
        method: 'POST', credentials: 'include', signal: ctl.current.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: prompt }] }),
      });
      if (r.status === 402) throw new Error(INFERENCE_402);
      if (!r.ok || !r.body) {
        const t = await r.text().catch(() => '');
        let msg = t; try { const j = JSON.parse(t); msg = j?.error?.message || j?.error || t; } catch {}
        throw new Error(msg || `HTTP ${r.status}`);
      }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
          if (!data || data === '[DONE]') continue;
          let j; try { j = JSON.parse(data); } catch { continue; }
          const d = j.choices?.[0]?.delta || {};
          if (d.reasoning_content || d.reasoning) setReasoning(x => x + (d.reasoning_content || d.reasoning));
          if (d.content) { if (first == null) first = performance.now(); setOut(x => x + d.content); }
          if (j.usage) setStats({ usage: j.usage, ttft: first == null ? null : first - started, total: performance.now() - started });
        }
      }
    } catch (e) {
      if (e?.name !== 'AbortError') setErr(String(e?.message || e));
    } finally { setBusy(false); ctl.current = null; onRan?.(); }
  };
  const u = stats?.usage;
  return h('div', { className: 'frame p-4' },
    h('div', { className: 'flex items-center justify-between gap-3 mb-3 flex-wrap' },
      h('div', { className: 'flex items-center gap-3 flex-wrap' },
        h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, 'Playground'),
        h(PlatinumSelect, { value: model, onChange: e => onModel(e.target.value), className: 'input', style: { width: 'auto' }, 'aria-label': 'Playground model' },
          models.map(m => h('option', { key: m.id, value: m.id }, h(ModelLabel, { model: m }))))),
      h('div', { className: 'text-[11px] text-zinc-500' }, 'Billed to this organization at the model price.')),
    h('textarea', {
      value: prompt, onChange: e => setPrompt(e.target.value), rows: 3, 'aria-label': 'Prompt',
      onKeyDown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) run(); },
      className: 'input', style: { resize: 'vertical' },
    }),
    h('div', { className: 'flex items-center justify-between gap-3 mt-2 flex-wrap' },
      h('div', { className: 'text-[11px] text-zinc-600' }, '⌘/Ctrl + Enter to send'),
      busy
        ? h('button', { className: 'btn-ghost text-[12px]', onClick: () => ctl.current?.abort() }, 'Stop')
        : h('button', { className: 'btn-primary', disabled: !prompt.trim(), onClick: run }, 'Send')),
    h(InlineError, { msg: err, busy, className: 'mt-3 frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' },
      err === INFERENCE_402 && h('a', { href: '#billing', className: 'ml-2 underline' }, 'Add credits')),
    reasoning && h('details', { className: 'mt-3' },
      h('summary', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 cursor-pointer' }, 'Reasoning'),
      h('pre', { className: 'mt-2 text-[12px] text-zinc-500 whitespace-pre-wrap' }, reasoning)),
    // The answer carries the model's logo, larger: the one place the selected model speaks.
    (out || busy) && h('div', { className: 'mt-3 flex items-start gap-3' },
      h(ModelLogo, { model: models.find(m => m.id === model) || { id: model }, size: 32, className: 'mt-1' }),
      h('pre', { className: 'flex-1 min-w-0 frame bg-black text-[13px] text-zinc-200 px-3 py-2 whitespace-pre-wrap min-h-[3rem]', 'aria-live': 'polite' },
        out || h('span', { className: 'text-zinc-600' }, busy ? 'Thinking…' : ''))),
    u && h('div', { className: 'mt-2 text-[11px] text-zinc-500 tabular-nums' },
      `${u.prompt_tokens?.toLocaleString?.() ?? 0} in · ${u.completion_tokens?.toLocaleString?.() ?? 0} out`,
      stats.ttft != null ? ` · first token ${(stats.ttft / 1000).toFixed(1)} s` : '',
      ` · ${(stats.total / 1000).toFixed(1)} s`,
      typeof u.cost === 'number' ? ' · ' : '', typeof u.cost === 'number' && h('span', { className: 'text-zinc-300' }, fmtCost(u.cost))),
  );
}

// Drop-in panel shown right after a fresh API key is minted. Combines the
// raw token (must copy NOW), the public API URL, and ready-to-paste curl +
// JS examples so the user goes from "click create" → "first API call works"
// without leaving the page.
function NewKeyResult({ token, onDismiss }) {
  const apiUrl = publicApiUrl();
  const [example, setExample] = useState('curl');   // curl | js | py
  const curlExample = `curl -X POST ${apiUrl}/v1/sandboxes \\
  -H "Authorization: Bearer ${token}" \\
  -H "Content-Type: application/json" \\
  -d '{"template":"pt-base"}'`;
  const envExport = `export PT_API_URL="${apiUrl}"\nexport PT_TOKEN="${token}"`;
  // Plain fetch — works out of the box in any modern runtime (Bun, Node 18+,
  // Deno, browsers). No npm install. The typed SDK at packages/sdk-ts is
  // available from the repo for users who want a wrapper.
  const jsExample = `const r = await fetch("${apiUrl}/v1/sandboxes", {
  method: "POST",
  headers: {
    "Authorization": "Bearer ${token}",
    "Content-Type":  "application/json",
  },
  body: JSON.stringify({ template: "pt-base" }),
});
const sbx = await r.json();
console.log(sbx.id, sbx.state);`;
  const pyExample = `import httpx

r = httpx.post("${apiUrl}/v1/sandboxes",
  headers={"Authorization": "Bearer ${token}"},
  json={"template": "pt-base"})
sbx = r.json()
print(sbx["id"], sbx["state"])`;
  const tab = (id, label) => h('button', {
    onClick: () => setExample(id),
    className: 'px-2 py-0.5 text-[11px] uppercase tracking-wider transition ' +
      (example === id ? 'text-zinc-100 border-b border-brand-500' : 'text-zinc-500 hover:text-zinc-300'),
  }, label);
  return h('div', { className: 'mt-3 frame p-3 border-brand-500/40 bg-brand-500/5' },
    h('div', { className: 'flex items-center justify-between mb-2' },
      h('div', { className: 'text-[11px] uppercase tracking-wider text-brand-500' }, 'copy this token now — it will not be shown again'),
      h('button', { onClick: onDismiss, className: 'btn-ghost text-[12px]' }, 'dismiss'),
    ),
    h('div', { className: 'mb-3' },
      h('div', { className: 'text-[11px] text-zinc-500 mb-1' }, 'Token'),
      h('div', { className: 'flex items-center gap-2' },
        h('code', { className: 'flex-1 frame bg-black text-[12px] text-zinc-100 px-2 py-1.5 break-all' }, token),
        h(CopyButton, { value: token, label: 'copy' }),
      ),
    ),
    h('div', { className: 'mb-3' },
      h('div', { className: 'text-[11px] text-zinc-500 mb-1' }, 'Shell env'),
      h(CodeBlock, { code: envExport, lang: 'bash' }),
    ),
    h('div', null,
      h('div', { className: 'flex items-center justify-between mb-1' },
        h('div', { className: 'text-[11px] text-zinc-500' }, 'first call'),
        h('div', { className: 'flex items-center gap-1 border-b border-zinc-900' },
          tab('curl', 'curl'), tab('js', 'js / ts'), tab('py', 'python'),
        ),
      ),
      h(CodeBlock, {
        code: example === 'curl' ? curlExample : example === 'js' ? jsExample : pyExample,
        lang: example,
      }),
      h('div', { className: 'text-[11px] text-zinc-600 mt-2' },
        'Plain HTTP — no SDK required. ',
        h('a', { href: 'https://github.com/kubet/platinum/tree/main/packages', target: '_blank', rel: 'noopener', className: 'text-zinc-400 hover:text-zinc-200' },
          'Optional typed SDKs ↗'),
      ),
    ),
  );
}

// ── action icons — vendored Lucide SVG paths (MIT, https://lucide.dev) ─
// Inline so we don't bundle a runtime icon lib; same stroke weight + 24×24
// viewBox as the lucide-react components, just rendered through our `h()`.
const _icoSvg = (paths) => h('svg', {
  viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
  width: 16, height: 16, 'aria-hidden': 'true',
}, ...paths);
const Ico = {
  // ── runners (Lucide: layout-dashboard, flag, list, activity, cpu, book-marked, database, scroll-text, arrow-right-left, timer) ──
  overview: () => _icoSvg([
    h('rect', { width: 7, height: 9, x: 3, y: 3, rx: 1 }), h('rect', { width: 7, height: 5, x: 14, y: 3, rx: 1 }),
    h('rect', { width: 7, height: 9, x: 14, y: 12, rx: 1 }), h('rect', { width: 7, height: 5, x: 3, y: 16, rx: 1 }),
  ]),
  flag: () => _icoSvg([h('path', { d: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z' }), h('path', { d: 'M4 22v-7' })]),
  rows: () => _icoSvg([h('path', { d: 'M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13' })]),
  activity: () => _icoSvg([h('path', { d: 'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2' })]),
  cpu: () => _icoSvg([
    h('rect', { width: 16, height: 16, x: 4, y: 4, rx: 2 }), h('rect', { width: 6, height: 6, x: 9, y: 9, rx: 1 }),
    h('path', { d: 'M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2' }),
  ]),
  repo: () => _icoSvg([h('path', { d: 'M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20' }), h('path', { d: 'M8 11V2h5v9l-2.5-1.5z' })]),
  database: () => _icoSvg([h('ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }), h('path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }), h('path', { d: 'M3 12a9 3 0 0 0 18 0' })]),
  logs: () => _icoSvg([h('path', { d: 'M15 12h-5M15 8h-5M19 17V5a2 2 0 0 0-2-2H4' }), h('path', { d: 'M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3' })]),
  migrate: () => _icoSvg([h('path', { d: 'm16 3 4 4-4 4M20 7H4M8 21l-4-4 4-4M4 17h16' })]),
  receipt: () => _icoSvg([
    h('path', { d: 'M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z' }),
    h('path', { d: 'M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8M12 17.5v-11' }),
  ]),
  timer: () => _icoSvg([h('path', { d: 'M10 2h4M12 14l3-3' }), h('circle', { cx: 12, cy: 14, r: 8 })]),
  // Lucide chart-column, ruler, server: Runners' Analytics, Rightsize and Runners.
  chart: () => _icoSvg([h('path', { d: 'M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3' })]),
  ruler: () => _icoSvg([
    h('path', { d: 'M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z' }),
    h('path', { d: 'm14.5 12.5 2-2M11.5 9.5l2-2M8.5 6.5l2-2M17.5 15.5l2-2' }),
  ]),
  server: () => _icoSvg([
    h('rect', { width: 20, height: 8, x: 2, y: 2, rx: 2 }), h('rect', { width: 20, height: 8, x: 2, y: 14, rx: 2 }),
    h('path', { d: 'M6 6h.01M6 18h.01' }),
  ]),
  back: () => _icoSvg([h('path', { d: 'm12 19-7-7 7-7M19 12H5' })]),
  check: () => _icoSvg([h('path', { d: 'M20 6 9 17l-5-5' })]),
  // The GitHub mark itself (a brand logo, filled, not a Lucide stroke).
  github: (size = 16) => h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' },
    h('path', { d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z' })),
  // worker — a bolt: something that runs on demand, not a thing you store
  worker: () => _icoSvg([
    h('rect', { width: 18, height: 18, x: 3, y: 3, rx: 3 }),
    h('path', { d: 'M13 6.5 9.5 12.5H12l-1 5 3.5-6H12l1-5z' }),
  ]),
  // network-port (Lucide "Network") — three-pin chip, intuitive for "expose ports"
  ports: () => _icoSvg([
    h('rect', { width: 6, height: 6, x: 16, y: 16, rx: 1 }),
    h('rect', { width: 6, height: 6, x: 2,  y: 16, rx: 1 }),
    h('rect', { width: 6, height: 6, x: 9,  y: 2,  rx: 1 }),
    h('path', { d: 'M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3' }),
    h('path', { d: 'M12 12V8' }),
  ]),
  // terminal cursor (Lucide "Terminal")
  shell: () => _icoSvg([
    h('polyline', { points: '4 17 10 11 4 5' }),
    h('line',     { x1: 12, x2: 20, y1: 19, y2: 19 }),
  ]),
  // pause / play (Lucide "Pause" + "Play")
  pause: () => _icoSvg([
    h('rect', { x: 14, y: 4, width: 4, height: 16, rx: 1 }),
    h('rect', { x: 6,  y: 4, width: 4, height: 16, rx: 1 }),
  ]),
  resume: () => _icoSvg([
    h('polygon', { points: '6 3 20 12 6 21 6 3' }),
  ]),
  // git-fork
  fork: () => _icoSvg([
    h('circle', { cx: 12, cy: 18, r: 3 }),
    h('circle', { cx: 6,  cy: 6,  r: 3 }),
    h('circle', { cx: 18, cy: 6,  r: 3 }),
    h('path',   { d: 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9' }),
    h('path',   { d: 'M12 12v3' }),
  ]),
  // pencil / edit
  edit: () => _icoSvg([
    h('path', { d: 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z' }),
    h('path', { d: 'm15 5 4 4' }),
  ]),
  // trash-2
  trash: () => _icoSvg([
    h('path', { d: 'M3 6h18' }),
    h('path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }),
    h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
    h('line', { x1: 10, x2: 10, y1: 11, y2: 17 }),
    h('line', { x1: 14, x2: 14, y1: 11, y2: 17 }),
  ]),
  // refresh-cw
  refresh: () => _icoSvg([
    h('path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }),
    h('path', { d: 'M21 3v5h-5' }),
    h('path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }),
    h('path', { d: 'M8 16H3v5' }),
  ]),
  // rotate-cw wrapped around a keyhole — secret rotation, not a generic reload.
  // The ring is Lucide "RotateCw" verbatim; the keyhole inside is ours, and it
  // echoes the closed padlock this tab is filed under so the row action reads
  // as "turn the key over", never "refresh the table".
  rotate: () => _icoSvg([
    h('path',   { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' }),
    h('path',   { d: 'M21 3v5h-5' }),
    h('circle', { cx: 12, cy: 10.6, r: 1.6 }),
    h('path',   { d: 'M12 12.2v2.6' }),
  ]),
  // copy
  copy: () => _icoSvg([
    h('rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }),
    h('path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }),
  ]),
  // x (close)
  close: () => _icoSvg([
    h('path', { d: 'M18 6 6 18' }),
    h('path', { d: 'm6 6 12 12' }),
  ]),
  // logout (Lucide "LogOut")
  logout: () => _icoSvg([
    h('path',     { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }),
    h('polyline', { points: '16 17 21 12 16 7' }),
    h('line',     { x1: 21, x2: 9, y1: 12, y2: 12 }),
  ]),
  // gift (Lucide "Gift") — Referrals, in the account footer
  gift: () => _icoSvg([
    h('rect', { x: 3, y: 8, width: 18, height: 4, rx: 1 }),
    h('path', { d: 'M12 8v13' }),
    h('path', { d: 'M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7' }),
    h('path', { d: 'M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5' }),
  ]),
  // book-open (Lucide "BookOpen") — Docs link
  book: () => _icoSvg([
    h('path', { d: 'M12 7v14' }),
    h('path', { d: 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z' }),
  ]),
  // settings cog (Lucide "Settings")
  cog: () => _icoSvg([
    h('path',   { d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z' }),
    h('circle', { cx: 12, cy: 12, r: 3 }),
  ]),
  // camera (Lucide "Camera") — used for the snapshots action button
  camera: () => _icoSvg([
    h('path',   { d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z' }),
    h('circle', { cx: 12, cy: 13, r: 3 }),
  ]),
  // database (Lucide "Database") — Volumes tab
  disk: () => _icoSvg([
    h('ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }),
    h('path',    { d: 'M3 5v14a9 3 0 0 0 18 0V5' }),
    h('path',    { d: 'M3 12a9 3 0 0 0 18 0' }),
  ]),
  // globe (Lucide "Globe") — Browsers
  globe: () => _icoSvg([
    h('circle', { cx: 12, cy: 12, r: 10 }),
    h('path',   { d: 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20' }),
    h('path',   { d: 'M2 12h20' }),
  ]),
  // history (Lucide "History") — Webhook deliveries
  history: () => _icoSvg([
    h('path',     { d: 'M3 12a9 9 0 1 0 9-9 9.74 9.74 0 0 0-6.74 2.74L3 8' }),
    h('path',     { d: 'M3 3v5h5' }),
    h('path',     { d: 'M12 7v5l4 2' }),
  ]),
  // folder (Lucide "Folder") — guest file browser
  files: () => _icoSvg([
    h('path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }),
  ]),
  upload: () => _icoSvg([
    h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
    h('polyline', { points: '17 8 12 3 7 8' }),
    h('line', { x1: 12, x2: 12, y1: 3, y2: 15 }),
  ]),
  download: () => _icoSvg([
    h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
    h('polyline', { points: '7 10 12 15 17 10' }),
    h('line', { x1: 12, x2: 12, y1: 15, y2: 3 }),
  ]),
  // eye (Lucide "Eye") — reveal password
  eye: () => _icoSvg([
    h('path',   { d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0' }),
    h('circle', { cx: 12, cy: 12, r: 3 }),
  ]),
  // eye-off (Lucide "EyeOff") — hide password
  eyeOff: () => _icoSvg([
    h('path', { d: 'M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49' }),
    h('path', { d: 'M14.084 14.158a3 3 0 0 1-4.242-4.242' }),
    h('path', { d: 'M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143' }),
    h('path', { d: 'm2 2 20 20' }),
  ]),
  // ── sidebar nav icons (Lucide, same vendored style) ──────────────────
  // box (Lucide "Box") — Compute units
  box: () => _icoSvg([
    h('path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }),
    h('path', { d: 'm3.3 7 8.7 5 8.7-5' }),
    h('path', { d: 'M12 22V12' }),
  ]),
  // rocket (Lucide "Rocket") — Apps (EXPERIMENTAL, flag-gated)
  rocket: () => _icoSvg([
    h('path', { d: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z' }),
    h('path', { d: 'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z' }),
    h('path', { d: 'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0' }),
    h('path', { d: 'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5' }),
  ]),
  // layers (Lucide "Layers") — Templates
  layers: () => _icoSvg([
    h('path', { d: 'M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z' }),
    h('path', { d: 'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12' }),
    h('path', { d: 'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17' }),
  ]),
  // git-branch (Lucide "GitBranch") — deploy-from-repo source
  git: () => _icoSvg([
    h('line', { x1: '6', x2: '6', y1: '3', y2: '15' }),
    h('circle', { cx: '18', cy: '6', r: '3' }),
    h('circle', { cx: '6', cy: '18', r: '3' }),
    h('path', { d: 'M18 9a9 9 0 0 1-9 9' }),
  ]),
  // key-round (Lucide "KeyRound") — API Keys
  key: () => _icoSvg([
    h('path',   { d: 'M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z' }),
    h('circle', { cx: 16.5, cy: 7.5, r: 0.5, fill: 'currentColor' }),
  ]),
  // lock (Lucide "Lock") — Secrets. Deliberately a CLOSED padlock and not the
  // open "unlock" glyph: the value behind it is never returned to anyone.
  lock: () => _icoSvg([
    h('rect',  { width: 18, height: 11, x: 3, y: 11, rx: 2, ry: 2 }),
    h('path',  { d: 'M7 11V7a5 5 0 0 1 10 0v4' }),
  ]),
  // webhook (Lucide "Webhook") — Webhooks
  webhook: () => _icoSvg([
    h('path', { d: 'M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2' }),
    h('path', { d: 'm6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06' }),
    h('path', { d: 'm12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8' }),
  ]),
  // building-2 (Lucide "Building2") — Organization
  building: () => _icoSvg([
    h('path', { d: 'M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z' }),
    h('path', { d: 'M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2' }),
    h('path', { d: 'M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2' }),
    h('path', { d: 'M10 6h4' }),
    h('path', { d: 'M10 10h4' }),
    h('path', { d: 'M10 14h4' }),
    h('path', { d: 'M10 18h4' }),
  ]),
  // users (Lucide "Users") — Members
  users: () => _icoSvg([
    h('path',   { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }),
    h('circle', { cx: 9, cy: 7, r: 4 }),
    h('path',   { d: 'M22 21v-2a4 4 0 0 0-3-3.87' }),
    h('path',   { d: 'M16 3.13a4 4 0 0 1 0 7.75' }),
  ]),
  // credit-card (Lucide "CreditCard") — Billing
  card: () => _icoSvg([
    h('rect', { width: 20, height: 14, x: 2, y: 5, rx: 2 }),
    h('line', { x1: 2, x2: 22, y1: 10, y2: 10 }),
  ]),
  // wallet (Lucide "Wallet") — the credit balance
  wallet: () => _icoSvg([
    h('path', { d: 'M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1' }),
    h('path', { d: 'M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4' }),
  ]),
  // gauge (Lucide "Gauge") — Limits
  gauge: () => _icoSvg([
    h('path', { d: 'm12 14 4-4' }),
    h('path', { d: 'M3.34 19a10 10 0 1 1 17.32 0' }),
  ]),
  // circle-user (Lucide "CircleUser") — Account
  user: () => _icoSvg([
    h('circle', { cx: 12, cy: 12, r: 10 }),
    h('circle', { cx: 12, cy: 10, r: 3 }),
    h('path',   { d: 'M7 20.662V19a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v1.662' }),
  ]),
  // scroll-text (Lucide "ScrollText") — Audit log
  scroll: () => _icoSvg([
    h('path', { d: 'M15 12h-5' }),
    h('path', { d: 'M15 8h-5' }),
    h('path', { d: 'M19 17V5a2 2 0 0 0-2-2H4' }),
    h('path', { d: 'M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3' }),
  ]),
  // cpu (Lucide "Cpu") — Inference
  inference: () => _icoSvg([
    h('rect', { width: 16, height: 16, x: 4, y: 4, rx: 2 }),
    h('rect', { width: 6, height: 6, x: 9, y: 9, rx: 1 }),
    h('path', { d: 'M15 2v2' }), h('path', { d: 'M15 20v2' }),
    h('path', { d: 'M2 15h2' }), h('path', { d: 'M2 9h2' }),
    h('path', { d: 'M20 15h2' }), h('path', { d: 'M20 9h2' }),
    h('path', { d: 'M9 2v2' }), h('path', { d: 'M9 20v2' }),
  ]),
};

function IconBtn({ icon, label, onClick, danger = false, disabled = false }) {
  return h('button', {
    onClick, disabled,
    className: 'icon-btn' + (danger ? ' danger' : ''),
    title: label, 'aria-label': label,
  }, Ico[icon]?.());
}

// ── empty-state art ────────────────────────────────────────────────
// Floating isometric pieces for the "nothing here yet" moments, ported from
// the "ASCII Sandbox Art" Claude Design project (set 4x, floating minimal).
// Every fill/stroke reads an --ea-* custom property declared on the .ea
// wrapper in globals.css, so one set of SVGs carries both the dark palette
// and the designer's light variant under .pt-light.
const _eaStyle = (fill, stroke, w) => ({
  ...(fill ? { fill: `var(${fill})` } : { fill: 'none' }),
  ...(stroke ? { stroke: `var(${stroke})`, strokeWidth: w ?? 1 } : {}),
});

// Voxel renderer — isometric unit cubes in two passes: a fat-stroked
// silhouette underlay (only its outer edge survives) below shaded faces with
// no internal grid lines. Geometry is verbatim from the design project.
// `extra` is painted last, in the same viewBox, for marks engraved onto a
// finished face (see the padlock's keyhole). `z` is the cube height; a thinner
// cell makes a slab (see the billing card).
function eaVoxelSvg(cells, maxH, extra, z = 13) {
  const w = 13, vh2 = 7;
  const sorted = cells.slice().sort((a, b) => (a.x + a.y) - (b.x + b.y) || (a.l || 0) - (b.l || 0));
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  const faces = sorted.map((c) => {
    const l = c.l || 0;
    const cx = (c.x - c.y) * w, cy = (c.x + c.y) * vh2 - l * z;
    minX = Math.min(minX, cx - w); maxX = Math.max(maxX, cx + w);
    minY = Math.min(minY, cy - z); maxY = Math.max(maxY, cy + 2 * vh2);
    return {
      p: c.p,
      top:   `${cx},${cy - z} ${cx + w},${cy + vh2 - z} ${cx},${cy + 2 * vh2 - z} ${cx - w},${cy + vh2 - z}`,
      left:  `${cx - w},${cy + vh2 - z} ${cx},${cy + 2 * vh2 - z} ${cx},${cy + 2 * vh2} ${cx - w},${cy + vh2}`,
      right: `${cx + w},${cy + vh2 - z} ${cx},${cy + 2 * vh2 - z} ${cx},${cy + 2 * vh2} ${cx + w},${cy + vh2}`,
    };
  });
  // Round joins: a mitred join spikes at every cube corner, and with one
  // silhouette per cube those spikes read as a jagged, dotted outline.
  const face = (points, v, sw) => h('polygon', { points, style: { fill: `var(${v})`, stroke: `var(${v})`, strokeWidth: sw, strokeLinejoin: 'round' } });
  const under = faces.map((f, i) => h('g', { key: 'u' + i },
    face(f.left,  f.p ? '--ea-vox-rim-p' : '--ea-vox-rim', 1.5),
    face(f.right, f.p ? '--ea-vox-rim-p' : '--ea-vox-rim', 1.5),
    face(f.top,   f.p ? '--ea-vox-rim-p' : '--ea-vox-rim', 1.5),
  ));
  const over = faces.map((f, i) => h('g', { key: 'o' + i },
    face(f.left,  f.p ? '--ea-vox-l-p' : '--ea-vox-l', 1),
    face(f.right, f.p ? '--ea-vox-r-p' : '--ea-vox-r', 1),
    face(f.top,   f.p ? '--ea-vox-t-p' : '--ea-vox-t', 1),
  ));
  const pad = 6;
  const vw = maxX - minX + 2 * pad, vh = maxY - minY + 2 * pad;
  const s = Math.min(0.72, (maxH || 118) / vh, 210 / vw);
  return h('svg', {
    width: Math.round(vw * s), height: Math.round(vh * s),
    viewBox: `${minX - pad} ${minY - pad} ${vw} ${vh}`, fill: 'none',
  }, under.concat(over, extra || []));
}

// The balance card's wallet is lit in the card's own colour: purple, or red
// once an enforced org is out of credits. Same token names the renderer reads,
// so this is a palette swap, not a second renderer.
const WALLET_TONES = {
  ok: {
    '--ea-vox-l': '#24173f', '--ea-vox-r': '#2e1d52', '--ea-vox-t': '#43297a',
    '--ea-vox-l-p': '#3a2766', '--ea-vox-r-p': '#46307d', '--ea-vox-t-p': '#6448a8',
    '--ea-vox-rim': '#4e3590', '--ea-vox-rim-p': '#7a5cc8', '--ea-accent': '#c4b5fd',
    '--ea-vox-edge': '#4e3590', '--ea-vox-edge-p': '#7a5cc8',
  },
  alarm: {
    '--ea-vox-l': '#3b1515', '--ea-vox-r': '#4a1a1a', '--ea-vox-t': '#6b2424',
    '--ea-vox-l-p': '#5a2020', '--ea-vox-r-p': '#6e2828', '--ea-vox-t-p': '#8f3434',
    '--ea-vox-rim': '#7f2d2d', '--ea-vox-rim-p': '#a33c3c', '--ea-accent': '#fca5a5',
    '--ea-vox-edge': '#7f2d2d', '--ea-vox-edge-p': '#a33c3c',
  },
};

const EaArt = {
  // sandboxes — isometric cube, purple right face
  cube: () => h('svg', { width: 140, height: 96, viewBox: '0 0 140 96', fill: 'none' },
    h('polygon', { points: '70,6 106,25 70,44 34,25',   style: _eaStyle('--ea-top', '--ea-line') }),
    h('polygon', { points: '34,25 70,44 70,84 34,65',   style: _eaStyle('--ea-left', '--ea-line') }),
    h('polygon', { points: '106,25 106,65 70,84 70,44', style: _eaStyle('--ea-p-face', '--ea-p-line') }),
  ),
  // api keys — the voxel key
  key: () => {
    const cells = [];
    [[1, 0], [2, 0], [3, 0], [0, 1], [4, 1], [0, 2], [4, 2], [0, 3], [4, 3], [1, 4], [2, 4], [3, 4]]
      .forEach(([x, y]) => cells.push({ x, y }));
    for (let x = 5; x <= 14; x++) cells.push({ x, y: 2 });
    cells.push({ x: 9, y: 3 }, { x: 11, y: 3 }, { x: 11, y: 4 }, { x: 14, y: 3, p: 1 }, { x: 14, y: 4, p: 1 });
    return eaVoxelSvg(cells, 118);
  },
  // webhooks — signal arcs radiating from a hub
  radar: () => h('svg', { width: 140, height: 96, viewBox: '0 0 140 96', fill: 'none' },
    h('circle', { cx: 70, cy: 44, r: 10, style: _eaStyle('--ea-top', '--ea-line', 1.5) }),
    h('circle', { cx: 70, cy: 44, r: 3, style: _eaStyle('--ea-accent') }),
    h('path', { d: 'M70 24 A20 20 0 0 1 90 44',  strokeLinecap: 'round', style: _eaStyle(null, '--ea-line', 1.5) }),
    h('path', { d: 'M70 12 A32 32 0 0 1 102 44', strokeLinecap: 'round', style: _eaStyle(null, '--ea-line-dim', 1.5) }),
    h('path', { d: 'M70 64 A20 20 0 0 1 50 44',  strokeLinecap: 'round', style: _eaStyle(null, '--ea-line', 1.5) }),
    h('path', { d: 'M70 76 A32 32 0 0 1 38 44',  strokeLinecap: 'round', style: _eaStyle(null, '--ea-line-dim', 1.5) }),
  ),
  // templates — three stacked layers, the top edged purple
  layers: () => h('svg', { width: 140, height: 96, viewBox: '0 0 140 96', fill: 'none' },
    h('polygon', { points: '70,50 106,66 70,82 34,66', style: _eaStyle('--ea-left', '--ea-line') }),
    h('polygon', { points: '70,30 106,46 70,62 34,46', style: _eaStyle('--ea-mid', '--ea-line') }),
    h('polygon', { points: '70,10 106,26 70,42 34,26', style: _eaStyle('--ea-top', '--ea-p-line') }),
  ),
  // billing — a voxel card in the key and padlock's family: an 8 x 5 slab of
  // half-height cells with the chip inlaid one tonal step brighter, its
  // contacts, a masked number and the accent dot engraved on the top face.
  card: () => {
    const cells = [];
    for (let x = 0; x < 8; x++) for (let y = 0; y < 5; y++) {
      cells.push({ x, y, p: x >= 1 && x <= 2 && y >= 1 && y <= 2 ? 1 : 0 });
    }
    // The top face is spanned by +x (13, 7) and +y (-13, 7) and sits z = 6
    // above the origin, so one matrix maps cell units onto it.
    const dots = [];
    for (let k = 0; k < 4; k++) for (let d = 0; d < 3; d++) {
      dots.push(h('circle', { key: `d${k}${d}`, cx: 1 + k * 1.62 + d * 0.36, cy: 3.85, r: 0.12 }));
    }
    const face = h('g', { key: 'face', transform: 'matrix(13 7 -13 7 0 -6)' },
      h('g', { style: { fill: 'var(--ea-vox-edge-p)' } },
        h('rect', { x: 1.15, y: 1.62, width: 1.7, height: 0.09 }),
        h('rect', { x: 1.15, y: 2.29, width: 1.7, height: 0.09 }),
        h('rect', { x: 1.96, y: 1.15, width: 0.09, height: 1.7 }),
      ),
      h('g', { style: { fill: 'var(--ea-vox-edge)' } }, dots),
      h('circle', { cx: 6.75, cy: 1.25, r: 0.32, style: { fill: 'var(--ea-accent)' } }),
    );
    return eaVoxelSvg(cells, 118, [face], 6);
  },
  // browsers — a globe in the cube's line style: the sphere, its equator and
  // two parallels, one meridian, and a second meridian edged purple with the
  // accent dot where it crosses the equator.
  browser: () => h('svg', { width: 140, height: 96, viewBox: '0 0 140 96', fill: 'none' },
    h('circle', { cx: 70, cy: 46, r: 38, style: _eaStyle('--ea-left', '--ea-line', 1.5) }),
    h('path', { d: 'M38 26 Q70 37 102 26', strokeLinecap: 'round', style: _eaStyle(null, '--ea-line-dim', 1.5) }),
    h('path', { d: 'M32 46 Q70 59 108 46', strokeLinecap: 'round', style: _eaStyle(null, '--ea-line', 1.5) }),
    h('path', { d: 'M38 66 Q70 77 102 66', strokeLinecap: 'round', style: _eaStyle(null, '--ea-line-dim', 1.5) }),
    h('ellipse', { cx: 70, cy: 46, rx: 32, ry: 38, style: _eaStyle(null, '--ea-line-dim', 1.5) }),
    h('ellipse', { cx: 70, cy: 46, rx: 15, ry: 38, style: _eaStyle(null, '--ea-p-line', 1.5) }),
    h('circle', { cx: 85, cy: 51, r: 3, style: _eaStyle('--ea-accent') }),
  ),
  // invoices — a receipt slip from the card's half-height slab: line items,
  // a tear line, the total and the accent dot engraved on its top face.
  receipt: () => {
    const cells = [];
    for (let x = 0; x < 4; x++) for (let y = 0; y < 7; y++) cells.push({ x, y });
    const lines = [[0.9, 1.6], [1.6, 2.6], [2.3, 2.0], [3.0, 2.4]].map(([y, w], i) =>
      h('rect', { key: 'l' + i, x: 0.6, y, width: w, height: 0.14, rx: 0.07 }));
    const tear = [];
    for (let k = 0; k < 9; k++) tear.push(h('rect', { key: 't' + k, x: 0.25 + k * 0.4, y: 5.8, width: 0.22, height: 0.06 }));
    const face = h('g', { key: 'face', transform: 'matrix(13 7 -13 7 0 -6)' },
      h('g', { style: { fill: 'var(--ea-vox-edge)' } }, lines, tear,
        h('rect', { x: 0.6, y: 4.1, width: 2.8, height: 0.06 })),
      h('rect', { x: 0.6, y: 4.6, width: 1.4, height: 0.2, rx: 0.1, style: { fill: 'var(--ea-vox-edge-p)' } }),
      h('circle', { cx: 3.1, cy: 4.7, r: 0.26, style: { fill: 'var(--ea-accent)' } }),
    );
    return eaVoxelSvg(cells, 118, [face], 6);
  },
  // cost by resource — a voxel bar chart, the tallest bar a tonal step
  // brighter with the accent dot on its top.
  meter: () => {
    const cells = [];
    [1, 3, 2, 4, 2].forEach((n, i) => { for (let l = 0; l < n; l++) cells.push({ x: i * 2, y: 0, l, p: i === 3 ? 1 : 0 }); });
    // Top face centre of the cube at x = 6, l = 3: (78, 42 - 4 * 13 + 7).
    const dot = h('ellipse', { key: 'dot', cx: 78, cy: -3, rx: 3.6, ry: 2, style: { fill: 'var(--ea-accent)' } });
    return eaVoxelSvg(cells, 118, [dot]);
  },
  // billing balance — a voxel wallet: two-cell-high body, the flap folded
  // over its front half, a clasp over the front edge with the accent dot, and
  // cards standing proud at the back. Half-height-ish cells (z = 8) keep it a
  // wallet, not a crate. Tones come from the wrapper (see WALLET_TONES).
  wallet: () => {
    const cells = [];
    for (let x = 0; x < 7; x++) for (let y = 0; y < 4; y++) for (let l = 0; l < 3; l++) cells.push({ x, y, l });
    for (let x = 1; x < 5; x++) for (let l = 3; l < 5; l++) cells.push({ x, y: 0, l });
    for (let x = 0; x < 7; x++) for (let y = 2; y < 4; y++) cells.push({ x, y, l: 3, p: 1 });
    cells.push({ x: 3, y: 4, l: 2, p: 1 }, { x: 3, y: 4, l: 3, p: 1 });
    // Top-face centre of the clasp's upper cube (3, 4, l = 3): (-13, 49 - 32 + 7).
    const dot = h('ellipse', { key: 'dot', cx: -13, cy: 24, rx: 3.4, ry: 1.9, style: { fill: 'var(--ea-accent)' } });
    return eaVoxelSvg(cells, 84, [dot], 8);
  },
  // secrets — a shut padlock, cut from the same unit cubes as the key on API
  // keys so the two credential pages read as one family. One solid object: the
  // old piece stacked a flat plinth, a 2D padlock and the ground shadow into
  // three competing planes, and the plinth's wings read as an arrow.
  lock: () => {
    const cells = [];
    // Body — a 5 x 3 x 5 block. A cube whose +x, +y and +l neighbours all exist
    // can never show a face (those are the only three the renderer draws), so
    // the interior is dropped: this ships as a shell, not 75 stacked cubes.
    for (let x = 0; x <= 4; x++) for (let y = 0; y <= 2; y++) for (let l = 0; l <= 4; l++) {
      if (x < 4 && y < 2 && l < 4) continue;
      cells.push({ x, y, l });
    }
    // Shackle — one cube thick on the centre plane y = 1, standing on the body
    // top and closing over a real opening. `p` puts it one tonal step brighter
    // than the body, which is what separates the metal from the block.
    [[0, 5], [0, 6], [1, 7], [2, 7], [3, 7], [4, 6], [4, 5]]
      .forEach(([x, l]) => cells.push({ x, y: 1, l, p: 1 }));
    // Keyhole, engraved into the y = 2 face rather than drawn over it. That
    // face is spanned by +x (13, 7) and by -l (0, 13), so a single matrix puts
    // a plain circle-and-stem into the same perspective as the cubes; the
    // origin is the top-left corner of cube (0, 2, 4)'s left face.
    // `--ea-vox-edge` as a FILL on purpose: it is the one tone that stays
    // legible against the face in both the dark and the light ramp.
    const u = 2.5, v = 2.3, r = 0.5;
    const keyhole = h('g', {
      key: 'keyhole', transform: 'matrix(13 7 0 13 -39 -44)',
      style: { fill: 'var(--ea-vox-edge)' },
    },
      h('circle', { cx: u, cy: v, r }),
      h('path', { d: `M${u - r * 0.42} ${v + r * 0.55}L${u + r * 0.42} ${v + r * 0.55}L${u + r * 0.85} ${v + 1.15}L${u - r * 0.85} ${v + 1.15}Z` }),
    );
    return eaVoxelSvg(cells, 118, [keyhole]);
  },
};

// Shared empty-state block: floating art over a pulsing ground shadow, then
// the "nothing yet" line, a muted hint, and an optional action. `delay`
// carries the design's stagger offsets so pieces never bob in sync.
function EmptyState({ art, delay = 0, title, hint, action }) {
  const dl = delay ? { animationDelay: delay + 's' } : {};
  return h('div', { className: 'ea flex flex-col items-center' },
    h('div', { className: 'flex flex-col items-center' },
      h('div', { className: 'ea-float', style: dl }, art),
      // Shadow tucked to the piece's base (negative margin eats the art SVG's
      // bottom whitespace) so the float reads as one grounded object, not a
      // cube with a stray smudge floating below it.
      h('svg', { width: 140, height: 16, viewBox: '0 0 140 16', style: { marginTop: '-10px' } },
        h('ellipse', {
          cx: 70, cy: 8, rx: 30, ry: 5, className: 'ea-shadow',
          style: { fill: 'var(--ea-shadow)', opacity: 'var(--ea-shadow-hi)', transformOrigin: '70px 8px', ...dl },
        })),
    ),
    h('div', { className: 'text-[14px] text-zinc-400 mt-3' }, title),
    hint && h('div', { className: 'text-[12px] text-zinc-600 mt-1' }, hint),
    action && h('div', { className: 'mt-5' }, action),
  );
}

// States a sandbox stays in until something acts on it. Anything else
// (provisioning, starting, stopping, archiving, a state this list does not
// know yet) is in motion, and the sandbox list polls fast while one is shown.
const SETTLED_SANDBOX_STATES = new Set(['running', 'stopped', 'archived', 'failed', 'failed-start', 'error', 'deleted', 'paused']);

// Polls `fn` every `intervalMs` while the document is visible and the deps
// haven't changed. Hidden tabs make no request and a visibility return fires
// once immediately. The interval itself is intentionally simple so teardown
// remains mechanically provable in this large legacy dashboard module.
function usePolling(fn, intervalMs, deps = []) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    // A disabled poll is a real no-op, not setInterval(fn, 0). Several async
    // operation panels opt in only while a durable operation is outstanding.
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return undefined;
    const tick = () => { if (document.visibilityState === 'visible') fn(); };
    const timer = window.setInterval(tick, intervalMs);
    const onVis = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVis);
    tick();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, deps);
}

// ── identity probe — refetches on authedAt bump (org switch / re-login).
// /v1/auth/me works for any auth path: cookie session OR API key. It always
// returns at least {orgId, role}; user + orgs[] + activeOrgId are populated
// when a userId is present (cookie sessions).
function useMe(api, authedAt, boot) {
  const [me, setMe] = useState(null);
  // `nonce` lets callers force a re-fetch of /me WITHOUT bumping authedAt — the
  // latter cascades into refetching sandboxes/quota/etc. Refreshing just the
  // identity snapshot is enough to reconcile a stale orgs[] list (e.g. after
  // another user removes you from an org), so expose a cheap dedicated refresh.
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce(n => n + 1), []);
  useEffect(() => {
    // The session probe already fetched /me for this authedAt: wait for it and
    // use its body rather than asking again. A forced refresh always fetches.
    if (nonce === 0) {
      if (!boot || boot.at !== authedAt) return;
      if (boot.me) { setMe(boot.me); return; }
    }
    let cancelled = false;
    api.get('/v1/auth/me').then(r => !cancelled && setMe(r)).catch(() => {});
    return () => { cancelled = true; };
  }, [api, authedAt, nonce, boot]);
  return [me, refresh];
}

// ── Validation-error helpers ───────────────────────────────────────
// The API returns zod failures as { error, code, issues:[{path,message}] }.
// `issues` carries the per-field detail (e.g. name → "lowercase + . _ - only")
// that the generic top-level `error` ("invalid request body") hides.

// Map an error body to { fieldKey: message } keyed by the first path segment.
function fieldErrorsFrom(body) {
  const out = {};
  const issues = body && typeof body === 'object' ? body.issues : null;
  if (Array.isArray(issues)) for (const it of issues) {
    const key = Array.isArray(it?.path) ? it.path[0] : it?.path;
    if (key != null && out[key] == null && it?.message) out[key] = it.message;
  }
  return out;
}

// One readable line for toasts/banners: "name: lowercase + . _ - only".
// Falls back to the plain `error` string (or a passed Error) when no issues.
function apiErrorSummary(body) {
  const fe = fieldErrorsFrom(body);
  const keys = Object.keys(fe);
  if (keys.length) return keys.map(k => `${k}: ${fe[k]}`).join(' · ');
  if (typeof body === 'string') return body;
  return body?.error || body?.message || '';
}

// A 401 alone does not prove the session is gone. A request that left just
// before a password change carries the cookie that change revoked: on prod
// (2026-10-30) a Billing poll landed inside a 2 s change-password and the
// dashboard dropped a signed-in user to the login gate. Sign out only after any
// credential change in flight has landed AND /v1/auth/me, sent with the cookie
// the browser holds now, refuses too. A probe that fails (network, 5xx) is not
// a sign-out. Concurrent 401s share one probe.
let credentialChange = null;
let signedOutProbe = null;
function trackCredentialChange(p) {
  credentialChange = p;
  p.finally(() => { if (credentialChange === p) credentialChange = null; }).catch(() => {});
  return p;
}
function sessionGone(fetchFn = fetch) {
  signedOutProbe ??= (async () => {
    try { await credentialChange; } catch {}
    try { return (await fetchFn(API + '/v1/auth/me', { credentials: 'include' })).status === 401; }
    catch { return false; }
  })().finally(() => { signedOutProbe = null; });
  return signedOutProbe;
}

// ── API wrapper — cookie-only credentials, no client-stored token. ─
function useApi(onAuthFail) {
  return useMemo(() => {
    const call = async (path, opts = {}) => {
      const { quiet, ...fetchOpts } = opts;
      const headers = { ...(fetchOpts.headers || {}) };
      const r = await fetch(API + path, { ...fetchOpts, headers, credentials: 'include' });
      // 401 = not authenticated → the login gate, once sessionGone() confirms it.
      // 403 = authenticated but NOT authorized (e.g. owner/admin-only action on a
      // stale role) → must surface as a normal error/toast, NOT a surprise logout.
      // Falls through to the !r.ok handler below so the server message reaches the caller.
      if (r.status === 401) { onAuthFail?.(); throw new Error('auth'); }
      const txt = await r.text();
      let body;
      try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
      if (!r.ok) {
        // `err.body` below keeps the raw body so callers can still branch on
        // the machine-readable contract.
        const msg = typeof body === 'string' ? body : (body?.error || `HTTP ${r.status}`);
        // Surface server-side errors as a toast so the user sees them even
        // when the calling component has no inline error UI. Stay quiet on:
        //   - /me probes (401 is the auth gate, not an error)
        //   - 409 conflicts during polling (sandbox in transition state) — every
        //     poll cycle would spam toasts otherwise; the calling component
        //     gets the throw and renders normally.
        //   - calls made with { quiet: true } — the caller renders the error
        //     inline (or handles it as an expected case) and a toast would dup.
        const isMeProbe = path === '/v1/auth/me' || path === '/v1/me';
        const isTransientConflict = r.status === 409;
        // Prefer the per-field zod detail so the toast reads
        // "name: lowercase + . _ - only" instead of "invalid request body".
        if (!isMeProbe && !isTransientConflict && !quiet) toast.error(apiErrorSummary(body) || msg);
        // Carry the full body so callers can render field-level errors inline.
        const err = new Error(msg);
        err.status = r.status;
        err.body = body;
        throw err;
      }
      return body;
    };
    return {
      get:   (p, o)    => call(p, o),
      post:  (p, b, o) => call(p, { method: 'POST',   headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}), ...o }),
      // Third arg mirrors post's: it exists so a caller that renders the error
      // inline can pass { quiet: true } and not get a duplicate toast.
      patch: (p, b, o) => call(p, { method: 'PATCH',  headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}), ...o }),
      put:   (p, raw, o) => call(p, { method: 'PUT', body: raw, ...o }),
      del:   (p, o)       => call(p, { method: 'DELETE', ...o }),
    };
  }, [onAuthFail]);
}

// ── sign-in → dashboard liftoff (app/dashboard/_launch) ──────────
// A successful sign-in flies the launch scene into the dashboard instead of
// cutting to it. An OAuth sign-in leaves the page, so it drops a timestamp
// before the redirect; the dashboard flies a cold liftoff when the round trip
// lands back signed in within LIFTOFF_TTL (split-screen desktop, motion on).
const LIFTOFF_KEY = 'pt-liftoff';
const LIFTOFF_TTL = 10 * 60 * 1000;
const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const markLiftoff = () => { try { sessionStorage.setItem(LIFTOFF_KEY, String(Date.now())); } catch {} };
const clearLiftoff = () => { try { sessionStorage.removeItem(LIFTOFF_KEY); } catch {} };
const takeLiftoff = () => {
  try {
    const at = Number(sessionStorage.getItem(LIFTOFF_KEY) || 0);
    sessionStorage.removeItem(LIFTOFF_KEY);
    return at > 0 && Date.now() - at < LIFTOFF_TTL
      && window.matchMedia('(min-width: 1024px)').matches && !prefersReducedMotion();
  } catch { return false; }
};

// ── login / signup ────────────────────────────────────────────────
// `launching`: signed in, the dashboard is mounting underneath and this
// screen is the overlay flying the liftoff (`cold`: back from OAuth, no form).
// `?next=/ptxp/app`: where a page that sent the user here to sign in wants
// them back. Same-origin paths only (`/x`, never `//host` or a URL), decided
// by the URL parser the redirect itself uses: `/<TAB>/evil.example` passed a
// prefix check, and location.replace strips tabs and newlines into
// `//evil.example` (security review 2026-11-16).
function safeNext() {
  try {
    const n = new URLSearchParams(window.location.search).get('next');
    if (!n || !n.startsWith('/')) return null;
    const u = new URL(n, window.location.origin);
    return u.origin === window.location.origin ? u.pathname + u.search + u.hash : null;
  } catch { return null; }
}

// The sign-in screen's refusals, in words that say what happened and what to do.
// Better Auth answers { code, message }; a code we know gets our sentence, any
// other refusal shows the server's own message. A fetch that never reached the
// API throws a TypeError ("Failed to fetch"), which says nothing to a person.
const AUTH_ERRORS = {
  INVALID_EMAIL_OR_PASSWORD: 'Wrong email or password. Check both and try again.',
  INVALID_EMAIL: 'That email address isn’t valid. Check it for typos.',
  USER_ALREADY_EXISTS: 'An account with this email already exists. Sign in instead.',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'An account with this email already exists. Sign in instead.',
  PASSWORD_TOO_SHORT: 'The password is too short. Use at least 8 characters.',
  PASSWORD_TOO_LONG: 'The password is too long. Use at most 128 characters.',
};
function authError(j, status) {
  if (j?.code && AUTH_ERRORS[j.code]) return AUTH_ERRORS[j.code];
  if (status === 429) return 'Too many attempts. Wait a minute, then try again.';
  return j?.message || j?.error || ('HTTP ' + status);
}
const authCatch = (e) => (e instanceof TypeError ? 'Platinum could not be reached. Check your connection and try again.' : String(e?.message || e));

// One id per sign-in field, from its label: 'Confirm password' -> 'pt-login-confirm-password'. The labels are unique on the screen.
const fieldId = (label) => 'pt-login-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-');

function Login({ onAuthed, launching = false, cold = false, onLaunchDone }) {
  const initialMode = (() => {
    // Back from a password-reset email: straight to choosing the new password.
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('reset') === '1') return 'forgot';
    const hash = (typeof window !== 'undefined' ? window.location.hash : '').replace(/^#/, '').toLowerCase();
    if (hash === 'signup' || hash === 'login') return hash;
    return 'login';
  })();
  const [mode, setMode] = useState(initialMode);   // 'login' | 'signup' | 'forgot'
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // The launch scene reports whether it is up; with it, a sign-in flies the
  // liftoff rather than cutting to the dashboard.
  const [sceneOk, setSceneOk] = useState(false);
  const [dissolving, setDissolving] = useState(false);
  // Landing here signed-out means a pending OAuth liftoff never came back.
  useEffect(() => { if (!launching) clearLiftoff(); }, []);

  // Invite-aware login banner. If the URL carries ?invite=<id> the visitor
  // arrived from an email invite — fetch the public preview so we can show
  // "You were invited to <orgName>. Sign in with the Google account for
  // <email>." above the form. Expired/invalid/consumed invites collapse
  // silently to the normal form (no misleading banner).
  //
  // A valid invite also opens the Sign up tab even when public sign-ups are
  // closed: the server's signup gate already admits an address with a pending
  // invite, so the form is the only thing that was standing in the way. The
  // visitor starts on Sign up (most invitees have no account yet) unless the
  // URL asked for #login.
  const inviteCode = (() => {
    if (typeof window === 'undefined') return null;
    const code = new URLSearchParams(location.search).get('invite');
    return code && /^inv_[A-Za-z0-9]+$/.test(code) ? code : null;
  })();
  const [invitePreview, setInvitePreview] = useState(null);
  useEffect(() => {
    if (!inviteCode) return;
    fetch(API + '/v1/auth/orgs/invites/' + encodeURIComponent(inviteCode) + '/preview')
      .then((r) => r.ok ? r.json() : null)
      .then((j) => {
        if (!j?.valid) return;
        setInvitePreview(j); setEmail(j.email);
        if (window.location.hash.replace(/^#/, '').toLowerCase() !== 'login') setMode('signup');
      })
      .catch(() => {});
  }, []);
  // Server tells us if signups are open (env PT_SIGNUP_MODE). If closed
  // we hide the Sign-up tab + the "Create an account" link so users don't
  // waste time typing into a dead end.
  const [signupsOpen, setSignupsOpen] = useState(true);
  const [accessEmail, setAccessEmail] = useState('');
  const [passwordResetEnabled, setPasswordResetEnabled] = useState(false);
  useEffect(() => {
    fetch(API + '/v1/auth/config').then(r => r.ok ? r.json() : null).then(j => {
      if (j) { setSignupsOpen(!!j.signupsOpen); setAccessEmail(j.accessEmail || ''); setPasswordResetEnabled(!!j.passwordResetEnabled); }
      // If we landed on /dashboard#signup but signups are closed, fall back
      // to the sign-in form so the user isn't stranded on a hidden tab.
      if (j && !j.signupsOpen && initialMode === 'signup' && !inviteCode) setMode('login');
    }).catch(() => {});
  }, []);

  // Better Auth backend. Sign-up at /api/auth/sign-up/email, sign-in at
  // /api/auth/sign-in/email. Returns {token, user} on success — cookie
  // (`__Secure-pt.session_token`) is set by the server with Domain=.platinum.dev
  // so api.platinum.dev and platinum.dev share the session.
  const submitCreds = async (path) => {
    setBusy(true); setErr('');
    try {
      // The name is optional in the form but required by the sign-up endpoint (a
      // missing one is a 400), so a blank one falls back to the email's local part.
      // The API mails the verification link with the sign-up; callbackURL is
      // where that link returns, the same place the Billing strip's resend uses.
      // `ref`: the referral code the link left in localStorage (lib/referral.ts),
      // the fallback for a browser that dropped the pt_ref cookie. The API reads
      // the cookie first and ignores a code that is not one.
      let ref = null;
      try { ref = storedRefCode(window.localStorage); } catch {}
      const body = mode === 'signup'
        ? { email, password, name: fullName(firstName, lastName) || email.split('@')[0], callbackURL: verifyReturnUrl(), ...(ref ? { ref } : {}) }
        : { email, password };
      const r = await fetch(API + '/api/auth/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      });
      const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { j = { error: txt }; }
      if (!r.ok) {
        // Better Auth surfaces { message, code }. Fall back to .error for older shapes.
        setErr(authError(j, r.status));
        return;
      }
      // Cookie set by server. Subsequent requests use credentials:'include'.
      onAuthed({ launch: sceneOk && !prefersReducedMotion() });
    } catch (e) { setErr(authCatch(e)); }
    finally { setBusy(false); }
  };

  // OAuth sign-in. Better Auth's social-providers plugin handles the full
  // redirect dance — we POST to /api/auth/sign-in/social and follow the
  // returned URL. Browser then bounces back to /api/auth/callback/<provider>
  // and the redirect URL lands the user back on our dashboard authenticated.
  const oauthSignIn = async (provider) => {
    setBusy(true); setErr('');
    try {
      const r = await fetch(API + '/api/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          provider,
          // Carry the invite through the redirect, or the auto-accept on the
          // dashboard never sees it and the invitee lands in their personal
          // workspace with the invite still pending.
          callbackURL: window.location.origin + (safeNext() ?? ('/dashboard' + (inviteCode ? '?invite=' + encodeURIComponent(inviteCode) : ''))),
        }),
      });
      const j = await r.json();
      if (j?.url) { markLiftoff(); window.location.href = j.url; return; }
      setErr(j?.message || j?.error || `Sign-in with ${provider === 'github' ? 'GitHub' : provider === 'google' ? 'Google' : provider} could not start. Try again.`);
    } catch (e) { setErr(authCatch(e)); }
    finally { setBusy(false); }
  };

  // Discover which OAuth providers the backend has configured (env-gated).
  // Drives which buttons render below the email form. Empty array = none.
  const [oauthProviders, setOauthProviders] = useState([]);
  useEffect(() => {
    fetch(API + '/v1/auth/config').then(r => r.ok ? r.json() : null).then(j => {
      if (j?.oauthProviders) setOauthProviders(j.oauthProviders);
    }).catch(() => {});
  }, []);

  // Which control started the request in flight, so only that one shows the
  // loader. `busy` itself (the engines' throttle, the lock on every control) is
  // unchanged.
  const [via, setVia] = useState('');
  const switchMode = (id) => (e) => { e.preventDefault(); setMode(id); setErr(''); window.location.hash = id; };

  // One labelled field. The id comes from the label (fieldId), and Field ties
  // the label, help and error to the control (htmlFor, aria-describedby,
  // aria-invalid).
  const fld = (label, type, val, setter, opts = {}) => h(UiField, { id: fieldId(label), label, help: opts.help, error: opts.error, optional: opts.optional },
    opts.reveal
      ? h(UiInputGroup, {
          // `reveal` flips a password field to plain text.
          type: showPw ? 'text' : 'password', name: opts.name,
          value: val, onChange: e => setter(e.target.value),
          autoComplete: opts.autoComplete, autoFocus: !!opts.autoFocus,
          suffix: h('button', {
            type: 'button',
            onClick: () => setShowPw(v => !v),
            className: 'pt-login-reveal',
            title: showPw ? 'Hide password' : 'Show password',
            'aria-label': showPw ? 'Hide password' : 'Show password',
            'aria-pressed': showPw,
          }, h(showPw ? EyeOff : Eye, { strokeWidth: 1.5, 'aria-hidden': true })),
        })
      : h(UiInput, {
          type, name: opts.name,
          value: val, onChange: e => setter(e.target.value),
          placeholder: opts.placeholder, autoFocus: !!opts.autoFocus,
          autoComplete: opts.autoComplete, readOnly: !!opts.readOnly,
        }),
  );

  // Sign-up asks for the password twice: a typo there is otherwise a locked
  // account, and password reset is not available on every deployment.
  const pwMismatch = mode === 'signup' && confirmPw !== '' && confirmPw !== password;
  const canCreds = email && password && (mode !== 'signup' || (password.length >= 8 && confirmPw === password));
  const providers = ['github', 'google'].filter((p) => oauthProviders.includes(p));
  const providerName = { github: 'GitHub', google: 'Google' };

  // Split screen: the launch scene (same 42% pane as the landing's journey)
  // on the left, the form on the right. The engines throttle up while a
  // sign-in is in flight. Below 1024px the pane is hidden and never loads.
  return h('div', { className: 'pt-login' + (launching ? ' is-launching' : '') + (cold ? ' is-cold' : '') + (dissolving ? ' is-dissolving' : '') },
    h(LaunchPane, {
      throttle: busy || launching ? 1 : 0,
      launch: launching, cold,
      onReady: setSceneOk,
      onDissolve: () => setDissolving(true),
      onLaunchEnd: onLaunchDone,
    }),
    h('main', { className: 'pt-login-main', 'aria-hidden': launching ? true : undefined },
      // The wordmark lives in the pane; the form side carries it only when the pane is hidden (< 1024px).
      h('div', { className: 'pt-login-mark pt-login-top' }, h(PtLogo)),
      h('div', { className: 'pt-login-form' },
        // The reset screen is its own form: the sign-in fields stay out of it,
        // or it shows two email boxes and a password with no button.
        mode === 'forgot' ? h(ForgotPassword, { email, onBack: () => setMode('login') }) : h(React.Fragment, null,
          invitePreview && h('div', { className: 'pt-login-note' },
            h('span', { className: 'pt-login-note-label' }, 'Invite'),
            'You were invited to ',
            h('strong', null, invitePreview.orgName || 'a workspace'),
            ' as ',
            h('span', { className: 'pt-login-addr' }, invitePreview.email),
            mode === 'signup' ? '. Create your account to join.' : '. Sign in with that address to join.'),

          h('div', { className: 'pt-login-head' },
            h('h1', { className: 'pt-login-title' }, mode === 'signup' ? 'Create your account' : 'Sign in to Platinum'),
            mode === 'signup' && h('p', { className: 'pt-login-sub' }, 'We email you a link to verify the address.'),
          ),

          h('form', {
            noValidate: true,
            onSubmit: (e) => { e.preventDefault(); if (!canCreds || busy) return; setVia('creds'); submitCreds(mode === 'signup' ? 'sign-up/email' : 'sign-in/email'); },
          },
            h('div', { className: 'pt-login-fields' },
              fld('Email', 'email', email, setEmail, {
                name: 'email', placeholder: 'you@example.com', autoFocus: !(invitePreview && mode === 'signup'),
                // Signing up under any other address would be refused by the signup
                // gate, and the invite can only be accepted by the address it names.
                readOnly: !!invitePreview && mode === 'signup',
                autoComplete: mode === 'signup' ? 'email' : 'username',
              }),
              mode === 'signup' && h('div', { className: 'pt-login-row' },
                fld('First name', 'text', firstName, setFirstName, { name: 'given-name', autoComplete: 'given-name', optional: true }),
                fld('Last name', 'text', lastName, setLastName, { name: 'family-name', autoComplete: 'family-name', optional: true }),
              ),
              h('div', { className: 'pt-login-pw' },
                fld('Password', 'password', password, setPassword, {
                  name: 'password', reveal: true,
                  autoComplete: mode === 'signup' ? 'new-password' : 'current-password',
                  help: mode === 'signup' ? 'At least 8 characters.' : undefined,
                }),
                mode === 'login' && passwordResetEnabled && h('a', {
                  href: '#forgot',
                  onClick: (e) => { e.preventDefault(); setMode('forgot'); setErr(''); },
                  className: 'pt-login-forgot',
                }, 'Forgot password?'),
              ),
              mode === 'signup' && fld('Confirm password', 'password', confirmPw, setConfirmPw, {
                name: 'confirm-password', reveal: true, autoComplete: 'new-password',
                error: pwMismatch ? 'This doesn’t match the password above. Type it again.' : undefined,
              }),
            ),

            h(InlineError, { msg: err, busy, className: 'pt-login-error' }),

            h(UiButton, {
              type: 'submit', variant: 'primary', className: 'pt-login-submit',
              disabled: !canCreds, loading: busy && via === 'creds',
            }, mode === 'signup' ? 'Create account' : 'Sign in'),
          ),

          // OAuth providers — rendered only when the backend has the
          // GOOGLE_CLIENT_ID / GITHUB_CLIENT_ID env vars set. Better Auth's
          // social plugin handles the full redirect flow; we just kick it off.
          providers.length > 0 && h(React.Fragment, null,
            h('div', { className: 'pt-login-or', role: 'separator' }, 'or'),
            h('div', { className: 'pt-login-providers' },
              providers.map((p) => h(UiButton, {
                key: p, variant: 'secondary', className: 'pt-login-provider',
                disabled: busy && via !== p, loading: busy && via === p,
                onClick: () => { setVia(p); oauthSignIn(p); },
              }, p === 'google' && h(GoogleIcon, { size: 16 }), 'Continue with ' + providerName[p])),
            ),
          ),

          mode === 'login' && (signupsOpen || invitePreview) && h('p', { className: 'pt-login-switch' },
            'New to Platinum? ',
            h('a', { href: '#signup', onClick: switchMode('signup') }, 'Create an account'),
          ),
          mode === 'login' && !signupsOpen && !invitePreview && h('div', { className: 'pt-login-note pt-login-closed' },
            h('span', { className: 'pt-login-note-label' }, 'Sign-ups are closed'),
            accessEmail
              ? h(React.Fragment, null, 'To request access, email ',
                  h('a', { href: `mailto:${accessEmail}?subject=${encodeURIComponent('Platinum access request')}` }, accessEmail), '.')
              : 'Sign in with an existing account.'),
          mode === 'signup' && h('p', { className: 'pt-login-switch' },
            'Have an account? ',
            h('a', { href: '#login', onClick: switchMode('login') }, 'Sign in'),
          ),
        ),
      ),
    ),
  );
}

// Forgot-password, by emailed link. (1) POST /api/auth/request-password-reset
// mails a link; (2) the link lands back here as /dashboard?reset=1&token=…
// (or &error=INVALID_TOKEN once it is used or expired), and the token plus the
// new password go to POST /api/auth/reset-password. Every session of the
// account ends with the reset.
const RESET_RETURN = '/dashboard?reset=1';
function resetLinkParams() {
  if (typeof window === 'undefined') return { token: '', linkError: '' };
  const q = new URLSearchParams(window.location.search);
  if (q.get('reset') !== '1') return { token: '', linkError: '' };
  return { token: q.get('token') || '', linkError: q.get('error') || '' };
}
function ForgotPassword({ email: initialEmail, onBack }) {
  const [{ token, linkError }] = useState(resetLinkParams);
  const [step, setStep] = useState(token ? 'reset' : 'request');     // 'request' | 'sent' | 'reset' | 'done'
  const [email, setEmail] = useState(initialEmail || '');
  const [newPw, setNewPw] = useState('');
  const [msg, setMsg] = useState(linkError ? 'This reset link has expired or was already used. Request a new one.' : '');
  const [busy, setBusy] = useState(false);
  // The token must not outlive this screen in the address bar or history.
  const clearLink = () => { try { window.history.replaceState(null, '', '/dashboard#login'); } catch {} };
  const back = () => { clearLink(); onBack(); };

  const requestLink = async () => {
    if (!email) return;
    setBusy(true); setMsg('');
    try {
      const r = await fetch(API + '/api/auth/request-password-reset', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, redirectTo: RESET_RETURN }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg(j.message || j.error || 'Could not send the link. Try again.'); return; }
      setStep('sent');
    } catch (e) { setMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  const submitReset = async () => {
    if (!token || newPw.length < 8) return;
    setBusy(true); setMsg('');
    try {
      const r = await fetch(API + '/api/auth/reset-password', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, newPassword: newPw }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMsg(j.code === 'INVALID_TOKEN' ? 'This reset link has expired or was already used. Request a new one.' : (j.message || j.error || 'Could not reset the password.'));
        if (j.code === 'INVALID_TOKEN') { clearLink(); setStep('request'); }
        return;
      }
      clearLink();
      setStep('done');
    } catch (e) { setMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  };

  // Plain elements with the components/ui classes, not the components: the
  // test renders this block cut out of the page, with only h and useState.
  const head = (title, sub) => h('div', { className: 'pt-login-head' },
    h('h1', { className: 'pt-login-title' }, title),
    sub && h('p', { className: 'pt-login-sub' }, sub));
  const btn = (label, onClick, { variant = 'primary', disabled = false, loading = false } = {}) => h('button', {
    type: 'button', onClick, disabled,
    className: 'ui-btn pt-login-submit' + (variant === 'text' ? ' hit-area-y-3' : ' hit-area-y-[2px]'),
    'data-variant': variant, 'data-size': 'md',
    'data-loading': loading ? '' : undefined, 'aria-busy': loading || undefined,
  }, loading && h('span', { className: 'ui-loader', 'data-size': 'sm', 'aria-hidden': true }, h('span'), h('span'), h('span')), label);
  const back_ = h('p', { className: 'pt-login-switch' }, h('a', { href: '#login', onClick: (e) => { e.preventDefault(); back(); } }, 'Back to sign in'));
  const error = msg && h('div', { role: 'alert', className: 'pt-login-error' }, msg);

  return h('div', null,
    step === 'request' && h('div', null,
      head('Reset your password', 'Enter your account’s email. We send a link to reset your password.'),
      h('div', { className: 'ui-field' },
        h('label', { htmlFor: 'pt-reset-email', className: 'ui-label' }, 'Email'),
        h('input', {
          id: 'pt-reset-email',
          type: 'email', value: email, onChange: e => setEmail(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter') requestLink(); },
          placeholder: 'you@example.com', autoFocus: true, autoComplete: 'username',
          className: 'ui-input',
        }),
      ),
      error,
      btn('Send reset link', requestLink, { disabled: !email || busy, loading: busy }),
      back_,
    ),
    step === 'sent' && h('div', null,
      head('Check your email', h('span', null, 'If an account exists for ', h('span', { className: 'pt-login-addr' }, email), ', a reset link is on its way. The link works for 1 hour.')),
      btn('Back to sign in', back, { variant: 'secondary' }),
    ),
    step === 'reset' && h('div', null,
      head('Choose a new password', 'Every session of this account signs out.'),
      h('div', { className: 'ui-field' },
        h('label', { htmlFor: 'pt-reset-new-password', className: 'ui-label' }, 'New password'),
        h('input', {
          id: 'pt-reset-new-password',
          type: 'password', value: newPw, onChange: e => setNewPw(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter') submitReset(); },
          autoFocus: true, autoComplete: 'new-password', 'aria-describedby': 'pt-reset-new-password-help',
          className: 'ui-input',
        }),
        h('p', { id: 'pt-reset-new-password-help', className: 'ui-help', style: { margin: 0 } }, 'At least 8 characters.'),
      ),
      error,
      btn('Reset password', submitReset, { disabled: newPw.length < 8 || busy, loading: busy }),
      back_,
    ),
    step === 'done' && h('div', null,
      head('Password changed', 'Sign in with the new password.'),
      btn('Back to sign in', back),
    ),
  );
}

// ── sidebar ────────────────────────────────────────────────────────
function Sidebar({ tab, onTab, onLogout, api, me, onSwitchOrg, onCreateOrg, theme, onSetTheme, mobileOpen, onMobileClose }) {
  // Nav is grouped so the (now longer) list doesn't read as one crowded column.
  // Each group is [HEADER, [[hashKey, label], …]]. Compute / Developers / Team /
  // Billing / Account mirror how the sections relate conceptually.
  // Cluster/fleet management lives on /_admin/ for operators — not here. End
  // users (even admin ones) don't need to think about which host their sandbox
  // lands on; that's the scheduler's job.
  // Each item is [hashKey, label, iconKey] — iconKey resolves against `Ico`.
  // Same predicate the AuditLog panel and the server's audit gate use.
  const canViewAudit = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  // Org-creation allowance, straight from GET /v1/auth/me (`orgLimit`), which
  // computes it with the same helper POST /v1/auth/orgs enforces with. Never
  // recount `me.orgs` here: that list is every org the user BELONGS to, while
  // the cap counts only the ones they OWN, so a member of several teams would be
  // wrongly locked out. Absent field (older CP) → no cap, never block the button.
  const orgCap = me?.orgLimit?.cap ?? null;
  const orgOwned = me?.orgLimit?.owned ?? 0;
  const orgCapReached = !!me?.orgLimit && !me.orgLimit.exempt && orgCap != null && orgOwned >= orgCap;
  const groups = [
    ['Compute', [
      ['sandboxes', 'Sandboxes', 'box'],
      ['templates', 'Templates',     'layers'],
      // Volumes only when this org has them (me.features.volumes: object storage
      // on the control plane, the same check every /v1/volumes route answers behind).
      ...(volumesOn(me) ? [['volumes', 'Volumes', 'disk']] : []),
      ...(me?.features?.browsersEnabled ? [['browsers', 'Browsers', 'globe']] : []),
      ...(me?.features?.runnersEnabled ? [['runners', 'Runners', 'resume']] : []),
    ]],
    // EXPERIMENTAL apps — its OWN section directly below Compute so it reads as a
    // distinct thing from sandboxes. (At the arch level an app IS just a persistent
    // sandbox + the thin apps orchestration layer + a stable URL — this separation
    // is purely presentational.) The whole section only renders when
    // flags.apps_enabled is on (me.features.appsEnabled); removable with the feature.
    ...(me?.features?.appsEnabled ? [['Apps', [['apps', 'Apps', 'rocket']]]] : []),
    // Workers: what a cell boots from. Granted per org
    // (me.features.cellRuntimeEnabled) — the same predicate POST /v1/sandboxes
    // refuses a runtime:cell create with and /v1/workers answers 404 behind.
    ...(me?.features?.cellRuntimeEnabled ? [['Workers', [['workers', 'Workers', 'worker']]]] : []),
    // LLM inference. Its own section so it reads as a distinct capability.
    // On for every org; an org switched off (override false) sees why.
    ...(me ? [['Inference', [['inference', 'Inference', 'inference']]]] : []),
    ['Developers', [
      ['apikeys',  'API Keys',  'key'],
      // Org secrets. NOT flag-gated: the feature switch is the control plane's
      // secrets keyring, which this page cannot see from here. A CP without one
      // answers 503 on every /v1/secrets route and the tab renders that as the
      // deployment state it is, rather than as an error.
      ['secrets',  'Secrets',   'lock'],
      ['webhooks', 'Webhooks',  'webhook'],
    ]],
    ['Team', [
      ['organization', 'Organization', 'building'],
      // Audit log is owner/admin only on the server (GET /v1/audit 403s a
      // member). Listing it for everyone made it a dead nav item: a member
      // clicked into a page whose entire content was a refusal notice. Hide the
      // entry instead — the notice still exists for anyone who deep-links.
      ...(canViewAudit ? [['audit', 'Audit log', 'scroll']] : []),
    ]],
    ['Billing', [
      ['billing', 'Billing', 'card'],
    ]],
    ['Account', [
      ['account', 'Account', 'user'],
    ]],
  ];
  // Coming back out of Runners slides the main list in from the left.
  const prevTab = React.useRef(tab);
  const leftRunners = prevTab.current === 'runners' && tab !== 'runners';
  useEffect(() => { prevTab.current = tab; }, [tab]);
  const orgs = me?.orgs ?? [];
  const activeOrg = orgs.find(o => o.id === me?.activeOrgId);
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const [creatingOrg, setCreatingOrg] = useState(false);   // inline "+ Create organization" input in the dropdown
  const [newOrgName, setNewOrgName] = useState('');
  const submitCreateOrg = async () => {
    const n = newOrgName.trim();
    if (!n) return;
    setCreatingOrg(false); setNewOrgName(''); setOrgMenuOpen(false);
    await onCreateOrg?.(n);
  };
  // Click-outside to close — without this, the popover stays open until you
  // click the toggle again, which is jarring after a switch.
  const orgMenuRef = React.useRef(null);
  useEffect(() => {
    if (!orgMenuOpen) return;
    const onClick = (e) => {
      if (orgMenuRef.current && !orgMenuRef.current.contains(e.target)) setOrgMenuOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOrgMenuOpen(false); };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [orgMenuOpen]);
  // Mobile: the rail becomes an overlay drawer behind a hamburger (the
  // desktop layout is untouched — md+ renders exactly the old static aside).
  return h(React.Fragment, null,
    h('div', {
      className: 'fixed inset-0 z-40 bg-black/60 md:hidden transition-opacity duration-200 ' +
        (mobileOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'),
      onClick: onMobileClose,
    }),
    h('aside', {
      // always mounted; on mobile it slides — snappy 200ms ease-out both ways
      className:
        'w-64 shrink-0 border-r border-zinc-900 h-screen overflow-hidden flex flex-col bg-zinc-950 ' +
        'fixed inset-y-0 left-0 z-50 transition-transform duration-200 ease-out will-change-transform ' +
        (mobileOpen ? 'translate-x-0 ' : '-translate-x-full ') +
        'md:static md:z-auto md:translate-x-0 md:transition-none',
    },
    h('div', { className: 'px-4 h-14 flex items-center border-b border-zinc-900 flex-shrink-0 text-zinc-100' },
      h(PtLogo),
    ),
    h('div', { className: 'p-4 border-b border-zinc-900 flex-shrink-0' },
      me?.user && h('div', { className: 'flex items-center gap-2 mb-2' },
        h(Avatar, { user: me.user, size: 32, className: 'frame' }),
        h('div', { className: 'text-[12px] text-zinc-500 truncate min-w-0' },
          h('div', { className: 'text-zinc-300 truncate' }, me.user.name || me.user.email),
          me.user.name && h('div', { className: 'text-zinc-600 truncate text-[11px]' }, me.user.email),
        ),
      ),
      // Org switcher — popover, no page reload. Click-outside / Escape close.
      // Gated on the SESSION, not on activeOrg resolving inside orgs[]: the
      // active org can legitimately be missing from that list (it was deleted
      // out from under you by another owner — the list drops archived orgs, the
      // session still points at one). Hiding the switcher there would take the
      // only way out — switching org, and "+ Create organization" — with it.
      me?.user && h('div', { className: 'relative', ref: orgMenuRef },
        h('button', {
          onClick: () => setOrgMenuOpen(v => !v),
          className: 'w-full text-left frame frame-hover px-2 py-1.5 flex items-center justify-between text-[12px]',
        },
          h('span', { className: 'truncate' },
            activeOrg
              ? h('span', { className: 'text-zinc-200' }, activeOrg.name)
              : h('span', { className: 'text-zinc-500' }, 'No organization'),
          ),
          h('span', { className: 'text-zinc-500 ml-2' }, orgMenuOpen ? '▾' : '▸'),
        ),
        orgMenuOpen && h('div', {
          className: 'absolute z-10 left-0 right-0 mt-1 frame bg-zinc-950 py-1 text-[12px]',
        },
          orgs.map(o => h('button', {
            key: o.id,
            onClick: () => { setOrgMenuOpen(false); if (o.id !== me.activeOrgId) onSwitchOrg(o.id); },
            className: 'w-full text-left px-3 py-1.5 flex items-center justify-between hover:bg-zinc-900',
          },
            h('span', { className: 'truncate' },
              h('span', { className: 'text-zinc-200' }, o.name),
              o.personal && h('span', { className: 'ml-2 text-[10px] text-zinc-600 uppercase' }, 'personal'),
            ),
            o.id === me.activeOrgId
              ? h('span', { className: 'text-brand-500 ml-2' }, '●')
              : h('span', { className: 'text-zinc-600 text-[10px] uppercase ml-2' }, o.role),
          )),
          // + Create organization — the ONLY way to make a new org (the settings
          // page has no create/join; joining is via a shared invite link).
          // Opens the standard Modal — never an inline input crammed into the
          // popover (user-rejected).
          // At the ceiling the button is disabled rather than hidden: a control
          // that vanishes reads as a missing feature, while a disabled one that
          // says why reads as a limit — and the limit is the thing we want
          // understood. `title` carries the reason on hover; aria-disabled keeps
          // it reachable by screen readers, which a bare `disabled` would mute.
          h('div', { className: 'border-t border-zinc-900 mt-1 pt-1' },
            h('button', {
              onClick: (e) => {
                e.stopPropagation();
                if (orgCapReached) return;
                setOrgMenuOpen(false); setCreatingOrg(true);
              },
              disabled: orgCapReached,
              'aria-disabled': orgCapReached || undefined,
              title: orgCapReached
                ? `Organization limit reached (${orgCap}). Delete one to create another.`
                : undefined,
              className: 'w-full text-left px-3 py-1.5 flex items-center gap-2 '
                + (orgCapReached
                  ? 'text-zinc-600 cursor-not-allowed'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100'),
            },
              h('span', { className: 'w-3 text-center text-[14px] leading-none' }, '+'),
              h('span', null, 'Create organization'),
              orgCapReached && h('span', { className: 'ml-auto text-[10px] tabular-nums text-zinc-700' }, `${orgOwned}/${orgCap}`),
            ),
            // The tooltip alone is not enough: it needs a hover, which is a
            // no-op on touch. State the limit inline too, once, in one line.
            orgCapReached && h('div', { className: 'px-3 pb-1 pt-0.5 text-[10.5px] text-zinc-600 leading-snug' },
              `Limit of ${orgCap} reached. Delete one to create another.`),
          ),
        ),
        // modal lives OUTSIDE the orgMenuOpen conditional — closing the
        // popover must not unmount it
        creatingOrg && h(Modal, {
          title: 'Create organization',
          subtitle: 'Sandboxes, templates, and billing are scoped per organization.',
          onClose: () => { setCreatingOrg(false); setNewOrgName(''); },
          footer: h(React.Fragment, null,
            h('button', { className: 'btn-ghost', onClick: () => { setCreatingOrg(false); setNewOrgName(''); } }, 'Cancel'),
            h('button', { className: 'btn-primary', disabled: !newOrgName.trim(), onClick: submitCreateOrg }, 'Create'),
          ),
        },
          h('label', { className: 'text-[11px] uppercase tracking-wide text-zinc-500 block mb-1.5' }, 'Name'),
          h('input', {
            autoFocus: true, value: newOrgName,
            onChange: (e) => setNewOrgName(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submitCreateOrg(); },
            placeholder: 'Acme Inc.',
            className: 'input w-full',
          }),
        ),
      ),
    ),
    // Runners drills in: the rail swaps to Runners' own sections behind a back
    // arrow, and the back arrow returns to this list.
    tab === 'runners' && me?.features?.runnersEnabled
      ? h('nav', { className: 'flex-1 min-h-0 overflow-y-auto py-2' }, h(RunnersNav, { api, Ico, onBack: () => onTab('sandboxes') }))
      : h('nav', { className: 'flex-1 min-h-0 overflow-y-auto py-2' + (leftRunners ? ' rn-nav-return' : '') },
      // Flat item list — no section headers. groups still carries the
      // feature-flag conditionals (apps); we just render every item.
      groups.flatMap(([, items]) => items).map(([k, label, icon]) =>
        h('button', {
          key: k,
          onClick: () => onTab(k),
          // Active accent is an INSET box-shadow, not a border — painted, not
          // laid out, so the row never shifts a pixel between states.
          style: tab === k ? { boxShadow: 'inset 2px 0 0 var(--color-brand-500)' } : undefined,
          className:
            'w-full text-left py-1.5 px-4 text-[14px] flex items-center gap-2.5 ' +
            (tab === k
              ? 'bg-brand-500/10 text-brand-400'
              : 'text-zinc-400 hover:text-zinc-100'),
        },
          h('span', { className: 'shrink-0 text-current opacity-90', 'aria-hidden': 'true' }, Ico[icon]?.()),
          h('span', { className: 'truncate' }, label),
        ),
      ),
    ),
    // PTXP — the cloud-first dev surface (app/ptxp/app); a page, not a tab.
    // Only for an org with PTXP (me.features.ptxpEnabled, flags.ptxp_enabled);
    // for every other org it does not exist (the page answers 404).
    me?.features?.ptxpEnabled && h('a', {
      href: '/ptxp/app',
      className: 'w-full text-left py-1.5 px-4 text-[14px] flex items-center gap-2.5 text-zinc-400 hover:text-zinc-100 flex-shrink-0',
    },
      h('span', { className: 'shrink-0 text-current opacity-90', 'aria-hidden': 'true' }, Ico.shell?.()),
      h('span', { className: 'truncate' }, 'PTXP'),
    ),
    // Docs — a nav-item-styled external link pinned below the scrollable
    // list (it's a page link, not a tab, so it lives outside `groups`)
    h('a', {
      href: '/docs', target: '_blank', rel: 'noopener',
      className: 'w-full text-left py-1.5 px-4 mb-2 text-[14px] flex items-center gap-2.5 text-zinc-400 hover:text-zinc-100 flex-shrink-0',
    },
      h('span', { className: 'shrink-0 text-current opacity-90', 'aria-hidden': 'true' }, Ico.book?.()),
      h('span', { className: 'truncate' }, 'Docs'),
    ),
    // Account footer — sign out + the light/dark toggle. This is logout's single
    // home now (removed from the org dropdown); Account settings live in the
    // Account nav item above.
    h('div', { className: 'p-3 border-t border-zinc-900 flex-shrink-0' },
      // Referrals — the user's own page (ReferralsTab.tsx), deliberately here in
      // the account footer and not in the main nav: it is about the person, not
      // the organization the nav is scoped to.
      h('button', {
        onClick: () => onTab('referrals'),
        'aria-current': tab === 'referrals' ? 'page' : undefined,
        className: 'w-full mb-2 flex items-center gap-2 text-[13px] transition-colors ' +
          (tab === 'referrals' ? 'text-brand-400' : 'text-zinc-400 hover:text-zinc-100'),
      },
        h('span', { className: 'shrink-0', 'aria-hidden': 'true' }, Ico.gift?.()),
        'Referrals',
        h('span', { className: 'ml-auto text-[10px] uppercase tracking-wider text-zinc-600' }, 'earn'),
      ),
    h('div', { className: 'flex items-center justify-between gap-2' },
      h('button', {
        onClick: onLogout,
        className: 'flex items-center gap-2 text-[13px] text-zinc-400 hover:text-red-400 transition-colors',
      },
        h('span', { className: 'shrink-0', 'aria-hidden': 'true' }, Ico.logout?.()),
        'Sign out',
      ),
      h(ThemeToggle, { theme, onSet: onSetTheme }),
    ),
    ),
    ),
  );
}

// ── sandboxes tab ─────────────────────────────────────────────────
// ── reusable table multi-select ─────────────────────────────────────
// Generic, id-keyed row-selection shared by any data-table: a sharp grayscale
// Checkbox (with indeterminate), a floating SelectionBar for bulk actions, the
// selection hook, and a bounded-concurrency runner for the bulk ops. Drop the
// Checkbox into a leading header + row cell, render SelectionBar below the table.
async function runPool(items, limit, fn) {
  const q = items.slice();
  await Promise.all(Array.from({ length: Math.min(limit, q.length) || 0 }, async () => {
    while (q.length) await fn(q.shift());
  }));
}

function useRowSelection() {
  const [sel, setSel] = useState(() => new Set());
  const toggle = useCallback((id) => setSel(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; }), []);
  const setAll = useCallback((ids, on) => setSel(p => { const n = new Set(p); ids.forEach(id => on ? n.add(id) : n.delete(id)); return n; }), []);
  const clear  = useCallback(() => setSel(new Set()), []);
  return { isSel: (id) => sel.has(id), toggle, setAll, clear, size: sel.size };
}

function Checkbox({ checked, indeterminate, onChange, label }) {
  return h('button', {
    type: 'button', role: 'checkbox',
    'aria-checked': indeterminate ? 'mixed' : !!checked, 'aria-label': label || 'select',
    onClick: (e) => { e.stopPropagation(); onChange(); },
    className: 'w-4 h-4 shrink-0 border flex items-center justify-center transition-colors ' +
      // fill is zinc-100 (dark square in light theme, light square in dark theme);
      // the check/dash is zinc-950 so it's the INVERSE of the fill in both themes.
      ((checked || indeterminate) ? 'bg-zinc-100 border-zinc-100 text-zinc-950' : 'border-zinc-700 hover:border-zinc-400'),
  },
    indeterminate
      ? h('span', { className: 'w-2 h-0.5 bg-zinc-950' })
      : checked
        ? h('svg', { width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 3.5, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M20 6L9 17l-5-5' }))
        : null,
  );
}

// Floating bulk-action bar — appears while count>0. Bulk actions are children.
function SelectionBar({ count, onClear, children }) {
  if (!count) return null;
  return h('div', { className: 'fixed bottom-6 left-1/2 -translate-x-1/2 z-40 frame bg-zinc-950 flex items-center gap-1 pl-4 pr-2 py-2 text-[13px]' },
    h('span', { className: 'text-zinc-200 tabular-nums whitespace-nowrap' }, count, ' selected'),
    h('button', { onClick: onClear, className: 'text-zinc-500 hover:text-zinc-200 px-2 text-[12px]', 'aria-label': 'clear selection' }, '✕'),
    h('div', { className: 'w-px self-stretch bg-zinc-800 mx-1' }),
    children,
  );
}

function Sandboxes({ api, me, authedAt }) {
  // Pagination + filter state lives here. Refetched whenever any of these
  // change (debounced for the search box so each keystroke doesn't fire).
  const [data, setData]       = useState({ rows: [], total: 0, has_more: false });
  const [loading, setLoading] = useState(true);
  const [err, setErr]         = useState('');
  // Spawn modal is shared with /_admin (apps/web/shared/spawn-sandbox-modal.js).
  // Caller (this view) owns: visibility, the data the modal selects from
  // (templates / secrets), and what to do post-create (refresh +
  // toast). The form state, lifecycle knobs, and submit wiring live inside
  // the shared module so the two panels can't drift.
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [tpls,     setTpls]       = useState([]);
  const [tplsLoaded, setTplsLoaded] = useState(false);   // false while /v1/templates is in flight → modal shows "loading" vs "no templates"
  const [secrets,  setSecrets]    = useState([]);
  const [volumes,  setVolumes]    = useState([]);
  const gpuEnabled = !!me?.features?.gpuEnabled;
  const volumesEnabled = volumesOn(me);
  const residentialProxyEnabled = !!me?.features?.residentialProxyEnabled;

  const [query, setQuery]     = useState('');
  const debouncedQuery        = useDebounced(query, 300);
  const [stateFilter, setStateFilter] = useState('all');
  const [runtimeFilter, setRuntimeFilter] = useState('all');
  // GET /v1/runtimes, once — drives the list filter and the create modal's picker.
  const [runtimes, setRuntimes] = useState([]);
  const [limit, setLimit]     = useState(50);
  const [offset, setOffset]   = useState(0);
  const { sorted, sort, onSort } = useSorted(data.rows);
  if (!loading) remRows('sbx', sorted.length);   // so next load's skeleton matches this row count

  // Load templates + secrets once + on org switch. Independent GETs
  // run in parallel — none blocks the others.
  useEffect(() => {
    setTplsLoaded(false);
    api.get('/v1/templates').then(rows => setTpls((rows || []).filter(t => t.state === 'ready'))).catch(() => {}).finally(() => setTplsLoaded(true));
    // Org secrets, for the Secrets block in the New-sandbox drawer. `quiet`
    // because a control plane with no keyring 503s every route here — that is a
    // deployment state, not a page failure, and the block simply doesn't render.
    api.get('/v1/secrets?limit=200', { quiet: true })
      .then(r => setSecrets(r?.items || []))
      .catch(() => setSecrets([]));
  }, [api, authedAt]);
  // Volumes for the New-sandbox drawer's mount picker. Re-read on every open so
  // a volume created a moment ago on the Volumes tab is there to pick.
  useEffect(() => {
    if (!volumesEnabled || !spawnOpen) return;
    api.get('/v1/volumes?limit=100', { quiet: true })
      .then(r => setVolumes(r?.volumes || []))
      .catch(() => setVolumes([]));
  }, [api, volumesEnabled, spawnOpen]);

  // Reset to page 1 when filters change.
  useEffect(() => { setOffset(0); }, [debouncedQuery, stateFilter, runtimeFilter, limit]);
  useEffect(() => { api.get('/v1/runtimes').then(r => setRuntimes(r?.runtimes || [])).catch(() => {}); }, [api, authedAt]);

  // When the list last asked, and whether every row it got back had settled
  // (refs: a change must not restart the poll, see below).
  const listAskedAt = useRef(0);
  const listSettled = useRef(false);
  const refresh = useCallback(async () => {
    listAskedAt.current = Date.now();
    const params = new URLSearchParams({ paginated: 'true', limit: String(limit), offset: String(offset) });
    if (stateFilter !== 'all') params.set('state', stateFilter);
    if (runtimeFilter !== 'all') params.set('runtime', runtimeFilter);
    try {
      const r = await api.get(`/v1/sandboxes?${params}`);
      // Client-side narrows the current PAGE by query — for full-corpus search
      // we'd need a server-side filter; the user dashboard list is small enough
      // that this is fine.
      // CELLS ARE NOT SANDBOXES ON THIS PAGE. A cell belongs to a Worker and is
      // shown there with its versions; under "all runtimes" it would read as a
      // microVM with a strange name (2026-09-05: "shop-cell"). Pick the cell
      // runtime explicitly in the filter to see them here anyway.
      const rows = runtimeFilter === 'all' ? r.rows.filter(s => s.runtime !== 'cell') : r.rows;
      listSettled.current = rows.every((s) => SETTLED_SANDBOX_STATES.has(s?.state));
      const q = (debouncedQuery || '').trim().toLowerCase();
      const visible = q ? rows.filter(s =>
        (s.id || '').toLowerCase().includes(q) ||
        (s.name || '').toLowerCase().includes(q) ||
        (s.templateName || s.template_name || s.template || '').toLowerCase().includes(q) ||
        (s.internalIp || '').toLowerCase().includes(q) ||
        JSON.stringify(s.metadata || {}).toLowerCase().includes(q)) : rows;
      setData({ rows: visible, total: r.total - (r.rows.length - rows.length), has_more: r.has_more, unavailableRegions: r.regions?.unavailable || [] });
      setErr('');
    } catch (e) {
      setErr(String(e?.message || e));
    } finally { setLoading(false); }
    // authedAt in deps so org-switch (which bumps it) forces an immediate
    // refetch under the new org context — without it, the cached `refresh`
    // closure would keep the previous org's view alive until next poll tick.
  }, [api, limit, offset, stateFilter, runtimeFilter, debouncedQuery, authedAt]);

  // Initial load + filter change + a poll for the current page only.
  // Pauses while tab is hidden (no wasted fetches; re-fires on focus).
  // A 4 s tick that asks every tick while any row on the page is between
  // states (so a start or stop shows up promptly), and at most every 15 s once
  // every row has settled. Each ask re-reads up to `limit` full sandbox rows
  // from the database (~2.9 KB each), billed as PlanetScale egress; a dashboard
  // left open on a settled page was ~36 KB/s of it (prod 2026-11-05). The
  // interval itself never changes: a poll restarted on every settled/moving
  // flip would ask again at once on each one. Actions refresh immediately.
  // A new filter, page or org (a new `refresh`) asks at once; the tick then
  // skips until its own spacing is due, so that is one ask, not two.
  useEffect(() => { if (document.visibilityState === 'visible') refresh(); }, [refresh]);
  const listTick = useCallback(() => {
    if (Date.now() - listAskedAt.current < (listSettled.current ? 15_000 : 3_500)) return;
    refresh();
  }, [refresh]);
  usePolling(listTick, 4000, [listTick]);

  // Wired into the shared modal. The modal owns the form's submitting state +
  // error rendering; our job is to refresh the list + toast on success.
  const onSpawnCreated = (r) => {
    toast.success(`spawning ${r.name || r.id}${r.warm ? ' · warm' : ''}`);
    setOffset(0); refresh();
  };
  const act = async (id, op, body = {}) => {
    // Optimistic state hint — the API returns immediately but the actual
    // state transition (running → stopping → stopped) is host-driven and
    // takes 1-3s. The previous "pause ok" toast confused users into thinking
    // it had already paused while the row still showed "running".
    const transitionVerb = { pause: 'pausing', resume: 'resuming', start: 'starting', fork: 'forking', archive: 'archiving' }[op] ?? op;
    try {
      await api.post(`/v1/sandboxes/${id}/${op}`, body);
      toast.success(`${transitionVerb} ${id.slice(0, 18)}…`);
      // Optimistically mark the row in a transition state so the badge updates
      // before the next 4 s poll tick. refresh() right after picks up reality.
      setData(d => ({ ...d, rows: d.rows.map(s => s.id === id
        ? { ...s, state: op === 'pause' ? 'stopping' : (op === 'resume' || op === 'start') ? 'starting' : s.state }
        : s) }));
      await refresh();
    } catch { /* toasted */ }
  };
  const fork = (sandbox) => act(sandbox.id, 'fork');
  const del = async (id) => {
    // Two-step: require typing "delete" to avoid one-click oblivion.
    if (!await confirm({
      title: 'Delete sandbox?',
      subtitle: id,
      body: 'The sandbox and its disk are permanently deleted.',
      confirmWord: 'delete', confirmLabel: 'Delete', danger: true,
    })) return;
    try {
      await api.del(`/v1/sandboxes/${id}`);
      toast.success(`deleted ${id.slice(0, 18)}…`);
      // Hide the row immediately so it doesn't reappear for one poll cycle.
      setData(d => ({ ...d, rows: d.rows.filter(s => s.id !== id), total: Math.max(0, d.total - 1) }));
      await refresh();
    } catch { /* toasted */ }
  };

  // Multi-select — page-scoped (cleared on page change). Bulk ops run bounded
  // (≤6) with one summary toast; delete asks once for the whole selection.
  const sel = useRowSelection();
  useEffect(() => { sel.clear(); }, [offset]);
  const bulkAct = async (op) => {
    const ids = sorted.filter(s => sel.isSel(s.id) && (op === 'resume' ? s.state === 'stopped' : op === 'pause' ? s.state === 'running' : true)).map(s => s.id);
    if (!ids.length) { sel.clear(); return; }
    const verb = { resume: 'started', pause: 'stopped' }[op] ?? op;
    let ok = 0, fail = 0;
    await runPool(ids, 6, async (id) => { try { await api.post(`/v1/sandboxes/${id}/${op}`, {}); ok++; } catch { fail++; } });
    toast.success(`${verb} ${ok} sandbox${ok === 1 ? '' : 'es'}${fail ? ` · ${fail} failed` : ''}`);
    sel.clear(); await refresh();
  };
  const bulkDelete = async () => {
    const ids = sorted.filter(s => sel.isSel(s.id)).map(s => s.id);
    if (!ids.length) return;
    if (!await confirm({ title: `Delete ${ids.length} sandbox${ids.length === 1 ? '' : 'es'}?`, body: 'The selected sandboxes and their disks are permanently deleted.', confirmWord: 'delete', confirmLabel: `Delete ${ids.length}`, danger: true })) return;
    let ok = 0, fail = 0;
    await runPool(ids, 6, async (id) => { try { await api.del(`/v1/sandboxes/${id}`); ok++; } catch { fail++; } });
    toast.success(`deleted ${ok} sandbox${ok === 1 ? '' : 'es'}${fail ? ` · ${fail} failed` : ''}`);
    sel.clear(); await refresh();
  };

  // Optional display label. Mirrors the API's validation (apps/api CreateBody /
  // RenameBody) so the user gets instant feedback before the round-trip. Blank
  // is valid → clears the name (the id is shown again).
  const validateSbxName = (v) => {
    const t = (v || '').trim();
    if (!t) return null;
    if (t.length > 63) return 'too long — 63 characters max';
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(t))
      return 'letters, numbers, spaces, dots, underscores, hyphens · must start with a letter or number';
    return null;
  };
  const rename = async (s) => {
    await confirm({
      title: 'Rename sandbox',
      subtitle: s.id,
      body: 'Optional display name. Leave blank to clear it — the id is shown instead.',
      input: {
        label: 'Name',
        placeholder: 'my-sandbox',
        defaultValue: s.name || '',
        maxLength: 63,
        hint: 'Must be unique among your active sandboxes',
        validate: validateSbxName,
      },
      confirmLabel: 'Save',
      // Runs inside the confirm modal; a 409 (name taken) surfaces inline so the
      // user can pick another without losing what they typed.
      action: async (val) => {
        const newName = (val || '').trim() || null;
        if (newName === (s.name ?? null)) return; // no-op, just close
        await api.patch(`/v1/sandboxes/${s.id}`, { name: newName });
        toast.success(newName ? `renamed to ${newName}` : 'name cleared');
        setData(d => ({ ...d, rows: d.rows.map(x => x.id === s.id ? { ...x, name: newName } : x) }));
        await refresh();
      },
    });
  };

  // State filter dropdown — common states; "all" first.
  const STATES = ['all', 'running', 'stopped', 'starting', 'provisioning', 'resuming', 'restoring', 'stopping', 'migrating', 'archiving', 'archived', 'unarchiving', 'failed-start', 'lost'];

  // The sandbox drawer. A row click opens it on its default tab; a quick action
  // (terminal, logs, the ⋯ menu's Files/Snapshots/Network) opens it on that tab.
  const [detailFor, setDetailFor] = useState(null);
  const [detailTab, setDetailTab] = useState(null);
  const openDetail = (s, tab = null) => { setDetailTab(tab); setDetailFor(s); };

  const failedCount = data.rows.filter(s => s.state === 'failed-start').length;
  // Maintenance notices: a host being drained for an update stamps each running
  // compute unit with metadata.maintenance = {reason, restartAfter (epoch s)}.
  // Surface it so the user knows their unit will restart (and resume elsewhere).
  const maint = (data.rows || []).filter(s => s.metadata && s.metadata.maintenance)
    .map(s => ({ id: s.id, ...s.metadata.maintenance }));
  const soonestRestart = maint.length ? Math.min(...maint.map(m => Number(m.restartAfter) || Infinity)) : null;
  const relRestart = (epochSec) => {
    if (!epochSec || !isFinite(epochSec)) return 'soon';
    const mins = Math.round((epochSec * 1000 - Date.now()) / 60000);
    if (mins <= 0) return 'imminently';
    if (mins < 60) return `in ${mins} min`;
    if (mins < 1440) return `in ${Math.round(mins / 60)} h`;
    return `in ${Math.round(mins / 1440)} d`;
  };
  const sweepFailed = async () => {
    if (!await confirm({
      title: `Clear ${failedCount} failed sandbox${failedCount === 1 ? '' : 'es'}?`,
      body: 'They never started — clearing removes the rows and frees their capacity.',
      confirmLabel: 'Clear', danger: true,
    })) return;
    try {
      const r = await api.post('/v1/sandboxes/sweep-failed', {});
      toast.success(`cleared ${r.swept} failed sandbox${r.swept === 1 ? '' : 'es'}`);
      await refresh();
    } catch { /* toasted */ }
  };

  // Spawn modal is rendered via the shared component (see import at the top
  // of this file). Caller threads data + handlers; the modal owns its own
  // form state, submit, and error-rendering. This replaced ~200 lines of
  // inline JSX previously duplicated between this file and admin.html.
  const spawnModal = h(SpawnSandboxModal, {
    open: spawnOpen,
    onClose: () => setSpawnOpen(false),
    onCreated: onSpawnCreated,
    apiPost: (path, body) => api.post(path, body),
    templates: tpls,
    templatesLoaded: tplsLoaded,
    runtimes,
    secrets,
    gpuEnabled,
    residentialProxyEnabled,
    volumes: volumesEnabled ? volumes : [],
    volumesEnabled,
  });

  return h(React.Fragment, null,
    // Clean toolbar — full-width search · state filter · new sandbox. The tab
    // description renders above this row (App shell), like the no-toolbar tabs.
    h('div', { className: 'flex flex-wrap items-center gap-2 mb-4' },
      h('div', { className: 'flex-1 min-w-[260px]' },
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'search sandboxes…' }),
      ),
      h(PlatinumSelect, {
        value: stateFilter, onChange: e => setStateFilter(e.target.value),
        className: 'input', style: { width: 'auto', minWidth: 140 },
        title: 'filter by state',
      },
        STATES.map(s => h('option', { key: s, value: s }, s)),
      ),
      // Only shown once a second runtime exists: a filter with one choice is noise.
      // Planned runtimes have no sandboxes to filter for.
      runtimes.filter(r => r.status !== 'planned').length > 1 ? h(PlatinumSelect, {
        value: runtimeFilter, onChange: e => setRuntimeFilter(e.target.value),
        className: 'input', style: { width: 'auto', minWidth: 130 },
        title: 'filter by runtime',
      },
        h('option', { value: 'all' }, 'all runtimes (cells are under Workers)'),
        runtimes.filter(r => r.status !== 'planned').map(r => h('option', { key: r.key, value: r.key }, (r.label || r.key) + (r.stage ? ` (${r.stage})` : ''))),
      ) : null,
      h('button', {
        onClick: () => setSpawnOpen(true), className: 'btn-primary whitespace-nowrap',
      }, '+ New sandbox'),
    ),
    spawnModal,

    // Prominent banner for failed-start sandboxes. Used to be a tiny ghost
    // button in the corner that operators with 20 failed rows didn't notice;
    // now it's an amber strip across the top of the list.
    failedCount > 0 && h('div', { className: 'frame border-amber-900/60 bg-amber-950/15 px-3 py-2 mb-3 flex items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-amber-300' },
        h('strong', { className: 'font-medium' }, failedCount), ' sandbox',
        failedCount === 1 ? ' ' : 'es ', 'failed to start.',
        h('span', { className: 'text-amber-400 ml-2' }, 'Capacity is held until they\'re cleared.'),
      ),
      h('button', { onClick: sweepFailed, className: 'text-[12px] px-2.5 py-1 frame frame-hover text-amber-200 hover:text-amber-100 whitespace-nowrap' },
        'Clear all ' + failedCount),
    ),

    // Scheduled-maintenance notice — a host is being updated; these units will
    // restart at the deadline and resume automatically on another host.
    maint.length > 0 && h('div', { className: 'frame border-sky-900/60 bg-sky-950/15 px-3 py-2 mb-3' },
      h('span', { className: 'text-[12px] text-sky-300' },
        h('strong', { className: 'font-medium' }, maint.length), ' sandbox',
        maint.length === 1 ? ' is' : 'es are', ' scheduled to restart for host maintenance ',
        h('strong', { className: 'font-medium' }, relRestart(soonestRestart)), '.',
        h('span', { className: 'text-sky-400 ml-2' }, 'They resume automatically on another host — no action needed.'),
        maint[0].reason ? h('span', { className: 'text-sky-400 ml-2 italic' }, '“' + maint[0].reason + '”') : null,
      ),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),
    !!data.unavailableRegions?.length && h('div', { role: 'status', className: 'frame border-amber-700 text-amber-400 text-[13px] px-3 py-2 mb-4' },
      'Some regional sandboxes could not be loaded: ' + data.unavailableRegions.map(r => r.region).join(', ') + '. Showing responding regions.'),

    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            // Select-all for THIS page; indeterminate when a partial subset is selected.
            h('th', { className: 'w-9 pl-3', onClick: (e) => e.stopPropagation() },
              h(Checkbox, {
                checked: sorted.length > 0 && sorted.every(s => sel.isSel(s.id)),
                indeterminate: sorted.some(s => sel.isSel(s.id)) && !sorted.every(s => sel.isSel(s.id)),
                onChange: () => { const all = sorted.length > 0 && sorted.every(s => sel.isSel(s.id)); sel.setAll(sorted.map(s => s.id), !all); },
                label: 'select all',
              })),
            // Merged identity col — sorts by name; nameless units last (￿) so named group.
            h(SortTh, { sort, onSort, k: (s) => (s.name ? s.name.toLowerCase() : '￿' + s.id), label: 'sandbox' }),
            h(SortTh, { sort, onSort, k: 'state',       label: 'state' }),
            h(SortTh, { sort, onSort, k: (s) => s.templateName || s.template_name || s.template, label: 'template' }),
            h(SortTh, { sort, onSort, k: 'region',      label: 'region' }),
            h(SortTh, { sort, onSort, k: (s) => s.lastActivityAt || s.last_activity_at || '', label: 'last active' }),
            h(SortTh, { sort, onSort, k: (s) => s.createdAt || s.created_at, label: 'age' }),
            h('th',   { className: 'text-right' }, 'actions'),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          loading && sorted.length === 0
            ? SkelRows([{ w: 14 }, { w: 200 }, { type: 'badge' }, { w: 130 }, { w: 70 }, { w: 80 }, { w: 50 }, { type: 'btns', n: 3, cls: 'text-right' }], rowMemo('sbx'))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 8, className: 'py-10 text-center' },
                  data.total === 0
                    ? h(EmptyState, {
                        art: EaArt.cube(),
                        title: 'No sandboxes yet.',
                        hint: 'spawn one to get started',
                      })
                    : h('span', { className: 'text-zinc-500' }, 'no matches on this page'),
                ))
              : sorted.map(s => {
                const running = s.state === 'running';
                const stopped = s.state === 'stopped';
                return h('tr', {
                  key: s.id,
                  onClick: () => openDetail(s),
                  className: 'cursor-pointer ' + (sel.isSel(s.id) ? 'bg-zinc-900/70' : 'hover:bg-zinc-900/40'),
                },
                  // Per-row select — stopPropagation so it doesn't open the drawer.
                  h('td', { className: 'w-9 pl-3', onClick: (e) => e.stopPropagation() },
                    h(Checkbox, { checked: sel.isSel(s.id), onChange: () => sel.toggle(s.id), label: 'select ' + s.id })),
                  // Identity — name, or id when unnamed. Full name + id on hover;
                  // clicking the row opens the detail drawer.
                  h('td', { className: 'text-[13px] max-w-[300px]' },
                    h('div', {
                      title: (s.name ? s.name + '  ·  ' : '') + s.id,
                      className: 'truncate ' + (s.name ? 'text-zinc-100' : 'text-zinc-400 font-mono text-[12px]'),
                    }, s.name || s.id),
                  ),
                  h('td', null,
                    h('span', { className: 'badge ' + stateColour(s.state) }, s.state || '?'),
                    // Non-default runtime only: every sandbox was a microVM until
                    // runtimes existed, and badging all of them says nothing.
                    (s.runtime && s.runtime !== 'microvm') ? h('span', {
                      className: 'badge border-violet-800 text-violet-300 ml-1',
                      title: 'runtime: ' + s.runtime,
                    }, s.runtime) : null,
                    // A cell's Worker: the folder it boots from (workers/<name>).
                    s.worker ? h('span', {
                      className: 'badge border-violet-900 text-violet-400 ml-1 font-mono',
                      title: 'worker: ' + s.worker,
                    }, s.worker) : null,
                    (s.metadata && s.metadata.maintenance) ? h('span', {
                      className: 'badge border-sky-700 text-sky-400 ml-1',
                      title: 'restarts for host maintenance ' + relRestart(Number(s.metadata.maintenance.restartAfter)) + ' — resumes automatically',
                    }, '↻') : null,
                  ),
                  // Template — truncated; full on hover.
                  h('td', { className: 'text-zinc-400 text-[13px] max-w-[190px]' },
                    h('div', { className: 'truncate', title: s.templateName || s.template_name || s.template || '' },
                      s.templateName || s.template_name || s.template || '—'),
                  ),
                  h('td', { className: 'text-zinc-500 text-[12px] tabular-nums' }, s.region || '—'),
                  h('td', { className: 'text-zinc-400 text-[13px] whitespace-nowrap' },
                    (s.lastActivityAt || s.last_activity_at)
                      ? fmtDate(s.lastActivityAt || s.last_activity_at)
                      : h('span', { className: 'text-zinc-600' }, '—')),
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(s.createdAt || s.created_at)),
                  // Actions — essentials only (start/stop + terminal); the rest are in
                  // the ⋯ menu. stopPropagation so clicks don't also open the drawer.
                  h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                    // Start/stop toggle + terminal on EVERY row so the action column
                    // never shifts. A box that is not running opens on the tab's Start.
                    running
                      ? h(IconBtn, { icon: 'pause',  label: 'stop',  onClick: () => act(s.id, 'pause') })
                      : h(IconBtn, { icon: 'resume', label: 'start', onClick: () => act(s.id, s.state === 'archived' ? 'start' : 'resume') }),
                    // A cell has no terminal (501 by the runtime gate): its action is the log
                    // read, which opens the drawer on Logs — readable stopped or running.
                    (s.runtime === 'cell')
                      ? h(IconBtn, { icon: 'scroll', label: 'logs', onClick: () => openDetail(s, 'logs') })
                      : h(IconBtn, { icon: 'shell', label: 'terminal', onClick: () => openDetail(s, 'terminal') }),
                    h(RowMenu, {
                      s, running,
                      onOpen: openDetail,
                      onFork: fork, onRename: rename,
                      onArchive: async (x) => {
                        if (await confirm({ title: `Archive ${x.name || x.id}?`, body: 'Frees its host footprint (offloaded to storage). Data is kept and it can be unarchived.', confirmLabel: 'Archive' }))
                          act(x.id, 'archive');
                      },
                      onDelete: del,
                    }),
                  ),
                );
              }),
        ),
      ),
    ),
    // Hide pagination when there's nothing to page through. Otherwise the
    // empty-state CTA gets a "no rows" line stacked under it.
    data.total > 0 && h(Pager, { total: data.total, offset, limit, has_more: data.has_more, onOffset: setOffset, onLimit: setLimit }),

    // Floating bulk-action bar — counts only rows selected on this page.
    (() => {
      const selCount = sorted.filter(s => sel.isSel(s.id)).length;
      const anyStopped = sorted.some(s => sel.isSel(s.id) && s.state === 'stopped');
      const anyRunning = sorted.some(s => sel.isSel(s.id) && s.state === 'running');
      return h(SelectionBar, { count: selCount, onClear: sel.clear },
        anyStopped && h('button', { className: 'btn-ghost text-[12px]', onClick: () => bulkAct('resume') }, 'Start'),
        anyRunning && h('button', { className: 'btn-ghost text-[12px]', onClick: () => bulkAct('pause') }, 'Stop'),
        h('button', { className: 'btn-ghost text-[12px] text-red-400', onClick: bulkDelete }, 'Delete'),
      );
    })(),

    detailFor && h(SandboxDetail, {
      // Re-derive from the live list (4 s poll) so the open panel reflects
      // state changes — e.g. Start flips stopped→running and the terminal mounts.
      s: (data.rows || []).find(x => x.id === detailFor.id) || detailFor,
      api,
      initialTab: detailTab,
      onClose: () => setDetailFor(null),
      onFork: fork, onRename: rename, onDelete: del, act, volumesEnabled,
    }),
  );
}

// Per-row overflow menu (the "⋯"): secondary actions that don't earn an
// always-visible icon (Daytona-style). Owns its open state; a fixed backdrop
// closes it on outside click. stopPropagation so it never triggers row-click.
//
// The menu renders in a portal on <body> with fixed positioning anchored to the
// trigger. The table lives in a `frame overflow-x-auto` wrapper, and CSS forces
// overflow-y to `auto` whenever overflow-x isn't `visible` — so an in-flow
// `absolute` menu got clipped by that wrapper on the bottom rows (Rename/Delete
// lost). Portalling escapes the wrapper; it also flips above the trigger when
// there isn't room below the viewport.
function RowMenu({ s, running, onOpen, onFork, onRename, onArchive, onDelete }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);   // fixed-viewport {top,left}; null until measured
  const isCell = s.runtime === 'cell';
  const btnRef = useRef(null);
  const menuRef = useRef(null);

  // Anchor to the trigger in viewport coords; flip up when the menu would spill
  // past the viewport bottom, and clamp left so it never runs off-screen.
  const place = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const b = btn.getBoundingClientRect();
    const menu = menuRef.current;
    const mh = menu ? menu.offsetHeight : 0;
    const mw = menu ? menu.offsetWidth : 150;
    const gap = 4;
    const flipUp = mh > 0 && b.bottom + gap + mh > window.innerHeight && b.top - gap - mh >= 8;
    const top = flipUp ? Math.max(8, b.top - gap - mh) : b.bottom + gap;
    const left = Math.max(8, Math.min(b.right - mw, window.innerWidth - mw - 8));
    setPos({ top, left });
  }, []);

  // Measure once the menu mounts, and keep it anchored on scroll/resize while
  // open. Escape also closes. Clearing pos on close re-hides until re-measured.
  useEffect(() => {
    if (!open) { setPos(null); return; }
    place();
    const onMove = () => place();
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, place]);

  const item = (label, fn, danger) => h('button', {
    onClick: (e) => { e.stopPropagation(); setOpen(false); fn(); },
    className: 'block w-full text-left px-3 py-1.5 text-[12px] hover:bg-zinc-800/60 ' + (danger ? 'text-red-400' : 'text-zinc-300'),
  }, label);

  return h('span', { className: 'relative inline-block align-middle', onClick: (e) => e.stopPropagation() },
    h('button', { ref: btnRef, onClick: () => setOpen(o => !o), 'aria-label': 'more actions', title: 'more', className: 'icon-btn' }, '⋯'),
    open && typeof document !== 'undefined' && createPortal(
      h(React.Fragment, null,
        h('div', { className: 'fixed inset-0 z-30', onClick: () => setOpen(false) }),
        h('div', {
          ref: menuRef,
          className: 'fixed z-40 min-w-[150px] border border-zinc-800 bg-zinc-950 py-1 shadow-2xl',
          // hidden until measured so the first (unpositioned) paint doesn't flash
          style: pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' },
        },
          // A cell has no files, snapshots or fork (501 by the runtime gate).
          running && !isCell && item('Files',     () => onOpen(s, 'files')),
          running && !isCell && item('Snapshots', () => onOpen(s, 'snapshots')),
          running && item('Network',   () => onOpen(s, 'ports')),
          running && !isCell && item('Fork',      () => onFork(s)),
          item('Rename', () => onRename(s)),
          // Archive frees the box's host footprint (offloaded to S3), keeping
          // its data recoverable. The API requires a STOPPED box, so only offer
          // it there (else it just 409s).
          s.state === 'stopped' && item('Archive', () => onArchive(s)),
          h('div', { className: 'my-1 border-t border-zinc-900' }),
          item('Delete', () => onDelete(s.id), true),
        ),
      ),
      document.body,
    ),
  );
}

// Row-click detail drawer — the full record + every action, so the table itself
// stays lean (no cpu·live / ip / ports columns cluttering every row).
// Copy-to-clipboard icon button with a brief "copied ✓" confirmation so it's
// clear it worked. cursor:pointer comes from the global button rule.
function CopyBtn({ value }) {
  const [done, setDone] = useState(false);
  return h('button', {
    onClick: (e) => { e.stopPropagation(); try { navigator.clipboard.writeText(String(value)); setDone(true); setTimeout(() => setDone(false), 1200); } catch (_) {} },
    title: done ? 'copied' : 'copy', 'aria-label': 'copy',
    className: 'shrink-0 ml-2 ' + (done ? 'text-emerald-500' : 'text-zinc-600 hover:text-zinc-200'),
  },
    done
      ? h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.5, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M20 6L9 17l-5-5' }))
      : h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }),
          h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' })),
  );
}

// Inline resize control (POST /:id/resize) — only a stopped box can change its
// cpu / ram / disk. Self-contained so SandboxDetail stays lean.
function ResizeRow({ api, s, running }) {
  const [cpu, setCpu]   = useState(s.cpu ?? 2);
  const [ram, setRam]   = useState(s.ramMb ?? s.ram_mb ?? 2048);
  const [disk, setDisk] = useState(s.diskGb ?? s.disk_gb ?? 10);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg]   = useState('');
  const apply = async () => {
    setBusy(true); setMsg('');
    try {
      await api.post(`/v1/sandboxes/${s.id}/resize`, { cpu: Number(cpu), ram_mb: Number(ram), disk_gb: Number(disk) });
      setMsg('resized ✓');
    } catch (e) { setMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  return h('div', { className: 'py-3 border-t border-zinc-900' },
    h('div', { className: 'flex items-center justify-between gap-4 mb-2' },
      h('div', null,
        h('div', { className: 'text-zinc-200 text-[13px]' }, 'Resize'),
        h('div', { className: 'text-zinc-600 text-[11px]' }, running ? 'Stop the sandbox to change its resources.' : 'Change vCPU / RAM / disk. Disk can only grow.')),
      h('button', { className: 'btn-secondary text-[12px] shrink-0', disabled: running || busy, onClick: apply }, busy ? 'resizing…' : 'Apply'),
    ),
    h('div', { className: 'grid grid-cols-3 gap-2', style: running ? { opacity: 0.5, pointerEvents: 'none' } : undefined },
      h('div', null, h('div', { className: 'label' }, 'vCPU'),
        h('input', { type: 'number', min: 1, max: 16, value: cpu, onChange: e => setCpu(e.target.value), className: 'input' })),
      h('div', null, h('div', { className: 'label' }, 'RAM (MiB)'),
        h('input', { type: 'number', min: 128, max: 32768, step: 128, value: ram, onChange: e => setRam(e.target.value), className: 'input' })),
      h('div', null, h('div', { className: 'label' }, 'Disk (GiB)'),
        h('input', { type: 'number', min: 1, max: 100, value: disk, onChange: e => setDisk(e.target.value), className: 'input' })),
    ),
    msg && h('div', { className: 'text-[11px] mt-1.5 ' + (msg.includes('✓') ? 'text-emerald-400' : 'text-red-400') }, msg),
  );
}

function SandboxDetail({ s, api, initialTab, onClose, onFork, onRename, onDelete, act, volumesEnabled }) {
  // Right-pane view. On mobile the panel is ONE column and the details column
  // joins the same tab set as 'overview' — so `null` means "whatever this
  // viewport's default is", resolved below without a layout-flashing effect.
  // A quick action names the tab to open on.
  const [tabState, setTab] = useState(initialTab ?? null);
  const mobile = useIsMobile();
  // A cell (runtime 'cell') has no terminal, files or snapshots — those routes
  // answer 501 by the runtime gate — so its workspace opens on its logs, the one
  // thing an operator opens a cell for (the Workers tab's log panel, reused).
  const isCell = (s.runtime || 'microvm') === 'cell';
  const tab = resolveDetailTab(tabState, { isCell, mobile });
  const running = s.state === 'running';
  const stopped = s.state === 'stopped';
  const res = s.metadata && s.metadata.res;
  const fresh = res && res.at && (Date.now() - new Date(res.at).getTime()) < 95000;
  const ports = s.exposedPorts || s.exposed_ports || [];
  const ram = s.ramMb ?? s.ram_mb;
  const fmtStop = (m) => (!m || m <= 0) ? 'disabled' : (m < 60 ? m + 'm' : (m % 60 === 0 ? (m / 60) + 'h' : (m / 60).toFixed(1) + 'h'));
  const fmtDays = (d) => (!d || d <= 0) ? 'disabled' : d + 'd';

  const copyBtn = (val) => val ? h(CopyBtn, { value: val }) : null;

  const kv = (label, val, opts) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end ' + ((opts && opts.mono) ? 'font-mono text-zinc-300 text-[12px]' : 'text-zinc-200') },
      h('span', { className: 'truncate' }, val), (opts && opts.copy) ? copyBtn(opts.copy) : null),
  );
  const section = (title, body) => h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    title ? h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1.5' }, title) : null, body);
  const chip = (text) => h('span', { className: 'inline-flex items-center border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-[12px] text-zinc-300 tabular-nums' }, text);

  // Left column — everything about the sandbox (scrolls independently). On
  // mobile it isn't a column at all: it's the 'overview' tab of the one pane.
  const details = h('div', {
    className: mobile
      ? 'flex-1 min-h-0 overflow-y-auto p-5'
      : 'w-full md:w-[380px] md:shrink-0 overflow-y-auto md:border-r border-zinc-900 p-5',
  },
    // Identity
    h('div', { className: 'min-w-0' },
      h('div', { className: 'text-zinc-100 text-[15px] font-medium truncate' }, s.name || s.id),
      h('div', { className: 'flex items-center text-zinc-600 text-[11px] font-mono mt-0.5' },
        h('span', { className: 'truncate' }, s.id), copyBtn(s.id)),
      // Experimental multi-session workspace: terminals (tmux-persistent) + port previews.
      h('a', { href: '/tabs?id=' + s.id, target: '_blank', rel: 'noopener',
        className: 'inline-flex items-center gap-1 mt-2 text-[11px] text-zinc-400 hover:text-zinc-100',
        title: 'Open a multi-terminal + preview workspace (experimental)' }, 'Open in Tabs ↗'),
    ),
    // Status as a dot + label (info, not a button) with the single Start/Stop
    // action pushed to the right — so the status no longer looks like a button
    // competing with Stop. Delete lives in the Settings tab's Danger zone.
    h('div', { className: 'flex items-center justify-between gap-2 mt-3' },
      h('span', { className: 'flex items-center gap-2 text-[13px]' },
        h('span', { className: 'w-2 h-2 rounded-full ' + stateDotColour(s.state) }),
        h('span', { className: 'text-zinc-200 capitalize' }, (s.state || 'unknown').replace(/_/g, ' ')),
      ),
      stopped && h('button', { className: 'btn-secondary text-[12px]', onClick: () => act(s.id, 'resume') }, 'Start'),
      s.state === 'archived' && h('button', { className: 'btn-secondary text-[12px]', onClick: () => act(s.id, 'start') }, 'Start'),
      running && h('button', { className: 'btn-secondary text-[12px]', onClick: () => act(s.id, 'pause') }, 'Stop'),
    ),
    // Placement
    section(null, h('div', null,
      kv('Region', s.region || '—'),
      kv('Template', s.templateName || s.template_name || s.template || '—', { copy: s.templateName || s.template_name || s.template }),
      kv('IP', s.internalIp || '—', { mono: true, copy: s.internalIp }),
      ports.length ? kv('Ports', ports.map(p => (p.port ?? p)).join(', ')) : null,
      kv('Network', (() => {
        // metadata.network is the current shape; metadata.egress is the
        // pre-existing one and still present on older rows.
        const n = s.metadata?.network;
        if (n) {
          const denyAll = (n.deny || []).includes('0.0.0.0/0');
          const named = (n.allow || []).length + (n.domains || []).length;
          if (denyAll && !named) return 'no egress';
          if (denyAll) return `allow-list (${named})`;
          if ((n.deny || []).length) return `block-list (${n.deny.length})`;
          return (n.rules || []).length ? `open · ${n.rules.length} header rule${n.rules.length === 1 ? '' : 's'}` : 'open';
        }
        const eg = s.metadata?.egress;
        if (!eg) return 'open';
        const c = (eg.cidrs || []).length;
        if (eg.mode === 'deny') return c ? `allow-list (${c})` : 'no egress';
        return (eg.cidrs || []).includes('0.0.0.0/0') ? 'no egress' : (c ? `block-list (${c})` : 'open');
      })()),
      s.forkedFromId ? kv('Forked from', s.forkedFromId, { mono: true, copy: s.forkedFromId }) : null,
    )),
    // Resources
    section('Resources', h('div', { className: 'flex flex-wrap gap-2' },
      (s.runtime && s.runtime !== 'microvm') ? chip(s.runtime + ' runtime') : null,
      chip((s.cpu ?? '—') + ' vCPU'),
      chip((ram != null ? (ram / 1024).toFixed(ram % 1024 === 0 ? 0 : 1) : '—') + ' GiB RAM'),
      chip((s.diskGb ?? s.disk_gb ?? '—') + ' GiB disk'),
      (s.gpus > 0) ? chip(s.gpus + ' GPU') : null,
    )),
    // Volumes: live mounts, with attach/unmount (orgs with Volumes; a cell mounts none)
    volumesEnabled && !isCell ? h(SandboxVolumes, { api, sandbox: s, ui: { Modal, confirm, toast } }) : null,
    // Lifecycle
    section('Lifecycle', h('div', null,
      kv('Auto-stop', fmtStop(s.autoStopMinutes ?? s.auto_stop_minutes)),
      kv('Auto-archive', fmtDays(s.autoArchiveDays ?? s.auto_archive_days)),
      kv('Auto-delete', fmtDays(s.autoDeleteDays ?? s.auto_delete_days)),
    )),
    // Live (running only)
    (running && fresh && res && res.cpuPct != null) ? section('Live', h('div', null,
      kv('CPU', Number(res.cpuPct).toFixed(0) + '%'),
      res.memCurrentBytes != null ? kv('Memory', (res.memCurrentBytes / (1024 ** 3)).toFixed(1) + ' GiB') : null,
    )) : null,
    // Activity
    section('Activity', h('div', null,
      kv('Created', fmtDate(s.createdAt || s.created_at)),
      kv('Last active', (s.lastActivityAt || s.last_activity_at) ? fmtDate(s.lastActivityAt || s.last_activity_at) : '—'),
    )),
  );

  // Right column — a workspace with landing-nav-style tabs above the content.
  // Minified uppercase tabs, active gets a hairline underline. Terminal/Files/
  // Ports/Snapshots need a running box; Settings always renders (Rename/Delete
  // work on a stopped box). key on tab+id so panes remount.
  // Mobile prepends Overview: the strip is then the ONLY way to reach the
  // terminal and friends, which used to be `hidden md:flex` — i.e. simply
  // absent on a phone, leaving the panel a read-only fact sheet.
  // A cell gets Logs where Terminal would be and nothing that 501s (files,
  // snapshots) — decided in detailTabs (WorkersTab.tsx), claimed there.
  const TABS = detailTabs({ isCell, mobile });
  // The Workers tab's log panel, at the drawer's width. It handles a stopped
  // cell itself (409 → "start it to read its logs" with the start button), so
  // it is not behind the running gate below.
  const logsPanel = h('div', { className: 'flex-1 min-h-0 overflow-y-auto p-5', key: 'logs-' + s.id },
    h(CellLogs, { api, ui: { Segmented, IconBtn }, cell: s, busy: '', onStart: () => act(s.id, 'resume'), onClose: () => setTab('settings') }));
  const notRunning = h('div', { className: 'flex-1 flex flex-col items-center justify-center text-center gap-1.5 px-6' },
    h('div', { className: 'w-11 h-11 border border-zinc-800 flex items-center justify-center mb-1 text-zinc-600' },
      h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M4 17l6-6-6-6' }), h('path', { d: 'M12 19h8' }))),
    h('div', { className: 'text-zinc-300 text-[13px]' }, isCell ? 'Cell is not running' : 'Sandbox is not running'),
    h('div', { className: 'text-zinc-600 text-[12px]' }, isCell ? 'Start it to see its network. Its logs are readable from the Logs tab.' : 'Start it to open a terminal or browse files.'),
    stopped ? h('button', { className: 'btn-primary text-[12px] mt-3', onClick: () => act(s.id, 'resume') }, 'Start sandbox') : null,
    s.state === 'archived' ? h('button', { className: 'btn-primary text-[12px] mt-3', onClick: () => act(s.id, 'start') }, 'Start sandbox') : null,
  );
  // Settings tab — management + danger zone. Renders regardless of run state.
  const settingsRow = (title, desc, btn) => h('div', { className: 'flex items-center justify-between gap-4 py-3 border-t border-zinc-900' },
    h('div', { className: 'min-w-0' },
      h('div', { className: 'text-zinc-200 text-[13px]' }, title),
      h('div', { className: 'text-zinc-600 text-[11px]' }, desc),
    ),
    btn,
  );
  const settingsPanel = h('div', { className: 'flex-1 min-h-0 overflow-y-auto p-5' },
    h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1' }, 'Management'),
    settingsRow('Rename', "Change this sandbox's display name.",
      h('button', { className: 'btn-secondary text-[12px] shrink-0', onClick: () => onRename(s) }, 'Rename')),
    settingsRow('Fork', running ? 'Create a running copy from its current state.' : 'Start the sandbox to fork it.',
      h('button', { className: 'btn-secondary text-[12px] shrink-0', onClick: () => onFork(s), disabled: !running }, 'Fork')),
    h(ResizeRow, { api, s, running }),
    h('div', { className: 'mt-6' },
      h('div', { className: 'text-[10px] uppercase tracking-wider text-red-400 mb-1' }, 'Danger zone'),
      settingsRow('Delete sandbox', 'Permanently remove this sandbox and its data.',
        h('button', { className: 'btn-danger text-[12px] shrink-0', onClick: () => { onDelete(s.id); onClose(); } }, 'Delete')),
    ),
  );
  // bg-zinc-950 (not a raw hex) so it flips to near-white under .pt-light; the
  // terminal surface itself stays dark (TerminalPane keeps its own dark bg).
  const workspace = h('div', {
    className: (mobile ? 'flex ' : 'hidden md:flex bg-zinc-950 ') + 'flex-1 min-h-0 min-w-0 flex-col',
  },
    h(PaneTabs, { tabs: TABS, active: tab, onSelect: setTab }),
    tab === 'overview'
      ? details
      : tab === 'settings'
        ? settingsPanel
        : tab === 'logs'
          ? logsPanel
        : !running
          ? notRunning
          : tab === 'files'
            ? h('div', { className: 'flex-1 min-h-0', key: 'files-' + s.id }, h(FilesModal, { api, sandbox: s }))
            : tab === 'ports'
              ? h('div', { className: 'flex-1 min-h-0', key: 'ports-' + s.id }, h(PortsModal, { api, sandbox: s }))
              : tab === 'snapshots'
                ? h('div', { className: 'flex-1 min-h-0', key: 'snaps-' + s.id }, h(SnapshotsModal, { api, sandbox: s }))
                : h(TerminalPane, { sandbox: s, key: 'term-' + s.id }),
  );

  // Desktop = details column + workspace side by side. Mobile = workspace only,
  // with the details column living inside it as the Overview tab.
  return h(Drawer, { title: 'Sandbox details', onClose, width: 'min(1180px, 94vw)', flush: true },
    mobile ? workspace : h(React.Fragment, null, details, workspace));
}

// Snapshots modal — list snapshots for a sandbox + take new + delete + restore.
// Wraps GET/POST/DELETE /v1/sandboxes/:id/snapshots(/:snapId) and POST /:id/restore.
// FilesModal — browses the whole guest filesystem via /v1/sandboxes/:id/files
// (vsock RPC, absolute paths anywhere: /workspace, /etc, /root, ...). Opens on
// /workspace and falls back to / when the template has no /workspace.
function FilesModal({ api, sandbox }) {
  const [cwd, setCwd]   = useState('/workspace');
  const [rows, setRows] = useState(null);
  const [err, setErr]   = useState('');
  const [busy, setBusy] = useState(false);
  const fileInputRef    = React.useRef(null);

  const base = `/v1/sandboxes/${sandbox.id}/files`;
  const childPath = (name) => (cwd === '/' ? '/' + name : (cwd || '') + '/' + name);
  const fileUrl = (p) => `${base}?path=${encodeURIComponent(p)}`;

  const refresh = useCallback(async () => {
    try {
      // quiet: this modal renders errors inline, and the expected
      // /workspace-missing 404 below shouldn't flash a toast at all.
      const r = await api.get(`${base}/list?path=${encodeURIComponent(cwd || '/')}`, { quiet: true });
      const sorted = (r.entries || []).slice().sort((a, b) =>
        (Number(b.is_dir) - Number(a.is_dir)) || a.name.localeCompare(b.name));
      setRows(sorted); setErr('');
    } catch (e) {
      // /files/list 404s if cwd doesn't exist (e.g. /workspace on a base
      // template, which the agent surfaces as ENOENT). Fall back gracefully
      // to /. Match on the status code — the thrown message is the server's
      // error string ("open /workspace: no such file or directory"), which
      // never contains "404".
      if (cwd !== '/' && e?.status === 404) {
        setCwd('/'); return;
      }
      setErr(String(e?.message || e)); setRows([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sandbox.id, cwd]);
  useEffect(() => { refresh(); }, [refresh]);

  const enter = (entry) => {
    if (!entry.is_dir) return;
    setCwd(childPath(entry.name));
  };
  const download = async (entry) => {
    const p = childPath(entry.name);
    try {
      setBusy(true);
      const r = await fetch(fileUrl(p), { credentials: 'include' });
      if (!r.ok) throw new Error(`download ${r.status}: ${await r.text().catch(() => '')}`);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = entry.name;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) { toast.error(String(e?.message || e)); } finally { setBusy(false); }
  };
  const upload = async (files) => {
    if (!files || files.length === 0) return;
    const all = Array.from(files);
    setBusy(true);
    try {
      for (const f of all) {
        const r = await fetch(fileUrl(childPath(f.name)), { method: 'PUT', credentials: 'include', body: f });
        if (!r.ok) throw new Error(`upload ${f.name}: ${r.status} ${r.statusText}`);
      }
      toast.success(`uploaded ${all.length} file${all.length === 1 ? '' : 's'}`);
      await refresh();
    } catch (e) { toast.error(String(e?.message || e)); } finally { setBusy(false); }
  };
  const onDrop = (e) => { e.preventDefault(); e.stopPropagation(); upload(e.dataTransfer?.files); };
  const onDragOver = (e) => { e.preventDefault(); };
  const mkdir = async () => {
    const name = prompt('New directory name:');
    if (!name) return;
    try { await api.post(`${base}/mkdir?path=${encodeURIComponent(childPath(name))}`, {}); await refresh(); }
    catch (e) { toast.error(String(e?.message || e)); }
  };
  const del = async (entry) => {
    const p = childPath(entry.name);
    if (!await confirm({
      title: `Delete ${entry.is_dir ? 'directory tree' : 'file'}?`,
      body: p, confirmLabel: 'Delete', danger: true,
    })) return;
    try {
      await api.del(`${fileUrl(p)}${entry.is_dir ? '&recurse=true' : ''}`);
      await refresh();
    } catch (e) { toast.error(String(e?.message || e)); }
  };

  const fmtBytes = (n) => {
    if (n == null) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MiB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
  };

  // Toolbar actions (folder/upload/refresh). The hidden file input lives here.
  const toolbar = h(React.Fragment, null,
    h('input', { type: 'file', multiple: true, ref: fileInputRef, style: { display: 'none' },
      onChange: e => { upload(e.target.files); e.target.value = ''; } }),
    h('button', { className: 'btn-ghost text-[12px]', onClick: mkdir, disabled: busy }, '+ folder'),
    h('button', { className: 'btn-ghost text-[12px]', onClick: () => fileInputRef.current?.click(), disabled: busy }, busy ? 'working…' : '↑ upload'),
    h('button', { className: 'btn-ghost text-[12px]', onClick: refresh, disabled: busy }, '↻ refresh'),
  );
  const body = h('div', { onDrop, onDragOver, className: 'flex flex-col gap-2' },
      // Clickable breadcrumb. Each segment jumps to that level — no .. button.
      h('nav', { className: 'flex items-center gap-1 text-[12px] font-mono flex-wrap', 'aria-label': 'path' },
        (() => {
          const parts = cwd.split('/').filter(Boolean);
          const crumb = (label, target, isLast) => h('button', {
            key: target || '_root',
            onClick: () => setCwd(target),
            disabled: isLast,
            className: 'px-1 py-0.5 ' + (isLast
              ? 'text-zinc-200 cursor-default'
              : 'text-zinc-400 hover:text-brand-300 hover:underline cursor-pointer'),
          }, label);
          const sep = (key) => h('span', { key: 'sep-' + key, className: 'text-zinc-600' }, '/');
          const out = [crumb('/', '/', parts.length === 0)];
          let acc = '';
          parts.forEach((p, i) => {
            acc = acc + '/' + p;
            out.push(sep(i));
            out.push(crumb(p, acc, i === parts.length - 1));
          });
          return out;
        })(),
      ),
      err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2' }, err),
      h('div', { className: 'frame' },
        rows === null
          ? h('table', { className: 'w-full data-table' },
              h('thead', { className: 'bg-zinc-950 text-zinc-500' }, h('tr', null,
                h('th', null, 'name'), h('th', null, 'size'), h('th', { className: 'text-right' }, 'actions'))),
              h('tbody', { className: 'divide-y divide-zinc-900' },
                SkelRows([{ w: 200 }, { w: 60, num: true }, { type: 'btns', n: 2, cls: 'text-right' }], 6)))
          : rows.length === 0
            ? h('div', { className: 'p-8 text-center text-zinc-500 text-[12px]' }, 'Empty directory. Drop files here to upload.')
            : h('table', { className: 'w-full data-table' },
                h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                  h('tr', null,
                    h('th', { className: 'text-left' }, 'name'),
                    h('th', { className: 'text-right' }, 'size'),
                    h('th', { className: 'text-right' }, 'actions'),
                  )),
                h('tbody', { className: 'divide-y divide-zinc-900' },
                  rows.map(r => h('tr', { key: r.name },
                    h('td', { className: r.is_dir ? 'text-brand-400 cursor-pointer text-[13px]' : 'text-zinc-200 text-[13px]',
                              onClick: () => enter(r) },
                      r.is_dir ? '📁 ' : '📄 ', r.name),
                    h('td', { className: 'text-right text-zinc-500 text-[12px] tabular-nums' }, r.is_dir ? '—' : fmtBytes(r.size)),
                    h('td', { className: 'text-right whitespace-nowrap' },
                      !r.is_dir && h(IconBtn, { icon: 'download', label: 'download', onClick: () => download(r) }),
                      h(IconBtn, { icon: 'trash', label: 'delete', onClick: () => del(r), danger: true }),
                    ),
                  )),
                )),
      ),
    );
  // The sandbox drawer's Files tab: the browser + a compact toolbar.
  return h('div', { className: 'flex flex-col h-full min-h-0 p-3 gap-2 overflow-y-auto' },
    h('div', { className: 'flex items-center gap-2 shrink-0' }, toolbar),
    body,
  );
}

function SnapshotsModal({ api, sandbox }) {
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState('');
  const refresh = useCallback(async () => {
    try { const r = await api.get(`/v1/sandboxes/${sandbox.id}/snapshots`); setRows(r); setErr(''); }
    catch (e) { setErr(String(e?.message || e)); }
  }, [api, sandbox.id]);
  useEffect(() => { refresh(); }, [refresh]);
  const take = async () => {
    setBusy(true);
    try { const r = await api.post(`/v1/sandboxes/${sandbox.id}/snapshot`, {});
          toast.success(`snapshot ${r.id} (${(r.size_bytes/1024/1024).toFixed(0)}MB · ${r.took_ms}ms${r.signed ? ' · signed' : ''})`);
          await refresh();
    } catch { /* toasted */ } finally { setBusy(false); }
  };
  const del = async (sid) => {
    if (!await confirm({
      title: 'Delete snapshot?', body: sid + '\nFrees the underlying disk on the host.',
      confirmLabel: 'Delete', danger: true,
    })) return;
    try { await api.del(`/v1/sandboxes/${sandbox.id}/snapshots/${sid}`); toast.success('deleted'); await refresh(); }
    catch { /* toasted */ }
  };
  const restore = async (sid) => {
    if (!await confirm({
      title: 'Restore from snapshot?',
      body: `Sandbox ${sandbox.id}\nfrom snapshot ${sid}\n\nThe sandbox's live state (memory, running processes, scratch files) is replaced with the snapshot.`,
      confirmLabel: 'Restore', danger: true,
    })) return;
    try { await api.post(`/v1/sandboxes/${sandbox.id}/restore`, { snapshot_id: sid }); toast.success('restoring'); }
    catch { /* toasted */ }
  };
  // Clone = a brand-new, separately-billed sandbox from this snapshot; the
  // original is untouched (vs restore, which replaces this box in place).
  const clone = async (sid) => {
    if (!await confirm({
      title: 'Clone into a new sandbox?',
      body: `A new sandbox is created from snapshot ${sid} — same resources as ${sandbox.id}, billed separately. The original is untouched.`,
      confirmLabel: 'Clone',
    })) return;
    try { const r = await api.post(`/v1/sandboxes/${sandbox.id}/clone`, { snapshot_id: sid }); toast.success(`cloned → ${r.id || 'new sandbox'}`); }
    catch { /* toasted */ }
  };
  const body = h(React.Fragment, null,
    err && h('div', { className: 'text-red-400 text-[12px] mb-2' }, err),
    h('div', { className: 'flex justify-between items-center mb-3' },
      h('div', { className: 'text-[12px] text-zinc-500' }, 'A snapshot captures the full state of the sandbox — restore it at any time.'),
      h('button', { onClick: take, disabled: busy, className: 'btn-primary text-[12px]' }, busy ? 'snapshotting…' : '+ snapshot now'),
    ),
    rows == null ? h('table', { className: 'w-full data-table text-[12px]' },
        h('thead', { className: 'text-zinc-500' }, h('tr', null,
          h('th', null, 'id'), h('th', null, 'size'), h('th', null, 'created'), h('th', { className: 'text-right' }, 'actions'))),
        h('tbody', null, SkelRows([{ w: 140 }, { w: 60, num: true }, { w: 100 }, { type: 'btns', n: 3, cls: 'text-right' }], 6)))
      : rows.length === 0 ? h('div', { className: 'text-zinc-500 text-[12px] text-center py-6' }, 'no snapshots yet')
      : h('table', { className: 'w-full data-table text-[12px]' },
          h('thead', { className: 'text-zinc-500' },
            h('tr', null, h('th', null, 'id'), h('th', null, 'size'), h('th', null, 'created'), h('th', { className: 'text-right' }, 'actions'))),
          h('tbody', { className: 'divide-y divide-zinc-900' }, rows.map(s =>
            h('tr', { key: s.id },
              h('td', { className: 'font-mono text-zinc-300' }, s.id),
              h('td', { className: 'tabular-nums text-zinc-400' }, ((s.sizeBytes ?? s.size_bytes ?? 0) / 1024 / 1024).toFixed(0), ' MiB'),
              h('td', { className: 'text-zinc-500' }, fmtDate(s.createdAt || s.created_at)),
              h('td', { className: 'text-right whitespace-nowrap' },
                h('button', { onClick: () => clone(s.id),   className: 'btn-ghost text-[11px] mr-1' }, 'clone'),
                h('button', { onClick: () => restore(s.id), className: 'btn-ghost text-[11px] mr-1' }, 'restore'),
                h('button', { onClick: () => del(s.id),    className: 'btn-ghost text-[11px] text-red-400' }, 'delete'),
              ),
            ),
          )),
        ),
  );
  return h('div', { className: 'flex flex-col h-full min-h-0 p-4 overflow-y-auto' }, body);
}

// ── network policy ────────────────────────────────────────────────
// POST /:id/network (replace semantics) + GET /:id/network.
//
// The model is small but its semantics are the kind people get wrong, so the
// panel is built around making the CURRENT EFFECT legible rather than around
// the fields:
//   - one plain-English sentence, recomputed as you type, says what the policy
//     will actually do;
//   - entries are validated inline against the same rules the API enforces, so
//     "domains can't go in the block list" is answered before you hit Apply;
//   - a domain allow-list is meaningless unless everything else is blocked, and
//     the API rejects that combination — so the panel offers the fix inline
//     instead of letting you discover it as a 400.

// Mirror of the server validators (apps/api/src/api/network.ts). Kept in sync
// deliberately: the API is authoritative, this exists so the common mistakes
// are caught before a round-trip.
const OCTET_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function classifyEntry(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return { kind: 'bad', error: 'empty' };
  // Digits and dots only means it is being offered as an address — validate it
  // as one so a typo like "1.1.1" fails here rather than silently never
  // matching anything.
  if (/^[0-9./]+$/.test(s)) {
    const [ip, pfxRaw] = s.split('/');
    const o = ip.split('.');
    if (o.length !== 4 || !o.every(x => OCTET_RE.test(x))) return { kind: 'bad', error: 'not a valid IPv4 address' };
    const pfx = pfxRaw === undefined ? 32 : Number(pfxRaw);
    if (!Number.isInteger(pfx) || pfx < 0 || pfx > 32) return { kind: 'bad', error: 'prefix must be 0–32' };
    const n = ((+o[0] << 24) >>> 0) + (+o[1] << 16) + (+o[2] << 8) + +o[3];
    const hostMask = pfx === 32 ? 0 : (0xffffffff >>> pfx);
    if ((n & hostMask) !== 0) return { kind: 'bad', error: 'has host bits set — use the network address' };
    if (+o[0] === 10 && +o[1] === 42 && pfx >= 16) return { kind: 'bad', error: 'that is the sandbox subnet — neighbours are always isolated' };
    return { kind: 'cidr', value: `${o.join('.')}/${pfx}` };
  }
  let d = s.replace(/\.$/, '');
  const wild = d.startsWith('*.');
  if (wild) d = d.slice(2);
  if (!d) return { kind: 'bad', error: 'empty domain' };
  if (d.length > 253) return { kind: 'bad', error: 'too long' };
  if (/[^a-z0-9.-]/.test(d)) return { kind: 'bad', error: 'letters, digits, - and . only (use punycode for IDN)' };
  if (!d.split('.').every(l => LABEL_RE.test(l))) return { kind: 'bad', error: 'not a valid hostname' };
  return { kind: 'domain', value: (wild ? '*.' : '') + d };
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection',
  'upgrade', 'keep-alive', 'te', 'trailer', 'expect', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection']);

function headerError(name, value) {
  if (!name && !value) return null;
  if (!name || !HEADER_NAME_RE.test(name)) return 'invalid header name';
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) return `${name} controls message framing and can't be set`;
  if (/[\r\n]/.test(value)) return 'value can\'t contain a line break';
  if (value.length > 1024) return 'value too long';
  return null;
}

// Entry chips with inline validation. Beats a textarea here: each value is a
// discrete thing that is individually valid or not, and the error belongs next
// to the value that caused it.
function EntryChips({ items, onChange, placeholder, allow, disabled }) {
  const [draft, setDraft] = useState('');
  const commit = (raw) => {
    const parts = String(raw).split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
    if (!parts.length) return;
    onChange([...items, ...parts.filter(p => !items.includes(p))]);
    setDraft('');
  };
  return h('div', { className: 'frame bg-black/20 px-2 py-2 flex flex-wrap gap-1.5 items-center min-h-[var(--ctl-h)]' },
    items.map((it, i) => {
      const c = classifyEntry(it);
      // 'host' / 'header' are the Secrets tab's modes: `allow` takes EXACT
      // hostnames (never a wildcard, never an address) and `headers` takes
      // header names. Both delegate to the very validators that tab gates its
      // submit button on, so a red chip and a disabled button cannot disagree.
      const rejected =
          allow === 'host'   ? secretAllowEntryProblem(it)
        : allow === 'header' ? secretHeaderEntryProblem(it)
        : c.kind === 'bad'   ? c.error
        : (allow === 'cidr' && c.kind === 'domain') ? 'the block list takes addresses only — put hostnames in Reachable'
        : null;
      return h('span', {
        key: it + i, title: rejected || undefined,
        className: 'inline-flex items-center gap-1.5 border px-2 py-0.5 text-[12px] font-mono ' +
          (rejected ? 'border-red-900/70 bg-red-950/30 text-red-300' : 'border-zinc-800 bg-zinc-950 text-zinc-300'),
      },
        it,
        !disabled && h('button', {
          type: 'button', 'aria-label': `remove ${it}`,
          className: 'text-zinc-600 hover:text-zinc-200 leading-none',
          onClick: () => onChange(items.filter((_, j) => j !== i)),
        }, '×'),
      );
    }),
    !disabled && h('input', {
      value: draft, placeholder: items.length ? '' : placeholder, spellCheck: false,
      onChange: e => setDraft(e.target.value),
      onKeyDown: e => {
        if (e.key === 'Enter' || e.key === ',' || e.key === ' ') { e.preventDefault(); commit(draft); }
        else if (e.key === 'Backspace' && !draft && items.length) onChange(items.slice(0, -1));
      },
      onBlur: () => commit(draft),
      className: 'flex-1 min-w-[10rem] bg-transparent outline-none text-[12px] font-mono text-zinc-200 placeholder:text-zinc-600',
    }),
  );
}

// What a control-plane-derived transform header reads as on the way out of the
// API (REDACTED_SECRET_HEADER in apps/api/src/api/network.ts). A MARKER, not a
// value: the write path refuses it, because a rule derived from an org-secret
// binding is not part of the policy the tenant owns.
const ORG_SECRET_MARKER = '<org-secret>';

// A read-back `rules` map → the flat [{host, name, value}] row shape.
const netRuleRows = (rules) => {
  const rs = [];
  for (const [host, list] of Object.entries(rules || {}))
    for (const [name, value] of Object.entries(list?.[0]?.transform?.headers || {})) rs.push({ host, name, value });
  return rs;
};

// Keep or drop each header of a `rules` map by its VALUE, dropping any host left
// with no header at all (an empty rule is not a rule).
const netFilterRules = (rules, keep) => {
  const out = {};
  for (const [host, list] of Object.entries(rules || {})) {
    const headers = Object.fromEntries(Object.entries(list?.[0]?.transform?.headers || {}).filter(([, v]) => keep(v)));
    if (Object.keys(headers).length) out[host] = [{ transform: { headers } }];
  }
  return out;
};

// THE half of the read-back that POST replaces — the tenant's own fields.
//
// GET /:id/network reports the policy IN FORCE, which includes the transform
// rules derived from this sandbox's live org-secret bindings. Those are not
// writable: their values come back as the marker above, and the write path
// refuses one. Editable state built from the in-force view therefore posted a
// derived rule straight back, and EVERY Apply on a sandbox with a binding
// failed — including an Apply that changed nothing.
//
// A current control plane answers with `owned`, which is exactly that half.
// Against one that does not, fall back to the top-level fields with the derived
// headers dropped: the same set, minus what this panel cannot author.
const netOwnedView = (v) => v?.owned ?? {
  allow_out: v?.allow_out || [],
  deny_out:  v?.deny_out  || [],
  rules:     netFilterRules(v?.rules, x => x !== ORG_SECRET_MARKER),
  residential_proxy: v?.residential_proxy,
};

// The other half: what the control plane derived. Only rules and domains are
// ever derived, so the fallback is the complement of the one above.
const netManagedView = (v) => v?.managed ?? {
  allow_out: [],
  rules: netFilterRules(v?.rules, x => x === ORG_SECRET_MARKER),
  bindings: 0,
};

// One actionable line out of a policy refusal.
//
// The write path answers a schema failure with `String(zodError.message)`, and a
// ZodError's message is a pretty-printed JSON array of issues. Rendering that
// raw puts a JSON blob in the red banner where one sentence belongs — and for a
// derived-rule refusal that sentence is the whole value of the answer.
function networkErrorText(e) {
  const body = e?.body;
  const raw = String(body?.error ?? e?.message ?? e ?? '');
  const pick = (issues) => {
    const lines = [];
    for (const it of issues) if (it && typeof it.message === 'string') lines.push(it.message);
    return [...new Set(lines)].slice(0, 3).join(' · ');
  };
  if (Array.isArray(body?.issues)) { const s = pick(body.issues); if (s) return s; }
  const t = raw.trim();
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const parsed = JSON.parse(t);
      const s = pick(Array.isArray(parsed) ? parsed : [parsed]);
      if (s) return s;
    } catch { /* not a serialized issue list — the raw string is the message */ }
  }
  return apiErrorSummary(body) || raw;
}

function NetworkSection({ api, sandboxId, onApplied }) {
  const [loaded, setLoaded]   = useState(null);   // policy as the server has it
  const [allow, setAllow]     = useState([]);
  const [deny, setDeny]       = useState([]);
  const [rules, setRules]     = useState([]);     // [{host, name, value}]
  // Residential proxy: false, or {country, bypass}. Sent on EVERY apply: the
  // POST replaces the whole policy, so leaving it out would switch it off.
  const [resi, setResi]       = useState(false);
  const [busy, setBusy]       = useState(false);
  const [err, setErr]         = useState('');
  const [warn, setWarn]       = useState('');
  const [ok, setOk]           = useState(false);

  // Editable state comes from the OWNED half only. Everything the control plane
  // derived is shown read-only below and never enters allow/deny/rules.
  const hydrate = (v) => {
    const own = netOwnedView(v);
    setAllow(own.allow_out || []);
    setDeny(own.deny_out || []);
    setRules(netRuleRows(own.rules));
    setResi(own.residential_proxy || false);
    setLoaded(v);
  };
  useEffect(() => {
    let alive = true;
    api.get(`/v1/sandboxes/${sandboxId}/network`)
      // The GET carries a `warning` of its own (an over-cap merge the read cannot
      // apply). Only the POST's was ever read, so a policy that was already
      // broken on arrival looked healthy until you touched it.
      .then(v => { if (alive) { hydrate(v); setWarn(v?.warning || ''); } })
      .catch(e => { if (alive) setErr(networkErrorText(e)); });
    return () => { alive = false; };
  }, [sandboxId]);

  const owned          = loaded ? netOwnedView(loaded) : null;
  const managed        = loaded ? netManagedView(loaded) : null;
  const managedRows    = netRuleRows(managed?.rules);
  const managedDomains = managed?.allow_out || [];
  const credentialDestinations = managed?.destinations || managedDomains;

  const ALL = '0.0.0.0/0';
  const denyAll   = deny.includes(ALL);
  const domains   = allow.filter(a => classifyEntry(a).kind === 'domain');
  const addresses = allow.filter(a => classifyEntry(a).kind === 'cidr');
  const liveRules = rules.filter(r => r.host && r.name && r.value);

  // The whole point of the panel: what this policy DOES, in one sentence. The
  // derived domains count as reachable — they are in force whether or not this
  // panel authored them, and a sentence that omitted them would be wrong.
  const reachable = [...domains, ...addresses, ...managedDomains];

  const effect = (() => {
    if (denyAll && !reachable.length) return 'No outbound traffic. The sandbox cannot reach anything.';
    // Name the destinations rather than counting them — "2 hostnames" tells you
    // nothing you can act on, and at these list sizes the names always fit.
    const list = (xs) => xs.length <= 3
      ? xs.slice(0, -1).join(', ') + (xs.length > 1 ? ' and ' : '') + xs[xs.length - 1]
      : `${xs.slice(0, 2).join(', ')} and ${xs.length - 2} more`;
    if (denyAll) return `Only ${list(reachable)} reachable. Everything else is blocked.`;
    if (deny.length) return `Everything reachable except ${list(deny)}.`;
    return 'Full outbound internet access.';
  })() + (resi && !(denyAll && !reachable.length)
    ? ` Web traffic exits through a residential IP${resi.country ? ` in ${resi.country.toUpperCase()}` : ''}.`
    : '');

  const problems = [];
  for (const a of allow) { const c = classifyEntry(a); if (c.kind === 'bad') problems.push(`${a}: ${c.error}`); }
  for (const d of deny) {
    const c = classifyEntry(d);
    if (c.kind === 'bad') problems.push(`${d}: ${c.error}`);
    else if (c.kind === 'domain') problems.push(`${d}: the block list takes addresses only`);
  }
  for (const r of rules) { const e = headerError(r.name, r.value); if (e) problems.push(e); if ((r.name || r.value) && !r.host) problems.push('a header rule needs a host'); }
  // The one non-obvious rule in the whole model, surfaced with its fix attached.
  const needsDenyAll = domains.length > 0 && !denyAll;

  // Measured against the OWNED half, which is what hydrate seeded the editor
  // from. Against the in-force view a fresh load read as dirty on any sandbox
  // with a binding, because the derived rules are in one and not the other.
  const dirty = loaded && (
    JSON.stringify([...allow].sort()) !== JSON.stringify([...(owned.allow_out || [])].sort()) ||
    JSON.stringify([...deny].sort())  !== JSON.stringify([...(owned.deny_out || [])].sort()) ||
    JSON.stringify(liveRules) !== JSON.stringify(netRuleRows(owned.rules)) ||
    JSON.stringify(resi || false) !== JSON.stringify(owned.residential_proxy || false)
  );

  const apply = async (over) => {
    setBusy(true); setErr(''); setWarn(''); setOk(false);
    const a = over?.allow ?? allow, d = over?.deny ?? deny, rl = over?.rules ?? liveRules;
    const byHost = {};
    for (const r of rl) (byHost[r.host] = byHost[r.host] || {})[r.name] = r.value;
    const body = {
      allow_out: a, deny_out: d,
      rules: Object.fromEntries(Object.entries(byHost).map(([hst, hdrs]) => [hst, [{ transform: { headers: hdrs } }]])),
      residential_proxy: over?.resi !== undefined ? over.resi : resi,
    };
    try {
      const res = await api.post(`/v1/sandboxes/${sandboxId}/network`, body);
      hydrate(res);
      if (res.warning) setWarn(res.warning);
      setOk(true); setTimeout(() => setOk(false), 1800);
      onApplied?.();
    } catch (e) { setErr(networkErrorText(e)); }
    finally { setBusy(false); }
  };

  const statusTone = !loaded ? 'text-zinc-600'
    : (denyAll && !reachable.length) ? 'text-red-400'
    : (denyAll || deny.length) ? 'text-amber-300' : 'text-zinc-500';
  const statusText = (!loaded ? 'loading…'
    : (denyAll && !reachable.length) ? 'no egress'
    : denyAll ? `allow-list · ${reachable.length}`
    : deny.length ? `block-list · ${deny.length}` : 'open') + (loaded && resi ? ' · residential IP' : '');

  const rowLabel = (t, hint) => h('div', { className: 'flex items-baseline gap-2 mb-1.5' },
    h('div', { className: 'label' }, t),
    hint && h('div', { className: 'text-[11px] text-zinc-600' }, hint),
  );

  const quick = (label, tone, onClick) => h('button', {
    type: 'button', disabled: busy, onClick,
    className: 'frame frame-hover px-2 py-1 text-[11px] text-zinc-500 ' + tone,
  }, label);

  return h('div', { className: 'frame bg-zinc-950/30 p-4 mt-4' },
    h('div', { className: 'flex items-center gap-2 mb-2.5' },
      h('div', { className: 'label' }, 'network'),
      h('span', { className: 'text-[11px] ' + statusTone }, statusText),
      // Quick actions rather than a two-state toggle: an allow-list is neither
      // "internet on" nor "internet off", and a control that has to lie about
      // the current state is worse than no control.
      h('div', { className: 'ml-auto flex gap-1.5' },
        quick('block all', 'hover:text-red-300', async () => {
          if (await confirm({ title: 'Block all outbound traffic?', body: 'The sandbox loses every route out until you change this.', confirmLabel: 'Block all', danger: true })) {
            setAllow([]); setDeny([ALL]); setRules([]);
            apply({ allow: [], deny: [ALL], rules: [] });
          }
        }),
        quick('allow all', 'hover:text-zinc-100', () => { setAllow([]); setDeny([]); apply({ allow: [], deny: [] }); }),
        quick(resi ? 'residential IP: on' : 'residential IP: off', resi ? 'text-emerald-300 hover:text-emerald-200' : 'hover:text-zinc-100', async () => {
          const next = resi ? false : { country: null, bypass: [] };
          if (next && !(await confirm({ title: 'Exit through a residential IP?', body: 'Web traffic (ports 80 and 443) leaves through a residential IP address instead of the datacenter address. UDP other than DNS is blocked while it is on. Traffic through it is billed per GiB.', confirmLabel: 'Turn on' }))) return;
          setResi(next);
          apply({ resi: next });
        }),
      ),
    ),
    // The effect sentence gets its own full-width line. It is the most useful
    // text in the panel — truncating it to share a row was exactly backwards.
    h('div', { className: 'text-[12px] text-zinc-300 mb-4 leading-relaxed' }, effect),
    err  && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err),
    warn && h('div', { className: 'frame border-amber-900/60 bg-amber-950/20 text-amber-300 text-[12px] px-3 py-2 mb-3' }, warn),

    resi && h('div', { className: 'flex items-center gap-2 mb-3' },
      rowLabel('Exit country', 'ISO code such as us or de · empty = any country'),
      h('input', {
        value: resi.country || '', placeholder: 'any', spellCheck: false, maxLength: 2, disabled: busy,
        className: 'input font-mono text-[12px] w-16',
        onChange: e => setResi({ ...resi, country: e.target.value.trim().toLowerCase() || null }),
      }),
    ),
    rowLabel('Reachable', 'addresses, hostnames or *.wildcards'),
    h(EntryChips, { items: allow, onChange: setAllow, disabled: busy, placeholder: 'api.example.com, *.github.com, 8.8.8.8' }),
    // Exact credential destinations derived from bound secrets. They are in
    // force but not this panel's to edit, so they show without the × and never
    // enter `allow`. Under open egress they do not narrow reachability; they
    // identify where the proxy may authenticate instead.
    credentialDestinations.length > 0 && h('div', { className: 'mt-1.5' },
      h(EntryChips, { items: credentialDestinations, onChange: () => {}, disabled: true }),
      h('div', { className: 'text-[11px] text-zinc-600 mt-1' },
        denyAll
          ? 'reachable because a secret is attached · credentials apply only to these exact HTTPS destinations'
          : 'credential destinations · full internet access remains unchanged'),
    ),
    needsDenyAll && h('div', { className: 'flex items-center gap-2 mt-1.5 text-[11px] text-amber-300/90' },
      h('span', null, 'Hostname rules only apply once everything else is blocked.'),
      h('button', {
        type: 'button', className: 'underline underline-offset-2 hover:text-amber-200',
        onClick: () => setDeny([...deny.filter(x => x !== ALL), ALL]),
      }, 'block everything else'),
    ),

    h('div', { className: 'mt-3' },
      rowLabel('Blocked', 'addresses only'),
      h(EntryChips, { items: deny, onChange: setDeny, disabled: busy, allow: 'cidr', placeholder: '169.254.169.254/32, 10.0.0.0/8' }),
    ),

    h('div', { className: 'mt-3' },
      rowLabel('Request headers', 'injected on outbound calls to a host'),
      // Rules the control plane derived from this sandbox's secret bindings.
      // They are genuinely in force, so hiding them would report a policy the
      // sandbox is not running — but they are not yours to edit, and the value
      // is a marker, never the credential. Same columns as the editable grid
      // below so the two read as one table.
      managedRows.length > 0 && h('div', { className: 'mb-2' },
        h('div', { className: 'grid gap-1.5', style: { gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,1fr) minmax(0,1.4fr) auto' } },
          ...managedRows.flatMap((r, i) => [
            h('div', { key: `mh${i}`, className: 'frame bg-black/20 px-2 h-[var(--ctl-h)] flex items-center font-mono text-[12px] text-zinc-400 truncate', title: r.host }, r.host),
            h('div', { key: `mn${i}`, className: 'frame bg-black/20 px-2 h-[var(--ctl-h)] flex items-center font-mono text-[12px] text-zinc-400 truncate', title: r.name }, r.name),
            h('div', {
              key: `mv${i}`, className: 'frame bg-black/20 px-2 h-[var(--ctl-h)] flex items-center font-mono text-[12px] text-zinc-600 truncate',
              title: 'the credential is never returned — the proxy substitutes it on the way out',
            }, r.value),
            h('span', { key: `mt${i}`, className: 'flex items-center text-[11px] text-zinc-600 px-1' }, 'managed'),
          ]),
        ),
        h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, 'from a secret binding'),
      ),
      rules.length > 0 && h('div', { className: 'grid gap-1.5 mb-1.5', style: { gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,1fr) minmax(0,1.4fr) auto' } },
        ...rules.flatMap((r, i) => [
          h('input', {
            key: `h${i}`, value: r.host, placeholder: 'api.example.com', spellCheck: false,
            className: 'input font-mono text-[12px]',
            onChange: e => setRules(rules.map((x, j) => j === i ? { ...x, host: e.target.value.trim() } : x)),
          }),
          h('input', {
            key: `n${i}`, value: r.name, placeholder: 'X-Header', spellCheck: false,
            className: 'input font-mono text-[12px]',
            onChange: e => setRules(rules.map((x, j) => j === i ? { ...x, name: e.target.value.trim() } : x)),
          }),
          h('input', {
            key: `v${i}`, value: r.value, placeholder: 'value', spellCheck: false,
            className: 'input font-mono text-[12px]',
            onChange: e => setRules(rules.map((x, j) => j === i ? { ...x, value: e.target.value } : x)),
          }),
          h('button', {
            key: `x${i}`, type: 'button', 'aria-label': 'remove rule',
            className: 'frame frame-hover px-2 text-[12px] text-zinc-500 hover:text-red-300',
            onClick: () => setRules(rules.filter((_, j) => j !== i)),
          }, '×'),
        ]),
      ),
      h('button', {
        type: 'button', className: 'frame frame-hover px-2.5 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-100',
        onClick: () => setRules([...rules, { host: '', name: '', value: '' }]),
      }, '+ add header'),
      // Honest about what a header on an HTTPS host costs: the platform has to
      // terminate TLS for that host to write into the request. A binding's host
      // is terminated on exactly the same terms, so it is named here too.
      (liveRules.length + managedRows.length) > 0 && h('div', { className: 'text-[11px] text-zinc-600 mt-2 leading-relaxed' },
        'TLS is terminated for ',
        h('span', { className: 'text-zinc-400' }, [...new Set([...liveRules, ...managedRows].map(r => r.host))].join(', ')),
        ' under a CA minted for this sandbox alone; every other host passes through untouched.'),
    ),

    problems.length > 0 && h('div', { className: 'frame border-red-900/50 bg-red-950/15 text-red-300/90 text-[11px] px-3 py-2 mt-3 space-y-0.5' },
      problems.slice(0, 4).map((p, i) => h('div', { key: i }, p)),
    ),

    h('div', { className: 'flex items-center gap-2 mt-3' },
      h('button', {
        type: 'button', onClick: () => apply(), disabled: busy || !!problems.length || !dirty,
        className: 'btn-primary whitespace-nowrap',
      }, busy ? 'applying…' : (ok ? 'applied ✓' : 'Apply')),
      dirty && h('button', {
        type: 'button', onClick: () => hydrate(loaded), disabled: busy,
        className: 'frame frame-hover px-2.5 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-100',
      }, 'Revert'),
      dirty && h('span', { className: 'text-[11px] text-amber-300/80' }, 'unsaved'),
      h('div', { className: 'ml-auto text-[11px] text-zinc-600' }, 'applies immediately · no restart'),
    ),
  );
}

// ── ports / network expose modal ──────────────────────────────────
// "Preview URLs" UX. Lists currently-exposed ports
// with their public URL + copy button. Form to add a new port (number,
// public toggle, optional TTL when private). Reads sandbox metadata
// for current state, posts/deletes through /v1/sandboxes/:id/expose.
function PortsModal({ api, sandbox }) {
  const [sbx, setSbx]     = useState(sandbox);
  const [port, setPort]   = useState('8000');   // sensible default so Expose is ready
  const [pub,  setPub]    = useState(true);
  const [ttl,  setTtl]    = useState(86400);            // 1 day default for private
  const [busy, setBusy]   = useState(false);
  const [err,  setErr]    = useState('');
  const [last, setLast]   = useState(null);             // last-issued URL (with token if private)

  // The error reads as a banner, so it behaves like one: it clears itself.
  // Every one of these is about the attempt that just failed, and none of them
  // is still true once the reader has looked at it — a stale red frame sitting
  // above a form the user has since corrected only teaches them to ignore the
  // colour. Re-armed per message (`err` in the deps), so a second failure gets
  // its own full window rather than inheriting the remains of the first.
  useEffect(() => {
    if (!err) return;
    const t = setTimeout(() => setErr(''), 6000);
    return () => clearTimeout(t);
  }, [err]);

  const refresh = useCallback(async () => {
    try { const r = await api.get(`/v1/sandboxes/${sandbox.id}`); setSbx(r); } catch (e) { setErr(String(e?.message || e)); }
  }, [api, sandbox.id]);

  usePolling(refresh, 4000, [refresh]);

  // exposed_ports is the source of truth on the sandbox row.
  // metadata.exposures records public/private + has_token per port.
  const exposed = sbx.exposedPorts || sbx.exposed_ports || [];
  const meta    = sbx.metadata?.exposures || {};

  // Public sandbox URL pattern: <port>-<sbxid>.sbx.<root-domain>. Derived
  // from the dashboard's own hostname so dev / staging / prod all just work.
  const sbxDomain = (() => {
    const parts = (typeof window !== 'undefined' ? window.location.hostname : '').split('.');
    if (parts.length >= 3) return 'sbx.' + parts.slice(-2).join('.');
    return '';
  })();
  // When the dashboard is on a 1-label hostname (dev: localhost / IP), we
  // can't derive sbx.<root>. Show a clear "(domain not configured)" hint
  // instead of literal "<host>.nip.io" which users were copy-pasting.
  const buildUrl = (p) => {
    const short = sandbox.id.replace(/^sbx_/, '').toLowerCase();
    if (sbxDomain) return `https://${p}-${short}.${sbxDomain}/`;
    return `https://${p}-${short}.<sbx-domain-not-configured>/`;
  };

  // Quick-pick: ports the average sandbox listens on. Click to fill + submit.
  const COMMON_PORTS = [
    { p: 8000, hint: 'kortix-master' },
    { p: 4096, hint: 'opencode' },
    { p: 3000, hint: 'react / next' },
    { p: 8080, hint: 'http alt' },
    { p: 5173, hint: 'vite' },
  ];

  const expose = async (e) => {
    e?.preventDefault?.();
    const portNum = parseInt(port);
    if (!portNum || portNum < 1 || portNum > 65535) { setErr('port must be 1..65535'); return; }
    setBusy(true); setErr(''); setLast(null);
    try {
      const body = { port: portNum, public: !!pub };
      if (!pub) body.ttl_seconds = parseInt(ttl) || 86400;
      const r = await api.post(`/v1/sandboxes/${sandbox.id}/expose`, body);
      setLast({ port: portNum, url: r.url, token: r.token, public: r.public });
      setPort('');
      await refresh();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally { setBusy(false); }
  };

  const revoke = async (p) => {
    if (!await confirm({ title: `Revoke port ${p}?`, body: 'Any clients on this signed URL will start getting 401.', confirmLabel: 'Revoke', danger: true })) return;
    setBusy(true); setErr('');
    try {
      await api.del(`/v1/sandboxes/${sandbox.id}/expose/${p}`);
      await refresh();
    } catch (e) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };

  const body = h(React.Fragment, null,
    h(InlineError, { msg: err, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-4' }),

    // ─ list of currently exposed ports ─
    h('div', { className: 'mb-5' },
      h('div', { className: 'label mb-2' }, 'currently exposed'),
      exposed.length === 0
        ? h('div', { className: 'text-zinc-500 text-[13px] frame px-3 py-6 text-center' }, 'no ports exposed yet')
        : h('div', { className: 'frame divide-y divide-zinc-900' },
            exposed.map(p => {
              const m = meta[String(p)] || {};
              const liveUrl = (last?.port === p && last.url) ? last.url : buildUrl(p) + (m.has_token ? '?t=…' : '');
              const openable = m.public || (last?.port === p && last.url);
              return h('div', { key: p, className: 'flex items-center gap-3 px-3 py-2.5' },
                h('div', { className: 'font-mono text-[13px] text-zinc-200', style: { width: 64 } }, ':', String(p)),
                h('span', { className: 'badge ' + (m.public ? 'b-run' : 'b-stop') }, m.public ? 'public' : 'private'),
                h('div', { className: 'flex-1 font-mono text-[12px] text-zinc-500 truncate' }, liveUrl),
                openable && h('a', {
                  href: liveUrl, target: '_blank', rel: 'noopener noreferrer',
                  className: 'btn-ghost text-[12px]', title: 'open in new tab',
                }, 'open ↗'),
                h(CopyButton, { value: liveUrl, label: 'copy' }),
                h('button', { onClick: () => revoke(p), disabled: busy, className: 'btn-ghost danger' }, 'revoke'),
              );
            }),
          ),
    ),

    // ─ add new port ─
    h('form', { onSubmit: expose, className: 'frame bg-zinc-950/30 p-4' },
      h('div', { className: 'label mb-3' }, 'expose new port'),
      // One clean control row — the port field, a Public/Private toggle, an
      // optional TTL, and the button, all on a single centered baseline. The
      // controls are self-explanatory, so no stacked labels cluttering it.
      h('div', { className: 'flex flex-wrap items-center gap-2.5' },
        h('input', { type: 'number', min: 1, max: 65535, value: port, onChange: e => setPort(e.target.value), placeholder: 'port', 'aria-label': 'port', className: 'input', style: { width: 96 } }),
        h(Segmented, {
          options: [{ key: 'public', label: 'Public' }, { key: 'private', label: 'Private' }],
          value: pub ? 'public' : 'private',
          onChange: (k) => setPub(k === 'public'),
          ariaLabel: 'visibility',
          tall: true,
        }),
        !pub && h('input', { type: 'number', min: 60, max: 31536000, value: ttl, onChange: e => setTtl(e.target.value), title: 'token TTL (seconds)', placeholder: 'TTL (s)', 'aria-label': 'token TTL seconds', className: 'input', style: { width: 104 } }),
        h('button', { type: 'submit', disabled: busy || !port, className: 'btn-primary ml-auto' }, h(BusyLabel, { busy: busy, idle: '+ Expose', working: 'exposing…' })),
      ),
      // Common-port suggestions — framed chips, click to fill the port field.
      h('div', { className: 'flex items-center flex-wrap gap-1.5 mt-3 text-[11px]' },
        h('span', { className: 'text-zinc-600 mr-0.5' }, 'common'),
        COMMON_PORTS.map(({ p, hint }) => h('button', {
          key: p, type: 'button', onClick: () => setPort(String(p)), title: hint,
          className: 'frame frame-hover px-2 py-0.5 text-zinc-400 hover:text-zinc-100 tabular-nums',
        }, String(p))),
      ),
      h('div', { className: 'text-[11px] text-zinc-600 mt-3 leading-relaxed' },
        'Public URLs are reachable by anyone with the link. Private URLs need a token (',
        h('code', { className: 'text-zinc-400' }, '?t=…'), ') that expires after the TTL.',
      ),
    ),

    // ─ just-issued URL (highlights the token for private) ─
    last && h('div', { className: 'frame bg-brand-600/10 border-brand-700/40 p-3 mt-4' },
      h('div', { className: 'text-[11px] uppercase text-brand-400 tracking-wider mb-1' }, 'just exposed — copy or open it now'),
      h('div', { className: 'flex items-center gap-2' },
        h('code', { className: 'flex-1 text-zinc-100 text-[12px] break-all' }, last.url),
        h(CopyButton, { value: last.url, label: 'copy' }),
        h('a', {
          href: last.url, target: '_blank', rel: 'noopener noreferrer',
          className: 'btn-secondary text-[12px]',
        }, 'open ↗'),
      ),
      !last.public && last.token && h('div', { className: 'text-[11px] text-zinc-500 mt-2' },
        'Private — token shown once. Re-expose to mint a new one.'),
    ),

    // ─ per-sandbox outbound network policy ─
    h(NetworkSection, { api, sandboxId: sandbox.id, onApplied: refresh }),
  );
  return h('div', { className: 'flex flex-col h-full min-h-0 p-4 overflow-y-auto' }, body);
}

// ── terminal pane (xterm via WebSocket → in-VM PTY) ──────────────
// Embeddable: renders a thin status bar + the xterm surface, fills its parent.
// Used inside the sandbox detail panel.
const XTERM_DARK = {
  background: '#0a0a0c', foreground: '#e8e8ec',
  cursor: '#e8e8ec', selectionBackground: '#e8e8ec44',
  black: '#27272a', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
  blue: '#60a5fa', magenta: '#c4b5fd', cyan: '#67e8f9', white: '#e4e4e7',
};
// Light terminal — white surface, near-black text; ANSI palette darkened so every
// colour stays legible on white (the connected/disconnected banners are cyan/yellow).
const XTERM_LIGHT = {
  background: '#ffffff', foreground: '#18181b',
  cursor: '#18181b', selectionBackground: '#3b82f633',
  black: '#18181b', red: '#c0392b', green: '#1a7f37', yellow: '#8a6d00',
  blue: '#0b5cad', magenta: '#8250df', cyan: '#0e7490', white: '#3f3f46',
  brightBlack: '#57606a', brightRed: '#cf222e', brightGreen: '#1a7f37', brightYellow: '#8a6d00',
  brightBlue: '#0b5cad', brightMagenta: '#8250df', brightCyan: '#0e7490', brightWhite: '#24292f',
};

// The in-VM agent creates every PTY at a FIXED 80×24 (invm-agent's pty.Setsize)
// and the terminal WebSocket is a raw byte pipe in both directions — there is no
// resize frame the browser can send, and any bytes we did send would be typed
// straight into the user's shell. So 80×24 is not a default we can negotiate
// away: it is the geometry every program on the other end formats its output for.
//
// This pane used to hand xterm to the fit addon, which sizes the grid to whatever
// the container happens to be — ~128 columns in the sandbox detail drawer. The
// renderer then read a byte stream that bash had laid out for 80 columns as if it
// were 128 wide. readline decides where to wrap, how many rows a line occupies
// and how far to move the cursor back up using ITS width, so once a prompt plus
// command ran past 80 columns every following prompt redraw landed on top of
// output already on screen: "baseline: 200se", "bound: 200r:/#", and whole result
// lines painted over before they could be read. A swallowed line reads as a pass,
// which is how this was found — during a security check.
//
// So the renderer is pinned to the guest's geometry and the FONT is what flexes
// to fill the pane. Nothing is negotiated, nothing is typed into the shell, and a
// window resize can no longer desynchronise the two ends — it only rescales.
const PTY_COLS = 80;
const PTY_ROWS = 24;
const TERM_FONT = 'JetBrains Mono, ui-monospace, Menlo, monospace';
// Cell box of one character per 1px of font-size, measured off a throwaway span.
// xterm derives its own cell box from the real font exactly this way (a span
// holding a 'W'), and both metrics scale linearly with font-size — so measuring
// once answers "what size makes an 80×24 grid fit this pane" in a single pass.
// Reading it back off xterm's rendered grid instead would need a frame per step,
// and the pane can be opened in a document that is not producing any.
const CELL_REF_PX = 20;
function refCell() {
  const probe = document.createElement('span');
  probe.textContent = 'W';
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;line-height:normal;font:${CELL_REF_PX}px ${TERM_FONT}`;
  document.body.appendChild(probe);
  const r = probe.getBoundingClientRect();
  probe.remove();
  if (!r.width || !r.height) return null;
  return { w: r.width / CELL_REF_PX, h: r.height / CELL_REF_PX };
}
function fitFixedGrid(term, host) {
  if (!term || !host) return;
  // The grid is pinned FIRST and unconditionally: if the pane can't be measured
  // (not laid out yet, zero-size tab) we skip the cosmetic rescale, never the fix.
  try { term.resize(PTY_COLS, PTY_ROWS); } catch { return; }
  const cs = getComputedStyle(host);
  const availW = host.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = host.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const cell = refCell();
  if (!cell || !(availW > 40 && availH > 40)) return;
  // The row box is a ceil() of the char height, so it can run up to a pixel per
  // row over what this arithmetic predicts — hold back that pixel, or the last
  // row lands under the fold on the panes where height is the binding limit.
  const size = Math.min((availW - 2) / (cell.w * PTY_COLS), (availH - PTY_ROWS) / (cell.h * PTY_ROWS));
  const next = Math.max(8, Math.min(20, Math.floor(size)));
  if (next === term.options.fontSize) return;
  try { term.options.fontSize = next; term.resize(PTY_COLS, PTY_ROWS); } catch {}
}

function TerminalPane({ sandbox }) {
  const theme = React.useContext(ChartThemeCtx);
  const containerRef = React.useRef(null);
  const termRef = React.useRef(null);
  const cleanupRef = React.useRef(null);
  const resizeCleanupRef = React.useRef(null);
  const [failed, setFailed] = useState('');   // the terminal could not start

  // Live theme swap — recolours the OPEN terminal on theme toggle, no reconnect.
  useEffect(() => {
    if (termRef.current) { try { termRef.current.options.theme = theme === 'light' ? XTERM_LIGHT : XTERM_DARK; } catch (_) {} }
  }, [theme]);

  useEffect(() => {
    if (!sandbox || !containerRef.current) return;
    let term, ws;
    let cancelled = false;

    (async () => {
      try {
        // Load xterm from CDN on demand (keep first-render cheap). The fit addon
        // used to be loaded alongside it; it is gone because the grid is pinned to
        // the guest PTY's fixed 80×24 (see fitFixedGrid) and must never be fitted
        // to the container.
        if (!window.Terminal) {
          await new Promise((res, rej) => {
            const css = document.createElement('link');
            css.rel = 'stylesheet';
            css.href = 'https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css';
            document.head.appendChild(css);
            const s1 = document.createElement('script');
            s1.src = 'https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js';
            s1.onload = res;
            s1.onerror = rej;
            document.head.appendChild(s1);
          });
        }
        if (cancelled) return;

        term = new window.Terminal({
          fontFamily: 'JetBrains Mono, ui-monospace, Menlo, monospace',
          fontSize: 13,
          theme: theme === 'light' ? XTERM_LIGHT : XTERM_DARK,
          cursorBlink: true,
          scrollback: 5000,
          cols: PTY_COLS,
          rows: PTY_ROWS,
        });
        term.open(containerRef.current);
        fitFixedGrid(term, containerRef.current);
        termRef.current = term;

        // The dashboard is served by the Vercel frontend (platinum.dev /
        // www.platinum.dev); its /v1 rewrite proxies HTTP only and CANNOT carry
        // a WebSocket upgrade. So in prod the terminal WS must hit the API origin
        // directly (api.platinum.dev -> Cloudflare -> Caddy -> CP, which carries
        // WS). The pt session cookie is scoped to .platinum.dev, so it is
        // same-site with api.platinum.dev and still auto-attached on the upgrade
        // for cookie auth. Localhost / previews stay same-origin.
        const wsBase = browserWebSocketOrigin(sandbox.api_url);
        const wsUrl = `${wsBase}/v1/sandboxes/${sandbox.id}/terminal`;
        ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        ws.onopen    = () => {
          // Second fit pass, for the panes that mount before they have a size —
          // the first ran the instant term.open() returned. Cheap and idempotent:
          // it no-ops once the measured font size stops changing.
          fitFixedGrid(term, containerRef.current);
          term.write('\x1b[36m✓ connected — ' + sandbox.id + '\x1b[0m\r\n');
          term.focus();
        };
        ws.onclose   = () => { term.write('\r\n\x1b[33m✗ disconnected\x1b[0m\r\n'); };
        ws.onmessage = (e) => {
          const data = typeof e.data === 'string' ? e.data : new Uint8Array(e.data);
          term.write(data);
        };
        term.onData(d => { if (ws.readyState === 1) ws.send(d); });
        // Focus the terminal so keystrokes route through xterm.onData. Without
        // this, the user types into the page body and nothing reaches the WS.
        // Also re-focus on any click inside the container (e.g. after switching
        // browser tabs / modals).
        term.focus();
        const onContainerClick = () => term.focus();
        containerRef.current?.addEventListener('click', onContainerClick);
        // A window resize only rescales the font — the 80×24 grid is fixed, so
        // the two ends can never drift apart the way a fitted grid would.
        const onResize = () => { try { fitFixedGrid(term, containerRef.current); } catch {} };
        window.addEventListener('resize', onResize);
        // Hand listener handles up so the OUTER cleanup can remove them. The
        // previous code returned them from inside the async IIFE — which is
        // the IIFE's return value, not React's effect cleanup, so the
        // listeners were leaking on every modal open.
        cleanupRef.current = onContainerClick;
        resizeCleanupRef.current = onResize;
      } catch (e) {
        setFailed(String(e?.message || e));
      }
    })();

    return () => {
      cancelled = true;
      try { ws && ws.close(); } catch {}
      try { term && term.dispose(); } catch {}
      termRef.current = null;
      if (resizeCleanupRef.current) window.removeEventListener('resize', resizeCleanupRef.current);
      if (cleanupRef.current && containerRef.current) {
        containerRef.current.removeEventListener('click', cleanupRef.current);
      }
      cleanupRef.current = null;
      resizeCleanupRef.current = null;
    };
    // Keyed on id, NOT the object: the detail panel re-derives `sandbox` from
    // the 4 s list poll, so a new reference arrives every tick — depending on the
    // object would reconnect (and wipe) the terminal every 4 s.
  }, [sandbox.id]);

  return h('div', { className: 'flex flex-col h-full min-h-0 ' + (theme === 'light' ? 'bg-white' : 'bg-[#0a0a0c]') },
    failed ? h('div', { role: 'alert', className: 'px-3 py-2 text-[12px] text-red-400 border-b border-zinc-900 shrink-0' }, 'Terminal failed: ' + failed) : null,
    h('div', { ref: containerRef, className: 'flex-1 p-2 overflow-hidden min-h-0' }),
  );
}

// ── terminal modal — quick full-view terminal (row shortcut) ─────
// ── templates tab ──────────────────────────────────────────────────
function Templates({ api, me, authedAt }) {
  const [data, setData]   = useState({ rows: [], total: 0, has_more: false });
  const [err, setErr]     = useState('');
  const [query, setQuery] = useState('');
  const debounced         = useDebounced(query, 300);
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [tick, setTick]   = useState(0);                 // bump to force refresh
  const [showNew, setShowNew] = useState(false);
  const { sorted, sort, onSort } = useSorted(data.rows);
  if (!loading) remRows('tpl', sorted.length);   // so next load's skeleton matches this row count

  useEffect(() => { setOffset(0); }, [debounced, limit]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get(`/v1/templates?paginated=true&limit=${limit}&offset=${offset}`).then(r => {
      if (cancelled) return;
      const q = (debounced || '').trim().toLowerCase();
      const visible = q ? r.rows.filter(t =>
        (t.name || '').toLowerCase().includes(q) ||
        (t.image || t.base_image || t.baseImage || '').toLowerCase().includes(q) ||
        (t.state || '').toLowerCase().includes(q)) : r.rows;
      setData({ rows: visible, total: r.total, has_more: r.has_more });
      setErr('');
    }).catch(e => !cancelled && setErr(String(e?.message || e)))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [api, limit, offset, debounced, tick, authedAt]);

  // Poll while any template is still building so the table reflects state
  // without a manual refresh.
  useEffect(() => {
    if (!data.rows.some(t => t.state === 'building')) return;
    const id = setInterval(() => setTick(x => x + 1), 5000);
    return () => clearInterval(id);
  }, [data.rows]);

  const [editFor, setEditFor] = useState(null);
  const [errorFor, setErrorFor] = useState(null);       // failed template whose build log we're viewing
  const [detailFor, setDetailFor] = useState(null);     // row-click → full template detail panel

  const del = async (id, name) => {
    // action: the DELETE runs inside the modal — a failure (409 build_in_progress,
    // 409 template_in_use, …) renders inline and the modal holds until dismissed.
    // The old setErr banner was wiped by the 5s building-poll before it could
    // be read.
    if (!await confirm({
      title: `Delete template "${name}"?`,
      body: 'This removes the template from your list. Delete any sandboxes using it first.',
      confirmWord: name, confirmLabel: 'Delete', danger: true,
      action: () => api.del(`/v1/templates/${id}`),
    })) return;
    sel.clear(); setOffset(0); setTick(x => x + 1);
  };

  const isAdmin = me?.role === 'admin';
  const canMutate = (t) => isAdmin || t.orgId === me?.orgId || t.org_id === me?.orgId;
  // Render the template's scope so the user understands why kortix-computer
  // shows up in every org they switch to (it's a shared global, not a copy).
  const orgNameById = new Map((me?.orgs ?? []).map(o => [o.id, o.name]));
  const scopeOf = (t) => {
    const oid = t.orgId ?? t.org_id;
    if (!oid) return { label: 'global',   tone: 'border-zinc-800 text-zinc-500' };
    if (oid === me?.activeOrgId) return { label: 'this org', tone: 'border-brand-700 text-brand-400' };
    return { label: orgNameById.get(oid) ?? 'other org', tone: 'border-zinc-800 text-zinc-500' };
  };

  // Multi-select — reuses the shared Checkbox/SelectionBar/runPool primitives.
  // Page-scoped (cleared on page change); bulk delete asks once, only removes the
  // rows the caller may mutate (non-deprecated, owned/admin).
  const tid = (t) => t.id || t.name;
  const sel = useRowSelection();
  useEffect(() => { sel.clear(); }, [offset]);
  const bulkDelete = async () => {
    const targets = sorted.filter(t => sel.isSel(tid(t)) && canMutate(t) && t.state !== 'deprecated');
    if (!targets.length) { sel.clear(); return; }
    if (!await confirm({ title: `Delete ${targets.length} template${targets.length === 1 ? '' : 's'}?`, body: 'This removes the templates from your list. Delete any sandboxes using them first.', confirmWord: 'delete', confirmLabel: `Delete ${targets.length}`, danger: true })) return;
    let ok = 0, fail = 0;
    await runPool(targets, 6, async (t) => { try { await api.del(`/v1/templates/${t.id}`); ok++; } catch { fail++; } });
    toast.success(`deleted ${ok} template${ok === 1 ? '' : 's'}${fail ? ` · ${fail} failed` : ''}`);
    sel.clear(); setOffset(0); setTick(x => x + 1);
  };

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'flex-1 min-w-0' }),   // spacer (description strip removed)
      h('div', { style: { width: 280 } }, h(SearchInput, { value: query, onChange: setQuery, placeholder: 'search templates…' })),
      h('button', { onClick: () => setShowNew(true), className: 'btn-primary whitespace-nowrap' }, '+ New template'),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),
    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', { className: 'w-9 pl-3', onClick: (e) => e.stopPropagation() },
              h(Checkbox, {
                checked: sorted.length > 0 && sorted.every(t => sel.isSel(tid(t))),
                indeterminate: sorted.some(t => sel.isSel(tid(t))) && !sorted.every(t => sel.isSel(tid(t))),
                onChange: () => { const all = sorted.length > 0 && sorted.every(t => sel.isSel(tid(t))); sel.setAll(sorted.map(tid), !all); },
                label: 'select all',
              })),
            h(SortTh, { sort, onSort, k: 'name',                                            label: 'name' }),
            h(SortTh, { sort, onSort, k: (t) => (t.orgId ?? t.org_id) || 'global',          label: 'scope' }),
            h(SortTh, { sort, onSort, k: (t) => t.image || t.base_image || t.baseImage,     label: 'base image' }),
            h(SortTh, { sort, onSort, k: 'version',                                         label: 'version' }),
            h(SortTh, { sort, onSort, k: (t) => `${t.defaultCpu ?? t.default_cpu}c·${t.defaultRamMb ?? t.default_ram_mb}m`, label: 'defaults' }),
            h(SortTh, { sort, onSort, k: 'state',                                           label: 'state' }),
            h(SortTh, { sort, onSort, k: (t) => t.createdAt || t.created_at,                label: 'created' }),
            h('th',   { className: 'text-right' }, 'actions'),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          loading && sorted.length === 0
            ? SkelRows([{ w: 14 }, { w: 200 }, { type: 'badge' }, { w: 120 }, { w: 60 }, { w: 100 }, { w: 80 }, { w: 80 }, { type: 'btns', n: 2, cls: 'text-right' }], rowMemo('tpl'))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 9, className: 'py-10 text-center text-zinc-500' },
                  data.total === 0
                    ? h(EmptyState, {
                        art: EaArt.layers(), delay: -2.4,
                        title: 'No templates yet.',
                        hint: 'build a template to reuse setups',
                      })
                    : 'no matches'))
              : sorted.map(t => {
                const editable = canMutate(t) && t.state !== 'deprecated' && t.state !== 'building';
                const deletable = canMutate(t) && t.state !== 'deprecated';
                const sc = scopeOf(t);
                return h('tr', {
                  key: t.id || t.name,
                  onClick: () => setDetailFor(t),
                  className: 'cursor-pointer ' + (sel.isSel(tid(t)) ? 'bg-zinc-900/70' : 'hover:bg-zinc-900/40'),
                },
                  h('td', { className: 'w-9 pl-3', onClick: (e) => e.stopPropagation() },
                    h(Checkbox, { checked: sel.isSel(tid(t)), onChange: () => sel.toggle(tid(t)), label: 'select ' + (t.name || t.id) })),
                  h('td', { className: 'text-zinc-200' }, t.name),
                  h('td', null, h('span', { className: 'badge ' + sc.tone }, sc.label)),
                  h('td', { className: 'text-zinc-400 text-[13px] font-mono' }, t.image || t.base_image || t.baseImage || '—'),
                  h('td', { className: 'text-zinc-400 text-[13px] font-mono' }, t.version || '—'),
                  h('td', { className: 'text-zinc-500 text-[13px] tabular-nums' }, `${t.defaultCpu ?? t.default_cpu ?? '—'}c · ${t.defaultRamMb ?? t.default_ram_mb ?? '—'}m`),
                  h('td', { onClick: (e) => e.stopPropagation() }, t.state === 'failed'
                    // Build logs are owner/admin-only (server enforces this too); a
                    // non-owner viewing a failed global template gets a static badge.
                    ? (canMutate(t)
                        ? h('span', { className: 'badge b-err cursor-pointer hover:bg-red-500/10 transition-colors',
                            title: 'click to see why the build failed', onClick: () => setErrorFor(t) }, 'failed')
                        : h('span', { className: 'badge b-err', title: 'build failed — details are restricted to the template owner' }, 'failed'))
                    : h('span', { className: 'badge ' + stateColour(t.state) }, t.state || 'ready')),
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(t.created_at || t.createdAt)),
                  h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                    editable  && h(IconBtn, { icon: 'edit',  label: 'edit defaults / version', onClick: () => setEditFor(t) }),
                    deletable && h(IconBtn, { icon: 'trash', label: 'delete template',         onClick: () => del(t.id, t.name), danger: true }),
                  ),
                );
              }),
        ),
      ),
    ),
    data.total > 0 && h(Pager, { total: data.total, offset, limit, has_more: data.has_more, onOffset: setOffset, onLimit: setLimit }),

    // Floating bulk-action bar — counts rows selected on this page.
    h(SelectionBar, { count: sorted.filter(t => sel.isSel(tid(t))).length, onClear: sel.clear },
      h('button', { className: 'btn-ghost text-[12px] text-red-400', onClick: bulkDelete }, 'Delete'),
    ),

    showNew && h(NewTemplateModal, {
      api,
      // Git-repo builds are the apps build primitive — only offer that source
      // when the apps feature is enabled for this org. Otherwise template create
      // is image-only.
      appsEnabled: !!me?.features?.appsEnabled,
      onClose: () => setShowNew(false),
      // Seamless: close the form and drop straight into the new template's
      // detail on the live build-log stream. Also bump the list so the row
      // appears behind it.
      onCreated: (tpl) => { setShowNew(false); setDetailFor(tpl); setTick(x => x + 1); },
    }),
    editFor && h(EditTemplateModal, {
      api,
      template: editFor,
      onClose: () => setEditFor(null),
      onSaved: () => { setEditFor(null); setTick(x => x + 1); },
    }),
    errorFor && h(BuildErrorModal, {
      api,
      template: errorFor,
      onClose: () => setErrorFor(null),
    }),
    detailFor && h(TemplateDetail, {
      api,
      template: (data.rows || []).find(x => (x.id || x.name) === (detailFor.id || detailFor.name)) || detailFor,
      onClose: () => setDetailFor(null),
      onEdit:   (tpl) => { setDetailFor(null); setEditFor(tpl); },
      onDelete: (tpl) => { setDetailFor(null); del(tpl.id, tpl.name); },
      canMutate, scopeOf,
    }),
  );
}

// Row-click detail panel for a template — wide two-pane drawer (info left, build
// log right), mirroring the sandbox detail panel. Build logs are stripped from
// the list payload, so fetch the full row for the right pane.
function TemplateDetail({ api, template: initial, onClose, onEdit, onDelete, canMutate, scopeOf }) {
  const [t, setT]       = useState(initial);         // live row — refreshed while building
  const [logs, setLogs] = useState(undefined);       // undefined = loading, '' = none, string
  const [now, setNow]   = useState(Date.now());      // ticks so "elapsed"/"last output" stay live
  const [cancelling, setCancelling] = useState(false);
  const preRef  = React.useRef(null);
  const stick   = React.useRef(true);                // auto-scroll while pinned to bottom
  const building = t.state === 'building';
  // Mobile collapses the two panes into one tabbed column — a failed build's
  // log is the whole reason this panel exists, so it can't be desktop-only.
  const mobile  = useIsMobile();
  const [mtab, setMtab] = useState('details');

  const cleanLog = (r) => (r?.buildLogs ?? r?.build_logs ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');

  // Live build stream: poll the full row while building, then once more after
  // it settles. Growing buildLogs column (no WS) — 1.2s cadence reads smooth.
  useEffect(() => {
    let cancelled = false, timer;
    const poll = async () => {
      try {
        const r = await api.get(`/v1/templates/${initial.id}`);
        if (cancelled) return;
        setT(prev => ({ ...prev, ...r }));
        setLogs(cleanLog(r).trimEnd());
        if (r.state === 'building') timer = setTimeout(poll, 1200);
      } catch {
        if (!cancelled && logs === undefined) setLogs(cleanLog(initial).trimEnd());
        if (!cancelled) timer = setTimeout(poll, 2500);   // transient — retry
      }
    };
    poll();
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, initial.id]);

  // 1s wall-clock tick — ONLY while building, so a settled panel isn't re-rendering
  // forever. Drives the live "elapsed" + "last output Ns ago" readouts.
  useEffect(() => {
    if (!building) return;
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [building]);

  // Cancel the in-flight build. POSTs /cancel (kills the host build pgroup + flips
  // the template to failed → deletable), then refreshes the row so the panel shows
  // the terminal state immediately.
  const onCancel = async () => {
    setCancelling(true);
    try {
      await api.post(`/v1/templates/${initial.id}/cancel`, {});
      const r = await api.get(`/v1/templates/${initial.id}`).catch(() => null);
      if (r) { setT(prev => ({ ...prev, ...r })); setLogs(cleanLog(r).trimEnd()); }
    } catch (e) {
      toast.error('cancel failed: ' + (e?.message || e));
    } finally {
      setCancelling(false);
    }
  };

  // Relative-time formatter for the build heartbeat readouts.
  const rel = (ms) => {
    if (ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  };
  const createdMs   = t.createdAt || t.created_at ? new Date(t.createdAt || t.created_at).getTime() : null;
  const lastOutMs   = t.buildLastOutputAt || t.build_last_output_at ? new Date(t.buildLastOutputAt || t.build_last_output_at).getTime() : null;
  const elapsed     = createdMs ? rel(now - createdMs) : null;
  const sinceOutput = lastOutMs ? Math.max(0, now - lastOutMs) : null;
  const phase       = t.buildPhase || t.build_phase || null;
  // A build with no fresh output for >90s reads as "investigate" (amber), else alive.
  const stale       = sinceOutput != null && sinceOutput > 90000;

  // Keep the log pinned to the newest line while the user hasn't scrolled up.
  useEffect(() => {
    const el = preRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [logs]);
  const onLogScroll = () => {
    const el = preRef.current; if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const copyBtn = (val) => val ? h(CopyBtn, { value: val }) : null;
  const kv = (label, val, opts) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end ' + ((opts && opts.mono) ? 'font-mono text-zinc-300 text-[12px]' : 'text-zinc-200') },
      h('span', { className: 'truncate' }, val), (opts && opts.copy) ? copyBtn(opts.copy) : null));
  const section = (title, body) => h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    title ? h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1.5' }, title) : null, body);
  const chip = (text) => h('span', { className: 'inline-flex items-center border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-[12px] text-zinc-300 tabular-nums' }, text);

  const img = t.image || t.base_image || t.baseImage;
  const cpu = t.defaultCpu ?? t.default_cpu;
  const ram = t.defaultRamMb ?? t.default_ram_mb;
  const disk = t.defaultDiskGb ?? t.default_disk_gb;
  const entrypoint = t.entrypoint;
  const readyCmd = t.readyCmd ?? t.ready_cmd;
  // Env + steps ride buildSpec on the full GET (declarative from-spec builds).
  const spec = t.buildSpec ?? t.build_spec;
  const envSteps = (spec?.steps || []).filter(s => s.op === 'env');
  const runSteps = (spec?.steps || []).filter(s => s.op === 'run' || s.op === 'pip' || s.op === 'npm' || s.op === 'apt');
  const sc = scopeOf(t);
  const mutable = canMutate(t);
  const editable = mutable && t.state !== 'deprecated' && t.state !== 'building';
  const deletable = mutable && t.state !== 'deprecated';

  const details = h('div', {
    className: mobile
      ? 'flex-1 min-h-0 overflow-y-auto p-5'
      : 'w-full md:w-[400px] md:shrink-0 overflow-y-auto md:border-r border-zinc-900 p-5',
  },
    h('div', { className: 'min-w-0' },
      h('div', { className: 'text-zinc-100 text-[15px] font-medium break-all' }, t.name),
      h('div', { className: 'flex items-center text-zinc-600 text-[11px] font-mono mt-0.5' },
        h('span', { className: 'truncate' }, t.id), copyBtn(t.id)),
    ),
    h('div', { className: 'flex items-center justify-between gap-2 mt-3' },
      h('span', { className: 'badge ' + stateColour(t.state) },
        building ? h('span', { className: 'inline-flex items-center gap-1.5' }, h('span', { className: 'pt-dot-pulse' }), 'building') : (t.state || 'ready')),
      h('div', { className: 'flex items-center gap-3' },
        // Cancel is the stop button for an in-flight build (kills the host build +
        // makes the template deletable). Only shown while building + mutable.
        building && mutable && h('button', {
          className: 'btn-ghost text-[11px] text-zinc-500 hover:text-red-400 disabled:opacity-50',
          disabled: cancelling, onClick: onCancel,
        }, cancelling ? 'cancelling…' : 'Cancel build'),
        editable && h('button', { className: 'btn-secondary text-[12px]', onClick: () => onEdit(t) }, 'Edit'),
        deletable && h('button', { className: 'btn-ghost text-[11px] text-zinc-600 hover:text-red-400', onClick: () => onDelete(t) }, 'Delete'),
      ),
    ),
    section(null, h('div', null,
      kv('Scope', sc.label),
      kv('Base image', img || '—', { mono: true, copy: img }),
      kv('Version', t.version || '—'),
      entrypoint ? kv('Entrypoint', entrypoint, { mono: true, copy: entrypoint }) : null,
      readyCmd ? kv('Ready cmd', readyCmd, { mono: true, copy: readyCmd }) : null,
    )),
    section('Default resources', h('div', { className: 'flex flex-wrap gap-2' },
      chip((cpu ?? '—') + ' vCPU'),
      chip((ram != null ? (ram / 1024).toFixed(ram % 1024 === 0 ? 0 : 1) : '—') + ' GiB RAM'),
      chip((disk ?? '—') + ' GiB disk'),
    )),
    envSteps.length ? section('Environment', h('div', { className: 'space-y-1' },
      ...envSteps.map((s, i) => h('div', { key: i, className: 'flex items-baseline gap-2 text-[12px] font-mono min-w-0' },
        h('span', { className: 'text-zinc-400 shrink-0' }, s.key),
        h('span', { className: 'text-zinc-600' }, '='),
        h('span', { className: 'text-zinc-300 truncate' }, String(s.value)))),
    )) : null,
    runSteps.length ? section(`Setup · ${runSteps.length} step${runSteps.length === 1 ? '' : 's'}`, h('div', { className: 'space-y-1' },
      ...runSteps.map((s, i) => h('div', { key: i, className: 'text-[12px] font-mono text-zinc-400 truncate' },
        h('span', { className: 'text-zinc-600 mr-1.5' }, '$'), s.cmd || (s.packages ? `${s.op} ${s.packages.join(' ')}` : s.op))),
    )) : null,
    section('Activity', h('div', null,
      kv('Created', fmtDate(t.createdAt || t.created_at)),
    )),
  );

  // Build-log pane — live header (building spinner / ready ✓ / failed ✗ + salient
  // line) over an auto-scrolling stream. While building the header also carries the
  // progress heartbeat: phase · elapsed · "last output Ns ago" (the anxiety-killer
  // that tells a slow-but-alive build apart from a wedged one).
  const lineCount = logs ? logs.split('\n').length : 0;
  const header = h('div', { className: 'h-9 border-b border-zinc-900 px-3 flex items-center justify-between gap-3 shrink-0' },
    h('div', { className: 'flex items-center gap-2 text-[10.5px] uppercase tracking-[0.16em] min-w-0' },
      building ? h('span', { className: 'pt-dot-pulse' })
        : t.state === 'failed' ? h('span', { className: 'text-red-400' }, '✗')
        : h('span', { className: 'text-emerald-500' }, '✓'),
      h('span', { className: 'text-zinc-500 shrink-0' }, building ? (phase || 'building — live') : 'build log'),
    ),
    building
      ? h('div', { className: 'flex items-center gap-3 text-[10.5px] tabular-nums shrink-0' },
          elapsed ? h('span', { className: 'text-zinc-600', title: 'elapsed since build started' }, elapsed) : null,
          sinceOutput != null
            ? h('span', {
                className: stale ? 'text-amber-400' : 'text-emerald-500',
                title: stale ? 'no fresh build output recently — may be a slow step or stuck' : 'build is actively producing output',
              }, (stale ? 'no output ' : 'last output ') + rel(sinceOutput) + (stale ? '' : ' ago'))
            : null,
        )
      : (lineCount ? h('span', { className: 'text-[10.5px] text-zinc-700 tabular-nums' }, lineCount + ' lines') : null),
  );
  const stream = logs === undefined
    ? h('div', { className: 'flex-1 p-3 fade-in' },
        ...[75, 88, 80, 92, 70, 85, 60, 90, 78, 66].map((w, i) => h('span', { key: i, className: 'skeleton skel-line', style: { width: w + '%', height: '0.72rem' } })))
    : logs
      ? h('pre', { ref: preRef, onScroll: onLogScroll, className: 'flex-1 overflow-auto p-3 text-[12px] font-mono whitespace-pre-wrap break-words text-zinc-300' },
          logs, building ? h('span', { className: 'pt-cursor-blink text-zinc-500' }, '▋') : null)
      : building
        ? h('div', { className: 'flex-1 flex flex-col items-center justify-center gap-2 text-center px-6' },
            h('span', { className: 'pt-dot-pulse' }),
            h('div', { className: 'text-zinc-400 text-[12.5px]' }, phase ? phase + '…' : 'Starting build…'),
            h('div', { className: 'text-zinc-600 text-[11.5px]' }, elapsed ? 'Running for ' + elapsed + '.' : 'Preparing the build host.'),
            h('div', { className: 'text-zinc-700 text-[11px] max-w-[280px]' }, 'Typical builds finish in ~6-9 min; heavy images can take up to ~30 min. Live output appears here as it runs.'))
        : h('div', { className: 'flex-1 flex flex-col items-center justify-center text-center gap-1.5 px-6' },
            h('div', { className: 'text-zinc-400 text-[13px]' }, t.state === 'failed' ? (phase === 'cancelled' ? 'Build cancelled.' : 'No build log was captured for this failure.') : 'No build log for this template.'),
            h('div', { className: 'text-zinc-600 text-[12px]' }, t.state === 'failed' ? (phase === 'cancelled' ? 'You stopped this build; the template is deletable.' : 'The build failed before producing output.') : 'It built successfully with no captured output.'));
  const buildPane = h('div', {
    className: (mobile ? 'flex ' : 'hidden md:flex ') + 'flex-1 min-w-0 min-h-0 flex-col bg-zinc-950',
  }, header, stream);

  // Mobile: one column behind a Details / Build log tab strip. Desktop: the
  // usual side-by-side split.
  return h(Drawer, { title: 'Template', onClose, width: 'min(1080px, 94vw)', flush: true },
    mobile
      ? h('div', { className: 'flex flex-1 min-h-0 min-w-0 flex-col' },
          h(PaneTabs, {
            tabs: [{ id: 'details', label: 'Details' }, { id: 'log', label: 'Build log' }],
            active: mtab, onSelect: setMtab,
          }),
          mtab === 'details' ? details : buildPane,
        )
      : h(React.Fragment, null, details, buildPane));
}

// Pull the most telling line out of a build log for a one-line headline:
// the last line that reads like an error, else the last non-empty line.
function salientErrorLine(log) {
  const lines = (log || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const hit = [...lines].reverse().find(l => /error|failed|cannot|not found|denied|unable|no such/i.test(l));
  return hit || lines[lines.length - 1];
}

// ── build-error modal ──────────────────────────────────────────────
// The list endpoint strips buildLogs for payload size, so fetch the full
// row on demand to show exactly why a failed template's build failed.
function BuildErrorModal({ api, template, onClose }) {
  const t = template;
  const [logs, setLogs]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr]         = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get(`/v1/templates/${t.id}`).then(r => {
      // Strip ANSI colour/cursor escapes — the host emits them for terminals,
      // but a browser <pre> would render them as literal "[36m" garbage.
      if (!cancelled) setLogs((r?.buildLogs ?? r?.build_logs ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim());
    }).catch(e => !cancelled && setErr(String(e?.message || e)))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [api, t.id]);

  const img = t.image || t.base_image || t.baseImage;
  return h(Drawer, {
    title: `Build failed · ${t.name}`,
    subtitle: [img, t.version].filter(Boolean).join(' · '),
    onClose, width: '720px',
    // Same as the Network drawer: the header's close is the one close.
  },
    loading
      ? h('div', { className: 'p-3 fade-in' },
          ...[75, 88, 80, 92, 70, 85, 60, 90, 78, 66].map((w, i) => h('span', { key: i, className: 'skeleton skel-line', style: { width: w + '%', height: '0.72rem' } })))
      : err
        ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' }, err)
        : logs
          ? h(React.Fragment, null,
              // Headline: the salient error first, full log below.
              h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-3 break-words' }, salientErrorLine(logs)),
              h('div', { className: 'label mb-1' }, 'full build log'),
              h('pre', { className: 'text-[12px] text-zinc-300 font-mono whitespace-pre-wrap break-words max-h-[50vh] overflow-y-auto frame bg-black px-3 py-2' }, logs))
          : h('div', { className: 'text-zinc-500 text-[13px] py-6 text-center' }, 'No build log was captured for this failure.'),
  );
}

// ── edit-template modal ────────────────────────────────────────────
function EditTemplateModal({ api, template, onClose, onSaved }) {
  const t = template;
  const [version, setVersion] = useState(t.version || '1.0.0');
  const [cpu,     setCpu]     = useState(t.defaultCpu ?? t.default_cpu ?? 2);
  const [ram,     setRam]     = useState(t.defaultRamMb ?? t.default_ram_mb ?? 2048);
  const [disk,    setDisk]    = useState(t.defaultDiskGb ?? t.default_disk_gb ?? 4);
  const [readyCmd,setReadyCmd]= useState(t.readyCmd ?? t.ready_cmd ?? '');
  const [entrypoint, setEntrypoint] = useState(t.entrypoint ?? '');
  const [busy, setBusy] = useState(false);
  const [err,  setErr]  = useState('');

  const save = async (e) => {
    e?.preventDefault?.();
    setBusy(true); setErr('');
    try {
      await api.patch(`/v1/templates/${t.id}`, {
        version:        version.trim(),
        default_cpu:    Number(cpu),
        default_ram_mb: Number(ram),
        default_disk_gb:Number(disk),
        ready_cmd:      readyCmd.trim() || null,
        entrypoint:     entrypoint.trim() || null,
      });
      onSaved?.();
    } catch (e) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };

  return h(Drawer, {
    title: `Edit ${t.name}`, width: 'min(680px, 92vw)',
    subtitle: 'The base image is fixed — rebuild the template to change it.',
    onClose,
    footer: h(React.Fragment, null,
      h('button', { type: 'button', onClick: onClose, disabled: busy, className: 'btn-secondary' }, 'cancel'),
      h('button', { type: 'submit', form: 'edit-tpl-form', disabled: busy, className: 'btn-primary' }, h(BusyLabel, { busy: busy, idle: 'save', working: 'saving…' })),
    ),
  },
    h('form', { id: 'edit-tpl-form', onSubmit: save, className: 'space-y-4' },
      h('div', null,
        h('div', { className: 'label' }, 'image (read-only)'),
        h('input', { value: t.image || '—', disabled: true, className: 'input opacity-60 font-mono' }),
      ),
      h('div', null,
        h('div', { className: 'label' }, 'version'),
        h('input', { value: version, onChange: e => setVersion(e.target.value), className: 'input' }),
      ),
      h('div', { className: 'grid grid-cols-3 gap-3' },
        h('div', null, h('div', { className: 'label' }, 'default cpu'),
          h('input', { type: 'number', min: 1, max: 16, value: cpu, onChange: e => setCpu(e.target.value), className: 'input' })),
        h('div', null, h('div', { className: 'label' }, 'default ram (MiB)'),
          h('input', { type: 'number', min: 128, max: 16384, step: 128, value: ram, onChange: e => setRam(e.target.value), className: 'input' })),
        h('div', null, h('div', { className: 'label' }, 'default disk (GiB)'),
          h('input', { type: 'number', min: 1, max: 100, value: disk, onChange: e => setDisk(e.target.value), className: 'input' })),
      ),
      h('div', null,
        h('div', { className: 'label' }, 'entrypoint (optional)'),
        h('input', { value: entrypoint, onChange: e => setEntrypoint(e.target.value), placeholder: '/usr/local/bin/start', className: 'input font-mono' }),
      ),
      h('div', null,
        h('div', { className: 'label' }, 'ready command (optional — must exit 0 before the sandbox is marked ready)'),
        h('input', { value: readyCmd, onChange: e => setReadyCmd(e.target.value), placeholder: 'curl -fsS http://localhost:8000/health', className: 'input font-mono' }),
      ),
      h(InlineError, { msg: err, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2' }),
    ),
  );
}

// ── new-template modal ────────────────────────────────────────────
function NewTemplateModal({ api, onClose, onCreated, appsEnabled }) {
  const [regions, setRegions] = useState([]);
  const [region, setRegion] = useState('');
  useEffect(() => {
    let active = true;
    api.get('/v1/regions').then(rows => { if (active) setRegions(rows || []); }).catch(() => {});
    return () => { active = false; };
  }, [api]);
  const [source,  setSource]  = useState('image');      // 'image' | 'git' (git = apps-only)
  const [name,    setName]    = useState('');
  const [image,   setImage]   = useState('');
  // git-source fields (POST /v1/templates/from-git)
  const [repo,       setRepo]       = useState('');
  const [gitRef,     setGitRef]     = useState('');
  const [subdir,     setSubdir]     = useState('');
  const [dockerfile, setDockerfile] = useState('');
  const [gitToken,   setGitToken]   = useState('');
  const [cpu,     setCpu]     = useState(2);
  const [ram,     setRam]     = useState(2048);
  const [disk,    setDisk]    = useState(4);
  const [size,    setSize]    = useState(2048);          // MiB ext4
  const [envRows, setEnvRows] = useState([{ k: '', v: '' }]);  // baked-in env vars
  const [setup,   setSetup]   = useState('');            // shell setup commands, one per line
  const [entrypoint, setEntrypoint] = useState('');
  const [readyCmd,   setReadyCmd]   = useState('');
  const [rtab,    setRtab]    = useState('env');         // right-pane tab: env | setup | advanced
  // Mobile has no right pane — the same tabs run the single column, with the
  // core config as 'basics'. Without this, env/setup/advanced were unreachable
  // on a phone and a template could only ever be built bare.
  const mobile = useIsMobile();
  const [mtab, setMtab] = useState('basics');
  const [busy,    setBusy]    = useState(false);
  const [err,     setErr]     = useState('');
  const [fieldErr, setFieldErr] = useState({});       // { fieldKey: message } from zod issues

  const clearField = (k) => setFieldErr(fe => (fe[k] ? { ...fe, [k]: undefined } : fe));
  const eClass = (k, extra) => 'input' + (extra ? ' ' + extra : '') + (fieldErr[k] ? ' input-error' : '');
  const eHint  = (k) => fieldErr[k] ? h('div', { className: 'text-[11px] text-red-400 mt-1' }, fieldErr[k]) : null;

  const setEnv = (i, patch) => setEnvRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r));
  const addEnv = () => setEnvRows(rs => [...rs, { k: '', v: '' }]);
  const rmEnv  = (i) => setEnvRows(rs => rs.length === 1 ? [{ k: '', v: '' }] : rs.filter((_, j) => j !== i));

  const submit = async (e) => {
    e?.preventDefault?.();
    setBusy(true); setErr(''); setFieldErr({});
    try {
      const common = {
        name: name.trim(),
        ...(region ? { region } : {}),
        default_cpu: Number(cpu), default_ram_mb: Number(ram),
        default_disk_gb: Number(disk), size_mb: Number(size),
      };
      let r;
      if (source === 'git') {
        // Build from a git repo's Dockerfile (or nixpacks auto-detect). Optional
        // ref/subdir/dockerfile/token; the token is for private repos and isn't
        // persisted on the template.
        r = await api.post('/v1/templates/from-git', {
          ...common,
          repo: repo.trim(),
          ...(gitRef.trim()     ? { ref: gitRef.trim() }         : {}),
          ...(subdir.trim()     ? { subdir: subdir.trim() }      : {}),
          ...(dockerfile.trim() ? { dockerfile: dockerfile.trim() } : {}),
          ...(gitToken.trim()   ? { token: gitToken.trim() }     : {}),
        });
      } else {
        // Build declarative steps from the env grid + setup commands. Env first
        // (so setup commands can use them), then each non-empty setup line as a run.
        const steps = [];
        for (const { k, v } of envRows) if (k.trim()) steps.push({ op: 'env', key: k.trim(), value: v });
        for (const line of setup.split('\n').map(s => s.trim()).filter(Boolean)) steps.push({ op: 'run', cmd: line });
        const ep = entrypoint.trim(), rc = readyCmd.trim();
        // from-spec is the superset (steps/entrypoint/ready_cmd); fall back to the
        // lean from-image path when there's nothing but a base image + resources.
        const advanced = steps.length || ep || rc;
        r = advanced
          ? await api.post('/v1/templates/from-spec', { ...common, base_image: image.trim(), steps, entrypoint: ep || undefined, ready_cmd: rc || undefined })
          : await api.post('/v1/templates/from-image', { ...common, image: image.trim(), entrypoint: ep || undefined });
      }
      if (r?.id) onCreated?.({ ...r, name: name.trim(), state: r.state || 'building' });
    } catch (e) {
      const fe = fieldErrorsFrom(e?.body);
      setFieldErr(fe);
      setErr(Object.keys(fe).length ? '' : (apiErrorSummary(e?.body) || e?.message || String(e)));
    } finally { setBusy(false); }
  };

  const numField = (lbl, k, val, set, opts) => h('div', null,
    h('div', { className: 'label' }, lbl),
    h('input', { type: 'number', ...opts, value: val, onChange: e => { set(e.target.value); clearField(k); }, className: eClass(k) }),
    eHint(k));

  const gitMode = appsEnabled && source === 'git';
  // Right-pane tabs mirror the New-sandbox modal. Image builds get env / setup /
  // advanced; git builds have none of those (the repo's Dockerfile defines them),
  // so the right pane shows repository access instead.
  const imageTabs = [['env', 'Env variables'], ['setup', 'Setup commands'], ['advanced', 'Advanced']];
  // Mobile: one strip drives the whole form — Basics + those same tabs.
  const mobileTabs = [{ id: 'basics', label: 'Basics' }].concat(
    gitMode ? [{ id: 'git', label: 'Repository' }] : imageTabs.map(([id, label]) => ({ id, label })));
  const pickMobileTab = (id) => { setMtab(id); if (id !== 'basics' && id !== 'git') setRtab(id); };

  return h(Drawer, {
    title: 'New template',
    subtitle: gitMode
      ? 'Built from a git repo — Dockerfile or auto-detected. Then it streams the build.'
      : 'Built from any Docker image. Bake in env + setup, then it streams the build.',
    onClose, width: 'min(1000px, 94vw)', flush: true,
    footer: h(React.Fragment, null,
      h('button', { type: 'button', onClick: onClose, disabled: busy, className: 'btn-secondary' }, 'cancel'),
      h('button', { type: 'submit', form: 'new-tpl-form', disabled: busy || !name || (gitMode ? !repo : !image), className: 'btn-primary' }, h(BusyLabel, { busy, working: 'queueing…', idle: 'Build template' })),
    ),
  },
    h('form', { id: 'new-tpl-form', onSubmit: submit, className: 'flex flex-col md:flex-row w-full min-h-0 md:h-full' + (mobile ? ' flex-1' : '') },
      // Mobile tab strip. Panes are mounted/unmounted rather than display:none'd:
      // a hidden `required` input makes Chrome silently refuse the submit.
      mobile && h(PaneTabs, { tabs: mobileTabs, active: mtab, onSelect: pickMobileTab }),
      // ── LEFT pane: core config (source · name · image/repo · resources) ──
      (!mobile || mtab === 'basics') && h('div', { className: (mobile ? 'flex-1 min-h-0' : 'w-full md:w-[400px] md:shrink-0 md:border-r border-zinc-900') + ' overflow-y-auto p-5 space-y-5' },
        h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-400 frame border-red-900/60 bg-red-950/20 px-3 py-2' }),

        regions.length > 1 && h('label', { className: 'block' },
          h('span', { className: 'label' }, 'Region'),
          h(PlatinumSelect, { value: region, onChange: e => setRegion(e.target.value), className: 'input', 'aria-label': 'Template region' },
            h('option', { value: '' }, 'Default region'),
            ...regions.map(r => h('option', { key: r.region, value: r.region }, r.label || r.region)))),

        // source — docker image vs git repo. Git builds are the apps build
        // primitive, so the toggle only appears when the apps feature is enabled;
        // otherwise template create is image-only.
        appsEnabled && h('div', null,
          h('div', { className: 'label mb-2' }, 'build from'),
          h('div', { className: 'flex' },
            [['image', 'Docker image'], ['git', 'Git repo']].map(([m, lbl], i) => h('button', {
              key: m, type: 'button', onClick: () => { setSource(m); setErr(''); setFieldErr({}); setMtab('basics'); if (m === 'git') setRtab('env'); },
              'aria-pressed': source === m,
              className: 'flex-1 h-9 text-[11px] uppercase tracking-wider transition-colors border border-zinc-800 ' +
                (i ? 'border-l-0 ' : '') +
                (source === m ? 'bg-zinc-100 text-zinc-950 font-medium' : 'bg-black text-zinc-500 hover:text-zinc-300'),
            }, lbl)),
          ),
        ),

        // name
        h('div', null, h('div', { className: 'label' }, 'name'),
          h('input', { value: name, onChange: e => { setName(e.target.value); clearField('name'); }, placeholder: 'my-python', required: true,
            pattern: '[a-z0-9][a-z0-9._\\-]*', className: eClass('name') }),
          eHint('name')),

        // docker image OR repo url
        !gitMode && h('div', null, h('div', { className: 'label' }, 'docker image · pinned, no :latest'),
          h('input', { value: image, onChange: e => { setImage(e.target.value); clearField('image'); }, placeholder: 'python:3.13-slim', required: true,
            className: eClass('image', 'font-mono') }),
          eHint('image', 'base_image')),
        gitMode && h('div', null, h('div', { className: 'label' }, 'repository · http(s) git URL'),
          h('input', { value: repo, onChange: e => { setRepo(e.target.value); clearField('repo'); }, placeholder: 'https://github.com/acme/app', required: true,
            className: eClass('repo', 'font-mono') }),
          eHint('repo')),

        // git ref / subdir / dockerfile
        gitMode && h('div', { className: 'grid grid-cols-3 gap-3' },
          h('div', null, h('div', { className: 'label' }, 'ref'),
            h('input', { value: gitRef, onChange: e => setGitRef(e.target.value), placeholder: 'main', className: 'input font-mono' })),
          h('div', null, h('div', { className: 'label' }, 'subdir'),
            h('input', { value: subdir, onChange: e => setSubdir(e.target.value), placeholder: 'apps/api', className: 'input font-mono' })),
          h('div', null, h('div', { className: 'label' }, 'dockerfile'),
            h('input', { value: dockerfile, onChange: e => setDockerfile(e.target.value), placeholder: 'Dockerfile', className: 'input font-mono' })),
        ),

        // resources
        h('div', null,
          h('div', { className: 'label mb-2' }, 'default resources'),
          h('div', { className: 'grid grid-cols-2 gap-3' },
            numField('vCPU', 'default_cpu', cpu, setCpu, { min: 1, max: 16 }),
            numField('RAM · MiB', 'default_ram_mb', ram, setRam, { min: 128, max: 16384, step: 128 }),
            numField('Disk · GiB', 'default_disk_gb', disk, setDisk, { min: 1, max: 100 }),
            numField('Image · MiB', 'size_mb', size, setSize, { min: 256, max: 8192, step: 256 }),
          ),
        ),
      ),

      // ── RIGHT pane: tabbed (image) or repository access (git). Below md it is
      // not a column but the non-Basics tabs of the strip above. ──
      (!mobile || mtab !== 'basics') && h('div', { className: (mobile ? 'flex ' : 'hidden md:flex ') + 'flex-1 min-w-0 min-h-0 flex-col' },
        // tab bar — image mode only (git has no env/setup/advanced), desktop
        // only (mobile's strip already carries these tabs)
        !mobile && !gitMode && h(PaneTabs, {
          tabs: imageTabs.map(([id, label]) => ({ id, label })), active: rtab, onSelect: setRtab,
        }),
        !mobile && gitMode && h('div', { className: 'h-9 flex items-center border-b border-zinc-900 shrink-0 px-4 text-[10.5px] uppercase tracking-[0.16em] text-zinc-100' }, 'Repository access'),

        // body
        h('div', { className: 'flex-1 overflow-y-auto p-5' },
          gitMode
            ? h('div', { className: 'space-y-4 max-w-[440px]' },
                h('div', null, h('div', { className: 'label' }, 'access token · private repos only'),
                  h('input', { type: 'password', value: gitToken, onChange: e => setGitToken(e.target.value), placeholder: 'ghp_…', autoComplete: 'off',
                    className: 'input font-mono' }),
                  h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' }, 'Used once to clone — never stored on the template or in build logs. Leave blank for public repos.')),
                h('div', { className: 'text-[12px] text-zinc-500 leading-relaxed frame bg-zinc-950/40 p-3' },
                  'The repo is cloned on a build host and built from its ',
                  h('code', { className: 'text-zinc-300' }, 'Dockerfile'),
                  ' (or the path above). No Dockerfile? A framework is auto-detected and packed. Env vars, setup commands, and the entrypoint come from the repo — not this form.'),
              )
            : rtab === 'env'
              ? h('div', null,
                  h('div', { className: 'label mb-2' }, 'environment variables'),
                  h('div', { className: 'space-y-2' },
                    ...envRows.map((row, i) => h('div', { key: i, className: 'flex items-center gap-2' },
                      h('input', { value: row.k, onChange: e => setEnv(i, { k: e.target.value }), placeholder: 'KEY', className: 'input font-mono flex-1' }),
                      h('span', { className: 'text-zinc-600' }, '='),
                      h('input', { value: row.v, onChange: e => setEnv(i, { v: e.target.value }), placeholder: 'value', className: 'input font-mono flex-1' }),
                      h('button', { type: 'button', onClick: () => rmEnv(i), className: 'btn-ghost text-zinc-600 hover:text-red-400 px-2', title: 'remove' }, '✕'),
                    )),
                  ),
                  h('button', { type: 'button', onClick: addEnv, className: 'btn-ghost text-[12px] text-zinc-400 mt-2' }, '+ add variable'),
                  h('div', { className: 'text-[11px] text-zinc-600 mt-3' }, 'Baked into the image at build time (ENV) — available to setup commands and every sandbox from this template.'),
                )
              : rtab === 'setup'
                ? h('div', null,
                    h('div', { className: 'label mb-2' }, 'setup commands'),
                    h('textarea', {
                      value: setup, onChange: e => setSetup(e.target.value), rows: 12, spellCheck: false,
                      placeholder: 'pip install -r requirements.txt\napt-get update && apt-get install -y ffmpeg',
                      className: 'input w-full font-mono text-[12px] leading-relaxed', style: { height: 'auto' },
                    }),
                    h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' }, 'One shell command per line — each runs during the build (RUN), in order.'),
                  )
                : h('div', { className: 'space-y-4 max-w-[440px]' },
                    h('div', null, h('div', { className: 'label' }, 'entrypoint'),
                      h('input', { value: entrypoint, onChange: e => setEntrypoint(e.target.value), placeholder: '/usr/local/bin/start', className: 'input font-mono' }),
                      h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' }, 'Overrides the image entrypoint. Optional.')),
                    h('div', null, h('div', { className: 'label' }, 'ready command'),
                      h('input', { value: readyCmd, onChange: e => setReadyCmd(e.target.value), placeholder: 'curl -sf localhost:8000/health', className: 'input font-mono' }),
                      h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' }, 'Run to decide when a sandbox is ready. Optional.')),
                  ),
        ),
      ),
    ),
  );
}

// ── usage-history chart ────────────────────────────────────────────
// Snapping range stops (the slider is 0..2). Each picks a window + the
// server-side date_trunc bucket: 24h→hourly, 7d/30d→daily.
const USAGE_RANGES = [
  { key: '24h', bucket: 'hour', windowMs: 24 * 60 * 60 * 1000 },
  { key: '7d',  bucket: 'day',  windowMs: 7 * 24 * 60 * 60 * 1000 },
  { key: '30d', bucket: 'day',  windowMs: 30 * 24 * 60 * 60 * 1000 },
];
const USAGE_METRICS = [
  { key: 'cost', label: 'Cost', field: 'cost_usd',        color: '#7c3aed',
    axis: v => '$' + (Number(v) < 1 ? Number(v).toFixed(3) : Number(v).toFixed(2)),
    tip:  v => '$' + Number(v).toFixed(4) },
  { key: 'cpu',  label: 'CPU',  field: 'cpu_seconds',     color: '#2563eb',
    axis: v => usageShortNum(Number(v) / 3600),
    tip:  v => fmtQty(Number(v) / 3600) + ' core-hours' },
  { key: 'ram',  label: 'Memory',  field: 'ram_gib_seconds', color: '#059669',
    axis: v => usageShortNum(Number(v) / 3600),
    tip:  v => fmtQty(Number(v) / 3600) + ' GiB-hours' },
  { key: 'requests', label: 'Requests', field: 'requests', color: '#d97706',
    axis: v => usageShortNum(v),
    tip:  v => Number(v).toLocaleString() + ' requests' },
];
function usageShortNum(v) {
  v = Number(v) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
  return String(Math.round(v));
}
// Snap a timestamp down to the UTC hour/day boundary the server's date_trunc uses.
function usageAlignMs(ms, bucket) {
  const d = new Date(ms);
  if (bucket === 'hour') d.setUTCMinutes(0, 0, 0);
  else d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}
// Build the full bucket axis and zero-fill gaps so idle hours/days still render.
function usageGapFill(points, bucket, windowMs) {
  const stepMs = bucket === 'hour' ? 3_600_000 : 86_400_000;
  const byKey = new Map((points || []).map(p => [usageAlignMs(new Date(p.bucket).getTime(), bucket), p]));
  const end = usageAlignMs(Date.now(), bucket);
  const start = usageAlignMs(Date.now() - windowMs, bucket);
  const out = [];
  for (let t = start; t <= end; t += stepMs) {
    out.push(byKey.get(t) || { bucket: new Date(t).toISOString(), cpu_seconds: 0, ram_gib_seconds: 0, cost_usd: 0 });
  }
  return out;
}
function usageBucketLabel(iso, bucket) {
  const d = new Date(iso);
  return bucket === 'hour' ? d.toISOString().slice(11, 16) + 'Z' : d.toISOString().slice(5, 10);
}

// Segmented control — the right pattern for a few discrete options (time range,
// metric). One bordered group with hairline dividers and a crisp white active
// segment. Sharp-edged to match the dashboard chrome.
// `full` stretches the control to 100% width with equal-width segments — use it
// inside narrow containers (drawers) so options never clip off the edge.
function Segmented({ options, value, onChange, ariaLabel, full, tall, disabled }) {
  // `tall` = match the standard control height (--ctl-h) so the toggle lines up
  // with inputs/buttons on the same row; default stays the compact height.
  return h('div', {
    className: (full ? 'flex w-full' : 'inline-flex') + ' frame bg-black/[0.03] overflow-hidden' + (disabled ? ' opacity-40 pointer-events-none' : ''),
    role: 'tablist', 'aria-label': ariaLabel,
  },
    // type='button' is load-bearing, not decoration. A <button> inside a <form>
    // defaults to type='submit', and this control is used inside forms (the
    // port-expose row is one), so picking a segment submitted the form: the
    // Public/Private toggle fired expose() and painted "port must be 1..65535"
    // over an untouched field. Nothing about choosing a segment is a submit.
    options.map((o, i) => h('button', {
      key: o.key, type: 'button', disabled, onClick: () => onChange(o.key), role: 'tab', 'aria-selected': value === o.key,
      className: (full ? 'flex-1 text-center ' : '') + 'px-3 text-[12px] whitespace-nowrap transition-colors flex items-center justify-center ' +
        (tall ? 'h-[var(--ctl-h)] ' : 'py-1 leading-5 ') +
        (i > 0 ? 'border-l border-zinc-800 ' : '') +
        (value === o.key ? 'seg-on font-medium' : 'text-zinc-400 hover:text-zinc-100 hover:bg-black/[0.04]'),
    }, o.label)),
  );
}

function UsageHistoryChart({ api, authedAt }) {
  const ct = chartTheme(React.useContext(ChartThemeCtx));
  const [rangeIdx, setRangeIdx] = useState(1); // default 7d
  const [metric, setMetric] = useState('cost');
  const [series, setSeries] = useState(null);
  const [err, setErr] = useState('');
  const range = USAGE_RANGES[rangeIdx];
  useEffect(() => {
    let alive = true;
    setSeries(null); setErr('');
    const sinceMs = Date.now() - range.windowMs;
    api.get(`/v1/billing/usage?series=${range.bucket}&since_ms=${sinceMs}`)
      .then(r => { if (alive) setSeries(r); })
      .catch(() => { if (alive) setErr('Usage history is unavailable right now.'); });
    return () => { alive = false; };
  }, [api, authedAt, rangeIdx]);

  const m = USAGE_METRICS.find(x => x.key === metric);
  const data = useMemo(() => usageGapFill(series && series.points, range.bucket, range.windowMs)
    .map(p => ({ label: usageBucketLabel(p.bucket, range.bucket), value: p[m.field] || 0 })),
    [series, metric, rangeIdx]);
  const tickEvery = Math.max(0, Math.floor(data.length / 8));
  const hasData = data.some(d => d.value > 0);
  const widerHint = rangeIdx < USAGE_RANGES.length - 1; // suggest a wider window unless already at max
  const emptyHint = metric === 'requests'
    ? 'No external requests were recorded in this window.'
    : widerHint ? 'No usage recorded in this window — try a wider range.' : 'No usage recorded in this window yet.';

  // The window's total for the picked metric, so the chart answers "how much"
  // as well as "when" without hovering every bar.
  const windowTotal = series && hasData ? data.reduce((a, d) => a + (Number(d.value) || 0), 0) : null;

  return h(BillingCard, {
    title: 'Usage history',
    meta: windowTotal != null && h('span', { className: 'text-[12px] text-zinc-500 tabular-nums' }, m.tip(windowTotal) + ` in ${range.key}`),
    actions: h(React.Fragment, null,
      h(Segmented, {
        ariaLabel: 'time range', value: range.key,
        options: USAGE_RANGES.map(r => ({ key: r.key, label: r.key })),
        onChange: k => setRangeIdx(USAGE_RANGES.findIndex(r => r.key === k)),
      }),
      h(Segmented, {
        ariaLabel: 'metric', value: metric,
        options: USAGE_METRICS.map(x => ({ key: x.key, label: x.label })),
        onChange: setMetric,
      }),
    ),
    className: 'mb-4',
  },
    h('div', { style: { width: '100%', height: 240 } },
      err ? h('div', { className: 'text-red-400 text-[12px] h-full flex items-center justify-center' }, err)
      : !series ? h('div', { className: 'skeleton skel-chart fade-in', style: { width: '100%', height: '100%' } })
      : !hasData ? h('div', { className: 'h-full flex flex-col items-center justify-center gap-1 text-center' },
          h('div', { className: 'text-zinc-400 text-[13px]' }, `No ${m.label.toLowerCase()} usage in the last ${range.key}`),
          h('div', { className: 'text-zinc-600 text-[12px]' }, emptyHint),
        )
      : h(ResponsiveContainer, { width: '100%', height: '100%' },
          h(BarChart, { data, margin: { top: 8, right: 8, left: 0, bottom: 0 } },
            h(CartesianGrid, { strokeDasharray: '3 3', stroke: ct.grid, vertical: false }),
            h(XAxis, { dataKey: 'label', tick: { fontSize: 11, fill: ct.axis }, axisLine: { stroke: ct.grid }, tickLine: false, interval: tickEvery }),
            h(YAxis, { tick: { fontSize: 11, fill: ct.axis }, axisLine: false, tickLine: false, width: 56, tickFormatter: m.axis }),
            h(Tooltip, {
              cursor: { fill: ct.cursor },
              contentStyle: { background: ct.ttBg, border: '1px solid ' + ct.ttBorder, borderRadius: 0, fontSize: 12, boxShadow: '0 4px 12px rgba(0,0,0,0.08)' },
              labelStyle: { color: ct.ttLabel },
              formatter: v => [m.tip(v), m.label],
            }),
            h(Bar, { dataKey: 'value', fill: m.color, maxBarSize: 44 }),
          ),
        ),
    ),
  );
}

// ── billing layout ─────────────────────────────────────────────────
// Every Billing section is the same card: a sentence-case title with an
// optional status chip beside it, one line saying what the section is for,
// actions pinned right, then the body. One shape keeps the four sub-tabs
// reading as one page instead of a stack of differently-built boxes.
function BillingCard({ title, desc, meta, actions, children, className = '', cardRef }) {
  return h('section', { ref: cardRef, className: 'frame bg-zinc-950/40 p-4 sm:p-5 min-w-0 flex flex-col ' + className },
    (title || actions) && h('div', { className: 'flex flex-wrap items-start gap-x-3 gap-y-2 mb-3.5' },
      h('div', { className: 'min-w-0 mr-auto' },
        h('div', { className: 'flex flex-wrap items-center gap-2' },
          title && h('h2', { className: 'text-[13px] font-medium text-zinc-100' }, title),
          meta),
        desc && h('div', { className: 'text-[12px] text-zinc-500 mt-0.5' }, desc)),
      actions && h('div', { className: 'flex flex-wrap items-center gap-2' }, actions)),
    children);
}

// A labelled figure. `value == null` skeletons at the final height so the row
// never jumps when the number lands.
function BillingStat({ label, value, hint, tone = 'text-zinc-100', className = '' }) {
  return h('div', { className: 'bg-zinc-950/40 px-4 py-3.5 min-w-0 ' + className },
    h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 truncate' }, label),
    value == null
      ? h('span', { className: 'skeleton', style: { display: 'block', width: '84px', height: '1.5rem', marginTop: '0.35rem' } })
      : h('div', { className: 'text-2xl mt-1 tabular-nums truncate ' + tone }, value),
    hint && h('div', { className: 'text-[11px] text-zinc-600 mt-1 truncate' }, hint));
}

// Spend-against-ceiling bar. Tone escalates at 90% and 100%, the same steps the
// copy beside it uses.
function spendTone(pct) {
  if (pct == null) return { text: 'text-zinc-500', bar: 'bg-brand-500' };
  if (pct >= 100) return { text: 'text-red-400', bar: 'bg-red-500' };
  if (pct >= 90) return { text: 'text-amber-400', bar: 'bg-amber-500' };
  return { text: 'text-zinc-500', bar: 'bg-brand-500' };
}
function SpendGauge({ pct, className = '' }) {
  if (pct == null) return null;
  return h('div', { className: 'h-1.5 bg-zinc-900 overflow-hidden ' + className, role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
    h('div', { className: 'h-full ' + spendTone(pct).bar, style: { width: Math.max(1, pct) + '%' } }));
}

// Pager for lists the server pages WITHOUT a total (it reports has_more by
// reading one row past the page). Same controls as TablePager, minus the
// page count it cannot know.
function SeqPager({ offset, limit, count, hasMore, onOffset, onLimit, noun = 'row', nounPlural = null, sizes = [10, 25, 50, 100] }) {
  if (offset === 0 && !hasMore && count <= sizes[0]) return null;
  const label = nounPlural || noun + 's';
  const nav = (glyph, title, to, disabled) => h('button', {
    type: 'button', onClick: () => !disabled && onOffset(to), disabled, title, 'aria-label': title,
    className: 'icon-btn !w-7 !h-7 ' + (disabled ? 'opacity-30 pointer-events-none' : ''),
  }, glyph);
  return h('div', { className: 'flex flex-wrap items-center gap-x-4 gap-y-2 mt-3 text-[12px] text-zinc-500' },
    h('div', { className: 'flex items-center gap-3' },
      h(PlatinumSelect, {
        'aria-label': 'Rows per page', value: limit, onChange: e => onLimit(Number(e.target.value)),
        className: 'input text-[12px]',
        style: { width: 'auto', height: '28px', lineHeight: '26px', paddingTop: 0, paddingBottom: 0 },
      }, sizes.map(n => h('option', { key: n, value: n }, `${n} / page`))),
      h('span', { className: 'tabular-nums whitespace-nowrap' },
        count === 0 ? `No ${label}` : `${(offset + 1).toLocaleString()}–${(offset + count).toLocaleString()} ${count === 1 && offset === 0 ? noun : label}`),
    ),
    h('div', { className: 'flex items-center gap-2 ml-auto' },
      h('span', { className: 'tabular-nums whitespace-nowrap' }, `Page ${Math.floor(offset / limit) + 1}`),
      h('div', { className: 'flex items-center gap-0.5' },
        nav('«', 'First page', 0, offset === 0),
        nav('‹', 'Previous page', Math.max(0, offset - limit), offset === 0),
        nav('›', 'Next page', offset + limit, !hasMore),
      ),
    ),
  );
}

// Client-side CSV of what a table holds. Cells that a spreadsheet would read
// as a formula (a sandbox name starting with '=' is user input) are prefixed
// with a quote so opening the export never executes anything.
function downloadCsv(filename, header, rows) {
  const esc = (v) => {
    let s = v == null ? '' : String(v);
    if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const body = [header, ...rows].map(r => r.map(esc).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([body], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const csvStamp = () => new Date().toISOString().slice(0, 10);

// ── activity (credit ledger) ───────────────────────────────────────
// Every movement of the balance, newest first, server-paged. The filters map
// onto ledger types; "Credits" groups the three ways credit arrives without
// a card being charged.
const LEDGER_FILTERS = [
  { key: 'all',       label: 'All',          types: '' },
  { key: 'purchases', label: 'Purchases',    types: 'purchase' },
  { key: 'topups',    label: 'Auto top-ups', types: 'topup' },
  { key: 'usage',     label: 'Usage',        types: 'usage' },
  { key: 'credits',   label: 'Credits',      types: 'grant,promotion,admin_adjustment' },
  { key: 'refunds',   label: 'Refunds',      types: 'refund,dispute' },
];
// Our own words per entry type. The row's server-side description and reason
// are NOT shown: adjustments and grants can carry operator notes.
const LEDGER_TYPE_LABEL = {
  purchase: 'Credit purchase', topup: 'Auto top-up', usage: 'Sandbox usage', grant: 'Free credits',
  promotion: 'Promo code', admin_adjustment: 'Account adjustment', refund: 'Refund', dispute: 'Payment dispute',
};
// A usage debit names the meter it settles; volumes, egress, template builds
// and snapshots are debited apart from sandboxes.
const LEDGER_METER_LABEL = {
  volume_storage: 'Volume storage', egress: 'Network egress',
  template_build: 'Template build', snapshot_storage: 'Snapshot storage',
};
const ledgerLabel = (r) => (r.type === 'usage' && LEDGER_METER_LABEL[r.meter])
  || LEDGER_TYPE_LABEL[r.type] || 'Other';
const fmtLedgerWhen = (v) => {
  const ms = parseTsMs(v);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' +
    d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};
const fmtLedgerUsd = (n, type) => {
  const v = Number(n) || 0;
  return (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(type === 'usage' ? 4 : 2);
};

function LedgerPanel({ api, authedAt, reloadKey }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [hasMore, setHasMore] = useState(false);
  // An older control plane ignores offset/type and omits has_more. Then the
  // list is one fixed page and the filters would lie, so both are hidden.
  const [paged, setPaged] = useState(true);
  const [filter, setFilter] = useState('all');
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(10);

  useEffect(() => {
    let live = true;
    setErr('');
    const f = LEDGER_FILTERS.find(x => x.key === filter);
    const qs = `limit=${limit}&offset=${offset}` + (f && f.types ? `&type=${f.types}` : '');
    api.get('/v1/billing/ledger?' + qs, { quiet: true })
      .then(r => {
        if (!live) return;
        const supported = typeof r?.has_more === 'boolean';
        setRows(r?.ledger || []);
        setPaged(supported);
        setHasMore(supported && r.has_more);
      })
      .catch(() => { if (live) { setRows([]); setErr('unavailable'); } });
    return () => { live = false; };
  }, [api, authedAt, reloadKey, filter, offset, limit]);

  const list = rows || [];
  return h(BillingCard, {
    title: 'Activity',
    actions: paged && h(PlatinumSelect, {
      'aria-label': 'Filter activity', value: filter,
      onChange: e => { setFilter(e.target.value); setOffset(0); },
      className: 'input text-[12px]',
      style: { width: 'auto', height: '28px', lineHeight: '26px', paddingTop: 0, paddingBottom: 0 },
    }, LEDGER_FILTERS.map(f => h('option', { key: f.key, value: f.key }, f.label))),
  },
    err
      ? h('div', { className: 'text-[12px] text-amber-400/90' }, 'Activity is unavailable right now.')
      : rows == null
        ? h('table', { className: 'w-full data-table text-[12px]' }, h('tbody', { className: 'divide-y divide-zinc-900' },
            SkelRows([{ w: 120 }, { w: 160 }, { w: 70, num: true }, { w: 70, num: true }], 5)))
        : !list.length
          ? h('div', { className: 'py-8' }, h(EmptyState, {
              art: EaArt.card(), delay: -2,
              title: filter === 'all' ? 'No activity yet.' : 'Nothing matches this filter.',
              hint: filter === 'all' ? 'purchases, credits and usage appear here' : 'try another filter',
            }))
          : h(React.Fragment, null,
              h('div', { className: 'overflow-x-auto -mx-4 sm:-mx-5 border-y border-zinc-900' },
                h('table', { className: 'w-full data-table' },
                  h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                    h('tr', null,
                      h('th', null, 'date'),
                      h('th', null, 'activity'),
                      h('th', { className: 'text-right' }, 'amount'),
                      h('th', { className: 'text-right' }, 'balance'),
                    )),
                  h('tbody', { className: 'divide-y divide-zinc-900' },
                    list.map(r => h('tr', { key: r.id },
                      h('td', { className: 'text-zinc-400 text-[12px] whitespace-nowrap' }, fmtLedgerWhen(r.created_at)),
                      h('td', { className: 'text-zinc-300 text-[13px] whitespace-nowrap' }, ledgerLabel(r)),
                      h('td', { className: 'text-right tabular-nums whitespace-nowrap ' + (Number(r.amount_usd) >= 0 ? 'text-emerald-400' : 'text-zinc-300') },
                        fmtLedgerUsd(r.amount_usd, r.type)),
                      h('td', { className: 'text-right tabular-nums whitespace-nowrap text-zinc-500' },
                        r.balance_after_usd == null ? '—' : (Number(r.balance_after_usd) < 0 ? '−$' : '$') + fmtUsd(Math.abs(Number(r.balance_after_usd)))),
                    ))),
                )),
              paged && h(SeqPager, {
                offset, limit, count: list.length, hasMore,
                onOffset: setOffset, onLimit: (n) => { setLimit(n); setOffset(0); },
                noun: 'entry', nounPlural: 'entries',
              }),
            ),
  );
}

// ── prepaid credits panel ──────────────────────────────────────────
// Balance + credit-pack purchase (Stripe hosted Checkout) + auto top-up + ledger.
// Shown at the top of the Billing tab. Buying a pack POSTs /v1/billing/checkout,
// RECORDS the pending session locally, then redirects to Stripe; on return the
// dashboard lands on /dashboard?billing=pending|cancel and PendingPurchaseWatcher
// reconciles it against the server.
//
// Honesty rules, each one paid for by a real lie this panel used to tell:
//   - `has_saved_card` gates every auto-top-up claim. `has_customer` flips true
//     after an ABANDONED checkout, so it never meant "a card is on file" — the
//     "add credits once so your card is saved" warning vanished for people who
//     had no card at all.
//   - auto top-up is TOP-UP-TO-TARGET: the charge brings the balance UP TO
//     (threshold + amount). It is not "add $N".
//   - the balance only goes red when `enforced` says a low balance has
//     consequences for THIS org. Most orgs sit at $0 with nothing enforced.
//   - the purchase UI only renders when `billing_configured`, otherwise the
//     click toasts the server's raw ".env" setup error at a customer.

// Tolerant reads of the newer billing shapes — an older control plane omits
// them entirely, and a missing field must degrade to "unknown", never to NaN.
const pmList = (r) => {
  const arr = Array.isArray(r) ? r : (r?.payment_methods || r?.methods || r?.cards || r?.data);
  return Array.isArray(arr) ? arr.filter((x) => x && (x.id || x.last4)) : [];
};
// Cards per page in the Payment methods block. Matches the server's default page
// size, so the pager and the API agree without passing the number around.
const CARD_PAGE_SIZE = 5;
// '' → null (unset), 'abc' → NaN so a caller can reject it. Number('') is 0 and
// Number('abc') is NaN, and BOTH used to reach the server: NaN serialised to
// null and silently wiped the stored threshold, 0 read as "top up below $0".
const usdOrNull = (v) => {
  const t = String(v ?? '').trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
};
const fmtUsd = (n) => Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Postgres timestamps can arrive as '2026-07-25 10:00:00+00' when a row passes
// straight through — not ISO enough for every browser's Date parser.
const parseTsMs = (v) => {
  if (!v) return NaN;
  return Date.parse(String(v).replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
};
const fmtMinutes = (m) => {
  const n = Math.max(0, Math.round(Number(m) || 0));
  if (n < 60) return n + (n === 1 ? ' minute' : ' minutes');
  const hrs = Math.round(n / 60);
  if (hrs < 48) return hrs + (hrs === 1 ? ' hour' : ' hours');
  const days = Math.round(hrs / 24);
  return days + (days === 1 ? ' day' : ' days');
};
const cardLabel = (pm) => {
  const brand = String(pm?.brand || 'card');
  return brand.charAt(0).toUpperCase() + brand.slice(1) + ' •••• ' + String(pm?.last4 || '••••');
};
const cardExp = (pm) => {
  const m = Number(pm?.exp_month), y = Number(pm?.exp_year);
  if (!Number.isFinite(m) || !Number.isFinite(y) || m < 1 || m > 12) return null;
  return { m, y, label: 'exp ' + String(m).padStart(2, '0') + '/' + String(y).slice(-2) };
};
const cardExpired = (pm) => {
  const e = cardExp(pm);
  if (!e) return false;
  const now = new Date();
  return e.y < now.getUTCFullYear() || (e.y === now.getUTCFullYear() && e.m < now.getUTCMonth() + 1);
};

// `onCardsChanged` tells the tab that the set of saved cards may have moved, so
// the "no payment method" banner above can re-check instead of going stale.
function CreditsPanel({ api, authedAt, canManage, orgId, onCardsChanged, spend }) {
  const [account, setAccount] = useState(null);
  const [acctErr, setAcctErr] = useState('');   // /account failed — say so, don't render blanks
  const [packs, setPacks] = useState(null);
  const [custom, setCustom] = useState(null);   // { enabled, min_usd, max_usd }
  const [cards, setCards] = useState(null);     // GET /v1/billing/payment-methods, [] when unavailable
  const [sel, setSel] = useState(null);         // selected pack id, or 'custom'
  const [customUsd, setCustomUsd] = useState('');
  const [busy, setBusy] = useState(false);
  // Auto top-up: charge the saved card off-session when the balance falls below
  // a threshold, restoring it to an absolute target the customer sets directly
  // (not an amount-to-add). Mirrors POST /v1/billing/auto-topup {enabled,
  // threshold_usd, target_usd}. `seed` is the server's copy of the same three
  // fields — the diff against it is what makes the panel dirty (the toggle used
  // to claim "on" while the server still had enabled:false).
  const [at, setAt] = useState({ enabled: false, threshold: '', target: '' });
  const [seed, setSeed] = useState({ enabled: false, threshold: '', target: '' });
  const [atBusy, setAtBusy] = useState(false);
  const [cardBusy, setCardBusy] = useState('');   // payment-method id being removed
  const [defaultBusy, setDefaultBusy] = useState('');   // id being promoted
  const [addCardBusy, setAddCardBusy] = useState(false);
  // Cards are PAGED, not scrolled: the list endpoint returns one page plus the
  // total, so an org with a dozen cards renders a fixed-height block.
  const [cardPage, setCardPage] = useState(0);
  const [cardTotal, setCardTotal] = useState(0);
  const addRef = useRef(null);
  const cardsRef = useRef(null);
  const autoRef = useRef(null);
  // Bumped when something here writes a ledger row, so Activity re-reads.
  const [ledgerKey, setLedgerKey] = useState(0);
  // Promo redemption. Uniform failure message: the server gives the same 400
  // for "code doesn't exist" and "code exists but expired/exhausted/disabled"
  // so this panel never leaks which case it is either.
  const [promoCode, setPromoCode] = useState('');
  const [promoOpen, setPromoOpen] = useState(false);
  const [promoBusy, setPromoBusy] = useState(false);
  const [promoErr, setPromoErr] = useState('');

  const loadAccount = () => api.get('/v1/billing/account', { quiet: true })
    .then((a) => { setAccount(a); setAcctErr(''); })
    .catch(() => { setAcctErr('unavailable'); });
  // One page of cards. `total` is what the pager counts against; an older server
  // that returns a bare list still works (the length becomes the total).
  const loadCards = (page = cardPage) => {
    if (!canManage) return Promise.resolve();
    const offset = page * CARD_PAGE_SIZE;
    return api.get(`/v1/billing/payment-methods?limit=${CARD_PAGE_SIZE}&offset=${offset}`, { quiet: true })
      .then((r) => {
        const list = pmList(r);
        setCards(list);
        setCardTotal(Number.isFinite(Number(r?.total)) ? Number(r.total) : offset + list.length);
      })
      .catch(() => { setCards([]); setCardTotal(0); });
  };
  const refresh = () => {
    loadAccount();
    api.get('/v1/billing/credit-packs').then(r => { setPacks(r.packs || []); setCustom(r.custom || null); }).catch(() => setPacks([]));
    // Cards are owner/admin only, and the endpoint is absent on older servers —
    // a 403/404 here is an answer ("no list available"), not an error to toast.
    loadCards();
  };
  useEffect(refresh, [api, authedAt, canManage]);
  useEffect(() => { loadCards(cardPage); }, [cardPage]);

  // Returning from the hosted add-card page. Stripe has already attached the
  // card; the webhook records it, but a sync makes the new card visible NOW
  // rather than at webhook speed — and the same call collapses any duplicate
  // handles the org accumulated back when purchases saved cards.
  useEffect(() => {
    if (typeof window === 'undefined' || !canManage) return;
    const q = new URLSearchParams(location.search);
    const outcome = q.get('card');
    // `card`/`card_cs`, not `billing`/`cs`: the purchase watcher deletes those on
    // mount, so a shared name meant whichever effect ran first ate the other's
    // return and the customer got no feedback at all.
    if (outcome !== 'saved' && outcome !== 'cancel') return;
    const cs = q.get('card_cs');
    const u = new URL(location.href);
    u.searchParams.delete('card'); u.searchParams.delete('card_cs');
    history.replaceState(null, '', u.toString());
    if (outcome === 'cancel') { toast.info('No card was added.'); return; }
    setAddCardBusy(true);
    // With the session id we can claim THIS card and say whether it was new;
    // without one (an older link) fall back to a full reconcile.
    const done = cs
      ? api.post('/v1/billing/payment-methods/claim', { session_id: cs }, { quiet: true })
          .then((r) => {
            if (r?.pending) toast.info('Card saved. It will appear here shortly.');
            else if (r?.already_on_file) toast.info('This payment method was already added.');
            else toast.success('Card added.');
          })
      : api.post('/v1/billing/payment-methods/sync', {}, { quiet: true })
          // Without a session id we reconcile the whole customer, so we cannot
          // name which card is new — but we can at least not claim success when
          // the org still has none. The webhook may yet land, so this reads as a
          // delay rather than a failure.
          .then((r) => {
            if (!Number(r?.total)) toast.info('Card saved. It will appear here shortly.');
            else toast.success('Card added.');
          });
    done
      // The webhook records the card either way, so a failure here is a display
      // delay, not a lost card. Say that instead of claiming failure.
      .catch(() => toast.info('Card saved. It will appear here shortly.'))
      .finally(() => { setAddCardBusy(false); setCardPage(0); loadAccount(); loadCards(0); onCardsChanged?.(); });
  }, [api, canManage]);

  // Claimed promo credit that has an end date still ahead.
  const [promoEnds, setPromoEnds] = useState([]);
  const loadPromoEnds = useCallback(() => {
    api.get('/v1/billing/promotions/redemptions', { quiet: true })
      .then(r => setPromoEnds(activePromoCredit(r?.redemptions)))
      .catch(() => {});
  }, [api]);
  useEffect(() => { loadPromoEnds(); }, [loadPromoEnds]);

  // Redeem a promo code for one-time account credit. Uppercase + trim before
  // sending (the server's codes are case-insensitive-by-convention but stored
  // uppercase) — { quiet: true } suppresses useApi's generic toast so the
  // specific copy below (verbatim 400, canned 429/503) is the only message shown.
  const redeemPromo = async () => {
    const code = promoCode.trim().toUpperCase();
    if (!code || promoBusy) return;
    setPromoBusy(true); setPromoErr('');
    try {
      const res = await api.post('/v1/billing/promotions/redeem', { code }, { quiet: true });
      toast.success(`$${fmtUsd(res?.credit_usd)} in credits added.`);
      setPromoCode('');
      refresh();   // pulls the new balance
      loadPromoEnds();
      window.dispatchEvent(new Event(BALANCE_CHANGED));   // and clears the out-of-credits banner now
      setLedgerKey(k => k + 1);   // and the new row into Activity
    } catch (e) {
      const status = e?.status;
      setPromoErr(
        status === 429 ? 'Too many attempts, try again shortly.'
        : status === 503 ? 'Billing is temporarily unavailable.'
        : 'This promotion code is invalid or unavailable.'
      );
    } finally { setPromoBusy(false); }
  };

  // Seed BOTH the inputs and the dirty baseline from the account whenever it
  // (re)loads — including after a failed save, which is how the checkbox gets
  // pulled back to server truth instead of lying about being on.
  useEffect(() => {
    if (!account) return;
    const a = account.auto_topup || {};
    const s = {
      enabled: !!a.enabled,
      threshold: a.threshold_usd == null ? '' : String(a.threshold_usd),
      // target_usd is the absolute balance to restore — the direct input now,
      // not a derived threshold+amount sum.
      target: a.target_usd == null ? '' : String(a.target_usd),
    };
    setAt(s);
    setSeed(s);
  }, [account]);

  const atCfg = account?.auto_topup || null;
  // Explicit null-check: Number(null) is 0, which would advertise a "$0.00" floor.
  const minUsd = atCfg?.min_usd != null && Number.isFinite(Number(atCfg.min_usd)) ? Number(atCfg.min_usd) : null;
  const maxUsd = atCfg?.max_usd != null && Number.isFinite(Number(atCfg.max_usd)) ? Number(atCfg.max_usd) : null;
  // How far the target must sit above the threshold. Falls back to the server's
  // own default (10) when an older deployment omits the field, rather than
  // hardcoding it into the copy below.
  const minGapUsd = atCfg?.min_gap_usd != null && Number.isFinite(Number(atCfg.min_gap_usd)) ? Number(atCfg.min_gap_usd) : 10;
  const hasCard = !!account?.has_saved_card;
  // Only "positively known to have no card". An older server omits the field, and
  // an absent field must not permanently disable the Save button.
  const noCardKnown = account != null && account.has_saved_card === false;
  // What gates the auto top-up Save button and raises the "add a card first"
  // notice. Both signals have to agree: /account says no card AND the list came
  // back empty, so a transient failure of either one never blocks a customer who
  // does have a card on file.
  const noCards = noCardKnown && cards != null && cards.length === 0;
  const suspended = atCfg?.suspended_reason ? String(atCfg.suspended_reason) : '';
  // Automatic charging is not live on this deployment yet: settings are kept but
  // no card is charged, so nothing may call it "active". Strict false, so an
  // older server that omits the field never shows the notice.
  const atUnavailable = atCfg?.available === false;
  // The daily cap is used up; charging resumes by itself at paused_until.
  const capPausedUntil = atCfg?.paused_until ? new Date(atCfg.paused_until) : null;
  const dailyCapUsd = atCfg?.daily_cap_usd != null && Number.isFinite(Number(atCfg.daily_cap_usd)) ? Number(atCfg.daily_cap_usd) : null;
  // Dirty is now purely about the two VALUES. There is no master checkbox left to
  // stage an on/off flip: the buttons carry the intent, so `at.enabled` only ever
  // holds what the server last said and can never diverge from `seed`.
  const atDirty = at.threshold !== seed.threshold || at.target !== seed.target;
  const thrNum = usdOrNull(at.threshold);
  const tgtNum = usdOrNull(at.target);
  // Both fields at zero is a valid submit — it disables auto top-up outright, so
  // it must never trip the gap/bounds rules below.
  const bothZero = thrNum === 0 && tgtNum === 0;
  // Client-side mirror of the server's own rules, so a save never round-trips
  // a 400 the user has to decode. Runs whether or not top-ups are currently on:
  // the primary button IS the intent now, so "Activate top-ups" has to be able to
  // refuse a bad pair before the round-trip. Both fields at zero still bypasses
  // everything — that is the explicit disable.
  const atErr = (() => {
    if (bothZero) return '';
    // The server REFUSES to enable without a saved card (409), so say it here.
    if (noCardKnown) return 'Add a card under Payment methods first. Auto top-up needs one.';
    if (thrNum == null) return 'Set the balance threshold to top up below.';
    if (Number.isNaN(thrNum)) return 'Threshold must be a dollar amount.';
    if (!(thrNum > 0)) return 'Threshold must be above $0.';
    if (tgtNum == null) return 'Set the balance to bring it up to.';
    if (Number.isNaN(tgtNum)) return 'Target must be a dollar amount.';
    const gap = tgtNum - thrNum;
    if (gap < minGapUsd) return `Target must be at least $${fmtUsd(minGapUsd)} above the threshold. Try $${fmtUsd(thrNum + minGapUsd)} or higher.`;
    if (minUsd != null && gap < minUsd) return `The gap between threshold and target must be at least $${fmtUsd(minUsd)}.`;
    if (maxUsd != null && gap > maxUsd) return `The gap between threshold and target must be at most $${fmtUsd(maxUsd)}.`;
    return '';
  })();
  // …but only NAG once there is something to nag about. Two empty boxes on an org
  // that never turned top-ups on is not an error state, it is the initial state:
  // the button is simply disabled until a pair is typed.
  const atErrShown = (atDirty || seed.enabled) ? atErr : '';

  // Persist auto top-up. `nextEnabled` carries the intent of the button that was
  // pressed (Activate / Save changes → true, Deactivate → false). Enabling
  // validates against the SAME rules the server enforces (threshold > 0, target
  // at least min_gap_usd above it, the resulting charge within [min_usd,
  // max_usd], a card on file) — UNLESS both fields are zero, which is the
  // customer disabling outright and must always go through.
  // Deactivating (nextEnabled === false) never forwards the raw inputs — an
  // unparsable box used to arrive as null and wipe the stored config — it
  // resends what the server already has, so "off" only changes the flag.
  const saveAutoTopup = async (nextEnabled) => {
    const enabled = nextEnabled == null ? at.enabled : nextEnabled;
    let threshold = null, target = null;
    if (nextEnabled === false) {
      threshold = atCfg?.threshold_usd ?? null;
      target = atCfg?.target_usd ?? null;
    } else {
      threshold = thrNum;
      target = tgtNum;
      if (!(threshold === 0 && target === 0)) {
        if (noCardKnown) { toast.error('Add a card under Payment methods first. Auto top-up needs one.'); return; }
        const gap = (threshold != null && target != null) ? target - threshold : NaN;
        const bad = threshold == null || Number.isNaN(threshold) || !(threshold > 0)
          || target == null || Number.isNaN(target) || Number.isNaN(gap)
          || gap < minGapUsd || (minUsd != null && gap < minUsd) || (maxUsd != null && gap > maxUsd);
        if (bad) { toast.error(atErr || 'Set a threshold and a target within the allowed range.'); return; }
      }
    }
    setAtBusy(true);
    try {
      const res = await api.post('/v1/billing/auto-topup', { enabled, threshold_usd: threshold, target_usd: target });
      // Trust the server's echoed state for the toast, not the flag we sent —
      // {threshold:0, target:0} disables regardless of what `enabled` said.
      const isOn = !!res?.auto_topup?.enabled;
      toast.success(isOn ? 'Auto top-up on.' : 'Auto top-up off.');
      refresh();   // re-seeds inputs + clears the dirty marker from server truth
    } catch {
      // useApi toasted the reason. Re-read the account so an optimistic checkbox
      // can't outlive a rejected save.
      loadAccount();
    }
    finally { setAtBusy(false); }
  };

  // Cards on file. `payment_method` on the account is the one auto top-up will
  // charge; the list endpoint supplies the id needed to remove it.
  const atPm = atCfg?.payment_method || null;
  const cardRows = (cards && cards.length) ? cards : (atPm ? [atPm] : []);
  const isAtCard = (pm) => {
    if (pm?.is_auto_topup === true) return true;   // the list says so outright
    if (pm?.is_auto_topup === false) return false;
    if (!atPm) return false;
    if (pm?.id && atPm.id) return pm.id === atPm.id;
    // Last-4 matching is a fallback for the account-summary-only case. It CANNOT
    // discriminate between two cards ending in the same digits, so it only
    // applies when there is exactly one row to be wrong about.
    return cardRows.length === 1 && !!(pm?.last4 && atPm.last4 && String(pm.last4) === String(atPm.last4));
  };
  // Two rows that agree on brand, last four and expiry are the same physical card
  // under two Stripe handles — the residue of the old flow, where every purchase
  // saved its own payment method. Collapse them into ONE row here rather than
  // making the customer guess which of four identical rows to remove.
  //
  // There used to be a "Remove N duplicates" button instead. It POSTed
  // /payment-methods/sync, which only collapses handles that share a Stripe
  // FINGERPRINT, while this count is brand+last4+expiry — so it routinely
  // offered to remove duplicates the server would never touch, then reported
  // "Cards are up to date" with every row still sitting there. A button that
  // cannot fix what it points at is worse than no button.
  //
  // The survivor is the handle that carries meaning: the one auto top-up charges,
  // else the default, else the first. LIMITATION: Remove only deletes the
  // survivor's id, so a sibling handle can surface as the row's replacement on
  // the next load. The row says how many are hidden so that is never a surprise.
  const cardGroups = (() => {
    const by = new Map();
    for (const pm of cardRows) {
      const k = [pm?.brand, pm?.last4, pm?.exp_month, pm?.exp_year].join('|');
      const g = by.get(k);
      if (g) g.push(pm); else by.set(k, [pm]);
    }
    return Array.from(by.values()).map((g) => ({
      pm: g.find(isAtCard) || g.find((p) => p?.is_default) || g[0],
      hidden: g.length - 1,
    }));
  })();
  const collapsedAny = cardGroups.length < cardRows.length;

  // Removing the card auto top-up points at turns auto top-up OFF server-side.
  // Say that BEFORE the confirm, then report what the server actually did.
  const removeCard = async (pm) => {
    const id = pm?.id;
    if (!id) return;
    const ok = await confirm({
      title: 'Remove this card?',
      // Warn ONLY when removing this card really would switch auto top-up off:
      // it is the card auto top-up charges, or it is the org's LAST card — and
      // auto top-up is actually on. `cardRows.length` was the wrong count here:
      // it is the current PAGE, so an org with six cards sitting on page two was
      // told every removal would disable auto top-up. And with auto top-up off
      // there is nothing to switch off, so the sentence was simply untrue.
      body: cardLabel(pm) + ' is removed from this organization.'
        + (atCfg?.enabled && (isAtCard(pm) || cardTotal === 1)
          ? '\n\nAuto top-up charges this card, so removing it switches auto top-up OFF. Add another card and turn it back on.'
          : ''),
      confirmWord: 'remove', confirmLabel: 'Remove card', danger: true,
    });
    if (!ok) return;
    setCardBusy(id);
    try {
      const res = await api.del('/v1/billing/payment-methods/' + encodeURIComponent(id));
      // The server says what it did to auto top-up (and why). Prefer ITS wording
      // over guessing; only fall back to our own when it says nothing.
      const off = res?.auto_topup_disabled === true;
      toast.success(off ? 'Card removed. Auto top-up is off.' : 'Card removed.');
      // The page can empty out under a removal — step back rather than showing
      // "no cards" on page 2 of a list that still has cards on page 1.
      if (cards && cards.length === 1 && cardPage > 0) setCardPage(cardPage - 1);
      refresh();
      onCardsChanged?.();   // the "no payment method" banner above may need to come back
    } catch { /* useApi toasted */ }
    finally { setCardBusy(''); }
  };

  // Add a card WITHOUT paying: Stripe's hosted page collects it against a
  // SetupIntent and hands it back attached to this org's customer. Nothing is
  // charged, and this is the only path that puts a card on file.
  const addCard = async () => {
    if (addCardBusy) return;
    setAddCardBusy(true);
    try {
      const { url } = await api.post('/v1/billing/payment-methods/setup', {});
      if (url) window.location.assign(url);
      else setAddCardBusy(false);
    } catch { setAddCardBusy(false); /* useApi toasted */ }
  };

  // One choice, not two: the default card is the card auto top-up charges, so
  // the server moves both together.
  const makeDefault = async (pm) => {
    const id = pm?.id;
    if (!id || defaultBusy) return;
    setDefaultBusy(id);
    try {
      await api.post('/v1/billing/payment-methods/' + encodeURIComponent(id) + '/default', {});
      toast.success(cardLabel(pm) + ' is now the default card.');
      loadAccount();
      loadCards();
    } catch { /* useApi toasted */ }
    finally { setDefaultBusy(''); }
  };

  // Where "you need a card first" sends people.
  const focusCards = () => {
    try { cardsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
  };
  const focusAuto = () => {
    try { autoRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
  };

  // suspended_reason is free-form server text ('authentication required',
  // 'card declined (…)', 'daily cap exceeded', 'saved card removed', …). Match
  // loosely and group by RECOVERY, since that is the only thing the copy has to
  // get right. Authentication is the odd one out: it needs the customer back
  // on-session, which a background sweep can never be.
  // A hold (an operator's pause, or a chargeback) is not the customer's to
  // lift: the server refuses the re-enable, so the card offers no button.
  const onHold     = /^(admin|dispute):/.test(suspended);
  const needsAuth  = /authenticat|requires?_action|3ds|sca/i.test(suspended);
  const cardIssue  = /declin|card_error|insufficient|expired|incorrect|card (missing|removed|unavailable|gone)|not be set up|no saved card/i.test(suspended);
  const cappedOut  = /cap|attempt|cooldown/i.test(suspended);
  const suspendedFix = onHold
    ? (suspended.startsWith('dispute:')
        ? 'A payment on this account was disputed, so automatic top-ups are on hold. Contact support to turn them back on.'
        : 'Automatic top-ups are on hold for this account. Contact support to turn them back on.')
    : needsAuth
    ? 'Your bank wants the card authenticated, which a background charge can never do. Add the card again under Payment methods (Stripe authenticates it as you add it), then turn auto top-up back on.'
    : cardIssue
      ? 'The card could not be charged, so we stopped retrying it. Add a working card under Payment methods, make it the default, then turn auto top-up back on.'
      : cappedOut
        ? 'Auto top-up hit its safety cap and stopped. Review the threshold and amount, then turn it back on.'
        : 'Auto top-up stopped after a failed charge. Check the card, then turn it back on.';

  // Stripe-return handling moved to PendingPurchaseWatcher (App root): the old
  // one-shot here toasted "credits added" straight off the untrusted ?billing=
  // query param, before (or without) the webhook actually granting. The
  // watcher polls the checkout-session status endpoint and only celebrates a
  // server-observed ledger row; this panel just refetches when App bumps
  // authedAt on grant.

  // A pack with no usable `usd` used to render "Add $undefined" and "NaN" — drop
  // malformed entries instead of pricing them at NaN.
  const packList = (packs || []).filter(p => p && p.id != null && Number.isFinite(Number(p.usd)) && Number(p.usd) > 0);
  const customOk = !!(custom && custom.enabled
    && Number.isFinite(Number(custom.min_usd)) && Number.isFinite(Number(custom.max_usd))
    && Number(custom.max_usd) >= Number(custom.min_usd));
  // Nothing configured to sell: an empty grid over a permanently disabled button
  // told the user nothing.
  const noOptions = packs !== null && packList.length === 0 && !customOk;
  // Stripe isn't wired up on this deployment. Hide the whole purchase path — the
  // packs come from config, not Stripe, so they render fine and then 500.
  const payUnavailable = account != null && account.billing_configured === false;

  // Resolve the currently selected purchase → { usd, body } or null if invalid.
  const resolve = () => {
    if (sel === 'custom') {
      const amt = parseFloat(customUsd);
      if (!customOk || !isFinite(amt) || amt < Number(custom.min_usd) || amt > Number(custom.max_usd)) return null;
      return { usd: amt, body: { amount_usd: Math.round(amt * 100) / 100 } };
    }
    const p = packList.find(x => x.id === sel);
    return p ? { usd: Number(p.usd), body: { pack_id: p.id } } : null;
  };
  const picked = resolve();
  // Why a typed custom amount is not buyable, in words. Empty is not an error.
  const customMin = customOk ? Number(custom.min_usd) : 0;
  const customMax = customOk ? Number(custom.max_usd) : 0;
  const customErr = (() => {
    if (sel !== 'custom' || !customOk || String(customUsd).trim() === '') return '';
    const amt = parseFloat(customUsd);
    if (!Number.isFinite(amt)) return 'Enter a dollar amount.';
    if (amt < customMin) return `Minimum is $${customMin.toLocaleString()}.`;
    if (amt > customMax) return `Maximum is $${customMax.toLocaleString()}.`;
    return '';
  })();

  const buy = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      const { url } = await api.post('/v1/billing/checkout', picked.body);
      if (!url) return;
      // Record the pending session BEFORE leaving the page. Everything that
      // reconciles a return keys off this record: without it the ?billing=cancel
      // toast was dead code (it only fires for a session this browser started,
      // and nothing ever wrote one) and a completed purchase was only noticed
      // via the ?billing=pending round-trip.
      const m = String(url).match(/cs_[A-Za-z0-9_]{8,250}/);
      if (m && orgId) {
        const stored = lsRead();
        if (!stored[m[0]]) { stored[m[0]] = { orgId, startedAt: Date.now() }; lsWrite(stored); }
      }
      window.location.assign(url);
    } catch (e) { /* useApi already toasts */ }
    finally { setBusy(false); }
  };

  const balanceUsd = account ? Number(account.balance_usd || 0) : null;
  const enforced = !!account?.enforced;
  const out = balanceUsd != null && balanceUsd <= 0;
  // Red + "out of credits" ONLY when the balance actually has consequences for
  // this org. Most orgs sit at $0 with enforcement off; painting them red was a
  // false alarm on every Billing open.
  const alarm = enforced && out;
  // Postpaid (an arrangement, set by Platinum): usage is debited but never
  // blocked or stopped, so a negative balance is simply what the org owes.
  const due = !!account?.postpaid && balanceUsd != null && balanceUsd < 0;

  // The two fields keep themselves legal instead of explaining the rule in prose.
  // Typing a threshold defaults the target to threshold + the minimum gap, and
  // leaving the target below that floor snaps it back on blur. Both are only
  // DEFAULTS: any target at or above the floor is left exactly as typed.
  const floorFor = (thr) => {
    const n = Number(thr);
    return Number.isFinite(n) ? Math.max(0, n) + minGapUsd : null;
  };
  const onThresholdChange = (raw) => setAt((s) => {
    const floor = floorFor(raw);
    if (floor == null || String(raw).trim() === '') return { ...s, threshold: raw };
    const cur = Number(s.target);
    // Only fill or lift: a target the customer set ABOVE the floor is theirs.
    const keep = String(s.target).trim() !== '' && Number.isFinite(cur) && cur >= floor;
    return { ...s, threshold: raw, target: keep ? s.target : String(floor) };
  });
  const onTargetBlur = () => setAt((s) => {
    const floor = floorFor(s.threshold);
    if (floor == null || String(s.threshold).trim() === '') return s;
    const cur = Number(s.target);
    if (String(s.target).trim() !== '' && Number.isFinite(cur) && cur >= floor) return s;
    return { ...s, target: String(floor) };
  });

  // Layout. One summary strip answers "where do I stand" (balance, recent
  // spend, whether auto top-up is armed). Below it, the two things you DO
  // (buy once, or set the standing top-up) sit in one column beside the cards
  // they charge. The full history closes the page.
  const atState = !seed.enabled ? 'off' : suspended ? 'paused' : !hasCard ? 'needs a card'
    : atUnavailable ? 'not live yet' : capPausedUntil ? 'daily limit reached' : 'active';
  const atTone = atState === 'active' ? 'text-emerald-400'
    : atState === 'paused' ? 'text-red-400'
      : atState === 'off' ? 'text-zinc-500' : 'text-amber-400';
  const showMoney = canManage && !payUnavailable;
  const spendTotal = spend?.total;
  // Metered but not debited (billing not live here): the figure is an estimate,
  // never money spent. An older server without the field keeps the old label.
  const notCharged = account?.billing_live === false;
  const fmtSpend = (n) => '$' + (n > 0 && n < 1 ? n.toFixed(4) : fmtUsd(n));
  const cellLabel = (t, extra) => h('div', { className: 'flex items-center gap-2 text-[11px] uppercase tracking-wider text-zinc-500 mb-2' }, t, extra);
  const skel = (w) => h('span', { className: 'skeleton', style: { display: 'inline-block', width: w, height: '0.9em', verticalAlign: 'bottom' } });

  // ── summary strip ── one frame, hairline cells, numbers only. The 30-day
  // cell names its window because it is ROLLING while Limits counts the
  // calendar month (UTC): on the 2nd of the month the two differ by ~30x.
  const strip = h('div', { className: 'frame grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-zinc-900 mb-4' },
    // The wallet cell is the one the eye should land on: a purple wash (red
    // when out of credits counts) with an oversized wallet mark bleeding off
    // its right edge.
    h('div', {
      className: 'relative overflow-hidden px-5 py-4 min-w-0',
      style: { background: alarm
        ? 'linear-gradient(135deg, rgba(239,68,68,0.20), rgba(239,68,68,0.04))'
        : 'linear-gradient(135deg, rgba(124,58,237,0.32), rgba(124,58,237,0.08))' },
    },
      h('span', {
        'aria-hidden': 'true',
        className: 'ea pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 hidden sm:block',
        style: alarm ? WALLET_TONES.alarm : WALLET_TONES.ok,
      }, EaArt.wallet()),
      cellLabel(h(React.Fragment, null, h('span', { className: alarm ? 'text-red-300' : 'text-violet-300' }, Ico.wallet()), h('span', { className: alarm ? 'text-red-200/80' : 'text-violet-200/80' }, 'Credit balance')),
        alarm && h('span', { className: 'badge b-err text-[10px] normal-case tracking-normal' }, balanceUsd < 0 ? 'overdrawn' : 'out of credits'),
        due && h('span', { className: 'badge b-stop text-[10px] normal-case tracking-normal' }, 'amount due')),
      h('div', { className: 'relative text-3xl tabular-nums leading-none ' + (alarm ? 'text-red-300' : 'text-white') },
        balanceUsd == null
          ? (acctErr ? '—' : skel('160px'))
          : (balanceUsd < 0 ? '−$' + fmtUsd(Math.abs(balanceUsd)) : '$' + fmtUsd(balanceUsd))),
      // A failed read is worth saying, because the number above is then a lie.
      acctErr && h('button', { type: 'button', onClick: loadAccount, className: 'text-[12px] text-amber-400/90 underline mt-2' }, 'Unavailable, retry'),
      due && h('div', { className: 'relative text-[12px] text-zinc-400 mt-2 max-w-[22rem]' },
        'Your sandboxes keep running. Pay with Buy credits, or add a card and turn on auto top-up to be charged automatically.'),
    ),
    h('div', { className: 'px-5 py-4 min-w-0' },
      cellLabel(notCharged ? 'Usage, last 30 days' : 'Spent, last 30 days',
        notCharged && h('span', { className: 'badge b-mut text-[10px] normal-case tracking-normal' }, 'not charged yet'),
        h('span', { className: 'normal-case tracking-normal text-zinc-600', title: 'A rolling 30-day window. The Limits tab counts the calendar month (UTC), so the two differ.' }, 'ⓘ')),
      h('div', { className: 'text-3xl tabular-nums leading-none ' + (notCharged ? 'text-zinc-400' : 'text-zinc-100') },
        spendTotal == null ? (spend?.err ? '—' : skel('120px')) : fmtSpend(spendTotal)),
      spend?.onView && h('button', { type: 'button', onClick: spend.onView, className: 'text-[12px] text-zinc-500 hover:text-zinc-200 transition-colors mt-2' }, 'View usage →'),
    ),
    h('div', { className: 'px-5 py-4 min-w-0' },
      cellLabel('Auto top-up'),
      !account
        ? h('div', { className: 'text-3xl leading-none' }, acctErr ? '—' : skel('90px'))
        : h(React.Fragment, null,
            h('div', { className: 'text-3xl leading-none capitalize ' + atTone }, showMoney ? atState : 'off'),
            showMoney && seed.enabled && seed.threshold !== '' && seed.target !== '' && h('button', {
              type: 'button', onClick: focusAuto, className: 'text-[12px] text-zinc-500 hover:text-zinc-200 transition-colors mt-2 tabular-nums',
            }, `Below $${fmtUsd(Number(seed.threshold))}, back to $${fmtUsd(Number(seed.target))}`),
            showMoney && !seed.enabled && h('button', {
              type: 'button', onClick: focusAuto, className: 'text-[12px] text-zinc-500 hover:text-zinc-200 transition-colors mt-2',
            }, 'Set up →'),
          ),
    ),
  );

  // ── add credits ── a one-time purchase. The promo code is the other way to
  // add credit, so it lives here behind a link instead of taking a row.
  const topupCard = h(BillingCard, { title: 'Add credits', cardRef: addRef },
    // Owner/admin only — the server also 403s POST /checkout for members.
    !canManage && h('div', { className: 'text-[12px] text-zinc-500' }, 'Only owners and admins can add credits.'),
    // Stripe not configured: the packs are config-driven and render happily, so
    // without this gate the buyer gets the server's setup error as a toast.
    canManage && payUnavailable && h('div', { className: 'text-[12px] text-zinc-400' },
      'Card payments aren’t available right now.'),
    showMoney && (noOptions
      ? h('div', { className: 'text-[12px] text-zinc-400' },
          'No credit packs are available right now.')
      : h(React.Fragment, null,
          h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-2' },
            packs === null
              ? [0, 1, 2, 3].map(i => h('div', { key: 'skpack' + i, className: 'frame px-3 py-3' },
                  h('span', { className: 'skeleton', style: { display: 'block', width: '52px', height: '1.125rem' } })))
              : packList.map(p =>
                  h('button', { key: p.id, type: 'button', onClick: () => setSel(p.id), 'aria-pressed': sel === p.id, className: 'billing-amount px-3 py-3 text-left' },
                    h('div', { className: 'text-lg tabular-nums text-zinc-100 leading-none' }, '$' + Number(p.usd)),
                    // A bonus pack grants MORE credit than its price, so say so.
                    Number(p.bonus_pct) > 0 && Number.isFinite(Number(p.credit_usd ?? p.usd))
                      && h('div', { className: 'text-[10px] mt-1.5 text-brand-400 tabular-nums' }, '+' + Number(p.bonus_pct) + '% · $' + Number(p.credit_usd ?? p.usd).toFixed(0) + ' credit'),
                  )),
            packs !== null && customOk && h('button', { key: '__custom', type: 'button', onClick: () => setSel('custom'), 'aria-pressed': sel === 'custom', className: 'billing-amount px-3 py-3 text-left', title: `$${custom.min_usd}–$${custom.max_usd}` },
              h('div', { className: 'text-lg text-zinc-100 leading-none' }, 'Custom')),
          ),
          // The allowed range sits beside the field at all times, and turns
          // amber naming the broken bound, so an out-of-range amount is never
          // just a silently disabled button.
          sel === 'custom' && customOk && h('div', { className: 'flex flex-wrap items-center gap-x-3 gap-y-1 mt-2' },
            h('div', { className: 'relative w-[220px]' },
              h('span', { className: 'absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-[13px]' }, '$'),
              h('input', {
                type: 'number', min: custom.min_usd, max: custom.max_usd, step: '1', autoFocus: true,
                value: customUsd, onChange: e => setCustomUsd(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && picked && !busy) buy(); },
                placeholder: String(custom.min_usd), 'aria-label': 'Custom amount in dollars', 'aria-invalid': !!customErr,
                className: 'input', style: { paddingLeft: '1.5rem' },
              }),
            ),
            h('span', { className: 'text-[12px] tabular-nums ' + (customErr ? 'text-amber-400' : 'text-zinc-500') },
              customErr || `$${customMin.toLocaleString()} – $${customMax.toLocaleString()}`),
          ),
          h('div', { className: 'flex flex-wrap items-center gap-3 mt-3' },
            h('button', { type: 'button', disabled: !picked || busy, onClick: buy, className: 'btn-primary' },
              busy ? 'redirecting…' : picked ? `Add $${fmtUsd(picked.usd)}`
                : sel !== 'custom' ? 'Select an amount' : String(customUsd).trim() === '' ? 'Enter an amount' : 'Add credits'),
            h('span', { className: 'text-[11px] text-zinc-600' }, 'Checkout by Stripe'),
          ),
        )),
    // Promo credit ends on a date, and nothing else in the product says so.
    promoEnds.map(r => h('div', { key: r.id, className: 'text-[12px] text-zinc-400 mt-3' },
      '$' + fmtUsd(r.amount_usd) + ' promo credit ends ' + fmtLedgerWhen(r.expires_at) + '. Whatever is left then is removed.')),
    // ── promotional code (owner/admin only, like add-credits).
    canManage && account?.promotions_available !== false && h('div', { className: 'mt-4 pt-3 border-t border-zinc-900' },
      !promoOpen && !promoErr
        ? h('button', { type: 'button', onClick: () => setPromoOpen(true), className: 'text-[12px] text-zinc-500 hover:text-zinc-200 transition-colors' }, 'Have a promo code?')
        : h('div', { className: 'flex items-center gap-2' },
            h('div', { className: 'flex-1 min-w-0 sm:flex-none sm:w-[200px]' },
              h('input', {
                type: 'text', value: promoCode, disabled: promoBusy, autoFocus: true,
                onChange: e => setPromoCode(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter') redeemPromo(); if (e.key === 'Escape' && !promoCode) setPromoOpen(false); },
                placeholder: 'Promo code', 'aria-label': 'Promo code', className: 'input',
              })),
            h('button', {
              type: 'button', onClick: redeemPromo, disabled: promoBusy || !promoCode.trim(), className: 'btn-secondary shrink-0',
            }, h(BusyLabel, { busy: promoBusy, idle: 'Redeem', working: 'redeeming…' })),
          ),
      h(InlineError, { msg: promoErr, busy: promoBusy, className: 'text-[12px] text-amber-400 mt-2' }),
    ),
  );

  // ── payment methods ── one line per card, actions revealed on hover/focus
  // so a list of seven cards is not fourteen buttons.
  const cardsCard = showMoney && h(BillingCard, {
    title: 'Payment methods',
    cardRef: cardsRef,
    actions: h('button', { type: 'button', onClick: addCard, disabled: addCardBusy, className: 'btn-secondary' },
      addCardBusy ? 'opening Stripe…' : 'Add card'),
  },
    cards === null
      ? h('div', { className: 'divide-y divide-zinc-900 -mx-1' },
          [0, 1].map(i => h('div', { key: i, className: 'px-1 py-3' },
            h('span', { className: 'skeleton', style: { display: 'block', width: '160px', height: '0.9rem' } }))))
      : cardGroups.length
        ? h(React.Fragment, null,
            h('div', { className: 'divide-y divide-zinc-900 border-t border-zinc-900' },
              cardGroups.map(({ pm, hidden }, i) => h('div', { key: pm.id || pm.last4 || i, className: 'group flex items-center gap-3 py-2.5 min-h-[44px]' },
                h('div', { className: 'min-w-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px]' },
                  h('span', { className: 'text-zinc-200 whitespace-nowrap' }, cardLabel(pm)),
                  cardExp(pm) && h('span', { className: 'text-[12px] tabular-nums ' + (cardExpired(pm) ? 'text-red-400' : 'text-zinc-600') },
                    cardExpired(pm) ? 'expired' : cardExp(pm).label.replace('exp ', '')),
                  pm.is_default && h('span', { className: 'badge b-mut text-[10px]' }, 'default'),
                  // The default card is the auto top-up card, so this only needs
                  // saying when they diverge (older data).
                  isAtCard(pm) && !pm.is_default && h('span', { className: 'text-[11px] text-zinc-500' }, 'auto top-up'),
                ),
                h('span', { className: 'ml-auto flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity' + ((cardBusy === pm.id || defaultBusy === pm.id) ? ' opacity-100' : '') },
                  pm.id && !pm.is_default && h('button', {
                    type: 'button', onClick: () => makeDefault(pm), disabled: !!defaultBusy,
                    className: 'btn-ghost text-[12px]',
                  }, defaultBusy === pm.id ? 'setting…' : 'Make default'),
                  pm.id && h('button', {
                    type: 'button', onClick: () => removeCard(pm), disabled: cardBusy === pm.id,
                    className: 'btn-ghost danger text-[12px]',
                  }, cardBusy === pm.id ? 'removing…' : 'Remove'),
                ),
              ))),
            // Paged, never an endless scroll. Once duplicates are collapsed a
            // "1–5 of 7" range would be a lie, so only the page is shown.
            cardTotal > CARD_PAGE_SIZE && h('div', { className: 'flex items-center justify-end gap-2 mt-2 text-[12px] text-zinc-500' },
              h('span', { className: 'tabular-nums' },
                (collapsedAny ? '' : `${cardPage * CARD_PAGE_SIZE + 1}–${Math.min(cardTotal, cardPage * CARD_PAGE_SIZE + cardRows.length)} of ${cardTotal} · `)
                + `Page ${cardPage + 1} of ${Math.max(1, Math.ceil(cardTotal / CARD_PAGE_SIZE))}`),
              h('span', { className: 'flex items-center gap-0.5' },
                h('button', {
                  type: 'button', disabled: cardPage === 0, onClick: () => setCardPage(p => Math.max(0, p - 1)),
                  title: 'Previous page', 'aria-label': 'Previous page',
                  className: 'icon-btn !w-7 !h-7 ' + (cardPage === 0 ? 'opacity-30 pointer-events-none' : ''),
                }, '‹'),
                h('button', {
                  type: 'button', disabled: (cardPage + 1) * CARD_PAGE_SIZE >= cardTotal, onClick: () => setCardPage(p => p + 1),
                  title: 'Next page', 'aria-label': 'Next page',
                  className: 'icon-btn !w-7 !h-7 ' + ((cardPage + 1) * CARD_PAGE_SIZE >= cardTotal ? 'opacity-30 pointer-events-none' : ''),
                }, '›'),
              ),
            ),
          )
        : h('div', { className: 'text-[12px] text-zinc-500 py-2' }, 'No card saved yet. Adding one charges nothing.'),
  );

  // ── automatic top-up ── restores the balance to an absolute target the
  // customer sets directly, charged against the default card. No master
  // checkbox: a checkbox that only STAGED an enable while its uncheck
  // persisted instantly was two contracts on one control. The buttons carry
  // the intent instead.
  const autoCard = showMoney && h(BillingCard, {
    title: 'Automatic top-up',
    cardRef: autoRef,
    meta: atBusy ? h('span', { className: 'text-[11px] text-zinc-500' }, 'saving…')
      : atDirty ? h('span', { className: 'text-[11px] text-amber-400' }, 'not saved yet') : null,
    // On/off is ONE control in ONE place: the header, where Add card sits next
    // door. It never jumps between the header and the input row. Turn on saves
    // the pair typed below; Turn off resends the STORED pair, never the raw
    // inputs.
    actions: !noCards && (seed.enabled
      ? h('button', { type: 'button', onClick: () => saveAutoTopup(false), disabled: atBusy, className: 'btn-secondary' },
          'Turn off')
      : h('button', { type: 'button', onClick: () => saveAutoTopup(true), disabled: atBusy || !!atErr, className: 'btn-primary' },
          atBusy ? 'saving…' : 'Turn on')),
  },
    // Suspension is a stop, not a warning — show it first and name the one
    // recovery step that applies.
    suspended && h('div', { className: 'mb-3 frame border-red-900/60 bg-red-950/15 px-3 py-2.5' },
      h('div', { className: 'text-[12px] text-red-300' }, 'Paused. ', h('span', { className: 'text-red-400/90' }, suspendedFix)),
      // Both actions, always. The copy tells a card-problem customer to fix
      // the card THEN turn auto top-up back on; offering only the card link
      // left no way back short of deactivating and activating again.
      !onHold && h('div', { className: 'flex flex-wrap gap-2 mt-2.5' },
        (needsAuth || cardIssue) && h('button', { type: 'button', onClick: focusCards, className: 'btn-secondary' }, 'Go to payment methods'),
        h('button', { type: 'button', onClick: () => saveAutoTopup(true), disabled: atBusy, className: 'btn-secondary' },
          atBusy ? 'saving…' : 'Turn auto top-up back on'),
      ),
    ),
    // Not charging yet: settings are kept but no card is charged, so nothing
    // may call it active. The daily cap is used up: it resumes on its own.
    seed.enabled && !suspended && atUnavailable && h('div', { className: 'mb-3 frame border-amber-900/60 bg-amber-950/15 px-3 py-2.5' },
      h('div', { className: 'text-[12px] text-amber-300' }, 'Automatic top-ups are not live yet.'),
      h('div', { className: 'text-[12px] text-zinc-400 mt-1' },
        'Your settings are saved and no card is charged until they go live. Until then, add credits manually when the balance runs low.'),
    ),
    seed.enabled && !suspended && !atUnavailable && capPausedUntil && h('div', { className: 'mb-3 frame border-amber-900/60 bg-amber-950/15 px-3 py-2.5' },
      h('div', { className: 'text-[12px] text-amber-300' },
        'Daily limit reached' + (dailyCapUsd != null ? ` ($${fmtUsd(dailyCapUsd)} in 24 hours)` : '') + '.'),
      h('div', { className: 'text-[12px] text-zinc-400 mt-1' },
        'Auto top-up resumes on its own around ' + capPausedUntil.toLocaleString() + '. Nothing to turn back on.'),
    ),
    // No card on file: nothing to configure, so no inputs. Same conservative
    // detection as everywhere else (`noCards`), and no second Add card button:
    // Payment methods sits right beside this.
    noCards
      ? h('div', { className: 'text-[12px] text-amber-300' }, 'Add a card to turn on automatic top-ups.')
      : h(React.Fragment, null,
          h('div', { className: 'flex flex-wrap items-end gap-2' },
            h('label', { className: 'block' },
              h('div', { className: 'text-[11px] text-zinc-500 mb-1' }, 'When below'),
              h('div', { className: 'relative w-[140px]' },
                h('span', { className: 'absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-[13px]' }, '$'),
                h('input', { type: 'number', min: '0', step: '1', value: at.threshold,
                  onChange: e => onThresholdChange(e.target.value),
                  placeholder: '10', className: 'input', style: { paddingLeft: '1.5rem' } }))),
            h('label', { className: 'block' },
              h('div', { className: 'text-[11px] text-zinc-500 mb-1' }, 'Top up to'),
              h('div', { className: 'relative w-[140px]' },
                h('span', { className: 'absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-[13px]' }, '$'),
                h('input', { type: 'number', min: '0', step: '1', value: at.target,
                  onChange: e => setAt(s => ({ ...s, target: e.target.value })),
                  // Snap up on the way OUT, never mid-keystroke.
                  onBlur: onTargetBlur,
                  placeholder: '35', className: 'input', style: { paddingLeft: '1.5rem' } }))),
            // Only while running and edited: apply the new pair.
            seed.enabled && atDirty && h('button', {
              type: 'button', onClick: () => saveAutoTopup(true),
              disabled: atBusy || !!atErr, className: 'btn-primary',
            }, atBusy ? 'saving…' : 'Save'),
          ),
          atErrShown && h('div', { className: 'text-[12px] text-amber-400 mt-2' }, atErrShown),
        ),
  );

  return h(React.Fragment, null,
    strip,
    h('div', { className: 'grid gap-4 mb-4 ' + (cardsCard ? 'lg:grid-cols-2 lg:items-start' : '') },
      h('div', { className: 'grid gap-4 min-w-0' }, topupCard, autoCard),
      cardsCard),
    h(LedgerPanel, { api, authedAt, reloadKey: ledgerKey }),
  );
}

// ── billing tab ────────────────────────────────────────────────────
// Spend limits: a hard monthly Usage Limit (blocks spend-increasing
// API calls past it) + a soft Usage Alert (informational email only). Both in
// USD, scoped to the calendar-month-UTC period the server reports. Each field
// has its own Set button so one can be changed without touching the other; an
// empty value clears that threshold. Owner/admin only on the server (the PUT
// 403s otherwise and the toast surfaces it).
function LimitsPanel({ api, authedAt, canManage }) {
  const [data, setData] = useState(null);
  const [limitInput, setLimitInput] = useState('');
  const [alertInput, setAlertInput] = useState('');
  const [busy, setBusy] = useState('');   // '' | 'limit' | 'alert'

  const refresh = () => {
    api.get('/v1/billing/limits').then(d => {
      setData(d);
      setLimitInput(d.usage_limit_usd == null ? '' : String(d.usage_limit_usd));
      setAlertInput(d.usage_alert_usd == null ? '' : String(d.usage_alert_usd));
    }).catch(() => {});
  };
  useEffect(() => { setData(null); refresh(); }, [api, authedAt]);

  // Empty string → null (clear the threshold). Only the touched field is sent;
  // the server leaves the other unchanged. A limit of 0 is REJECTED server-side
  // (it would block every request while reading as "no limit"), so say that here
  // instead of round-tripping a 400.
  const save = async (which) => {
    const raw = which === 'limit' ? limitInput : alertInput;
    const trimmed = String(raw).trim();
    const n = trimmed === '' ? null : Number(trimmed);
    if (n != null && !Number.isFinite(n)) { toast.error('Enter a dollar amount, or clear the field.'); return; }
    if (n != null && !(n > 0)) {
      toast.error(which === 'limit'
        // A 0 hard limit blocks every request while reading as "no limit", so the
        // server refuses to store it.
        ? 'A usage limit must be above $0. Enter a positive amount, or clear the field to remove the limit.'
        // A 0 alert is accepted but never fires, so it is not worth storing.
        : 'An alert at $0 never fires. Enter an amount above $0, or clear the field to remove the alert.');
      return;
    }
    const value = n;
    const key = which === 'limit' ? 'usage_limit_usd' : 'usage_alert_usd';
    setBusy(which);
    try {
      const updated = await api.put('/v1/billing/limits', JSON.stringify({ [key]: value }));
      setData(updated);
      toast.success(which === 'limit'
        ? (value == null ? 'Usage limit cleared' : 'Usage limit set')
        : (value == null ? 'Usage alert cleared' : 'Usage alert set'));
    } catch { /* api.put already toasted */ }
    finally { setBusy(''); }
  };

  const spend = data ? Number(data.period_spend_usd || 0) : 0;
  const limit = data && data.usage_limit_usd != null ? Number(data.usage_limit_usd) : null;
  const alertAt = data && data.usage_alert_usd != null ? Number(data.usage_alert_usd) : null;
  const pct = limit && limit > 0 ? Math.min(100, Math.round((spend / limit) * 100)) : null;
  // 100% used to render in the same dim grey as 3%. Escalate the tone, and say
  // what is actually happening to requests at each step.
  const tone = spendTone(pct);
  const mySpend = data ? Number(data.my_period_spend_usd || 0) : 0;
  const myCap = data && data.my_limit_usd != null ? Number(data.my_limit_usd) : null;

  // Members can VIEW the limits but not change them (server PUT is owner/admin
  // only). For them the inputs are read-only and the Set button is hidden.
  const field = (which, value, setValue, placeholder) =>
    h('div', { className: 'flex items-center gap-2' },
      h('div', { className: 'relative flex-1 max-w-[260px]' },
        h('span', { className: 'absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-[13px]' }, '$'),
        h('input', {
          type: 'number', min: '0', step: '1', value, placeholder,
          onChange: e => setValue(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter' && canManage) save(which); },
          readOnly: !canManage, disabled: !canManage,
          'aria-label': which === 'limit' ? 'Usage limit in dollars' : 'Usage alert in dollars',
          className: 'input' + (canManage ? '' : ' opacity-60 cursor-not-allowed'), style: { paddingLeft: '1.5rem' },
        }),
      ),
      canManage && h('button', {
        type: 'button', onClick: () => save(which), disabled: busy === which, className: 'btn-primary',
      }, busy === which ? 'saving…' : 'Set'),
    );
  const fieldSkel = h('div', { className: 'skeleton', style: { width: '100%', maxWidth: '300px', height: 'var(--ctl-h)' } });

  return h(React.Fragment, null,
    // ── this month ── the number every control below is measured against.
    h(BillingCard, {
      title: 'Spend this month',
      // The two spend figures in Billing measure DIFFERENT windows. On the 2nd
      // of the month they differ by ~30x, so label this one.
      desc: 'Calendar month, UTC. Overview’s 30-day figure is rolling, so the two differ.',
      className: 'mb-4',
    },
      h('div', { className: 'flex flex-wrap items-baseline gap-x-3 gap-y-1' },
        !data
          ? h('span', { className: 'skeleton', style: { display: 'inline-block', width: '150px', height: '2.25rem' } })
          : h('div', { className: 'text-4xl tabular-nums leading-none ' + (pct != null && pct >= 100 ? 'text-red-400' : 'text-zinc-100') }, '$' + spend.toFixed(2)),
        data && h('div', { className: 'text-[13px] text-zinc-500 tabular-nums' },
          limit != null ? 'of $' + limit.toFixed(2) + ' limit' : 'no usage limit set',
          pct != null && h('span', { className: tone.text }, ` · ${pct}%`)),
      ),
      pct != null && h('div', { className: 'mt-3 max-w-[560px]' },
        h(SpendGauge, { pct }),
        pct >= 100
          ? h('div', { className: 'text-[12px] text-red-400 mt-1.5' },
              'Limit reached. New sandboxes and starts are blocked until the limit is raised or the month rolls over.')
          : pct >= 90
            ? h('div', { className: 'text-[12px] text-amber-400 mt-1.5' },
                'Close to the limit. New sandboxes and starts are blocked at 100%.')
            : null,
      ),
      // Caller's OWN per-user cap + spend (read-only). Shown to members (who can't
      // edit org limits) and to anyone who has a personal cap set on them.
      data && (myCap != null || !canManage) && h('div', { className: 'mt-4 pt-3 border-t border-zinc-900 text-[12px]' },
        h('span', { className: 'text-zinc-500' }, 'Your spend this period: '),
        h('span', { className: 'text-zinc-200 tabular-nums' }, '$' + mySpend.toFixed(2)),
        myCap != null
          ? h('span', { className: 'text-zinc-500 tabular-nums' },
              ' of $' + myCap.toFixed(2) +
              (myCap > 0 ? ` · ${Math.min(100, Math.round((mySpend / myCap) * 100))}% of your cap` : ''))
          : h('span', { className: 'text-zinc-600' }, ' · no personal cap'),
      ),
      !canManage && h('div', { className: 'text-[12px] text-zinc-500 mt-2' },
        'Only owners and admins can change spend limits.'),
    ),

    h('div', { className: 'grid gap-4 md:grid-cols-2 mb-4' },
      // Usage Limit (hard)
      h(BillingCard, {
        title: 'Usage limit',
        meta: data && h('span', { className: 'badge b-mut text-[10px]' }, limit != null ? 'hard stop' : 'not set'),
        desc: 'Once reached, blocks changes (creates, starts, writes). Reads still work.',
      },
        data ? field('limit', limitInput, setLimitInput, 'no limit') : fieldSkel,
        h('div', { className: 'text-[11px] text-zinc-600 mt-2.5' }, 'Team is emailed at 50%, 80%, 90% and 100%.'),
      ),
      // Usage Alert (soft)
      h(BillingCard, {
        title: 'Usage alert',
        meta: data && h('span', { className: 'badge b-mut text-[10px]' }, alertAt != null ? 'email only' : 'not set'),
        desc: 'Emails your team. Nothing is blocked.',
      },
        data ? field('alert', alertInput, setAlertInput, 'no alert') : fieldSkel,
        data && alertAt != null && alertAt > 0 && h('div', { className: 'text-[11px] text-zinc-600 mt-2.5 tabular-nums' },
          spend >= alertAt
            ? 'Reached this month.'
            : '$' + (alertAt - spend).toFixed(2) + ' to go this month.'),
      ),
    ),
  );
}

// ── member-facing billing ──────────────────────────────────────────────────
// The WHOLE Billing tab for a plain member. Deliberately not a trimmed-down
// version of the owner view: a member has no relationship with the org wallet.
// They cannot fund it, spend it freely, or influence it, so leading with a
// four-digit balance and the org's purchase history told them someone else's
// money story and buried the only number that governs them.
//
// A per-user cap is NOT a wallet — it reserves no credits (Sigma(caps) is
// validated against the org's usage LIMIT, never its balance). So this says
// "spend against your cap", never "your balance", and it states the org wallet
// as a separate precondition rather than folding the two into one figure.
function MemberSpendPanel({ api, authedAt }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    setData(null); setErr('');
    api.get('/v1/billing/limits', { quiet: true })
      .then(setData)
      .catch(() => setErr('unavailable'));
  }, [api, authedAt]);

  const spend = data ? Number(data.my_period_spend_usd || 0) : 0;
  const cap   = data && data.my_limit_usd != null ? Number(data.my_limit_usd) : null;
  const pct   = cap && cap > 0 ? Math.min(100, Math.round((spend / cap) * 100)) : null;
  const remaining = cap != null ? Math.max(0, cap - spend) : null;
  const tone = spendTone(pct);

  return h('div', { className: 'grid gap-4 lg:grid-cols-3' },
    h(BillingCard, {
      title: cap != null ? 'Your spend this period' : 'Your spend',
      desc: data ? 'Calendar month, UTC' + (data.period_start ? ', since ' + String(data.period_start).slice(0, 10) : '') + '. Resets at the start of next month.' : null,
      className: 'lg:col-span-2',
    },
      !data && !err
        ? h('div', { className: 'text-4xl' },
            h('span', { className: 'skeleton', style: { display: 'inline-block', width: '170px', height: '1em', verticalAlign: 'middle' } }))
        : h('div', { className: 'flex flex-wrap items-baseline gap-2.5' },
            h('div', { className: 'text-5xl tabular-nums leading-none ' + (pct != null && pct >= 100 ? 'text-red-400' : 'text-brand-500') },
              '$' + spend.toFixed(2)),
            cap != null && h('div', { className: 'text-[13px] text-zinc-500 tabular-nums' },
              'of $' + cap.toFixed(2) + ' cap',
              pct != null && h('span', { className: tone.text }, ` · ${pct}%`)),
          ),
      err && h('div', { className: 'text-[12px] text-amber-400/90 mt-2' }, 'Could not load your spend right now.'),
      // Gauge only when a cap actually exists — a bar with no ceiling is noise.
      pct != null && h('div', { className: 'mt-4 max-w-[560px]' },
        h(SpendGauge, { pct }),
        pct >= 100
          ? h('div', { className: 'text-[12px] text-red-400 mt-1.5' },
              'Cap reached. Creating or starting sandboxes is blocked until an owner raises your cap, or the month rolls over.')
          : h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' },
              '$' + remaining.toFixed(2) + ' left before new sandboxes are blocked.'),
      ),
      data && cap == null && h('div', { className: 'text-[12px] text-zinc-500 mt-3' },
        'No personal spend cap is set for you.'),
    ),
    // Says the quiet part out loud: a cap is not money, and the org wallet can
    // still stop them even at 0% of their cap. Without this the member reads a
    // healthy gauge and cannot explain an insufficient_credits 402.
    h(BillingCard, { title: 'Billing' },
      h('div', { className: 'text-[13px] text-zinc-300' },
        'This organization’s credits, payment methods and invoices are managed by its owners and admins.'),
      h('div', { className: 'text-[12px] text-zinc-500 mt-2' },
        cap != null
          ? 'Your cap limits how much you can spend. It does not reserve credits — if the organization runs out, new sandboxes are blocked for everyone regardless of your remaining cap.'
          : 'If the organization runs out of credits, new sandboxes are blocked until an owner adds more.'),
    ),
  );
}

// Per-member spend caps (owner/admin only). Each member gets a hard monthly
// cap; over it their spend-increasing calls 402. Caps are allocated against the
// org usage limit — the server enforces Σ(caps) ≤ org limit and refuses to cap
// owners. Mirrors GET /v1/billing/user-limits + PUT /v1/billing/user-limits/:id.
function MemberCapsPanel({ api, authedAt }) {
  const [data, setData] = useState(null);
  const [inputs, setInputs] = useState({});   // user_id -> string
  const [busy, setBusy] = useState('');        // user_id being saved
  // user_id -> ts of the last successful save. The ONLY feedback used to be a
  // toast, and the row itself never changed, so a save that worked looked
  // identical to one that did nothing — the audit trail shows a real operator
  // clicking Set four times in 1.3s, writing the same cap four times over.
  const [saved, setSaved] = useState({});
  const [query, setQuery] = useState('');

  const refresh = () => {
    api.get('/v1/billing/user-limits').then(d => {
      setData(d);
      const seed = {};
      (d.members || []).forEach(m => { seed[m.user_id] = m.limit_usd == null ? '' : String(m.limit_usd); });
      setInputs(seed);
    }).catch(() => {});
  };
  useEffect(() => { setData(null); refresh(); }, [api, authedAt]);
  // Expire the per-row "saved" flash. Without a timer the flag is only re-read
  // on the next unrelated render, so it would linger or never clear at all.
  useEffect(() => {
    if (!Object.keys(saved).length) return;
    const t = setTimeout(() => setSaved({}), 2600);
    return () => clearTimeout(t);
  }, [saved]);

  const save = async (m) => {
    const raw = String(inputs[m.user_id] ?? '').trim();
    const value = raw === '' ? null : Number(raw);
    if (value != null && !(value > 0)) { toast.error('Enter a positive dollar cap, or clear it'); return; }
    setBusy(m.user_id);
    try {
      await api.put('/v1/billing/user-limits/' + m.user_id, JSON.stringify({ limit_usd: value }));
      toast.success(value == null
        ? `Cap cleared for ${m.name || m.email || 'member'}`
        : `Cap set to $${Number(value).toFixed(2)} for ${m.name || m.email || 'member'}`);
      setSaved(s => ({ ...s, [m.user_id]: Date.now() }));
      refresh();
    } catch { /* useApi toasted the server message (e.g. exceeds org cap) */ }
    finally { setBusy(''); }
  };

  const orgLimit = data && data.org_limit_usd != null ? Number(data.org_limit_usd) : null;
  const allocated = data ? Number(data.total_allocated_usd || 0) : 0;
  const remaining = orgLimit != null ? Math.max(0, orgLimit - allocated) : null;
  const allocPct = orgLimit && orgLimit > 0 ? Math.min(100, Math.round((allocated / orgLimit) * 100)) : null;
  // Every member used to render, each with a number input — a 500-person org
  // meant 500 controlled inputs on one screen. Paged and searchable like the
  // other lists.
  const members = (data && data.members) || [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return members;
    return members.filter(m => [m.name, m.email, m.role].some(v => String(v || '').toLowerCase().includes(q)));
  }, [members, query]);
  const pg = usePaged(filtered, 25, query);

  return h(BillingCard, {
    title: 'Per-member spend caps',
    desc: orgLimit != null
      ? 'Blocks a member’s new sandboxes and starts past their cap.'
      : 'Set a usage limit above to allocate caps against it.',
    className: 'mb-4',
    actions: members.length > 8 && h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Search members…', className: 'w-full sm:w-60' }),
  },
    data && orgLimit != null && h('div', { className: 'mb-4 max-w-[560px]' },
      h('div', { className: 'flex items-baseline justify-between gap-3 text-[12px] mb-1.5 tabular-nums' },
        h('span', { className: 'text-zinc-300' }, '$' + allocated.toFixed(2) + ' of $' + orgLimit.toFixed(2) + ' allocated'),
        h('span', { className: 'text-zinc-500' }, '$' + remaining.toFixed(2) + ' free')),
      h(SpendGauge, { pct: allocPct }),
    ),
    !data
      ? h('div', { className: 'frame divide-y divide-zinc-900 fade-in' },
          [0, 1, 2].map(i => h('div', { key: 'skcap' + i, className: 'flex items-center justify-between px-3 py-2.5' },
            SkelLine(140, { height: '0.85rem' }),
            h('div', { className: 'skeleton', style: { width: '110px', height: 'var(--ctl-h)' } }))))
      : members.length === 0
        ? h('div', { className: 'text-[12px] text-zinc-500' }, 'No members yet.')
        : !filtered.length
          ? h('div', { className: 'py-6 text-center text-[12px] text-zinc-500' }, 'No member matches that search.')
          : h(React.Fragment, null,
          h('div', { className: 'divide-y divide-zinc-900 border-y border-zinc-900 -mx-4 sm:-mx-5' },
            pg.slice.map(m => {
              const isOwner = m.role === 'owner';
              // The CURRENT stored cap, stated on the row. The input alone could
              // not confirm a save (it holds whatever was typed), so the row
              // reports what the server actually has.
              const capLabel = m.limit_usd == null ? 'no cap' : '$' + Number(m.limit_usd).toFixed(2) + ' cap';
              const justSaved = saved[m.user_id] && Date.now() - saved[m.user_id] < 2500;
              // Set only shows once the row differs from what is stored, so a
              // long member list is not a column of identical buttons.
              const rowDirty = String(inputs[m.user_id] ?? '').trim() !== (m.limit_usd == null ? '' : String(m.limit_usd));
              const mSpend = Number(m.period_spend_usd || 0);
              const mPct = !isOwner && m.limit_usd != null && Number(m.limit_usd) > 0
                ? Math.min(100, Math.round((mSpend / Number(m.limit_usd)) * 100)) : null;
              return h('div', { key: m.user_id, className: 'flex flex-wrap items-center gap-x-3 gap-y-2 px-4 sm:px-5 py-2.5' },
                h('div', { className: 'min-w-0 flex-1 basis-[220px]' },
                  h('div', { className: 'text-[13px] text-zinc-200 truncate' }, m.name || m.email || m.user_id),
                  h('div', { className: 'text-[11px] text-zinc-500 truncate' },
                    (m.name && m.email ? m.email + ' · ' : '') + m.role +
                    ' · $' + mSpend.toFixed(2) + ' this period' +
                    (isOwner ? '' : ' · ' + capLabel),
                    mPct != null && h('span', { className: spendTone(mPct).text }, ` · ${mPct}%`)),
                  mPct != null && h(SpendGauge, { pct: mPct, className: 'mt-1.5 max-w-[240px]' }),
                ),
                justSaved && h('span', { className: 'text-[11px] text-brand-400 shrink-0' }, 'saved'),
                isOwner
                  ? h('div', { className: 'text-[12px] text-zinc-600 shrink-0' }, 'uncapped')
                  : h('div', { className: 'flex items-center gap-2 shrink-0' },
                      h('div', { className: 'relative w-[112px]' },
                        h('span', { className: 'absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500 text-[13px]' }, '$'),
                        h('input', {
                          type: 'number', min: '0', step: '1',
                          value: inputs[m.user_id] ?? '',
                          onChange: e => setInputs(s => ({ ...s, [m.user_id]: e.target.value })),
                          onKeyDown: e => { if (e.key === 'Enter') save(m); },
                          'aria-label': 'Spend cap for ' + (m.name || m.email || 'member'),
                          placeholder: 'no cap', className: 'input', style: { paddingLeft: '1.5rem' },
                        })),
                      h('button', {
                        type: 'button', onClick: () => save(m), disabled: busy === m.user_id || !rowDirty,
                        className: 'btn-primary' + (rowDirty || busy === m.user_id ? '' : ' invisible'),
                      }, busy === m.user_id ? 'saving…' : 'Set'),
                    ),
              );
            })),
          h(TablePager, { ...pg, noun: 'member', nounPlural: 'members' }),
        ),
  );
}

// ── billing banners ────────────────────────────────────────────────
// Local preview harness. `?banner=card|email|all|none` FORCES the strips on (or
// all of them off) so both states can be reviewed from a link, without having to
// manufacture a real billing account. LOCALHOST ONLY: a shared production link
// must never be able to make the product claim a billing state that isn't real.
// The param is deliberately NOT stripped from the URL, so a reload keeps the
// preview and no other handler has to know about it.
const BANNER_FORCE_VALUES = ['card', 'email', 'all', 'none'];
const bannerForce = () => {
  if (typeof window === 'undefined') return '';
  const local = process.env.NODE_ENV !== 'production'
    || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
  if (!local) return '';
  const v = new URLSearchParams(location.search).get('banner');
  return BANNER_FORCE_VALUES.includes(v) ? v : '';
};
// Re-sending the verification mail is rate-limited in the UI as well as on the
// server: without it, a stuck user clicks the button ten times and buries the
// real message under ten identical ones.
const VERIFY_COOLDOWN_MS = 30_000;

// The credit verifying still unlocks for THIS viewer, or 0. The server's
// trial_on_verify_usd does not know whether the address is verified: an org
// that predates the trial reads as owed even after its owner verified, and
// verifying again grants nothing. So the promise needs an unverified address too.
function verifyPitchUsd(acct, me) {
  const usd = Number(acct?.trial_on_verify_usd);
  return me?.user?.emailVerified === false && usd > 0 ? usd : 0;
}

// "Send verification email": one flow for the Billing strip and the first-run
// banner. `enabled` gates the one config read, so a verified viewer costs no
// request. `returnTab` is where the emailed link lands.
function useVerificationMail({ api, me, enabled = true, returnTab = 'billing' }) {
  // Whether this deployment can actually DELIVER mail. A 200 from
  // send-verification-email does not mean sent: with no provider configured the
  // server logs a skip and still returns 200, so "check your inbox" would be a
  // promise the deployment cannot keep. Same signal the Organization tab reads
  // for invites. null = unknown (config read failed), and unknown never promises.
  // Deployment-wide and unauthenticated, so it is read once, not per org switch.
  const [emailEnabled, setEmailEnabled] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sentAt, setSentAt] = useState(0);
  const [, setCooldownTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let dead = false;
    api.get('/v1/auth/config', { quiet: true })
      .then((c) => { if (!dead) setEmailEnabled(!!c?.emailEnabled); })
      .catch(() => {});
    return () => { dead = true; };
  }, [api, enabled]);

  // Tick the cooldown label down, then stop: clearing sentAt tears the interval
  // down through this effect's own cleanup.
  useEffect(() => {
    if (!sentAt) return;
    const iv = setInterval(() => {
      if (Date.now() >= sentAt + VERIFY_COOLDOWN_MS) setSentAt(0);
      setCooldownTick((t) => t + 1);
    }, 1000);
    return () => clearInterval(iv);
  }, [sentAt]);
  const cooldown = sentAt ? Math.max(0, Math.ceil((sentAt + VERIFY_COOLDOWN_MS - Date.now()) / 1000)) : 0;

  const send = async () => {
    const email = me?.user?.email;
    if (!email || busy || cooldown > 0) return;
    setBusy(true);
    try {
      // Better Auth's own endpoint. `callbackURL` is where it drops the user
      // after the link is clicked, and it has three hard constraints:
      //   - ABSOLUTE. Better Auth's redirect is a literal Location header, so a
      //     relative path resolves against the API origin and lands on a host
      //     that serves no dashboard. location.origin is the dashboard the user
      //     is already on, so dev and prod are both right with no hardcoded host
      //     (it must be a trusted origin: prod is baked in, local dev comes from
      //     PT_AUTH_TRUSTED_ORIGINS).
      //   - NO fragment. The relative-callback allowlist regex has no '#' in
      //     either character class, so a '#' 403s the POST outright before any
      //     mail is rendered.
      //   - the tab travels as a QUERY param for the same reason, and because
      //     the failure leg appends `error=<CODE>` blindly: anything after a '#'
      //     would swallow it and the return leg would read `error` as null.
      const r = await fetch(API + '/api/auth/send-verification-email', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, callbackURL: verifyReturnUrl(returnTab) }),
      });
      if (r.ok) {
        // 200 means accepted, not delivered. Only promise an inbox when the
        // deployment is positively known to send mail.
        toast.success(emailEnabled === true
          ? 'Verification email sent. Check your inbox.'
          : 'Verification email requested.');
        setSentAt(Date.now());
      } else {
        let msg = '';
        try { const b = await r.json(); msg = String(b?.message || b?.error || ''); } catch {}
        toast.error(msg || 'Could not send the verification email.');
      }
    } catch {
      toast.error('Could not send the verification email.');
    } finally { setBusy(false); }
  };
  return { emailEnabled, busy, cooldown, send };
}

function verifyMailButton(mail) {
  return h('button', {
    type: 'button', onClick: mail.send, disabled: mail.busy || mail.cooldown > 0,
    className: 'text-[12px] px-2.5 py-1 frame frame-hover text-amber-200 hover:text-amber-100 whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed',
  }, mail.busy ? 'sending…' : mail.cooldown > 0 ? `Sent, resend in ${mail.cooldown}s` : 'Send verification email');
}

// Two quiet, actionable strips above the Billing tab. Both are nudges, not
// alarms, so they use the neutral frame idiom rather than the red/amber ones
// that are reserved for money actually going wrong.
//
// Iron rule: never raise a banner whose CTA the viewer cannot complete.
//   - the card strip needs canManage (a member cannot add a card; the server
//     403s the setup POST) AND `billing_configured` (no payment provider on this
//     deployment means "Add card" is a dead end).
//   - "no card" must be POSITIVELY known: `has_saved_card === false` AND a card
//     list that actually loaded and came back empty. A 403/404/timeout on either
//     read leaves it unknown, and unknown must never accuse a paying customer of
//     having no card on file.
//   - email verification is per-USER, so it shows for members too: everyone can
//     verify their own address, and it is what the plan ladder checks first.
//   - no dismiss control on either: both clear themselves the moment the thing
//     they describe is done, and a dismissed nudge is a nudge that never returns.
function BillingBanners({ api, me, canManage, authedAt, reloadKey }) {
  const [acct, setAcct] = useState(null);          // null = not answered yet
  const [cardsEmpty, setCardsEmpty] = useState(null);   // null = unknown, never "no"
  const mail = useVerificationMail({ api, me });
  const emailEnabled = mail.emailEnabled;
  const [addBusy, setAddBusy] = useState(false);
  // Read once, on mount: the harness is a review aid, not live state.
  const [forced] = useState(bannerForce);

  // Quiet reads — a billing hiccup must not toast on top of every Billing open.
  // Both failures leave their signal UNKNOWN rather than falling back to a value
  // (the panel below learned this the hard way: its own loader treats a failed
  // card fetch as [], which is fine for a list and fatal for an accusation).
  useEffect(() => {
    if (!canManage) { setAcct(null); setCardsEmpty(null); return; }
    let dead = false;
    api.get('/v1/billing/account', { quiet: true })
      .then((a) => { if (!dead) setAcct(a); })
      .catch(() => {});
    // limit=1: the only question here is "is there at least one?".
    api.get('/v1/billing/payment-methods?limit=1&offset=0', { quiet: true })
      .then((r) => {
        if (dead) return;
        const total = Number(r?.total);
        setCardsEmpty(pmList(r).length === 0 && !(Number.isFinite(total) && total > 0));
      })
      .catch(() => {});
    return () => { dead = true; };
  }, [api, canManage, authedAt, reloadKey]);

  // Same flow the panel below uses: Stripe's hosted page collects the card
  // against a SetupIntent, nothing is charged. Busy stays true through the
  // redirect on success, so the button cannot be double-fired mid-navigation.
  const addCard = async () => {
    if (addBusy) return;
    setAddBusy(true);
    try {
      const { url } = await api.post('/v1/billing/payment-methods/setup', {});
      if (url) window.location.assign(url);
      else setAddBusy(false);
    } catch { setAddBusy(false); /* useApi toasted */ }
  };

  const muted = forced === 'none';
  const configured = acct != null && acct.billing_configured !== false;
  const noCardKnown = acct != null && acct.has_saved_card === false;
  const showCard = !muted && ((forced === 'card' || forced === 'all')
    || (canManage && configured && noCardKnown && cardsEmpty === true));
  // Hidden when this environment cannot send mail: a nudge with no working
  // button is noise, and "email is not configured" is not the user's problem.
  const showEmail = !muted && ((forced === 'email' || forced === 'all')
    || (me?.user?.emailVerified === false && emailEnabled !== false));
  if (!showCard && !showEmail) return null;

  // Amber, not neutral: both strips are an unfinished setup step, which is the
  // same "needs attention, nothing is broken" tone the rest of the dashboard
  // already paints amber (failed starts, the auto-top-up no-card notice, host
  // warnings). Red stays reserved for consequences that have already landed,
  // like the low-credit banner. The amber-* scale is inverted under .pt-light in
  // globals.css, so these exact classes carry both themes.
  const strip = (key, headline, detail, cta) => h('div', {
    key,
    className: 'frame border-amber-900/60 bg-amber-950/15 px-3 py-2 mb-2 flex flex-wrap items-center justify-between gap-3',
  },
    h('span', { className: 'text-[12px] text-amber-300' },
      h('strong', { className: 'font-medium' }, headline),
      h('span', { className: 'text-amber-400/90 ml-2' }, detail),
    ),
    cta,
  );

  return h('div', { className: 'mb-3' },
    // The only amount promised is the one the server says verifying still grants
    // (trial_on_verify_usd: the signup trial waits for a verified email). The
    // milestone grants are config-driven and never reach the browser.
    showCard && strip('card', 'No card on file.',
      'Add one to turn on automatic top-ups. Nothing is charged when you add it.',
      h('button', {
        type: 'button', onClick: addCard, disabled: addBusy,
        className: 'text-[12px] px-2.5 py-1 frame frame-hover text-amber-200 hover:text-amber-100 whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed',
      }, addBusy ? 'opening Stripe…' : 'Add card')),
    showEmail && strip('email',
      verifyPitchUsd(acct, me) > 0 ? `Verify your email to get $${verifyPitchUsd(acct, me)} of free credit.` : 'Verify your email address.',
      // Kept short on purpose: the strip is one flex row that wraps, and a longer
      // sentence pushes the button onto its own line at ordinary widths.
      // Sign-up mails the first link; accounts older than that have none yet,
      // so the copy does not claim one was sent.
      'One click on the emailed link confirms ' + (me?.user?.email || 'your address') + '.',
      // No mail provider on this deployment means the button would return 200 and
      // deliver nothing, which is exactly the CTA-you-cannot-complete this
      // component refuses to render. State the reason instead of offering it.
      emailEnabled === false ? null : verifyMailButton(mail)),
  );
}

const BILLING_TABS = [
  ['overview', 'Overview', 'Balance, credits, payment methods and activity'],
  ['usage',    'Usage',    'Metered usage and cost breakdowns'],
  ['invoices', 'Invoices', 'Invoices and every payment attempt'],
  ['limits',   'Limits',   'Monthly spend limit, alert and per-member caps'],
];

function Billing({ api, me, authedAt, canManage, initialSub, orgId }) {
  const [sub, setSub] = useState(initialSub || 'overview');
  // #billing, #invoices and #limits all mount this same component, so moving
  // between them in the sidebar keeps its state. Follow the deep link.
  useEffect(() => { setSub(initialSub || 'overview'); }, [initialSub]);
  const [usage, setUsage] = useState(null);
  const [bySandbox, setBySandbox] = useState(null);
  const [bySandboxErr, setBySandboxErr] = useState('');
  const [err, setErr] = useState('');
  // Bumped whenever the panel below does something that can change whether a card
  // exists (Stripe add-card return, remove). BillingBanners re-checks on it, so
  // the "no payment method" strip clears the moment the card lands instead of
  // sitting there until the next full page load.
  const [cardSignal, setCardSignal] = useState(0);
  const onCardsChanged = useCallback(() => setCardSignal(n => n + 1), []);
  // The balance for the tab bar. Re-read on every sub-tab switch: a purchase
  // made on Overview has to show the moment you leave it.
  const [wallet, setWallet] = useState(null);
  useEffect(() => {
    if (!canManage) return;
    let alive = true;
    api.get('/v1/billing/account').then(a => { if (alive) setWallet(a); }).catch(() => {});
    return () => { alive = false; };
  }, [api, authedAt, canManage, sub, cardSignal]);
  // The usage roll-up is light and needed by BOTH Overview (estimated cost) and
  // Usage (stat grid) — fetch on open. The per-sandbox breakdown (up to 200 rows)
  // is only shown on the Usage sub-tab, so fetch it LAZILY the first time that tab
  // is opened rather than on every Billing open — that's what made billing slow.
  // Skipped entirely for a member: this is the ORG-wide cost roll-up and the
  // member view renders none of it, so fetching it would be pulling org money
  // data for a page that has no place to put it.
  useEffect(() => {
    setUsage(null);
    setBySandbox(null);
    setBySandboxErr('');
    setErr('');
    if (!canManage) return;
    let alive = true;
    api.get('/v1/billing/usage').then(data => {
      if (!alive) return;
      setUsage(data);
      setErr('');
    }).catch(e => {
      if (alive) setErr('Usage is unavailable right now.');
    });
    return () => { alive = false; };
  }, [api, authedAt, canManage]);
  useEffect(() => {
    if (!canManage || sub !== 'usage' || bySandbox) return;
    let alive = true;
    setBySandboxErr('');
    api.get('/v1/billing/usage?group=sandbox&limit=200').then(data => {
      if (alive) setBySandbox(data);
    }).catch(e => {
      if (alive) setBySandboxErr('Per-sandbox costs are unavailable right now.');
    });
    return () => { alive = false; };
  }, [api, authedAt, canManage, sub, bySandbox]);

  // A plain member gets ONE page, not a trimmed copy of the owner's three.
  // Every surface behind these sub-tabs is org money: Overview is the wallet +
  // the purchase ledger, Usage is the org-wide cost roll-up, Limits is the org
  // cap. None of it is theirs, none of it is actionable for them, and the
  // balance in particular reads as spendable when it is not. Their own cap and
  // spend is the whole story, so that is the whole page.
  //
  // BillingBanners is inlined rather than reusing the `banners` const below,
  // which is declared after this branch. With canManage false it renders only
  // the verify-your-email strip (the add-a-card strip is owner/admin gated) —
  // which is correct here: email verification is per-user, so it is the one
  // billing nudge a member can actually act on.
  if (!canManage) {
    return h(React.Fragment, null,
      h(BillingBanners, { api, me, canManage, authedAt, reloadKey: cardSignal }),
      h(MemberSpendPanel, { api, authedAt }),
    );
  }

  // Sub-tabs. Only one section shows at a time so Billing isn't an
  // overwhelming stack; each tab says in one line what lives behind it. The
  // wallet balance rides on the right of the bar on every sub-tab except
  // Overview, which already leads with it; clicking it goes there.
  const balanceUsd = wallet ? Number(wallet.balance_usd || 0) : null;
  const walletAlarm = !!wallet?.enforced && balanceUsd != null && balanceUsd <= 0;
  const balanceChip = sub !== 'overview' && balanceUsd != null && h('button', {
    type: 'button', onClick: () => setSub('overview'), title: 'Credit balance. Open Overview to add credits.',
    className: 'ml-auto self-center flex items-center gap-2 px-2.5 py-1 text-[12px] tabular-nums whitespace-nowrap transition-colors '
      + (walletAlarm ? 'text-red-400' : 'text-zinc-300 hover:text-zinc-100'),
  },
    h('span', { className: walletAlarm ? '' : 'text-zinc-500' }, Ico.wallet()),
    balanceUsd < 0 ? '−$' + fmtUsd(Math.abs(balanceUsd)) : '$' + fmtUsd(balanceUsd));
  const tabBar = h('div', { className: 'flex items-stretch gap-1 border-b border-zinc-900 mb-5 overflow-x-auto', role: 'tablist', 'aria-label': 'Billing sections' },
    BILLING_TABS.map(([id, label, hint]) =>
      h('button', {
        key: id, type: 'button', role: 'tab', 'aria-selected': sub === id, title: hint,
        onClick: () => setSub(id),
        className: 'px-3 py-2.5 text-[13px] whitespace-nowrap transition-colors ' + (sub === id ? 'text-zinc-100 font-medium' : 'text-zinc-500 hover:text-zinc-300'),
        style: sub === id ? { boxShadow: 'inset 0 -2px 0 currentColor' } : undefined,
      }, label)),
    balanceChip);

  // Two quiet, actionable strips ABOVE the sub-tabs, so they are the first thing
  // read on every Billing sub-tab and never scroll away under a section.
  const banners = h(BillingBanners, { api, me, canManage, authedAt, reloadKey: cardSignal });

  // Invoices + charges are self-contained (their own fetches) — like Limits, they
  // must not queue behind the usage roll-up the Usage tab needs.
  if (sub === 'invoices') return h(React.Fragment, null, banners, tabBar,
    h(InvoicesPanel, { api, authedAt }));
  // Limits is self-contained (its own fetch) — don't gate it on billing usage.
  if (sub === 'limits') return h(React.Fragment, null, banners, tabBar,
    h(LimitsPanel, { api, authedAt, canManage }),
    // Per-member caps are an owner/admin allocation tool — the GET 403s for members.
    canManage && h(MemberCapsPanel, { api, authedAt }));

  const total = usage ? Number(usage.total_usd ?? usage.totalUsd ?? 0) : null;
  const since = usage?.since ? new Date(usage.since) : null;

  // Overview (default) — CreditsPanel renders IMMEDIATELY so the balance + add-
  // credits panel (its own parallel fetch) loads without waiting behind the
  // usage roll-up. The 30-day spend card beside the balance fills in when usage
  // arrives. The whole page used to block on the usage query first.
  if (sub === 'overview') {
    // The 30-day spend rides into the summary strip; it arrives on its own
    // fetch and skeletons there without holding the balance up.
    return h(React.Fragment, null,
      banners,
      tabBar,
      h(CreditsPanel, { api, authedAt, canManage, orgId, onCardsChanged, spend: { total, err, onView: () => setSub('usage') } }),
    );
  }

  // /v1/billing/usage shape:
  //   { since, by_event: { "<event>/<size_class>": { units, micros, rows } }, total_micros, total_usd }
  // (`rows` is a record count for operators; the customer view never shows it.)
  // Roll up uptime events into per-resource totals, leave create as a count.
  const byEvent = (usage && (usage.by_event || usage.byEvent)) || {};
  let cpuSec = 0, ramGibSec = 0, diskGibSec = 0, sbxCreated = 0;
  for (const [k, v] of Object.entries(byEvent)) {
    if (k.startsWith('sandbox.create')) sbxCreated += v.units || 0;
    if (k.startsWith('sandbox.uptime/cpu')) cpuSec += v.units || 0;
    // RAM: new rows are ram_gib (GiB-seconds, used directly); legacy ram_mb
    // rows stored MB-seconds ÷10, so ×10÷1024 recovers GiB-seconds.
    if (k.startsWith('sandbox.uptime/ram_gib')) ramGibSec += v.units || 0;
    if (k.startsWith('sandbox.uptime/ram_mb'))  ramGibSec += (v.units || 0) * 10 / 1024;
    if (k === 'sandbox.uptime/storage') diskGibSec += v.units || 0;
  }
  const ready = usage != null;

  // Usage — the history chart renders at once (its own fetch); the totals and
  // tables below it fill in from the roll-up, each skeletoned at its final
  // height so the page settles instead of the tables slamming in.
  return h(React.Fragment, null,
    banners,
    tabBar,
    h(UsageHistoryChart, { api, authedAt }),
    err
      ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err)
      : h(React.Fragment, null,
          h('div', { className: 'flex items-baseline justify-between gap-3 mb-2' },
            h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, 'totals · last 30 days'),
            since && h('div', { className: 'text-[11px] text-zinc-600' },
              'since ', since.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))),
          h('div', { className: 'grid grid-cols-2 lg:grid-cols-5 gap-px bg-zinc-900 frame mb-4' },
            h(BillingStat, { label: 'Estimated cost', value: ready ? '$' + total.toFixed(4) : null, tone: 'text-brand-400', className: 'col-span-2 lg:col-span-1' }),
            h(BillingStat, { label: 'Sandboxes created', value: ready ? sbxCreated.toLocaleString() : null }),
            h(BillingStat, { label: 'CPU · core-hours', value: ready ? fmtQty(cpuSec / 3600) : null }),
            h(BillingStat, { label: 'Memory · GiB-hours', value: ready ? fmtQty(ramGibSec / 3600) : null }),
            h(BillingStat, { label: 'Disk · GiB-hours', value: ready ? fmtQty(diskGibSec / 3600) : null }),
          ),
          h(BillingBySandboxTable, {
            rows: (bySandbox && bySandbox.by_sandbox) || null, error: bySandboxErr,
            truncated: !!bySandbox?.truncated, runners: bySandbox?.runners || null,
          }),
          h(BillingByEventTable, { byEvent: ready ? byEvent : null }),
        ),
  );
}

// Per-sandbox cost table — sortable, searchable, default cost desc. Driven by
// GET /v1/billing/usage?group=sandbox. Lets an org see exactly which sandbox
// burned what, not just the org total. Runner VMs (the CI runners) are
// sandboxes billed like any other; the API marks each with its label and
// repository and totals them all in `runners`, which the title carries.
function BillingBySandboxTable({ rows, error = '', truncated = false, runners = null }) {
  const [query, setQuery] = useState('');
  const list = useMemo(() => (rows || []).map(r => ({
    sandbox_id: r.sandbox_id,
    sandbox_name: r.sandbox_name || null,
    runner: r.runner || null,
    cpu_hours: r.cpu_hours || 0,
    ram_gb_hours: r.ram_gb_hours || 0,
    disk_gb_hours: r.disk_gb_hours || 0,
    cost_usd: r.cost_usd || 0,
    requests: r.requests || 0,
  })), [rows]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(r => String(r.sandbox_id).toLowerCase().includes(q) || String(r.sandbox_name || '').toLowerCase().includes(q)
      || (r.runner && ('runner ' + r.runner.label + ' ' + r.runner.repo).toLowerCase().includes(q)));
  }, [list, query]);
  const { sorted, sort, onSort } = useSorted(filtered, 'cost_usd', 'desc');
  const pg = usePaged(sorted, 10, `${sort.key}:${sort.dir}:${query}`);
  const exportCsv = () => downloadCsv(`sandbox-costs-${csvStamp()}.csv`,
    ['Sandbox ID', 'Name', 'Runner label', 'Runner repository', 'CPU (core-hours)', 'Memory (GiB-hours)', 'Disk (GiB-hours)', 'Network requests', 'Cost (USD)'],
    sorted.map(r => [r.sandbox_id, r.sandbox_name || '', r.runner?.label || '', r.runner?.repo || '', r.cpu_hours, r.ram_gb_hours, r.disk_gb_hours, r.requests, r.cost_usd]));

  const body = error
    ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' }, error)
    : rows == null
      ? h('table', { className: 'w-full data-table text-[12px] fade-in' },
          h('tbody', { className: 'divide-y divide-zinc-900' },
            SkelRows([{ w: 140 }, { w: 140 }, { w: 80, num: true }, { w: 80, num: true }, { w: 80, num: true }, { w: 80, num: true }], 10)))
      : !list.length
        ? h('div', { className: 'py-8' }, h(EmptyState, {
            art: EaArt.cube(), delay: -3,
            title: 'No usage yet.',
            hint: 'per-sandbox costs appear here',
          }))
        : !filtered.length
          ? h('div', { className: 'py-8 text-center text-[12px] text-zinc-500' }, 'No sandbox matches that search.')
          : h(React.Fragment, null,
              h('div', { className: 'overflow-x-auto -mx-4 sm:-mx-5 border-y border-zinc-900' },
                h('table', { className: 'w-full data-table' },
                  h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                    h('tr', null,
                      h(SortTh, { sort, onSort, k: 'sandbox_id',   label: 'sandbox' }),
                      h(SortTh, { sort, onSort, k: 'sandbox_name', label: 'name' }),
                      h(SortTh, { sort, onSort, k: 'cpu_hours',    label: 'cpu · core-h', align: 'right' }),
                      h(SortTh, { sort, onSort, k: 'ram_gb_hours', label: 'memory · GiB-h', align: 'right' }),
                      h(SortTh, { sort, onSort, k: 'disk_gb_hours', label: 'disk · GiB-h', align: 'right' }),
                      h(SortTh, { sort, onSort, k: 'requests',     label: 'requests', align: 'right' }),
                      h(SortTh, { sort, onSort, k: 'cost_usd',     label: 'cost',     align: 'right' }),
                    ),
                  ),
                  h('tbody', { className: 'divide-y divide-zinc-900' },
                    pg.slice.map(r =>
                      h('tr', { key: r.sandbox_id },
                        h('td', { className: 'font-mono text-zinc-300 text-[12px]' },
                          h(CopyButton, { value: r.sandbox_id, label: r.sandbox_id })),
                        h('td', { className: 'text-zinc-300 text-[12px]' },
                          r.runner
                            ? h('span', { className: 'inline-flex items-center gap-1.5', title: 'Runner VM · ' + r.runner.label + ' · ' + r.runner.repo },
                                h('span', { className: 'text-zinc-500' }, Ico.github()), r.runner.repo)
                            : r.sandbox_name || h('span', { className: 'text-zinc-600' }, '—')),
                        h('td', { className: 'text-right tabular-nums text-zinc-400' }, r.cpu_hours.toLocaleString(undefined, { maximumFractionDigits: 2 })),
                        h('td', { className: 'text-right tabular-nums text-zinc-400' }, r.ram_gb_hours.toLocaleString(undefined, { maximumFractionDigits: 2 })),
                        h('td', { className: 'text-right tabular-nums text-zinc-400' }, r.disk_gb_hours.toLocaleString(undefined, { maximumFractionDigits: 2 })),
                        h('td', { className: 'text-right tabular-nums text-zinc-400', title: 'network requests' }, r.requests.toLocaleString()),
                        h('td', { className: 'text-right tabular-nums text-brand-400' }, '$', r.cost_usd.toFixed(4)),
                      ),
                    ),
                  ),
                ),
              ),
              h(TablePager, { ...pg, noun: 'sandbox', nounPlural: 'sandboxes' }),
            );

  return h(BillingCard, {
    title: 'Cost by sandbox',
    // Runner VM spend over the whole window, not only the rows listed.
    meta: runners && runners.sandboxes > 0 && h('span', {
      className: 'inline-flex items-center gap-1.5 text-[12px] text-zinc-400 tabular-nums',
      title: runners.sandboxes.toLocaleString() + ' runner VMs, billed as sandboxes',
    }, h('span', { className: 'text-zinc-500' }, Ico.github()), 'Runners $', Number(runners.cost_usd).toFixed(4)),
    // Honest about a partial list; otherwise the title says it all.
    desc: truncated ? 'Showing the 200 highest-cost sandboxes.' : null,
    className: 'mb-4',
    actions: list.length > 0 && h(React.Fragment, null,
      h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Search id or name…', className: 'w-full sm:w-60' }),
      h('button', { type: 'button', onClick: exportCsv, className: 'btn-secondary' }, 'Export CSV'),
    ),
  }, body);
}

// Metered keys → what a customer is actually paying for. The roll-up is keyed
// "<event>/<size_class>" and carries raw units (seconds, legacy MB-seconds)
// plus a record count; none of that is theirs to decode, so each key folds
// into a named resource with a human unit. Legacy ram_mb rows stored
// MB-seconds ÷10, so ×10÷1024 recovers GiB-seconds before the hour divide.
const USAGE_RESOURCES = [
  { match: k => k === 'sandbox.uptime/cpu',     label: 'CPU',               unit: 'core-hours', qty: u => u / 3600 },
  { match: k => k === 'sandbox.uptime/ram_gib', label: 'Memory',            unit: 'GiB-hours',  qty: u => u / 3600 },
  { match: k => k === 'sandbox.uptime/ram_mb',  label: 'Memory',            unit: 'GiB-hours',  qty: u => u * 10 / 1024 / 3600 },
  // Before the generic '/storage' line: snapshot rows are storage rows too.
  { match: k => k === 'sandbox.snapshot/storage', label: 'Snapshots',       unit: 'GiB-hours',  qty: u => u / 3600 },
  { match: k => k.endsWith('/storage'),         label: 'Disk',              unit: 'GiB-hours',  qty: u => u / 3600 },
  { match: k => k === 'sandbox.egress/egress_bytes', label: 'Network egress', unit: 'GiB',     qty: u => u / 1024 ** 3 },
  { match: k => k === 'sandbox.residential_proxy/residential_bytes', label: 'Residential proxy', unit: 'GiB', qty: u => u / 1024 ** 3 },
  { match: k => k === 'template.build/build_seconds', label: 'Template builds', unit: 'minutes', qty: u => u / 60 },
  { match: k => k.startsWith('sandbox.requests'), label: 'Network requests', unit: 'requests',  qty: u => u },
  { match: k => k.startsWith('sandbox.create'), label: 'Sandboxes created', unit: 'sandboxes',  qty: u => u },
  // Inference: tokens against a per-1M price (named models), or per token (the GPU box).
  { match: k => k === 'inference.tokens/input_mtok',        label: 'Inference · input tokens',        unit: 'M tokens', qty: u => u / 1e6 },
  { match: k => k === 'inference.tokens/cached_input_mtok', label: 'Inference · cached input tokens', unit: 'M tokens', qty: u => u / 1e6 },
  { match: k => k === 'inference.tokens/output_mtok',       label: 'Inference · output tokens',       unit: 'M tokens', qty: u => u / 1e6 },
  { match: k => k === 'inference.tokens/input_tokens',      label: 'Inference · input tokens',        unit: 'M tokens', qty: u => u / 1e6 },
  { match: k => k === 'inference.tokens/output_tokens',     label: 'Inference · output tokens',       unit: 'M tokens', qty: u => u / 1e6 },
  // Volume lines already carry GiB-hours.
  { match: k => k === 'volume.storage/volume',          label: 'Volumes',          unit: 'GiB-hours', qty: u => u },
  { match: k => k === 'volume.storage/volume_snapshot', label: 'Volume snapshots', unit: 'GiB-hours', qty: u => u },
];
// Anything newer than this map still shows, named from its event, never as a raw key.
const usageResourceOf = (k) => USAGE_RESOURCES.find(r => r.match(k)) || {
  label: (() => { const ev = String(k).split('/')[0].split('.').pop() || 'Other'; return ev.charAt(0).toUpperCase() + ev.slice(1).replace(/_/g, ' '); })(),
  unit: '', qty: u => u,
};
const fmtQty = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: n < 10 ? 2 : n < 1000 ? 1 : 0 });

// Cost by resource — sortable, searchable. Default sort is cost desc.
function BillingByEventTable({ byEvent }) {
  const [query, setQuery] = useState('');
  const rows = useMemo(() => {
    const by = new Map();
    for (const [k, v] of Object.entries(byEvent || {})) {
      const r = usageResourceOf(k);
      const cur = by.get(r.label) || { label: r.label, unit: r.unit, qty: 0, micros: 0 };
      cur.qty += r.qty(Number(v.units) || 0);
      cur.micros += Number(v.micros) || 0;
      by.set(r.label, cur);
    }
    return Array.from(by.values());
  }, [byEvent]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? rows.filter(r => r.label.toLowerCase().includes(q)) : rows;
  }, [rows, query]);
  const { sorted, sort, onSort } = useSorted(filtered, 'micros', 'desc');
  const pg = usePaged(sorted, 10, `${sort.key}:${sort.dir}:${query}`);
  const exportCsv = () => downloadCsv(`cost-by-resource-${csvStamp()}.csv`,
    ['Resource', 'Usage', 'Unit', 'Cost (USD)'],
    sorted.map(r => [r.label, +r.qty.toFixed(4), r.unit, +(r.micros / 1e6).toFixed(6)]));

  // An empty roll-up used to render a header row over an empty body, which reads
  // as a broken table rather than "nothing metered yet".
  const body = byEvent == null
    ? h('table', { className: 'w-full data-table text-[12px] fade-in' }, h('tbody', { className: 'divide-y divide-zinc-900' },
        SkelRows([{ w: 160 }, { w: 120, num: true }, { w: 80, num: true }], 4)))
    : !rows.length
      ? h('div', { className: 'py-8' }, h(EmptyState, {
          art: EaArt.meter(), delay: -1,
          title: 'Nothing metered yet.',
          hint: 'costs appear here once sandboxes run',
        }))
      : !filtered.length
        ? h('div', { className: 'py-8 text-center text-[12px] text-zinc-500' }, 'Nothing matches that search.')
        : h(React.Fragment, null,
            h('div', { className: 'overflow-x-auto -mx-4 sm:-mx-5 border-y border-zinc-900' },
              h('table', { className: 'w-full data-table' },
                h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                  h('tr', null,
                    h(SortTh, { sort, onSort, k: 'label',  label: 'resource' }),
                    h(SortTh, { sort, onSort, k: 'qty',    label: 'usage', align: 'right' }),
                    h(SortTh, { sort, onSort, k: 'micros', label: 'cost',  align: 'right' }),
                  ),
                ),
                h('tbody', { className: 'divide-y divide-zinc-900' },
                  pg.slice.map(r =>
                    h('tr', { key: r.label },
                      h('td', { className: 'text-zinc-200 text-[13px]' }, r.label),
                      h('td', { className: 'text-right tabular-nums text-zinc-400' },
                        fmtQty(r.qty), r.unit && h('span', { className: 'text-zinc-600 ml-1.5' }, r.unit)),
                      h('td', { className: 'text-right tabular-nums text-zinc-300' }, '$', (r.micros / 1e6).toFixed(4)),
                    ),
                  ),
                ),
              ),
            ),
            h(TablePager, { ...pg, noun: 'resource' }),
          );

  return h(BillingCard, {
    title: 'Cost by resource',
    className: 'mb-4',
    actions: rows.length > 0 && h(React.Fragment, null,
      rows.length > 8 && h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Filter…', className: 'w-full sm:w-52' }),
      h('button', { type: 'button', onClick: exportCsv, className: 'btn-secondary' }, 'Export CSV'),
    ),
  }, body);
}

// ── invoices + charges (Billing → Invoices) ────────────────────────
// Two tables, and they answer two different questions on purpose:
//
//   Invoices — the DOCUMENTS. What Stripe issued, what it is worth, and the two
//   links a finance team actually wants (hosted page, PDF).
//   Charges  — the ATTEMPTS, including the ones that FAILED. This is the half the
//   product never had: a declined auto top-up used to surface as a "top-up
//   suspended" banner with no amount, no date and no reason, while the issuer's
//   own decline text sat unread in topup_attempts.
//
// Both are server-paged (GET /v1/billing/invoices, /v1/billing/charges) via the
// shared Pager — these lists grow forever, so client-side slicing of a fetched
// window would quietly stop showing older rows.

const INVOICE_TONE = {
  paid:          'border-emerald-700 text-emerald-400',
  open:          'border-amber-700 text-amber-400',
  draft:         'border-zinc-700 text-zinc-500',
  void:          'border-zinc-700 text-zinc-500',
  uncollectible: 'border-red-800 text-red-400',
};
const CHARGE_TONE = {
  succeeded:          'border-emerald-700 text-emerald-400',
  partially_refunded: 'border-amber-700 text-amber-400',
  refunded:           'border-zinc-700 text-zinc-400',
  disputed:           'border-red-800 text-red-400',
  failed:             'border-red-800 text-red-400',
  requires_action:    'border-amber-700 text-amber-400',
  canceled:           'border-zinc-700 text-zinc-500',
};
const INVOICE_TYPE_LABEL = { purchase: 'Credit purchase', topup: 'Auto top-up', other: 'Other' };
// The statuses GET /v1/billing/invoices?status= accepts, plus "all".
const INVOICE_STATUS_FILTERS = [['', 'All statuses'], ['paid', 'Paid'], ['open', 'Open'], ['draft', 'Draft'], ['void', 'Void'], ['uncollectible', 'Uncollectible']];

// Postgres renders timestamptz as "2026-08-01 20:16:49+05:30" — a space, not a
// 'T'. Chrome tolerates it, Safari returns Invalid Date, so the separator is
// normalised before parsing (the same thing the ledger rows above do). Anything
// unparseable renders as an em dash rather than "Invalid Date".
function invoiceDateOf(x) {
  if (!x) return null;
  const d = new Date(String(x).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}
function fmtInvoiceDate(x) {
  const d = invoiceDateOf(x);
  return d ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
}

// TablePager props for a server-paged list, so every table in Billing pages
// with the same control whether it slices locally or asks the server.
const serverPage = (total, offset, limit, setOffset, setLimit, noun) => ({
  total, size: limit, noun,
  page: Math.floor(offset / limit) + 1,
  pages: Math.max(1, Math.ceil(total / limit)),
  setPage: (p) => setOffset((p - 1) * limit),
  setSize: (n) => { setLimit(n); setOffset(0); },
});

function InvoicesPanel({ api, authedAt }) {
  // Invoices — searchable + server-paged.
  const [invoices, setInvoices] = useState(null);
  const [invMeta, setInvMeta] = useState({ total: 0, has_more: false });
  const [invOffset, setInvOffset] = useState(0);
  const [invLimit, setInvLimit] = useState(10);
  const [query, setQuery] = useState('');
  const q = useDebounced(query, 300);
  const [status, setStatus] = useState('');   // '' = every status
  const [invErr, setInvErr] = useState('');

  // Charges — server-paged, no search: the interesting rows are the recent ones
  // and there is nothing stable to search a failed attempt by.
  const [charges, setCharges] = useState(null);
  const [chMeta, setChMeta] = useState({ total: 0, has_more: false });
  const [chOffset, setChOffset] = useState(0);
  const [chLimit, setChLimit] = useState(10);

  // A new search starts at page 1 — otherwise a narrower result set leaves the
  // pager parked past the end and the table reads as empty.
  useEffect(() => { setInvOffset(0); }, [q, status]);

  useEffect(() => {
    let live = true;
    setInvErr('');
    api.get(`/v1/billing/invoices?limit=${invLimit}&offset=${invOffset}` + (q ? `&q=${encodeURIComponent(q)}` : '') + (status ? `&status=${status}` : ''))
      .then(r => { if (!live) return; setInvoices(r.invoices || []); setInvMeta({ total: r.total || 0, has_more: !!r.has_more }); })
      .catch(() => { if (!live) return; setInvoices([]); setInvErr('Invoices are unavailable right now.'); });
    return () => { live = false; };
  }, [api, authedAt, invLimit, invOffset, q, status]);

  useEffect(() => {
    let live = true;
    api.get(`/v1/billing/charges?limit=${chLimit}&offset=${chOffset}`)
      .then(r => { if (!live) return; setCharges(r.charges || []); setChMeta({ total: r.total || 0, has_more: !!r.has_more }); })
      .catch(() => { if (live) setCharges([]); });
    return () => { live = false; };
  }, [api, authedAt, chLimit, chOffset]);

  const invoiceRows = invoices || [];
  const chargeRows = charges || [];

  return h(React.Fragment, null,
    // ── invoices ──
    h(BillingCard, {
      title: 'Invoices',
      className: 'mb-4',
      actions: h(React.Fragment, null,
        h(PlatinumSelect, {
          'aria-label': 'Filter invoices by status', value: status, onChange: e => setStatus(e.target.value),
          className: 'input text-[12px]', style: { width: 'auto' },
        }, INVOICE_STATUS_FILTERS.map(([v, l]) => h('option', { key: v || 'all', value: v }, l))),
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Search invoices…', className: 'w-full sm:w-64' }),
      ),
    },
      invErr
        ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' }, invErr)
        : invoices == null
          ? h('table', { className: 'w-full data-table text-[12px]' }, h('tbody', { className: 'divide-y divide-zinc-900' },
              SkelRows([{ w: 150 }, { w: 90 }, { w: 90 }, { w: 70, num: true }, { w: 60 }, { w: 100 }], 5)))
          : !invoiceRows.length
            ? h('div', { className: 'py-8' }, h(EmptyState, {
                art: EaArt.receipt(), delay: -2,
                title: q || status ? 'No invoices match.' : 'No invoices yet.',
                hint: q || status ? 'try another status or the invoice number' : 'one is issued each time you add credits',
              }))
            : h(React.Fragment, null,
                h('div', { className: 'overflow-x-auto -mx-4 sm:-mx-5 border-y border-zinc-900' },
                  h('table', { className: 'w-full data-table' },
                    h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                      h('tr', null,
                        h('th', null, 'invoice'),
                        h('th', null, 'date'),
                        h('th', null, 'due'),
                        h('th', { className: 'text-right' }, 'amount'),
                        h('th', null, 'status'),
                        h('th', null, 'type'),
                        h('th', { className: 'text-right' }, ''),
                      ),
                    ),
                    h('tbody', { className: 'divide-y divide-zinc-900' },
                      invoiceRows.map(inv =>
                        h('tr', { key: inv.id },
                          // The number is the customer's handle on the document; the
                          // in_… id is the one support asks for. Show the number, copy the id.
                          h('td', { className: 'font-mono text-zinc-300 text-[12px]' },
                            inv.number ? h(CopyButton, { value: inv.number, label: inv.number }) : h('span', { className: 'text-zinc-600' }, '—')),
                          h('td', { className: 'text-zinc-400 text-[12px] whitespace-nowrap' }, fmtInvoiceDate(inv.issued_at)),
                          h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap' }, fmtInvoiceDate(inv.due_at)),
                          h('td', { className: 'text-right tabular-nums text-zinc-300' },
                            '$', fmtUsd(inv.status === 'paid' ? inv.amount_paid_usd : inv.amount_due_usd)),
                          h('td', null, h('span', { className: 'badge ' + (INVOICE_TONE[inv.status] || 'border-zinc-700 text-zinc-500') }, inv.status)),
                          h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap' }, INVOICE_TYPE_LABEL[inv.type] || 'Other'),
                          h('td', { className: 'text-right whitespace-nowrap' },
                            // rel=noopener on both: these are third-party (Stripe) origins.
                            inv.pdf_url && h('a', {
                              href: inv.pdf_url, target: '_blank', rel: 'noopener noreferrer',
                              className: 'text-[12px] text-zinc-400 hover:text-zinc-100 transition-colors',
                            }, 'PDF'),
                            inv.pdf_url && inv.hosted_url && h('span', { className: 'text-zinc-700 mx-2' }, '·'),
                            inv.hosted_url && h('a', {
                              href: inv.hosted_url, target: '_blank', rel: 'noopener noreferrer',
                              className: 'text-[12px] text-zinc-400 hover:text-zinc-100 transition-colors',
                            }, 'View'),
                            !inv.pdf_url && !inv.hosted_url && h('span', { className: 'text-zinc-700 text-[12px]' }, '—'),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                h(TablePager, serverPage(invMeta.total, invOffset, invLimit, setInvOffset, setInvLimit, 'invoice')),
              ),
    ),

    // ── charges ──
    h(BillingCard, {
      title: 'Charges',
      className: 'mb-4',
    },
      charges == null
        ? h('table', { className: 'w-full data-table text-[12px]' }, h('tbody', { className: 'divide-y divide-zinc-900' },
            SkelRows([{ w: 90 }, { w: 140 }, { w: 70, num: true }, { w: 70 }], 4)))
        : !chargeRows.length
          ? h('div', { className: 'py-8' }, h(EmptyState, {
              art: EaArt.card(), delay: -4,
              title: 'No charges yet.',
              hint: 'card payments appear here as they are attempted',
            }))
          : h(React.Fragment, null,
              h('div', { className: 'overflow-x-auto -mx-4 sm:-mx-5 border-y border-zinc-900' },
                h('table', { className: 'w-full data-table' },
                  h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                    h('tr', null,
                      h('th', null, 'date'),
                      h('th', null, 'description'),
                      h('th', { className: 'text-right' }, 'amount'),
                      h('th', null, 'status'),
                      h('th', { className: 'text-right' }, ''),
                    ),
                  ),
                  h('tbody', { className: 'divide-y divide-zinc-900' },
                    chargeRows.map(ch =>
                      h('tr', { key: ch.id },
                        h('td', {
                          className: 'text-zinc-400 text-[12px] whitespace-nowrap',
                          title: invoiceDateOf(ch.created_at)?.toLocaleString() ?? undefined,
                        }, fmtInvoiceDate(ch.created_at)),
                        h('td', { className: 'text-zinc-300 text-[12px]' },
                          ch.description,
                          // The decline reason, in the issuer's words. This is the whole
                          // point of the table: "card declined (insufficient_funds)" is
                          // actionable, "top-up suspended" is not.
                          ch.failure_message && h('div', { className: 'text-[11px] text-red-400/80 mt-0.5' },
                            ch.failure_message),
                          ch.refunded_usd > 0 && h('div', { className: 'text-[11px] text-zinc-500 mt-0.5' },
                            '$', fmtUsd(ch.refunded_usd), ' refunded'),
                        ),
                        h('td', { className: 'text-right tabular-nums text-zinc-300' }, '$', fmtUsd(ch.amount_usd)),
                        h('td', null, h('span', { className: 'badge ' + (CHARGE_TONE[ch.status] || 'border-zinc-700 text-zinc-500') },
                          String(ch.status).replace(/_/g, ' '))),
                        h('td', { className: 'text-right whitespace-nowrap' },
                          ch.invoice_pdf_url || ch.invoice_hosted_url
                            ? h('a', {
                                href: ch.invoice_pdf_url || ch.invoice_hosted_url, target: '_blank', rel: 'noopener noreferrer',
                                className: 'text-[12px] text-zinc-400 hover:text-zinc-100 transition-colors',
                              }, ch.invoice_number || 'invoice')
                            : h('span', { className: 'text-zinc-700 text-[12px]' }, '—'),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              h(TablePager, serverPage(chMeta.total, chOffset, chLimit, setChOffset, setChLimit, 'charge')),
            ),
    ),
  );
}

// ── webhooks tab ───────────────────────────────────────────────────
// Add-webhook flow — a right Drawer with the endpoint URL, then a one-time
// signing-secret reveal. Standardised on the same Drawer pattern as the API-key
// create (button → side panel, never an inline input + add-button).
// Canonical webhook event catalog — mirrors WEBHOOK_EVENTS in
// apps/api/src/webhookEmitter.ts (keep in sync). Grouped for the picker.
const WEBHOOK_EVENT_GROUPS = [
  { group: 'Sandbox', events: ['sandbox.created', 'sandbox.state_updated', 'sandbox.deleted'] },
  { group: 'Snapshot', events: ['snapshot.created', 'snapshot.removed'] },
  { group: 'Template', events: ['template.state_updated'] },
  { group: 'Org', events: ['org.usage_alert', 'org.usage_limit_reached'] },
];
const ALL_WEBHOOK_EVENTS = WEBHOOK_EVENT_GROUPS.flatMap(g => g.events);

// Create OR edit (pass `webhook` to edit). Full parity with the API: URL, an
// event picker (all vs a specific subset), and an optional custom signing
// secret on create.
function WebhookDrawer({ api, webhook, onClose, onCreated, onSaved }) {
  const editing = !!webhook;
  const initEvents = webhook?.events || ['*'];
  const [url, setUrl] = useState(webhook?.url || '');
  const [allEvents, setAllEvents] = useState(!editing || initEvents.includes('*'));
  const [picked, setPicked] = useState(() => new Set(initEvents.includes('*') ? ALL_WEBHOOK_EVENTS : initEvents));
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [created, setCreated] = useState(null);

  const toggleEvent = (ev) => setPicked(p => { const n = new Set(p); n.has(ev) ? n.delete(ev) : n.add(ev); return n; });
  const validateUrl = (raw) => {
    const v = raw.trim();
    if (!v) return 'URL is required';
    let parsed; try { parsed = new URL(v); } catch { return 'Not a valid URL'; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'Use http:// or https://';
    const host = parsed.hostname;
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
                    host.startsWith('192.168.') || host.startsWith('10.') ||
                    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host);
    if (isLocal) return 'The control plane can’t reach localhost / RFC1918 addresses — use a publicly-routable URL.';
    if (parsed.protocol === 'http:' && location.protocol === 'https:') return 'Refusing http:// from a https:// dashboard. Use https://.';
    return null;
  };
  const eventsPayload = () => allEvents ? ['*'] : Array.from(picked);
  const submit = async () => {
    const issue = validateUrl(url); if (issue) { setErr(issue); return; }
    const events = eventsPayload();
    if (!events.length) { setErr('Pick at least one event, or choose “All events”.'); return; }
    setBusy(true); setErr('');
    try {
      if (editing) {
        await api.patch(`/v1/webhooks/${webhook.id}`, { url: url.trim(), events });
        onSaved?.(); onClose();
      } else {
        const body = { url: url.trim(), events };
        if (secret.trim()) body.secret = secret.trim();
        const r = await api.post('/v1/webhooks', body);
        setCreated({ url: r.url ?? url.trim(), secret: r?.secret_returned_once ?? r?.secret ?? null });
        onCreated?.();
      }
    } catch (e) { setErr(String(e?.message || e)); } finally { setBusy(false); }
  };

  if (created) return h(Drawer, {
    title: 'Webhook added', onClose,
    footer: h('button', { className: 'btn-primary', onClick: onClose }, 'Done'),
  },
    created.secret
      ? h(React.Fragment, null,
          h(Callout, { tone: 'warn', title: 'Signing secret — shown once' },
            'Use this as the HMAC key to verify the x-pt-signature header on deliveries. It can’t be shown again.'),
          h(Field, { label: 'Secret', className: 'mt-5 mb-0' },
            h('div', { className: 'flex items-stretch gap-2' },
              h('code', { className: 'flex-1 frame bg-black text-emerald-300 px-3 py-2 text-[12px] break-all' }, created.secret),
              h(CopyButton, { value: created.secret, label: 'copy' }))))
      : h('div', { className: 'text-[13px] text-zinc-400' }, 'Endpoint ', h('code', { className: 'text-zinc-200' }, created.url), ' added.'),
  );

  const eventCheck = (ev) => h('label', { key: ev, className: 'flex items-center gap-2 text-[12.5px] cursor-pointer text-zinc-300 py-0.5' + (allEvents ? ' opacity-40 pointer-events-none' : '') },
    h('input', { type: 'checkbox', className: 'accent-brand-500', checked: allEvents || picked.has(ev), onChange: () => toggleEvent(ev) }),
    h('span', { className: 'font-mono' }, ev));

  return h(Drawer, {
    title: editing ? 'Edit webhook' : 'New webhook', onClose,
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Cancel'),
      h('button', { className: 'btn-primary', onClick: submit, disabled: !url.trim() || busy }, h(BusyLabel, { busy, working: editing ? 'Saving…' : 'Adding…', idle: editing ? 'Save' : 'Add webhook' }))),
  },
    h(Field, { label: 'Endpoint URL', hint: 'We POST signed events here. Must be publicly reachable over https.' },
      h('input', { className: 'input w-full', value: url, autoFocus: true, placeholder: 'https://your.app/webhooks/platinum',
        onChange: e => setUrl(e.target.value) })),

    // ── event selection ──
    h('div', { className: 'mt-5' },
      h('div', { className: 'label mb-2' }, 'events'),
      h('label', { className: 'flex items-center gap-2 text-[13px] cursor-pointer text-zinc-200 mb-2' },
        h('input', { type: 'checkbox', className: 'accent-brand-500', checked: allEvents, onChange: e => setAllEvents(e.target.checked) }),
        h('span', null, 'All events'), h('span', { className: 'text-zinc-600 font-mono text-[11px]' }, '*')),
      h('div', { className: 'frame p-3 grid sm:grid-cols-2 gap-x-6 gap-y-1' },
        ...WEBHOOK_EVENT_GROUPS.map(g => h('div', { key: g.group },
          h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1' }, g.group),
          ...g.events.map(eventCheck))),
      ),
    ),

    // ── optional custom secret (create only) ──
    !editing && h('div', { className: 'mt-5' },
      h('button', { type: 'button', onClick: () => setShowSecret(s => !s), className: 'text-[12px] text-zinc-500 hover:text-zinc-300 flex items-center gap-1.5' },
        h('span', { className: 'inline-block transition-transform ' + (showSecret ? 'rotate-90' : '') }, '▸'),
        'Custom signing secret'),
      showSecret && h(React.Fragment, null,
        h('input', { className: 'input w-full mt-2 font-mono text-[12px]', value: secret, placeholder: 'leave blank to auto-generate (≥16 chars)',
          onChange: e => setSecret(e.target.value) }),
        h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, 'The HMAC key for the x-pt-signature header. Blank → we generate a strong one, shown once.')),
    ),

    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-400 mt-4' }),
  );
}

function Webhooks({ api, authedAt }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [deliveriesFor, setDeliveriesFor] = useState(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editFor, setEditFor] = useState(null);
  const refresh = () => api.get('/v1/webhooks').then(setRows).catch(e => setErr(String(e?.message || e)));
  useEffect(() => { setRows(null); refresh(); }, [api, authedAt]);
  const del = async (id) => {
    if (!await confirm({ title: 'Delete webhook?', body: 'Any in-flight events stop firing. Retry queue is dropped.', confirmLabel: 'Delete', danger: true })) return;
    try { await api.del(`/v1/webhooks/${id}`); refresh(); } catch (e) { setErr(String(e?.message || e)); }
  };
  // Fire a synthetic `ping` through the real delivery path, then open the
  // deliveries panel so the user can watch it land (or fail). The single way to
  // verify an endpoint end-to-end without waiting for a real lifecycle event.
  const sendTest = async (w) => {
    setErr('');
    try { await api.post(`/v1/webhooks/${w.id}/test`, {}); toast.success('test event sent'); setDeliveriesFor(w); }
    catch (e) { setErr(String(e?.message || e)); }
  };
  // Pause / resume: flips the `enabled` flag. A paused hook receives no events
  // and its in-flight retries dead-letter.
  const toggle = async (w) => {
    setErr('');
    const enabled = w.enabled === false;   // currently paused → resume; else pause
    try { await api.patch(`/v1/webhooks/${w.id}`, { enabled }); refresh(); }
    catch (e) { setErr(String(e?.message || e)); }
  };
  const { sorted, sort, onSort } = useSorted(rows || []);
  return h(React.Fragment, null,
    h('div', { className: 'flex items-center justify-end gap-4 mb-4' },
      h('button', { className: 'btn-primary shrink-0', onClick: () => setDrawerOpen(true) }, '+ New webhook'),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),
    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h(SortTh, { sort, onSort, k: 'url',                                  label: 'url' }),
            h(SortTh, { sort, onSort, k: (w) => (w.events || ['*']).join(', '), label: 'events' }),
            h(SortTh, { sort, onSort, k: (w) => w.enabled === false ? 1 : 0,    label: 'status' }),
            h(SortTh, { sort, onSort, k: (w) => w.createdAt || w.created_at,    label: 'created' }),
            h('th',   { className: 'text-right' }, ''),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          rows == null
            ? SkelRows([{ w: 250, cls: 'font-mono' }, { w: 150 }, { type: 'badge' }, { w: 100 }, { type: 'btns', n: 4, cls: 'text-right' }], 6)
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 5, className: 'py-10 text-center' },
                  h(EmptyState, {
                    art: EaArt.radar(), delay: -1.8,
                    title: 'No webhooks yet.',
                    hint: 'add an endpoint to get events',
                  }),
                ))
              : sorted.map(w =>
                h('tr', { key: w.id, className: w.enabled === false ? 'opacity-60' : '' },
                  h('td', { className: 'text-zinc-200 text-[13px] font-mono' }, w.url),
                  h('td', { className: 'text-zinc-400 text-[13px]' }, (w.events || ['*']).join(', ')),
                  h('td', null, h('span', {
                    className: 'badge ' + (w.enabled === false ? 'border-zinc-700 text-zinc-500' : 'border-emerald-700 text-emerald-400'),
                  }, w.enabled === false ? 'paused' : 'active')),
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(w.created_at || w.createdAt)),
                  h('td', { className: 'text-right whitespace-nowrap' },
                    h('button', { onClick: () => sendTest(w), className: 'btn-ghost text-[12px] mr-1' }, 'send test'),
                    h('button', { onClick: () => setDeliveriesFor(w), className: 'btn-ghost text-[12px] mr-1' }, 'deliveries'),
                    h('button', { onClick: () => setEditFor(w), className: 'btn-ghost text-[12px] mr-1' }, 'edit'),
                    h('button', { onClick: () => toggle(w), className: 'btn-ghost text-[12px] mr-1' }, w.enabled === false ? 'resume' : 'pause'),
                    h('button', { onClick: () => del(w.id), className: 'btn-ghost danger' }, 'delete'),
                  ),
                ),
              ),
        ),
      ),
    ),
    deliveriesFor && h(DeliveriesModal, { api, webhook: deliveriesFor, onClose: () => setDeliveriesFor(null) }),
    drawerOpen && h(WebhookDrawer, { api, onClose: () => setDrawerOpen(false), onCreated: refresh }),
    editFor && h(WebhookDrawer, { api, webhook: editFor, onClose: () => setEditFor(null), onSaved: refresh }),
  );
}

// Webhook deliveries modal — surface what GET /v1/webhooks/:id/deliveries
// returns. Lets the user actually see WHY their endpoint isn't getting hit
// (4xx, timeout, DNS) instead of guessing. Manual retry button on
// failed/dead_letter rows hits POST /:id/deliveries/:dlvId/retry.
function DeliveriesModal({ api, webhook, onClose }) {
  const [rows, setRows] = useState(null);
  const [filter, setFilter] = useState('');
  const [err, setErr] = useState('');
  const refresh = useCallback(async () => {
    try { const r = await api.get(`/v1/webhooks/${webhook.id}/deliveries${filter ? `?status=${filter}` : ''}`);
          setRows(r.rows || []); setErr('');
    } catch (e) { setErr(String(e?.message || e)); }
  }, [api, webhook.id, filter]);
  useEffect(() => { refresh(); }, [refresh]);
  // Poll every 5 s so users see retries land without manual refresh.
  usePolling(refresh, 5000, [refresh]);
  const retry = async (dlvId) => {
    try { await api.post(`/v1/webhooks/${webhook.id}/deliveries/${dlvId}/retry`, {}); toast.success('queued for retry'); await refresh(); }
    catch { /* toasted */ }
  };
  const colour = (s) =>
    s === 'success'     ? 'border-emerald-700 text-emerald-400'
  : s === 'failed'      ? 'border-amber-700  text-amber-400'
  : s === 'dead_letter' ? 'border-red-700    text-red-400'
  :                       'border-zinc-700   text-zinc-400';
  return h(Drawer, { title: `Deliveries · ${webhook.url}`, onClose, width: '720px' },
    err && h('div', { className: 'text-red-400 text-[12px] mb-2' }, err),
    h('div', { className: 'flex items-center gap-2 mb-3 text-[12px]' },
      h('span', { className: 'text-zinc-500' }, 'filter:'),
      ...['', 'success', 'failed', 'dead_letter', 'pending'].map(s =>
        h('button', { key: s || 'all',
          onClick: () => setFilter(s),
          className: 'btn-ghost text-[11px] ' + (filter === s ? 'border-brand-700 text-brand-400' : ''),
        }, s || 'all')),
    ),
    rows == null ? h('table', { className: 'w-full data-table text-[12px] fade-in' },
        h('tbody', { className: 'divide-y divide-zinc-900' },
          SkelRows([{ w: 100 }, { w: 90 }, { type: 'badge' }, { w: 40, num: true }, { w: 40, num: true }, { w: 200 }], 8)))
      : rows.length === 0 ? h('div', { className: 'text-zinc-500 text-[12px] text-center py-6' }, 'no deliveries')
      : h('table', { className: 'w-full data-table text-[12px]' },
          h('thead', { className: 'text-zinc-500' },
            h('tr', null, h('th', null, 'when'), h('th', null, 'event'), h('th', null, 'status'),
              h('th', null, 'attempt'), h('th', null, 'http'), h('th', null, 'detail'),
              h('th', { className: 'text-right' }, ''))),
          h('tbody', { className: 'divide-y divide-zinc-900' }, rows.map(d =>
            h('tr', { key: d.id },
              h('td', { className: 'text-zinc-500 whitespace-nowrap' }, fmtDate(d.created_at || d.createdAt)),
              h('td', { className: 'text-zinc-300 font-mono' }, d.event),
              h('td', null, h('span', { className: 'badge ' + colour(d.status) }, d.status)),
              h('td', { className: 'text-zinc-400 tabular-nums' }, (d.attempt ?? 0) + 1),
              h('td', { className: 'text-zinc-400 tabular-nums' }, d.response_code ?? '—'),
              h('td', { className: 'text-zinc-500 max-w-[300px] truncate' }, d.error_message || (d.response_body_sample ?? '').slice(0, 120) || '—'),
              h('td', { className: 'text-right whitespace-nowrap' },
                (d.status === 'failed' || d.status === 'dead_letter') &&
                  h('button', { onClick: () => retry(d.id), className: 'btn-ghost text-[11px]' }, 'retry now'),
              ),
            ),
          )),
        ),
  );
}

// ── cluster tab (admin only) ───────────────────────────────────────
// Host fleet management. Mints bootstrap tokens an operator pastes onto a
// fresh Ubuntu bare-metal box; that box self-registers and shows up here
// within ~5 s. Replaces the old "ssh in, paste ADMIN_TOKEN, hand-edit
// systemd unit" dance.
function Cluster({ api, me, authedAt }) {
  const [hosts, setHosts]     = useState(null);
  const [tokens, setTokens]   = useState(null);
  const [spend, setSpend]     = useState(null);
  const [err, setErr]         = useState('');
  const [addOpen, setAddOpen] = useState(false);
  // Per-host "editing pricing" state — keyed by host id, holds the in-flight
  // form values. null = read-only display. Saves via PATCH then refresh.
  const [editPrice, setEditPrice] = useState({});
  const refresh = useCallback(async () => {
    try {
      const [h, t, s] = await Promise.all([
        api.get('/v1/admin/hosts'),
        api.get('/v1/admin/hosts/bootstrap-tokens'),
        api.get('/v1/admin/spend').catch(() => null),
      ]);
      setHosts(h); setTokens(t); setSpend(s); setErr('');
    } catch (e) { setErr(String(e?.message || e)); }
  }, [api]);
  const savePrice = async (id) => {
    const e = editPrice[id]; if (!e) return;
    try {
      // $/h → cents. Empty SKU is allowed (clears it).
      const cents = Math.round(parseFloat(e.usdPerHour || '0') * 100);
      await api.patch(`/v1/admin/hosts/${id}/pricing`, {
        pricePerHourCents: Math.max(0, cents),
        providerSku: e.sku ?? '',
        ...(e.reset ? { resetLifetime: true } : {}),
      });
      toast.success('pricing updated');
      setEditPrice(p => { const n = { ...p }; delete n[id]; return n; });
      refresh();
    } catch {/* toasted */}
  };
  useEffect(() => { setHosts(null); setTokens(null); refresh(); }, [api, authedAt, refresh]);
  usePolling(refresh, 5000, [refresh]);

  const setState = async (id, state) => {
    try { await api.post(`/v1/admin/hosts/${id}/state`, { state }); toast.success(`${id.slice(0,16)} → ${state}`); refresh(); }
    catch { /* toasted */ }
  };
  const delHost = async (id, sandboxCount) => {
    if (sandboxCount > 0) { toast.error(`drain + delete ${sandboxCount} sandbox(es) first`); return; }
    if (!await confirm({
      title: 'Remove host from registry?',
      body: `${id}\n\nUnderlying machine is NOT shut down. Refuses if any sandbox still references it.`,
      confirmLabel: 'Remove', danger: true,
    })) return;
    try { await api.del(`/v1/admin/hosts/${id}`); toast.success('removed'); refresh(); }
    catch { /* toasted */ }
  };
  const delTok = async (id) => {
    if (!await confirm({
      title: 'Revoke bootstrap token?',
      body: 'Unused tokens become unusable. Already-used ones (host already registered) are unaffected.',
      confirmLabel: 'Revoke', danger: true,
    })) return;
    try { await api.del(`/v1/admin/hosts/bootstrap-tokens/${id}`); refresh(); }
    catch { /* toasted */ }
  };

  const hostState = (s) =>
    s === 'ready'       ? 'border-emerald-700 text-emerald-400'
  : s === 'draining'    ? 'border-amber-700  text-amber-400'
  : s === 'quarantined' ? 'border-red-700    text-red-400'
  :                       'border-zinc-700   text-zinc-400';

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center justify-between mb-4' },
      h('div', { className: 'text-[12px] text-zinc-500 max-w-[60%]' },
        'Cluster operator view. ',
        h('b', { className: 'text-zinc-300' }, 'Add host'),
        ' mints a one-time bootstrap token + an install command — paste it on a fresh Ubuntu 24.04 bare-metal box with /dev/kvm and the host joins automatically.'),
      h('button', { onClick: () => setAddOpen(true), className: 'btn-primary text-[12px]' }, '+ add host'),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    // ── Fleet spend summary ─────────────────────────────────────────────
    // One glance answer to "how much is this fleet costing me right now".
    // Pulled from /v1/admin/spend, which the billing sampler updates every 60 s.
    spend && h('div', { className: 'frame px-4 py-3 mb-6 grid grid-cols-3 gap-6 text-[12px]' },
      h('div', null,
        h('div', { className: 'text-zinc-500 text-[10px] uppercase tracking-wider' }, 'Lifetime spend'),
        h('div', { className: 'text-zinc-100 text-[20px] tabular-nums font-semibold' }, '$', (spend.total_lifetime_usd ?? 0).toFixed(2)),
        h('div', { className: 'text-zinc-600 text-[10px]' }, 'cumulative since each host first joined'),
      ),
      h('div', null,
        h('div', { className: 'text-zinc-500 text-[10px] uppercase tracking-wider' }, 'Current burn rate'),
        h('div', { className: 'text-amber-300 text-[20px] tabular-nums font-semibold' }, '$', (spend.current_burn_rate_usd_per_hour ?? 0).toFixed(2), '/h'),
        h('div', { className: 'text-zinc-600 text-[10px]' }, '$', (spend.current_burn_rate_usd_per_day ?? 0).toFixed(2), '/day across ready hosts'),
      ),
      h('div', null,
        h('div', { className: 'text-zinc-500 text-[10px] uppercase tracking-wider' }, 'Hosts billing'),
        h('div', { className: 'text-zinc-100 text-[20px] tabular-nums font-semibold' },
          (spend.hosts || []).filter(x => x.price_per_hour_usd > 0).length,
          ' of ', (spend.hosts || []).length),
        h('div', { className: 'text-zinc-600 text-[10px]' }, 'hosts with $/h set · others billed as on-prem'),
      ),
    ),

    h('div', { className: 'text-[12px] text-zinc-500 mb-2' }, 'Hosts'),
    h('div', { className: 'frame overflow-x-auto mb-6' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', null, 'id'), h('th', null, 'state'), h('th', null, 'region/zone'),
            h('th', null, 'public ip'), h('th', null, 'capacity'), h('th', null, 'allocated'),
            h('th', null, 'actual cpu'), h('th', null, 'compute'),
            h('th', null, 'pricing · spend'),
            h('th', null, 'last hb'),
            h('th', { className: 'text-right' }, 'actions'),
          )),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          hosts == null ? SkelRows([{ w: 180, cls: 'font-mono' }, { type: 'badge' }, { w: 100 }, { w: 140 }, { w: 130, num: true }, { w: 130, num: true }, { w: 100, num: true }, { w: 50, num: true }, { w: 80, num: true }, { w: 80 }, { type: 'btns', n: 2, cls: 'text-right' }], 8)
          : hosts.length === 0 ? h('tr', null, h('td', { colSpan: 11, className: 'py-12 text-center text-zinc-500' },
              h('div', { className: 'mb-2 text-zinc-400' }, 'No hosts in this cluster yet.'),
              h('div', { className: 'text-[12px]' }, 'Click + add host to mint a bootstrap token + installer.')))
          : hosts.map(host => h('tr', { key: host.id },
              h('td', { className: 'text-zinc-300 text-[12px] font-mono' }, host.id),
              h('td', null, h('span', { className: 'badge ' + hostState(host.state) }, host.state)),
              h('td', { className: 'text-zinc-400 text-[12px]' }, host.region, ' / ', host.zone),
              h('td', { className: 'text-zinc-400 text-[12px] font-mono' }, host.publicIp ?? host.public_ip),
              h('td', { className: 'text-zinc-400 text-[12px] tabular-nums' },
                (host.cpuTotal ?? host.cpu_total), 'c · ',
                ((host.ramTotalMb ?? host.ram_total_mb) / 1024).toFixed(0), 'G · ',
                (host.diskTotalGb ?? host.disk_total_gb), 'G',
                (host.gpuTotal ?? host.gpu_total) > 0 ? ` · ${host.gpuTotal ?? host.gpu_total} GPU` : ''),
              h('td', { className: 'text-zinc-500 text-[12px] tabular-nums' },
                (host.cpuAllocated ?? host.cpu_allocated), 'c · ',
                ((host.ramAllocatedMb ?? host.ram_allocated_mb) / 1024).toFixed(0), 'G · ',
                (host.diskAllocatedGb ?? host.disk_allocated_gb), 'G'),
              // Actual host CPU% + load1 from host-agent heartbeat (metadata.cpu_used_pct, .load1).
              // Distinguishes "tickets sold" (allocated col) from "passengers flying". Color-coded:
              // red if past the scheduler-refuse threshold (default 85%, env PT_HOST_CPU_REFUSE_PCT).
              h('td', { className: 'text-[12px] tabular-nums' }, (() => {
                const pct = host.metadata?.cpu_used_pct;
                const l1  = host.metadata?.load1;
                if (pct == null) return h('span', { className: 'text-zinc-600' }, '—');
                const cls = pct >= 85 ? 'text-red-400' : pct >= 70 ? 'text-amber-400' : 'text-emerald-400';
                return h('span', null,
                  h('span', { className: cls }, pct.toFixed(0), '%'),
                  l1 != null && h('span', { className: 'text-zinc-600 ml-1' }, '· ld ', l1.toFixed(1)),
                );
              })()),
              h('td', { className: 'text-zinc-500 text-[12px] tabular-nums' }, host.sandbox_count ?? '—'),
              // ── Pricing + spend column (admin editable) ─────────────
              h('td', { className: 'text-[12px] whitespace-nowrap' }, (() => {
                const pphCents = host.pricePerHourCents ?? host.price_per_hour_cents ?? 0;
                const lifetime = (host.lifetimeCostCents ?? host.lifetime_cost_cents ?? 0) / 100;
                const sku      = host.providerSku ?? host.provider_sku ?? '';
                const isEditing = !!editPrice[host.id];
                if (isEditing) {
                  const e = editPrice[host.id];
                  return h('div', { className: 'flex flex-col gap-1' },
                    h('div', { className: 'flex items-center gap-1' },
                      h('span', { className: 'text-zinc-600 text-[10px]' }, '$'),
                      h('input', {
                        type: 'number', step: '0.01', min: '0',
                        value: e.usdPerHour, onChange: ev => setEditPrice(p => ({ ...p, [host.id]: { ...p[host.id], usdPerHour: ev.target.value } })),
                        className: 'input w-20 text-right py-0.5', title: 'USD per hour',
                      }),
                      h('span', { className: 'text-zinc-600 text-[10px]' }, '/h'),
                    ),
                    h('input', {
                      type: 'text', placeholder: 'SKU',
                      value: e.sku, onChange: ev => setEditPrice(p => ({ ...p, [host.id]: { ...p[host.id], sku: ev.target.value } })),
                      className: 'input w-32 py-0.5 text-[11px]',
                    }),
                    h('label', { className: 'flex items-center gap-1 text-[10px] text-zinc-500' },
                      h('input', { type: 'checkbox', checked: !!e.reset, onChange: ev => setEditPrice(p => ({ ...p, [host.id]: { ...p[host.id], reset: ev.target.checked } })) }),
                      'reset lifetime'),
                    h('div', { className: 'flex gap-1' },
                      h('button', { className: 'btn-primary text-[10px] px-2 py-0.5', onClick: () => savePrice(host.id) }, 'save'),
                      h('button', { className: 'btn-ghost text-[10px] px-2 py-0.5',
                        onClick: () => setEditPrice(p => { const n = { ...p }; delete n[host.id]; return n; }) }, 'cancel'),
                    ),
                  );
                }
                return h('div', { className: 'flex flex-col leading-tight cursor-pointer hover:bg-zinc-900/30 -mx-2 px-2 py-0.5 rounded',
                  onClick: () => setEditPrice(p => ({ ...p, [host.id]: { usdPerHour: (pphCents/100).toString(), sku, reset: false } })),
                  title: 'click to edit pricing'
                },
                  pphCents > 0
                    ? h('span', { className: 'text-emerald-400 tabular-nums' }, '$', (pphCents/100).toFixed(2), '/h')
                    : h('span', { className: 'text-zinc-600' }, 'on-prem · $0'),
                  sku && h('span', { className: 'text-zinc-500 text-[10px]' }, sku),
                  pphCents > 0 && h('span', { className: 'text-zinc-500 text-[10px]' }, 'spent $', lifetime.toFixed(2)),
                );
              })()),
              h('td', { className: 'text-zinc-500 text-[12px]' },
                (host.hb_age_s == null) ? '—' :
                host.hb_age_s < 60  ? h('span', { className: 'text-emerald-400' }, host.hb_age_s, 's ago') :
                host.hb_age_s < 300 ? h('span', { className: 'text-amber-400'  }, host.hb_age_s, 's ago') :
                                       h('span', { className: 'text-red-400'    }, Math.floor(host.hb_age_s/60), 'm ago')),
              h('td', { className: 'text-right whitespace-nowrap' },
                host.state !== 'ready'       && h('button', { onClick: () => setState(host.id, 'ready'),       className: 'btn-ghost text-[11px] mr-1' }, 'ready'),
                host.state !== 'draining'    && h('button', { onClick: () => setState(host.id, 'draining'),    className: 'btn-ghost text-[11px] mr-1' }, 'drain'),
                host.state !== 'quarantined' && h('button', { onClick: () => setState(host.id, 'quarantined'), className: 'btn-ghost text-[11px] mr-1' }, 'quarantine'),
                h('button', { onClick: () => delHost(host.id, host.sandbox_count ?? 0), className: 'btn-ghost text-[11px] text-red-400' }, 'remove'),
              ),
            )),
        ),
      ),
    ),

    h('div', { className: 'text-[12px] text-zinc-500 mb-2' },
      'Active bootstrap tokens · ',
      h('span', { className: 'text-zinc-600' }, 'single-use · expire 1 h by default')),
    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', null, 'id'), h('th', null, 'label'), h('th', null, 'region'),
            h('th', null, 'expires'), h('th', null, 'status'),
            h('th', { className: 'text-right' }, 'actions'),
          )),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          tokens == null ? SkelRows([{ w: 200, cls: 'font-mono' }, { w: 100 }, { w: 80 }, { w: 80 }, { type: 'badge' }, { type: 'btns', n: 1, cls: 'text-right' }], 5)
          : tokens.length === 0 ? h('tr', null, h('td', { colSpan: 6, className: 'py-6 text-center text-zinc-500 text-[12px]' }, 'no active tokens'))
          : tokens.map(t => {
              const expired = new Date(t.expiresAt) < new Date();
              const used = !!t.usedAt;
              return h('tr', { key: t.id },
                h('td', { className: 'text-zinc-400 text-[12px] font-mono' }, t.id),
                h('td', { className: 'text-zinc-300 text-[12px]' }, t.label ?? '—'),
                h('td', { className: 'text-zinc-500 text-[12px]' }, t.region ?? '—'),
                h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap' }, fmtLedgerWhen(t.expiresAt)),
                h('td', null,
                  used     ? h('span', { className: 'badge border-emerald-700 text-emerald-400' }, 'used → ' + (t.usedByHostId ?? '?').slice(0,16)) :
                  expired  ? h('span', { className: 'badge border-zinc-700 text-zinc-500' }, 'expired') :
                             h('span', { className: 'badge border-amber-700 text-amber-400' }, 'pending')),
                h('td', { className: 'text-right' },
                  !used && h('button', { onClick: () => delTok(t.id), className: 'btn-ghost text-[11px] text-red-400' }, 'revoke'),
                ),
              );
            }),
        ),
      ),
    ),

    addOpen && h(AddHostModal, { api, onClose: () => setAddOpen(false), onMinted: () => { setAddOpen(false); refresh(); } }),
  );
}

// Mint a bootstrap token + show the copy-pasteable install command. The
// token is shown ONCE — closing the modal forfeits it (caller can mint
// another). Parallels the API-key panel's UX.
function AddHostModal({ api, onClose, onMinted }) {
  const [label, setLabel]   = useState('');
  const [region, setRegion] = useState('');
  const [ttl, setTtl]       = useState(3600);
  const [busy, setBusy]     = useState(false);
  const [minted, setMinted] = useState(null);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await api.post('/v1/admin/hosts/bootstrap-tokens', {
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(region.trim() ? { region: region.trim() } : {}),
        ttl_seconds: Number(ttl),
      });
      setMinted(r);
    } catch { /* toasted */ } finally { setBusy(false); }
  };
  const copy = (s) => navigator.clipboard?.writeText(s).then(() => toast.success('copied'));
  return h(Drawer, { title: minted ? 'Bootstrap token minted' : 'Add host', onClose: () => { if (minted) onMinted(); else onClose(); }, width: '640px' },
    !minted ? h(React.Fragment, null,
      h('div', { className: 'text-[12px] text-zinc-500 mb-3' },
        'Mint a one-time token. Run the install command shown next on a fresh Ubuntu 24.04 bare-metal box with /dev/kvm. The host joins the cluster within seconds.'),
      h('div', { className: 'label' }, 'label (optional, for the dashboard)'),
      h('input', { value: label, onChange: e => setLabel(e.target.value), placeholder: 'e.g. us-east-1 expansion', className: 'input mb-3' }),
      h('div', { className: 'label' }, 'region hint (optional)'),
      h('input', { value: region, onChange: e => setRegion(e.target.value), placeholder: 'e.g. eu-west', className: 'input mb-3' }),
      h('div', { className: 'label' }, 'token lifetime (seconds, max 24 h)'),
      h('input', { type: 'number', min: 60, max: 86400, value: ttl, onChange: e => setTtl(e.target.value), className: 'input mb-4' }),
      h('div', { className: 'flex justify-end gap-2' },
        h('button', { onClick: onClose, className: 'btn-ghost' }, 'cancel'),
        h('button', { onClick: submit, disabled: busy, className: 'btn-primary' }, busy ? 'minting…' : 'mint token'),
      ),
    ) : h(React.Fragment, null,
      h('div', { className: 'frame border-amber-900/60 bg-amber-950/20 text-amber-300 text-[12px] px-3 py-2 mb-3' },
        '⚠ Copy this now — the plaintext token is shown ONCE. Closing the modal forfeits it.'),
      h('div', { className: 'label' }, 'install command — run this on the new host as root'),
      h('div', { className: 'relative mb-3' },
        h('textarea', { readOnly: true, value: minted.install_command, className: 'input font-mono text-[11px]', style: { height: 90, resize: 'none' }, onClick: e => e.target.select() }),
        h('button', { onClick: () => copy(minted.install_command), className: 'absolute top-2 right-2 btn-ghost text-[11px]' }, 'copy'),
      ),
      h('div', { className: 'text-[12px] text-zinc-500 mb-3' },
        'Bootstrap token: ', h('code', { className: 'font-mono text-zinc-300' }, minted.token_returned_once), ' · ',
        'expires ', fmtLedgerWhen(minted.expires_at), '. ',
        'The installer clones the repo, runs ', h('code', null, 'infra/01-bootstrap.sh'), ' + ', h('code', null, '03-network.sh'), ' + ', h('code', null, 'ch/install.sh'), ', builds the host-agent, writes ', h('code', null, '/etc/platinum/host.env'), ', and starts systemd.'),
      h('div', { className: 'flex justify-end gap-2' },
        h('button', { onClick: onMinted, className: 'btn-primary' }, 'done'),
      ),
    ),
  );
}

// ── account tab ────────────────────────────────────────────────────
// Downscale a chosen image File to a centered square <=256px data: URL via an
// offscreen canvas, so avatars upload as ~10–30 KB strings (the API caps the
// stored value at ~190 KB). Cropping to a centered square first stops non-square
// photos from distorting. PNG sources keep their alpha; everything else encodes
// as JPEG (far smaller for photos, which dominate avatars). Returns the data URL.
async function fileToAvatarDataUrl(file, box = 256) {
  // createImageBitmap handles EXIF-orientation + decodes off the main thread on
  // modern browsers; fall back to an <img> for the rare engine without it.
  let drawable, imgW, imgH;
  try {
    const bmp = await createImageBitmap(file);
    drawable = bmp; imgW = bmp.width; imgH = bmp.height;
  } catch {
    drawable = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('could not decode image'));
      im.src = URL.createObjectURL(file);
    });
    imgW = drawable.naturalWidth; imgH = drawable.naturalHeight;
  }
  if (!imgW || !imgH) throw new Error('could not read image dimensions');
  const side = Math.min(imgW, imgH);
  const sx = (imgW - side) / 2, sy = (imgH - side) / 2;
  const canvas = document.createElement('canvas');
  canvas.width = box; canvas.height = box;
  const ctx = canvas.getContext('2d');
  // JPEG has no alpha channel — paint the avatar tile colour first so a
  // transparent PNG doesn't get a black background once re-encoded.
  ctx.fillStyle = '#27272a';
  ctx.fillRect(0, 0, box, box);
  ctx.drawImage(drawable, sx, sy, side, side, 0, 0, box, box);
  // ALWAYS JPEG: a 256px JPEG is ~10–25 KB whatever the source was, so a
  // detailed PNG screenshot can't blow past the API's ~190 KB cap (re-encoding
  // such a screenshot as PNG could, which 413'd the upload).
  return canvas.toDataURL('image/jpeg', 0.85);
}

// ApiKeys — the "Developers / connect" surface. Holds the read-only connection
// info (PT_API_URL + compute-unit URL pattern) and the per-org API key
// minting/listing/revoking. Pulled out of Account so personal settings and
// developer credentials don't share one crowded scroll. All logic/JSX is the
// original Account code, moved verbatim.
// Row-click detail drawer for a single audit event — the full, untruncated
// record the lean table can't show: complete actor / key / resource ids, exact
// timestamp, and the raw metadata JSON. Every id has a copy button. Read-only
// (no footer): the audit log is a ledger, nothing here is editable.
// A kv-style row for a credential-adjacent identifier (the API-key id): masked
// by default (prefix + last 4) so it doesn't sit in plaintext on a shared/demoed
// screen, with a click-to-reveal eye and the usual copy button (copy always
// yields the full value). Not a secret — key ids can't authenticate, the token
// is hashed — but masking keeps the audit safe to screen-share.
function MaskedKv({ label, value }) {
  const [shown, setShown] = useState(false);
  if (!value) return null;
  const s = String(value);
  const masked = s.length <= 10 ? s : s.slice(0, 4) + '••••••••' + s.slice(-4);
  const eye = shown
    ? h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z' }), h('circle', { cx: 12, cy: 12, r: 3 }))
    : h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68' }),
        h('path', { d: 'M6.6 6.6A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6' }),
        h('path', { d: 'M2 2l20 20' }));
  return h('div', { className: 'flex items-center justify-between gap-4 py-2 text-[12.5px] border-b border-zinc-900/70' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end font-mono text-zinc-300 text-[12px]' },
      h('span', { className: 'truncate' }, shown ? s : masked),
      h('button', {
        onClick: (e) => { e.stopPropagation(); setShown(v => !v); },
        title: shown ? 'hide' : 'reveal', 'aria-label': shown ? 'hide' : 'reveal',
        className: 'shrink-0 ml-2 text-zinc-600 hover:text-zinc-200',
      }, eye),
      h(CopyBtn, { value: s }),
    ),
  );
}

function AuditDetail({ r, onClose }) {
  if (!r) return null;
  const status = r.status || 'ok';
  const tone = status === 'ok' ? 'b-run' : status === 'denied' ? 'b-arch' : 'b-err';
  const actorLabel = r.actorEmail || r.actorName
    || ({ api_key: 'API key', admin_token: 'Platform admin', system: 'System' })[r.actorType]
    || '—';
  const impersonated = r.metadata && r.metadata.impersonated_by;
  const meta = r.metadata && Object.keys(r.metadata).length ? r.metadata : null;
  const metaText = meta ? JSON.stringify(meta, null, 2) : '';
  const when = (() => { try { return new Date(r.createdAt).toLocaleString(); } catch { return r.createdAt; } })();

  const copyBtn = (val) => val ? h(CopyBtn, { value: val }) : null;
  // Skip empty rows (keeps the panel tight) unless `always` — some fields read
  // better shown as an explicit '—' than silently dropped.
  const kv = (label, val, opts) =>
    (val == null || val === '') && !(opts && opts.always) ? null
      : h('div', { key: label, className: 'flex items-center justify-between gap-4 py-2 text-[12.5px] border-b border-zinc-900/70' },
          h('span', { className: 'text-zinc-500 shrink-0' }, label),
          h('span', { className: 'flex items-center min-w-0 justify-end ' + ((opts && opts.mono) ? 'font-mono text-zinc-300 text-[12px]' : 'text-zinc-200') },
            h('span', { className: 'truncate' }, val), (opts && opts.copy) ? copyBtn(opts.copy) : null),
        );
  const heading = (t) => h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1 mt-5 first:mt-0' }, t);

  return h(Drawer, {
    title: r.action,
    subtitle: fmtDate(r.createdAt) + ' · ' + when,
    onClose,
    width: 'min(560px, 94vw)',
  },
    h('div', { className: 'flex items-center gap-2 mb-5' },
      h('span', { className: 'badge ' + tone }, status),
      r.source ? h('span', { className: 'text-[12px] text-zinc-500' }, 'via ' + r.source) : null,
      impersonated ? h('span', { className: 'badge b-arch', title: 'performed by a platform admin impersonating this user' }, 'impersonated') : null,
    ),

    heading('Event'),
    kv('Action', r.action, { mono: true, copy: r.action }),
    kv('Status', status, { always: true }),
    kv('Source', r.source || '—', { always: true }),
    kv('Time', when, { copy: r.createdAt }),
    kv('Event ID', r.id, { mono: true, copy: r.id }),

    heading('Actor'),
    kv('User', actorLabel, { copy: r.actorEmail }),
    kv('Type', r.actorType || 'user', { always: true }),
    kv('User ID', r.actorUserId, { mono: true, copy: r.actorUserId }),
    h(MaskedKv, { label: 'API key', value: r.apiKeyId }),
    kv('IP', r.ip, { mono: true, copy: r.ip }),

    (r.resourceId || r.resourceType) ? h(React.Fragment, null,
      heading('Resource'),
      kv('Type', r.resourceType, { mono: true }),
      kv('ID', r.resourceId, { mono: true, copy: r.resourceId }),
    ) : null,

    meta ? h('div', null,
      h('div', { className: 'flex items-center justify-between mt-5 mb-1.5' },
        h('span', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'Metadata'),
        h(CopyBtn, { value: metaText }),
      ),
      h('pre', { className: 'frame bg-black text-zinc-300 text-[11.5px] font-mono p-3 overflow-x-auto whitespace-pre leading-relaxed' }, metaText),
    ) : null,
  );
}

// Audit log — org-facing view over GET /v1/audit. Owner/admin only (the
// endpoint 403s members; we gate client-side too so a member sees a plain
// notice, not an error toast + empty table). Server-side pagination via the
// shared Pager; search + status filter map to the endpoint's q/status params.
// Row-click opens <AuditDetail> with the full record.
function AuditLog({ api, me, authedAt }) {
  const canView = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  const [data, setData] = useState({ rows: [], total: 0, has_more: false });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [offset, setOffset] = useState(0);
  const [limit, setLimit]   = useState(50);
  const [queryRaw, setQuery] = useState('');
  const query = useDebounced(queryRaw.trim().toLowerCase(), 300);
  const [status, setStatus] = useState('all');
  const [detail, setDetail] = useState(null);   // row-click detail drawer
  // Reset paging when filters change OR the org switches (authedAt bumps) —
  // otherwise switching to a smaller org leaves a stranded empty page.
  useEffect(() => { setOffset(0); }, [query, status, authedAt]);
  useEffect(() => {
    if (!canView) return;
    let live = true;
    setLoading(true);
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (query) params.set('q', query);
    if (status !== 'all') params.set('status', status);
    api.get(`/v1/audit?${params.toString()}`, { quiet: true })
      .then(r => { if (live) { setData(r); setErr(''); } })
      .catch(e => { if (live) setErr(String(e?.message || e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, authedAt, canView, offset, limit, query, status]);

  if (!canView) {
    return h('div', { className: 'frame bg-zinc-950/40 p-6 text-[13px] text-zinc-500' },
      'The audit log is visible to organization owners and admins only.');
  }

  // NULL-tolerant renderers: rows written before actor/status/source existed
  // (and system-produced rows) have those fields empty by design.
  const actorCell = (r) => {
    const impersonated = r.metadata && r.metadata.impersonated_by;
    const label = r.actorEmail
      || ({ api_key: 'API key', admin_token: 'Platform admin', system: 'System' })[r.actorType]
      || '—';
    return h('span', null, label,
      r.actorType === 'api_key' && r.apiKeyId ? h('span', { className: 'text-zinc-600' }, ' · ' + r.apiKeyId.slice(0, 12) + '…') : null,
      impersonated ? h('span', { className: 'text-amber-500/80', title: 'performed by a platform admin impersonating this user' }, ' (impersonated)') : null,
    );
  };
  const statusBadge = (r) => {
    const v = r.status || 'ok';
    const tone = v === 'ok' ? 'b-run' : v === 'denied' ? 'b-arch' : 'b-err';
    return h('span', { className: 'badge ' + tone }, v);
  };

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center justify-end gap-2 mb-4' },
      h('div', { className: 'flex-1' }),
      h('div', { style: { width: 280 } }, h(SearchInput, { value: queryRaw, onChange: setQuery, placeholder: 'search actions / resources…' })),
      h(PlatinumSelect, {
        'aria-label': 'Filter by status', value: status, onChange: e => setStatus(e.target.value),
        className: 'frame bg-black px-2 py-1.5 text-[13px]',
      }, ['all', 'ok', 'denied', 'error'].map(sv => h('option', { key: sv, value: sv }, sv === 'all' ? 'all statuses' : sv))),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),
    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', { className: 'text-left' }, 'time'),
            h('th', { className: 'text-left' }, 'action'),
            h('th', { className: 'text-left' }, 'user'),
            h('th', { className: 'text-left' }, 'source'),
            h('th', { className: 'text-left' }, 'status'),
            h('th', { className: 'text-left' }, 'resource'),
            h('th', { className: 'text-left' }, 'ip'),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          loading && data.rows.length === 0
            ? SkelRows([{ w: 100 }, { w: 150, cls: 'font-mono' }, { w: 120 }, { w: 80 }, { type: 'badge' }, { w: 160 }, { w: 120 }], 8)
            : data.rows.length === 0
              ? h('tr', null, h('td', { colSpan: 7, className: 'py-12 text-center text-zinc-500' },
                  data.total === 0 && !query && status === 'all' ? 'No audit events yet.' : 'no matches'))
              : data.rows.map(r => h('tr', {
                  key: r.id,
                  onClick: () => setDetail(r),
                  className: 'cursor-pointer hover:bg-zinc-900/40',
                },
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap', title: r.createdAt }, fmtDate(r.createdAt)),
                  h('td', { className: 'text-zinc-200 font-mono text-[13px]' }, r.action),
                  h('td', { className: 'text-zinc-400 text-[13px]' }, actorCell(r)),
                  h('td', { className: 'text-zinc-500 text-[13px]' }, r.source || '—'),
                  h('td', null, statusBadge(r)),
                  h('td', { className: 'text-zinc-500 text-[13px] font-mono max-w-[260px] truncate', title: r.resourceId || '' },
                    r.resourceId ? (r.resourceType ? r.resourceType + ' · ' : '') + r.resourceId : '—'),
                  h('td', { className: 'text-zinc-600 text-[13px] font-mono' }, r.ip || '—'),
                )),
        ),
      ),
    ),
    data.total > 0 && h(Pager, { total: data.total, offset, limit, has_more: data.has_more, onOffset: setOffset, onLimit: setLimit }),

    detail && h(AuditDetail, { r: detail, onClose: () => setDetail(null) }),
  );
}

// Fallback scope resources (mirrors backend SCOPE_RESOURCES). The live list is
// fetched from GET /v1/auth/scopes so the UI never drifts from what's enforced.
// `actions` and `presetable` are load-bearing, not decoration: the drawer builds
// the token set from them, so a stale fallback here must not claim a resource
// has an action it does not (or omit `use`, which would hide the toggle).
const DEFAULT_SCOPE_RESOURCES = [
  { key: 'sandboxes', label: 'Sandboxes', blurb: 'Spin up and drive microVMs.',  actions: ['read', 'write'], presetable: true },
  { key: 'templates', label: 'Templates', blurb: 'Build and version images.',    actions: ['read', 'write'], presetable: true },
  { key: 'apps',      label: 'Apps',      blurb: 'Long-running deployments.',    actions: ['read', 'write'], presetable: true },
  { key: 'secrets',   label: 'Secrets',   blurb: 'Org credentials the proxy injects.', actions: ['read', 'write', 'use'], presetable: false },
];
const resourceActions = (r) => (Array.isArray(r?.actions) && r.actions.length ? r.actions : ['read', 'write']);
// Human label for a scope token: '*' → Full Access, 'sandboxes:*' → sandboxes,
// 'sandboxes:read' → sandboxes: read.
function scopeLabel(s) {
  if (s === '*') return 'Full Access';
  const [res, act] = String(s).split(':');
  return (!act || act === '*') ? res : `${res}: ${act}`;
}
function fmtDay(x) { try { return new Date(x).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch { return ''; } }
function fmtRel(x) {
  const d = (Date.now() - new Date(x).getTime()) / 1000;
  if (d < 60) return 'just now';
  if (d < 3600) return Math.floor(d / 60) + 'm ago';
  if (d < 86400) return Math.floor(d / 3600) + 'h ago';
  if (d < 2592000) return Math.floor(d / 86400) + 'd ago';
  return fmtDay(x);
}

// Create-API-Key flow — a right Drawer with Name / Expires / Permissions, then a
// one-time token reveal. Composes Drawer + Field + Segmented + Callout + Badge.
function CreateKeyDrawer({ api, resources, onClose, onCreated, preset }) {
  // `preset` ('inference'): one resource at read + write, named after it.
  const [name, setName] = useState(preset || '');
  const [expires, setExpires] = useState('');
  const [mode, setMode] = useState(preset ? 'custom' : 'full');    // 'full' | 'read' | 'custom'
  const [matrix, setMatrix] = useState(preset ? { [preset]: 'write' } : {});      // { [resKey]: 'none' | 'read' | 'write' }
  const [extra, setExtra] = useState({});        // { [resKey]: { use: bool } } — actions off the ladder
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [created, setCreated] = useState(null);

  // Resources the auto-derived presets cover. `presetable: false` (secrets)
  // stays out of "Read-only" for the same reason it has no one-click preset on
  // the backend — see SCOPE_PRESETS in scopes.ts. Keep this filter in step with
  // it or the drawer will mint a scope set the preset list does not describe.
  const presetable = useMemo(() => resources.filter(r => r.presetable !== false), [resources]);

  const scopes = useMemo(() => {
    if (mode === 'full') return ['*'];
    if (mode === 'read') return presetable.map(r => `${r.key}:read`);
    const out = [];
    for (const r of resources) {
      const lvl = matrix[r.key] || 'none';
      // Emit the EXACT action, never `${r.key}:*`. The wildcard means "every
      // action this resource declares", so the old `write` rung silently picked
      // up any action added later — it would have handed `secrets:use` (write
      // the credential onto outbound requests) to anyone who dragged the
      // Secrets slider to "Read + Write". `use` is a separate toggle below, not
      // a rung on this ladder.
      if (lvl === 'read') out.push(`${r.key}:read`);
      else if (lvl === 'write') out.push(`${r.key}:write`);
      if (extra[r.key]?.use && resourceActions(r).includes('use')) out.push(`${r.key}:use`);
    }
    return out;
  }, [mode, matrix, extra, resources, presetable]);
  const valid = name.trim() && (mode !== 'custom' || scopes.length > 0);

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true); setErr('');
    try {
      const body = { name: name.trim(), scopes };
      if (expires) body.expires_at = new Date(expires + 'T23:59:59Z').toISOString();
      const r = await api.post('/v1/auth/api-keys', body);
      setCreated(r);
      onCreated?.();
    } catch (e) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

  if (created) return h(Drawer, {
    title: 'Key created', onClose,
    footer: h('button', { className: 'btn-primary', onClick: onClose }, 'Done'),
  },
    h(Callout, { tone: 'warn', title: 'Shown once' },
      'Copy this token now — it isn’t stored in plaintext and can’t be shown again. Losing it means minting a new key.'),
    h(Field, { label: 'Secret', className: 'mt-5' },
      h('div', { className: 'flex items-stretch gap-2' },
        h('code', { className: 'flex-1 frame bg-black text-emerald-300 px-3 py-2 text-[12px] break-all' }, created.token),
        h(CopyButton, { value: created.token, label: 'copy' }),
      ),
    ),
    h(Field, { label: 'Grants', className: 'mb-0' },
      h('div', { className: 'flex flex-wrap gap-1.5' },
        (created.scopes || []).map(s => h(Badge, { key: s, tone: s === '*' ? 'green' : 'blue' }, scopeLabel(s)))),
    ),
  );

  const LEVELS = [{ key: 'none', label: 'None' }, { key: 'read', label: 'Read' }, { key: 'write', label: 'Read + Write' }];
  return h(Drawer, {
    title: 'Create API Key', onClose,
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Cancel'),
      h('button', { className: 'btn-primary', onClick: submit, disabled: !valid || busy }, h(BusyLabel, { busy: busy, idle: 'Create key', working: 'Creating…' })),
    ),
  },
    h(Field, { label: 'Name' },
      h('input', {
        className: 'input w-full', value: name, autoFocus: true, placeholder: 'e.g. ci-deploy',
        onChange: e => setName(e.target.value), onKeyDown: e => { if (e.key === 'Enter') submit(); },
      })),
    h(Field, { label: 'Expires', hint: 'Leave empty for a key that never expires.' },
      h(DatePicker, {
        value: expires, min: tomorrow, onChange: setExpires,
        placeholder: 'Never expires', 'aria-label': 'Expiry date',
        presets: [{ label: '30 days', days: 30 }, { label: '90 days', days: 90 }, { label: '1 year', days: 365 }],
      })),
    h(Field, { label: 'Access', className: 'mb-0' },
      h(Segmented, {
        full: true, value: mode, onChange: setMode, ariaLabel: 'Access level',
        options: [{ key: 'full', label: 'Full access' }, { key: 'read', label: 'Read-only' }, { key: 'custom', label: 'Custom' }],
      }),
      mode === 'full' && h('div', { className: 'text-[12px] text-zinc-500 mt-2.5' }, 'Everything — read and write on all resources, the same reach as your own session.'),
      mode === 'read' && h('div', { className: 'text-[12px] text-zinc-500 mt-2.5' }, 'Read every resource except secrets, change nothing. Good for dashboards, monitors, and CI checks.'),
      mode === 'custom' && h('div', { className: 'mt-3 space-y-2' },
        resources.map(r => h('div', { key: r.key, className: 'frame p-3 bg-zinc-950/40' },
          h('div', { className: 'flex items-baseline justify-between gap-2 mb-2' },
            h('span', { className: 'text-[13px] text-zinc-200' }, r.label),
            h('span', { className: 'text-[11px] text-zinc-600 truncate' }, r.blurb),
          ),
          h(Segmented, {
            full: true, value: matrix[r.key] || 'none', ariaLabel: r.label + ' access', options: LEVELS,
            onChange: v => setMatrix(m => ({ ...m, [r.key]: v })),
          }),
          // `use` is off the none|read|write ladder on purpose: it is not "more
          // than write", it is a different capability. For secrets it lets the
          // key bind a credential onto a sandbox, so the plaintext leaves the
          // network on that sandbox's requests — grant it on its own.
          resourceActions(r).includes('use') && h('label', {
            className: 'flex items-start gap-2 mt-2.5 cursor-pointer select-none',
          },
            h('input', {
              type: 'checkbox', className: 'mt-0.5',
              checked: !!extra[r.key]?.use,
              onChange: e => { const on = e.target.checked; setExtra(x => ({ ...x, [r.key]: { ...x[r.key], use: on } })); },
            }),
            h('span', { className: 'text-[12px] text-zinc-400' },
              'Use — bind a secret to a sandbox',
              h('span', { className: 'block text-[11px] text-zinc-600' },
                'The proxy then writes the value onto that sandbox’s outbound requests. Anyone holding this can read the secret through the sandbox.'),
            ),
          ),
        )),
      ),
    ),
    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-400 mt-4' }),
  );
}

// One key in the list — name/prefix, status, scope chips, timeline, revoke.
function KeyRow({ k, onRevoke }) {
  const expired = k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now();
  const status = k.revokedAt ? 'revoked' : (expired ? 'expired' : null);
  return h('div', { className: 'flex items-start justify-between gap-3 frame p-3 bg-zinc-950/40' },
    h('div', { className: 'min-w-0' },
      h('div', { className: 'flex items-center gap-2 flex-wrap' },
        h('span', { className: 'text-zinc-100 text-[13px]' }, k.name || '(unnamed)'),
        h('code', { className: 'text-[11px] text-zinc-500' }, k.prefix + '…'),
        status && h(Badge, { tone: status === 'revoked' ? 'red' : 'amber' }, status),
      ),
      h('div', { className: 'flex items-center gap-1.5 mt-1.5 flex-wrap' },
        (k.scopes && k.scopes.length ? k.scopes : ['*']).map(s => h(Badge, { key: s, tone: s === '*' ? 'green' : 'neutral' }, scopeLabel(s)))),
      h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' },
        'created ' + fmtDay(k.createdAt),
        ' · ' + (k.lastUsedAt ? 'last used ' + fmtRel(k.lastUsedAt) : 'never used'),
        k.expiresAt ? ' · ' + (expired ? 'expired ' : 'expires ') + fmtDay(k.expiresAt) : '',
      ),
    ),
    !k.revokedAt && h('button', { onClick: () => onRevoke(k.id), className: 'text-[12px] text-red-400 hover:text-red-300 px-2 py-1 frame frame-hover shrink-0' }, 'revoke'),
  );
}

function ApiKeys({ api, me, authedAt }) {
  // null = not yet fetched. Starting at [] made the first render flash the
  // animated key empty-state (and 0-count tabs) for users who DO have keys,
  // until the fetch landed — the reported "page glitches for a sec" bug.
  const [keys, setKeys] = useState(null);
  const [keysErr, setKeysErr] = useState('');
  const [orgs, setOrgs] = useState([]);
  const [resources, setResources] = useState(DEFAULT_SCOPE_RESOURCES);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [keyPreset, setKeyPreset] = useState(null);
  // A handoff from another tab (Inference → "Create an inference key").
  useEffect(() => {
    let preset = null;
    try { preset = sessionStorage.getItem(KEY_PRESET); sessionStorage.removeItem(KEY_PRESET); } catch {}
    if (preset) { setKeyPreset(preset); setDrawerOpen(true); }
  }, []);
  const [tab, setTab] = useState('active');   // 'active' | 'revoked'

  const refreshKeys = useCallback(() => {
    api.get('/v1/auth/api-keys').then(setKeys).catch(e => setKeysErr(String(e?.message || e)));
  }, [api]);
  const refreshOrgs = useCallback(() => { api.get('/v1/auth/orgs').then(setOrgs).catch(() => {}); }, [api]);
  useEffect(() => { refreshKeys(); refreshOrgs(); }, [refreshKeys, refreshOrgs, authedAt]);
  useEffect(() => { api.get('/v1/auth/scopes').then(r => { if (r?.resources?.length) setResources(r.resources); }).catch(() => {}); }, [api]);

  const revokeKey = async (id) => {
    if (!await confirm({
      title: 'Revoke API key?',
      body: 'Any client using it will start getting 401 on the next request. This is not reversible — mint a new key if needed.',
      confirmLabel: 'Revoke', danger: true,
    })) return;
    await api.del('/v1/auth/api-keys/' + id);
    refreshKeys();
  };

  const activeOrg = orgs.find(o => o.id === me?.activeOrgId);
  const active = (keys || []).filter(k => !k.revokedAt);
  const revoked = (keys || []).filter(k => k.revokedAt);
  const shown = tab === 'active' ? active : revoked;

  return h(React.Fragment, null,
    // Standard toolbar row — description left, primary create button right,
    // OUTSIDE the content card (same shape as every other list screen).
    h('div', { className: 'flex items-center justify-between gap-4 mb-4' },
      activeOrg
        ? h('div', { className: 'text-[12px] text-zinc-500' }, 'Keys scoped to ', h('span', { className: 'text-zinc-300' }, activeOrg.name))
        : h('div', null),
      h('button', { className: 'btn-primary shrink-0', onClick: () => setDrawerOpen(true) }, '+ New API key'),
    ),
    h('div', { className: 'frame p-4 mb-4 bg-zinc-950/40' },
      h('div', { className: 'flex items-center justify-between mb-3' },
        h(Segmented, {
          value: tab, onChange: setTab, ariaLabel: 'Key status',
          options: [
            { key: 'active',  label: 'Active' + (active.length ? ' · ' + active.length : '') },
            { key: 'revoked', label: 'Revoked' + (revoked.length ? ' · ' + revoked.length : '') },
          ],
        }),
        h('a', { href: '/docs/api-keys', target: '_blank', rel: 'noopener', className: 'text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors' }, 'API key docs ↗'),
      ),
      keys === null
        // Still fetching — quiet placeholder, never the empty-state animation
        // (that's a statement about having no keys, which we don't know yet).
        ? h('div', { className: 'space-y-2 fade-in' }, SkelCard(), SkelCard(), SkelCard(), SkelCard())
        : shown.length === 0
        ? h('div', { className: 'py-6' }, h(EmptyState, {
            art: EaArt.key(), delay: -1.2,
            title: tab === 'active' ? 'No active API keys.' : 'No revoked keys.',
            hint: tab === 'active' ? 'create a key to call the API' : '',
          }))
        : h('div', { className: 'space-y-2' }, shown.map(k => h(KeyRow, { key: k.id, k, onRevoke: revokeKey }))),
      keysErr && h('div', { className: 'text-[12px] text-red-400 mt-2' }, keysErr),
    ),

    drawerOpen && h(CreateKeyDrawer, { api, resources, preset: keyPreset, onClose: () => { setDrawerOpen(false); setKeyPreset(null); }, onCreated: refreshKeys }),
  );
}

// ── secrets tab ────────────────────────────────────────────────────
// Org credentials a sandbox SPENDS but never HOLDS. The value is stored once,
// encrypted, in the control plane. The host's egress proxy writes it into the
// request headers the secret names, on its way out to the hosts the secret
// allows. Nothing inside the guest ever holds it: no environment variable, no
// file, no token to find.
//
// THE RULE THIS WHOLE PANEL IS BUILT AROUND: there is no value to show. No
// endpoint returns one, at any role, including a platform admin's (rule 1 in
// apps/api/src/api/secrets.ts). So this UI has no reveal, no copy-value, and no
// masked field that unmasks. An affordance implying otherwise would be a lie
// about the product's only claim — and the first thing someone would reach for
// in an incident, learning the hard way that it was never true.
//
// Everything else here follows from that:
//   - create and rotate take a value and drop it from client state on submit;
//   - `allow` is EXACT hostnames, and a leading `*.` is refused inline (the
//     server refuses it too — the inline check is a courtesy, not the control);
//   - editing allow/headers IS disclosure, and the edit form says so in the
//     open, at the field, not in a tooltip;
//   - a bind the sandbox's egress policy cannot carry comes back naming what is
//     missing, and those lines are rendered VERBATIM — they are the whole value
//     of that refusal;
//   - rotation keeps every binding's placeholder, so nothing needs rebinding.

// Mirrors the server validators (apps/api/src/api/secrets.ts). The API is
// authoritative; these exist so the mistakes people actually make are answered
// before a round trip — and, for the value, so a bad paste never leaves the tab.
const SECRET_NAME_RE      = /^[a-z][a-z0-9_-]{0,63}$/;
const SECRET_ENV_NAME_RE  = /^[A-Z_][A-Z0-9_]{0,63}$/;
// Visible ASCII + SP/HTAB. A CR or LF in a value the proxy writes into a header
// terminates the header block early, which is request smuggling.
const SECRET_VALUE_SAFE_RE = /^[\t\x20-\x7e]*$/;
const SECRET_MAX_VALUE_BYTES = 4096;
const SECRET_MAX_ALLOW    = 32;
const SECRET_MAX_HEADERS  = 16;
const SECRET_MAX_DESC     = 500;

// One bare message for one `allow` entry, or null. EXACT hostnames only: a
// wildcard names a whole space of hosts, including ones an attacker can register
// in, and a host the sandbox can both write to and read back IS the credential
// published. Called from EntryChips (mode 'host') as well as the submit gates.
function secretAllowEntryProblem(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'empty';
  if (s.startsWith('*')) return 'wildcards are refused — name the exact hostname';
  const c = classifyEntry(s);
  if (c.kind === 'bad') return c.error;
  if (c.kind === 'cidr') return 'a secret is allowed to hostnames, not addresses';
  return null;
}

// One bare message for one `headers` entry, or null. Framing and proxy-hop
// headers are refused: overriding them desynchronizes the proxy↔origin stream.
function secretHeaderEntryProblem(raw) {
  const n = String(raw || '').trim().toLowerCase();
  if (!n) return 'empty';
  if (!HEADER_NAME_RE.test(n)) return 'not a valid header name';
  if (FORBIDDEN_HEADERS.has(n)) return 'controls message framing or the proxy hop — it cannot carry a secret';
  return null;
}

// Prefixed problem lines for a whole list, plus the count cap.
function secretListProblems(items, per, cap, noun) {
  const out = [];
  for (const it of items) { const p = per(it); if (p) out.push(`${it}: ${p}`); }
  if (items.length > cap) out.push(`at most ${cap} ${noun} (got ${items.length})`);
  return out;
}
const secretAllowProblems   = (xs) => secretListProblems(xs, secretAllowEntryProblem,  SECRET_MAX_ALLOW,   'hostnames');
const secretHeaderProblems  = (xs) => secretListProblems(xs, secretHeaderEntryProblem, SECRET_MAX_HEADERS, 'header names');

// The value's own check. It never echoes the value, its length, or which byte
// offended — for the same reason the server's message doesn't: an error shaped
// by the value is an oracle for anyone who can watch which writes fail.
function secretValueProblem(v) {
  if (!v) return 'a value is required';
  if (!SECRET_VALUE_SAFE_RE.test(v)) {
    return 'printable ASCII, space or tab only — the value is written verbatim into a request header, and a line break there is request smuggling';
  }
  // Safe to measure in code units: the check above already excluded every
  // non-ASCII byte, so length === byte length here.
  if (v.length > SECRET_MAX_VALUE_BYTES) return `at most ${SECRET_MAX_VALUE_BYTES} bytes`;
  return null;
}

// Sorted-lowercase compare — the server canonicalizes both lists (normalize,
// dedupe, sort) before storing, so this is the comparison that decides whether
// an edit actually touches the routing decision.
const secretSameList = (a, b) =>
  JSON.stringify([...(a || [])].map(x => String(x).toLowerCase()).sort()) ===
  JSON.stringify([...(b || [])].map(x => String(x).toLowerCase()).sort());

// The message a 403 on this surface deserves. `secrets:use` is not "more than
// write": it is the capability that discloses the value, so a key holding only
// `secrets:write` failing here is EXPECTED, and must read as an explanation
// rather than as a generic failure.
function secretForbiddenMessage(body) {
  if (body?.code === 'insufficient_scope') {
    // Keep the WHY to one clause: widening an allowlist is a disclosure, which
    // is the whole reason these are separate grants and not one. Then say what
    // to do — a 403 that does not end in a fix just strands the reader.
    return 'Editing routing needs secrets:use as well as secrets:write — widening an allowlist discloses the value. '
      + 'Use an owner/admin session, or a key with Use enabled.';
  }
  if (body?.code === 'owner_admin_only') {
    return 'Owners and admins only. Members can read this inventory, not change it.';
  }
  return String(body?.error || 'Not permitted.');
}

// One error string out of any failure on this surface, with the two refusals
// that are not failures spelled out.
const secretErr = (e) => {
  if (e?.status === 403) return secretForbiddenMessage(e?.body);
  return String(e?.body?.error || e?.message || e);
};

function Secrets({ api, me, authedAt }) {
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);   // >1 page: the API cursors further
  const [err, setErr] = useState('');
  const [unavailable, setUnavailable] = useState('');  // 503 — no keyring on this control plane
  const [createOpen, setCreateOpen] = useState(false);
  const [editFor, setEditFor] = useState(null);
  const [rotateFor, setRotateFor] = useState(null);
  const [bindFor, setBindFor] = useState(null);
  // Mirrors canManageSecrets (apps/api/src/api/secrets.ts): a platform admin, or
  // an org owner/admin. Reads stay open to any member because they return
  // metadata only, so a member gets the inventory and none of the buttons that
  // would 403 — rather than buttons that look live and aren't.
  const canManage = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';

  const refresh = useCallback(async () => {
    try {
      // `quiet` because this polls: a control plane with no keyring 503s every
      // route here, and an un-quiet poll would stack a toast every 5 seconds.
      const r = await api.get('/v1/secrets?limit=200', { quiet: true });
      setRows(r?.items ?? []); setTotal(r?.total ?? 0); setTruncated(!!r?.cursor);
      setErr(''); setUnavailable('');
    } catch (e) {
      if (e?.status === 503) { setUnavailable(String(e?.body?.error || e?.message || e)); setRows([]); setErr(''); }
      else { setErr(secretErr(e)); }
    }
  }, [api]);
  useEffect(() => { setRows(null); refresh(); }, [api, authedAt, refresh]);
  usePolling(refresh, 5000, [refresh]);

  const del = async (s) => {
    if (!await confirm({
      title: `Delete ${s.name}?`,
      // Two sentences, like every other delete confirm here. The typed-name gate
      // below is what actually prevents the accident; the body only has to carry
      // the two things a reader cannot undo by clicking again — nothing to
      // restore from, and the credential outlives us at its provider.
      body: 'Bindings are revoked and the value is erased. Nothing can restore it — revoke it at its provider too.',
      confirmWord: s.name,
      confirmLabel: 'Delete', danger: true,
    })) return;
    try {
      await api.del(`/v1/secrets/${s.id}`);
      toast.success(`${s.name} deleted · value erased`);
      await refresh();
    } catch { /* toasted */ }
  };

  // Two names, then a count. Naming them is what makes an allowlist reviewable
  // at a glance; the full list rides in the title for the rest.
  const listCell = (xs) => {
    const a = xs || [];
    if (!a.length) return '—';
    return a.length <= 2 ? a.join(', ') : `${a.slice(0, 2).join(', ')} +${a.length - 2}`;
  };

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center justify-end gap-4 mb-4' },
      canManage && !unavailable && h('button', {
        onClick: () => setCreateOpen(true),
        className: 'btn-primary shrink-0',
      }, '+ New secret'),
    ),

    // A CP with no secrets keyring answers 503 on every route here. That is a
    // deployment state, not a page failure — name the env vars an operator sets
    // instead of dropping a red strip over an empty table.
    unavailable && h('div', { className: 'frame border-amber-900/60 bg-amber-950/20 px-3 py-2.5 mb-4' },
      h('div', { className: 'text-[13px] text-amber-300 mb-1' }, 'Secrets are not enabled on this control plane.'),
      h('div', { className: 'text-[12px] text-zinc-400 leading-relaxed' },
        'There is no encryption keyring configured, so nothing here can seal or open a value. ',
        'An operator turns the feature on by setting ',
        h('code', { className: 'text-zinc-300' }, 'PT_SECRETS_ACTIVE_KID'), ' and ',
        h('code', { className: 'text-zinc-300' }, 'PT_SECRETS_KEY_<KID>'), '.'),
      h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' }, unavailable),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    // The table is skipped entirely when the feature is off: an empty inventory
    // is not a fact about this org, and rendering one under the notice above
    // would state it as if it were.
    !unavailable && h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', null, 'name'), h('th', null, 'sent to'), h('th', null, 'in header'),
            h('th', null, 'on echo'), h('th', null, 'last used'),
            h('th', null, 'created'), h('th', { className: 'text-right' }, 'actions'),
          )),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          rows == null ? SkelRows([{ w: 130 }, { w: 150, cls: 'font-mono' }, { w: 110, cls: 'font-mono' }, { type: 'badge' }, { w: 70 }, { w: 70 }, { type: 'btns', n: 4, cls: 'text-right' }], 5)
          : rows.length === 0 ? h('tr', null, h('td', { colSpan: 7, className: 'py-10 text-center' },
              h(EmptyState, {
                art: EaArt.lock(), delay: -0.9,
                title: 'No secrets yet.',
                hint: canManage
                  ? 'store a credential your sandboxes can spend without holding it'
                  : 'an owner or admin stores these',
              })))
          : rows.map(s => h('tr', { key: s.id },
              // Name only. The generation and the description are per-secret
              // facts you read once, not columns you scan down — both are in
              // the bindings drawer.
              h('td', { className: 'text-zinc-200 text-[13px]' },
                h('div', { className: 'font-mono' }, s.name),
              ),
              h('td', { className: 'text-zinc-400 text-[12px] font-mono max-w-[220px] truncate', title: (s.allow || []).join(', ') }, listCell(s.allow)),
              h('td', { className: 'text-zinc-500 text-[12px] font-mono max-w-[160px] truncate', title: (s.headers || []).join(', ') }, listCell(s.headers)),
              h('td', null, h('span', {
                className: 'badge ' + (s.on_echo === 'redact' ? 'border-amber-700 text-amber-400' : 'border-zinc-700 text-zinc-400'),
                title: s.on_echo === 'redact'
                  ? 'A response echoing the value has those bytes replaced.'
                  : 'A response echoing the value is refused with 502.',
              }, s.on_echo || 'block')),
              // NULL is "no use recorded", NOT "unused". Saying "never" here
              // would invite deleting a live credential.
              h('td', {
                className: 'text-zinc-500 text-[12px] whitespace-nowrap',
                title: s.last_used_at || 'no lease of this credential has been recorded',
              }, s.last_used_at ? fmtDate(s.last_used_at) : '—'),
              h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap', title: s.created_at || '' }, fmtDate(s.created_at)),
              // Bindings stays a word: it opens a list, and it is the one action
              // a reader without manage rights can still take — a glyph would
              // hide it. The three mutations are icons, same 28px control and
              // danger tone the templates and files tables already use.
              h('td', { className: 'text-right whitespace-nowrap' },
                h('div', { className: 'inline-flex items-center justify-end gap-0.5' },
                  h('button', { onClick: () => setBindFor(s), className: 'btn-ghost text-[11px] mr-1' }, 'bindings'),
                  canManage && h(IconBtn, { icon: 'rotate', label: 'rotate to a new value',       onClick: () => setRotateFor(s) }),
                  canManage && h(IconBtn, { icon: 'edit',   label: 'edit routing / description',  onClick: () => setEditFor(s) }),
                  canManage && h(IconBtn, { icon: 'trash',  label: 'delete secret',               onClick: () => del(s), danger: true }),
                ),
              ),
            )),
        ),
      ),
    ),

    // Only the pagination note survives here: it is the one line that tells the
    // reader something the table cannot show them. Column meanings belong in
    // the column, not in a paragraph underneath it.
    truncated && h('div', { className: 'text-[11px] text-zinc-600 mt-2' },
      `Newest ${rows?.length ?? 0} of ${total}.`),
    !canManage && rows != null && !unavailable && h('div', { className: 'text-[11px] text-zinc-600 mt-2' },
      'You can read this inventory. Creating, editing, rotating, deleting and binding are owner/admin only.'),

    createOpen && h(SecretCreateDrawer, {
      api, onClose: () => setCreateOpen(false),
      onDone: () => { setCreateOpen(false); refresh(); },
    }),
    editFor && h(SecretEditDrawer, {
      api, secret: editFor, onClose: () => setEditFor(null),
      onDone: () => { setEditFor(null); refresh(); },
    }),
    rotateFor && h(SecretRotateDrawer, {
      api, secret: rotateFor, onClose: () => setRotateFor(null),
      onDone: () => { setRotateFor(null); refresh(); },
    }),
    bindFor && h(SecretBindingsDrawer, {
      api, secret: bindFor, canManage, onClose: () => setBindFor(null),
    }),
  );
}

// Store a credential. The value goes in once and is never handed back, so this
// form is the only moment it exists on the client — and it stops existing the
// moment the request lands.
function SecretCreateDrawer({ api, onClose, onDone }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [allow, setAllow] = useState([]);
  const [headers, setHeaders] = useState(['authorization']);
  const [onEcho, setOnEcho] = useState('block');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const nameProblem = name && !SECRET_NAME_RE.test(name)
    ? 'lowercase, starts with a letter, then letters, digits, _ or - (64 max)' : null;
  const valueProblem = value ? secretValueProblem(value) : null;
  const allowProblems = secretAllowProblems(allow);
  const headerProblems = secretHeaderProblems(headers);
  const ready = SECRET_NAME_RE.test(name) && !secretValueProblem(value)
    && allow.length > 0 && headers.length > 0
    && !allowProblems.length && !headerProblems.length
    && description.length <= SECRET_MAX_DESC;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true); setErr('');
    try {
      const body = { name, value, allow, headers, on_echo: onEcho };
      if (description.trim()) body.description = description.trim();
      const r = await api.post('/v1/secrets', body, { quiet: true });
      // Drop the plaintext the instant the request lands. Nothing in this tab
      // reads it back, and leaving it in state means it survives every later
      // re-render of a form the user thinks they are done with.
      setValue('');
      toast.success(`${r?.name || name} stored at gen ${r?.current_gen ?? 1} · the value is not retrievable`);
      onDone();
    } catch (e) { setErr(secretErr(e)); }
    finally { setBusy(false); }
  };

  return h(Drawer, {
    title: 'New secret',
    subtitle: 'A credential your sandboxes spend without ever holding it.',
    onClose: () => !busy && onClose(),
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Cancel'),
      h('button', { className: 'btn-primary', onClick: submit, disabled: !ready || busy }, h(BusyLabel, { busy: busy, idle: 'Store secret', working: 'Storing…' })),
    ),
  },
    h(Field, { label: 'Name', hint: 'Lowercase, unique in your org.' },
      h('input', {
        className: 'input w-full font-mono' + (nameProblem ? ' input-error' : ''),
        value: name, autoFocus: true, placeholder: 'search-api', spellCheck: false,
        // Lowercased as you type, the same kindness the binding-name field does
        // in reverse. The rest of the rule still answers inline.
        onChange: e => setName(e.target.value.trim().toLowerCase()),
      }),
      nameProblem && h('div', { className: 'text-[12px] text-red-400 mt-1.5' }, nameProblem),
    ),

    h(Callout, { tone: 'warn', title: 'Stored once, never returned' },
      'Nothing reads it back — rotate if you lose it.'),
    h(Field, { label: 'Value', className: 'mt-5', hint: 'The finished header value, e.g. Bearer abc123… — for Basic, "Basic " + base64(user:pass).' },
      h('input', {
        // No reveal toggle, deliberately: this field exists to accept a value,
        // never to display one, and a control that unmasks it here teaches the
        // wrong expectation about a stored secret.
        type: 'password', className: 'input w-full' + (valueProblem ? ' input-error' : ''),
        value, placeholder: 'Bearer abc123…', spellCheck: false,
        autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off',
        onChange: e => setValue(e.target.value),
      }),
      valueProblem && h('div', { className: 'text-[12px] text-red-400 mt-1.5' }, valueProblem),
    ),

    h(Field, { label: 'Sent to', hint: 'Exact hostnames. No wildcards.' },
      h(EntryChips, { items: allow, onChange: setAllow, allow: 'host', disabled: busy, placeholder: 'api.example.com' }),
      allowProblems.length > 0 && h('div', { className: 'text-[12px] text-red-400 mt-1.5 space-y-0.5' },
        allowProblems.slice(0, 4).map((p, i) => h('div', { key: i }, p))),
      // The allowlist IS the boundary, so the trap gets a line where the list is
      // typed rather than in a doc nobody opens. One sentence, not three.
      h('div', { className: 'text-[12px] text-zinc-500 mt-2' },
        'List only hosts that consume it — anything the sandbox can also read back publishes the credential.'),
    ),

    h(Field, { label: 'In header', hint: 'Headers only — never a body, query or path.' },
      h(EntryChips, { items: headers, onChange: setHeaders, allow: 'header', disabled: busy, placeholder: 'authorization' }),
      headerProblems.length > 0 && h('div', { className: 'text-[12px] text-red-400 mt-1.5 space-y-0.5' },
        headerProblems.slice(0, 4).map((p, i) => h('div', { key: i }, p))),
    ),

    h(Field, { label: 'If a response echoes the value' },
      h(Segmented, {
        full: true, value: onEcho, onChange: setOnEcho, ariaLabel: 'Echo handling',
        options: [{ key: 'block', label: 'Refuse the response' }, { key: 'redact', label: 'Replace the bytes' }],
      }),
      h('div', { className: 'text-[12px] text-zinc-500 mt-2 leading-relaxed' },
        onEcho === 'block'
          ? 'A response on a bound sandbox containing the value is refused with 502.'
          : 'A response on a bound sandbox has the matching bytes replaced before the guest sees them.',
        ' A tripwire, not a defence — any encoding defeats a byte scan.'),
    ),

    h(Field, { label: 'Description', className: 'mb-0', hint: 'Optional.' },
      h('input', {
        className: 'input w-full', value: description, maxLength: SECRET_MAX_DESC,
        placeholder: 'Read-only key for the search API',
        onChange: e => setDescription(e.target.value),
      })),

    h(InlineError, { msg: err, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mt-4 leading-relaxed' }),
  );
}

// Edit the routing decision. This form hands out the credential to anyone who
// can also run a command in a bound sandbox, and it says so — first line, in
// the open. The server enforces the same thing by demanding `secrets:use`.
function SecretEditDrawer({ api, secret, onClose, onDone }) {
  const [description, setDescription] = useState(secret.description || '');
  const [allow, setAllow] = useState(secret.allow || []);
  const [headers, setHeaders] = useState(secret.headers || []);
  const [onEcho, setOnEcho] = useState(secret.on_echo || 'block');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const allowProblems = secretAllowProblems(allow);
  const headerProblems = secretHeaderProblems(headers);
  const allowChanged = !secretSameList(allow, secret.allow);
  const headersChanged = !secretSameList(headers, secret.headers);
  const echoChanged = onEcho !== (secret.on_echo || 'block');
  const descChanged = description.trim() !== (secret.description || '');
  // Presence, not difference, is what the server keys the extra scope check on —
  // so only the fields that actually changed are sent. A description fix must
  // not demand `secrets:use`.
  const routingEdit = allowChanged || headersChanged || echoChanged;
  const dirty = routingEdit || descChanged;
  const widened = (allow || []).filter(hst => !(secret.allow || []).some(o => String(o).toLowerCase() === String(hst).toLowerCase()));
  const ready = dirty && allow.length > 0 && headers.length > 0
    && !allowProblems.length && !headerProblems.length && description.length <= SECRET_MAX_DESC;

  const submit = async () => {
    if (!ready || busy) return;
    if (routingEdit && !await confirm({
      title: 'Change what this credential is sent to?',
      body: `Anyone who can exec in a sandbox bound to ${secret.name} can read the value `
          + 'out through any host on the new list.',
      confirmLabel: 'Save the change', danger: true,
    })) return;
    setBusy(true); setErr('');
    try {
      const body = {};
      if (descChanged) body.description = description.trim();
      if (allowChanged) body.allow = allow;
      if (headersChanged) body.headers = headers;
      if (echoChanged) body.on_echo = onEcho;
      const r = await api.patch(`/v1/secrets/${secret.id}`, body, { quiet: true });
      toast.success(routingEdit
        ? `${secret.name} updated · re-sealed at gen ${r?.current_gen ?? '?'} · bindings unchanged`
        : `${secret.name} updated`);
      onDone();
    } catch (e) { setErr(secretErr(e)); }
    finally { setBusy(false); }
  };

  return h(Drawer, {
    title: `Edit ${secret.name}`,
    subtitle: `gen ${secret.current_gen ?? 1} · the value itself is not editable, and not readable`,
    onClose: () => !busy && onClose(),
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Cancel'),
      h('button', { className: 'btn-primary', onClick: submit, disabled: !ready || busy },
        h(BusyLabel, { busy: busy, idle: routingEdit ? 'Save — this discloses the value' : 'Save', working: 'Saving…' })),
    ),
  },
    // One line, at the top, every time. The scope mechanics are not here: a 403
    // gets the full explanation from secretForbiddenMessage, at the moment it
    // actually happens, and the widened-host warning is on the field itself.
    h(Callout, { tone: 'warn', title: 'Editing the hosts or headers hands out the value' },
      'Add a host you control, exec in a bound sandbox, and the credential is readable there.'),

    h(Field, { label: 'Sent to', className: 'mt-5', hint: 'Exact hostnames. Wildcards are refused.' },
      h(EntryChips, { items: allow, onChange: setAllow, allow: 'host', disabled: busy, placeholder: 'api.example.com' }),
      allowProblems.length > 0 && h('div', { className: 'text-[12px] text-red-400 mt-1.5 space-y-0.5' },
        allowProblems.slice(0, 4).map((p, i) => h('div', { key: i }, p))),
      widened.length > 0 && h('div', { className: 'text-[12px] text-amber-300/90 mt-1.5 leading-relaxed' },
        `Every bound sandbox will be able to spend ${secret.name} against `,
        h('span', { className: 'font-mono' }, widened.join(', ')),
        '. Anyone who can exec in one of them can read the value there.'),
    ),

    h(Field, { label: 'In header', hint: 'Headers the value may be written into. Framing and proxy-hop headers are refused.' },
      h(EntryChips, { items: headers, onChange: setHeaders, allow: 'header', disabled: busy, placeholder: 'authorization' }),
      headerProblems.length > 0 && h('div', { className: 'text-[12px] text-red-400 mt-1.5 space-y-0.5' },
        headerProblems.slice(0, 4).map((p, i) => h('div', { key: i }, p))),
    ),

    h(Field, { label: 'If a response echoes the value' },
      h(Segmented, {
        full: true, value: onEcho, onChange: setOnEcho, ariaLabel: 'Echo handling',
        options: [{ key: 'block', label: 'Refuse the response' }, { key: 'redact', label: 'Replace the bytes' }],
      }),
      h('div', { className: 'text-[12px] text-zinc-500 mt-2 leading-relaxed' },
        onEcho === 'block'
          ? 'A response on a bound sandbox containing the value is refused with 502.'
          : 'A response on a bound sandbox has the matching bytes replaced before the guest sees them.'),
    ),

    h(Field, { label: 'Description', className: 'mb-0' },
      h('input', {
        className: 'input w-full', value: description, maxLength: SECRET_MAX_DESC,
        onChange: e => setDescription(e.target.value), placeholder: 'Optional',
      })),

    h(InlineError, { msg: err, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mt-4 leading-relaxed' }),
  );
}

// Rotate — a new value at the next generation, same routing, same bindings.
// The drawer's whole job is making the "same bindings" part visible, because the
// instinct after a rotation is to go rebind everything, and that is wasted work
// on a datapath that already picked the new value up.
function SecretRotateDrawer({ api, secret, onClose, onDone }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [bindings, setBindings] = useState(null);   // null = still loading
  useEffect(() => {
    let alive = true;
    api.get(`/v1/secrets/${secret.id}`, { quiet: true })
      .then(r => { if (alive) setBindings(r?.bindings || []); })
      .catch(() => { if (alive) setBindings([]); });
    return () => { alive = false; };
  }, [api, secret.id]);

  const valueProblem = value ? secretValueProblem(value) : null;
  const nextGen = (secret.current_gen ?? 1) + 1;
  const submit = async () => {
    if (secretValueProblem(value) || busy) return;
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/v1/secrets/${secret.id}/versions`, { value }, { quiet: true });
      setValue('');   // same reason as create: it stops existing here immediately
      toast.success(`${secret.name} rotated to gen ${r?.current_gen ?? nextGen} · bindings unchanged`);
      onDone();
    } catch (e) { setErr(secretErr(e)); }
    finally { setBusy(false); }
  };

  const n = bindings == null ? null : bindings.length;
  return h(Drawer, {
    title: `Rotate ${secret.name}`,
    subtitle: `gen ${secret.current_gen ?? 1} → gen ${nextGen}`,
    onClose: () => !busy && onClose(),
    width: '480px',
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Cancel'),
      h('button', { className: 'btn-primary', onClick: submit, disabled: !!secretValueProblem(value) || busy },
        h(BusyLabel, { busy: busy, idle: 'Store new value', working: 'Rotating…' })),
    ),
  },
    // The subtitle already carries gen N → gen N+1; this answers the only
    // other question a rotation raises.
    h(Callout, { tone: 'info', title: 'Nothing needs rebinding' },
      n == null ? 'Each bound sandbox' : (n === 1 ? 'The 1 bound sandbox' : `All ${n} bound sandboxes`),
      ' picks the new value up on the next request.'),

    h(Field, { label: 'New value', className: 'mt-5', hint: 'Live within seconds. Revoke the old one at its provider too.' },
      h('input', {
        type: 'password', className: 'input w-full' + (valueProblem ? ' input-error' : ''),
        value, autoFocus: true, placeholder: 'Bearer abc123…', spellCheck: false,
        autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off',
        onChange: e => setValue(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') submit(); },
      }),
      valueProblem && h('div', { className: 'text-[12px] text-red-400 mt-1.5' }, valueProblem),
    ),

    h(InlineError, { msg: err, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mt-4 leading-relaxed' }),
  );
}

// Bindings — the list of sandboxes allowed to spend this secret, plus the form
// that adds one.
//
// A bind preserves the sandbox's network posture. It can still be refused when
// a user-authored transform conflicts with the credential route or the selected
// host cannot provide the protected datapath.
function SecretBindingsDrawer({ api, secret, canManage, onClose }) {
  const [detail, setDetail] = useState(null);      // secret + bindings
  const [err, setErr] = useState('');
  const [sbxs, setSbxs] = useState(null);
  const [target, setTarget] = useState('');
  const [alias, setAlias] = useState('');
  const [busy, setBusy] = useState(false);
  const [bindErr, setBindErr] = useState('');
  const [live, setLive] = useState({});            // binding_id → { state, header }

  const load = useCallback(async () => {
    try { setDetail(await api.get(`/v1/secrets/${secret.id}`, { quiet: true })); setErr(''); }
    catch (e) { setErr(secretErr(e)); }
  }, [api, secret.id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    // Every live sandbox, not only the running ones: a bind on a stopped sandbox
    // is legitimate — the policy lands in its row and every fresh-TAP path
    // replays it on the way back up.
    api.get('/v1/sandboxes?limit=200', { quiet: true })
      .then(r => setSbxs(((r?.rows ?? r) || []).filter(s => s.state !== 'deleted' && !s.deletedAt)))
      .catch(() => setSbxs([]));
  }, [api]);

  const aliasProblem = alias && !SECRET_ENV_NAME_RE.test(alias)
    ? 'uppercase, starts with a letter or underscore, then letters, digits or _ (64 max)' : null;
  const canBind = canManage && target && SECRET_ENV_NAME_RE.test(alias) && !busy;

  const bind = async () => {
    if (!canBind) return;
    setBusy(true); setBindErr('');
    try {
      await api.post('/v1/secrets/bindings', { sandbox_id: target, secret: secret.id, alias }, { quiet: true });
      toast.success(`${secret.name} bound to ${target.slice(0, 22)} · network access unchanged`);
      setAlias('');
      await load();
    } catch (e) { setBindErr(secretErr(e)); }
    finally { setBusy(false); }
  };

  // `alias` is the name a binding carries now; `env_name` is the same field
  // under the spelling shipped SDKs read. Both are returned and always equal —
  // read either so the drawer cannot render "undefined" for a live binding.
  const bindingAlias = (b) => b?.alias ?? b?.env_name ?? b?.id;

  const unbind = async (b) => {
    if (!await confirm({
      title: `Revoke ${bindingAlias(b)}?`,
      body: `That sandbox stops being able to spend ${secret.name} on the host’s next lease, within seconds. `
          + 'The secret itself and every other binding are untouched.',
      confirmLabel: 'Revoke', danger: true,
    })) return;
    try {
      await api.del(`/v1/secrets/bindings/${b.id}`);
      toast.success(`${bindingAlias(b)} revoked · the host drops the credential on its next lease`);
      await load();
    } catch { /* toasted */ }
  };

  const rows = detail?.bindings || [];

  // Is each binding actually in force, and in which header? A binding row says a
  // credential was attached; only GET /v1/sandboxes/:id/secrets says whether the
  // datapath is carrying it, and which header the derive actually resolved —
  // `bindings.header` is the REQUESTED one, null whenever it was left to the
  // derive to pick. Discovery is per-sandbox, so one call per distinct sandbox:
  // quiet, capped, best-effort. A failure just leaves the chip off.
  const bindingSandboxKey = rows.map(b => b.sandbox_id).join(',');
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    const ids = [...new Set(rows.map(b => b.sandbox_id))].slice(0, 20);
    if (!ids.length) return;
    let alive = true;
    let timer;
    Promise.all(ids.map(sid => api.get(`/v1/sandboxes/${sid}/secrets`, { quiet: true }).catch(() => null)))
      .then(res => {
        if (!alive) return;
        const next = {};
        for (const r of res) for (const s of (r?.secrets || [])) next[s.binding_id] = { state: s.state, header: s.header };
        setLive(next);
        // `arming` is the one state that resolves on its own — the lease cycle
        // is ~15s. Re-ask a few times rather than leaving a chip that says
        // "catching up" long after it caught up. `armed` and `unavailable` are
        // both settled, so neither costs a second request.
        if (recheck < 4 && Object.values(next).some(v => v.state === 'arming')) {
          timer = setTimeout(() => { if (alive) setRecheck(n => n + 1); }, 6000);
        }
      });
    return () => { alive = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, bindingSandboxKey, recheck]);

  // armed is the only value that means "spend it"; arming resolves on its own;
  // unavailable needs something changed. A chip, not a sentence.
  const stateChip = (st) => st && h('span', {
    className: 'text-[10px] uppercase tracking-wider px-1.5 py-0.5 frame ' + (
      st === 'armed' ? 'text-emerald-300 border-emerald-900/60'
        : st === 'arming' ? 'text-amber-300 border-amber-900/60'
        : 'text-red-300 border-red-900/60'),
  }, st);
  const meta = (label, value, title, cls) => h('div', cls ? { className: cls } : null,
    h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500' }, label),
    h('div', { className: 'text-[12px] text-zinc-300 break-words', title }, value),
  );

  return h(Drawer, {
    title: `${secret.name} · bindings`,
    subtitle: 'A binding is what lets one sandbox spend one secret. Nothing reaches the guest.',
    onClose,
    footer: h('button', { className: 'btn-primary', onClick: onClose }, 'Done'),
  },
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-4 leading-relaxed' }, err),

    h('div', { className: 'frame bg-zinc-950/40 p-3 mb-5 grid grid-cols-2 gap-3' },
      meta('generation', String(detail?.current_gen ?? secret.current_gen ?? 1)),
      meta('last used',
        (detail?.last_used_at ?? secret.last_used_at) ? fmtDate(detail?.last_used_at ?? secret.last_used_at) : 'no lease recorded',
        detail?.last_used_at ?? secret.last_used_at ?? 'no lease of this credential has been recorded'),
      meta('sent to', ((detail?.allow ?? secret.allow) || []).join(', ') || '—'),
      meta('in header', ((detail?.headers ?? secret.headers) || []).join(', ') || '—'),
      // The description came off the table row; this is the only place left
      // that reads it back, so it lands here rather than being write-only.
      (detail?.description ?? secret.description)
        && meta('description', detail?.description ?? secret.description, undefined, 'col-span-2'),
    ),

    h('div', { className: 'label mb-2' }, `live bindings${detail ? ' · ' + rows.length : ''}`),
    detail == null
      ? h('div', { className: 'text-[12px] text-zinc-500' }, 'loading…')
      : rows.length === 0
        ? h('div', { className: 'text-[12px] text-zinc-500 mb-1' }, 'No sandbox can spend this secret yet.')
        : h('div', { className: 'space-y-2' }, rows.map(b => h('div', {
            key: b.id, className: 'frame bg-zinc-950/40 p-3 flex items-start justify-between gap-3',
          },
            h('div', { className: 'min-w-0' },
              h('div', { className: 'flex items-center gap-2' },
                h('span', { className: 'text-[13px] text-zinc-100 font-mono' }, bindingAlias(b)),
                stateChip(live[b.id]?.state),
              ),
              h('div', { className: 'text-[11px] text-zinc-500 font-mono truncate' }, b.sandbox_id),
              // Which header name this binding landed in. The proxy fills exactly
              // one per binding per host, so two bindings on one sandbox never
              // share a header — this is where you see which one is yours.
              h('div', { className: 'text-[11px] text-zinc-600 mt-0.5' },
                (live[b.id]?.header || b.header) && h('span', { className: 'font-mono text-zinc-500' },
                  (live[b.id]?.header || b.header) + ' · '),
                'bound ' + fmtDate(b.created_at)),
            ),
            canManage && h('button', {
              onClick: () => unbind(b),
              className: 'text-[12px] text-red-400 hover:text-red-300 px-2 py-1 frame frame-hover shrink-0',
            }, 'revoke'),
          ))),
    canManage && h('div', { className: 'mt-6 pt-5 border-t border-zinc-900' },
      h('div', { className: 'label mb-3' }, 'bind to a sandbox'),

      h(InlineError, { msg: bindErr, busy, className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3 leading-relaxed' }),

      h(Field, {
        label: 'Sandbox',
        hint: 'Open, restricted, and custom network policies are supported. Stopped is fine.',
      },
        h(PlatinumSelect, {
          value: target, onChange: e => { setTarget(e.target.value); setBindErr(''); },
          className: 'input w-full',
        },
          h('option', { value: '' }, 'select a sandbox…'),
          sbxs == null
            ? h('option', { value: '', disabled: true }, 'loading…')
            : sbxs.length === 0
              ? h('option', { value: '', disabled: true }, '— no sandboxes —')
              : sbxs.map(s => h('option', { key: s.id, value: s.id },
                  `${s.id.slice(0, 22)} · ${s.state}${s.name ? ' · ' + s.name : ''}`)),
        )),

      h(Field, { label: 'Alias', hint: 'Names the binding. No env var of this name exists in the guest.' },
        h('input', {
          className: 'input w-full font-mono' + (aliasProblem ? ' input-error' : ''),
          value: alias, placeholder: 'SEARCH_API', spellCheck: false,
          onChange: e => setAlias(e.target.value.toUpperCase().trim()),
          onKeyDown: e => { if (e.key === 'Enter') bind(); },
        }),
        aliasProblem && h('div', { className: 'text-[12px] text-red-400 mt-1.5' }, aliasProblem),
      ),

      h('button', { onClick: bind, disabled: !canBind, className: 'btn-primary' }, h(BusyLabel, { busy: busy, idle: 'Bind', working: 'binding…' })),
    ),
  );
}

function Account({ api, me, onLogout, authedAt, onAuthedAtBump, onRefreshMe }) {
  const [pwCur, setPwCur] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  // Profile-picture editor state. `picMenu` toggles the upload/remove popover
  // anchored to the pencil; `savingPic` disables the control mid-request.
  const [picMenu, setPicMenu]   = useState(false);
  const [savingPic, setSavingPic] = useState(false);
  const fileRef = React.useRef(null);
  const picRef  = React.useRef(null);
  // Close the popover on outside click / Escape — mirrors the org switcher.
  useEffect(() => {
    if (!picMenu) return;
    const onDown = (e) => { if (picRef.current && !picRef.current.contains(e.target)) setPicMenu(false); };
    const onKey  = (e) => { if (e.key === 'Escape') setPicMenu(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [picMenu]);

  const onPickFile = () => { setPicMenu(false); fileRef.current && fileRef.current.click(); };
  const onFileChosen = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';   // reset so picking the same file again re-fires onChange
    if (!file) return;
    if (!file.type.startsWith('image/')) { toast.error('Please choose an image file.'); return; }
    setSavingPic(true);
    try {
      const dataUrl = await fileToAvatarDataUrl(file);
      await api.patch('/v1/auth/profile', { image: dataUrl });
      toast.success('Profile picture updated');
      onRefreshMe && onRefreshMe();
    } catch (err) { toast.error('Could not update picture: ' + String(err?.message || err)); }
    finally { setSavingPic(false); }
  };
  const removePic = async () => {
    setPicMenu(false);
    setSavingPic(true);
    try {
      await api.patch('/v1/auth/profile', { image: null });
      toast.success('Profile picture removed');
      onRefreshMe && onRefreshMe();
    } catch (err) { toast.error('Could not remove picture: ' + String(err?.message || err)); }
    finally { setSavingPic(false); }
  };

  const changePassword = async () => {
    setPwMsg('');
    if (pwNew.length < 8) { setPwMsg('New password must be ≥ 8 chars.'); return; }
    try {
      // Better Auth: POST /api/auth/change-password expects camelCase
      // {newPassword, currentPassword, revokeOtherSessions?}. Direct fetch
      // (not via useApi) so we can attach Origin for the CSRF check.
      // Revokes this session too and sets a new cookie: 401s from requests
      // already in flight wait for it (sessionGone) instead of signing out.
      const r = await trackCredentialChange(fetch(API + '/api/auth/change-password', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: pwNew, currentPassword: pwCur, revokeOtherSessions: true }),
      }));
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.message || ('HTTP ' + r.status)); }
      setPwCur(''); setPwNew(''); setPwMsg('Password updated. Other sessions signed out.');
    } catch (e) { setPwMsg('Failed: ' + String(e?.message || e)); }
  };

  const user = me?.user;
  const oauthProviders = (me?.providers || []).filter(p => p && p !== 'credential');
  // Only offer password change when a credential account exists. If the API
  // doesn't report it yet (older control plane), default to showing it — no regression.
  const hasPassword = me?.hasPassword !== false;
  const provLabel = (p) => ({ google: 'Google', github: 'GitHub' }[p] || (p ? p[0].toUpperCase() + p.slice(1) : p));

  return h(React.Fragment, null,
    user && h('div', { className: 'frame p-4 mb-4 bg-zinc-950/40' },
      h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 mb-3' }, 'profile'),
      h('div', { className: 'flex items-center gap-4' },
        // Avatar with a pencil "edit" affordance pinned to the lower-right corner.
        h('div', { className: 'relative', ref: picRef, style: { width: 72, height: 72 } },
          h(Avatar, { user, size: 72, className: 'frame' }),
          h('button', {
            onClick: () => setPicMenu(v => !v),
            disabled: savingPic,
            title: 'Change profile picture',
            'aria-label': 'Change profile picture',
            className: 'absolute -bottom-1.5 -right-1.5 w-6 h-6 flex items-center justify-center frame bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-50',
          },
            savingPic
              ? h('span', { className: 'text-[11px] animate-pulse' }, '…')
              : h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
                  h('path', { d: 'M12 20h9' }),
                  h('path', { d: 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z' }),
                ),
          ),
          picMenu && h('div', { className: 'absolute z-20 top-full left-0 mt-2 frame bg-zinc-900 py-1 w-36 text-[12px] shadow-lg' },
            h('button', { onClick: onPickFile, className: 'block w-full text-left px-3 py-1.5 text-zinc-200 hover:bg-zinc-800' }, 'Upload photo'),
            user.image && h('button', { onClick: removePic, className: 'block w-full text-left px-3 py-1.5 text-red-400 hover:bg-zinc-800' }, 'Remove photo'),
          ),
        ),
        h('div', { className: 'min-w-0' },
          h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 mb-0.5' }, 'signed in as'),
          h('div', { className: 'text-[14px] text-zinc-100 truncate' }, user.name || user.email),
          h('div', { className: 'text-[12px] text-zinc-500 truncate' }, user.email),
          oauthProviders.length ? h('div', { className: 'text-[11px] text-zinc-600 mt-1.5' },
            'Connected with ' + oauthProviders.map(provLabel).join(' + ')) : null,
        ),
      ),
      // Hidden file input driven by the pencil → "Upload photo" item.
      h('input', {
        ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif',
        onChange: onFileChosen, className: 'hidden',
      }),
    ),

    // Change password — only for accounts that actually have one. OAuth-only
    // users (e.g. Google) have no password; they see "Connected with …" above.
    user && hasPassword && h('div', { className: 'frame p-4 mb-4 bg-zinc-950/40' },
      h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 mb-2' }, 'change password'),
      h('div', { className: 'flex flex-col gap-2 max-w-md' },
        h('input', { type: 'password', value: pwCur, onChange: e => setPwCur(e.target.value), placeholder: 'current password', className: 'input text-[13px]' }),
        h('input', { type: 'password', value: pwNew, onChange: e => setPwNew(e.target.value), placeholder: 'new password (≥ 8)', className: 'input text-[13px]' }),
        h('div', null,
          h('button', { onClick: changePassword, disabled: !pwCur || !pwNew, className: 'btn-primary' }, 'update password'),
          pwMsg && h('span', { className: 'ml-3 text-[12px] ' + (pwMsg.startsWith('Failed') ? 'text-red-400' : 'text-zinc-400') }, pwMsg),
        ),
      ),
    ),

    // Connection info + API keys now live in the dedicated API Keys tab
    // (the ApiKeys component). Organizations/members/invites live in the
    // Organization + Members tabs. Sign out moved to the sidebar account menu.

    // ── Danger zone — account deletion (GDPR + general hygiene) ──
    h(DangerZone, { api, me, onLogout }),
  );
}

// DangerZone — wraps POST /v1/auth/delete-account. Server requires current
// password + the user typing their email back; this UI surfaces both fields
// + collapsed-by-default so the destructive action isn't visible until
// explicitly opened.
function DangerZone({ api, me, onLogout }) {
  const [open, setOpen]     = useState(false);
  const [pw, setPw]         = useState('');
  const [email, setEmail]   = useState('');
  const [busy, setBusy]     = useState(false);
  const [err, setErr]       = useState('');
  const userEmail = me?.user?.email || '';
  const canSubmit = pw.length > 0 && email.toLowerCase().trim() === userEmail.toLowerCase();
  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true); setErr('');
    try {
      // Better Auth: POST /api/auth/delete-user takes {password} and the
      // current session is destroyed on success. Direct fetch so we can
      // attach Origin (CSRF) — useApi adds the bearer header, not Origin.
      const r = await fetch(API + '/api/auth/delete-user', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.message || ('HTTP ' + r.status));
      }
      toast.success('Account deleted.');
      onLogout();
    } catch (e) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  return h('div', { className: 'frame border-red-900/60 bg-red-950/15 p-4 mb-4' },
    h('div', { className: 'flex items-center justify-between' },
      h('div', { className: 'text-[11px] uppercase tracking-wider text-red-400' }, 'Danger zone'),
      h('button', { onClick: () => setOpen(v => !v), className: 'text-[12px] text-zinc-500 hover:text-zinc-300' }, open ? 'cancel' : 'delete my account →'),
    ),
    open && h(React.Fragment, null,
      h('div', { className: 'text-[12px] text-zinc-400 mt-3 mb-3 leading-relaxed' },
        'Permanently removes your user, API keys, and org memberships. ',
        'If you\'re the sole owner of an org with other members, the server will refuse — transfer ownership first. ',
        'Personal orgs are detached; audit + billing rows persist (append-only).'),
      h('input', {
        type: 'password', value: pw, onChange: e => setPw(e.target.value),
        placeholder: 'Current password',
        className: 'w-full frame bg-black px-3 py-2 text-[13px] mb-2',
        autoComplete: 'current-password',
      }),
      h('input', {
        value: email, onChange: e => setEmail(e.target.value),
        placeholder: `Type your email (${userEmail}) to confirm`,
        className: 'w-full frame bg-black px-3 py-2 text-[13px] mb-2',
      }),
      h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-400 mb-2' }),
      h('button', {
        onClick: submit, disabled: busy || !canSubmit,
        className: 'frame px-4 py-1.5 text-[13px] border-red-700 text-red-300 hover:bg-red-900/30 disabled:opacity-40',
      }, h(BusyLabel, { busy: busy, idle: 'Delete account permanently', working: 'deleting…' })),
    ),
  );
}

// ── root app — cookie-only auth, no token state. ─────────────────
// Theme control — 2-state toggle: light (sun) · dark (moon), active mode
// highlighted violet. No "system" — the app is dark-first and the choice is
// explicit. The light theme is scoped to the authed app; the sign-in screen
// stays dark regardless. No lucide here, so the icons are inline SVGs.
const ThemeIcon = ({ mode }) => {
  const p = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' };
  if (mode === 'light') return h('svg', p,
    h('circle', { cx: 12, cy: 12, r: 4 }),
    h('path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41' }));
  if (mode === 'dark') return h('svg', p,
    h('path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }));
  return h('svg', p, // system → monitor
    h('rect', { x: 2, y: 3, width: 20, height: 14, rx: 1 }),
    h('path', { d: 'M8 21h8M12 17v4' }));
};
const ThemeToggle = ({ theme, onSet }) => h('div',
  { className: 'inline-flex frame overflow-hidden', role: 'group', 'aria-label': 'Color theme' },
  ['light', 'dark'].map((m) => h('button', {
    key: m,
    onClick: () => onSet(m),
    title: 'Theme: ' + m,
    'aria-label': 'Theme: ' + m,
    'aria-pressed': theme === m,
    className: 'px-1.5 py-1 transition-colors ' + (theme === m ? 'seg-on' : 'text-zinc-500 hover:text-zinc-200'),
  }, h(ThemeIcon, { mode: m }))));

// Per-tab title + one-line description. The title renders in the sticky top
// bar. Tabs with their own toolbar render the description themselves, inline
// on the toolbar row (left of the actions); for the rest the App shell shows
// it as a line above the body — one calm sentence instead of scattered
// explainer text inside each view.
const TAB_META = {
  sandboxes:    ['Sandboxes',    'View and manage all sandboxes in this organization.'],
  templates:    ['Templates',    'Reusable environments your sandboxes start from.'],
  browsers:     ['Browsers',     'Headless Chromium you drive over CDP, with a profile that persists.'],
  runners:      ['Runners',      'GitHub Actions jobs on Platinum runner VMs, one per job.'],
  apps:         ['Apps',         'Long-running services on a stable URL, deployed from an image or build.'],
  volumes:      ['Volumes',      'Files that persist across sandboxes. Mount them anywhere, browse them without one.'],
  inference:    ['Inference',    'Open models over an OpenAI-compatible API, zero data retention.'],
  apikeys:      ['API Keys',     'Credentials for the SDK, CLI, and REST API.'],
  secrets:      ['Secrets',      'Credentials your sandboxes spend without ever holding them.'],
  webhooks:     ['Webhooks',     'Get notified when your sandboxes change state.'],
  organization: ['Organization', 'Settings for this organization.'],
  members:      ['Members',      'People with access to this organization.'],
  audit:        ['Audit log',    'Who did what in this organization, and when.'],
  billing:      ['Billing',      'Credits, usage, and costs for this organization.'],
  limits:       ['Limits',       'Keep spending under control with caps and alerts.'],
  account:      ['Account',      'Your profile and sign-in settings.'],
  referrals:    ['Referrals',    'Your referral link, what it earned, and payouts.'],
};
// Tabs whose toolbar row shows the description inline.

// ── pending-purchase watcher (post-Stripe-checkout processing UX) ──
// Stripe redirects back with ?billing=pending&cs={CHECKOUT_SESSION_ID}. The
// redirect asserts NOTHING — this watcher polls the read-only status endpoint
// until the webhook's grant is OBSERVED (ledger row), then celebrates. Design
// rules (from the adversarial panel that killed the old lying toast):
//   - success copy only after a server-confirmed state; before that, neutral
//     "confirming" language (a pasted/forged ?cs= must never render "charged").
//   - pending records live in localStorage keyed by cs WITH the org id —
//     multi-org users must not get false failures polling the wrong org.
//   - mounted at App root (all tabs): the "closed the laptop, came back
//     tomorrow" journey must not depend on the Billing tab being open.
//   - never stop while visible: 2s×15 → 10s to 5min → 60s after (Stripe's
//     FIRST webhook retry lands ~5min — a hard cutoff there shows worst-case
//     copy for the most common recovery). Paused while document.hidden;
//     pageshow/focus re-poll covers bfcache Back-button returns.
const PENDING_LS = 'pt.pending_checkouts';
const lsRead = () => { try { return JSON.parse(localStorage.getItem(PENDING_LS) || '{}') || {}; } catch { return {}; } };
const lsWrite = (m) => { try { localStorage.setItem(PENDING_LS, JSON.stringify(m)); } catch {} };

// `visible` gates ONLY the strip rendering (true on the Billing tab). The
// watcher itself stays mounted at the App root on every tab so polling,
// localStorage upkeep, and the one-shot success toast keep working wherever
// the user is — but the strip UI doesn't follow them around the dashboard.
function PendingPurchaseWatcher({ api, me, canManage, onGranted, visible }) {
  const [recs, setRecs] = useState({});          // cs → {orgId, startedAt, state, amountUsd, failedPolls, dismissed}
  const orgId = me?.orgId;

  // One-shot URL intake: pending&cs → record; cancel&cs → toast only if OURS;
  // legacy billing=success (sessions minted pre-deploy, ≤24h window) → neutral
  // confirming toast + refetch, never an instant "credits added" claim.
  useEffect(() => {
    if (typeof window === 'undefined' || !orgId) return;
    const q = new URLSearchParams(location.search);
    const p = q.get('billing');
    if (!p) return;
    const cs = q.get('cs');
    const stored = lsRead();
    if (p === 'pending' && cs && /^cs_[A-Za-z0-9_]{8,250}$/.test(cs)) {
      if (!stored[cs]) { stored[cs] = { orgId, startedAt: Date.now() }; lsWrite(stored); }
    } else if (p === 'cancel') {
      if (cs && stored[cs]) {
        delete stored[cs]; lsWrite(stored);
        toast.error('Checkout canceled — no charge made.');
      } else if (!cs) {
        // transitional: pre-deploy sessions carry the old cancel_url
        toast.error('Checkout canceled — no charge made.');
      }
    } else if (p === 'success') {
      // transitional legacy success_url — we can't pin a session, so stay
      // neutral and let the balance refetch tell the truth.
      toast.info('Payment received — your credits will appear shortly.');
      setTimeout(onGranted, 4000);
    }
    const u = new URL(location.href); u.searchParams.delete('billing'); u.searchParams.delete('cs');
    history.replaceState({}, '', u.toString());
    setRecs({ ...lsRead() });
  }, [orgId]);

  // Load records for the ACTIVE org on mount/org-switch (others left intact).
  useEffect(() => { if (orgId) setRecs({ ...lsRead() }); }, [orgId]);

  // Poll loop. Single timeout chain across all active-org records.
  useEffect(() => {
    if (!orgId) return;
    let dead = false, timer = null;
    const tick = async () => {
      if (dead) return;
      const stored = lsRead();
      const mine = Object.entries(stored).filter(([, r]) => r.orgId === orgId);
      if (!mine.length) return;
      if (typeof document !== 'undefined' && document.hidden) { timer = setTimeout(tick, 15_000); return; }
      let changed = false;
      for (const [cs, r] of mine) {
        // Terminal record awaiting its sweep — do NOT re-poll it. Re-polling a
        // granted session re-fired the toast and pushed clearAt another 6s out
        // on every tick/reload, so the green strip never expired (live bug:
        // "$5 added keeps staying in the header").
        if (r.clearAt) continue;
        // `expired` is terminal too — Stripe will never revive that session, so
        // stop polling but keep the record so the strip can explain it.
        if (r.state === 'expired') continue;
        const age = Date.now() - (r.startedAt || 0);
        if (age > 78 * 3600_000) {   // 72h Stripe retry ladder + margin
          r.state = 'lost'; r.dismissed = false; changed = true;
          continue;
        }
        try {
          const j = await api.get('/v1/billing/checkout-session/' + encodeURIComponent(cs), { quiet: true });
          r.failedPolls = 0;
          r.rateLimited = false;
          if (j.state && j.state !== 'unknown') { r.state = j.state; r.resumeUrl = j.resume_url || null; changed = true; }
          if (j.state === 'granted') {
            r.amountUsd = j.amount_usd; changed = true;
            // Toast + refetch exactly ONCE per purchase — `granted` persists in
            // localStorage, so a reload can't replay the celebration.
            if (!r.granted) {
              r.granted = true;
              toast.success(`$${Number(j.amount_usd).toFixed(2)} in credits added.`);
              onGranted?.();
            }
            r.clearAt = Date.now() + 4000;   // green strip lives ~4s (6s read as lingering)
          }
          // Expired sessions used to be deleted silently, so the strip just
          // vanished and the buyer never learned why. Keep the record in a
          // terminal state and TELL them (it's dismissible).
          if (j.state === 'expired') { r.state = 'expired'; changed = true; }
        } catch (e) {
          r.failedPolls = (r.failedPolls || 0) + 1; changed = true;
          // A 429 is the server asking us to slow down, NOT "can't reach the
          // server" — its own state, and the reschedule below backs off.
          r.rateLimited = e?.status === 429;
          if (e?.status === 404) { delete stored[cs]; }   // foreign/garbage cs — quiet drop
        }
      }
      // Sweep records whose green flash elapsed.
      for (const [cs, r] of Object.entries(stored)) {
        if (r.clearAt && Date.now() > r.clearAt) { delete stored[cs]; changed = true; }
      }
      lsWrite(stored);
      if (changed && !dead) setRecs({ ...stored });
      // Reschedule while ANY record of this org remains. Records still being
      // polled set the cadence (2s <30s, 10s <5min, 60s after, from the oldest);
      // records that only await their clearAt sweep schedule a tick just past
      // it — the old code excluded them entirely, so when the LAST record went
      // green the loop stopped and the sweep never ran (the stuck-strip bug).
      const remaining = Object.values(lsRead()).filter((r) => r.orgId === orgId);
      if (!remaining.length) return;
      const live = remaining.filter((r) => !r.clearAt);
      let delay;
      if (live.length) {
        // Failures back off exponentially (4s, 8s … capped at 2min). The cadence
        // used to be age-based only, so a rate-limited or down endpoint got
        // hammered at 2s for the first 30 seconds and then every 10s.
        const failed = Math.max(0, ...live.map((r) => r.failedPolls || 0));
        if (failed > 0) {
          delay = Math.min(120_000, 2000 * Math.pow(2, Math.min(failed, 6)));
        } else {
          const oldest = Math.min(...live.map((r) => Date.now() - (r.startedAt || 0)));
          delay = oldest < 30_000 ? 2000 : oldest < 300_000 ? 10_000 : 60_000;
        }
      } else {
        delay = Math.max(300, Math.min(...remaining.map((r) => r.clearAt)) - Date.now() + 100);
      }
      timer = setTimeout(tick, delay);
    };
    tick();
    const wake = () => { if (!dead) { clearTimeout(timer); tick(); } };
    window.addEventListener('pageshow', wake);
    window.addEventListener('focus', wake);
    return () => { dead = true; clearTimeout(timer); window.removeEventListener('pageshow', wake); window.removeEventListener('focus', wake); };
  }, [api, orgId]);

  const mine = Object.entries(recs).filter(([, r]) => r.orgId === orgId && !r.dismissedByUser);
  if (!visible || !mine.length) return null;   // strip renders on Billing only; hooks above always run

  const dismiss = (cs) => { const s = lsRead(); delete s[cs]; lsWrite(s); setRecs({ ...s }); };
  const strip = (cls, body, key) => h('div', { key, className: 'frame px-3 py-2 mb-5 flex items-center justify-between gap-3 ' + cls }, body);

  return h(React.Fragment, null, mine.map(([cs, r]) => {
    const age = Date.now() - (r.startedAt || 0);
    const ref = cs.slice(0, 18) + '…';
    // granted — green flash
    if (r.state === 'granted') return h('div', { key: cs, className: 'frame border-emerald-900/60 bg-emerald-950/15 px-3 py-2 mb-5' },
      h('span', { className: 'text-[12px] text-emerald-300' }, '✓ ',
        h('strong', { className: 'font-medium' }, `$${Number(r.amountUsd ?? 0).toFixed(2)} in credits added.`)));
    // lost — 78h with no confirmation
    if (r.state === 'lost') return h('div', { key: cs, className: 'frame border-red-900/60 bg-red-950/15 px-3 py-2 mb-5 flex items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-red-300' },
        `We couldn't confirm a checkout from ${new Date(r.startedAt).toLocaleDateString()}. If your card was charged, contact support with reference ${ref}`),
      h('button', { onClick: () => dismiss(cs), className: 'text-[12px] px-2.5 py-1 frame frame-hover text-red-200 whitespace-nowrap' }, 'Dismiss'));
    // open — buyer bailed; resumable (managers only get the link)
    if (r.state === 'open') return h('div', { key: cs, className: 'frame border-zinc-800 bg-zinc-950/40 px-3 py-2 mb-5 flex items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-zinc-400' }, 'Checkout not finished — no charge made.'),
      h('span', { className: 'flex gap-2' },
        canManage && r.resumeUrl && h('a', { href: r.resumeUrl, className: 'text-[12px] px-2.5 py-1 frame frame-hover text-zinc-200 whitespace-nowrap' }, 'Resume payment'),
        h('button', { onClick: () => dismiss(cs), className: 'text-[12px] px-2.5 py-1 frame frame-hover text-zinc-400 whitespace-nowrap' }, 'Dismiss')));
    // expired — Stripe closed the session before it was paid. Terminal, and it
    // used to be deleted silently (the strip just disappeared mid-purchase).
    if (r.state === 'expired') return h('div', { key: cs, className: 'frame border-zinc-800 bg-zinc-950/40 px-3 py-2 mb-5 flex items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-zinc-400' },
        'That checkout expired before payment. No charge was made, so start a new one to add credits.'),
      h('button', { onClick: () => dismiss(cs), className: 'text-[12px] px-2.5 py-1 frame frame-hover text-zinc-400 whitespace-nowrap' }, 'Dismiss'));
    // pending_async — slow rail
    if (r.state === 'pending_async') return strip('border-sky-900/60 bg-sky-950/15', h('span', { className: 'text-[12px] text-sky-300' },
      'Payment initiated — your payment method takes longer to settle. Credits will be added automatically once it clears.'), cs);
    // rate-limited — the status endpoint told us to slow down. Not the same thing
    // as "can't reach the server", and nothing about the payment is at risk.
    if (r.rateLimited) return strip('border-amber-900/60 bg-amber-950/15', h('span', { className: 'text-[12px] text-amber-300' },
      'Still confirming your payment. Credits are added automatically, so it is safe to close this page.'), cs);
    // network trouble — zero successful polls in a row
    if ((r.failedPolls || 0) >= 3) return strip('border-amber-900/60 bg-amber-950/15', h('span', { className: 'text-[12px] text-amber-300' },
      "Couldn't confirm your payment yet — retrying…"), cs);
    // delayed — >5min without a grant (webhook slow / CP was down)
    if (age > 300_000) return strip('border-amber-900/60 bg-amber-950/15', h('span', { className: 'text-[12px] text-amber-300' },
      r.state === 'processing'
        ? 'Payment approved. Your credits are taking a little longer than usual and will be added automatically. Safe to close this page.'
        : "We haven't seen confirmation for this checkout yet. If you completed payment, credits will be added automatically — safe to close this page."), cs);
    // fresh — confirming. Copy stays conditional until the server has spoken.
    return strip('border-zinc-800 bg-zinc-950/40', h('span', { className: 'text-[12px] text-zinc-300 flex items-center gap-2' },
      h('span', { className: 'inline-block w-3 h-3 border-2 border-zinc-600 border-t-zinc-200 rounded-full animate-spin' }),
      r.state === 'processing' ? 'Payment approved — adding your credits…' : 'Confirming your payment…'), cs);
  }));
}

// ── low-credit banner ──────────────────────────────────────────────
// Global red strip (same frame idiom as the failed-start banner, in red) shown
// on EVERY tab when billing enforcement applies to this org and the balance
// is under the warn threshold. Copy escalates at <= $0 — the spend gate is
// refusing new sandboxes then, and running ones stop after the grace window.
// Server-driven honesty: `enforced` in /v1/billing/account is per-org truth
// (flag + allowlist + internal bypass), so the banner never threatens
// consequences that don't apply. Quiet fetch — a billing hiccup must not
// toast on every tab.
//
// `negative_since` + `grace_minutes` turn "stopped soon" into a real deadline,
// and once that deadline has passed this is the ONLY place in the product that
// explains why running sandboxes were stopped. The 60s refetch also ticks the
// countdown down.
function LowCreditBanner({ api, authedAt, onGoBilling, canManage, me, onBilling }) {
  const [acct, setAcct] = useState(null);
  // Above every early return (hook order). Reads the mail config only for an
  // unverified viewer; the emailed link lands back on Sandboxes.
  const mail = useVerificationMail({ api, me, enabled: me?.user?.emailVerified === false, returnTab: 'sandboxes' });
  useEffect(() => {
    let dead = false;
    const load = () => api.get('/v1/billing/account', { quiet: true })
      .then((j) => { if (!dead) setAcct(j); })
      .catch(() => {});
    load();
    const iv = setInterval(load, 60_000);   // re-check as usage drains / top-ups land
    // A promo redeemed in Billing changes the balance now; without this the
    // banner said "New sandboxes are blocked" over the new credit for a minute.
    window.addEventListener(BALANCE_CHANGED, load);
    return () => { dead = true; clearInterval(iv); window.removeEventListener(BALANCE_CHANGED, load); };
  }, [api, authedAt]);

  if (!acct || !acct.enforced) return null;
  const bal = Number(acct.balance_usd ?? 0);
  const warn = Number(acct.low_balance_warn_usd ?? 0);
  const out = bal <= 0;
  const negative = bal < 0;
  if (!out && !(warn > 0 && bal < warn)) return null;

  // Real deadline instead of "soon": the reaper stops running sandboxes once the
  // balance has been negative for longer than the grace window. grace_minutes 0
  // means the next reconciler pass, so never render "in 0 minutes".
  const graceMin = Number(acct.grace_minutes);
  const negMs = parseTsMs(acct.negative_since);
  const haveGrace = Number.isFinite(graceMin) && graceMin >= 0;
  const clock = negative && Number.isFinite(negMs) && haveGrace;
  const leftMin = clock ? Math.ceil((negMs + graceMin * 60_000 - Date.now()) / 60_000) : null;
  // Grace elapsed ⇒ the stop has already run. Nothing in the product used to say
  // this, so a stopped sandbox looked like a platform failure.
  const fired = clock && leftMin <= 0;
  // $0 that never went negative is a new org: users pay, nothing is free, and
  // its first screen should say how to start, not warn about stopped sandboxes.
  const fresh = out && !negative && !acct.negative_since;
  // A new org whose owner has not verified, while verifying still grants credit:
  // the first step is the email, not a purchase. "Add credits to start." hid the
  // free credit from everyone who never opened Billing (prod, 2026-11-08). On
  // Billing the strip there carries the same line, so this one steps aside.
  const pitch = fresh && mail.emailEnabled !== false ? verifyPitchUsd(acct, me) : 0;
  if (pitch > 0) {
    if (onBilling) return null;
    return h('div', { className: 'frame border-amber-900/60 bg-amber-950/15 px-3 py-2 mb-5 flex flex-wrap items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-amber-300' },
        h('strong', { className: 'font-medium' }, `Verify your email to get $${pitch} of free credit.`),
        h('span', { className: 'text-amber-400/90 ml-2' },
          'One click on the emailed link confirms ' + (me?.user?.email || 'your address') + '.'),
      ),
      verifyMailButton(mail),
    );
  }

  const headline = fired ? 'Sandboxes stopped: out of credits.'
    // Under half a cent rounds to "$0.00 overdrawn", which reads as nonsense.
    : negative && Math.abs(bal) >= 0.005 ? `Out of credits: $${fmtUsd(Math.abs(bal))} overdrawn.`
    : fresh ? 'Add credits to start.'
    : out ? 'Out of credits.'
    : `Low credits: $${fmtUsd(bal)} left.`;
  const detail = fresh
    ? 'Sandboxes run on prepaid credit, billed per second while they run.'
    : fired
    ? 'Running sandboxes were stopped after the grace period. Nothing was deleted: add credits, then start them again.'
    : clock && leftMin > 0
      ? `New sandboxes are blocked. Running ones stop in about ${fmtMinutes(leftMin)}.`
      : out
        ? (haveGrace && graceMin > 0
            ? `New sandboxes are blocked. Running ones keep going for about ${fmtMinutes(graceMin)} once the balance goes negative, then stop.`
            : 'New sandboxes are blocked. Running ones stop once the balance goes negative.')
        : 'Your sandboxes stop once the balance runs out. Top up to avoid interruption.';

  // Red for consequences that landed or are coming; the neutral frame for a
  // new org that simply has not added credit yet.
  const tone = fresh
    ? { box: 'border-zinc-800 bg-zinc-900/40', text: 'text-zinc-200', sub: 'text-zinc-400', btn: 'text-zinc-100 hover:text-white', ask: 'text-zinc-400' }
    : { box: 'border-red-900/60 bg-red-950/15', text: 'text-red-300', sub: 'text-red-400', btn: 'text-red-200 hover:text-red-100', ask: 'text-red-400/80' };
  return h('div', { className: `frame ${tone.box} px-3 py-2 mb-5 flex items-center justify-between gap-3` },
    h('span', { className: `text-[12px] ${tone.text}` },
      h('strong', { className: 'font-medium' }, headline),
      h('span', { className: `${tone.sub} ml-2` }, detail),
    ),
    // Members can't buy (server 403s POST /checkout; CreditsPanel shows the
    // same wall) — don't dead-end them on a CTA they can't complete.
    canManage
      ? h('button', {
          onClick: onGoBilling,
          className: `text-[12px] px-2.5 py-1 frame frame-hover ${tone.btn} whitespace-nowrap`,
        }, 'Add credits')
      : h('span', { className: `text-[11px] ${tone.ask} whitespace-nowrap` },
          'Ask an org owner or admin to add credits'),
  );
}

function App() {
  const [sessionAuthed, setSessionAuthed] = useState(null);     // null=probing, true=authed, false=needs login
  // Liftoff: while true, Login stays mounted as an overlay flying the
  // sign-in → dashboard transition over the freshly mounted dashboard.
  const [launching, setLaunching] = useState(false);
  const [launchCold, setLaunchCold] = useState(false);
  const [tab, setTab] = useState(() => {
    // SSR-safe: window/location only exist in the browser. Initial render on
    // the server falls back to 'sandboxes'; a useEffect below re-syncs from
    // window.location.hash once we're hydrated.
    if (typeof window === 'undefined') return 'sandboxes';
    const h = location.hash.replace('#', '');
    // Reserved hashes for the unauthed flow shouldn't pick a dashboard tab.
    // GitHub's runner App install lands back here with installation_id (or
    // setup_action) and state in the query and no hash: open Runners, which
    // relays them to the control plane.
    const q = new URLSearchParams(location.search);
    if (q.get('state') && (q.get('installation_id') || q.get('setup_action'))) return 'runners';
    return ['login', 'signup', 'forgot'].includes(h) ? 'sandboxes' : (h || 'sandboxes');
  });
  const [authedAt, setAuthedAt] = useState(0);
  const [bootMe, setBootMe] = useState(null);   // { at: authedAt, me } from the session probe, reused by useMe
  const [navOpen, setNavOpen] = useState(false);  // mobile sidebar drawer
  const [inviteHandled, setInviteHandled] = useState(false);
  // Theme: 'light' | 'dark'. Dark-first — SSR-stable default 'dark' so the
  // server pass and first client render agree (reading localStorage in the
  // useState initializer would diverge and corrupt hydration). A mount effect
  // then applies the stored preference; the authed shell is gated behind the
  // async auth probe, so the theme resolves before it paints (no flash).
  const [theme, setThemeState] = useState('dark');
  useEffect(() => {
    try {
      const stored = localStorage.getItem('pt-theme');
      if (stored === 'light' || stored === 'dark') setThemeState(stored);
    } catch {}
  }, []);
  const setTheme = (mode) => {
    setThemeState(mode);
    try { localStorage.setItem('pt-theme', mode); } catch {}
  };
  const resolvedTheme = theme === 'light' ? 'light' : 'dark';
  // Keep the pre-paint boot class (set by the layout script) in sync with the
  // live theme so the body background never flashes — and the runtime toggle
  // still governs it. Removed on unmount so navigating to the dark landing/docs
  // doesn't inherit a white body.
  //
  // Gate on sessionAuthed !== false: the light theme is scoped to the authed app
  // (and its light-styled loading gate). The sign-in screen is dark-ONLY — its card
  // is bg-zinc-950/60 over a dark body. Without this gate a light-theme user who
  // signed out kept .pt-boot-light on <html> → white body under the dark sign-in
  // card → unreadable grey-on-grey. false ⇒ the Login gate is showing ⇒ dark body.
  useEffect(() => {
    const bootLight = resolvedTheme === 'light' && sessionAuthed !== false;
    // The signed-in app in dark: globals.css lifts the two muted greys to AA (html.pt-dash-dark). The sign-in gate
    // (sessionAuthed false) is styled on its own.
    const dashDark = resolvedTheme !== 'light' && sessionAuthed === true;
    try {
      document.documentElement.classList.toggle('pt-boot-light', bootLight);
      document.documentElement.classList.toggle('pt-dash-dark', dashDark);
    } catch {}
    return () => { try { document.documentElement.classList.remove('pt-boot-light', 'pt-dash-dark'); } catch {} };
  }, [resolvedTheme, sessionAuthed]);

  // Probe cookie auth on mount + every authedAt bump (post-login / post-org-switch).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(API + '/v1/auth/me', { credentials: 'include' });
        const body = r.ok ? await r.json().catch(() => null) : null;
        if (!cancelled) {
          // first probe after an OAuth round trip that landed signed in:
          // fly the cold liftoff over the dashboard
          if (r.ok && authedAt === 0 && takeLiftoff()) { setLaunchCold(true); setLaunching(true); }
          setBootMe({ at: authedAt, me: body }); setSessionAuthed(r.ok);
        }
      } catch { if (!cancelled) { setBootMe({ at: authedAt, me: null }); setSessionAuthed(false); } }
    })();
    return () => { cancelled = true; };
  }, [authedAt]);

  const onAuthFail = useCallback(() => { sessionGone().then((gone) => { if (gone) setSessionAuthed(false); }); }, []);
  const api = useApi(onAuthFail);

  useEffect(() => {
    const onHash = () => {
      const h = location.hash.replace('#', '');
      if (['login', 'signup', 'forgot'].includes(h)) return;
      setTab(h || 'sandboxes');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => { if (sessionAuthed) location.hash = tab; }, [tab, sessionAuthed]);

  const logout = async () => {
    try {
      // Better Auth: POST /api/auth/sign-out with proper headers (Origin
      // required for CSRF; Content-Type required so the server doesn't 415
      // on the empty body). Server clears `__Secure-pt.session_token` via
      // Set-Cookie and the session row from DB.
      const r = await fetch(API + '/api/auth/sign-out', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (r.ok) toast.info('Signed out');
      else      toast.error('Server-side logout failed — clearing local session anyway');
    } catch { toast.error('Network error during logout — local session cleared'); }
    setSessionAuthed(false); setAuthedAt(Date.now());
  };

  // IMPORTANT: every hook must be called on EVERY render, in the same order.
  // useMe + switchOrg below were previously placed AFTER the early returns
  // for sessionAuthed null/false → React error #310 ("rendered more hooks
  // than during the previous render") fired the moment a user logged in.
  // Hoist them above the gates; useMe just no-ops the fetch when not authed.
  const [me, refreshMe] = useMe(api, authedAt, bootMe);
  const switchOrg = useCallback(async (orgId) => {
    try {
      await api.post('/v1/auth/orgs/switch', { orgId }, { quiet: true });
      // Bump authedAt so useMe + Sandboxes refetch under the new org.
      setAuthedAt(Date.now());
    } catch (e) {
      // 403 "not a member of that org" → you were removed from this org since the
      // orgs[] list was last fetched, so the row you clicked is stale. Don't fail
      // silently (the old behaviour left the dead org sitting in the list): tell
      // the user, then refresh /me so the removed org drops out of the list.
      if (e?.status === 403) {
        toast.error("You're no longer a member of that organization");
        refreshMe();
      } else {
        toast.error('Could not switch organization: ' + String(e?.message || e));
      }
    }
  }, [api, refreshMe]);
  // Create org from the sidebar org-switcher (the only create entry point now).
  const createOrg = useCallback(async (name) => {
    const n = (name || '').trim();
    if (!n) return;
    try {
      const r = await api.post('/v1/auth/orgs', { name: n });
      if (r?.id) {
        try { await api.post('/v1/auth/orgs/switch', { orgId: r.id }, { quiet: true }); } catch { /* stays on current org */ }
        toast.success(`Switched to ${r.name || n}`);
        setAuthedAt(Date.now());
      }
    } catch (e) { /* useApi already toasts */ }
  }, [api]);

  // Auto-accept a share link (`?invite=inv_…`). Fires once we're authed; if the
  // visitor isn't signed in yet the Login gate shows first and this runs right
  // after they sign in (the query param survives the in-place auth flip).
  useEffect(() => {
    if (!sessionAuthed || inviteHandled || typeof window === 'undefined') return;
    const code = new URLSearchParams(location.search).get('invite');
    if (!code) return;
    setInviteHandled(true);
    (async () => {
      try {
        // { quiet: true } — we render the invite-specific toast ourselves so
        // the generic apiErrorSummary toast in useApi doesn't fire alongside it.
        const r = await api.post('/v1/auth/orgs/invites/accept', { code }, { quiet: true });
        toast.success(`Joined ${r.orgName ?? 'organization'}${r.role ? ' as ' + r.role : ''}`);
        setTab('organization');
        setAuthedAt(Date.now());   // refresh sidebar + active org
      } catch (e) {
        // Backend surfaces { code:'invite_email_mismatch', invitedEmail, currentEmail }
        // when the signed-in Google account isn't the invited address. Render
        // the actionable copy from the response body instead of the raw shape.
        const body = e?.body ?? null;
        const msg = body?.code === 'invite_email_mismatch' && body?.invitedEmail
          ? `This invite is for ${body.invitedEmail}. Sign out and sign back in with that Google account to accept.`
          : (body?.error || e?.message || String(e));
        toast.error(msg);
      } finally {
        const u = new URL(location.href); u.searchParams.delete('invite');
        window.history.replaceState({}, '', u.toString());
      }
    })();
  }, [sessionAuthed, inviteHandled, api]);

  // Return leg of the email-verification link. The callbackURL we send is
  // `${origin}/dashboard?verified=1&tab=billing` (absolute and fragment-free —
  // see the send site for why), so Better Auth drops the user back here with the
  // flag already flipped. All this does is clear the params, restore the tab, say
  // so, and bump authedAt to re-read /me (the "email not verified" banner and the
  // plan signals both hang off that snapshot).
  //
  // `verified`/`tab` are OURS and get deleted whenever this is our return. `error`
  // is NOT ours by name: it is generic enough that a future redirect could use it,
  // so it is only consumed when it arrives WITH `verified`, or when the code is
  // one Better Auth emits here. Every other handler follows the same discipline
  // (the card return owns `card`/`card_cs`, the purchase watcher owns
  // `billing`/`cs`, the share link owns `invite`) — a shared param name used to
  // mean whichever effect ran first ate the other's return and the user got no
  // feedback at all.
  useEffect(() => {
    if (!sessionAuthed || typeof window === 'undefined') return;
    const q = new URLSearchParams(location.search);
    const flag = q.get('verified');
    // QUERY STRING only. Better Auth appends `error=<CODE>` to the callbackURL,
    // and the codes are uppercase: TOKEN_EXPIRED, INVALID_TOKEN, USER_NOT_FOUND.
    // The last one names neither "token" nor "verif", so it is matched by name —
    // leaving it in the URL would strand the user with no explanation at all.
    const errCode = q.get('error') || '';
    const ourError = !!errCode && (flag != null || /token|verif|user_not_found/i.test(errCode));
    if (flag == null && !ourError) return;
    // No #fragment survives the round trip, so the tab rides back as a query
    // param. Only a KNOWN key is honoured; anything else is dropped rather than
    // dumped on the "unknown tab" screen. Setting it here also re-syncs the hash,
    // because the tab→hash effect below runs off this same state.
    const wantTab = q.get('tab');
    const knownTab = !!wantTab && Object.prototype.hasOwnProperty.call(TAB_META, wantTab);
    const u = new URL(location.href);
    if (flag != null) u.searchParams.delete('verified');
    if (ourError) u.searchParams.delete('error');
    u.searchParams.delete('tab');
    // The tab has to be written into the FRAGMENT here, in the SAME
    // replaceState. setTab on its own loses a race and the user lands back on
    // Sandboxes (observed, not theorised): the tab→hash effect above is declared
    // first, so on the commit where sessionAuthed flips it runs with the still
    // default tab, sets `#sandboxes`, and QUEUES a hashchange. Our setTab lands
    // next, but that queued event fires afterwards and its handler sets the tab
    // straight back from the hash. replaceState fires no hashchange, so writing
    // the fragment and the state together leaves the two agreeing either way.
    if (knownTab) u.hash = wantTab;
    history.replaceState({}, '', u.toString());
    if (knownTab) setTab(wantTab);
    if (ourError) {
      toast.error('That verification link did not work. Send a new one from the Billing tab.');
      return;
    }
    if (flag === '1') {
      // Deliberately neutral. Better Auth adds no success param of its own, and an
      // already-verified user clicking an old link short-circuits to this SAME
      // redirect — so "just verified" would be wrong on a re-click. Stating the
      // end state is true either way, and re-reading /me is idempotent.
      toast.success('Email address confirmed.');
      setAuthedAt(Date.now());
    }
  }, [sessionAuthed]);

  // Never let the overlay outlive a stalled animation.
  useEffect(() => {
    if (!launching) return;
    const t = setTimeout(() => { setLaunching(false); setLaunchCold(false); }, 9000);
    return () => clearTimeout(t);
  }, [launching]);

  // The sign-in screen is the keyed SECOND child of a fragment in both the
  // signed-out and the signed-in return, so a successful sign-in keeps the
  // same Login instance — and its running launch scene — alive while the
  // dashboard mounts underneath it.
  const loginEl = (!sessionAuthed || launching) ? h(Login, {
    key: 'login',
    launching, cold: launchCold,
    onAuthed: (o) => {
      // Sent here to sign in (/ptxp/app): back there, not into the dashboard.
      const next = safeNext();
      if (next) { window.location.replace(next); return; }
      if (o?.launch) { setLaunchCold(false); setLaunching(true); }
      setSessionAuthed(true); setAuthedAt(Date.now());
    },
    onLaunchDone: () => { setLaunching(false); setLaunchCold(false); },
  }) : null;

  // Already signed in, and asked to go back: go.
  if (sessionAuthed && !launching && safeNext()) {
    window.location.replace(safeNext());
  }
  if (sessionAuthed === null) {
    return h('div', { className: (resolvedTheme === 'light' ? 'pt-light ' : '') + 'min-h-screen flex items-center justify-center text-zinc-600 text-[13px]' }, 'loading…');
  }
  if (!sessionAuthed) return h(React.Fragment, null, null, loginEl);

  let body;
  if      (tab === 'sandboxes') body = h(Sandboxes, { api, me, authedAt });
  else if (tab === 'templates') body = h(Templates, { api, me, authedAt });
  else if (tab === 'runners')   {
    // Bounce a #runners link only on the server's own "off": a /me that came
    // back without features (a hiccup, a restart) must not throw the link away.
    if (!me) body = null;
    else if (typeof me.features?.runnersEnabled !== 'boolean') body = null;
    else if (!me.features?.runnersEnabled) {
      // Off (runners.enabled, or no runner App): GitHub's install redirect
      // lands on Sandboxes, its query dropped so nothing replays it later.
      if (typeof window !== 'undefined') {
        if (location.search) history.replaceState(null, '', location.pathname);
        window.location.hash = 'sandboxes';
      }
      body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Runners are not set up on this deployment.');
    } else body = h(RunnersTab, { api, me, ui: { Drawer, Segmented, SearchInput, EmptyState, EaArt, eaVoxelSvg, SkelRows, CopyButton, Badge, Ico, toast, TerminalPane, confirm } });
  }
  else if (tab === 'browsers')  {
    // Flag-gated like apps: decide only once `me` has loaded, then bounce a
    // deep-link #browsers to sandboxes when Browsers are off.
    if (!me) {
      body = null;
    } else if (!me.features?.browsersEnabled) {
      if (typeof window !== 'undefined') window.location.hash = 'sandboxes';
      body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Browsers are not enabled for this organization.');
    } else {
      body = h(BrowsersTab, { api, me, ui: { Modal, Drawer, Field, Ico, confirm, toast, fmtDate, CopyButton, SkelRows, EmptyState, EaArt, IconBtn } });
    }
  }
  else if (tab === 'apps')      {
    // EXPERIMENTAL, flag-gated. If the flag is off, a deep-link #apps bounces
    // to sandboxes (mirrors the #cluster fall-through). When on, the tab drives
    // /v1/apps with the dashboard's shared UI primitives passed in.
    // `me` is null until the session probe resolves. Redirecting on a falsy
    // flag inside that window bounced every refresh on this tab back to
    // Sandboxes before the features had loaded, so only decide once we know.
    if (!me) {
      body = null;
    } else if (!me.features?.appsEnabled) {
      if (typeof window !== 'undefined') window.location.hash = 'sandboxes';
      body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Apps are not enabled for this organization.');
    } else {
      body = h(AppsTab, { api, me, ui: { Modal, Drawer, Ico, confirm, toast, fmtDate } });
    }
  }
  else if (tab === 'workers') {
    // Granted per org. A deep-link #workers while the runtime is off for this
    // org bounces to sandboxes, mirroring the apps
    // guards — and the same pre-probe `!me` guard, so a refresh on #workers
    // does not bounce just because the flag reads false while `me` is null.
    if (!me) {
      body = null;
    } else if (!me.features?.cellRuntimeEnabled) {
      if (typeof window !== 'undefined') window.location.hash = 'sandboxes';
      body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Workers are not enabled for this org.');
    } else {
      // The Sandboxes list's own primitives, handed over so the two lists cannot
      // drift apart: search box, skeleton rows + remembered row count, the badge
      // tone map, the client-side pager, and the shared Drawer.
      body = h(WorkersTab, { api, ui: { Ico, confirm, toast, fmtDate, SortTh, useSorted, usePaged, TablePager, SearchInput, SkelRows, rowMemo, remRows, stateColour, EmptyState, EaArt, IconBtn, Drawer, Segmented } });
    }
  }
  else if (tab === 'volumes')   {
    // Flag-gated like #apps and #workers, with the same pre-probe `!me` guard so
    // a refresh on #volumes does not bounce while the features are loading.
    if (!me) {
      body = null;
    } else if (!volumesOn(me)) {
      if (typeof window !== 'undefined') window.location.hash = 'sandboxes';
      body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Volumes need object storage on the control plane.');
    } else {
      body = h(VolumesTab, { api, ui: { Ico, confirm, toast, fmtDate, SortTh, useSorted, usePaged, TablePager, SearchInput, SkelRows, rowMemo, remRows, EmptyState, IconBtn, Drawer, Modal } });
    }
  }
  else if (tab === 'inference') {
    // Same pre-probe `!me` guard as #apps/#workers/#volumes.
    if (!me) {
      body = null;
    } else if (me.features?.namedInferenceEnabled === false) {
      body = h(InferenceOff);
    } else {
      body = h(Inference, { api, authedAt });
    }
  }
  else if (tab === 'cluster')   {
    // Anyone deep-linking #cluster gets bounced — the tab is gone, and host
    // fleet management has moved to the operator panel at /_admin/.
    if (typeof window !== 'undefined') window.location.hash = 'sandboxes';
    body = h('div', { className: 'text-zinc-500 text-[13px]' }, 'Cluster management moved to ', h('a', { href: '/_admin/', className: 'underline' }, '/_admin/'), '.');
  }
  // orgId is threaded down to CreditsPanel so a checkout can record its pending
  // session (keyed by org) BEFORE redirecting to Stripe.
  // `me` rides along for the banners at the top of the tab: the email-verification
  // one is a per-user signal, not an org one.
  else if (tab === 'billing')   body = h(Billing,   { api, me, authedAt, orgId: me?.orgId, canManage: me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin' });
  else if (tab === 'limits')    body = h(Billing,   { api, me, authedAt, orgId: me?.orgId, canManage: me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin', initialSub: 'limits' });   // Limits folded into Billing's sub-tabs; deep-link lands on it
  // Same deal for #invoices — a "here is your invoice" email links straight to
  // the table rather than to Billing's overview with a hunt for the sub-tab.
  else if (tab === 'invoices')  body = h(Billing,   { api, me, authedAt, orgId: me?.orgId, canManage: me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin', initialSub: 'invoices' });
  else if (tab === 'apikeys')   body = h(ApiKeys,  { api, me, authedAt });
  // Not flag-gated. The feature switch is the control plane's secrets keyring,
  // which /v1/auth/me does not report, so the tab asks and renders the 503 as
  // the deployment state it is. Reads are open to members; every mutation is
  // owner/admin, and the panel hides what would 403 rather than faking it.
  else if (tab === 'secrets')   body = h(Secrets,  { api, me, authedAt });
  else if (tab === 'webhooks')  body = h(Webhooks,  { api, authedAt });
  else if (tab === 'audit')     body = h(AuditLog,  { api, me, authedAt });
  // `platformAdmin` is the PLATFORM role (me.role), not the org role — the plan
  // panel that lives on this tab needs to tell an operator apart from an owner.
  else if (tab === 'organization') body = h(OrganizationTab, { api, me, toast, confirm, authedAt, platformAdmin: me?.role === 'admin', onAuthedAtBump: () => setAuthedAt(Date.now()), onRefreshMe: refreshMe });
  else if (tab === 'members')   body = h(OrganizationTab, { api, me, toast, confirm, authedAt, platformAdmin: me?.role === 'admin', onAuthedAtBump: () => setAuthedAt(Date.now()), onRefreshMe: refreshMe, view: 'members' });
  else if (tab === 'account')   body = h(Account,   { api, me, onLogout: logout, authedAt, onAuthedAtBump: () => setAuthedAt(Date.now()), onRefreshMe: refreshMe });
  // The user's own referral page — reached from the account footer, not the nav.
  else if (tab === 'referrals') body = h(ReferralsTab, { key: me?.user?.id || 'referrals', api, me, toast, ui: { Card: BillingCard, Stat: BillingStat, Badge, CopyButton, EmptyState, EaArt, InlineError } });
  else body = h('div', { className: 'text-zinc-500' }, 'unknown tab');

  return h(React.Fragment, null, h(ChartThemeCtx.Provider, { value: resolvedTheme },
    h('div', { className: (resolvedTheme === 'light' ? 'pt-light ' : '') + 'flex h-screen overflow-hidden' },
    h(Sidebar, { tab, onTab: (k) => { setTab(k); setNavOpen(false); }, onLogout: logout, api, me, onSwitchOrg: switchOrg, onCreateOrg: createOrg, theme, onSetTheme: setTheme, mobileOpen: navOpen, onMobileClose: () => setNavOpen(false) }),
    h('main', { className: 'flex-1 min-w-0 h-screen overflow-y-auto' },
      h('div', {
        className: 'px-4 md:px-8 lg:px-10 h-14 flex items-center gap-3 border-b border-zinc-900 sticky top-0 z-10 bg-zinc-950/95 backdrop-blur-sm',
      },
        // mobile-only hamburger — opens the sidebar drawer
        h('button', {
          className: 'md:hidden p-2 -ml-2 text-zinc-400 hover:text-zinc-100',
          onClick: () => setNavOpen(true), 'aria-label': 'Open navigation',
        },
          h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
            h('line', { x1: 3, x2: 21, y1: 6, y2: 6 }),
            h('line', { x1: 3, x2: 21, y1: 12, y2: 12 }),
            h('line', { x1: 3, x2: 21, y1: 18, y2: 18 }),
          ),
        ),
        h('h1', { className: 'text-[15px] font-medium text-zinc-100' },
          TAB_META[tab]?.[0] ?? tab),
      ),
      // Only Account (pure profile/password form) keeps a readable column; every
      // other settings page carries tables/wide content and goes full-width.
      h('div', { className: 'px-8 lg:px-10 py-6' + (tab === 'account' ? ' max-w-5xl' : '') },
        h(PendingPurchaseWatcher, { api, me, visible: tab === 'billing',
          canManage: me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin',
          onGranted: () => setAuthedAt(Date.now()) }),
        h(LowCreditBanner, { api, authedAt, onGoBilling: () => setTab('billing'),
          canManage: me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin',
          // These three tabs mount Billing, whose own strip carries the verify line.
          me, onBilling: tab === 'billing' || tab === 'limits' || tab === 'invoices' }),
        // Page-top description strips removed (user feedback: the one-liner
        // under every heading read as clutter and mis-aligned pages like Audit
        // log). TAB_META keeps titles; descriptions stay for tooltips later.
        body,
      ),
    ),
    h(ToastHost, null),
    h(ConfirmHost, null),
  )), loginEl);
}


export default App;
