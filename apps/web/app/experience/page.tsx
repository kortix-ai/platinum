'use client';

// The Platinum Experience — platinum.dev/experience. Cloud-first development as one
// product: your boxes, your home volume as a desktop, a terminal on any box, and
// what onboarding moved. Contract: docs/internal/ptxp.md.
// Auth = the dashboard's session cookie; signed out → the dashboard's sign-in.
// Sections live in the hash (#boxes #desktop #terminal #setup) so a link opens one.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import PtLogo from '@/components/pt-logo';
import { ToastHost } from '@/components/toast-host';
import { DitherClouds, CloudScrim } from '@/components/tabs/dither-clouds';
import { type Box, errText, homeOf, listBoxes, setAuthLost, TRANSIENT } from './lib';
import { BoxesSection } from './boxes';
import { DesktopSection } from './desktop';
import { TerminalSection } from './terminals';
import { SetupSection } from './setup';
import { Dots, ErrorLine, cx } from './ui';

type Section = 'boxes' | 'desktop' | 'terminal' | 'setup';
const SECTIONS: [Section, string][] = [['boxes', 'Boxes'], ['desktop', 'Desktop'], ['terminal', 'Terminal'], ['setup', 'Setup']];
const SIGN_IN = '/dashboard#login';

// The Experience's palette: the landing's platinum scale, as tokens every part reads.
const TOKENS = {
  '--x-bg': '#0a0a0c', '--x-panel': '#0e0e11', '--x-raise': '#141418', '--x-sunk': '#08080a',
  '--x-line': '#1e1e22', '--x-fg': '#e8e8ec', '--x-dim': '#a8a8af', '--x-mut': '#6e6e76', '--x-faint': '#3c3c42',
  '--x-select': 'rgba(232,232,236,0.08)',
} as React.CSSProperties;

export default function ExperiencePage() {
  const [auth, setAuth] = useState<'probing' | 'ok' | 'out' | 'offline'>('probing');
  const [me, setMe] = useState<any>(null);
  const [section, setSection] = useState<Section>('boxes');
  const [boxes, setBoxes] = useState<Box[] | null>(null);
  const [err, setErr] = useState('');
  const [termBox, setTermBox] = useState<string | null>(null);
  const loadSeq = useRef(0);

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
    <div className="min-h-[100dvh] overflow-x-hidden bg-[var(--x-bg)] text-[var(--x-fg)]" style={TOKENS}>
      <header className="sticky top-0 z-40 border-b border-[var(--x-line)] bg-[var(--x-bg)]/95 backdrop-blur" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
          <a href="/experience" className="shrink-0 text-[var(--x-fg)]" aria-label="Platinum Experience"><PtLogo suffix="EXPERIENCE" /></a>
          <nav className="ml-auto hidden items-stretch md:flex" aria-label="Sections">
            {SECTIONS.map(([k, label]) => (
              <button key={k} onClick={() => go(k)} aria-current={section === k ? 'page' : undefined}
                className={cx('px-3 py-4 text-[11px] uppercase tracking-[0.22em]', section === k ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)] hover:text-[var(--x-fg)]')}
                style={section === k ? { boxShadow: 'inset 0 -1px 0 var(--x-fg)' } : undefined}>{label}</button>
            ))}
          </nav>
          <a href="/dashboard" className="ml-auto shrink-0 text-[11px] text-[var(--x-mut)] hover:text-[var(--x-fg)] md:ml-2" title={me?.user?.email || 'Dashboard'}>Dashboard ↗</a>
        </div>
        {/* phone: the sections as one full-width segmented row */}
        <nav className="grid grid-cols-4 border-t border-[var(--x-line)] md:hidden" aria-label="Sections">
          {SECTIONS.map(([k, label]) => (
            <button key={k} onClick={() => go(k)} aria-current={section === k ? 'page' : undefined}
              className={cx('py-2.5 text-[10px] uppercase tracking-[0.18em]', section === k ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)]')}
              style={section === k ? { boxShadow: 'inset 0 -1px 0 var(--x-fg)' } : undefined}>{label}</button>
          ))}
        </nav>
      </header>

      {section === 'boxes' && (
        <div className="relative overflow-hidden border-b border-[var(--x-line)]">
          {/* the Tabs sky, dimmed: a calm backdrop, never brighter than the words on it */}
          <div className="absolute inset-0 opacity-60"><DitherClouds /></div>
          <CloudScrim />
          <div className="pointer-events-none absolute inset-0 hidden sm:block" style={{ background: 'linear-gradient(90deg, var(--x-bg) 0%, color-mix(in srgb, var(--x-bg) 60%, transparent) 55%, transparent 100%)' }} />
          <div className="pointer-events-none absolute inset-0 sm:hidden" style={{ background: 'linear-gradient(180deg, color-mix(in srgb, var(--x-bg) 40%, transparent) 0%, color-mix(in srgb, var(--x-bg) 80%, transparent) 100%)' }} />
          <div className="relative mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
            <div className="text-[10px] uppercase tracking-[0.3em] text-[var(--x-dim)]">Cloud-first development</div>
            <h1 className="mt-3 max-w-xl text-[30px] font-light leading-[1.08] tracking-tight text-[var(--x-fg)] sm:text-[42px]">
              One home. Every box is your machine.
            </h1>
            <p className="mt-3 max-w-lg text-[13px] leading-relaxed text-[var(--x-dim)]">
              {boxes === null ? ' ' : boxes.length
                ? `${boxes.length} box${boxes.length === 1 ? '' : 'es'} on home volume “${home}” · ${running} running`
                : 'Your logins, agents, history and Desktop on one volume, shared by every box you run.'}
            </p>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-6 sm:px-6 sm:pt-8" style={{ paddingBottom: 'max(4rem, env(safe-area-inset-bottom))' }}>
        {section !== 'boxes' && (
          <div className="mb-5 flex items-baseline gap-3">
            <h2 className="text-[22px] font-light tracking-tight">{SECTIONS.find(([k]) => k === section)?.[1]}</h2>
            <span className="truncate text-[11px] text-[var(--x-mut)]">
              {section === 'desktop' ? `home volume “${home}”` : section === 'setup' ? `~/.pt/manifest.json on “${home}”` : 'tmux sessions on the box, as dev'}
            </span>
          </div>
        )}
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
      </main>
      <ToastHost />
    </div>
  );
}

function Gate({ state, onRetry }: { state: 'probing' | 'out' | 'offline'; onRetry: () => void }) {
  return (
    <div className="relative flex h-[100dvh] w-full items-center justify-center overflow-hidden bg-[#0a0a0c] px-4 text-center text-[#e8e8ec]" style={TOKENS}>
      <DitherClouds />
      <CloudScrim />
      <div className="relative flex flex-col items-center gap-5">
        <PtLogo suffix="EXPERIENCE" />
        {state === 'offline' ? (
          <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-6 py-5">
            <div className="text-[13px]">Can&apos;t reach Platinum. Check your connection.</div>
            <button className="btn-secondary mt-4 h-8 px-3 text-[12px]" onClick={onRetry}>Retry</button>
          </div>
        ) : (
          <Dots label={state === 'out' ? 'signing you in' : undefined} />
        )}
        {state === 'out' && <a href={SIGN_IN} className="link text-[12px]">Sign in →</a>}
      </div>
    </div>
  );
}
