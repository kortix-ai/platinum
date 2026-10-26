// The Platinum mark and wordmark, v2.
//
// Mark: the plain, filled square (decided 2026-10-23). The face-centred
// version with a centre hole is retired; 'face' now draws the plain square.
//
// Wordmark: drawn, not typeset (geometry in wordmark-geometry.mjs). A light
// wide monoline whose A carries the mark's atom instead of a crossbar.
// Suffixes (supply, brand, …) are set lowercase in Unbounded.
//
// Everything draws in currentColor, exactly like the v1 PtLogo.

import { CAP, CUTS, MARK_GAP, layoutWord, markPathAt } from './wordmark-geometry.mjs';
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from './syncopate-wordmark.mjs';
import { UNB_CAP, UNB_PATH, UNB_WIDTH } from './unbounded-wordmark.mjs';

export type Cut = keyof typeof CUTS;

export type MarkVariant = 'face' | 'plain' | 'port' | 'shell';

export function markPath(v: MarkVariant) {
  switch (v) {
    case 'plain': return markPathAt(0, 0, 24);
    case 'port': return 'M0 0H24V18H18V24H0Z';
    case 'shell': return 'M0 0H24V24H0Z M2 2V22H22V2Z M6 6H18V18H6Z';
    default: return 'M0 0H24V24H0Z';
  }
}

export function PtMark({ size = 24, variant = 'plain', style }: { size?: number; variant?: MarkVariant; style?: React.CSSProperties }) {
  const v = variant === 'face' ? 'plain' : variant;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden style={{ display: 'block', flexShrink: 0, ...style }}>
      <path d={markPath(v)} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

/** The drawn PLATINUM letters alone, `size` px tall (cap height), in one of the cuts. */
export function Letters({ size = 14, cut = 'drawn', stroke }: { size?: number; cut?: Cut; stroke?: number }) {
  const { join } = CUTS[cut];
  const sw = stroke ?? CUTS[cut].stroke;
  const word = layoutWord('PLATINUM', 0, cut);
  return (
    <svg height={size} viewBox={`0 0 ${word.width} ${CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', width: (size * word.width) / CAP, overflow: 'hidden', flexShrink: 0 }}>
      <g fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="butt" strokeLinejoin={join as 'miter' | 'round'} strokeMiterlimit={10}>
        {word.strokes.map((s, i) => <path key={i} transform={`translate(${s.x} 0)`} d={s.d} />)}
      </g>
      {word.rects.map(([x, y, w, h], i) => <rect key={i} x={x} y={y} width={w} height={h} fill="currentColor" />)}
    </svg>
  );
}

/**
 * The logo's wordmark faces. Unbounded is the logo (chosen 2026-10-23): its
 * letters are outlined geometry (unbounded-wordmark.mjs), not live text, so
 * the caps sit exactly on the mark's centre at every size. Syncopate is
 * outlined the same way; the others remain for the Tweaks comparison.
 */
export const FACES = {
  syncopate: { name: 'Syncopate', css: '', track: '0', scale: 1 },
  jbm: { name: 'JetBrains Mono (v1)', css: 'var(--font-jetbrains)', track: '0.22em', scale: 1.36 },
  drawn: { name: 'Drawn', css: '', track: '0', scale: 1 },
  unbounded: { name: 'Unbounded', css: 'var(--font-unbounded)', track: '0.12em', scale: 1.36 },
  michroma: { name: 'Michroma', css: 'var(--font-michroma)', track: '0.18em', scale: 1.38 },
} as const;
export type Face = keyof typeof FACES;

/** Lockup proportions, in cap heights: mark side and the gap after it. */
export const LOCKUP = { mark: 1.45, gap: 0.95 };

/** PLATINUM in outlined Syncopate, `size` px cap height; the box is exactly the caps. */
export function SyncopateLetters({ size = 14 }: { size?: number }) {
  return (
    <svg height={size} width={(size * SYNC_WIDTH) / SYNC_CAP} viewBox={`0 0 ${SYNC_WIDTH} ${SYNC_CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', overflow: 'visible', flexShrink: 0 }}>
      <path d={SYNC_PATH} fill="currentColor" />
    </svg>
  );
}

/** PLATINUM in outlined Unbounded Light, `size` px cap height; the box is exactly the caps. */
export function UnboundedLetters({ size = 14 }: { size?: number }) {
  return (
    <svg height={size} width={(size * UNB_WIDTH) / UNB_CAP} viewBox={`0 0 ${UNB_WIDTH} ${UNB_CAP}`} aria-label="Platinum" role="img"
      style={{ display: 'block', overflow: 'visible', flexShrink: 0 }}>
      <path d={UNB_PATH} fill="currentColor" />
    </svg>
  );
}

/** The logo faces the Tweaks panel can switch between (see TWEAKS in tweaks.ts). */
export const LOGO_FACES = ['unbounded', 'syncopate', 'drawn', 'jbm', 'michroma'] as const;
export type LogoFace = (typeof LOGO_FACES)[number];

function Lockup({ size, face, mark, cut, markVariant }: { size: number; face: LogoFace; mark: boolean; cut: Cut; markVariant?: MarkVariant }) {
  // The mark is LOCKUP.mark cap heights tall and the letters' box is exactly
  // the cap height, so flex centring puts the caps on the mark's centre line.
  // Below 16 px the mark would lose its atom; it never goes smaller here.
  const outlined = face === 'syncopate' || face === 'unbounded';
  const m = outlined ? Math.max(16, Math.round(size * LOCKUP.mark)) : Math.max(size, 16);
  const gap = outlined ? size * LOCKUP.gap : face === 'jbm' ? size : (size * MARK_GAP) / CAP;
  const marks = markVariant
    ? <PtMark size={m} variant={markVariant} />
    : <PtMark size={m} variant="plain" />;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap }}>
      {mark && marks}
      {face === 'unbounded'
        ? <UnboundedLetters size={size} />
        : face === 'syncopate'
        ? <SyncopateLetters size={size} />
        : face === 'drawn'
          ? <Letters size={size} cut={cut} />
          : face === 'jbm'
            ? <span style={{ fontFamily: "var(--font-jetbrains), 'JetBrains Mono', ui-monospace, monospace", fontSize: size * 1.36, letterSpacing: '0.22em', lineHeight: 1 }}>PLATINUM</span>
            : <span style={{ fontFamily: FACES[face].css, fontSize: size * FACES[face].scale, letterSpacing: FACES[face].track, lineHeight: 1, fontWeight: 400 }}>PLATINUM</span>}
    </span>
  );
}

