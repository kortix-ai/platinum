'use client';

// Platinum Tabs — experimental multi-session workspace for ONE sandbox.
// URL: /tabs?id=<sandboxId>. Terminals (tmux-persistent, survive browser close) +
// browser tabs (live port previews). Auth = the dashboard's session cookie. Isolated.
// ONE header bar. "+" opens a new tab whose screen IS the chooser (no popover). Mobile
// gets a Safari-style bottom bar + tab switcher.

import React, { useEffect, useRef, useState } from 'react';
import { useIsMobile } from '@/lib/use-is-mobile';
import {
  api, exec, listTmux, loadLayout, saveLayout, killTmux,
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
type Auth = 'probing' | 'ok' | 'unauth' | 'denied' | 'notfound' | 'error';
const stateDot = (s?: string) => 'inline-block h-1.5 w-1.5 shrink-0 rounded-full ' +
  (s === 'running' ? 'bg-emerald-400' : s === 'stopped' ? 'bg-zinc-500' : ['starting', 'stopping', 'resuming', 'restoring'].includes(s || '') ? 'bg-amber-400' : s === 'archived' ? 'bg-zinc-600' : 'bg-red-500');

export default function TabsPage() {
  const isMobile = useIsMobile();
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
  const [liveTitles, setLiveTitles] = useState<Record<string, string>>({}); // session → live label
  const bootedRef = useRef(false);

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
  const active = tabs.find((t) => t.key === activeKey) || null;
  const displayTitle = (t: Tab) => (t.kind === 'terminal' ? liveTitles[t.session] || t.title : t.title);
  const tabIcon = (k: Tab['kind']) => (k === 'browser' ? '◰' : k === 'new' ? '＋' : '▸_');

  // read ?id
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search).get('id');
    setId(q);
    if (!q) setAuth('error');
  }, []);

  // auth + restore
  useEffect(() => {
    if (!id || bootedRef.current) return;
    bootedRef.current = true;
    (async () => {
      let s: Sandbox;
      try { s = await api.get<Sandbox>(`/v1/sandboxes/${id}`); }
      catch (e: any) { setAuth(e?.status === 401 ? 'unauth' : e?.status === 403 ? 'denied' : e?.status === 404 ? 'notfound' : 'error'); return; }
      setSbx(s); setAuth('ok');
      await restore(id, s);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const restore = async (sid: string, s: Sandbox) => {
    const layout: TabDesc[] | null = await loadLayout(sid).catch(() => null);
    const live: string[] = s.state === 'running' ? await listTmux(sid).catch(() => []) : [];
    const built: Tab[] = [];
    const shown = new Set<string>();
    for (const d of layout || []) {
      if (d.kind === 'terminal') { built.push({ key: uid(), kind: 'terminal', title: d.title || 'terminal', session: d.session }); shown.add(d.session); }
      else built.push({ key: uid(), kind: 'browser', title: d.title || `:${d.port}`, port: d.port, url: null });
    }
    if (!layout) for (const sess of live) { built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: sess }); shown.add(sess); }
    if (built.length === 0) built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
    setDetached(live.filter((x) => !shown.has(x)));
    setTabs(built);
    setActiveKey(built[0].key);
  };

  // persist layout (debounced) — skip unfinished 'new' chooser tabs
  const saveTimer = useRef<any>(null);
  useEffect(() => {
    if (auth !== 'ok' || !id || !running) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const desc: TabDesc[] = tabs.flatMap((t): TabDesc[] => t.kind === 'terminal' ? [{ kind: 'terminal', session: t.session, title: t.title }]
        : t.kind === 'browser' ? [{ kind: 'browser', port: t.port, title: t.title }] : []);
      if (desc.length) saveLayout(id, desc);
    }, 800);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, auth, id, running]);

  // poll state
  useEffect(() => {
    if (auth !== 'ok' || !id) return;
    const t = setInterval(async () => { try { setSbx(await api.get<Sandbox>(`/v1/sandboxes/${id}`)); } catch {} }, 5000);
    return () => clearInterval(t);
  }, [auth, id]);

  // poll each terminal tab's live label (foreground process / cwd) in ONE exec
  useEffect(() => {
    if (auth !== 'ok' || !id || !running) return;
    let stop = false;
    const tick = async () => {
      try {
        const { stdout } = await exec(id, "tmux list-panes -a -F '#{session_name}|#{pane_current_command}|#{pane_current_path}' 2>/dev/null || true");
        const m: Record<string, string> = {};
        for (const line of stdout.split('\n')) {
          const [sess, cmd, path] = line.split('|');
          if (sess?.startsWith('pt-')) m[sess] = deriveTitle(cmd, path);
        }
        if (!stop) setLiveTitles(m);
      } catch {}
    };
    tick();
    const iv = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(iv); };
  }, [auth, id, running]);

  // ── tab ops ──────────────────────────────────────────────────────────────────
  const convert = (key: string, next: Tab) => setTabs((ts) => ts.map((t) => (t.key === key ? next : t)));
  const addTab = () => { const t: Tab = { key: uid(), kind: 'new', title: 'new' }; setTabs((ts) => [...ts, t]); setActiveKey(t.key); setSwitcher(false); };
  const pickTerminal = (key: string) => convert(key, { key, kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
  const pickReattach = (key: string, s: string) => { convert(key, { key, kind: 'terminal', title: 'terminal', session: s }); setDetached((d) => d.filter((x) => x !== s)); };
  const pickBrowser = (key: string, port: number) => convert(key, { key, kind: 'browser', title: `:${port}`, port, url: null });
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
    if (gone?.kind === 'terminal' && id) { const s = gone.session; setTimeout(() => { killTmux(id, s); }, 300); }
  };
  const killSession = async (s: string) => { if (id) await killTmux(id, s); setDetached((d) => d.filter((x) => x !== s)); };
  const startSandbox = async () => { if (id) try { await api.post(`/v1/sandboxes/${id}/start`); } catch {} };

  // ── keyboard shortcuts ─────────────────────────────────────────────────────────
  // Alt-based + capture phase so they fire even while the terminal owns focus (xterm
  // only sees a key we don't claim). Alt avoids the browser's reserved Cmd/Ctrl combos.
  // Alt+T new · Alt+W close · Alt+[ / Alt+] prev/next · Alt+1..9 jump. e.code so an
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
        case 'KeyW': if (activeKey) closeTab(activeKey); break;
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
  }, [tabs, activeKey]);

  if (auth !== 'ok') return <Gate auth={auth} />;

  const context = (
    <>
      <div className="relative flex items-stretch">
        <button onClick={() => setPrefsOpen((v) => !v)} className="flex items-center px-3 text-[16px] leading-none text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]" title="Menu & preferences">⋯</button>
        {prefsOpen && <PrefsMenu onClose={() => setPrefsOpen(false)} />}
      </div>
      <div className="flex min-w-0 items-center gap-2 border-r border-[var(--tb-border,#212126)] pl-1 pr-3">
        <span className={stateDot(sbx?.state)} title={`${sbx?.state ?? ''}${sbx?.id ? ' · ' + sbx.id : ''}`} />
        {sbx?.name && <span className="truncate text-[11px] text-[var(--tb-fg,#e4e4e7)]">{sbx.name}</span>}
        {sbx?.state === 'stopped' && <button onClick={startSandbox} className="shrink-0 text-[10px] uppercase tracking-wider text-emerald-400/80 hover:text-emerald-300">start</button>}
      </div>
    </>
  );

  return (
    <div className="flex h-[100dvh] w-full flex-col overflow-hidden" style={{ ...(THEME_VARS[prefs.theme] as React.CSSProperties), background: 'var(--tb-bg)', color: 'var(--tb-fg)', height: vvh ? `${vvh}px` : undefined }}>
      {/* header bar — pad the top by the iOS safe area (PWA status bar) so the status-bar
          icons sit on the header colour, never over the tabs. One element, no seam. */}
      <header className="shrink-0 border-b border-[var(--tb-border)] bg-[var(--tb-panel)]" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="flex h-9 items-stretch">
        {context}
        {!isMobile ? (
          <>
            <div className="tabs-scroll flex flex-1 items-stretch">
              {tabs.map((t) => (
                <div key={t.key}
                  className={'group flex items-center gap-1.5 border-r border-[var(--tb-border,#212126)] pl-3 pr-1.5 text-[11px] ' + (t.key === activeKey ? 'bg-[var(--tb-hover,#ffffff14)] text-[var(--tb-fg,#e4e4e7)]' : 'text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]')}
                  style={t.key === activeKey ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined}>
                  <button className="flex items-center gap-1.5 py-1" onClick={() => setActiveKey(t.key)}>
                    <span className="text-[var(--tb-mut,#6b6b72)]">{tabIcon(t.kind)}</span>
                    <span className="max-w-[9rem] truncate">{displayTitle(t)}</span>
                  </button>
                  <button className="icon-btn opacity-0 group-hover:opacity-100" title="close" onClick={() => closeTab(t.key)}>✕</button>
                </div>
              ))}
            </div>
            <button className="flex items-center px-3 text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]" title="new tab" onClick={addTab}>＋</button>
          </>
        ) : <div className="flex-1" />}
        </div>
      </header>

      {/* ── content (all tabs mounted; only active shown) ── */}
      <div className="relative min-h-0 flex-1">
        {tabs.map((t) => (
          <div key={t.key} className="absolute inset-0" style={{ display: t.key === activeKey ? 'block' : 'none' }}>
            {t.kind === 'terminal' && <TerminalTab sandboxId={id!} session={t.session} active={t.key === activeKey} />}
            {t.kind === 'browser' && <BrowserTab sandboxId={id!} port={t.port} running={!!running} active={t.key === activeKey} />}
            {t.kind === 'new' && (
              <NewTabPane sandboxId={id!} state={sbx?.state} name={sbx?.name} region={sbx?.region}
                active={t.key === activeKey} detached={detached} titles={liveTitles} exposedPorts={sbx?.exposedPorts || []}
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
              fixed-height inner so the padding never squishes the buttons. */}
          <div className="shrink-0 border-t border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="flex h-11 items-center gap-2 px-2">
              <button onClick={() => setSwitcher(true)} className="flex h-8 items-center gap-1 border border-[var(--tb-border,#212126)] px-2.5 text-[12px] text-[var(--tb-fg,#e4e4e7)]">
                ⧉ <span className="tabular-nums">{tabs.length}</span>
              </button>
              <div className="flex-1 truncate text-center text-[12px] text-[var(--tb-dim,#a1a1aa)]">{active ? displayTitle(active) : ''}</div>
              <button onClick={addTab} className="flex h-8 items-center border border-[var(--tb-border,#212126)] px-3 text-[15px] leading-none text-[var(--tb-fg,#e4e4e7)]" title="new tab">＋</button>
            </div>
          </div>
        </>
      )}

      {isMobile && switcher && (
        <TabSwitcher tabs={tabs} activeKey={activeKey} titles={liveTitles}
          onSelect={(k) => { setActiveKey(k); setSwitcher(false); }} onClose={closeTab} onAdd={addTab} onDismiss={() => setSwitcher(false)} />
      )}
    </div>
  );
}

// The gate screens (loading / unauth / error) wear the same dithered-clouds poster as
// the new-tab chooser — it's the first thing you see, so the workspace opens on the
// look instead of a flat placeholder. Themed like the workspace (prefs, not hardcoded).
function Gate({ auth }: { auth: Auth }) {
  const prefs = usePrefs();
  return (
    <div className="relative flex h-[100dvh] w-full items-center justify-center overflow-hidden text-center"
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
          <div className="nt-shadow text-[10px] uppercase tracking-[0.3em] text-[var(--tb-dim,#a1a1aa)]">Platinum Tabs</div>
        </div>
      ) : (
        <div className="relative max-w-sm border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-6 py-8">
          <div className="mb-1 text-[11px] uppercase tracking-[0.2em] text-[var(--tb-mut,#6b6b72)]">Platinum Tabs</div>
          <div className="text-[13px] text-[var(--tb-fg,#e4e4e7)]">{{
            unauth: 'Sign in to open this workspace.',
            denied: 'You don’t have access to this sandbox.', notfound: 'Sandbox not found.',
            error: 'Missing or invalid ?id=<sandbox> in the URL.',
          }[auth as string]}</div>
          <a href="/dashboard" className="link mt-4 inline-block text-[12px]">← Dashboard</a>
        </div>
      )}
    </div>
  );
}
