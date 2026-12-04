'use client';
// The live view as a React hook: a live session (live-session.ts) plus the canvases it paints.
// The dashboard's viewer (BrowsersTab.tsx) and the embeddable page (app/live) both use it.
//
// `mint` returns the socket's URL (a live link's cdp_url). It is held only in this hook's refs
// and the socket, never rendered, stored or logged; a fresh one is minted when the last has
// under 30 s left.

import { useCallback, useEffect, useRef, useState } from 'react';
import { openLiveSession, ownerChannel, type LiveSession, type LiveSnapshot, type OwnerChannel, type Shot, type SocketLike } from './live-session';

export type Mint = () => Promise<{ url: string; exp?: string | null }>;
export type LiveView = LiveSnapshot & {
  follow: boolean;
  setFollow: (on: boolean) => void;
  /** Show this tab and stop following the agent. */
  show: (id: string) => void;
  /** Connect again with a freshly minted URL. */
  restart: () => void;
  start: () => void;
  /** A command on the watched page (input, bring to front). */
  cmd: (method: string, params?: object) => void;
  /** A browser-level call that waits for its answer. */
  call: LiveSession['call'];
  /** Open a tab (about:blank by default) and show it; stops following the agent. */
  openTab: (url?: string) => Promise<string | null>;
  /** Go to what the user typed, in the shown tab (or a new one); stops following the agent. */
  navigate: (input: string) => Promise<boolean>;
  /** Back (-1) or forward (+1) in the shown tab. */
  history: (delta: -1 | 1) => void;
  reload: () => void;
  /** Stop the shown tab's load. */
  stop: () => void;
  /** Close a tab; false when the browser refused. */
  closeTab: (id: string) => Promise<boolean>;
  /** Frames up to this size (the big view asks for its own box on its own screen). */
  screencast: (shot: Shot) => void;
  /** A full-quality PNG of the shown tab (base64), or null. */
  screenshot: () => Promise<string | null>;
  /** Bring a tab to the front (shown first); false when it could not. */
  front: (id: string) => Promise<boolean>;
  canvases: { current: Set<HTMLCanvasElement> };
  /** An offscreen copy of the newest frame, for a canvas mounted later. */
  last: { current: HTMLCanvasElement | null };
  /** The watched page's CSS viewport, for scaling input. */
  sess: { readonly current: { w: number; h: number } };
};

const IDLE: LiveSnapshot = {
  state: 'idle', note: '', tabs: [], watched: null, switching: false, agent: null, trail: [], nav: { back: false, forward: false }, loading: false, navError: '', mode: null,
};

const b64Blob = (b64: string) => {
  const bin = atob(b64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: 'image/jpeg' });
};
const errText = (e: any) => String(e?.body?.error || e?.message || e);

