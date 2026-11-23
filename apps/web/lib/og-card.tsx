// The one share-image layout. Every 1200x630 card on platinum.dev is drawn here: the master
// (/og), the five product covers (/og/<product>), the docs cards (/docs-og/...) and the blog cards (/blog-og/...).
// The words live in lib/og-copy.ts.
//
//   +-------------------------------------------------------------+
//   |  ■ PLATINUM  Sandboxes                                       |  lockup, top left
//   |                                                 [voxel art]  |  at most one cube piece, right
//   |  EYEBROW (optional, mono label)                              |
//   |  Headline in JetBrains Mono 500,                             |  the one thing to read at 300 px
//   |  two or three lines.                                         |
//   |  One short line in Inter.                                    |
//   +-------------------------------------------------------------+
//
// Rules it keeps: zero radius; the mark is a solid square in the heading tone; no glow, gradient or wash; violet only
// as the 3 px underline that marks the selected section in a product lockup; the art is an existing voxel file from
// public/brand/voxel/ (scripts/build-brand-voxels.tsx), in the bright tier the site shows on hover, static. Fonts are
// the site's own faces as static TTF instances (app/fonts/og/, scripts/build-og-fonts.py): nothing is fetched while
// an image renders.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import { parseRuleVars } from '@/lib/brand-kit';
import { OG_SIZE, type OgArt } from '@/lib/og-copy';

// The Platinum palette, dark column.
const PAGE = '#0a0a0c';
const HEADING = '#f4f4f7';
const BODY = '#d6d6db';
const MUTED = '#a4a4ac';
const HAIRLINE = '#1e1e22';
const ACCENT = '#a78bfa';

const MARGIN = 64; // 64 px safe margin
const U = 34; // lockup unit: the square's side and the wordmark's size

// Each piece is read by a literal path, so the file tracer ships exactly these files and never all of public/.
const ART: Record<OgArt, () => Promise<Buffer>> = {
  isolate: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-isolate-dark.svg')),
  pause: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-pause-dark.svg')),
  fork: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-fork-dark.svg')),
  boot: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-boot-dark.svg')),
  scale: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-scale-dark.svg')),
  hallmark: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-hallmark-dark.svg')),
  'coding-agents': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-coding-agents-dark.svg')),
  'code-interpreter': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-code-interpreter-dark.svg')),
  evaluations: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-evaluations-dark.svg')),
  'data-analysis': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-data-analysis-dark.svg')),
  'research-agents': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-research-agents-dark.svg')),
  'vibe-coding': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-vibe-coding-dark.svg')),
};
/** The same pieces in their paper tones, for the light blog covers. */
const ART_LIGHT: Record<OgArt, () => Promise<Buffer>> = {
  isolate: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-isolate-light.svg')),
  pause: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-pause-light.svg')),
  fork: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-fork-light.svg')),
  boot: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-boot-light.svg')),
  scale: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-scale-light.svg')),
  hallmark: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-hallmark-light.svg')),
  'coding-agents': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-coding-agents-light.svg')),
  'code-interpreter': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-code-interpreter-light.svg')),
  evaluations: () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-evaluations-light.svg')),
  'data-analysis': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-data-analysis-light.svg')),
  'research-agents': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-research-agents-light.svg')),
  'vibe-coding': () => readFile(join(process.cwd(), 'public/brand/voxel/platinum-voxel-vibe-coding-light.svg')),
};

/**
 * The files carry the resting tones; a share image shows the piece in the bright tier the site steps it to on hover
 * (and the 404 rests in), which still reads at 300 px wide. Both sets come from landing.css, swapped in one pass.
 */
let brighten: Promise<(svg: string) => string> | undefined;
function loadBrighten() {
  brighten ??= readFile(join(process.cwd(), 'app/_landing/landing.css'), 'utf8').then((css) => {
    const rest = parseRuleVars(css, '.landing-root .pt-fcard-art');
    const bright = parseRuleVars(css, '.landing-root .pt-nf-art');
    const swap = new Map(Object.entries(bright).filter(([k]) => rest[k]).map(([k, v]) => [rest[k].toLowerCase(), v]));
    if (swap.size === 0) throw new Error('og-card: no voxel tones in landing.css');
    const any = new RegExp([...swap.keys()].join('|'), 'gi');
    return (svg: string) => svg.replace(any, (hex) => swap.get(hex.toLowerCase()) ?? hex);
  });
  return brighten;
}

async function artSrc(art: OgArt): Promise<string> {
  const [file, bright] = await Promise.all([ART[art](), loadBrighten()]);
  return `data:image/svg+xml;base64,${Buffer.from(bright(file.toString('utf8'))).toString('base64')}`;
}

export type OgCard = {
  /** The name after the wordmark in a product lockup ("Sandboxes", "Docs", "Blog"); none for the master. */
  section?: string;
  /** A short mono label over the headline (a docs section, a post's date and author). */
  eyebrow?: string;
  title: string;
  line?: string;
  art?: OgArt;
};

let fonts: Promise<{ name: string; data: Buffer; weight: 400 | 500; style: 'normal' }[]> | undefined;
function loadFonts() {
  const at = (f: string) => readFile(join(process.cwd(), 'app/fonts/og', f));
  fonts ??= Promise.all([
    at('JetBrainsMono-Regular.ttf').then((data) => ({ name: 'JetBrains Mono', data, weight: 400 as const, style: 'normal' as const })),
    at('JetBrainsMono-Medium.ttf').then((data) => ({ name: 'JetBrains Mono', data, weight: 500 as const, style: 'normal' as const })),
    at('Inter-Regular.ttf').then((data) => ({ name: 'Inter', data, weight: 400 as const, style: 'normal' as const })),
    at('Inter-Medium.ttf').then((data) => ({ name: 'Inter', data, weight: 500 as const, style: 'normal' as const })),
  ]);
  return fonts;
}

