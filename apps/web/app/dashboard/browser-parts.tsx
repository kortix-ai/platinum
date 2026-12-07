// @ts-nocheck — the dashboard's untyped React.createElement style (see page.tsx header), like BrowsersTab.tsx.
'use client';

// The pieces the browser panel (BrowsersTab.tsx) and the full-size view (BrowserView.tsx) share:
// icons, a tab's monogram, the canvas every live frame is painted into, the top toasts, the activity
// list, the "open a page" card, and the live session for one browser.

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft, ArrowRight, ArrowClockwise, ArrowsClockwise, ArrowsIn, ArrowsOut, Camera, CaretDown, Check, Clock, CopySimple as Copy,
  CornersOut, Cpu, Crosshair, Cursor, DotsThree, Eye, FloppyDisk, Globe, Hand, Info, Link, Lock, LockSimple, MagnifyingGlass, Memory, Pause, Play, Plus,
  Robot, ShareNetwork, SidebarSimple, Trash, User, Warning, X,
} from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { normalizeAddress } from './live-session';
import { ago, hostOf, isEmptyTab } from './browser-tabs';
import { addressTarget, hueOf, liveWanted } from './browser-view';
import { useLiveView } from './use-live';
import { DRIVE_LINK, takePrimed } from './live-prime';

export const h = React.createElement as any;

export const label = (b) => b.name || b.id;
export const errText = (e) => String(e?.body?.error || e?.message || e);
// running = run style, paused = stopped style, failed = error, in flight = muted.
export const badgeClass = (s) =>
  s === 'running' ? 'b-run' : s === 'paused' ? 'b-stop' : s === 'failed' ? 'b-err' : 'b-mut';

// ── icons: Phosphor, the site's one icon set. `Svg({ n, s })` keeps the old call shape. ──
const ICONS = {
  globe: Globe, cpu: Cpu, mem: Memory, clock: Clock, copy: Copy, rotate: ArrowsClockwise, max: CornersOut, lock: Lock,
  follow: Crosshair, pointer: Cursor, plus: Plus, x: X, arrow: ArrowRight, chev: CaretDown, pause: Pause, play: Play,
  trash: Trash, check: Check, save: FloppyDisk, back: ArrowLeft, fwd: ArrowRight, reload: ArrowClockwise,
  camera: Camera, share: ShareNetwork, link: Link, full: ArrowsOut, unfull: ArrowsIn, panel: SidebarSimple, warn: Warning,
  agent: Robot, you: User, hand: Hand, more: DotsThree, eye: Eye, info: Info, padlock: LockSimple, search: MagnifyingGlass,
};
export function Svg({ n, s = 14 }) {
  return h(ICONS[n], { size: s, 'aria-hidden': true });
}

// ── a tab's monogram: the host's first letter, tinted by host (browser-view.ts hueOf) ──
export function Fav({ url, tint }) {
  const host = /^https?:/i.test(url || '') ? hostOf(url) : '';
  const letter = (host.replace(/^www\./, '')[0] || '•').toUpperCase();
  const hue = tint ? hueOf(url) : -1;
  return h('span', { className: 'brw-fav' + (hue >= 0 ? ' tinted' : ''), style: hue >= 0 ? { '--fav-h': hue } : undefined, 'aria-hidden': true }, letter);
}

// ── top toasts (browser actions only; the dashboard's own toasts stay bottom-right) ──
let pushTop = null;
export function TopToasts() {
  const [list, setList] = useState([]);
  useEffect(() => {
    pushTop = (text, sub) => {
      const k = Math.random();
      setList((l) => [...l, { k, text, sub }]);
      setTimeout(() => setList((l) => l.map((t) => (t.k === k ? { ...t, out: true } : t))), 2600);
      setTimeout(() => setList((l) => l.filter((t) => t.k !== k)), 2900);
    };
    return () => { pushTop = null; };
  }, []);
  if (typeof document === 'undefined') return null;
  return createPortal(h('div', { className: 'brw-toasts', role: 'status', 'aria-live': 'polite' },
    list.map((t) => h('div', { key: t.k, className: 'brw-toast' + (t.out ? ' out' : '') },
      h(Svg, { n: 'check', s: 14 }), h('span', null, t.text), t.sub && h('span', { className: 'sub' }, t.sub)))), document.body);
}
export const topToast = (text, sub) => pushTop?.(text, sub);

