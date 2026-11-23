// @ts-nocheck — verbatim React.createElement port matching the dashboard's
// untyped style (see page.tsx header). Strict types come in the redesign pass.
'use client';

// ── Browsers (dashboard tab) ────────────────────────────────────────────────
// Drives /v1/browsers: one browser = one sandbox running a headless Chromium,
// reachable over a CDP WebSocket URL. Gated on me.features.browsersEnabled.
//
// ISOLATED + REMOVABLE: this file, the import + `tab === 'browsers'` branch,
// the TAB_META entry, the `globe` icon and one sidebar entry in page.tsx are
// the whole frontend footprint. Generic primitives arrive through the `ui` prop.
//
// The CDP URL is a secret (its token grants control of the browser). It is only
// fetched on click, held in component state, never written to the list, to
// storage or to the console.

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { addKnown, agentOf, ago, applyEvent, hostOf, seedEntries, tabName, urlLabel } from './browser-tabs';

const h = React.createElement as any;

// unresponsive: Chromium restarts by itself within seconds, so it is polled like a transition.
const TRANSITIONAL = new Set(['starting', 'unresponsive', 'pausing', 'resuming']);

// running = run style, paused = stopped style, failed = error, in flight = muted.
const badgeClass = (s) =>
  s === 'running' ? 'b-run' : s === 'paused' ? 'b-stop' : s === 'failed' ? 'b-err' : 'b-mut';

const label = (b) => b.name || b.id;

const errText = (e) => String(e?.body?.error || e?.message || e);