/**
 * Mark + PLATINUM, cap height `size` px, with an optional lowercase suffix in
 * Unbounded. Without `face`, every logo face renders and CSS shows the one the
 * Tweaks panel picked (html[data-tw-logo], default Unbounded). The mark is the plain
 * square. Pass `face` (and `markVariant`) to pin one, as the brand book's
 * comparisons do.
 */
export function Wordmark({ size = 14, suffix, mark = true, cut = 'drawn', face, markVariant }: {
  size?: number; suffix?: string; mark?: boolean; cut?: Cut; face?: LogoFace; markVariant?: MarkVariant;
}) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size * 0.15, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {face
        ? <Lockup size={size} face={face} mark={mark} cut={cut} markVariant={markVariant ?? 'plain'} />
        : <span className="wm-auto">
            {LOGO_FACES.map((f) => <span key={f} className={`wm-v wm-v-${f}`}><Lockup size={size} face={f} mark={mark} cut={cut} markVariant={markVariant} /></span>)}
          </span>}
      {suffix && (
        <span style={{ fontFamily: "var(--font-unbounded), 'Unbounded', sans-serif", fontWeight: 300, fontSize: size * 1.3, letterSpacing: '0.02em', lineHeight: 1, marginLeft: size * 0.5, textTransform: 'lowercase', opacity: 0.6 }}>
          {suffix}
        </span>
      )}
    </span>
  );
}
