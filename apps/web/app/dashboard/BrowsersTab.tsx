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

const h = React.createElement as any;

const TRANSITIONAL = new Set(['starting', 'pausing', 'resuming']);

// running = run style, paused = stopped style, failed = error, in flight = muted.
const badgeClass = (s) =>
  s === 'running' ? 'b-run' : s === 'paused' ? 'b-stop' : s === 'failed' ? 'b-err' : 'b-mut';

const label = (b) => b.name || b.id;

const errText = (e) => String(e?.body?.error || e?.message || e);

function fmtExpiry(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleString();
}

// ── live view ───────────────────────────────────────────────────────────────
// Native viewer over the browser's own CDP socket (a short-lived token minted
// here, held only in memory and in the socket URL; never rendered or logged).
// One browser-level socket carries everything: Target.* events drive the tab
// strip, follow mode and activity trail; one flattened page session at a time
// carries Page.screencastFrame JPEGs into the canvas and the Input.* events back.
//
// Steel's own /v1/sessions/cast route cannot be used: it derives the session id
// from "/sessions/<id>/cast" but registers only "/v1/sessions/cast", so every
// upgrade is refused. Plain CDP needs no cooperation from that route.
//
// Follow signal: CDP emits NO event when a tab is brought to front (verified:
// Page.bringToFront / Target.activateTarget produce nothing on the browser
// socket). Follow therefore tracks the most recent new page or URL navigation.
const SHOT = { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 };
const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const b64Blob = (b64) => {
  const bin = atob(b64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: 'image/jpeg' });
};
const isPage = (t) => t && t.type === 'page' && !/^(chrome|chrome-extension|devtools|chrome-untrusted):/.test(t.url || '');
const hostOf = (u) => { try { return new URL(u).host || u; } catch { return u; } };
const tabName = (t) => t.title && t.title !== t.url ? t.title : (t.url && t.url !== 'about:blank' ? hostOf(t.url) : 'New tab');
const hms = (ts) => new Date(ts).toLocaleTimeString([], { hour12: false });
const TRAIL_MAX = 30;