/** At most `max` characters, cut at a word boundary with an ellipsis. */
export function clampText(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.\u2014-]+$/, '')}…`;
}

/**
 * Headline size and measure by length. A short headline (the master) sets big in a narrow measure beside the art; a
 * long one (a product one-liner, a docs title) takes the full width under it. Both read at 300 px wide.
 */
function titleSet(title: string): { size: number; width: number } {
  const n = title.length;
  if (n <= 40) return { size: 72, width: 760 };
  if (n <= 64) return { size: 60, width: OG_SIZE.width - 2 * MARGIN };
  return { size: 52, width: OG_SIZE.width - 2 * MARGIN };
}

export async function ogImage(card: OgCard): Promise<ImageResponse> {
  const [fontList, art] = await Promise.all([loadFonts(), card.art ? artSrc(card.art) : undefined]);
  const { size, width: titleWidth } = titleSet(card.title);
  // Beside the art a short headline keeps its narrow measure; without art the block runs the full width.
  const FULL = OG_SIZE.width - 2 * MARGIN;
  const textWidth = art ? titleWidth : FULL;
  // The art sits top right, in the space the lockup row leaves; the text block is anchored to the bottom margin.
  const ART_W = 360;
  const ART_H = Math.round((ART_W * 112) / 160);

  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          width: '100%',
          height: '100%',
          padding: MARGIN,
          backgroundColor: PAGE,
          color: HEADING,
          fontFamily: 'JetBrains Mono',
          position: 'relative',
        }}
      >
        {/* Lockup: the square, 1u, PLATINUM (mono 400, +0.22em); a product adds 1u and the name in Inter 500 at 1.17u. */}
        <div style={{ display: 'flex', alignItems: 'center', height: U * 1.6 }}>
          <div style={{ display: 'flex', width: U, height: U, backgroundColor: HEADING }} />
          <div style={{ display: 'flex', marginLeft: U, fontSize: U, fontWeight: 400, letterSpacing: '0.22em', lineHeight: 1, color: HEADING }}>
            PLATINUM
          </div>
          {card.section ? (
            <div
              style={{
                display: 'flex',
                marginLeft: U - U * 0.22, // the tracking after the last M already opens part of the gap
                paddingBottom: 6,
                borderBottom: `3px solid ${ACCENT}`,
                marginBottom: -9,
                fontFamily: 'Inter',
                fontWeight: 500,
                fontSize: Math.round(U * 1.17),
                lineHeight: 1,
                color: HEADING,
              }}
            >
              {card.section}
            </div>
          ) : null}
        </div>

        {art ? (
          // eslint-disable-next-line @next/next/no-img-element -- Satori draws a plain <img>; next/image does not exist here
          <img
            alt=""
            src={art}
            width={ART_W}
            height={ART_H}
            style={{ position: 'absolute', right: MARGIN, top: MARGIN }}
          />
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', width: textWidth }}>
          {card.eyebrow ? (
            <div
              style={{
                display: 'flex',
                marginBottom: 24,
                fontSize: 22,
                fontWeight: 500,
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color: MUTED,
              }}
            >
              {card.eyebrow}
            </div>
          ) : null}
          <div
            style={{
              display: 'flex',
              fontSize: size,
              fontWeight: 500,
              lineHeight: 1.12,
              letterSpacing: '-0.025em',
              color: HEADING,
            }}
          >
            {card.title}
          </div>
          {card.line ? (
            <div
              style={{
                display: 'flex',
                marginTop: 28,
                paddingTop: 28,
                borderTop: `1px solid ${HAIRLINE}`,
                fontFamily: 'Inter',
                fontSize: 30,
                fontWeight: 400,
                lineHeight: 1.4,
                color: BODY,
              }}
            >
              {card.line}
            </div>
          ) : null}
        </div>
      </div>
    ),
    { ...OG_SIZE, fonts: fontList },
  );
}

// The Platinum palette, light column: the paper ground, for the light blog covers.
const PAPER = '#fafafb';

export type BlogCover = {
  art: OgArt;
  ground: 'dark' | 'light';
};

/**
 * A blog post's cover (1200x630): the share card's ground with one voxel piece, large and centred, and nothing else.
 * No headline and no label: the page sets the title and topic beside it as text, which stays readable when the cover
 * is a 300 px card. Dark covers show the piece in the bright tier, as the cards do; light covers keep the paper file's
 * own tones. Static, no frame (the page draws the hairline), no radius.
 */
export async function coverImage(cover: BlogCover): Promise<ImageResponse> {
  const light = cover.ground === 'light';
  const [fontList, file, bright] = await Promise.all([
    loadFonts(),
    (light ? ART_LIGHT : ART)[cover.art](),
    light ? undefined : loadBrighten(),
  ]);
  const svg = file.toString('utf8');
  const src = `data:image/svg+xml;base64,${Buffer.from(bright ? bright(svg) : svg).toString('base64')}`;
  const ART_W = 640;
  const ART_H = Math.round((ART_W * 112) / 160);
  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          width: '100%',
          height: '100%',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: light ? PAPER : PAGE,
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- Satori draws a plain <img> */}
        <img alt="" src={src} width={ART_W} height={ART_H} />
      </div>
    ),
    { ...OG_SIZE, fonts: fontList },
  );
}
