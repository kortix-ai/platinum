'use client';

// The reveal footer: PLATINUM, full width, over the violet grain field. It is
// sticky at the bottom underneath the page, so the content scrolls up and off
// it — the page slides over the logo. Pages that use it give their main
// content `position: relative; z-index: 1` and an opaque background (the
// `.reveal-page` class does both); the footer itself sits at z-index 0.

import Plate from './plate';
import { PtMark } from './mark';
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from './syncopate-wordmark.mjs';
import { UNB_CAP, UNB_PATH, UNB_WIDTH } from './unbounded-wordmark.mjs';
import { CAP, CUTS, layoutWord } from './wordmark-geometry.mjs';
import { LOGO_FACES, type LogoFace } from './mark';

const TEXT_FACE: Partial<Record<LogoFace, { family: string; weight: number }>> = {
  jbm: { family: "var(--font-jetbrains), 'JetBrains Mono', monospace", weight: 400 },
  michroma: { family: "var(--font-michroma), 'Michroma', sans-serif", weight: 400 },
};

/** PLATINUM across the full width in one logo face (outlined, drawn, or set and fitted). */
function BigWord({ face }: { face: LogoFace }) {
  if (face === 'unbounded') {
    return (
      <svg viewBox={`0 0 ${UNB_WIDTH} ${UNB_CAP}`} role="img" aria-label="Platinum" className="reveal-word">
        <path d={UNB_PATH} fill="currentColor" />
      </svg>
    );
  }
  if (face === 'syncopate') {
    return (
      <svg viewBox={`0 0 ${SYNC_WIDTH} ${SYNC_CAP}`} role="img" aria-label="Platinum" className="reveal-word">
        <path d={SYNC_PATH} fill="currentColor" />
      </svg>
    );
  }
  if (face === 'drawn') {
    const w = layoutWord('PLATINUM', 0, 'drawn');
    return (
      <svg viewBox={`0 0 ${w.width} ${CAP}`} role="img" aria-label="Platinum" className="reveal-word" style={{ overflow: 'hidden' }}>
        <g fill="none" stroke="currentColor" strokeWidth={CUTS.drawn.stroke}>
          {w.strokes.map((st, i) => <path key={i} transform={`translate(${st.x} 0)`} d={st.d} />)}
        </g>
        {w.rects.map(([x, y, rw, rh], i) => <rect key={i} x={x} y={y} width={rw} height={rh} fill="currentColor" />)}
      </svg>
    );
  }
  const f = TEXT_FACE[face]!;
  return (
    <svg viewBox="0 0 1000 120" role="img" aria-label="Platinum" className="reveal-word">
      <text x="0" y="104" textLength="1000" lengthAdjust="spacing" fill="currentColor"
        style={{ fontFamily: f.family, fontWeight: f.weight, fontSize: 132 }}>PLATINUM</text>
    </svg>
  );
}

export default function RevealFooter({ children, accent = '#8b7bff', line = 'Isolation, by design.', base = true }: { children?: React.ReactNode; accent?: string; line?: string; base?: boolean }) {
  return (
    <footer className="reveal-footer">
      <div className="plate" style={{ position: 'absolute', inset: 0 }}><Plate gen="grain" seed={21} accent={accent} animate={false} /></div>
      <div className="reveal-in">
        {children}
        <span className="wm-auto reveal-words">
          {LOGO_FACES.map((f) => <span key={f} className={`wm-v wm-v-${f}`}><BigWord face={f} /></span>)}
        </span>
        {base && <div className="reveal-base">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}><PtMark size={16} />{line}</span>
          <span>© 2026 Kortix · Platinum</span>
        </div>}
      </div>
      <style>{`
        .reveal-page { position: relative; z-index: 1; background: var(--ink, #0b0b0d); }
        .reveal-footer { position: sticky; bottom: 0; z-index: 0; overflow: hidden; color: var(--paper, #f4f4f7); border-top: 1px solid var(--hair, #232328); }
        .reveal-footer .reveal-in { position: relative; max-width: 1400px; margin: 0 auto; padding: 72px 16px 28px; display: grid; gap: 40px; }
        @media (min-width: 720px) { .reveal-footer .reveal-in { padding: 96px 40px 32px; } }
        .reveal-footer .reveal-words { display: block; width: 100%; }
        .reveal-footer .reveal-words > .wm-v { width: 100%; }
        .reveal-footer .reveal-word { display: block; width: 100%; height: auto; overflow: visible; }
        .reveal-footer .reveal-base { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-family: var(--font-plex-mono), ui-monospace, monospace; font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: rgba(244,244,247,.75); }
        @media (prefers-reduced-motion: reduce) { .reveal-footer { position: relative; } }
      `}</style>
    </footer>
  );
}
