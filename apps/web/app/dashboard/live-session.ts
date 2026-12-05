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

import { addKnown, agentOf, applyEvent, isNewTabPage, seedEntries, type Entry, type Tab } from './browser-tabs';

export const SHOT = { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 } as const;
export const TRAIL_MAX = 60;
export const PROBE_MS = 2500;
/** Chromium reports a tab's URL change at commit but not the title the page sets afterwards. */
export const REREAD_MS = [1500, 5000];

/** The CDP methods only the dashboard's tab strip and address bar send (open and close a tab, go to an
 *  address, back and forward, reload, stop). They go on the view's own link first; a control link refuses
 *  the ones that open, close or move a page (apps/api liveScope.ts), so a link holder cannot navigate, and
 *  after its first refusal they go over the owner's own CDP URL (SessionDeps.owner, ownerChannel). Reload
 *  and the history read are in a control link's scope and stay on the view's socket. A live page (app/live)
 *  calls none of them. */
export const OWNER_METHODS = ['Target.createTarget', 'Page.navigate', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.reload', 'Target.closeTarget', 'Page.stopLoading'] as const;

/** `empty`: connected, and the browser has no page to show (no tab open, or only Chromium's own pages). */
export type LiveState = 'idle' | 'connecting' | 'live' | 'empty' | 'closed';
export type Row = Entry & { k: number };
export type LiveSnapshot = {
  state: LiveState; note: string; tabs: Tab[]; watched: string | null; switching: boolean;
  agent: string | null; trail: Row[];
  /** Whether the shown tab can step back or forward (Page.getNavigationHistory, read on each move). */
  nav: { back: boolean; forward: boolean };
  /** A navigation this view started (address, reload, back or forward) has not been answered yet. */
  loading: boolean;
  /** Why the last address or new tab did not open, in words for the address bar; '' once one opens. */
  navError: string;
  /** The link's mode (view, control, drive) as Platinum.getLiveInfo says; null until it answers. */
  mode: string | null;
};

/** A screencast's frame size limits (Page.startScreencast maxWidth and maxHeight). */
export type Shot = { maxWidth: number; maxHeight: number };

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

/** A command on the owner's own CDP connection, on the page `targetId` (attached for the call) or the
 *  browser when null. `run` gets a `send` for that page and may send several commands in order. */
export type OwnerChannel = <T>(targetId: string | null, run: (send: (method: string, params?: object) => Promise<Msg>) => Promise<T>) => Promise<T>;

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
  /** The owner's own CDP connection, for OWNER_METHODS (the dashboard; a live page has none). Without
   *  it they go on the view's socket, which a live link refuses. */
  owner?: OwnerChannel;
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
   *  shown or the shown one is Chromium's New Tab page (a live link takes no command there).
   *  Resolves false when the address is refused or the browser refused the navigation. */
  navigate(input: string): Promise<boolean>;
  /** One step back (-1) or forward (+1) in the watched tab's history; nothing at either end. */
  history(delta: -1 | 1): void;
  /** Reload the watched tab. */
  reload(): void;
  /** Stop the watched tab's load. */
  stop(): void;
  /** Close a tab. Resolves false when the browser refused. */
  closeTab(targetId: string): Promise<boolean>;
  /** Frames up to this size from now on (the screencast restarts on the shown tab). */
  screencast(shot: Shot): void;
  /** Bring a tab to the front (attached and shown first when it is not the shown one): the agent's
   *  tab when a person hands control back. Resolves false when it could not. */
  front(targetId: string): Promise<boolean>;
  /** A full-quality PNG of the shown tab (base64), or null. */
  screenshot(): Promise<string | null>;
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
  let shot: { format: string; quality: number; maxWidth: number; maxHeight: number; everyNthFrame: number } = { ...SHOT };
  // Whether the view's own link takes OWNER_METHODS. A control link refuses the METHOD (-32601, its
  // scope has no navigation): from then on they go to the owner's connection. A drive link takes them;
  // when it refuses one it refuses the PARAMETERS (-32602: an address off the public web) or the tab
  // (a session on a page it does not act in), and those go back to the caller, never elsewhere: the
  // owner's CDP URL is held by the person's own handoff. The link's mode comes from Platinum.getLiveInfo.
  let linkRefuses = false;
  let linkMode: string | null = null;
  let loads = 0;                                      // navigations started here and not yet answered
  const opened = new Set<string>();                  // tabs this view opened (the person's), until listed
  let fronting: { id: string; done: (ok: boolean) => void } | null = null;
  let trail: Row[] = [];
  // The New Tab page shown without a session (watch), until it goes to a web page and is attached.
  let bare: string | null = null;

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
    const had = want;
    if (want) own.delete(want);
    sess.sid = null; want = targetId; bare = null;
    // Chromium's New Tab page (a headful browser's first tab): listed, but never attached, since a live
    // link takes no command on Chromium's own pages, and nothing to paint. It is shown at once as an
    // empty New Tab (live), and an address typed there opens in a new tab (navigate). Should the tab go
    // to a web page, it is attached then (onTarget).
    if (isNewTabPage(map.get(targetId)?.url)) {
      bare = targetId;
      deps.onChange({ watched: targetId, switching: false, state: 'live', note: '', nav: { back: false, forward: false } });
      clear();
      return;
    }
    own.add(targetId);
    // From no page to one: not empty any more, live once it paints.
    deps.onChange({ watched: targetId, switching: true, ...(had ? {} : { state: 'connecting' as const }) });
    clear();
    send('Target.attachToTarget', { targetId, flatten: true }, undefined, (r) => {
      const sid = r.result?.sessionId as string | undefined;
      if (!sid) { if (want === targetId) deps.onChange({ note: 'could not attach to the tab' }); return; }
      if (want !== targetId) { send('Target.detachFromTarget', { sessionId: sid }); return; }
      sess.sid = sid;
      if (fronting?.id === targetId) { const f = fronting; fronting = null; send('Page.bringToFront', {}, sid, (r) => f.done(!r.error)); }
      send('Page.startScreencast', shot, sid);
      readHistory();
      // Idle pages emit no screencast frames: grab one still so the canvas is never blank.
      send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sid, (s) => { if (s.result?.data && sid === sess.sid) deps.onFrame(s.result.data, sid); });
    });
  };
  // OWNER_METHODS go on the view's own socket first: a link that may navigate takes them, and a
  // person's link is never held by a handoff. One whose METHOD a control link's scope refuses goes,
  // with the rest of its run, to the owner's connection when there is one (the dashboard), and so
  // does every later one. Any other refusal is the caller's answer (refusal, below).
  const onView = (targetId: string | null) => (method: string, params?: object) => new Promise<Msg>((resolve) => {
    if (ws.readyState !== 1) return resolve({ error: { message: 'not connected' } });
    send(method, params, targetId ? sess.sid ?? undefined : undefined, (m) => {
      if (deps.owner && refusal(m, linkMode) === 'method') { linkRefuses = true; return resolve({ error: { message: REFUSED_BY_LINK, refusedByLink: true } } as Msg); }
      resolve(m);
    });
  });
  const ownerCall = async <T>(targetId: string | null, run: (send: (method: string, params?: object) => Promise<Msg>) => Promise<T>): Promise<T> => {
    if (!linkRefuses || !deps.owner) {
      let refused = false;
      const out = await run(async (method, params) => {
        if (refused) return { error: { message: REFUSED_BY_LINK } };
        const m = await onView(targetId)(method, params);
        if ((m.error as any)?.refusedByLink) refused = true;
        return m;
      });
      if (!refused) return out;
    }
    return deps.owner!(targetId, run);
  };
  // Why an address or a new tab did not open, for the person: the link's refusal in words, else the
  // browser's own reason.
  const failed = (what: string, m: Msg | null, err?: unknown) => {
    const kind = m ? refusal(m, linkMode) : null;
    const why = kind === 'params' ? `${what} is not on the public web: this view opens only public web pages`
      : kind === 'tab' ? `${what}: this tab is on a page the live view does not act in; open a new tab`
      : `could not open ${what}: ${m?.error?.message || m?.result?.errorText || (err as Error)?.message || err || 'refused'}`;
    deps.onChange({ note: why, navError: why });
  };
  const busy = <T>(p: Promise<T>): Promise<T> => {
    loads++; deps.onChange({ loading: true });
    const done = () => { loads = Math.max(0, loads - 1); if (!loads && !closed) deps.onChange({ loading: false }); };
    return p.then((v) => { done(); return v; }, (e) => { done(); throw e; });
  };
  // Back and forward follow the shown tab: read after each attach and each move of it.
  const readHistory = () => {
    const sid = sess.sid;
    if (!sid) return;
    send('Page.getNavigationHistory', {}, sid, (r) => {
      if (sid !== sess.sid) return;
      const at = r.result?.currentIndex, n = Array.isArray(r.result?.entries) ? r.result.entries.length : 0;
      deps.onChange({ nav: typeof at === 'number' ? { back: at > 0, forward: at < n - 1 } : { back: false, forward: false } });
    });
  };
  const openTab = (url = 'about:blank'): Promise<string | null> => {
    if (ws.readyState !== 1) return Promise.resolve(null);
    deps.onChange({ navError: '' });
    const what = url === 'about:blank' ? 'a tab' : url;
    return ownerCall(null, (owner) => owner('Target.createTarget', { url })).then((r) => {
      const id = r.result?.targetId as string | undefined;
      if (!id) { failed(what, r); return null; }
      markPerson(id);
      if (!closed) watch(id);
      return id;
    }, (e) => { failed(what, null, e); return null; });
  };
  // A tab the person opened is never the agent's (agentOf skips it). Its targetCreated may come before
  // or after the createTarget answer: whichever is second marks it.
  const markPerson = (id: string) => {
    const t = map.get(id);
    if (!t) { opened.add(id); return; }
    map.set(id, { ...t, by: 'person' });
    sync();
  };
  const followAgent = () => {
    if (!ready) return;
    const a = agentOf(map.values());
    if (a) watch(a.id);
    else { want = null; sess.sid = null; deps.onChange({ watched: null, state: 'empty', note: '', switching: false }); clear(); }
  };

  // Dates each page open before the view connected by its navigation start, clamped to before
  // now so a skewed remote clock never outranks a live event.
  const probe = (done: () => void) => {
    const t0 = now();
    const left = new Set(Array.from(map.values()).filter((t) => t.url && t.url !== 'about:blank' && !isNewTabPage(t.url)).map((t) => t.id));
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
    if (!known && opened.delete(id) && map.has(id)) map.set(id, { ...map.get(id)!, by: 'person' });
    if (!known && !map.has(id)) return;
    sync(); log(e);
    if (e?.kind === 'nav' || e?.kind === 'open') {
      for (const ms of REREAD_MS) later(() => {
        if (!closed && map.has(id)) send('Target.getTargetInfo', { targetId: id }, undefined, (r) => {
          if (r.result?.targetInfo && map.has(id)) onTarget('Target.targetInfoChanged', { targetInfo: r.result.targetInfo });
        });
      }, ms);
    }
    if (method === 'Target.targetDestroyed' && id === want) { own.delete(id); want = null; sess.sid = null; bare = null; }
    // The New Tab shown without a session went to a web page: attach it now.
    if (id === bare && map.has(id) && !isNewTabPage(map.get(id)!.url)) { want = null; watch(id); }
    if (id === want && e?.kind === 'nav') for (const ms of [0, ...REREAD_MS]) later(() => { if (!closed && id === want) readHistory(); }, ms);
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
          // What this link may do (a drive link takes the tab strip's calls itself); answered by the relay.
          send('Platinum.getLiveInfo', {}, undefined, (r) => {
            if (typeof r.result?.mode === 'string') { linkMode = r.result.mode; deps.onChange({ mode: linkMode }); }
          });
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
      const target = want;
      if (!sess.sid || !target || isNewTabPage(map.get(target)?.url)) return openTab(url).then((id) => !!id);
      deps.onChange({ navError: '' });
      return busy(ownerCall(target, (owner) => owner('Page.navigate', { url }))).then((r) => {
        const why = r.error?.message || r.result?.errorText;
        if (why) failed(url, r);
        return !why;
      }, (e) => { failed(url, null, e); return false; });
    },
    history(delta) {
      const target = want;
      if (!sess.sid || !target) return;
      void busy(ownerCall(target, async (owner) => {
        const r = await owner('Page.getNavigationHistory', {});
        const at = r.result?.currentIndex, entries = r.result?.entries;
        const to = typeof at === 'number' && Array.isArray(entries) ? entries[at + delta] : undefined;
        if (to && target === want) await owner('Page.navigateToHistoryEntry', { entryId: to.id });
      })).catch(() => {});
    },
    reload() {
      const sid = sess.sid;
      if (!sid) return;
      void busy(new Promise<Msg>((resolve) => send('Page.reload', {}, sid, resolve)));
    },
    stop() {
      const target = want;
      if (!sess.sid || !target) return;
      void ownerCall(target, (owner) => owner('Page.stopLoading', {})).catch(() => {});
    },
    closeTab(targetId) {
      if (ws.readyState !== 1) return Promise.resolve(false);
      return ownerCall(null, (owner) => owner('Target.closeTarget', { targetId })).then((r) => {
        const ok = r.result?.success !== false && !r.error;
        if (!ok) deps.onChange({ note: `could not close the tab: ${r.error?.message ?? 'refused'}` });
        return ok;
      }, (e) => { deps.onChange({ note: `could not close the tab: ${e?.message ?? e}` }); return false; });
    },
    screenshot() {
      const sid = sess.sid;
      if (!sid) return Promise.resolve(null);
      return new Promise((resolve) => send('Page.captureScreenshot', { format: 'png' }, sid, (r) => resolve(typeof r.result?.data === 'string' ? r.result.data : null)));
    },
    front(targetId) {
      // The New Tab page takes no command over a live link: nothing to bring forward, and no wait for it.
      if (!map.has(targetId) || ws.readyState !== 1 || isNewTabPage(map.get(targetId)!.url)) return Promise.resolve(false);
      if (targetId === want && sess.sid) {
        const sid = sess.sid;
        return new Promise((resolve) => send('Page.bringToFront', {}, sid, (r) => resolve(!r.error)));
      }
      return new Promise((resolve) => {
        fronting?.done(false);
        fronting = { id: targetId, done: resolve };
        watch(targetId);
        later(() => { if (fronting?.id === targetId) { fronting = null; resolve(false); } }, 3000);
      });
    },
    screencast(next) {
      shot = { ...SHOT, maxWidth: Math.round(next.maxWidth), maxHeight: Math.round(next.maxHeight) };
      const sid = sess.sid;
      if (!sid) return;
      send('Page.stopScreencast', {}, sid);
      send('Page.startScreencast', shot, sid);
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

/** What a live link's scope answers a method it does not take (apps/api liveScope.ts POLICIES): a
 *  control link without navigation refuses OWNER_METHODS this way. A browser's own refusal (a
 *  restricted browser's filter, a bad URL) is not this, and goes back to the caller as it is. */
export const scopeRefused = (m: Msg) => {
  const e = m?.error;
  return !!e && (e.code === -32601 || e.code === -32602) && /live link/.test(String(e.message || ''));
};

/** Which refusal a live link's answer is, if any (null: not the link's).
 *    method  the link's scope does not take the method (-32601): a control link and OWNER_METHODS.
 *            Never on a drive link, which takes them all.
 *    params  the scope takes the method, not these parameters (-32602): an address off the public web.
 *    tab     the session is on a page the link does not act in (Chromium's own page, a private address).
 *  Only `method` may send the call, and later ones, to the owner's connection. */
export function refusal(m: Msg, mode: string | null): 'method' | 'params' | 'tab' | null {
  if (!scopeRefused(m)) return null;
  if (m.error.code === -32602) return 'params';
  if (/which is not a web page/.test(String(m.error.message))) return 'tab';
  return mode === 'drive' ? 'params' : 'method';
}
const REFUSED_BY_LINK = 'refused by the live link';

// ── the owner's connection: what a live link may not send ─────────────────

export const OWNER_CALL_MS = 10_000;

/**
 * The owner's own CDP connection for OWNER_METHODS, opened per call and closed after it: the
 * dashboard's view watches and drives over a control live link, which may not open or move a page
 * (apps/api liveScope.ts). `mint` gives the browser's CDP URL (a credential, held here and in the
 * socket only, never rendered or logged), minted again when the last has under 30 s left. A call on
 * a page attaches to it flat first. A call that has no answer in OWNER_CALL_MS fails.
 */
export function ownerChannel(mint: () => Promise<{ url: string; exp?: string | null }>, open: (url: string) => SocketLike,
  opts: { now?: () => number; setTimeout?: (fn: () => void, ms: number) => unknown } = {}): OwnerChannel {
  const now = opts.now ?? Date.now;
  const later = opts.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  let secret: { url: string; exp?: string | null } | null = null;
  const fresh = async () => {
    if (!secret || (secret.exp && new Date(secret.exp).getTime() - now() < 30_000)) secret = await mint();
    return secret.url;
  };
  return async (targetId, run) => {
    const ws = open(await fresh());
    let seq = 0, done = false;
    const cbs = new Map<number, (m: Msg) => void>();
    const finish = () => {
      done = true;
      for (const f of cbs.values()) f({ error: { message: 'disconnected' } });
      cbs.clear();
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    };
    const raw = (method: string, params?: object, sessionId?: string) => new Promise<Msg>((resolve) => {
      if (done || ws.readyState !== 1) return resolve({ error: { message: 'not connected' } });
      const id = ++seq;
      cbs.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
    });
    ws.onmessage = (ev) => {
      let m: Msg;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id && cbs.has(m.id)) { const f = cbs.get(m.id)!; cbs.delete(m.id); f(m); }
    };
    ws.onclose = () => { if (!done) finish(); };
    ws.onerror = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onclose = () => { reject(new Error('could not connect')); if (!done) finish(); };
        later(() => reject(new Error('timed out')), OWNER_CALL_MS);
      });
      ws.onclose = () => { if (!done) finish(); };
      let sid: string | undefined;
      if (targetId) {
        const a = await raw('Target.attachToTarget', { targetId, flatten: true });
        sid = a.result?.sessionId;
        if (!sid) throw new Error(a.error?.message ?? 'could not attach to the tab');
      }
      return await Promise.race([
        run((method, params) => raw(method, params, sid)),
        new Promise<never>((_, reject) => later(() => reject(new Error('timed out')), OWNER_CALL_MS)),
      ]);
    } finally { finish(); }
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