// ── the live session of one browser ─────────────────────────────────────────
// The viewer is the shared live session (live-session.ts, through use-live.ts), the same one the
// embeddable page (app/live) runs. It watches and drives over a drive live link, never the browser's
// CDP URL: a control link that may also open, close and move tabs (apps/api liveScope.ts), so the tab
// strip, the address bar, back, forward and reload all go on that one link, and keep working while this
// page holds a handoff (which holds the browser's CDP URL, as it holds the agent's). Nothing stands in for
// it: a control link refuses every tab-strip call ("a control live link sends input and watches, nothing
// else"), so an API that refuses the drive mode is the view's error, said in words (DRIVE_REFUSED).
// `extra`: the live link's Platinum.* events (a handoff started or ended) and its open socket.
export const DRIVE_REFUSED = 'The live view needs a drive live link (to open tabs and go to addresses), and the API refused one';
// The first link of a full-size view opened at its own address was asked for as the page loaded
// (live-prime.ts): it is taken once, and asked for again the usual way if that one failed.
// `screen` (the full-size view, a headful browser): a view link is minted beside it for the display stream's URL.
// A drive link has no display stream (apps/api live.ts screenFor): it can send a tab to a private address that
// its own view then hides, and the display would show it. The view link carries pixels only; the person's input
// stays on the drive link. A view link that fails to mint leaves the screencast.
export async function mintDrive(api, browserId, opts = {}) {
  let r;
  const early = takePrimed(browserId, 'link');
  if (early) r = await early.catch(() => null);
  if (!r?.cdp_url) {
    try { r = await api.post(`/v1/browsers/${browserId}/live-url`, DRIVE_LINK, { quiet: true }); }
    catch (e) { if (e?.status === 400) throw new Error(`${DRIVE_REFUSED}: ${errText(e)}`); throw e; }
  }
  let screen = null;
  if (opts.screen) {
    try { screen = (await api.post(`/v1/browsers/${browserId}/live-url`, { mode: 'view', ttl_seconds: 900 }, { quiet: true })).screen_url ?? null; }
    catch { screen = null; }
  }
  return { url: r.cdp_url, exp: r.expires_at, screen };
}
export function useBrowserLive(api, browser, extra = {}, opts = {}) {
  return useLiveView({
    ...extra,
    key: browser.id,
    // Kept through a read of `unresponsive` or `starting` (browser-view.ts liveWanted): one slow probe of
    // Chromium in the guest must not close a socket that works.
    active: liveWanted(browser.status),
    mint: () => mintDrive(api, browser.id, { screen: !!opts.screen && !!browser.headful }),
  });
}

// A canvas that receives every frame; a newly mounted one starts on the newest frame.
export function LiveCanvas({ live, innerRef, ...props }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current, src = live.last.current;
    if (src && src.width > 1) { el.width = src.width; el.height = src.height; el.getContext('2d').drawImage(src, 0, 0); }
    live.canvases.current.add(el);
    if (innerRef) innerRef.current = el;
    return () => { live.canvases.current.delete(el); };
  }, [live]);
  return h('canvas', { ref, ...props });
}

export const dotClass = (live, status) => 'brw-dot ' + (status !== 'running' ? 'off' : live.state === 'live' || live.state === 'empty' ? 'on' : live.state === 'closed' ? 'off' : 'wait');