function LiveView({ api, browser }) {
  const [state, setState] = useState('idle');          // idle | connecting | live | closed
  const [note, setNote] = useState('');
  const [tabs, setTabs] = useState([]);                // [{ id, title, url }]
  const [watched, setWatched] = useState(null);
  const [trail, setTrail] = useState([]);              // newest first
  const [interact, setInteract] = useState(false);
  const [follow, setFollow] = useState(true);
  const canvasRef = useRef(null);
  const sockRef = useRef(null);
  const sessRef = useRef({ sid: null, w: 1920, h: 1080 });  // remote CSS viewport
  const interactRef = useRef(false);
  const followRef = useRef(true);
  const ctlRef = useRef({ watch: null });
  const secretRef = useRef(null);                      // { url, exp }
  interactRef.current = interact;
  followRef.current = follow;

  const stop = useCallback(() => {
    const ws = sockRef.current; sockRef.current = null;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch {}
  }, []);

  // Closing the drawer, a different browser or a state change always drops the socket.
  useEffect(() => () => stop(), [stop]);
  useEffect(() => { stop(); setState('idle'); setTabs([]); setWatched(null); setTrail([]); secretRef.current = null; }, [browser.id, stop]);
  useEffect(() => { if (browser.status !== 'running') { stop(); setState('idle'); } }, [browser.status, stop]);

  const freshUrl = async () => {
    const s = secretRef.current;
    if (s && (!s.exp || new Date(s.exp).getTime() - Date.now() > 30000)) return s.url;
    const r = await api.post(`/v1/browsers/${browser.id}/cdp-url`, { ttl_seconds: 900 }, { quiet: true });
    secretRef.current = { url: r.cdp_url, exp: r.expires_at };
    return r.cdp_url;
  };

  const start = async () => {
    stop(); setState('connecting'); setNote('');
    let url;
    try { url = await freshUrl(); } catch (e) { setState('closed'); setNote(errText(e)); return; }
    let ws;
    try { ws = new WebSocket(url); } catch { setState('closed'); setNote('could not open socket'); return; }
    sockRef.current = ws;
    const sess = sessRef.current; sess.sid = null;
    const map = new Map();                 // targetId -> { id, title, url, t }
    let seq = 0, want = null, ready = false;
    const cbs = {};
    const send = (method, params, sessionId, cb) => {
      if (ws.readyState !== 1) return;
      const id = ++seq; if (cb) cbs[id] = cb;
      ws.send(JSON.stringify({ id, method, params: params || {}, sessionId }));
    };
    const sync = () => setTabs(Array.from(map.values()).map(({ id, title, url }) => ({ id, title, url })));
    const log = (text) => { if (ready) setTrail((l) => [{ k: Math.random(), at: Date.now(), text }, ...l].slice(0, TRAIL_MAX)); };
    const paint = async (b64) => {
      const cv = canvasRef.current; if (!cv) return;
      const bmp = await createImageBitmap(b64Blob(b64));
      if (cv.width !== bmp.width || cv.height !== bmp.height) { cv.width = bmp.width; cv.height = bmp.height; }
      cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close?.();
      if (sockRef.current === ws) { setState('live'); setNote(''); }
    };
    // One attached session at a time: stop + detach the old one, attach the new one.
    const watch = (targetId) => {
      if (!targetId || targetId === want) return;
      if (sess.sid) {
        send('Page.stopScreencast', {}, sess.sid);
        send('Target.detachFromTarget', { sessionId: sess.sid });
      }
      sess.sid = null; want = targetId; setWatched(targetId);
      send('Target.attachToTarget', { targetId, flatten: true });
    };
    const newest = () => Array.from(map.values()).sort((a, b) => b.t - a.t)[0];
    ctlRef.current.watch = watch;

    ws.onopen = () => {
      send('Target.setDiscoverTargets', { discover: true });
      send('Target.getTargets', {}, undefined, (m) => {
        for (const t of m.result?.targetInfos || []) if (isPage(t) && !map.has(t.targetId)) map.set(t.targetId, { id: t.targetId, title: t.title, url: t.url, t: 0 });
        ready = true; sync();
        const first = Array.from(map.values()).find((t) => t.url !== 'about:blank') || newest();
        if (first) watch(first.id); else setNote('no open page yet');
      });
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && cbs[m.id]) { const f = cbs[m.id]; delete cbs[m.id]; f(m); return; }
      const p = m.params || {};
      switch (m.method) {
        case 'Target.targetCreated': {
          const t = p.targetInfo; if (!isPage(t) || map.has(t.targetId)) break;
          map.set(t.targetId, { id: t.targetId, title: t.title, url: t.url, t: Date.now() }); sync();
          log('opened tab' + (t.url && t.url !== 'about:blank' ? ' ' + t.url : ''));
          if (ready && (followRef.current || !want)) watch(t.targetId);
          break;
        }
        case 'Target.targetInfoChanged': {
          const t = p.targetInfo; const cur = map.get(t.targetId); if (!isPage(t) || !cur) break;
          const moved = t.url !== cur.url && t.url !== 'about:blank';
          map.set(t.targetId, { ...cur, title: t.title, url: t.url, t: moved ? Date.now() : cur.t }); sync();
          if (moved) { log('navigated to ' + t.url); if (followRef.current && t.targetId !== want) watch(t.targetId); }
          break;
        }
        case 'Target.targetDestroyed': {
          const cur = map.get(p.targetId); if (!cur) break;
          map.delete(p.targetId); sync(); log('closed tab ' + (cur.url && cur.url !== 'about:blank' ? hostOf(cur.url) : ''));
          if (p.targetId === want) { want = null; sess.sid = null; const n = newest(); if (n) watch(n.id); else { setWatched(null); setNote('no open page'); } }
          break;
        }
        case 'Target.attachedToTarget': {
          if (p.targetInfo.targetId !== want) { send('Target.detachFromTarget', { sessionId: p.sessionId }); break; }
          sess.sid = p.sessionId;
          send('Page.startScreencast', SHOT, sess.sid);
          // Idle pages emit no screencast frames: grab one still so the canvas is never blank.
          send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sess.sid, (r) => { if (r.sessionId === sess.sid && r.result?.data) paint(r.result.data).catch(() => {}); });
          break;
        }
        case 'Page.screencastFrame': {
          if (m.sessionId !== sess.sid) break;
          send('Page.screencastFrameAck', { sessionId: p.sessionId }, sess.sid);
          if (p.metadata?.deviceWidth) { sess.w = p.metadata.deviceWidth; sess.h = p.metadata.deviceHeight; }
          paint(p.data).catch(() => {});
          break;
        }
        default:
      }
    };
    ws.onclose = () => { if (sockRef.current === ws) { sockRef.current = null; setState('closed'); setNote((n) => n || 'disconnected'); } };
    ws.onerror = () => {};
  };

  // Input, scaled from canvas pixels to the remote CSS viewport.
  const cmd = (method, params) => {
    const ws = sockRef.current, sid = sessRef.current.sid;
    if (ws && ws.readyState === 1 && sid) ws.send(JSON.stringify({ id: 1e9 + Math.floor(Math.random() * 1e9), method, params, sessionId: sid }));
  };
  const pt = (e) => {
    const r = e.currentTarget.getBoundingClientRect(), s = sessRef.current;
    return { x: Math.round(((e.clientX - r.left) / r.width) * s.w), y: Math.round(((e.clientY - r.top) / r.height) * s.h) };
  };
  const BTN = ['left', 'middle', 'right'];
  const mouse = (type) => (e) => {
    if (!interactRef.current) return;
    if (type !== 'mouseMoved') e.currentTarget.focus();
    cmd('Input.dispatchMouseEvent', { type, ...pt(e), button: type === 'mouseMoved' ? 'none' : BTN[e.button] || 'left',
      buttons: e.buttons, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, e.detail), modifiers: mods(e) });
  };
  const key = (type) => (e) => {
    if (!interactRef.current) return;
    e.preventDefault();
    const text = type === 'keyDown' && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : (e.key === 'Enter' && type === 'keyDown' ? '\r' : undefined);
    cmd('Input.dispatchKeyEvent', { type: text ? 'keyDown' : type === 'keyDown' ? 'rawKeyDown' : 'keyUp', text, key: e.key, code: e.code,
      windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: mods(e) });
  };
  // Wheel must be non-passive to stop the drawer scrolling under the pointer.
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || state === 'idle') return;
    const onWheel = (e) => {
      if (!interactRef.current) return;
      e.preventDefault();
      cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', ...pt({ currentTarget: cv, clientX: e.clientX, clientY: e.clientY }),
        deltaX: e.deltaX, deltaY: e.deltaY, modifiers: mods(e) });
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
  }, [state]);

  const running = browser.status === 'running';
  const active = state !== 'idle';
  const statusText = state === 'connecting' ? 'connecting…' : state === 'live' ? 'live' : state === 'closed' ? (note || 'disconnected') : note;
  const cur = tabs.find((t) => t.id === watched);
  return h('div', { className: 'mt-6' },
    h('div', { className: 'flex items-center gap-2 mb-2' },
      h('div', { className: 'text-[13px] text-zinc-300 flex-1' }, 'Live view'),
      active && h('span', { className: 'text-[11px] font-mono text-zinc-500' }, statusText),
      state === 'live' && h('button', { className: 'btn-ghost text-[11px]', onClick: () => setFollow((v) => !v) }, follow ? 'Follow: on' : 'Follow: off'),
      state === 'live' && h('button', { className: 'btn-ghost text-[11px]', onClick: () => setInteract((v) => !v) }, interact ? 'Interact: on' : 'Interact: off'),
      active && state !== 'closed' && h('button', { className: 'btn-ghost text-[11px]', onClick: () => { stop(); setState('idle'); } }, 'Stop'),
      state === 'closed' && h('button', { className: 'btn-primary', onClick: start }, 'Reconnect'),
      !active && h('button', { className: 'btn-primary', disabled: !running, onClick: start }, 'Start live view'),
    ),
    !active && !running && h('div', { className: 'text-[12px] text-zinc-500' }, 'resume the browser to watch it'),
    active && h(React.Fragment, null,
      tabs.length > 0 && h('div', { className: 'flex items-stretch gap-1 overflow-x-auto mb-1.5', style: { flexWrap: 'nowrap' } },
        tabs.map((t) => h('button', { key: t.id, title: t.url,
          onClick: () => { setFollow(false); ctlRef.current.watch?.(t.id); },
          className: 'shrink-0 truncate text-[11px] font-mono px-2 py-1 border-b ' + (t.id === watched ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'),
          style: { maxWidth: 200, borderColor: t.id === watched ? 'currentColor' : 'transparent' } }, tabName(t)))),
      cur && cur.url && h('div', { className: 'text-[12px] font-mono text-zinc-500 mb-1.5 truncate', title: cur.url }, cur.url),
      h('canvas', { ref: canvasRef, tabIndex: 0,
        className: 'frame w-full block', style: { aspectRatio: '16 / 9', height: 'auto', background: '#000', outline: 'none',
          cursor: interact && state === 'live' ? 'crosshair' : 'default', opacity: state === 'closed' ? 0.4 : 1 },
        onMouseDown: mouse('mousePressed'), onMouseUp: mouse('mouseReleased'), onMouseMove: mouse('mouseMoved'),
        onContextMenu: (e) => { if (interactRef.current) e.preventDefault(); },
        onKeyDown: key('keyDown'), onKeyUp: key('keyUp') }),
      trail.length > 0 && h('div', { className: 'mt-2 overflow-y-auto text-[11px] font-mono text-zinc-500', style: { maxHeight: 140 } },
        trail.map((r) => h('div', { key: r.k, className: 'flex gap-3 py-0.5' },
          h('span', { className: 'shrink-0 text-zinc-600' }, hms(r.at)),
          h('span', { className: 'min-w-0 break-all text-zinc-400' }, r.text)))),
    ),
  );
}

