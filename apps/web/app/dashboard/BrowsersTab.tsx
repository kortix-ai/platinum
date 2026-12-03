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
// the TAB_META entry, the `globe` icon and one sidebar entry in page.tsx are
// the whole frontend footprint. Generic primitives arrive through the `ui` prop.
//
// The CDP URL is a secret (its token grants control of the browser). It is only
// fetched on click, held in component state, never written to the list, to
// storage or to the console.

import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  ArrowRight, ArrowsClockwise, CaretDown, Check, Clock, CopySimple as Copy, CornersOut, Cpu, Crosshair, Cursor,
  FloppyDisk, Globe, Lock, Memory, Pause, Play, Plus, Trash, X,
} from '@phosphor-icons/react';
import { createPortal } from 'react-dom';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { Checkbox } from '@/components/ui/choice';
import { DEFAULT_FORM, IDLE_MAX, IDLE_PRESETS, PLATFORMS, PROXY_COUNTRIES, buildCreateBody, countriesByName, countryLabel, curlFor, residentialNote, startSeconds } from './browser-create';
import { Button, Segmented } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import { Input, NativeSelect } from '@/components/ui/field';
import { addKnown, agentOf, ago, applyEvent, hostOf, seedEntries, tabName, urlLabel } from './browser-tabs';
import { PAGE_STEP, fetchUpTo, medianStart, moreLabel, nextStep, startLabel } from './browser-list';

const h = React.createElement as any;

// unresponsive: Chromium restarts by itself within seconds, so it is polled like a transition.
const TRANSITIONAL = new Set(['starting', 'unresponsive', 'pausing', 'resuming']);

// running = run style, paused = stopped style, failed = error, in flight = muted.
const badgeClass = (s) =>
  s === 'running' ? 'b-run' : s === 'paused' ? 'b-stop' : s === 'failed' ? 'b-err' : 'b-mut';

const label = (b) => b.name || b.id;

const errText = (e) => String(e?.body?.error || e?.message || e);

// ── icons: Phosphor, the site's one icon set. `Svg({ n, s })` keeps the old call shape. ──
const ICONS = {
  globe: Globe, cpu: Cpu, mem: Memory, clock: Clock, copy: Copy, rotate: ArrowsClockwise, max: CornersOut, lock: Lock,
  follow: Crosshair, pointer: Cursor, plus: Plus, x: X, arrow: ArrowRight, chev: CaretDown, pause: Pause, play: Play,
  trash: Trash, check: Check, save: FloppyDisk,
};
function Svg({ n, s = 14 }) {
  return h(ICONS[n], { size: s, 'aria-hidden': true });
}

// ── top toasts (browser actions only; the dashboard's own toasts stay bottom-right) ──
let pushTop = null;
function TopToasts() {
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
  return createPortal(h('div', { className: 'brw-toasts' },
    list.map((t) => h('div', { key: t.k, className: 'brw-toast' + (t.out ? ' out' : '') },
      h(Svg, { n: 'check', s: 14 }), h('span', null, t.text), t.sub && h('span', { className: 'sub' }, t.sub)))), document.body);
}
const topToast = (text, sub) => pushTop?.(text, sub);

// ── live view ───────────────────────────────────────────────────────────────
// Native viewer over the browser's own CDP socket (a short-lived token minted
// here, held only in memory and in the socket URL; never rendered or logged).
// One browser-level socket carries everything: Target.* events drive the tab
// list, follow mode and activity; one flattened page session at a time carries
// Page.screencastFrame JPEGs into every mounted canvas and Input.* events back.
//
// Steel's own /v1/sessions/cast route cannot be used: it derives the session id
// from "/sessions/<id>/cast" but registers only "/v1/sessions/cast", so every
// upgrade is refused. Plain CDP needs no cooperation from that route.
//
// What the agent is doing is inferred (browser-tabs.ts): CDP emits NO event when
// a tab is brought to front (Page.bringToFront / Target.activateTarget produce
// nothing on the browser socket). The agent's tab is the one with the newest
// open, URL or title change, or attach by another client; tabs open before the
// view connected are dated by their page's navigation start. Clicks and typing
// from another client are not visible over CDP at all, so the activity list
// only carries tab and navigation events.
const SHOT = { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 };
const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const b64Blob = (b64) => {
  const bin = atob(b64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: 'image/jpeg' });
};
const TRAIL_MAX = 60;
const PROBE_MS = 2500;

function Fav({ url }) {
  const host = /^https?:/i.test(url || '') ? hostOf(url) : '';
  const letter = (host.replace(/^www\./, '')[0] || '•').toUpperCase();
  return h('span', { className: 'brw-fav' }, letter);
}