/** Running and connected, but no page to show: no tab is open, or only Chromium's own pages. */
export const noPage = (live, browser) => browser.status === 'running' && live.state === 'empty';
/** The shown tab is an empty New Tab (browser-tabs.ts isEmptyTab: an untitled blank page, or Chromium's New
 *  Tab page, never shown), so the view asks where to go. */
export const blankTab = (live, browser) => browser.status === 'running' && live.state === 'live' && !live.switching
  && isEmptyTab(live.tabs.find((t) => t.id === live.watched));

// No page to show, or a blank one: an address field that opens the page here. An address goes to the
// blank tab, or a new tab when none is open; nothing typed opens a blank tab. With `search`, words
// that are not an address search the web (browser-view.ts addressTarget).
const FAILED = 'The page did not open.';
export function OpenPage({ live, blank, autoFocus, onOpened, search }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const go = async (e) => {
    e.preventDefault(); e.stopPropagation();
    const t = text.trim();
    const to = search ? addressTarget(t)?.url : t;
    if (t && !search && !normalizeAddress(t)) { setErr('Type a web address, such as example.com.'); return; }
    if (!t && blank) { setErr('Type a web address to go to.'); return; }
    setBusy(true); setErr('');
    const ok = to ? await live.navigate(to) : !!(await live.openTab());
    setBusy(false);
    if (ok) { setText(''); onOpened?.(); } else setErr(FAILED);
  };
  return h('form', { className: 'brw-open', onSubmit: go, onClick: (e) => e.stopPropagation(), onMouseDown: (e) => e.stopPropagation(), onKeyDown: (e) => e.stopPropagation() },
    h('div', { className: 'brw-open-title' }, blank ? 'New Tab' : 'No page is open'),
    h('div', { className: 'brw-open-sub' }, blank ? 'Go to an address to start.' : 'Open one to watch it and use it here.'),
    h('div', { className: 'brw-open-row' },
      h('input', { className: 'brw-open-input', value: text, autoFocus, disabled: busy, spellCheck: false, autoComplete: 'off',
        'aria-label': 'Address to open', placeholder: search ? 'Search or type a URL' : blank ? 'example.com' : 'example.com, or leave empty for a blank tab',
        onChange: (e) => { setText(e.target.value); setErr(''); } }),
      h(Button, { type: 'submit', variant: 'accent', size: 'sm', disabled: busy }, busy ? 'Opening…' : blank ? 'Go' : 'Open page')),
    // A refusal's own words (the live session's note) when the browser said why.
    err && h('div', { className: 'brw-open-err', role: 'alert' }, err === FAILED && live.note ? live.note : err));
}

// ── activity: the browser's tab events, newest first ─────────────────────────
const KIND_ICON = { open: 'plus', close: 'x', nav: 'arrow', title: 'globe' };
export function Activity({ trail, fold = 6 }) {
  const [more, setMore] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(t); }, []);
  if (!trail.length) return h('div', { className: 'text-[12px] text-zinc-500' }, 'Nothing yet. Tabs and page loads appear here.');
  const rows = more || !fold ? trail : trail.slice(0, fold);
  return h('div', { className: 'brw-tl' },
    rows.map((r, i) => h('div', { key: r.k, className: 'brw-tl-row' + (i === 0 ? ' first' : '') },
      h('span', { className: 'brw-tl-ic k-' + r.kind }, h(Svg, { n: KIND_ICON[r.kind] || 'arrow', s: 11 })),
      h('span', { className: 'brw-trunc flex-1 ' + (i === 0 ? 'text-zinc-100' : 'text-zinc-400') }, r.text,
        r.host && h('span', { className: 'text-zinc-500' }, '  ' + r.host)),
      h('span', { className: 'brw-tm' }, ago(r.at, Math.max(now, r.at || 0))))),
    fold > 0 && trail.length > fold && h('button', { className: 'brw-more', onClick: () => setMore(!more) }, more ? 'Show less' : `${trail.length - fold} earlier`));
}
