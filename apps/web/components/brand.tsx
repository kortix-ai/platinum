// The Platinum brand in one file: the colors, the type, the square mark, the
// wordmark and the lockup. Import from here instead of hand-rolling any of them.
//
// The colors are the brand and are not to be dropped in a revamp: the platinum
// tonal scale, the one violet accent, and the violet field. Values mirror
// app/_landing/landing.css (the last .landing-root block wins) and lib/brand-kit.ts.
// Inside .landing-root prefer the CSS variable; the hex is for places without it
// (OG images, emails, canvas, exports).
//
// The mark and the wordmark draw in currentColor, so they match the text they sit
// in on every surface and in both themes.

import type { CSSProperties } from 'react';

export const BRAND_COLORS = {
  ink: '#0a0a0a',
  paper: '#fafafb',
  accent: { dark: '#a78bfa', light: '#6d4fd6', cssVar: 'var(--pt-accent)' },
  violetField: { colors: ['#6e5ac4', '#352766', '#15102a'], back: '#0a0a0c' },
  scale: {
    dark: {
      50: '#fafafb', 100: '#f4f4f7', 200: '#e8e8ec', 300: '#d6d6db', 400: '#c2c2c9', 500: '#a4a4ac',
      600: '#5e5e64', 700: '#3c3c42', 800: '#1e1e22', 850: '#16161a', 900: '#0e0e11', 950: '#0a0a0c',
    },
    light: {
      50: '#09090b', 100: '#131316', 200: '#1f1f24', 300: '#26262c', 400: '#34343c', 500: '#4a4a53',
      600: '#9a9aa2', 700: '#c4c4ca', 800: '#e3e3e7', 850: '#ededf0', 900: '#f4f4f6', 950: '#fafafb',
    },
  },
} as const;

export const BRAND_FONTS = {
  // Headlines, labels, buttons, numbers, code, the wordmark.
  mono: "var(--font-obel), var(--font-mono), ui-monospace, Menlo, monospace",
  // Sentences and body copy.
  sans: "var(--font-inter), Inter, ui-sans-serif, system-ui, -apple-system, sans-serif",
} as const;

/** The square. The whole logo when space is tight. */
export function PtMark({ size = 12, style }: { size?: number; style?: CSSProperties }) {
  return <span aria-hidden style={{ width: size, height: size, flexShrink: 0, display: 'block', background: 'currentColor', ...style }} />;
}

/** PLATINUM in Obel Mono 400, tracked 0.22em. */
export function PtWordmark({ size = 12, suffix, style }: { size?: number; suffix?: string; style?: CSSProperties }) {
  return (
    <span
      className="pt-wordmark"
      style={{
        fontFamily: BRAND_FONTS.mono,
        fontSize: size,
        letterSpacing: '0.22em',
        fontWeight: 400,
        lineHeight: 1,
        color: 'inherit',
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      PLATINUM{suffix ? ` ${suffix}` : ''}
    </span>
  );
}

/** The square and the wordmark side by side; the gap equals the square. */
export function PtLockup({ size = 12, suffix, style }: { size?: number; suffix?: string; style?: CSSProperties }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size, ...style }}>
      <PtMark size={size} />
      <PtWordmark size={size} suffix={suffix} />
    </span>
  );
}