/** The remote browser runs on Linux, where the shortcuts are Ctrl's. A person on a Mac presses ⌘:
 *  with `metaAsCtrl` their ⌘ is sent as Ctrl (⌘A selects all, ⌘C copies, ⌘-click opens a tab). */
export type InputOpts = { metaAsCtrl?: boolean; sendEscape?: boolean };
const asSent = (e: Mods, o: InputOpts = {}): Mods => (o.metaAsCtrl && e.metaKey ? { ...e, metaKey: false, ctrlKey: true } : e);

/** A point on the canvas, scaled from its CSS box to the remote page's CSS viewport, and kept inside
 *  it (a drag that leaves the canvas keeps its edge). */
export function toPage(e: { clientX: number; clientY: number }, r: Rect, v: Viewport): { x: number; y: number } {
  const clamp = (n: number, max: number) => Math.min(Math.max(n, 0), Math.max(0, max - 1));
  return {
    x: clamp(Math.round(((e.clientX - r.left) / r.width) * v.w), v.w),
    y: clamp(Math.round(((e.clientY - r.top) / r.height) * v.h), v.h),
  };
}

const BUTTONS = ['left', 'middle', 'right'] as const;
export type MouseType = 'mousePressed' | 'mouseReleased' | 'mouseMoved';

/** The button a move carries: the one held (a drag), else none. `buttons` is the DOM's bit field
 *  (1 left, 2 right, 4 middle). */