function useLive(api, browser) {
  const [state, setState] = useState('idle');          // idle | connecting | live | closed
  const [note, setNote] = useState('');
  const [tabs, setTabs] = useState([]);                // [{ id, title, url, t, attached }]
  const [watched, setWatched] = useState(null);
  const [switching, setSwitching] = useState(false);   // the watched tab has not painted yet
  const [agent, setAgent] = useState(null);            // the tab with the newest activity
  const [trail, setTrail] = useState([]);              // newest first
  const [follow, setFollow] = useState(true);
  const canvases = useRef(new Set());
  const last = useRef(null);                           // offscreen copy of the newest frame
  const sockRef = useRef(null);
  const sessRef = useRef({ sid: null, w: 1920, h: 1080 });
  const followRef = useRef(true);
  const ctlRef = useRef({ watch: null, followAgent: null });
  const secretRef = useRef(null);                      // { url, exp }
  const genRef = useRef(0);                            // bumps on every start/stop: a stale start gives up
  followRef.current = follow;

  const stop = useCallback(() => {
    genRef.current++;
    const ws = sockRef.current; sockRef.current = null;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch {}
  }, []);

  const freshUrl = async () => {
    const s = secretRef.current;
    if (s && (!s.exp || new Date(s.exp).getTime() - Date.now() > 30000)) return s.url;
    const r = await api.post(`/v1/browsers/${browser.id}/cdp-url`, { ttl_seconds: 900 }, { quiet: true });
    secretRef.current = { url: r.cdp_url, exp: r.expires_at };
    return r.cdp_url;
  };

  const start = async () => {
    stop(); setState('connecting'); setNote(''); setSwitching(false);
    const gen = genRef.current;
    let url;
    try { url = await freshUrl(); } catch (e) { if (gen === genRef.current) { setState('closed'); setNote(errText(e)); } return; }
    if (gen !== genRef.current) return;               // stopped or restarted while the URL was minted
    let ws;
    try { ws = new WebSocket(url); } catch { setState('closed'); setNote('could not open socket'); return; }
    sockRef.current = ws;
    const sess = sessRef.current; sess.sid = null;
    const map = new Map();                             // targetId -> tab
    const own = new Set();                             // targets this view attaches to itself
    const early = [];                                  // activity before the seed lines are in
    let seq = 0, want = null, discovered = false, ready = false;
    const cbs = {};
    const send = (method, params, sessionId, cb) => {
      if (ws.readyState !== 1) return;
      const id = ++seq; if (cb) cbs[id] = cb;
      ws.send(JSON.stringify({ id, method, params: params || {}, sessionId }));
    };
    const sync = () => { setTabs(Array.from(map.values())); setAgent(agentOf(map.values())?.id || null); };
    const row = (e) => ({ ...e, k: Math.random() });
    const log = (e) => { if (!e) return; if (ready) setTrail((l) => [row(e), ...l].slice(0, TRAIL_MAX)); else early.unshift(e); };
    const clear = () => {
      last.current = null;
      for (const cv of canvases.current) cv.getContext('2d')?.clearRect(0, 0, cv.width, cv.height);
    };
    // A frame decoded after the view moved to another tab is dropped, never painted.
    const paint = async (b64, sid) => {
      const bmp = await createImageBitmap(b64Blob(b64));
      if (sid !== sess.sid || sockRef.current !== ws) { bmp.close?.(); return; }
      const off = last.current || (last.current = document.createElement('canvas'));
      for (const cv of [off, ...canvases.current]) {
        if (cv.width !== bmp.width || cv.height !== bmp.height) { cv.width = bmp.width; cv.height = bmp.height; }
        cv.getContext('2d').drawImage(bmp, 0, 0);
      }
      bmp.close?.();
      setState('live'); setNote(''); setSwitching(false);
    };
    // One attached session at a time: stop the old screencast and detach, then
    // attach the new tab and start its screencast on the new session.
    const watch = (targetId) => {
      if (!targetId || targetId === want) return;
      if (sess.sid) {
        send('Page.stopScreencast', {}, sess.sid);
        send('Target.detachFromTarget', { sessionId: sess.sid });
      }
      if (want) own.delete(want);
      sess.sid = null; want = targetId; own.add(targetId);
      setWatched(targetId); setSwitching(true); clear();
      send('Target.attachToTarget', { targetId, flatten: true }, undefined, (r) => {
        const sid = r.result?.sessionId;
        if (!sid) { if (want === targetId) setNote('could not attach to the tab'); return; }
        if (want !== targetId) { send('Target.detachFromTarget', { sessionId: sid }); return; }
        sess.sid = sid;
        send('Page.startScreencast', SHOT, sid);
        // Idle pages emit no screencast frames: grab one still so the canvas is never blank.
        send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sid, (s) => { if (s.result?.data) paint(s.result.data, sid).catch(() => {}); });
      });
    };
    const followAgent = () => {
      if (!ready) return;
      const a = agentOf(map.values());
      if (a) watch(a.id);
      else { want = null; sess.sid = null; setWatched(null); clear(); setState('connecting'); setNote('no open page'); }
    };
    ctlRef.current = { watch, followAgent };

    // Dates each page open before the view connected by its navigation start,
    // clamped to before now so a skewed remote clock never outranks a live event.
    const probe = (done) => {
      const t0 = Date.now();
      const left = new Set(Array.from(map.values()).filter((t) => t.url && t.url !== 'about:blank').map((t) => t.id));
      let fin = false;
      const finish = () => { if (!fin) { fin = true; done(); } };
      if (!left.size) return finish();
      setTimeout(finish, PROBE_MS);
      for (const id of left) {
        own.add(id);
        const end = (sid) => {
          if (sid) send('Target.detachFromTarget', { sessionId: sid }, undefined, () => { if (id !== want) own.delete(id); });
          else if (id !== want) own.delete(id);
          left.delete(id); if (!left.size) finish();
        };
        send('Target.attachToTarget', { targetId: id, flatten: true }, undefined, (r) => {
          const sid = r.result?.sessionId; if (!sid) return end(null);
          send('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true }, sid, (e) => {
            const v = Number(e.result?.result?.value), cur = map.get(id);
            if (cur && v > 0 && !fin) cur.t = Math.max(cur.t, Math.min(v, t0 - 1));
            end(sid);
          });
        });
      }
    };

    ws.onopen = () => {
      // Discovery replays a targetCreated for every existing target before it
      // answers; those are the open tabs, not new ones.
      send('Target.setDiscoverTargets', { discover: true }, undefined, () => {
        discovered = true;
        send('Target.getTargets', {}, undefined, (m) => {
          for (const t of m.result?.targetInfos || []) addKnown(map, t);
          sync();
          probe(() => {
            if (sockRef.current !== ws || ready) return;
            ready = true; sync();
            setTrail([...early, ...seedEntries(map.values())].map(row).slice(0, TRAIL_MAX));
            followAgent();
          });
        });
      });
    };
    // Chromium reports a tab's URL change at commit but not the title the page
    // sets afterwards, so the tab is re-read a little after each navigation.
    const REREAD_MS = [1500, 5000];
    const onTarget = (method, p) => {
      const id = p.targetInfo?.targetId || p.targetId;
      const known = map.has(id);
      const e = applyEvent(map, method, p, Date.now(), own);
      if (!known && !map.has(id)) return;
      sync(); log(e);
      if (e?.kind === 'nav' || e?.kind === 'open') {
        for (const ms of REREAD_MS) setTimeout(() => {
          if (sockRef.current === ws && map.has(id)) send('Target.getTargetInfo', { targetId: id }, undefined, (r) => {
            if (r.result?.targetInfo && map.has(id)) onTarget('Target.targetInfoChanged', { targetInfo: r.result.targetInfo });
          });
        }, ms);
      }
      if (method === 'Target.targetDestroyed' && id === want) { own.delete(id); want = null; sess.sid = null; }
      if (ready && (followRef.current || !want)) followAgent();
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && cbs[m.id]) { const f = cbs[m.id]; delete cbs[m.id]; f(m); return; }
      const p = m.params || {};
      switch (m.method) {
        case 'Target.targetCreated':
        case 'Target.targetInfoChanged':
        case 'Target.targetDestroyed':
          if (!discovered && m.method === 'Target.targetCreated') { addKnown(map, p.targetInfo); sync(); break; }
          onTarget(m.method, p);
          break;
        case 'Page.screencastFrame': {
          if (m.sessionId !== sess.sid) break;
          send('Page.screencastFrameAck', { sessionId: p.sessionId }, sess.sid);
          if (p.metadata?.deviceWidth) { sess.w = p.metadata.deviceWidth; sess.h = p.metadata.deviceHeight; }
          paint(p.data, m.sessionId).catch(() => {});
          break;
        }
        default:
      }
    };
    ws.onclose = () => { if (sockRef.current === ws) { sockRef.current = null; setState('closed'); setNote((n) => n || 'disconnected'); } };
    ws.onerror = () => {};
  };

  // The view is always on: it starts with the panel and again after a resume.
  // A different browser, or any state other than running, drops the socket.
  useEffect(() => () => stop(), [stop]);
  useEffect(() => {
    stop(); setState('idle'); setTabs([]); setWatched(null); setAgent(null); setTrail([]); setSwitching(false); secretRef.current = null; last.current = null;
  }, [browser.id, stop]);
  useEffect(() => {
    if (browser.status === 'running') start(); else { stop(); setState('idle'); }
  }, [browser.id, browser.status]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Turning follow back on jumps to the agent's tab; after that the socket handler keeps it there.
  useEffect(() => { if (follow) ctlRef.current.followAgent?.(); }, [follow]);

  const restart = () => { secretRef.current = null; start(); };
  const show = (id) => { followRef.current = false; setFollow(false); ctlRef.current.watch?.(id); };
  const cmd = (method, params) => {
    const ws = sockRef.current, sid = sessRef.current.sid;
    if (ws && ws.readyState === 1 && sid) ws.send(JSON.stringify({ id: 1e9 + Math.floor(Math.random() * 1e9), method, params, sessionId: sid }));
  };
  return { state, note, tabs, watched, switching, agent, trail, follow, setFollow, show, restart, start, cmd, canvases, last, sess: sessRef };
}

