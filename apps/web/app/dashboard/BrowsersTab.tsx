// @ts-nocheck — verbatim React.createElement port matching the dashboard's
// untyped style (see page.tsx header). Strict types come in the redesign pass.
'use client';

// ── Browsers (dashboard tab) ────────────────────────────────────────────────
// Drives /v1/browsers: one browser = one sandbox running a headless Chromium,
// reachable over a CDP WebSocket URL. Gated on me.features.browsersEnabled.
//
// ISOLATED + REMOVABLE: this file, the import + `tab === 'browsers'` branch,
import { Alert as UiAlert } from '@/components/ui/feedback';
import { ToneBadge } from '@/components/tone-badge';
import { AddIcon } from '@/components/add-icon';
import { reportPageError } from '@/lib/page-error';
import {
  Activity, Fav, LiveCanvas, OpenPage, Svg, TopToasts, badgeClass, blankTab, errText, h, label, noPage, topToast, useBrowserLive,
} from './browser-parts';
import { BrowserView } from './BrowserView';
import { liveWanted, needsRescreen, openViewTab, screencastSize, searchWithView, viewHref, viewIdFromSearch } from './browser-view';
// the TAB_META entry, the `globe` icon and one sidebar entry in page.tsx are
// the whole frontend footprint. Generic primitives arrive through the `ui` prop.
//
// The CDP URL is a secret (its token grants control of the browser). It is only
// fetched on click, held in component state, never written to the list, to
// storage or to the console.

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { NewBrowserPanel } from './NewBrowserPanel';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import { Input, NativeSelect } from '@/components/ui/field';
import { hostOf, tabName, urlLabel } from './browser-tabs';
import { PAGE_STEP, fetchUpTo, medianStart, moreLabel, nextStep, startLabel } from './browser-list';

// unresponsive: Chromium restarts by itself within seconds, so it is polled like a transition.
const TRANSITIONAL = new Set(['starting', 'unresponsive', 'pausing', 'resuming']);

// ── live view ───────────────────────────────────────────────────────────────
// The panel's screen and tab list. The shared pieces (the live session, its canvas, the open-a-page
// card, the activity list) are in browser-parts.tsx; the full-size view is BrowserView.tsx.

