// The live view's session, kept free of React and the DOM so it can be tested and shared: the
// dashboard's viewer (BrowsersTab.tsx, through use-live.ts) and the embeddable page (app/live)
// both run it.
//
// One browser-level CDP socket carries everything: Target.* events drive the tab list, follow
// mode and activity (browser-tabs.ts); one flattened page session at a time carries
// Page.screencastFrame JPEGs out and Input.* events in. CDP has no "tab brought to front"
// event, so the agent's tab is inferred: the newest open, URL or title change, or attach by
// another client. Tabs open before the view connected are dated by their page's navigation
// start, probed once with `Runtime.evaluate('performance.timeOrigin')`, the one script call a
// live link allows (apps/api browsers/liveScope.ts).
//
// The socket's URL is a credential (a CDP URL, or a live link). It is held only here and in
// the socket, never rendered or logged.

import { addKnown, agentOf, applyEvent, seedEntries, type Entry, type Tab } from './browser-tabs';

export const SHOT = { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 } as const;
export const TRAIL_MAX = 60;
export const PROBE_MS = 2500;
/** Chromium reports a tab's URL change at commit but not the title the page sets afterwards. */
export const REREAD_MS = [1500, 5000];

/** The CDP methods only the dashboard's address bar sends (openTab, navigate, history, reload), over the
 *  owner's own CDP URL. A live link's viewer never calls them, and its scope (apps/api liveScope.ts)
 *  refuses the ones that open or move a page, so a link holder cannot navigate the browser. */
export const OWNER_METHODS = ['Target.createTarget', 'Page.navigate', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.reload'] as const;

export type LiveState = 'idle' | 'connecting' | 'live' | 'closed';
export type Row = Entry & { k: number };
export type LiveSnapshot = {
  state: LiveState; note: string; tabs: Tab[]; watched: string | null; switching: boolean;
  agent: string | null; trail: Row[];
};

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
export type SocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
};

export type SessionDeps = {
  /** Opens the socket (`(url) => new WebSocket(url)` in a browser). */
  open: (url: string) => SocketLike;
  /** Every change to what the view shows. */
  onChange: (patch: Partial<LiveSnapshot>) => void;
  /** A screencast frame or still for the watched session; the caller paints it, then calls `painted`. */
  onFrame: (b64: string, sessionId: string) => void;
  /** Platinum.* events a live link receives (handoff started or ended). */
  onPlatinum?: (method: string, params: any) => void;
  /** The canvas should go blank: the view moved to another tab. */
  onClear?: () => void;
  /** The socket is open (a live page asks what its link is here). */
  onOpen?: () => void;
  /** Whether to keep showing the agent's tab (read on every tab event). */
  following: () => boolean;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  random?: () => number;
};

export type LiveSession = {
  /** Show this tab: stop the old screencast and detach, attach the new tab, screencast it. */
  watch(targetId: string): void;
  /** Show the agent's tab, as inferred. */
  followAgent(): void;
  /** A command on the watched page's session; dropped when none is attached. */
  cmd(method: string, params?: object): void;
  /** A browser-level call that waits for its answer (Platinum.getLiveInfo, Platinum.completeHandoff). */
  call(method: string, params?: object): Promise<Msg>;
  /** Open a tab on `url` (default about:blank) and show it. Resolves with the tab's id, or null. */
  openTab(url?: string): Promise<string | null>;
  /** Go to what the user typed (normalizeAddress) in the watched tab, or a new tab when none is
   *  shown. Resolves false when the address is refused or the browser refused the navigation. */
  navigate(input: string): Promise<boolean>;
  /** One step back (-1) or forward (+1) in the watched tab's history; nothing at either end. */
  history(delta: -1 | 1): void;
  /** Reload the watched tab. */
  reload(): void;
  /** The caller painted a frame of `sessionId`: the view is live once the watched tab has painted. */
  painted(sessionId: string): void;
  /** Whether a frame of `sessionId` would still be shown (a slow decode must not paint the old tab). */
  current(sessionId: string): boolean;
  /** The watched page's CSS viewport, from the screencast's metadata. */
  readonly viewport: { w: number; h: number };
  close(): void;
};