export const heldButton = (buttons: number) => (buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none');

/** Input.dispatchMouseEvent's parameters for a press, release or move. A press carries its click
 *  count (2 for a double-click); a move carries the held button, so a drag drags. */
export function mouseParams(type: MouseType, e: Mods & { clientX: number; clientY: number; button: number; buttons: number; detail: number }, r: Rect, v: Viewport, o: InputOpts = {}) {
  return {
    type, ...toPage(e, r, v), button: type === 'mouseMoved' ? heldButton(e.buttons) : BUTTONS[e.button] || 'left',
    buttons: e.buttons, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, e.detail), modifiers: modifiers(asSent(e, o)),
  };
}

/** Line and page wheel steps (Firefox, some mice) in pixels: Chromium's own 40 px per line. */
const LINE_PX = 40;

/** Input.dispatchMouseEvent's parameters for a wheel turn. The delta is scaled from the canvas to the
 *  page, so the page moves under the pointer as far as a local page would; lines and pages become
 *  pixels. */
export function wheelParams(e: Mods & { clientX: number; clientY: number; deltaX: number; deltaY: number; deltaMode?: number }, r: Rect, v: Viewport, o: InputOpts = {}) {
  const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? r.height : 1;
  const sx = r.width > 0 ? v.w / r.width : 1, sy = r.height > 0 ? v.h / r.height : 1;
  return {
    type: 'mouseWheel', ...toPage(e, r, v),
    deltaX: Math.round(e.deltaX * unit * sx), deltaY: Math.round(e.deltaY * unit * sy), modifiers: modifiers(asSent(e, o)),
  };
}

