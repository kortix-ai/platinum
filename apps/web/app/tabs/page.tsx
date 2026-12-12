'use client';

// Platinum Tabs — experimental multi-session workspace for ONE sandbox.
// URL: /tabs?id=<sandboxId>. Terminals (tmux-persistent, survive browser close) +
// browser tabs (live port previews). Auth = the dashboard's session cookie. Isolated.
// ONE header bar. "+" opens a new tab whose screen IS the chooser (no popover). Mobile
// gets a Safari-style bottom bar + tab switcher.

import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  api, exec, listTmux, loadLayout, saveLayout, killTmux, getTerm,
  type Sandbox, type Tab, type TabDesc,
} from '@/components/tabs/lib';
import { TerminalTab } from '@/components/tabs/terminal-tab';
import { BrowserTab } from '@/components/tabs/browser-tab';
import { NewTabPane } from '@/components/tabs/new-tab-pane';
import { DitherClouds, CloudScrim } from '@/components/tabs/dither-clouds';
import { TabSwitcher } from '@/components/tabs/tab-switcher';
import { MobileKeybar } from '@/components/tabs/mobile-keybar';
import { PrefsMenu } from '@/components/tabs/prefs-menu';
import { usePrefs, THEME_VARS } from '@/components/tabs/prefs';
import { stateDotColour } from '@/lib/sandbox-state';

const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
// A terminal tab labels itself by what's running in it (like iTerm/Warp): the foreground
// process, or — at a shell — the cwd basename. Derived from tmux's pane info.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ash']);
function deriveTitle(cmd?: string, path?: string): string {
  const c = (cmd || '').replace(/^-/, '').trim();
  if (!c) return 'terminal';
  if (SHELLS.has(c)) {
    const base = (path || '').replace(/\/+$/, '').split('/').pop() || '/';
    return base === 'root' || base === '' ? '~' : base;
  }
  return c; // claude, vim, node, python, …
}
type LiveInfo = Record<string, { title: string; busy: boolean }>; // session → label + fg-not-a-shell
type Auth = 'probing' | 'ok' | 'unauth' | 'denied' | 'notfound' | 'offline' | 'error';
const stateDot = (s?: string) => 'inline-block h-1.5 w-1.5 shrink-0 rounded-full ' + stateDotColour(s, 400);

// The mobile chrome (keybar, bottom bar, switcher) must survive LANDSCAPE: every
// modern phone is wider than 768px rotated, so a width-only check strands the user
// without Esc/arrows mid-Claude-session. Phone = narrow viewport OR (touch-primary
// AND the DEVICE's short edge is phone-sized — keeps iPads on the desktop UI).
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 767px)');
    const coarse = window.matchMedia('(pointer: coarse) and (hover: none)');
    const calc = () => setPhone(narrow.matches || (coarse.matches && Math.min(screen.width, screen.height) < 768));
    calc();
    narrow.addEventListener('change', calc);
    coarse.addEventListener('change', calc);
    return () => { narrow.removeEventListener('change', calc); coarse.removeEventListener('change', calc); };
  }, []);
  return phone;
}