export function openLiveSession(url: string, deps: SessionDeps): LiveSession {
  const now = deps.now ?? Date.now;
  const later = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const random = deps.random ?? Math.random;
  const ws = deps.open(url);
  const map = new Map<string, Tab>();                 // targetId -> tab
  const own = new Set<string>();                      // targets this view attaches to itself
  const early: Entry[] = [];                          // activity before the seed lines are in
  const cbs = new Map<number, (m: Msg) => void>();
  const sess = { sid: null as string | null, viewport: { w: 1920, h: 1080 } };
  let seq = 0, want: string | null = null, discovered = false, ready = false, closed = false;
  let trail: Row[] = [];

  const send = (method: string, params?: object, sessionId?: string, cb?: (m: Msg) => void) => {
    if (ws.readyState !== 1) return;
    const id = ++seq;
    if (cb) cbs.set(id, cb);
    ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
  };
  const sync = () => deps.onChange({ tabs: Array.from(map.values()), agent: agentOf(map.values())?.id || null });
  const row = (e: Entry): Row => ({ ...e, k: random() });
  const log = (e: Entry | null) => {
    if (!e) return;
    if (!ready) { early.unshift(e); return; }
    trail = [row(e), ...trail].slice(0, TRAIL_MAX);
    deps.onChange({ trail });
  };
  const clear = () => deps.onClear?.();

  const watch = (targetId: string) => {
    if (!targetId || targetId === want) return;
    if (sess.sid) {
      send('Page.stopScreencast', {}, sess.sid);
      send('Target.detachFromTarget', { sessionId: sess.sid });
    }
    if (want) own.delete(want);
    sess.sid = null; want = targetId; own.add(targetId);
    deps.onChange({ watched: targetId, switching: true });
    clear();
    send('Target.attachToTarget', { targetId, flatten: true }, undefined, (r) => {
      const sid = r.result?.sessionId as string | undefined;
      if (!sid) { if (want === targetId) deps.onChange({ note: 'could not attach to the tab' }); return; }
      if (want !== targetId) { send('Target.detachFromTarget', { sessionId: sid }); return; }
      sess.sid = sid;
      send('Page.startScreencast', SHOT, sid);
      // Idle pages emit no screencast frames: grab one still so the canvas is never blank.
      send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sid, (s) => { if (s.result?.data && sid === sess.sid) deps.onFrame(s.result.data, sid); });
    });
  };
  const openTab = (url = 'about:blank'): Promise<string | null> => new Promise((resolve) => {
    if (ws.readyState !== 1) return resolve(null);
    send('Target.createTarget', { url }, undefined, (r) => {
      const id = r.result?.targetId as string | undefined;
      if (!id) { deps.onChange({ note: `could not open a tab: ${r.error?.message ?? 'refused'}` }); return resolve(null); }
      watch(id);
      resolve(id);
    });
  });
  const followAgent = () => {
    if (!ready) return;
    const a = agentOf(map.values());
    if (a) watch(a.id);
    else { want = null; sess.sid = null; deps.onChange({ watched: null, state: 'connecting', note: 'no open page' }); clear(); }
  };

  // Dates each page open before the view connected by its navigation start, clamped to before
  // now so a skewed remote clock never outranks a live event.
  const probe = (done: () => void) => {
    const t0 = now();
    const left = new Set(Array.from(map.values()).filter((t) => t.url && t.url !== 'about:blank').map((t) => t.id));
    let fin = false;
    const finish = () => { if (!fin) { fin = true; done(); } };
    if (!left.size) return finish();
    later(finish, PROBE_MS);
    for (const id of left) {
      own.add(id);
      const end = (sid: string | null) => {
        if (sid) send('Target.detachFromTarget', { sessionId: sid }, undefined, () => { if (id !== want) own.delete(id); });
        else if (id !== want) own.delete(id);
        left.delete(id); if (!left.size) finish();
      };
      send('Target.attachToTarget', { targetId: id, flatten: true }, undefined, (r) => {
        const sid = r.result?.sessionId as string | undefined;
        if (!sid) return end(null);
        send('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true }, sid, (e) => {
          const v = Number(e.result?.result?.value), cur = map.get(id);
          if (cur && v > 0 && !fin) cur.t = Math.max(cur.t, Math.min(v, t0 - 1));
          end(sid);
        });
      });
    }
  };

  const onTarget = (method: string, p: any) => {
    const id = p.targetInfo?.targetId || p.targetId;
    const known = map.has(id);
    const e = applyEvent(map, method, p, now(), own);
    if (!known && !map.has(id)) return;
    sync(); log(e);
    if (e?.kind === 'nav' || e?.kind === 'open') {
      for (const ms of REREAD_MS) later(() => {
        if (!closed && map.has(id)) send('Target.getTargetInfo', { targetId: id }, undefined, (r) => {
          if (r.result?.targetInfo && map.has(id)) onTarget('Target.targetInfoChanged', { targetInfo: r.result.targetInfo });
        });
      }, ms);
    }
    if (method === 'Target.targetDestroyed' && id === want) { own.delete(id); want = null; sess.sid = null; }
    if (ready && (deps.following() || !want)) followAgent();
  };

  ws.onopen = () => {
    deps.onOpen?.();
    // Discovery replays a targetCreated for every existing target before it answers; those
    // are the open tabs, not new ones.
    send('Target.setDiscoverTargets', { discover: true }, undefined, () => {
      discovered = true;
      send('Target.getTargets', {}, undefined, (m) => {
        for (const t of m.result?.targetInfos || []) addKnown(map, t);
        sync();
        probe(() => {
          if (closed || ready) return;
          ready = true; sync();
          trail = [...early, ...seedEntries(map.values())].map(row).slice(0, TRAIL_MAX);
          deps.onChange({ trail });
          followAgent();
        });
      });
    });
  };
  ws.onmessage = (ev) => {
    let m: Msg;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.id && cbs.has(m.id)) { const f = cbs.get(m.id)!; cbs.delete(m.id); f(m); return; }
    const p = m.params || {};
    switch (m.method) {
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged':
      case 'Target.targetDestroyed':
        if (!discovered && m.method === 'Target.targetCreated') { addKnown(map, p.targetInfo); sync(); break; }
        onTarget(m.method, p);
        break;
      case 'Page.screencastFrame': {
        if (!m.sessionId || m.sessionId !== sess.sid) break;
        send('Page.screencastFrameAck', { sessionId: p.sessionId }, sess.sid);
        if (p.metadata?.deviceWidth) sess.viewport = { w: p.metadata.deviceWidth, h: p.metadata.deviceHeight };
        deps.onFrame(p.data, m.sessionId);
        break;
      }
      default:
        if (m.method?.startsWith('Platinum.')) deps.onPlatinum?.(m.method, p);
    }
  };
  ws.onclose = () => {
    if (closed) return;
    closed = true;
    for (const f of cbs.values()) f({ error: { message: 'disconnected' } });
    cbs.clear();
    deps.onChange({ state: 'closed', note: 'disconnected' });
  };
  ws.onerror = () => {};

  return {
    watch,
    followAgent,
    cmd(method, params) {
      if (sess.sid) send(method, params, sess.sid);
    },
    openTab,
    navigate(input) {
      const url = normalizeAddress(input);
      if (!url) return Promise.resolve(false);
      const sid = sess.sid;
      if (!sid) return openTab(url).then((id) => !!id);
      return new Promise((resolve) => {
        send('Page.navigate', { url }, sid, (r) => {
          const why = r.error?.message || r.result?.errorText;
          if (why) deps.onChange({ note: `could not open ${url}: ${why}` });
          resolve(!why);
        });
      });
    },
    history(delta) {
      const sid = sess.sid;
      if (!sid) return;
      send('Page.getNavigationHistory', {}, sid, (r) => {
        const at = r.result?.currentIndex, entries = r.result?.entries;
        const to = typeof at === 'number' && Array.isArray(entries) ? entries[at + delta] : undefined;
        if (to && sid === sess.sid) send('Page.navigateToHistoryEntry', { entryId: to.id }, sid);
      });
    },
    reload() {
      if (sess.sid) send('Page.reload', {}, sess.sid);
    },
    call(method, params) {
      return new Promise((resolve) => {
        if (ws.readyState !== 1) return resolve({ error: { message: 'not connected' } });
        send(method, params, undefined, resolve);
      });
    },
    painted(sessionId) {
      if (sessionId === sess.sid && !closed) deps.onChange({ state: 'live', note: '', switching: false });
    },
    current: (sessionId) => sessionId === sess.sid && !closed,
    get viewport() { return sess.viewport; },
    close() {
      closed = true;
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      cbs.clear();
      try { ws.close(); } catch { /* already closed */ }
    },
  };
}

