// The Platinum brand kit: every file /design-system offers, and the values it states. The files themselves are
// generated (scripts/build-brand-assets.mjs, scripts/build-brand-wallpapers.mjs); the colour scale is not typed
// here at all, it is read out of app/_landing/landing.css by parseLandingTokens, so the page can only ever state
// what the site renders. test/brand-kit.test.ts checks every path below exists at the stated size and that the
// zip carries every logo file.

import { STILLS } from '../app/_landing/journey/bands';

export const BRAND_DIR = '/brand';
export const KIT_ZIP = `${BRAND_DIR}/platinum-brand-assets.zip`;
export const DESIGN_SYSTEM_PATH = '/design-system';

export type Ground = 'ink' | 'paper';
export type LogoFile = { label: string; href: string; w: number; h: number };
export type LogoAsset = {
  id: string;
  name: string;
  variant: string;
  /** The ground the file is made for: black/dark files sit on paper, white/light files on ink. */
  ground: Ground;
  svg: string;
  png: LogoFile[];
  /** Preview size class: the wordmark is wide, the mark and icon are square. */
  shape: 'wide' | 'square';
};

const f = (name: string) => `${BRAND_DIR}/${name}`;

export const LOGOS: LogoAsset[] = [
  { id: 'wordmark-black', name: 'Wordmark', variant: 'Black', ground: 'paper', shape: 'wide',
    svg: f('platinum-wordmark-black.svg'), png: [{ label: 'PNG 1200', href: f('platinum-wordmark-black-1200.png'), w: 1200, h: 144 }] },
  { id: 'wordmark-white', name: 'Wordmark', variant: 'White', ground: 'ink', shape: 'wide',
    svg: f('platinum-wordmark-white.svg'), png: [{ label: 'PNG 1200', href: f('platinum-wordmark-white-1200.png'), w: 1200, h: 144 }] },
  { id: 'mark-black', name: 'Mark', variant: 'Black', ground: 'paper', shape: 'square',
    svg: f('platinum-mark-black.svg'), png: [{ label: 'PNG 512', href: f('platinum-mark-black-512.png'), w: 512, h: 512 }] },
  { id: 'mark-white', name: 'Mark', variant: 'White', ground: 'ink', shape: 'square',
    svg: f('platinum-mark-white.svg'), png: [{ label: 'PNG 512', href: f('platinum-mark-white-512.png'), w: 512, h: 512 }] },
];

export type Wallpaper = {
  id: string;
  name: string;
  note: string;
  files: { kind: 'desktop' | 'phone'; label: string; href: string; preview: string; w: number; h: number }[];
};

const wp = (id: string, ext: 'jpg' | 'png') => (['desktop', 'phone'] as const).map((kind) => {
  const [w, h] = kind === 'desktop' ? [3840, 2160] : [1290, 2796];
  const name = `platinum-wallpaper-${id}-${kind}-${w}x${h}`;
  return {
    kind, w, h,
    label: kind === 'desktop' ? 'Desktop' : 'Phone',
    href: `${BRAND_DIR}/wallpapers/${name}.${ext}`,
    preview: `${BRAND_DIR}/wallpapers/preview/${name}.jpg`,
  };
});

export const WALLPAPERS: Wallpaper[] = [
  { id: 'field', name: 'Field', note: 'The violet field the landing opens on.', files: wp('field', 'jpg') },
  { id: 'quiet', name: 'Quiet', note: 'The same field, violet only in two corners.', files: wp('quiet', 'jpg') },
  { id: 'ink', name: 'Ink', note: 'The paper square on ink.', files: wp('ink', 'png') },
  { id: 'paper', name: 'Paper', note: 'The ink square on paper.', files: wp('paper', 'png') },
];

/**
 * Renders of the site's 3D scenes (scripts/build-brand-3d.mjs), one per line of the landing's journey and the
 * sign-in launch tower, from app/_landing/journey/bands.ts STILLS. darkOnly: the sign-in screen has no light
 * theme, so the page never inverts that one (the landing's light theme shows its scenes inverted).
 */
export type Render = (typeof STILLS)[number] & { href: string; preview: string; w: number; h: number; darkOnly: boolean };
export const RENDERS: Render[] = STILLS.map((st) => {
  const name = `platinum-3d-${st.id}-1920x1200`;
  return { ...st, w: 1920, h: 1200, darkOnly: st.scene === 'launch',
    href: `${BRAND_DIR}/3d/${name}.jpg`, preview: `${BRAND_DIR}/3d/preview/${name}.jpg` };
});

/** The violet field with no square on it (1600 px), for laying the wordmark or a swatch on the field. */
export const GROUNDS = {
  field: `${BRAND_DIR}/wallpapers/preview/platinum-ground-field.jpg`,
} as const;

/** The violet field: app/_landing/journey-noise-bg.tsx's GrainGradient palette, darkest last, on its back colour. */
export const VIOLET_FIELD = { colors: ['#6e5ac4', '#352766', '#15102a'], back: '#0a0a0c' } as const;

/** The logo's two colours. The interface scale is parsed from landing.css; these are the files' fills. */
export const LOGO_COLORS = [
  { name: 'Ink', hex: '#0a0a0a', use: 'The logo on light surfaces.' },
  { name: 'Paper', hex: '#fafafb', use: 'The logo on dark surfaces.' },
] as const;