export default function TabsPage() {
  const isMobile = useIsPhone();
  const prefs = usePrefs();
  const [id, setId] = useState<string | null>(null);
  const [auth, setAuth] = useState<Auth>('probing');
  const [sbx, setSbx] = useState<Sandbox | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [detached, setDetached] = useState<string[]>([]);
  const [switcher, setSwitcher] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [vvh, setVvh] = useState<number | null>(null);
  const [liveInfo, setLiveInfo] = useState<LiveInfo>({});
  const [confirmKill, setConfirmKill] = useState<string | null>(null); // tab key armed for a 2nd close
  const bootedRef = useRef(false);
  const bootDoneRef = useRef(false); // restore() finished — resync may run, boot races can't
  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const runningRef = useRef(false);
  const idRef = useRef<string | null>(null); // flushSave runs from mount-scope closures — id must be a ref
  idRef.current = id;
  const resyncTimer = useRef<any>(null);
  const resyncAttempt = useRef(0);
  // Saves may only overwrite /root/.pt-tabs.json after ONE successful read against a
  // running box. Otherwise a boot on a stopped box (or a transient exec failure at
  // load) builds a fallback layout, and the first debounced save would destroy the
  // real saved workspace for every device.
  const layoutReadyRef = useRef(false);
  const confirmTimer = useRef<any>(null);

  // Mobile: when the soft keyboard opens, the visual viewport shrinks but 100dvh does
  // not — the terminal + key-bar would slide under the keyboard. Pin the workspace to
  // visualViewport.height so everything stays above the keyboard and the terminal refits.
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const onResize = () => { setVvh(vv.height); if (vv.offsetTop) window.scrollTo(0, 0); };
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onResize);
    onResize();
    return () => { vv.removeEventListener('resize', onResize); vv.removeEventListener('scroll', onResize); };
  }, []);
  // Keyboard open = the visual viewport lost real height. Then: hide the nav row (its
  // ⧉/＋ sat exactly under the thumbs aiming at the keybar) and drop the home-indicator
  // padding (env() doesn't zero when the keyboard covers that area — it left a dead
  // strip stealing ~2 terminal rows).
  const keyboardOpen = !!vvh && typeof window !== 'undefined' && vvh < window.innerHeight - 150;

  // /tabs is a fixed full-screen app — kill page overscroll / pull-to-refresh (mobile
  // pulled-to-refresh when you tried to scroll the terminal) and any body scroll. Scoped
  // to this route: restored on unmount so the rest of the site scrolls normally.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const h = document.documentElement, b = document.body;
    const prev = { ho: h.style.overscrollBehavior, bo: b.style.overscrollBehavior, bof: b.style.overflow, bh: b.style.height };
    h.style.overscrollBehavior = 'none';
    b.style.overscrollBehavior = 'none';
    b.style.overflow = 'hidden';
    b.style.height = '100%';
    return () => { h.style.overscrollBehavior = prev.ho; b.style.overscrollBehavior = prev.bo; b.style.overflow = prev.bof; b.style.height = prev.bh; };
  }, []);

  const running = sbx?.state === 'running';
  runningRef.current = running;
  const active = tabs.find((t) => t.key === activeKey) || null;
  const displayTitle = (t: Tab) => (t.kind === 'terminal' ? liveInfo[t.session]?.title || t.title : t.title);
  const tabIcon = (k: Tab['kind']) => (k === 'browser' ? '◰' : k === 'new' ? '＋' : '▸_');

  // read ?id
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search).get('id');
    setId(q);
    if (!q) setAuth('error');
  }, []);

  // auth + restore. A transient network failure must NOT latch the workspace onto an
  // error screen (the single most common mobile failure is the first fetch on a
  // marginal connection) — retry with backoff, then land on a retryable 'offline' gate.
  const boot = async (sid: string, attempt = 0) => {
    let s: Sandbox;
    try { s = await api.get<Sandbox>(`/v1/sandboxes/${sid}`); }
    catch (e: any) {
      if (e?.status) { setAuth(e.status === 401 ? 'unauth' : e.status === 403 ? 'denied' : e.status === 404 ? 'notfound' : 'error'); }
      else if (attempt < 4) { setTimeout(() => boot(sid, attempt + 1), 1200 * (attempt + 1)); }
      else { setAuth('offline'); bootedRef.current = false; }
      return;
    }
    setSbx(s); setAuth('ok');
    await restore(sid, s);
  };
  useEffect(() => {
    // only 'probing' may boot: 'offline' must WAIT for the Retry tap (which sets
    // 'probing' again) instead of spinning a hidden extra retry cycle behind the gate
    if (!id || bootedRef.current || auth !== 'probing') return;
    bootedRef.current = true;
    boot(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, auth]);

  const restore = async (sid: string, s: Sandbox) => {
    const isRunning = s.state === 'running';
    const read = isRunning ? await loadLayout(sid) : { ok: false, layout: null };
    const live: string[] = isRunning ? await listTmux(sid).catch(() => []) : [];
    const layout = read.layout;
    const built: Tab[] = [];
    const shown = new Set<string>();
    for (const d of layout || []) {
      if (d.kind === 'terminal') { built.push({ key: uid(), kind: 'terminal', title: d.title || 'terminal', session: d.session }); shown.add(d.session); }
      else built.push({ key: uid(), kind: 'browser', title: d.title || `:${d.port}`, port: d.port, url: null });
    }
    if (!layout) for (const sess of live) { built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: sess }); shown.add(sess); }
    if (built.length === 0) built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
    if (read.ok) layoutReadyRef.current = true;
    setDetached(live.filter((x) => !shown.has(x)));
    setTabs(built);
    // land on the tab this DEVICE was on before the refresh (identity = session/port,
    // not the regenerated key); cross-device active state stays independent.
    let first = built[0].key;
    try {
      const want = localStorage.getItem('pt.tabs.active:' + sid);
      const hit = want && built.find((t) => (t.kind === 'terminal' ? 's:' + t.session : t.kind === 'browser' ? 'p:' + t.port : '') === want);
      if (hit) first = hit.key;
    } catch {}
    setActiveKey(first);
    bootDoneRef.current = true;
    // degraded boot on a RUNNING box (read failed) — start the recovery loop now;
    // the running-transition effect won't fire again because running never changes
    if (!layoutReadyRef.current && isRunning) scheduleResync(sid);
  };

  // A failed resync must not lock saves off forever — retry with backoff until one
  // read succeeds (the resume window regularly fails the first read).
  const scheduleResync = (sid: string) => {
    if (resyncTimer.current || layoutReadyRef.current) return;
    const delay = Math.min(30000, 2000 * 2 ** resyncAttempt.current);
    resyncAttempt.current++;
    resyncTimer.current = setTimeout(() => { resyncTimer.current = null; if (runningRef.current) resync(sid); else scheduleResync(sid); }, delay);
  };
  useEffect(() => () => { if (resyncTimer.current) clearTimeout(resyncTimer.current); }, []);

  // The box became reachable after a degraded boot (opened while stopped, or the load
  // failed): re-read the real layout and MERGE — layout tabs this view doesn't have are
  // added; a still-virgin auto-created terminal is replaced rather than kept alongside.
  // Only after a successful read do saves unlock.
  const resync = async (sid: string) => {
    // Whether this is the recovery from a degraded boot decides if the boot-fallback
    // terminal may be swapped out. On ROUTINE foreground resyncs (layout was already
    // loaded) never drop anything — a stale liveInfo must not cost a live session.
    const recovery = !layoutReadyRef.current;
    const read = await loadLayout(sid);
    if (!read.ok) { if (recovery) scheduleResync(sid); return; }
    resyncAttempt.current = 0;
    const live: string[] = await listTmux(sid).catch(() => []);
    let base = tabsRef.current;
    // drop the boot-fallback terminal if it never saw use — the restored layout
    // replaces it (its just-spawned session, if any, is cleaned up best-effort)
    if (recovery && read.layout && base.length === 1 && base[0].kind === 'terminal' && !liveInfo[base[0].session]) {
      const virgin = base[0].session;
      if (!read.layout.some((d) => d.kind === 'terminal' && d.session === virgin)) killTmux(sid, virgin);
      base = [];
    }
    const have = new Set(base.map((t) => (t.kind === 'terminal' ? 's:' + t.session : t.kind === 'browser' ? 'p:' + t.port : t.key)));
    const added: Tab[] = [];
    for (const d of read.layout || []) {
      const k = d.kind === 'terminal' ? 's:' + d.session : 'p:' + d.port;
      if (have.has(k)) continue;
      have.add(k);
      added.push(d.kind === 'terminal'
        ? { key: uid(), kind: 'terminal', title: d.title || 'terminal', session: d.session }
        : { key: uid(), kind: 'browser', title: d.title || `:${d.port}`, port: d.port, url: null });
    }
    const next = [...base, ...added];
    if (next.length === 0) next.push({ key: uid(), kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
    const open = new Set(next.filter((t) => t.kind === 'terminal').map((t) => (t as any).session));
    setTabs(next);
    setDetached(live.filter((x) => !open.has(x)));
    setActiveKey((ak) => (ak && next.some((t) => t.key === ak) ? ak : next[0].key));
    layoutReadyRef.current = true;
  };
  // bootDoneRef gate: the resync must never race restore() itself — auth flips 'ok'
  // and running commits BEFORE restore's first read resolves, and two concurrent
  // readers ending with restore's unconditional setTabs was a boot-time clobber.
  useEffect(() => {
    if (running && auth === 'ok' && id && !layoutReadyRef.current && bootDoneRef.current) resync(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, auth, id]);
  // Coming back to a backgrounded view (phone PWA foregrounded): another device may
  // have changed the layout meanwhile — union in what we don't know about, so this
  // view's next save can't clobber the other device's tabs. Also the recovery path
  // when the layout still hasn't been read successfully.
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible' && id && auth === 'ok' && runningRef.current && bootDoneRef.current) resync(id); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, auth]);

  // ── persist layout ──────────────────────────────────────────────────────────
  // Debounced on change, but NEVER lossy: the latest serialization lives in a ref and
  // is flushed (keepalive fetch) on pagehide/backgrounding and on tab close — an 800ms
  // timer dying with the page must not un-do a close or lose a just-added tab. Empty
  // layouts DO save (closing your last tab is a fact worth persisting); the guard
  // against clobbering is layoutReadyRef, not emptiness.
  const saveTimer = useRef<any>(null);
  const lastDescRef = useRef<TabDesc[] | null>(null);
  const serialize = (ts: Tab[]): TabDesc[] => ts.flatMap((t): TabDesc[] => t.kind === 'terminal' ? [{ kind: 'terminal', session: t.session, title: t.title }]
    : t.kind === 'browser' ? [{ kind: 'browser', port: t.port, title: t.title }] : []);
  const flushSave = (keepalive = false) => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    // idRef, not the id state: the pagehide/unmount handlers hold the FIRST render's
    // closure, where id state was still null — a state read here made them no-ops.
    const sid = idRef.current;
    if (!sid || !layoutReadyRef.current || !runningRef.current || lastDescRef.current === null) return;
    saveLayout(sid, lastDescRef.current, { keepalive });
    lastDescRef.current = null;
  };
  useEffect(() => {
    if (auth !== 'ok' || !id || !running || !layoutReadyRef.current) return;
    lastDescRef.current = serialize(tabs);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = null; flushSave(); }, 800);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, auth, id, running]);
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushSave(true); };
    const onPageHide = () => flushSave(true);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      flushSave(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── polls ───────────────────────────────────────────────────────────────────
  // Both polls pause while the page is hidden: a backgrounded workspace polling /exec
  // bumps last_activity_at and silently defeats sandbox auto-stop (billed overnight),
  // and the state poll is just waste. One immediate tick on return to visible.
  useEffect(() => {
    if (auth !== 'ok' || !id) return;
    let iv: any = null;
    const tick = async () => {
      try { setSbx(await api.get<Sandbox>(`/v1/sandboxes/${id}`)); }
      catch (e: any) {
        // Silent staleness is the enemy: cookie expiry mid-session (PWA open for days)
        // and sandbox deletion must surface, not freeze the dot on green forever.
        if (e?.status === 401) setAuth('unauth');
        else if (e?.status === 403) setAuth('denied');
        else if (e?.status === 404) setAuth('notfound');
      }
    };
    const start = () => { if (!iv) { tick(); iv = setInterval(tick, 5000); } };
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const onVis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) start();
    return () => { stop(); document.removeEventListener('visibilitychange', onVis); };
  }, [auth, id]);

  // One exec per 5s tells us, for every pt-* session: its live label AND whether its
  // foreground is more than a shell (guards the close confirm), AND which sessions are
  // reattachable (drives the chooser list — previously a stale boot-time snapshot that
  // listed dead sessions and missed ones started on other devices).
  useEffect(() => {
    if (auth !== 'ok' || !id || !running) return;
    let stop = false, iv: any = null;
    const tick = async () => {
      try {
        const { stdout } = await exec(id, "tmux list-panes -a -F '#{session_name}|#{pane_current_command}|#{pane_current_path}' 2>/dev/null || true");
        if (stop) return;
        const m: LiveInfo = {};
        for (const line of stdout.split('\n')) {
          const [sess, cmd, path] = line.split('|');
          if (sess?.startsWith('pt-')) m[sess] = { title: deriveTitle(cmd, path), busy: !!cmd && !SHELLS.has(cmd.replace(/^-/, '').trim()) };
        }
        setLiveInfo(m);
        const open = new Set(tabsRef.current.filter((t) => t.kind === 'terminal').map((t) => (t as any).session));
        setDetached(Object.keys(m).filter((s) => !open.has(s)));
      } catch {}
    };
    const start = () => { if (!iv) { tick(); iv = setInterval(tick, 5000); } };
    const halt = () => { if (iv) { clearInterval(iv); iv = null; } };
    const onVis = () => (document.hidden ? halt() : start());
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) start();
    return () => { stop = true; halt(); document.removeEventListener('visibilitychange', onVis); };
  }, [auth, id, running]);

  // ── tab ops ──────────────────────────────────────────────────────────────────
  const convert = (key: string, next: Tab) => setTabs((ts) => ts.map((t) => (t.key === key ? next : t)));
  const addTab = () => { const t: Tab = { key: uid(), kind: 'new', title: 'new' }; setTabs((ts) => [...ts, t]); setActiveKey(t.key); setSwitcher(false); };
  const pickTerminal = (key: string) => convert(key, { key, kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
  const pickReattach = (key: string, s: string) => { convert(key, { key, kind: 'terminal', title: 'terminal', session: s }); setDetached((d) => d.filter((x) => x !== s)); };
  // Same port already open → focus it (the chooser made unlimited duplicates before).
  const pickBrowser = (key: string, port: number) => {
    const existing = tabs.find((t) => t.kind === 'browser' && t.port === port && t.key !== key);
    if (existing) { setTabs((ts) => ts.filter((t) => t.key !== key)); setActiveKey(existing.key); return; }
    convert(key, { key, kind: 'browser', title: `:${port}`, port, url: null });
  };
  // ✕ = close this tab FOR GOOD. Only this path kills the tmux session; closing the
  // browser / refreshing does NOT (the session stays detached and restores from the
  // saved layout — same tabs on web + mobile). Kill AFTER the terminal unmounts, else
  // its WS reconnects and `tmux new-session -A` immediately resurrects the session.
  const closeTab = (key: string) => {
    const i = tabs.findIndex((t) => t.key === key);
    const gone = tabs[i];
    let next = tabs.filter((t) => t.key !== key);
    // closing the LAST tab lands on the new-tab chooser, never a blank workspace.
    if (next.length === 0) {
      const nt: Tab = { key: uid(), kind: 'new', title: 'new' };
      next = [nt];
      setActiveKey(nt.key);
    } else if (activeKey === key) {
      setActiveKey(next[Math.max(0, i - 1)]?.key ?? next[0]?.key ?? null);
    }
    setTabs(next);
    setConfirmKill(null);
    // a close is a removal — persist NOW (the debounce window would let a refresh
    // resurrect the killed session from the stale on-box layout)
    lastDescRef.current = serialize(next);
    flushSave();
    if (gone?.kind === 'terminal' && id) { const s = gone.session; setTimeout(() => { killTmux(id, s); }, 300); }
  };
  // One irreversible kill deserves one deliberate step when something is RUNNING in
  // the session (claude, vim, a build…): first ✕/⌥W arms, the second within 2s kills.
  // Idle shells close instantly.
  const requestClose = (key: string) => {
    const t = tabs.find((x) => x.key === key);
    if (t?.kind === 'terminal' && liveInfo[t.session]?.busy && confirmKill !== key) {
      setConfirmKill(key);
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      confirmTimer.current = setTimeout(() => setConfirmKill(null), 2000);
      return;
    }
    closeTab(key);
  };
  const removeTabWithoutKill = (session: string) => {
    const t = tabs.find((x) => x.kind === 'terminal' && x.session === session);
    if (!t) return;
    const i = tabs.findIndex((x) => x.key === t.key);
    let next = tabs.filter((x) => x.key !== t.key);
    if (next.length === 0) { const nt: Tab = { key: uid(), kind: 'new', title: 'new' }; next = [nt]; setActiveKey(nt.key); }
    else if (activeKey === t.key) setActiveKey(next[Math.max(0, i - 1)]?.key ?? next[0]?.key ?? null);
    setTabs(next);
    lastDescRef.current = serialize(next);
    flushSave();
  };
  const killSession = async (s: string) => { if (id) await killTmux(id, s); setDetached((d) => d.filter((x) => x !== s)); };
  const startSandbox = () => (id ? api.post(`/v1/sandboxes/${id}/start`) : Promise.reject(new Error('no id')));

  // ── keyboard shortcuts ─────────────────────────────────────────────────────────
  // Alt-based + capture phase so they fire even while the terminal owns focus (xterm
  // only sees a key we don't claim). Alt avoids the browser's reserved Cmd/Ctrl combos.
  // Alt+T new · Alt+W close · Alt+K clear · Alt+[ / Alt+] prev/next · Alt+1..9 jump. e.code so an
  // Option-produced glyph (macOS) doesn't matter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if ((document.activeElement as HTMLElement | null)?.tagName === 'INPUT') return; // let form fields type
      const idx = tabs.findIndex((t) => t.key === activeKey);
      const go = (t?: Tab) => { if (t) setActiveKey(t.key); };
      let hit = true;
      switch (e.code) {
        case 'KeyT': addTab(); break;
        case 'KeyW': if (activeKey) requestClose(activeKey); break;
        case 'KeyK': { const t = tabs[idx]; if (t?.kind === 'terminal') getTerm(t.session)?.clear(); else hit = false; break; }
        case 'BracketLeft': if (tabs.length) go(tabs[(idx - 1 + tabs.length) % tabs.length]); break;
        case 'BracketRight': if (tabs.length) go(tabs[(idx + 1) % tabs.length]); break;
        default:
          if (/^Digit[1-9]$/.test(e.code)) go(tabs[parseInt(e.code.slice(5), 10) - 1]);
          else hit = false;
      }
      if (hit) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeKey, confirmKill, liveInfo]);

  // keep the active tab header in view (Alt+] onto an off-screen tab used to switch
  // the pane while the strip showed no active tab at all)
  const stripRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    stripRef.current?.querySelector(`[data-tabkey="${CSS.escape(activeKey || '')}"]`)?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeKey, tabs.length]);

  // remember the active tab per device (restored in restore()). Gated on a loaded
  // layout: a degraded boot's virgin fallback terminal must not clobber the memory —
  // resync discards that tab, and the stored identity would point at a ghost.
  useEffect(() => {
    if (!id || !activeKey || !layoutReadyRef.current) return;
    const t = tabs.find((x) => x.key === activeKey);
    if (!t || t.kind === 'new') return;
    try { localStorage.setItem('pt.tabs.active:' + id, t.kind === 'terminal' ? 's:' + t.session : 'p:' + t.port); } catch {}
  }, [activeKey, tabs, id]);

  if (auth !== 'ok') return <Gate auth={auth} onRetry={() => { setAuth('probing'); }} />;

  const light = prefs.theme === 'light';
  const context = (
    <>
      <div className="relative flex items-stretch">
        <button onClick={() => setPrefsOpen((v) => !v)} className="flex items-center px-3 text-[16px] leading-none text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]" title="Menu & preferences">⋯</button>
        {prefsOpen && <PrefsMenu onClose={() => setPrefsOpen(false)} />}
      </div>
      <div className="flex min-w-0 items-center gap-2 border-r border-[var(--tb-border,#212126)] pl-1 pr-3">
        <span className={stateDot(sbx?.state)} title={`${sbx?.state ?? ''}${sbx?.id ? ' · ' + sbx.id : ''}`} />
        {sbx?.name && <span className="truncate text-[11px] text-[var(--tb-fg,#e4e4e7)]">{sbx.name}</span>}
        {(sbx?.state === 'stopped' || sbx?.state === 'archived') && (
          <button onClick={() => { startSandbox().catch(() => {}); }} className="shrink-0 text-[10px] uppercase tracking-wider text-emerald-500 hover:text-emerald-400">start</button>
        )}
      </div>
    </>
  );

  return (
    <div className={'flex h-[100dvh] w-full flex-col overflow-hidden' + (light ? ' pt-light' : '')}
      style={{
        ...(THEME_VARS[prefs.theme] as React.CSSProperties), background: 'var(--tb-bg)', color: 'var(--tb-fg)',
        height: vvh ? `${vvh}px` : undefined,
        // landscape phones: keep the terminal out from under the notch
        paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)',
      }}>
      {/* header bar — pad the top by the iOS safe area (PWA status bar) so the status-bar
          icons sit on the header colour, never over the tabs. One element, no seam. */}
      <header className="shrink-0 border-b border-[var(--tb-border)] bg-[var(--tb-panel)]" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="flex h-9 items-stretch">
        {context}
        {!isMobile ? (
          <>
            <div ref={stripRef} className="tabs-scroll flex flex-1 items-stretch"
              onWheel={(e) => { if (stripRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) stripRef.current.scrollLeft += e.deltaY; }}>
              {tabs.map((t) => (
                <div key={t.key} data-tabkey={t.key} role="tab" aria-selected={t.key === activeKey}
                  onClick={() => setActiveKey(t.key)}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); requestClose(t.key); } }}
                  className={'group flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-[var(--tb-border,#212126)] pl-3 pr-1.5 text-[11px] ' + (t.key === activeKey ? 'bg-[var(--tb-hover,#ffffff14)] text-[var(--tb-fg,#e4e4e7)]' : 'text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]')}
                  style={t.key === activeKey ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined}>
                  {/* the WHOLE tab selects — not just the label */}
                  <span className="flex items-center gap-1.5 py-1">
                    <span className="text-[var(--tb-mut,#6b6b72)]">{tabIcon(t.kind)}</span>
                    <span className="max-w-[9rem] truncate">{confirmKill === t.key ? '✕ again to kill' : displayTitle(t)}</span>
                  </span>
                  <Button variant={confirmKill === t.key ? 'danger-ghost' : 'ghost'} size="sm" icon
                    className={'tab-x' + (confirmKill === t.key ? ' !opacity-100' : '')}
                    aria-label={confirmKill === t.key ? 'click again — something is running here' : 'close'}
                    title={confirmKill === t.key ? 'click again — something is running here' : 'close'}
                    onClick={(e) => { e.stopPropagation(); requestClose(t.key); }}>✕</Button>
                </div>
              ))}
              {/* ＋ rides directly after the last tab (browser convention), but sticks
                  to the right edge once tabs overflow — reachable at any tab count */}
              <button onClick={addTab} title="new tab (⌥T)"
                className="sticky right-0 z-10 flex shrink-0 items-center border-l border-r border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-3 text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]">＋</button>
            </div>
          </>
        ) : <div className="flex-1" />}
        </div>
      </header>

      {/* ── content (all tabs mounted; only active shown) ── */}
      <div className="relative min-h-0 flex-1">
        {tabs.map((t) => (
          <div key={t.key} className="absolute inset-0" style={{ display: t.key === activeKey ? 'block' : 'none' }}>
            {t.kind === 'terminal' && (
              <TerminalTab sandboxId={id!} session={t.session} active={t.key === activeKey} running={!!running}
                onStart={() => { startSandbox().catch(() => {}); }} onSessionGone={removeTabWithoutKill} />
            )}
            {t.kind === 'browser' && <BrowserTab sandboxId={id!} port={t.port} running={!!running} active={t.key === activeKey} />}
            {t.kind === 'new' && (
              <NewTabPane sandboxId={id!} state={sbx?.state} name={sbx?.name} region={sbx?.region}
                spec={{ cpu: sbx?.cpu, ramMb: sbx?.ramMb, diskGb: sbx?.diskGb }}
                active={t.key === activeKey} detached={detached} titles={liveInfo} exposedPorts={sbx?.exposedPorts || []}
                onTerminal={() => pickTerminal(t.key)} onReattach={(s) => pickReattach(t.key, s)}
                onKill={killSession} onBrowser={(p) => pickBrowser(t.key, p)} onStart={startSandbox} />
            )}
          </div>
        ))}
      </div>

      {/* ── mobile bottom: keybar (when terminal) + Safari-style nav ── */}
      {isMobile && (
        <>
          {active?.kind === 'terminal' && <MobileKeybar activeSession={active.session} />}
          {/* pad the container by the bottom safe area (home indicator); the row is a
              fixed-height inner so the padding never squishes the buttons. Hidden while
              the keyboard is up — the keybar should sit directly on the keyboard. */}
          {!keyboardOpen && (
            <div className="shrink-0 border-t border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
              <div className="flex h-11 items-center gap-2 px-2">
                <button onClick={() => setSwitcher(true)} className="flex h-8 items-center gap-1 border border-[var(--tb-border,#212126)] px-2.5 text-[12px] text-[var(--tb-fg,#e4e4e7)]">
                  ⧉ <span className="tabular-nums">{tabs.length}</span>
                </button>
                <div className="flex-1 truncate text-center text-[12px] text-[var(--tb-dim,#a1a1aa)]">{active ? displayTitle(active) : ''}</div>
                <button onClick={addTab} className="flex h-8 items-center border border-[var(--tb-border,#212126)] px-3 text-[15px] leading-none text-[var(--tb-fg,#e4e4e7)]" title="new tab">＋</button>
              </div>
            </div>
          )}
        </>
      )}

      {isMobile && switcher && (
        <TabSwitcher tabs={tabs} activeKey={activeKey} titles={liveInfo} busy={(s) => !!liveInfo[s]?.busy}
          onSelect={(k) => { setActiveKey(k); setSwitcher(false); }} onClose={closeTab} onAdd={addTab} onDismiss={() => setSwitcher(false)} />
      )}
    </div>
  );
}