// ── icons (lucide paths) ────────────────────────────────────────────────────
const ICONS = {
  globe: ['c12,12,10', 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20', 'M2 12h20'],
  cpu: ['r4,4,16,16', 'r9,9,6,6', 'M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2'],
  mem: ['r2,6,20,12', 'M6 10v4M10 10v4M14 10v4M18 10v4'],
  clock: ['c12,12,10', 'M12 6v6l4 2'],
  copy: ['r8,8,14,14', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
  rotate: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'],
  max: ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'],
  lock: ['r5,11,14,10', 'M8 11V7a4 4 0 0 1 8 0v4'],
  follow: ['c12,12,8', 'c12,12,2', 'M12 2v2M12 20v2M2 12h2M20 12h2'],
  pointer: ['M4 4l7.07 16.97 2.51-7.39 7.39-2.51z'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['M18 6 6 18', 'M6 6l12 12'],
  arrow: ['M5 12h14', 'm12 5 7 7-7 7'],
  chev: ['m6 9 6 6 6-6'],
  pause: ['r6,4,4,16', 'r14,4,4,16'],
  play: ['M6 3l14 9-14 9z'],
  trash: ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'],
  check: ['M20 6 9 17l-5-5'],
  save: ['M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7', 'M7 3v4a1 1 0 0 0 1 1h7'],
};
function Svg({ n, s = 14 }) {
  return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ICONS[n].map((d, i) => {
      if (d[0] === 'c') { const [cx, cy, r] = d.slice(1).split(','); return h('circle', { key: i, cx, cy, r }); }
      if (d[0] === 'r') { const [x, y, width, height] = d.slice(1).split(','); return h('rect', { key: i, x, y, width, height, rx: 1.5 }); }
      return h('path', { key: i, d });
    }));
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
        running && live.state === 'closed' && h('button', { className: 'btn-ghost text-[11px]', onClick: (e) => { e.stopPropagation(); live.restart(); } }, 'Reconnect'))));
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
            h('button', { className: 'btn-ghost text-[11px]', onClick: () => setMenu(!menu) }, `${live.tabs.length} tabs `, h(Svg, { n: 'chev', s: 12 })),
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
    h('input', { readOnly: true, spellCheck: false, autoComplete: 'off', className: 'input font-mono flex-1 text-[12px]', style: { minWidth: 0 },
      value: shown ? (shown.full || shown.masked) : '', placeholder: 'wss://… · a fresh URL is minted on copy',
      onFocus: (e) => e.target.select() }),
    h('button', { className: 'btn-primary', disabled: busy || browser.status === 'failed', onClick: () => mint({}, 'CDP URL copied', 'expires in 1 h') },
      h(Svg, { n: 'copy', s: 13 }), busy ? 'Working…' : 'Copy'),
    browser.status === 'running' && h('button', { className: 'icon-btn', title: 'Rotate: every older URL stops working', 'aria-label': 'rotate URL', disabled: busy, onClick: rotate },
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
    b && h('span', { className: 'badge ' + badgeClass(b.status) }, status));
  const actions = b && h(React.Fragment, null,
    b.status === 'running' && h('button', { className: 'icon-btn', title: 'Save to profile', 'aria-label': 'save to profile', disabled: !!busy, onClick: () => setSaving(true) }, h(Svg, { n: 'save', s: 15 })),
    b.status === 'running' && h('button', { className: 'icon-btn', title: 'Pause', 'aria-label': 'pause', disabled: !!busy, onClick: () => act(b, 'pause') }, h(Svg, { n: 'pause', s: 15 })),
    b.status === 'paused' && h('button', { className: 'icon-btn', title: 'Resume', 'aria-label': 'resume', disabled: !!busy, onClick: () => act(b, 'resume') }, h(Svg, { n: 'play', s: 15 })),
    h('button', { className: 'icon-btn danger', title: 'Delete', 'aria-label': 'delete', disabled: !!busy, onClick: async () => { if (await act(b, 'delete')) onClose(); } }, h(Svg, { n: 'trash', s: 15 })));

  const section = (name, extra, body) => h('div', { className: 'mt-7' },
    h('div', { className: 'flex items-baseline mb-2' }, h('div', { className: 'label flex-1', style: { marginBottom: 0 } }, name), extra),
    body);

  return h(Drawer, { title, actions, onClose, width: 'min(560px, 94vw)' },
    err && h('div', { className: 'text-[13px] text-red-300' }, err),
    !b && !err && h('div', { className: 'text-[13px] text-zinc-500' }, 'loading…'),
    b && h(React.Fragment, null,
      b.status !== 'failed' && h(LiveScreen, { live, browser: b, onOpen: () => setBig(true) }),
      b.status === 'failed' && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' }, b.last_error || 'the browser failed to start'),
      h('div', { className: 'brw-meta' },
        b.region && h('span', null, h(Svg, { n: 'globe' }), b.region),
        sbx?.cpu != null && h('span', null, h(Svg, { n: 'cpu' }), sbx.cpu + ' vCPU'),
        ram != null && h('span', null, h(Svg, { n: 'mem' }), (ram / 1024).toFixed(ram % 1024 ? 1 : 0) + ' GiB'),
        h('span', null, h(Svg, { n: 'clock' }), ui.fmtDate(b.created_at))),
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
      h('button', { className: 'btn-ghost', disabled: busy, onClick: onClose }, 'Cancel'),
      h('button', { className: 'btn-primary', disabled: busy, onClick: save }, h(BusyLabel, { busy, idle: 'Save', working: 'Saving…' })),
    ),
  },
    h(Field, { label: 'Profile' },
      h('select', { className: 'input w-full', value: target, disabled: busy, onChange: (e) => setTarget(e.target.value) },
        h('option', { value: '' }, 'New profile'),
        profiles.map((p) => h('option', { key: p.id, value: p.id }, p.name)))),
    isNew && h(Field, { label: 'Name' },
      h('input', { className: 'input w-full', value: name, disabled: busy, maxLength: 64, autoFocus: true,
        placeholder: 'work', onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) save(); } })),
    h('div', { className: 'text-[12px] text-zinc-500' }, 'Saves cookies and localStorage, replacing what the profile held. A profile signs in without a password: keep it private.'),
    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-300 mt-2' }),
  );
}

