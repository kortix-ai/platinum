'use client';

// PTXP — the Platinum Experience at platinum.dev/ptxp/app. Cloud-first development
// as one product: your boxes and their ports, your home volume as a desktop, a
// terminal on any box, what you measured, and what onboarding moved.
// Contract: docs/internal/ptxp.md. One visual language with the CLI (ptxp/DESIGN.md):
// monochrome plus one accent, the PTXP mark over its field.
// Auth = the dashboard's session cookie; signed out → the dashboard's sign-in.
// Sections live in the hash (#boxes #desktop #terminal #metrics #setup) so a link opens one.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ToastHost } from '@/components/toast-host';
import { type Box, errText, homeOf, listBoxes, setAuthLost, TRANSIENT } from './lib';
import { BoxesSection } from './boxes';
import { DesktopSection } from './desktop';
import { TerminalSection } from './terminals';
import { MetricsSection } from './metrics';
import { SetupSection } from './setup';
import { Band, PtxpLogo } from './mark';
import { AgentLinkButton } from './agent-link';
import { Dots, ErrorLine, cx } from './ui';
import { Button } from '@/components/ui/button';

type Section = 'boxes' | 'desktop' | 'terminal' | 'metrics' | 'setup';
// Metrics is v1.1 (docs/internal/ptxp.md "v1 scope": R11 is the web without
// it): shown only where NEXT_PUBLIC_PTXP_METRICS=1. #metrics opens Boxes otherwise.
const METRICS_ON = process.env.NEXT_PUBLIC_PTXP_METRICS === '1';
const ALL_SECTIONS: [Section, string][] = [['boxes', 'Boxes'], ['desktop', 'Desktop'], ['terminal', 'Terminal'], ['metrics', 'Metrics'], ['setup', 'Setup']];
const SECTIONS = ALL_SECTIONS.filter(([k]) => k !== 'metrics' || METRICS_ON);
const SUBTITLE: Partial<Record<Section, (home: string) => string>> = {
  desktop: (h) => `home volume “${h}”`,
  terminal: () => 'terminal sessions on the box, as dev',
  metrics: () => 'what every ptxp client measured · ptxp-metrics',
  setup: (h) => `~/.pt/manifest.json on “${h}” · the link`,
};
// Signed out: the dashboard's sign-in, which sends the user back here after.
const SIGN_IN = '/dashboard?next=%2Fptxp%2Fapp#login';
const THEME_KEY = 'pt-theme'; // shared with the dashboard

// The CLI's palette as tokens every part reads. Accent = ptxp-ui's ice blue;
// c1/c2 are the chart pair (dataviz-validated per theme: accent + a neutral).
const DARK = {
  '--x-bg': '#0a0a0c', '--x-panel': '#0e0e11', '--x-raise': '#141418', '--x-sunk': '#08080a',
  '--x-line': '#1e1e22', '--x-fg': '#e8e8ec', '--x-dim': '#a8a8af', '--x-mut': '#6e6e76', '--x-faint': '#3c3c42',
  '--x-select': 'rgba(232,232,236,0.06)', '--x-accent': '#6ebeff', '--x-warn': '#f5b450', '--x-err': '#f87171',
  '--x-c1': '#4598e0', '--x-c2': '#626270',
} as React.CSSProperties;
const LIGHT = {
  '--x-bg': '#ffffff', '--x-panel': '#fbfbfc', '--x-raise': '#f4f4f6', '--x-sunk': '#f6f6f8',
  '--x-line': '#e4e4e8', '--x-fg': '#18181b', '--x-dim': '#4a4a52', '--x-mut': '#6d6d75', '--x-faint': '#b4b4bc',
  '--x-select': 'rgba(24,24,27,0.04)', '--x-accent': '#1f6fb5', '--x-warn': '#b45309', '--x-err': '#dc2626',
  '--x-c1': '#1f6fb5', '--x-c2': '#8a8a94',
} as React.CSSProperties;

function useTheme(): ['dark' | 'light', () => void] {
  const [t, setT] = useState<'dark' | 'light'>('dark');
  // A stored choice wins; else the system's, followed while nothing is stored.
  useEffect(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem(THEME_KEY); } catch {}
    if (stored === 'light' || stored === 'dark') { setT(stored); return; }
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const f = () => setT(mq.matches ? 'light' : 'dark'); f();
    mq.addEventListener('change', f); return () => mq.removeEventListener('change', f);
  }, []);
  const toggle = () => setT((x) => {
    const n = x === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(THEME_KEY, n); } catch {}
    return n;
  });
  return [t, toggle];
}

function useIsPhone() {
  const [p, setP] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639px)');
    const f = () => setP(mq.matches); f();
    mq.addEventListener('change', f); return () => mq.removeEventListener('change', f);
  }, []);
  return p;
}