export function useLiveView(opts: {
  /** A different key drops everything (another browser). */
  key: string;
  /** Connected while true (the browser runs). */
  active: boolean;
  mint: Mint;
  /** The browser's own CDP URL, for opening a tab, going to an address and history (live-session.ts
   *  OWNER_METHODS, ownerChannel), which a view or control live link refuses. Neither viewer passes one: the
   *  dashboard's drive link takes those calls itself (browser-parts.tsx), and the live page makes none. */
  ownerMint?: Mint;
  onPlatinum?: (method: string, params: any) => void;
  /** The socket opened: `call` reaches it (a live page asks Platinum.getLiveInfo). */
  onOpen?: (call: LiveSession['call']) => void;
}): LiveView {
  const [snap, setSnap] = useState<LiveSnapshot>(IDLE);
  const [follow, setFollowState] = useState(true);
  const canvases = useRef(new Set<HTMLCanvasElement>());
  const last = useRef<HTMLCanvasElement | null>(null);
  const sessionRef = useRef<LiveSession | null>(null);
  const secretRef = useRef<{ url: string; exp?: string | null } | null>(null);
  const followRef = useRef(true);
  const genRef = useRef(0);                            // bumps on every start/stop: a stale start gives up
  const shotRef = useRef<Shot | null>(null);           // the frame size last asked for, kept across reconnects
  const optsRef = useRef(opts);
  optsRef.current = opts;
  // One owner's connection per browser; its URL is minted only when a call needs it.
  const ownerRef = useRef<OwnerChannel | null>(null);
  const ownerKey = useRef<string | null>(null);
  if (ownerKey.current !== opts.key) {
    ownerKey.current = opts.key;
    ownerRef.current = opts.ownerMint ? ownerChannel(() => optsRef.current.ownerMint!(), (u) => new WebSocket(u) as unknown as SocketLike) : null;
  }
  followRef.current = follow;

  const patch = useCallback((p: Partial<LiveSnapshot>) => setSnap((s) => ({ ...s, ...p })), []);
  const clear = useCallback(() => {
    last.current = null;
    for (const cv of canvases.current) cv.getContext('2d')?.clearRect(0, 0, cv.width, cv.height);
  }, []);

  const stop = useCallback(() => {
    genRef.current++;
    const s = sessionRef.current; sessionRef.current = null;
    s?.close();
  }, []);

  const freshUrl = async () => {
    const s = secretRef.current;
    if (s && (!s.exp || new Date(s.exp).getTime() - Date.now() > 30000)) return s.url;
    secretRef.current = await optsRef.current.mint();
    return secretRef.current.url;
  };

  const start = async () => {
    stop(); patch({ state: 'connecting', note: '', switching: false });
    const gen = genRef.current;
    let url: string;
    try { url = await freshUrl(); } catch (e) { if (gen === genRef.current) patch({ state: 'closed', note: errText(e) }); return; }
    if (gen !== genRef.current) return;               // stopped or restarted while the URL was minted
    let session: LiveSession;
    try {
      session = openLiveSession(url, {
        open: (u) => new WebSocket(u) as unknown as SocketLike,
        onChange: (p) => { if (sessionRef.current === session) patch(p); },
        onClear: clear,
        following: () => followRef.current,
        owner: ownerRef.current ?? undefined,
        onPlatinum: (m, p) => optsRef.current.onPlatinum?.(m, p),
        onOpen: () => optsRef.current.onOpen?.((method, params) => session.call(method, params)),
        // A frame decoded after the view moved to another tab is dropped, never painted.
        onFrame: (b64, sid) => {
          createImageBitmap(b64Blob(b64)).then((bmp) => {
            if (sessionRef.current !== session || !session.current(sid)) { bmp.close?.(); return; }
            const off = last.current || (last.current = document.createElement('canvas'));
            for (const cv of [off, ...canvases.current]) {
              if (cv.width !== bmp.width || cv.height !== bmp.height) { cv.width = bmp.width; cv.height = bmp.height; }
              cv.getContext('2d')?.drawImage(bmp, 0, 0);
            }
            bmp.close?.();
            session.painted(sid);
          }).catch(() => {});
        },
      });
    } catch { patch({ state: 'closed', note: 'could not open socket' }); return; }
    sessionRef.current = session;
    if (shotRef.current) session.screencast(shotRef.current);
  };

  // The view is always on: it starts with the panel and again after a resume. A different key,
  // or `active` false, drops the socket.
  useEffect(() => () => stop(), [stop]);
  useEffect(() => {
    stop(); setSnap(IDLE); secretRef.current = null; last.current = null;
  }, [opts.key, stop]);
  useEffect(() => {
    if (opts.active) void start(); else { stop(); patch({ state: 'idle' }); }
  }, [opts.key, opts.active]);

  // Turning follow back on jumps to the agent's tab; after that the session keeps it there.
  useEffect(() => { if (follow) sessionRef.current?.followAgent(); }, [follow]);

  return {
    ...snap,
    follow,
    setFollow: setFollowState,
    show: (id) => { followRef.current = false; setFollowState(false); sessionRef.current?.watch(id); },
    restart: () => { secretRef.current = null; void start(); },
    start: () => { void start(); },
    cmd: (method, params) => sessionRef.current?.cmd(method, params),
    call: (method, params) => sessionRef.current?.call(method, params) ?? Promise.resolve({ error: { message: 'not connected' } }),
    openTab: (url) => { followRef.current = false; setFollowState(false); return sessionRef.current?.openTab(url) ?? Promise.resolve(null); },
    navigate: (input) => { followRef.current = false; setFollowState(false); return sessionRef.current?.navigate(input) ?? Promise.resolve(false); },
    history: (delta) => sessionRef.current?.history(delta),
    reload: () => sessionRef.current?.reload(),
    stop: () => sessionRef.current?.stop(),
    closeTab: (id) => sessionRef.current?.closeTab(id) ?? Promise.resolve(false),
    screencast: (shot) => { shotRef.current = shot; sessionRef.current?.screencast(shot); },
    screenshot: () => sessionRef.current?.screenshot() ?? Promise.resolve(null),
    front: (id) => sessionRef.current?.front(id) ?? Promise.resolve(false),
    canvases,
    last,
    sess: { get current() { return sessionRef.current?.viewport ?? { w: 1920, h: 1080 }; } },
  };
}