// ── new browser modal ───────────────────────────────────────────────────────
function NewBrowserModal({ api, ui, onClose, onCreated }) {
  const { Modal, Field, toast } = ui;
  const [name, setName] = useState('');
  const profiles = useProfiles(api);
  const [profile, setProfile] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const create = async () => {
    setBusy(true); setErr('');
    try {
      const body = { ...(name.trim() ? { name: name.trim() } : {}), ...(profile ? { profile_id: profile } : {}) };
      // Creation waits server-side (up to ~90 s) for Chromium to be reachable.
      const r = await api.post('/v1/browsers', body, { quiet: true });
      toast.success('browser ready');
      onCreated(r);
    } catch (e) { setErr(errText(e)); setBusy(false); }
  };

  return h(Modal, {
    title: 'New browser',
    onClose: busy ? () => {} : onClose,
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-ghost', disabled: busy, onClick: onClose }, 'Cancel'),
      h('button', { className: 'btn-primary', disabled: busy, onClick: create }, h(BusyLabel, { busy, idle: 'Create', working: 'Starting…' })),
    ),
  },
    h(Field, { label: 'Name (optional)' },
      h('input', { className: 'input w-full', value: name, disabled: busy, maxLength: 64, autoFocus: true,
        placeholder: 'checkout-bot', onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) create(); } })),
    profiles.length > 0 && h(Field, { label: 'Start from profile' },
      h('select', { className: 'input w-full', value: profile, disabled: busy, onChange: (e) => setProfile(e.target.value) },
        h('option', { value: '' }, 'None'),
        profiles.map((p) => h('option', { key: p.id, value: p.id }, p.name)))),
    // Always shown: a hint that mounted only while busy snapped the modal open and shut.
    h('div', { className: 'text-[12px] text-zinc-500' }, 'Starting a browser can take up to a minute and a half.'),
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

  const reload = useCallback(() => setTick((x) => x + 1), []);

  useEffect(() => {
    let cancelled = false;
    api.get('/v1/browsers?limit=100', { quiet: true })
      .then((r) => { if (!cancelled) { setRows(r?.rows || []); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(errText(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, tick]);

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

  const cols = 5;
  return h(React.Fragment, null,
    h(TopToasts),
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'flex-1' }),
      // An empty list's own empty state carries the one "New browser"; while
      // loading the header keeps its place hidden so nothing flashes or shifts.
      // A failed load keeps it, so there is always a way to create.
      h('button', { className: 'btn-primary whitespace-nowrap' + (rows.length === 0 && !err ? ' invisible' : ''),
        'aria-hidden': rows.length === 0 && !err ? true : undefined, tabIndex: rows.length === 0 && !err ? -1 : undefined,
        onClick: () => setShowNew(true) }, 'New browser'),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    !loading && rows.length === 0 && !err
      ? h(EmptyState, {
          art: EaArt.browser(), title: 'No browsers yet',
          hint: 'A browser is a headless Chromium you drive over CDP, with a profile that persists across pauses.',
          action: h('button', { className: 'btn-primary', onClick: () => setShowNew(true) }, 'New browser'),
        })
      : h('div', { className: 'frame overflow-x-auto' },
          h('table', { className: 'w-full data-table' },
            h('thead', { className: 'bg-zinc-950 text-zinc-500' },
              h('tr', null,
                h('th', null, 'browser'), h('th', null, 'status'), h('th', null, 'region'), h('th', null, 'created'),
                h('th', { className: 'text-right' }, 'actions'))),
            h('tbody', { className: 'divide-y divide-zinc-900' },
              loading && rows.length === 0
                ? h('tr', null, h('td', { colSpan: cols, className: 'py-8 text-center text-zinc-500' }, 'loading…'))
                : rows.map((b) => {
                    const busy = pending[b.id];
                    return h('tr', { key: b.id, className: 'cursor-pointer hover:bg-zinc-950/40', onClick: () => setOpenId(b.id) },
                      h('td', { className: 'text-zinc-200 ' + (b.name ? '' : 'font-mono text-[13px]') }, label(b)),
                      h('td', null, h('span', { className: 'badge ' + badgeClass(b.status) }, busy || b.status)),
                      h('td', { className: 'text-zinc-400 text-[13px]' }, b.region || '—'),
                      h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(b.created_at)),
                      h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                        b.status === 'running' && h(IconBtn, { icon: 'pause', label: 'pause', disabled: !!busy, onClick: () => act(b, 'pause') }),
                        b.status === 'paused' && h(IconBtn, { icon: 'resume', label: 'resume', disabled: !!busy, onClick: () => act(b, 'resume') }),
                        h(IconBtn, { icon: 'trash', label: 'delete', danger: true, disabled: busy === 'deleting…', onClick: () => act(b, 'delete') }),
                      ));
                  })))),

    showNew && h(NewBrowserModal, { api, ui, onClose: () => setShowNew(false),
      onCreated: () => { setShowNew(false); reload(); } }),
    openId && h(BrowserDrawer, { api, ui, id: openId, act, pending,
      onClose: () => setOpenId(null), onChanged: reload }),
  );
}