// The screen in the panel: a slim bar naming the watched tab above the whole
// page, scaled to fit; a click opens it full size, in a browser tab of its own (BrowserView.tsx).
function LiveScreen({ live, browser, onOpen }) {
  // Frames as big as the screen is on this display (browser-view.ts screencastSize), not the session's default.
  const screenRef = useRef(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => {
    const el = screenRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let last = null;
    const ro = new ResizeObserver(([e]) => {
      const next = screencastSize(e.contentRect, window.devicePixelRatio || 1);
      if (e.contentRect.width > 0 && needsRescreen(last, next)) { last = next; liveRef.current.screencast(next); }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A read that says Chromium did not answer (or is not up yet) does not hide a socket that shows the page
  // (browser-view.ts liveWanted).
  const running = browser.status === 'running' || (liveWanted(browser.status) === 'keep' && (live.state === 'live' || live.state === 'empty'));
  const cur = live.tabs.find((t) => t.id === live.watched);
  const isLive = running && live.state === 'live';
  const empty = noPage(live, browser), blank = blankTab(live, browser);
  const msg = !running ? (browser.status === 'paused' ? 'paused · resume to watch' : browser.status + '…')
    : live.state === 'closed' ? (live.note || 'disconnected') : live.state === 'live' ? (live.switching ? 'loading tab…' : '')
    : empty ? '' : live.note || 'connecting…';
  return h('div', { className: 'brw-view' },
    h('div', { className: 'brw-bar' },
      cur ? h(Fav, { url: cur.url }) : null,
      h('span', { className: 'brw-trunc flex-1' }, cur ? (urlLabel(cur.url) || tabName(cur)) : ''),
      isLive && h('span', { className: 'brw-live' }, h('span', { className: 'brw-dot on' }), 'live')),
    h('div', { ref: screenRef, className: 'brw-screen' + (isLive ? ' is-live' : ' is-dim'), role: isLive ? 'button' : undefined, tabIndex: isLive ? 0 : -1,
      'aria-label': isLive ? 'open the live view in a new tab' : undefined,
      onClick: () => isLive && onOpen(), onKeyDown: (e) => { if (isLive && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } } },
      h(LiveCanvas, { live, className: 'brw-canvas' }),
      isLive && !live.switching && !blank && h('div', { className: 'brw-hover' }, h(Svg, { n: 'max', s: 15 }), 'open in a new tab'),
      (empty || blank) && h('div', { className: 'brw-msg' }, h(OpenPage, { live, blank, onOpened: onOpen })),
      msg && h('div', { className: 'brw-msg' },
        running && live.state !== 'closed' && h('span', { className: 'brw-dot wait' }),
        !running && browser.status === 'paused' && h(Svg, { n: 'pause', s: 13 }),
        h('span', null, msg),
        running && live.state === 'closed' && h(Button, { variant: 'ghost', size: 'sm', onClick: (e) => { e.stopPropagation(); live.restart(); } }, 'Reconnect'))));
}

// Clicking a row switches the screen to that tab and stops following the agent.
const TAB_FOLD = 4;
function TabList({ live }) {
  const [all, setAll] = useState(false);
  const agentTab = live.tabs.find((t) => t.id === live.agent);
  const ordered = [agentTab, ...live.tabs.filter((t) => t.id !== live.agent)].filter(Boolean);
  const shown = all ? ordered : ordered.slice(0, TAB_FOLD);
  return h('div', { className: 'brw-tabs' },
    shown.map((t) => h('button', { key: t.id, className: 'brw-tab-row' + (t.id === live.watched ? ' on' : ''), title: t.url,
      'aria-current': t.id === live.watched ? 'true' : undefined, onClick: () => live.show(t.id) },
      h(Fav, { url: t.url }),
      h('span', { className: 'brw-trunc flex-1 text-left' }, tabName(t)),
      t.id === live.agent ? h('span', { className: 'brw-agent' }, 'agent') : h('span', { className: 'brw-host' }, hostOf(t.url)))),
    ordered.length > TAB_FOLD && h('button', { className: 'brw-more', onClick: () => setAll(!all) }, all ? 'Show fewer' : `Show all ${ordered.length} tabs`));
}

const FollowToggle = ({ live }) => h('button', { className: 'brw-follow' + (live.follow ? ' on' : ''), 'aria-pressed': live.follow,
  title: 'Show whichever tab the agent is using', onClick: () => live.setFollow(!live.follow) }, h(Svg, { n: 'follow', s: 12 }), 'Follow agent');

// ── connect ─────────────────────────────────────────────────────────────────
// The URL is a secret: it is copied straight to the clipboard and only shown
// masked. If the clipboard is refused, it is shown in full in the field instead.
function Connect({ api, ui, browser, onRotated }) {
  const [shown, setShown] = useState(null);      // { masked, full? }
  const [busy, setBusy] = useState(false);
  useEffect(() => { setShown(null); }, [browser.id]);

  const mint = async (body, done, sub) => {
    setBusy(true);
    try {
      const r = await api.post(`/v1/browsers/${browser.id}/cdp-url`, body, { quiet: true });
      const masked = r.cdp_url.replace(/([?&]t=)[^&]+/, '$1••••••••••');
      try { await navigator.clipboard.writeText(r.cdp_url); setShown({ masked }); topToast(done, sub); }
      catch { setShown({ masked, full: r.cdp_url }); topToast('URL ready', 'copy it from the field'); }
      return true;
    } catch (e) { ui.toast.error(errText(e)); return false; }
    finally { setBusy(false); }
  };
  const rotate = async () => {
    if (!await ui.confirm({
      title: 'Rotate connection URL?',
      body: 'Every existing URL for this browser stops working. Anything connected with an old URL must reconnect.',
      confirmLabel: 'Rotate', danger: true,
    })) return;
    if (await mint({ rotate: true }, 'URL rotated and copied', 'old URLs stopped working')) onRotated?.();
  };
  return h('div', { className: 'flex items-center gap-1.5' },
    h(Input, { readOnly: true, spellCheck: false, autoComplete: 'off', className: 'flex-1', style: { minWidth: 0 },
      value: shown ? (shown.full || shown.masked) : '', placeholder: 'wss://… · a fresh URL is minted on copy',
      onFocus: (e) => e.target.select() }),
    h(Button, { variant: 'accent', disabled: busy || browser.status === 'failed', onClick: () => mint({}, 'CDP URL copied', 'expires in 1 h') },
      h(Svg, { n: 'copy', s: 13 }), busy ? 'Working…' : 'Copy'),
    browser.status === 'running' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Rotate: every older URL stops working', 'aria-label': 'rotate URL', disabled: busy, onClick: rotate },
      h(Svg, { n: 'rotate', s: 15 })));
}

// ── detail drawer ───────────────────────────────────────────────────────────
function BrowserDrawer({ api, ui, id, onClose, onChanged, act, pending, onFull }) {
  const { Drawer } = ui;
  const [b, setB] = useState(null);
  const [sbx, setSbx] = useState(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get(`/v1/browsers/${id}`, { quiet: true })
      .then((r) => { if (!cancelled) { setB(r); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, id, tick, pending]);

  // Size comes from the browser's sandbox.
  useEffect(() => {
    if (!b?.sandbox_id) return;
    let cancelled = false;
    api.get(`/v1/sandboxes/${b.sandbox_id}`, { quiet: true }).then((s) => { if (!cancelled) setSbx(s); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api, b?.sandbox_id]);

  useEffect(() => {
    if (!b || !TRANSITIONAL.has(b.status)) return;
    const t = setInterval(() => setTick((x) => x + 1), 3000);
    return () => clearInterval(t);
  }, [b]);

  // The socket opens once this read says running: a list row may be older than a pause, and a socket resumes it.
  const live = useBrowserLive(api, b || { id, status: 'starting' });
  const busy = pending[id];
  const status = busy ? busy.replace('…', '') : b?.status;
  const ram = sbx ? (sbx.ramMb ?? sbx.ram_mb) : null;
  const copyId = async (what, v) => { try { await navigator.clipboard.writeText(v); topToast(what + ' copied'); } catch {} };

  const title = h('span', { className: 'inline-flex items-center gap-3' },
    h('span', null, b ? label(b) : 'Browser'),
    b && h(ToneBadge, { cls: badgeClass(b.status) }, status));
  const actions = b && h(React.Fragment, null,
    b.status !== 'failed' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Open in a new tab', 'aria-label': 'open in a new tab', onClick: onFull }, h(Svg, { n: 'max', s: 15 })),
    b.status === 'running' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Save to profile', 'aria-label': 'save to profile', disabled: !!busy, onClick: () => setSaving(true) }, h(Svg, { n: 'save', s: 15 })),
    b.status === 'running' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Pause', 'aria-label': 'pause', disabled: !!busy, onClick: () => act(b, 'pause') }, h(Svg, { n: 'pause', s: 15 })),
    b.status === 'paused' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Resume', 'aria-label': 'resume', disabled: !!busy, onClick: () => act(b, 'resume') }, h(Svg, { n: 'play', s: 15 })),
    h(Button, { variant: 'danger-ghost', size: 'sm', icon: true, title: 'Delete', 'aria-label': 'delete', disabled: !!busy, onClick: async () => { if (await act(b, 'delete')) onClose(); } }, h(Svg, { n: 'trash', s: 15 })));

  const section = (name, extra, body) => h('div', { className: 'mt-7' },
    h('div', { className: 'flex items-baseline mb-2' }, h('div', { className: 'label flex-1', style: { marginBottom: 0 } }, name), extra),
    body);

  return h(Drawer, { title, actions, onClose, width: 'min(560px, 94vw)' },
    err && h('div', { className: 'text-[13px] text-red-300' }, err),
    !b && !err && h('div', { className: 'text-[13px] text-zinc-500' }, 'loading…'),
    b && h(React.Fragment, null,
      b.status !== 'failed' && h(LiveScreen, { live, browser: b, onOpen: onFull }),
      b.status === 'failed' && h(UiAlert, { variant: 'destructive' }, b.last_error || 'the browser failed to start'),
      h('div', { className: 'brw-meta' },
        b.region && h('span', null, h(Svg, { n: 'globe' }), b.region),
        sbx?.cpu != null && h('span', null, h(Svg, { n: 'cpu' }), sbx.cpu + ' vCPU'),
        ram != null && h('span', null, h(Svg, { n: 'mem' }), (ram / 1024).toFixed(ram % 1024 ? 1 : 0) + ' GiB'),
        h('span', null, h(Svg, { n: 'clock' }), ui.fmtDate(b.created_at)),
        b.started_in_ms != null && h('span', { title: 'How long the create took, from the request to taking CDP connections' },
          h(Svg, { n: 'rotate' }), 'started in ' + startLabel(b.started_in_ms))),
      live.tabs.length > 0 && section('Tabs · ' + live.tabs.length, h(FollowToggle, { live }), h(TabList, { live })),
      b.status !== 'failed' && section('Activity', null, h(Activity, { trail: live.trail })),
      section('Connect', null, h(Connect, { api, ui, browser: b, onRotated: () => { live.restart(); setTick((x) => x + 1); } })),
      h('div', { className: 'brw-ids' },
        h('button', { title: 'copy browser id', onClick: () => copyId('Browser id', b.id) }, h('span', null, b.id), h(Svg, { n: 'copy', s: 12 })),
        b.sandbox_id && h('button', { title: 'copy sandbox id', onClick: () => copyId('Sandbox id', b.sandbox_id) }, h('span', null, b.sandbox_id), h(Svg, { n: 'copy', s: 12 }))),
      saving && h(SaveProfileModal, { api, ui, browser: b, onClose: () => setSaving(false) }),
    ),
  );
}

// ── saved profiles ──────────────────────────────────────────────────────────
// The org's profiles for a picker; an empty list while they load or if the call fails.
function useProfiles(api) {
  const [profiles, setProfiles] = useState([]);
  useEffect(() => {
    let cancelled = false;
    api.get('/v1/browsers/profiles?limit=200', { quiet: true })
      .then((r) => { if (!cancelled) setProfiles(r.rows || []); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api]);
  return profiles;
}

// Saves the browser's cookies and localStorage into an existing profile, or a new one by name.
function SaveProfileModal({ api, ui, browser, onClose }) {
  const { Modal, Field, toast } = ui;
  const profiles = useProfiles(api);
  const [target, setTarget] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const isNew = target === '';

  const save = async () => {
    if (isNew && !name.trim()) { setErr('Name the new profile.'); return; }
    setBusy(true); setErr('');
    try {
      const pid = isNew ? (await api.post('/v1/browsers/profiles', { name: name.trim() }, { quiet: true })).id : target;
      const p = await api.post(`/v1/browsers/${browser.id}/save-profile`, { profile_id: pid }, { quiet: true });
      toast.success(`saved ${p.cookie_count} cookies to ${p.name}`);
      onClose();
    } catch (e) { setErr(errText(e)); setBusy(false); }
  };

  return h(Modal, {
    title: 'Save to profile',
    onClose: busy ? () => {} : onClose,
    footer: h(React.Fragment, null,
      h(Button, { variant: 'secondary', disabled: busy, onClick: onClose }, 'Cancel'),
      h(Button, { variant: 'accent', disabled: busy, onClick: save }, h(BusyLabel, { busy, idle: 'Save', working: 'Saving…' })),
    ),
  },
    h(Field, { label: 'Profile' },
      h(NativeSelect, { className: 'w-full', value: target, disabled: busy, onChange: (e) => setTarget(e.target.value) },
        h('option', { value: '' }, 'New profile'),
        profiles.map((p) => h('option', { key: p.id, value: p.id }, p.name)))),
    isNew && h(Field, { label: 'Name' },
      h(Input, { className: 'w-full', value: name, disabled: busy, maxLength: 64, autoFocus: true,
        placeholder: 'work', onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) save(); } })),
    h('div', { className: 'text-[12px] text-zinc-500' }, 'Saves cookies and localStorage, replacing what the profile held. A profile signs in without a password: keep it private.'),
    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-300 mt-2' }),
  );
}

// ── tab ─────────────────────────────────────────────────────────────────────
export function BrowsersTab({ api, me, ui }) {
  const { Ico, confirm, toast, fmtDate, Field, SkelRows, EmptyState, EaArt, IconBtn } = ui;
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [pending, setPending] = useState({});   // id -> 'pausing…' | 'resuming…' | 'deleting…'
  // The newest `want` browsers, read page by page (browser-list.ts); `total` is every one.
  const [want, setWant] = useState(PAGE_STEP);
  const [total, setTotal] = useState(0);

  const reload = useCallback(() => setTick((x) => x + 1), []);

  // The full-size view: `?browser=<id>` (browser-view.ts), pushed on open so Back closes it.
  const [viewId, setViewId] = useState(() => (typeof window === 'undefined' ? null : viewIdFromSearch(window.location.search)));
  useEffect(() => {
    const read = () => setViewId(viewIdFromSearch(window.location.search));
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);
  const openView = useCallback((id) => {
    setOpenId(null);
    history.pushState({ ptBrowserView: id }, '', window.location.pathname + searchWithView(window.location.search, id) + window.location.hash);
    setViewId(id);
  }, []);
  // "Open" and "Launch & open": the full-size view in a browser tab of its own (Chrome-like, as a browser
  // is), at its own address (viewHref). A browser that blocks the tab gets the view here instead.
  const openFull = useCallback((bid) => { if (!openViewTab((u, t) => window.open(u, t), viewHref(bid))) openView(bid); }, [openView]);
  // Launch & open's tab is opened inside the click, while the create runs (a tab opened once it answers is
  // a popup the browser blocks), on a page that says so; it goes to the new browser's view once it answers.
  const launchTab = useCallback(() => {
    const w = openViewTab((u, t) => window.open(u, t), 'about:blank');
    try {
      if (w) { w.document.title = 'Launching a browser…'; w.document.body.style.cssText = 'margin:0;background:#09090b;color:#a1a1aa;font:14px system-ui;display:grid;place-items:center;height:100vh'; w.document.body.textContent = 'Launching a browser…'; }
    } catch { /* not ours to write: it still goes to the view */ }
    return w;
  }, []);
  const closeView = useCallback(() => {
    // Opened from here: Back returns to the list as it was. Opened from a link: drop the param.
    if (history.state?.ptBrowserView) history.back();
    else history.replaceState(null, '', window.location.pathname + searchWithView(window.location.search, null) + window.location.hash);
    setViewId(null);
    reload();
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    fetchUpTo((url) => api.get(url, { quiet: true }), '/v1/browsers', want)
      .then((r) => { if (!cancelled) { setRows(r.rows); setTotal(r.total); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(reportPageError(e, errText(e))); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, tick, want]);

  // Poll while any row is in flight.
  useEffect(() => {
    if (!rows.some((b) => TRANSITIONAL.has(b.status))) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [rows, reload]);

  const setBusy = (id, v) => setPending((p) => { const n = { ...p }; if (v) n[id] = v; else delete n[id]; return n; });

  // Returns true when the action went through.
  const act = async (b, kind) => {
    if (kind === 'delete') {
      if (!await confirm({
        title: `Delete browser "${label(b)}"?`,
        body: 'The browser and its profile (cookies, logins, storage) are deleted permanently. This cannot be undone.',
        confirmLabel: 'Delete', danger: true,
      })) return false;
    }
    setBusy(b.id, kind === 'pause' ? 'pausing…' : kind === 'resume' ? 'resuming…' : 'deleting…');
    try {
      if (kind === 'delete') await api.del(`/v1/browsers/${b.id}`, { quiet: true });
      else await api.post(`/v1/browsers/${b.id}/${kind}`, {}, { quiet: true });
      return true;
    } catch (e) { toast.error(errText(e)); return false; }
    finally { setBusy(b.id, null); reload(); }
  };

  const cols = 6;
  const median = medianStart(rows);
  return h(React.Fragment, null,
    h(TopToasts),
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'flex-1 text-[13px] text-zinc-500' },
        median && h('span', { title: 'Median of how long these browsers took to start, from the request to taking CDP connections' },
          'Median start ', h('span', { className: 'text-zinc-300 tabular-nums' }, startLabel(median.ms)), ` · ${median.n} browser${median.n === 1 ? '' : 's'}`)),
      // An empty list's own empty state carries the one "New browser"; while
      // loading the header keeps its place hidden so nothing flashes or shifts.
      // A failed load keeps it, so there is always a way to create.
      h(Button, { variant: 'accent', className: 'whitespace-nowrap' + (rows.length === 0 && !err ? ' invisible' : ''),
        'aria-hidden': rows.length === 0 && !err ? true : undefined, tabIndex: rows.length === 0 && !err ? -1 : undefined,
        onClick: () => setShowNew(true) }, h(AddIcon), 'New browser'),
    ),

    !loading && rows.length === 0 && !err
      ? h(EmptyState, {
          art: EaArt.browser(), title: 'No browsers yet',
          hint: 'A browser is a headless Chromium you drive over CDP, with a profile that persists across pauses.',
          action: h(Button, { variant: 'accent', onClick: () => setShowNew(true) }, h(AddIcon), 'New browser'),
        })
      : h(Frame, { className: 'overflow-x-auto' },
          h('table', { className: 'w-full data-table' },
            h('thead', { className: 'bg-zinc-950 text-zinc-500' },
              h('tr', null,
                h('th', null, 'browser'), h('th', null, 'status'), h('th', { title: 'How long the create took' }, 'start'), h('th', null, 'region'), h('th', null, 'created'),
                h('th', { className: 'text-right' }, 'actions'))),
            h('tbody', { className: 'divide-y divide-zinc-900' },
              loading && rows.length === 0
                ? h('tr', null, h('td', { colSpan: cols, className: 'py-8 text-center text-zinc-500' }, 'loading…'))
                : rows.map((b) => {
                    const busy = pending[b.id];
                    return h('tr', { key: b.id, className: 'cursor-pointer hover:bg-zinc-950/40', onClick: () => setOpenId(b.id) },
                      h('td', { className: 'text-zinc-200 ' + (b.name ? '' : 'font-mono text-[13px]') }, label(b)),
                      h('td', null, h(ToneBadge, { cls: badgeClass(b.status) }, busy || b.status)),
                      h('td', { className: 'text-zinc-400 text-[13px] tabular-nums whitespace-nowrap' }, startLabel(b.started_in_ms)),
                      h('td', { className: 'text-zinc-400 text-[13px]' }, b.region || '—'),
                      h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(b.created_at)),
                      h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                        b.status === 'running' && h(IconBtn, { icon: 'pause', label: 'pause', disabled: !!busy, onClick: () => act(b, 'pause') }),
                        b.status === 'paused' && h(IconBtn, { icon: 'resume', label: 'resume', disabled: !!busy, onClick: () => act(b, 'resume') }),
                        b.status !== 'failed' && h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Open in a new tab', 'aria-label': 'open ' + label(b) + ' in a new tab', onClick: () => openFull(b.id) }, h(Svg, { n: 'max', s: 15 })),
                        h(IconBtn, { icon: 'trash', label: 'delete', danger: true, disabled: busy === 'deleting…', onClick: () => act(b, 'delete') }),
                      ));
                  })))),

    // A list longer than what is shown says so, and how to see more.
    !err && moreLabel(rows.length, total) && h('div', { className: 'flex items-center justify-between mt-3 text-[12px] text-zinc-500' },
      h('span', null, moreLabel(rows.length, total) + ' · newest first'),
      h(Button, { variant: 'ghost', size: 'sm', onClick: () => setWant((w) => w + nextStep(rows.length, total)) },
        `Show ${nextStep(rows.length, total)} more`)),

    showNew && h(NewBrowserPanel, { api, ui, me, onClose: () => setShowNew(false), onLaunch: launchTab,
      // Launch & open: the new browser's full-size view (BrowserView.tsx), where a click on the page takes
      // control, in the tab the click opened; without one (blocked), here, while the panel is still open.
      onCreated: (b, open, tab) => {
        if (open) setShowNew(false);
        if (b?.id && tab && !tab.closed) tab.location.replace(viewHref(b.id)); else if (open && b?.id) openView(b.id);
        reload();
      } }),
    openId && !viewId && h(BrowserDrawer, { api, ui, id: openId, act, pending,
      onClose: () => setOpenId(null), onChanged: reload, onFull: () => openFull(openId) }),
    viewId && h(BrowserView, { api, ui, id: viewId, act, pending, onClose: closeView }),
  );
}