// ── connect block ───────────────────────────────────────────────────────────
function ConnectBlock({ api, ui, browser, onRotated }) {
  const { confirm, toast } = ui;
  const [cdp, setCdp] = useState(null);       // { cdp_url, expires_at } — secret, state only
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // A different browser, or a state change that kills every socket, drops the URL.
  useEffect(() => { setCdp(null); setErr(''); }, [browser.id]);

  const fetchUrl = async (body) => {
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/v1/browsers/${browser.id}/cdp-url`, body, { quiet: true });
      setCdp({ cdp_url: r.cdp_url, expires_at: r.expires_at });
      return true;
    } catch (e) { setErr(errText(e)); return false; }
    finally { setBusy(false); }
  };

  const rotate = async () => {
    if (!await confirm({
      title: 'Rotate connection URL?',
      body: 'Every existing URL for this browser stops working. Anything connected with an old URL must reconnect.',
      confirmLabel: 'Rotate', danger: true,
    })) return;
    if (await fetchUrl({ rotate: true })) { toast.success('connection URL rotated'); onRotated?.(); }
  };

  const snippet = 'const browser = await chromium.connectOverCDP(cdpUrl);';

  return h('div', { className: 'mt-6' },
    h('div', { className: 'flex items-center gap-2 mb-2' },
      h('div', { className: 'text-[13px] text-zinc-300 flex-1' }, 'Connect'),
      browser.status === 'running' && h('button', { className: 'btn-ghost text-[11px]', disabled: busy, onClick: rotate }, 'Rotate'),
      h('button', { className: 'btn-primary', disabled: busy || browser.status === 'failed', onClick: () => fetchUrl({}) },
        busy ? 'working…' : cdp ? 'Refresh URL' : 'Get CDP URL'),
    ),
    err && h('div', { className: 'text-[12px] text-red-300 mb-2' }, err),
    cdp && h(React.Fragment, null,
      h('div', { className: 'flex items-center gap-2' },
        h('input', { readOnly: true, value: cdp.cdp_url, spellCheck: false, autoComplete: 'off',
          onFocus: (e) => e.target.select(), className: 'input font-mono flex-1', style: { minWidth: 0 } }),
        h(ui.CopyButton, { value: cdp.cdp_url }),
      ),
      cdp.expires_at && h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'expires ' + fmtExpiry(cdp.expires_at)),
      h('pre', { className: 'frame text-[12px] font-mono text-zinc-300 p-3 mt-3 overflow-x-auto' }, snippet),
    ),
  );
}

// ── detail drawer ───────────────────────────────────────────────────────────
function BrowserDrawer({ api, ui, id, onClose, onChanged, act, pending }) {
  const { Drawer, confirm } = ui;
  const [b, setB] = useState(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.get(`/v1/browsers/${id}`, { quiet: true })
      .then((r) => { if (!cancelled) { setB(r); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, id, tick, pending]);

  useEffect(() => {
    if (!b || !TRANSITIONAL.has(b.status)) return;
    const t = setInterval(() => setTick((x) => x + 1), 3000);
    return () => clearInterval(t);
  }, [b]);

  const row = (k, v) => h('div', { key: k, className: 'flex items-baseline gap-3 py-1.5 text-[13px]' },
    h('div', { className: 'w-24 shrink-0 text-zinc-500' }, k),
    h('div', { className: 'min-w-0 flex-1 text-zinc-200 break-all' }, v));
  const idRow = (k, v) => v ? row(k, h('span', { className: 'inline-flex items-center gap-2' },
    h('span', { className: 'font-mono' }, v), h(ui.CopyButton, { value: v }))) : null;

  const busy = pending[id];
  return h(Drawer, { title: b ? label(b) : 'Browser', onClose, width: 'min(980px, 94vw)' },
    err && h('div', { className: 'text-[13px] text-red-300' }, err),
    !b && !err && h('div', { className: 'text-[13px] text-zinc-500' }, 'loading…'),
    b && h(React.Fragment, null,
      row('id', h('span', { className: 'inline-flex items-center gap-2' }, h('span', { className: 'font-mono' }, b.id), h(ui.CopyButton, { value: b.id }))),
      row('status', h('span', { className: 'badge ' + badgeClass(b.status) }, busy || b.status)),
      idRow('sandbox', b.sandbox_id),
      b.region && row('region', b.region),
      row('created', ui.fmtDate(b.created_at)),
      b.status === 'failed' && b.last_error && row('error', h('span', { className: 'text-red-300' }, b.last_error)),
      h('div', { className: 'flex items-center gap-2 mt-4' },
        b.status === 'running' && h('button', { className: 'btn-ghost', disabled: !!busy, onClick: () => act(b, 'pause') }, 'Pause'),
        b.status === 'paused' && h('button', { className: 'btn-ghost', disabled: !!busy, onClick: () => act(b, 'resume') }, 'Resume'),
        h('button', { className: 'btn-danger', disabled: !!busy, onClick: async () => { if (await act(b, 'delete')) onClose(); } }, 'Delete'),
      ),
      b.status !== 'failed' && h(LiveView, { api, browser: b }),
      h(ConnectBlock, { api, ui, browser: b, onRotated: () => setTick((x) => x + 1) }),
    ),
  );
}

// ── new browser modal ───────────────────────────────────────────────────────
function NewBrowserModal({ api, ui, onClose, onCreated }) {
  const { Modal, Field, toast } = ui;
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const create = async () => {
    setBusy(true); setErr('');
    try {
      const body = name.trim() ? { name: name.trim() } : {};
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
      h('button', { className: 'btn-primary', disabled: busy, onClick: create }, busy ? 'Starting browser…' : 'Create'),
    ),
  },
    h(Field, { label: 'Name (optional)' },
      h('input', { className: 'input w-full', value: name, disabled: busy, maxLength: 64, autoFocus: true,
        placeholder: 'checkout-bot', onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) create(); } })),
    busy && h('div', { className: 'text-[12px] text-zinc-500' }, 'This can take up to a minute and a half.'),
    err && h('div', { className: 'text-[12px] text-red-300 mt-2' }, err),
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
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'flex-1' }),
      h('button', { className: 'btn-primary whitespace-nowrap', onClick: () => setShowNew(true) }, 'New browser'),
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