// ── address bar: what a person typed, as the URL the tab goes to ───────────

/** What a person typed into the live view's address bar, as a URL: an http(s) URL as it is,
 *  about:blank, or a host (with an optional port and path) given https://. Anything else (a
 *  javascript:, file:, chrome: or data: URL, words with spaces) is null: the address bar opens web
 *  pages, and a restricted browser would refuse the rest anyway. */
export function normalizeAddress(input: string): string | null {
  const s = (input || '').trim();
  if (!s) return null;
  if (s === 'about:blank') return s;
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).href; } catch { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+:\d+(\/|$)/.test(s)) return null;   // another scheme (host:port is fine)
  if (/\s/.test(s)) return null;
  const host = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
  if (!(host === 'localhost' || host.includes('.') || /^\[[0-9a-f:]+\]$/i.test(host))) return null;
  try { return new URL('https://' + s).href; } catch { return null; }
}

// ── input: a pointer or key event, as the CDP Input command it becomes ─────

type Mods = { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean };
type Rect = { left: number; top: number; width: number; height: number };
type Viewport = { w: number; h: number };

export const modifiers = (e: Mods) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

/** A point on the canvas, scaled from its CSS box to the remote page's CSS viewport. */
export function toPage(e: { clientX: number; clientY: number }, r: Rect, v: Viewport): { x: number; y: number } {
  return { x: Math.round(((e.clientX - r.left) / r.width) * v.w), y: Math.round(((e.clientY - r.top) / r.height) * v.h) };
}

