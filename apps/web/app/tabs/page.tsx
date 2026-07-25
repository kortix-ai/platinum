'use client';

// Platinum Tabs — experimental multi-session workspace for ONE sandbox.
// URL: /tabs?id=<sandboxId>. Terminals (independent tmux-backed shells, persistent
// across browser close) + browser tabs (live port previews). Auth = the dashboard's
// session cookie (GET /v1/sandboxes/:id gates access). Isolated from the dashboard.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useIsMobile } from '@/lib/use-is-mobile';
import {
  api, listTmux, loadLayout, saveLayout, killTmux,
  type Sandbox, type Tab, type TabDesc,
} from '@/components/tabs/lib';
import { TerminalTab } from '@/components/tabs/terminal-tab';
import { BrowserTab } from '@/components/tabs/browser-tab';
import { NewTabMenu } from '@/components/tabs/new-tab-menu';
import { MobileKeybar } from '@/components/tabs/mobile-keybar';

const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
type Auth = 'probing' | 'ok' | 'unauth' | 'denied' | 'notfound' | 'error';

export default function TabsPage() {
  const isMobile = useIsMobile();
  const [id, setId] = useState<string | null>(null);
  const [auth, setAuth] = useState<Auth>('probing');
  const [sbx, setSbx] = useState<Sandbox | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [detached, setDetached] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const bootedRef = useRef(false);

  const running = sbx?.state === 'running';
  const active = tabs.find((t) => t.key === activeKey) || null;

  // ── read ?id ────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search).get('id');
    setId(q);
    if (!q) setAuth('error');
  }, []);

  // ── auth + restore workspace ─────────────────────────────────────────────────
  useEffect(() => {
    if (!id || bootedRef.current) return;
    bootedRef.current = true;
    (async () => {
      let s: Sandbox;
      try { s = await api.get<Sandbox>(`/v1/sandboxes/${id}`); }
      catch (e: any) {
        setAuth(e?.status === 401 ? 'unauth' : e?.status === 403 ? 'denied' : e?.status === 404 ? 'notfound' : 'error');
        return;
      }
      setSbx(s); setAuth('ok');
      await restore(id, s);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const restore = async (sid: string, s: Sandbox) => {
    const isRunning = s.state === 'running';
    const layout: TabDesc[] | null = await loadLayout(sid).catch(() => null);
    const live: string[] = isRunning ? await listTmux(sid).catch(() => []) : [];
    const built: Tab[] = [];
    const shown = new Set<string>();
    for (const d of layout || []) {
      if (d.kind === 'terminal') { built.push({ key: uid(), kind: 'terminal', title: d.title || 'terminal', session: d.session }); shown.add(d.session); }
      else built.push({ key: uid(), kind: 'browser', title: d.title || `:${d.port}`, port: d.port, url: null });
    }
    // First-load (no saved layout): surface every alive tmux session as a tab.
    if (!layout) for (const sess of live) { built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: sess }); shown.add(sess); }
    if (built.length === 0) built.push({ key: uid(), kind: 'terminal', title: 'terminal', session: 'pt-' + uid() });
    setDetached(live.filter((x) => !shown.has(x)));
    setTabs(built);
    setActiveKey(built[0].key);
  };

  // ── persist layout (debounced) + poll state ──────────────────────────────────
  const saveTimer = useRef<any>(null);
  useEffect(() => {
    if (auth !== 'ok' || !id || tabs.length === 0) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const desc: TabDesc[] = tabs.map((t) => t.kind === 'terminal'
        ? { kind: 'terminal', session: t.session, title: t.title }
        : { kind: 'browser', port: t.port, title: t.title });
      if (running) saveLayout(id, desc);
    }, 800);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, auth, id, running]);

  useEffect(() => {
    if (auth !== 'ok' || !id) return;
    const t = setInterval(async () => {
      try { const s = await api.get<Sandbox>(`/v1/sandboxes/${id}`); setSbx(s); } catch {}
    }, 5000);
    return () => clearInterval(t);
  }, [auth, id]);

  // ── tab ops ──────────────────────────────────────────────────────────────────
  const focusTab = (key: string) => setActiveKey(key);
  const addTerminal = (session?: string) => {
    const t: Tab = { key: uid(), kind: 'terminal', title: 'terminal', session: session || 'pt-' + uid() };
    setTabs((ts) => [...ts, t]); setActiveKey(t.key);
    if (session) setDetached((d) => d.filter((x) => x !== session));
  };
  const addBrowser = (port: number) => {
    const t: Tab = { key: uid(), kind: 'browser', title: `:${port}`, port, url: null };
    setTabs((ts) => [...ts, t]); setActiveKey(t.key);
  };
  const closeTab = (key: string) => {
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.key === key);
      const gone = ts[idx];
      const next = ts.filter((t) => t.key !== key);
      // A closed terminal DETACHES (stays alive) — offer it back in the + menu.
      if (gone?.kind === 'terminal') setDetached((d) => (d.includes(gone.session) ? d : [...d, gone.session]));
      if (activeKey === key) setActiveKey(next[Math.max(0, idx - 1)]?.key ?? null);
      return next;
    });
  };
  const killSession = async (session: string) => {
    if (id) await killTmux(id, session);
    setDetached((d) => d.filter((x) => x !== session));
  };
  const startSandbox = async () => { if (!id) return; try { await api.post(`/v1/sandboxes/${id}/start`); } catch {} };

  // ── gates ────────────────────────────────────────────────────────────────────
  if (auth !== 'ok') return <Gate auth={auth} id={id} />;

  return (
    <div className="flex h-[100dvh] w-full flex-col bg-[#0a0a0c] text-zinc-200">
      {/* header */}
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-900 px-2">
        <a href="/dashboard" className="icon-btn" title="back to dashboard">←</a>
        <span className="truncate text-[13px] text-zinc-100">{sbx?.name || sbx?.id}</span>
        <span className={'badge ' + (running ? 'b-run' : sbx?.state === 'stopped' ? 'b-stop' : 'b-mut')}>{sbx?.state || '—'}</span>
        {sbx?.region && <span className="hidden text-[10px] uppercase tracking-wider text-zinc-600 sm:inline">{sbx.region}</span>}
        <div className="flex-1" />
        {!running && sbx?.state === 'stopped' && <button className="btn-secondary h-7 px-2 text-[11px]" onClick={startSandbox}>Start</button>}
      </header>

      {/* tab bar */}
      <div className="relative flex h-9 shrink-0 items-stretch border-b border-zinc-900 bg-black/30">
        <div className="tabs-scroll flex flex-1 items-stretch">
          {tabs.map((t) => (
            <div key={t.key}
              className={'group flex items-center gap-1.5 border-r border-zinc-900 pl-3 pr-1.5 text-[11px] ' +
                (t.key === activeKey ? 'bg-zinc-900/70 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300')}
              style={t.key === activeKey ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined}>
              <button className="flex items-center gap-1.5 py-1" onClick={() => focusTab(t.key)}>
                <span className="text-zinc-600">{t.kind === 'terminal' ? '▸_' : '◻'}</span>
                <span className="max-w-[9rem] truncate">{t.title}</span>
              </button>
              <button className="icon-btn opacity-0 group-hover:opacity-100" title="close" onClick={() => closeTab(t.key)}>✕</button>
            </div>
          ))}
        </div>
        <div className="relative flex items-center">
          <button className="icon-btn mx-1" title="new tab" onClick={() => setMenuOpen((v) => !v)}>＋</button>
          {menuOpen && (
            <NewTabMenu
              detached={detached}
              onNewTerminal={() => addTerminal()}
              onReattach={(s) => addTerminal(s)}
              onKill={killSession}
              exposedPorts={sbx?.exposedPorts || []}
              onNewBrowser={addBrowser}
              onClose={() => setMenuOpen(false)}
            />
          )}
        </div>
      </div>

      {/* content — all tabs stay MOUNTED (sessions/iframes persist); only active shown */}
      <div className="relative min-h-0 flex-1">
        {tabs.length === 0 && <div className="flex h-full items-center justify-center text-[12px] text-zinc-600">no tabs — click ＋</div>}
        {tabs.map((t) => (
          <div key={t.key} className="absolute inset-0" style={{ display: t.key === activeKey ? 'block' : 'none' }}>
            {t.kind === 'terminal'
              ? <TerminalTab sandboxId={id!} session={t.session} active={t.key === activeKey} />
              : <BrowserTab sandboxId={id!} port={t.port} running={!!running} active={t.key === activeKey} />}
          </div>
        ))}
      </div>

      {/* mobile keybar for the active terminal */}
      {isMobile && active?.kind === 'terminal' && <MobileKeybar activeSession={active.session} />}
    </div>
  );
}

// ── access / error gate ────────────────────────────────────────────────────────
function Gate({ auth, id }: { auth: Auth; id: string | null }) {
  const msg: Record<string, string> = {
    probing: 'loading…',
    unauth: 'Sign in to open this workspace.',
    denied: 'You don’t have access to this sandbox.',
    notfound: 'Sandbox not found.',
    error: id ? 'Something went wrong.' : 'Missing ?id=<sandbox> in the URL.',
  };
  return (
    <div className="grid-bg flex h-[100dvh] w-full items-center justify-center bg-[#0a0a0c] text-center">
      <div className="frame max-w-sm px-6 py-8">
        <div className="mb-1 text-[11px] uppercase tracking-[0.2em] text-zinc-600">Platinum Tabs</div>
        <div className="text-[13px] text-zinc-300">{msg[auth]}</div>
        {auth === 'unauth' && <a href={`/dashboard`} className="btn-secondary mt-4 inline-block px-3 py-1.5 text-[12px]">Go to sign in</a>}
        {(auth === 'denied' || auth === 'notfound' || auth === 'error') && <a href="/dashboard" className="link mt-4 inline-block text-[12px]">← Dashboard</a>}
      </div>
    </div>
  );
}