// The gate screens (loading / unauth / error) wear the same dithered-clouds poster as
// the new-tab chooser — it's the first thing you see, so the workspace opens on the
// look instead of a flat placeholder. Themed like the workspace (prefs, not hardcoded).
function Gate({ auth, onRetry }: { auth: Auth; onRetry: () => void }) {
  const prefs = usePrefs();
  return (
    <div className={'relative flex h-[100dvh] w-full items-center justify-center overflow-hidden text-center' + (prefs.theme === 'light' ? ' pt-light' : '')}
      style={{ ...(THEME_VARS[prefs.theme] as React.CSSProperties), background: 'var(--tb-bg)', color: 'var(--tb-fg)' }}>
      <DitherClouds />
      <CloudScrim />
      {auth === 'probing' ? (
        <div className="relative flex flex-col items-center gap-4">
          <div className="flex gap-1.5">
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className="h-2.5 w-2.5 animate-pulse bg-[var(--tb-dim,#a1a1aa)]" style={{ animationDelay: `${i * 160}ms`, animationDuration: '1s' }} />
            ))}
          </div>
          <div className="text-[10px] uppercase tracking-[0.3em] text-[var(--tb-dim,#a1a1aa)]">Platinum Tabs</div>
        </div>
      ) : (
        <div className="relative max-w-sm border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-6 py-8">
          <div className="mb-1 text-[11px] uppercase tracking-[0.2em] text-[var(--tb-mut,#6b6b72)]">Platinum Tabs</div>
          <div className="text-[13px] text-[var(--tb-fg,#e4e4e7)]">{{
            unauth: 'Session expired — sign in to reopen this workspace.',
            denied: 'You don’t have access to this sandbox.',
            notfound: 'Sandbox not found — it may have been deleted.',
            offline: 'Can’t reach the API — check your connection.',
            error: 'Missing or invalid ?id=<sandbox> in the URL.',
          }[auth as string]}</div>
          {auth === 'offline' && <Button variant="secondary" onClick={onRetry} className="mt-4">Retry</Button>}
          <div><a href="/dashboard" className="link mt-4 inline-block text-[12px]">← Dashboard</a></div>
        </div>
      )}
    </div>
  );
}