const BUTTONS = ['left', 'middle', 'right'] as const;
export type MouseType = 'mousePressed' | 'mouseReleased' | 'mouseMoved';

/** Input.dispatchMouseEvent's parameters for a press, release or move. */
export function mouseParams(type: MouseType, e: Mods & { clientX: number; clientY: number; button: number; buttons: number; detail: number }, r: Rect, v: Viewport) {
  return {
    type, ...toPage(e, r, v), button: type === 'mouseMoved' ? 'none' : BUTTONS[e.button] || 'left',
    buttons: e.buttons, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, e.detail), modifiers: modifiers(e),
  };
}

/** Input.dispatchMouseEvent's parameters for a wheel turn. */
export function wheelParams(e: Mods & { clientX: number; clientY: number; deltaX: number; deltaY: number }, r: Rect, v: Viewport) {
  return { type: 'mouseWheel', ...toPage(e, r, v), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) };
}

/** Input.dispatchKeyEvent's parameters, or null for a key the viewer keeps (Escape). A printable
 *  key without Ctrl or Meta carries its text; Enter carries a carriage return. */
export function keyParams(type: 'keyDown' | 'keyUp', e: Mods & { key: string; code: string; keyCode: number }) {
  if (e.key === 'Escape') return null;
  const text = type === 'keyDown' && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : (e.key === 'Enter' && type === 'keyDown' ? '\r' : undefined);
  return {
    type: text ? 'keyDown' : type === 'keyDown' ? 'rawKeyDown' : 'keyUp', text, key: e.key, code: e.code,
    windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: modifiers(e),
  };
}

// ── the embeddable page: which socket a link may open ──────────────────────

/**
 * The CDP URL a live page was given in its fragment, or null when the page must not open it.
 * Only wss:// (ws:// on localhost) to a host under one of `suffixes`, with a live token in `t`:
 * the page never connects a socket anywhere else, whatever URL it is handed.
 */
export function linkFromFragment(hash: string, suffixes: readonly string[]): string | null {
  const raw = hash.replace(/^#/, '');
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw.includes('%3A') ? decodeURIComponent(raw) : raw); } catch { return null; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (!(u.protocol === 'wss:' || (u.protocol === 'ws:' && local))) return null;
  if (!local && !suffixes.some((s) => u.hostname === s.replace(/^\./, '') || u.hostname.endsWith(s.startsWith('.') ? s : `.${s}`))) return null;
  if (!/^lv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(u.searchParams.get('t') ?? '')) return null;
  return u.toString();
}