/** Input.dispatchKeyEvent's parameters, or null for a key the viewer keeps (Escape, unless
 *  `sendEscape`: the full view sends Shift+Esc as Escape). A printable key without Ctrl or Meta
 *  carries its text; Enter carries a carriage return. A held key repeats. */
export function keyParams(type: 'keyDown' | 'keyUp', e0: Mods & { key: string; code: string; keyCode: number; repeat?: boolean }, o: InputOpts = {}) {
  if (e0.key === 'Escape' && !o.sendEscape) return null;
  if (e0.key === 'Escape') return { type: type === 'keyDown' ? 'rawKeyDown' : 'keyUp', text: undefined, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, modifiers: 0 };
  // ⌘ itself, sent as Ctrl.
  const e = o.metaAsCtrl && e0.key === 'Meta' ? { ...asSent(e0, o), key: 'Control', code: e0.code.replace('Meta', 'Control'), keyCode: 17 } : { ...e0, ...asSent(e0, o) };
  const text = type === 'keyDown' && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : (e.key === 'Enter' && type === 'keyDown' ? '\r' : undefined);
  return {
    type: text ? 'keyDown' : type === 'keyDown' ? 'rawKeyDown' : 'keyUp', text, key: e.key, code: e.code,
    windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: modifiers(e),
    ...(e0.repeat && type === 'keyDown' ? { autoRepeat: true } : {}),
  };
}

/** A paste shortcut (Ctrl+V, or ⌘V on a Mac): the viewer pastes the local clipboard's text into the
 *  page (Input.insertText) instead of sending the keys, which would paste the remote clipboard. */
export const isPasteKey = (e: Mods & { key: string }, o: InputOpts = {}) =>
  (e.key === 'v' || e.key === 'V') && !e.altKey && !e.shiftKey && !!(o.metaAsCtrl ? e.metaKey || e.ctrlKey : e.ctrlKey);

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