// A canvas that receives every frame; a newly mounted one starts on the newest frame.
function LiveCanvas({ live, innerRef, ...props }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current, src = live.last.current;
    if (src && src.width > 1) { el.width = src.width; el.height = src.height; el.getContext('2d').drawImage(src, 0, 0); }
    live.canvases.current.add(el);
    if (innerRef) innerRef.current = el;
    return () => { live.canvases.current.delete(el); };
  }, [live]);   // eslint-disable-line react-hooks/exhaustive-deps
  return h('canvas', { ref, ...props });
}

const dotClass = (live, status) => 'brw-dot ' + (status !== 'running' ? 'off' : live.state === 'live' ? 'on' : live.state === 'closed' ? 'off' : 'wait');

// The screen in the panel: a slim bar naming the watched tab above the whole
// page, scaled to fit; a click enlarges it.
function LiveScreen({ live, browser, onOpen }) {
  const running = browser.status === 'running';
  const cur = live.tabs.find((t) => t.id === live.watched);
  const isLive = running && live.state === 'live';
  const msg = !running ? (browser.status === 'paused' ? 'paused · resume to watch' : browser.status + '…')
    : live.state === 'closed' ? (live.note || 'disconnected') : live.state === 'live' ? (live.switching ? 'loading tab…' : '') : live.note || 'connecting…';
  return h('div', { className: 'brw-view' },
    h('div', { className: 'brw-bar' },
      cur ? h(Fav, { url: cur.url }) : null,
      h('span', { className: 'brw-trunc flex-1' }, cur ? (urlLabel(cur.url) || tabName(cur)) : ''),
      isLive && h('span', { className: 'brw-live' }, h('span', { className: 'brw-dot on' }), 'live')),
    h('div', { className: 'brw-screen' + (isLive ? ' is-live' : ' is-dim'), role: isLive ? 'button' : undefined, tabIndex: isLive ? 0 : -1,
      'aria-label': isLive ? 'enlarge live view' : undefined,
      onClick: () => isLive && onOpen(), onKeyDown: (e) => { if (isLive && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } } },
      h(LiveCanvas, { live, className: 'brw-canvas' }),
      isLive && !live.switching && h('div', { className: 'brw-hover' }, h(Svg, { n: 'max', s: 15 }), 'enlarge'),
      msg && h('div', { className: 'brw-msg' },
        running && live.state !== 'closed' && h('span', { className: 'brw-dot wait' }),
        !running && browser.status === 'paused' && h(Svg, { n: 'pause', s: 13 }),
        h('span', null, msg),
        running && live.state === 'closed' && h(Button, { variant: 'ghost', size: 'sm', onClick: (e) => { e.stopPropagation(); live.restart(); } }, 'Reconnect'))));
}