export default function PtxpApp() {
  const [auth, setAuth] = useState<'probing' | 'ok' | 'out' | 'offline'>('probing');
  const [me, setMe] = useState<any>(null);
  const [section, setSection] = useState<Section>('boxes');
  const [boxes, setBoxes] = useState<Box[] | null>(null);
  const [err, setErr] = useState('');
  const [termBox, setTermBox] = useState<string | null>(null);
  const [theme, toggleTheme] = useTheme();
  const phone = useIsPhone();
  const loadSeq = useRef(0);
  const tokens = theme === 'light' ? LIGHT : DARK;

  // signed out (now, or mid-visit) → the dashboard's sign-in
  const signOut = useCallback(() => { setAuth('out'); window.location.replace(SIGN_IN); }, []);
  useEffect(() => { setAuthLost(signOut); return () => setAuthLost(null); }, [signOut]);

  useEffect(() => {
    if (auth !== 'probing') return;
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/v1/auth/me', { credentials: 'include' });
        if (!alive) return;
        if (r.status === 401 || r.status === 403) { signOut(); return; }
        if (!r.ok) { setAuth('offline'); return; }
        setMe(await r.json().catch(() => null)); setAuth('ok');
      } catch { if (alive) setAuth('offline'); }
    })();
    return () => { alive = false; };
  }, [signOut, auth]);

  // section ⇄ hash
  useEffect(() => {
    const read = () => {
      const h = window.location.hash.replace('#', '');
      const [s, id] = h.split(':');
      if (SECTIONS.some(([k]) => k === s)) setSection(s as Section);
      if (s === 'terminal' && id) setTermBox(id);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  const go = (s: Section, boxId?: string) => {
    setSection(s);
    if (boxId) setTermBox(boxId);
    const h = '#' + s + (s === 'terminal' && (boxId || termBox) ? ':' + (boxId || termBox) : '');
    if (window.location.hash !== h) window.history.replaceState(null, '', h);
    window.scrollTo({ top: 0 });
  };

  const refresh = useCallback(async () => {
    const my = ++loadSeq.current;
    try {
      const b = await listBoxes();
      if (my === loadSeq.current) { setBoxes(b); setErr(''); }
    } catch (e: any) {
      if (e?.status === 401) return;
      if (my === loadSeq.current) setErr(errText(e));
    }
  }, []);
  // Poll while visible — faster while a box is changing state.
  const moving = !!boxes?.some((b) => TRANSIENT.includes(b.state));
  useEffect(() => {
    if (auth !== 'ok') return;
    let iv: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!iv) { refresh(); iv = setInterval(refresh, moving ? 2000 : 6000); } };
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const vis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', vis);
    if (!document.hidden) start();
    return () => { stop(); document.removeEventListener('visibilitychange', vis); };
  }, [auth, refresh, moving]);

  if (auth !== 'ok') return <Gate state={auth} onRetry={() => setAuth('probing')} />;

  const home = homeOf(boxes || []);
  const running = (boxes || []).filter((b) => b.state === 'running').length;

  return (
    <div className={cx('min-h-[100dvh] overflow-x-hidden bg-[var(--x-bg)] text-[var(--x-fg)]', theme === 'light' && 'pt-light')} style={tokens}>
      <header className="sticky top-0 z-40 border-b border-[var(--x-line)] bg-[var(--x-bg)]/95 backdrop-blur" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
          <a href="/ptxp/app" className="shrink-0 text-[var(--x-fg)]" aria-label="PTXP"><PtxpLogo /></a>
          <nav className="ml-auto hidden items-stretch md:flex" aria-label="Sections">
            {SECTIONS.map(([k, label]) => (
              <button key={k} onClick={() => go(k)} aria-current={section === k ? 'page' : undefined}
                className={cx('px-3 py-4 text-[11px] uppercase tracking-[0.22em]', section === k ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)] hover:text-[var(--x-fg)]')}
                style={section === k ? { boxShadow: 'inset 0 -1px 0 var(--x-accent)' } : undefined}>{label}</button>
            ))}
          </nav>
          <Button onClick={toggleTheme} variant="ghost" size="sm" icon className="ml-auto shrink-0 md:ml-1" aria-label={theme === 'light' ? 'Dark theme' : 'Light theme'} title={theme === 'light' ? 'Dark theme' : 'Light theme'}>
            <span aria-hidden className="text-[13px] leading-none">{theme === 'light' ? '◐' : '◑'}</span>
          </Button>
          <AgentLinkButton className="hidden shrink-0 sm:inline-flex" />
          <a href="/ptxp/docs" className="shrink-0 text-[11px] text-[var(--x-mut)] hover:text-[var(--x-fg)]" title="PTXP docs (private beta)">Docs</a>
          <a href="/dashboard" className="shrink-0 text-[11px] text-[var(--x-mut)] hover:text-[var(--x-fg)]" title={me?.user?.email || 'Dashboard'}>Dashboard ↗</a>
        </div>
        {/* phone: the sections as one full-width segmented row */}
        <nav className="grid grid-cols-5 border-t border-[var(--x-line)] md:hidden" aria-label="Sections">
          {SECTIONS.map(([k, label]) => (
            <button key={k} onClick={() => go(k)} aria-current={section === k ? 'page' : undefined}
              className={cx('py-2.5 text-[9.5px] uppercase tracking-[0.14em]', section === k ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)]')}
              style={section === k ? { boxShadow: 'inset 0 -1px 0 var(--x-accent)' } : undefined}>{label}</button>
          ))}
        </nav>
      </header>

      {section === 'boxes' && (
        <div className="relative overflow-hidden border-b border-[var(--x-line)]">
          <div className="relative mx-auto max-w-6xl px-4 pb-10 pt-8 sm:px-6 sm:pb-14 sm:pt-12">
            {/* the CLI's splash, alive: the same mark over the same field */}
            <Band fontPx={phone ? 9 : 14} bleed />
            <div className="mt-6 text-[10px] uppercase tracking-[0.3em] text-[var(--x-dim)]">
              <span className="text-[var(--x-accent)]">PTXP</span> · the Platinum Experience · cloud-first development
            </div>
            <h1 className="mt-3 max-w-xl text-[28px] font-light leading-[1.08] tracking-tight text-[var(--x-fg)] sm:text-[40px]">
              One home. Every box is your machine.
            </h1>
            <p className="mt-3 max-w-lg text-[13px] leading-relaxed text-[var(--x-dim)]">
              {boxes === null ? ' ' : boxes.length
                ? `${boxes.length} box${boxes.length === 1 ? '' : 'es'} on home volume “${home}” · ${running} running`
                : 'Your logins, agents, history and Desktop on one volume, shared by every box you run.'}
            </p>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-6 sm:px-6 sm:pt-8" style={{ paddingBottom: 'max(4rem, env(safe-area-inset-bottom))' }}>
        {section !== 'boxes' && (
          <div className="mb-5 flex min-w-0 items-baseline gap-3">
            <h2 className="shrink-0 text-[22px] font-light tracking-tight">{SECTIONS.find(([k]) => k === section)?.[1]}</h2>
            <span className="min-w-0 truncate text-[11px] text-[var(--x-mut)]">{SUBTITLE[section]?.(home)}</span>
          </div>
        )}
        {section === 'metrics' && METRICS_ON ? (
          // the metrics store is the org's, not a box's: it never waits on the box list
          <MetricsSection />
        ) : (
          <>
            {err && <div className="mb-4"><ErrorLine onRetry={refresh}>{err}</ErrorLine></div>}
            {boxes === null && !err ? (
              <div className="flex h-56 items-center justify-center"><Dots label="finding your boxes" /></div>
            ) : boxes === null ? null : section === 'boxes' ? (
              <BoxesSection boxes={boxes} onChanged={refresh} onTerminal={(b) => go('terminal', b.id)} />
            ) : section === 'desktop' ? (
              <DesktopSection key={home} vol={home} />
            ) : section === 'terminal' ? (
              <TerminalSection boxes={boxes} boxId={termBox} onPick={(id) => go('terminal', id)} onChanged={refresh} />
            ) : (
              <SetupSection key={home} vol={home} boxes={boxes} />
            )}
          </>
        )}
      </main>
      <ToastHost />
    </div>
  );
}

function Gate({ state, onRetry }: { state: 'probing' | 'out' | 'offline'; onRetry: () => void }) {
  return (
    <div className="relative flex h-[100dvh] w-full items-center justify-center overflow-hidden bg-[var(--x-bg)] px-4 text-center text-[var(--x-fg)]" style={DARK}>
      <div className="relative flex w-full max-w-md flex-col items-center gap-6">
        <div className="w-[min(100%,340px)]"><Band fontPx={8} /></div>
        {state === 'offline' ? (
          <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-6 py-5">
            <div className="text-[13px]">Can&apos;t reach Platinum. Check your connection.</div>
            <Button variant="secondary" className="mt-4" onClick={onRetry}>Retry</Button>
          </div>
        ) : (
          <Dots label={state === 'out' ? 'signing you in' : undefined} />
        )}
        {state === 'out' && <a href={SIGN_IN} className="link text-[12px]">Sign in →</a>}
      </div>
    </div>
  );
}