/** What each step of the tonal scale is for. Dark values first; the light theme inverts the scale and keeps the roles. */
export const SCALE_ROLES: Record<string, string> = {
  '--pt-50': 'Hover on the brightest surfaces',
  '--pt-100': 'Headlines, primary button fill, active states',
  '--pt-200': 'Primary text',
  '--pt-300': 'Body copy, descriptions',
  '--pt-400': 'Secondary text, quiet links',
  '--pt-500': 'Labels, muted code: the dimmest text',
  '--pt-600': 'Control borders and chevrons. Never text',
  '--pt-700': 'Underlines and list markers',
  '--pt-800': 'Hairline borders',
  '--pt-850': 'Row rules',
  '--pt-900': 'Raised surface',
  '--pt-950': 'Page background',
  '--pt-machined': 'Border on hover',
  '--pt-accent': 'The one accent: code strings, focus marks',
};

export const CODE_ROLES: Record<string, string> = {
  '--sh-fg': 'Code text',
  '--sh-kw': 'Keywords, commands',
  '--sh-str': 'Strings',
  '--sh-dim': 'Comments, flags',
  '--sh-arg': 'Arguments, keys',
};

export type Tokens = { dark: Record<string, string>; light: Record<string, string> };

/** Selectors compared without whitespace or quotes: `[data-pt-theme="light"]` and minified forms match too. */
const sel = (s: string) => s.replace(/[\s'"]/g, '').toLowerCase();
const DARK_SEL = sel('.landing-root');
const LIGHT_SEL = sel("[data-pt-theme='light'] .landing-root");

/**
 * The custom properties landing.css gives `.landing-root` (dark) and `[data-pt-theme='light'] .landing-root`
 * (light), in cascade order: a later block wins, as in the browser. landing.css redefines --pt-300/400/500 in
 * two later passes, so reading only the first block states values the site no longer renders. Only top-level
 * rules count (no token is defined inside @media). Light starts from dark: a token the light block does not
 * redefine renders with its dark value.
 */
export function parseLandingTokens(css: string): Tokens {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const dark: Record<string, string> = {};
  const lightOnly: Record<string, string> = {};
  let depth = 0, start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      if (depth === 0) {
        const selector = sel(src.slice(start, i));
        const end = matching(src, i);
        const body = src.slice(i + 1, end);
        const target = selector === DARK_SEL ? dark : selector === LIGHT_SEL ? lightOnly : null;
        if (target) {
          for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/gi)) target[m[1]] = m[2].trim();
        }
        i = end;
        start = end + 1;
        continue;
      }
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      start = i + 1;
    } else if (ch === ';' && depth === 0) {   // a top-level @import / @charset statement ends here
      start = i + 1;
    }
  }
  return { dark, light: { ...dark, ...lightOnly } };
}

/**
 * The custom properties every top-level rule in `css` gives one selector, merged in cascade order. A rule
 * counts when `selector` is one of its comma-separated selectors (".a:hover .b, .landing-root .pt-nf-art"
 * counts for the second). Like parseLandingTokens: comments dropped, nothing inside @media.
 */
export function parseRuleVars(css: string, selector: string): Record<string, string> {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const want = sel(selector);
  const out: Record<string, string> = {};
  let depth = 0, start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      if (depth === 0) {
        const selectors = src.slice(start, i).split(',').map(sel);
        const end = matching(src, i);
        if (selectors.includes(want)) {
          for (const m of src.slice(i + 1, end).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/gi)) out[m[1]] = m[2].trim();
        }
        i = end;
        start = end + 1;
        continue;
      }
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      start = i + 1;
    } else if (ch === ';' && depth === 0) {
      start = i + 1;
    }
  }
  return out;
}

function matching(s: string, open: number): number {
  let d = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') d++;
    else if (s[i] === '}' && --d === 0) return i;
  }
  return s.length - 1;
}

/** The `.pt-metal` text gradient for each theme, as landing.css writes it. */
export function parseMetal(css: string): { dark: string; light: string } {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const grab = (sel: string) => {
    const at = src.indexOf(`${sel} {`);
    if (at < 0) return '';
    const body = src.slice(at, src.indexOf('}', at));
    const m = body.match(/background:\s*(linear-gradient\([\s\S]*?\))\s*;/);
    return m ? m[1].replace(/\s+/g, ' ').replace(/\( /g, '(').trim() : '';
  };
  return { dark: grab('.landing-root .pt-metal'), light: grab("[data-pt-theme='light'] .landing-root .pt-metal") };
}

/** "#c2c2c9" for a plain hex token; undefined for anything else (a var() reference, a shorthand). */
export function hexOf(v: string | undefined): string | undefined {
  return v && /^#[0-9a-f]{3,8}$/i.test(v) ? v.toLowerCase() : undefined;
}

/** WCAG AA for body-size text: what a sentence needs against its background. */
export const TEXT_CONTRAST = 4.5;

function luminance(hex: string): number {
  const h = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, (c) => c + c) : hex.slice(0, 7);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two hex colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Each scale token's contrast with the page background (--pt-950) in each theme, and the dimmest token (the last
 *  in scale order) that a sentence can use in both themes. The page states these; they are read from the CSS. */
export function textContrast(tokens: Tokens, keys: string[]) {
  const ratio = (th: 'dark' | 'light', k: string) => {
    const fg = hexOf(tokens[th][k]), bg = hexOf(tokens[th]['--pt-950']);
    return fg && bg ? contrast(fg, bg) : undefined;
  };
  const steps = keys.filter((k) => /^--pt-\d+$/.test(k));
  const passes = (k: string) => (['dark', 'light'] as const).every((th) => (ratio(th, k) ?? 0) >= TEXT_CONTRAST);
  const dimmest = steps.filter(passes).pop();
  const next = dimmest ? steps[steps.indexOf(dimmest) + 1] : undefined;
  return { ratio, dimmest, next };
}