const KIND_ICON = { open: 'plus', close: 'x', nav: 'arrow', title: 'globe' };
function Activity({ trail }) {
  const [more, setMore] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(t); }, []);
  if (!trail.length) return h('div', { className: 'text-[12px] text-zinc-500' }, 'Nothing yet. Tabs and page loads appear here.');
  const rows = more ? trail : trail.slice(0, 6);
  return h('div', { className: 'brw-tl' },
    rows.map((r, i) => h('div', { key: r.k, className: 'brw-tl-row' + (i === 0 ? ' first' : '') },
      h('span', { className: 'brw-tl-ic k-' + r.kind }, h(Svg, { n: KIND_ICON[r.kind] || 'arrow', s: 11 })),
      h('span', { className: 'brw-trunc flex-1 ' + (i === 0 ? 'text-zinc-100' : 'text-zinc-400') }, r.text,
        r.host && h('span', { className: 'text-zinc-500' }, '  ' + r.host)),
      h('span', { className: 'brw-tm' }, ago(r.at, Math.max(now, r.at || 0))))),
    trail.length > 6 && h('button', { className: 'brw-more', onClick: () => setMore(!more) }, more ? 'Show less' : `${trail.length - 6} earlier`));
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

// ── enlarged view: a browser window in the middle, the page blurred behind ──
function LiveWindow({ live, browser, onClose }) {
  const [interact, setInteract] = useState(false);
  const [menu, setMenu] = useState(false);
  const interactRef = useRef(false);
  interactRef.current = interact;
  const cvRef = useRef(null);
  const compact = live.tabs.length > 5;
  const cur = live.tabs.find((t) => t.id === live.watched);
  const isLive = live.state === 'live' && browser.status === 'running';

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (interactRef.current) setInteract(false); else onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  // Headless Chromium only takes input in its front tab: input sent to a
  // background tab never completes. Taking control brings the watched tab
  // to the front (this also changes the agent's active tab, which is the point).
  useEffect(() => { if (interact) live.cmd('Page.bringToFront', {}); }, [interact, live.watched]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Input, scaled from canvas pixels to the remote CSS viewport.
  const pt = (e) => {
    const r = (e.currentTarget || cvRef.current).getBoundingClientRect(), s = live.sess.current;
    return { x: Math.round(((e.clientX - r.left) / r.width) * s.w), y: Math.round(((e.clientY - r.top) / r.height) * s.h) };
  };
  const BTN = ['left', 'middle', 'right'];
  const mouse = (type) => (e) => {
    if (!interactRef.current) return;
    if (type !== 'mouseMoved') e.currentTarget.focus();
    live.cmd('Input.dispatchMouseEvent', { type, ...pt(e), button: type === 'mouseMoved' ? 'none' : BTN[e.button] || 'left',
      buttons: e.buttons, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, e.detail), modifiers: mods(e) });
  };
  const key = (type) => (e) => {
    if (!interactRef.current || e.key === 'Escape') return;
    e.preventDefault();
    const text = type === 'keyDown' && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : (e.key === 'Enter' && type === 'keyDown' ? '\r' : undefined);
    live.cmd('Input.dispatchKeyEvent', { type: text ? 'keyDown' : type === 'keyDown' ? 'rawKeyDown' : 'keyUp', text, key: e.key, code: e.code,
      windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: mods(e) });
  };
  // Wheel must be non-passive so the page behind does not scroll.
  useEffect(() => {
    const cv = cvRef.current;
    if (!cv) return;
    const onWheel = (e) => {
      if (!interactRef.current) return;
      e.preventDefault();
      live.cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', ...pt({ currentTarget: cv, clientX: e.clientX, clientY: e.clientY }),
        deltaX: e.deltaX, deltaY: e.deltaY, modifiers: mods(e) });
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const latest = live.trail[0];
  return createPortal(
    h('div', { className: 'brw-lb', onClick: (e) => { if (e.target === e.currentTarget) onClose(); } },
      h('div', { className: 'modal-shell brw-win' },
        h('div', { className: 'brw-win-tabs' },
          live.tabs.map((t) => {
            const mini = compact && t.id !== live.watched;
            return h('button', { key: t.id, title: tabName(t) + '\n' + t.url, onClick: () => live.show(t.id),
              className: 'brw-win-tab' + (t.id === live.watched ? ' on' : '') + (mini ? ' mini' : '') },
              t.id === live.agent && h('span', { className: 'brw-agent-line', title: 'the agent is here' }),
              h(Fav, { url: t.url }), !mini && h('span', { className: 'brw-trunc' }, tabName(t)));
          }),
          h('div', { className: 'flex-1' }),
          compact && h('div', { className: 'relative', style: { marginBottom: 6 } },
            h(Button, { variant: 'ghost', size: 'sm', onClick: () => setMenu(!menu) }, `${live.tabs.length} tabs `, h(Svg, { n: 'chev', s: 12 })),
            menu && h('div', { className: 'brw-menu' }, live.tabs.map((t) => h('button', { key: t.id, className: t.id === live.watched ? 'on' : '',
              onClick: () => { live.show(t.id); setMenu(false); } },
              h(Fav, { url: t.url }), h('span', { className: 'brw-trunc flex-1 text-left' }, tabName(t)),
              t.id === live.agent && h('span', { className: 'brw-agent' }, 'agent'))))),
          h('button', { onClick: onClose, className: 'drawer-x', 'aria-label': 'close', style: { margin: '0 0 4px' } }, '×')),
        h('div', { className: 'brw-win-addr' },
          h('div', { className: 'brw-url' }, h(Svg, { n: 'lock', s: 12 }),
            h('span', { className: 'brw-trunc' }, cur ? (urlLabel(cur.url) || tabName(cur)) : (live.note || 'connecting…'))),
          h('div', { className: 'brw-seg' },
            h('button', { className: live.follow ? 'on' : '', title: 'Show whichever tab the agent is using', onClick: () => live.setFollow(!live.follow) }, h(Svg, { n: 'follow', s: 13 }), 'Follow agent'),
            h('button', { className: interact ? 'on' : '', disabled: !isLive, title: 'Send your mouse and keyboard to the page', onClick: () => setInteract(!interact) }, h(Svg, { n: 'pointer', s: 13 }), 'Take control'))),
        h('div', { className: 'relative' },
          h(LiveCanvas, { live, innerRef: cvRef, tabIndex: 0, className: 'brw-canvas block w-full',
            style: { cursor: interact ? 'crosshair' : 'default', outline: 'none', opacity: isLive ? 1 : 0.4 },
            onMouseDown: mouse('mousePressed'), onMouseUp: mouse('mouseReleased'), onMouseMove: mouse('mouseMoved'),
            onContextMenu: (e) => { if (interactRef.current) e.preventDefault(); },
            onKeyDown: key('keyDown'), onKeyUp: key('keyUp') }),
          interact && h('div', { className: 'brw-driving' })),
        h('div', { className: 'brw-win-foot' },
          h('span', { className: dotClass(live, browser.status) }),
          h('span', { className: 'text-zinc-300' }, label(browser)),
          h('span', { className: 'brw-trunc flex-1' }, latest ? latest.text : ''),
          h('span', null, interact ? 'you are driving · Esc to stop' : 'Esc to close')))),
    document.body);
}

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
function BrowserDrawer({ api, ui, id, onClose, onChanged, act, pending }) {
  const { Drawer } = ui;
  const [b, setB] = useState(null);
  const [sbx, setSbx] = useState(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [big, setBig] = useState(false);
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

  const live = useLive(api, b || { id, status: 'starting' });
  const busy = pending[id];
  const status = busy ? busy.replace('…', '') : b?.status;
  const ram = sbx ? (sbx.ramMb ?? sbx.ram_mb) : null;
  const copyId = async (what, v) => { try { await navigator.clipboard.writeText(v); topToast(what + ' copied'); } catch {} };

  const title = h('span', { className: 'inline-flex items-center gap-3' },
    h('span', null, b ? label(b) : 'Browser'),
    b && h(ToneBadge, { cls: badgeClass(b.status) }, status));
  const actions = b && h(React.Fragment, null,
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
      b.status !== 'failed' && h(LiveScreen, { live, browser: b, onOpen: () => setBig(true) }),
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
      big && h(LiveWindow, { live, browser: b, onClose: () => setBig(false) }),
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

// ── new browser panel ───────────────────────────────────────────────────────
// A side panel with every option POST /v1/browsers takes, one section each. The
// form → body mapping and its checks live in browser-create.ts (pure, tested);
// this is only the controls. docs/browsers.md describes each option.

// The regions a browser can run in (GET /v1/regions: [{ region, label }]); empty while
// they load or if the call fails, which leaves only "let the platform choose".
function useRegions(api) {
  const [regions, setRegions] = useState([]);
  useEffect(() => {
    let cancelled = false;
    api.get('/v1/regions', { quiet: true })
      .then((r) => { if (!cancelled) setRegions(Array.isArray(r) ? r : []); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api]);
  return regions;
}

// The per-GiB prices the residential proxy bills now (GET /v1/browsers/limits `prices`, read from
// the API's pricing config); null while they load or if the read fails, which leaves the note
// without a number.
function useGibPrices(api) {
  const [prices, setPrices] = useState(null);
  useEffect(() => {
    let cancelled = false;
    api.get('/v1/browsers/limits', { quiet: true })
      .then((r) => { if (!cancelled) setPrices(r?.prices ?? null); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api]);
  return prices;
}

// ui.Field's label is not tied to its control, so each control carries its own name.
const NB_LABEL = {
  name: 'Name', profileId: 'Saved profile', managedCountry: 'Exit country', proxyServer: 'Proxy server',
  proxyUsername: 'Proxy username', proxyPassword: 'Proxy password', proxyCountry: 'Proxy country',
  fpCountry: 'Identity country', fpTimezone: 'Timezone', fpLocale: 'Locale', fpPlatform: 'Platform',
  region: 'Region', idle: 'Idle timeout', idleCustom: 'Idle timeout in minutes',
};
const PLATFORM_LABEL = { linux: 'Linux (default, the browser’s real OS)', windows: 'Windows', mac: 'macOS' };

function PanelSection({ title, first, children }) {
  return h('section', { className: first ? '' : 'mt-6 pt-6 border-t border-zinc-900' },
    h('h3', { className: 'text-[14px] font-medium text-zinc-100 mb-3' }, title),
    children);
}

const Note = ({ children }) => h('p', { className: 'text-[12px] text-zinc-500 mt-2' }, children);

function NewBrowserPanel({ api, ui, onClose, onCreated }) {
  const { Drawer, Field, toast } = ui;
  const profiles = useProfiles(api);
  const regions = useRegions(api);
  const prices = useGibPrices(api);
  const [form, setForm] = useState(() => ({ ...DEFAULT_FORM }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [bad, setBad] = useState('');           // the form field the error is about
  // How long this create has run, shown live on the button: the honest number, not the API's
  // worst-case timeout (a warm create answers in about a second).
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!busy || !startedAt) return undefined;
    const t = setInterval(() => setElapsed(Date.now() - startedAt), 100);
    return () => clearInterval(t);
  }, [busy, startedAt]);
  // Closing the panel does not stop a create: once it answers, the list reloads.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); if (err && !busy) { setErr(''); setBad(''); } };
  const refuse = (out) => {
    setErr(out.error); setBad(out.field);
    setTimeout(() => document.getElementById('nb-' + out.field)?.focus(), 0);
  };

  const create = async () => {
    if (busy) return;
    const out = buildCreateBody(form);
    if (out.error) return refuse(out);
    const t0 = Date.now();
    setStartedAt(t0); setElapsed(0);
    setBusy(true); setErr(''); setBad('');
    try {
      // The API answers once the browser can take a CDP connection.
      const r = await api.post('/v1/browsers', out.body, { quiet: true });
      toast.success(`browser ready in ${startSeconds(Date.now() - t0)}`);
      onCreated(r, alive.current);
    } catch (e) {
      if (alive.current) { setErr(errText(e)); setBusy(false); } else toast.error(errText(e));
    }
  };

  // The same create as a curl command; the proxy password stays in $PROXY_PASSWORD.
  const copyCode = async () => {
    const out = buildCreateBody(form);
    if (out.error) return refuse(out);
    try {
      await navigator.clipboard.writeText(curlFor(out.body));
      topToast('cURL copied', out.body.proxy?.password ? 'set $PROXY_PASSWORD before you run it' : undefined);
    } catch { toast.error('the clipboard refused the copy'); }
  };

  const enter = (e) => { if (e.key === 'Enter') { e.preventDefault(); create(); } };
  // A text field bound to one form key; `id` lets a refusal focus it.
  const text = (key, props = {}) => h(Input, {
    id: 'nb-' + key, 'aria-label': NB_LABEL[key], className: 'w-full', value: form[key], disabled: busy, autoComplete: 'off', spellCheck: false,
    'aria-invalid': bad === key ? true : undefined, onChange: (e) => set({ [key]: e.target.value }), onKeyDown: enter, ...props,
  });
  const select = (key, options, props = {}) => h(NativeSelect, {
    id: 'nb-' + key, 'aria-label': NB_LABEL[key], className: 'w-full', value: form[key], disabled: busy,
    'aria-invalid': bad === key ? true : undefined, onChange: (e) => set({ [key]: e.target.value }), ...props,
  }, options.map(([value, label]) => h('option', { key: value, value }, label)));
  const seg = (key, label, options) => h(Segmented, {
    name: 'nb-' + key, label, value: form[key], onChange: (v) => set({ [key]: v }),
    options: options.map(([value, lbl]) => ({ value, label: lbl, disabled: busy })),
  });
  const field = (label, control, hint) => h(Field, { label, hint, className: 'last:mb-0' }, control);
  const country = (key, placeholder) => text(key, { maxLength: 2, placeholder, onChange: (e) => set({ [key]: e.target.value.toUpperCase() }) });

  const footer = h('div', { className: 'flex flex-col gap-3 w-full' },
    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-300' }),
    h('div', { className: 'flex items-center gap-2' },
      h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: copyCode, title: 'Copy this create as a curl command' },
        h(Svg, { n: 'copy', s: 13 }), 'Copy as cURL'),
      h('div', { className: 'flex-1' }),
      h(Button, { variant: 'secondary', disabled: busy, onClick: onClose }, 'Cancel'),
      h(Button, { variant: 'accent', disabled: busy, onClick: create },
        h(BusyLabel, { busy, idle: 'Create', working: `Starting… ${startSeconds(elapsed)}` }))));

  return h(Drawer, {
    title: 'New browser', subtitle: 'Every option has a default. Create as is for a headless browser.',
    onClose, width: 'min(560px, 94vw)', footer,
  },
    h('fieldset', { disabled: busy, className: 'm-0 p-0 border-0 min-w-0' },
      h(PanelSection, { title: 'Name', first: true },
        field('A label for the list (optional)', text('name', { maxLength: 64, autoFocus: true, placeholder: 'checkout-bot' }), 'Up to 64 characters. Without one, the list shows the browser’s id.')),

      h(PanelSection, { title: 'Profile' },
        field('Start from a saved profile',
          select('profileId', [['', 'None: start with an empty profile'], ...profiles.map((p) => [p.id, p.name])]),
          profiles.length ? null : 'No saved profiles yet. Save one from a running browser’s panel.'),
        h(Note, null, 'A profile carries cookies and localStorage, so the browser starts signed in without a password. Keep profiles private.')),

      h(PanelSection, { title: 'Display' },
        seg('display', 'Display', [['headless', 'Headless'], ['headful', 'Headful']]),
        h(Note, null, form.display === 'headful'
          ? 'A real Chromium window on a virtual 1920x1080 display, with desktop fonts and WebGL. Same size and price as headless.'
          : 'Chromium with no window. The default.')),

      h(PanelSection, { title: 'Network' },
        seg('network', 'Network', [['direct', 'Direct'], ['managed', 'Residential'], ['custom', 'Your own proxy']]),
        form.network === 'direct' && h(Note, null, 'No proxy. The browser reaches sites directly from its sandbox.'),
        form.network === 'managed' && h('div', { className: 'mt-4' },
          field('Exit country', select('managedCountry', [['', 'Any country'], ...countriesByName(PROXY_COUNTRIES).map((c) => [c, countryLabel(c)])])),
          h(Note, null, residentialNote(prices))),
        form.network === 'custom' && h('div', { className: 'mt-4' },
          field('Server', text('proxyServer', { placeholder: 'socks5://proxy.example.com:1080' }), 'scheme://host:port, with http, https or socks5.'),
          h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-x-3' },
            field('Username (optional)', text('proxyUsername', { maxLength: 255 })),
            field('Password (optional)', text('proxyPassword', { type: 'password', autoComplete: 'new-password', maxLength: 255 }))),
          field('Country (optional)', country('proxyCountry', 'From an exit-IP lookup, or a code such as DE'),
            'Sets the timezone and languages. Without it, they follow the country the proxy’s exit IP is in.'),
          h(Note, null, 'The username and password are stored encrypted. They are never shown again, logged or returned.'))),

      h(PanelSection, { title: 'Identity (fingerprint)' },
        seg('identity', 'Identity', [['auto', 'Automatic'], ['custom', 'Custom'], ['off', 'Off']]),
        form.identity === 'auto' && h(Note, null, 'One consistent desktop Chrome. Every browser started from the same profile is the same machine. Its country follows the proxy’s country, else US.'),
        form.identity === 'off' && h(Note, null, 'Plain Chromium, for a client that applies a fingerprint of its own.'),
        form.identity === 'custom' && h('div', { className: 'mt-4' },
          field('Country', select('fpCountry', [['', 'From the proxy’s country, else US'], ...countriesByName().map((c) => [c, countryLabel(c)])]),
            'Picks the languages and the timezone. Give your proxy’s exit country.'),
          h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-x-3' },
            field('Timezone (optional)', text('fpTimezone', { placeholder: 'Europe/Berlin' })),
            field('Locale (optional)', text('fpLocale', { placeholder: 'de-DE' }))),
          field('Platform', select('fpPlatform', PLATFORMS.map((p) => [p, PLATFORM_LABEL[p] || p]))))),

      h(PanelSection, { title: 'Region' },
        field('Run in', select('region', [['', 'Let the platform choose'],
          ...regions.map((r) => [r.region, r.label && r.label !== r.region ? `${r.label} (${r.region})` : r.region])]))),

      h(PanelSection, { title: 'Idle timeout' },
        field('Pause when idle', select('idle', [['never', 'Never (default)'], ...IDLE_PRESETS.map((m) => [m, `After ${m} minutes`]), ['custom', 'Custom']]),
          'Pauses the browser after this long with no requests. A paused browser bills only its disk.'),
        form.idle === 'custom' && h('div', { className: 'mt-4' },
          field('Minutes', text('idleCustom', { type: 'number', inputMode: 'numeric', min: 0, max: IDLE_MAX, step: 1, placeholder: '30' }),
            `0 (never) to ${IDLE_MAX}.`))),

      h(PanelSection, { title: 'Request signing' },
        h(Checkbox, { label: 'Sign requests (Web Bot Auth)', checked: form.webBotAuth, disabled: busy,
          onChange: (e) => set({ webBotAuth: !!e.target.checked }),
          help: 'Signs every http(s) request the browser sends with Platinum’s key (RFC 9421), so sites that verify signed agents can recognise it.' })),
    ),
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
                        h(IconBtn, { icon: 'trash', label: 'delete', danger: true, disabled: busy === 'deleting…', onClick: () => act(b, 'delete') }),
                      ));
                  })))),

    // A list longer than what is shown says so, and how to see more.
    !err && moreLabel(rows.length, total) && h('div', { className: 'flex items-center justify-between mt-3 text-[12px] text-zinc-500' },
      h('span', null, moreLabel(rows.length, total) + ' · newest first'),
      h(Button, { variant: 'ghost', size: 'sm', onClick: () => setWant((w) => w + nextStep(rows.length, total)) },
        `Show ${nextStep(rows.length, total)} more`)),

    showNew && h(NewBrowserPanel, { api, ui, onClose: () => setShowNew(false),
      // A panel still open closes on the new browser's own panel; one closed while it started stays closed.
      onCreated: (b, open) => { if (open) { setShowNew(false); if (b?.id) setOpenId(b.id); } reload(); } }),
    openId && h(BrowserDrawer, { api, ui, id: openId, act, pending,
      onClose: () => setOpenId(null), onChanged: reload }),
  );
}
