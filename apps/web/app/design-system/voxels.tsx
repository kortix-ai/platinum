// The voxel set /design-system shows and offers as files: every isometric piece the site draws
// (app/_landing/feature-art.tsx), named as the site names it. The page renders these elements live; the files
// in public/brand/voxel/ are the same markup with landing.css's tones written in (scripts/build-brand-voxels.tsx,
// voxelSvg below), one for dark grounds and one for light, and test/brand-voxels.test.tsx regenerates them and
// requires the files on disk to match.
import type { ReactNode } from 'react';
import FeatureArt, { HallmarkArt, NotFoundArt, UseCaseArt } from '../_landing/feature-art';
import { parseLandingTokens, parseRuleVars } from '@/lib/brand-kit';

export type Voxel = {
  id: string;
  name: string;
  where: 'Features' | 'Use cases' | 'Not found';
  art: ReactNode;
  /** The 404 rests in the bright (hover-tier) tones, a standalone piece with nothing to hover. */
  bright?: boolean;
  wide?: boolean;
};

export const VOXELS: Voxel[] = [
  { id: 'isolate', name: 'Isolate', where: 'Features', art: <FeatureArt kind="isolate" /> },
  { id: 'pause', name: 'Pause', where: 'Features', art: <FeatureArt kind="pause" /> },
  { id: 'fork', name: 'Fork', where: 'Features', art: <FeatureArt kind="fork" /> },
  { id: 'boot', name: 'Boot', where: 'Features', art: <FeatureArt kind="migrate" /> },
  { id: 'scale', name: 'Scale', where: 'Features', art: <FeatureArt kind="scale" /> },
  { id: 'hallmark', name: 'Hallmark', where: 'Features', art: <HallmarkArt /> },
  { id: 'coding-agents', name: 'Coding agents', where: 'Use cases', art: <UseCaseArt kind="agent" /> },
  { id: 'code-interpreter', name: 'Code interpreter', where: 'Use cases', art: <UseCaseArt kind="exec" /> },
  { id: 'evaluations', name: 'AI evaluations', where: 'Use cases', art: <UseCaseArt kind="evals" /> },
  { id: 'data-analysis', name: 'Data analysis', where: 'Use cases', art: <UseCaseArt kind="data" /> },
  { id: 'research-agents', name: 'Deep research agents', where: 'Use cases', art: <UseCaseArt kind="research" /> },
  { id: 'vibe-coding', name: 'Vibe coding', where: 'Use cases', art: <UseCaseArt kind="preview" /> },
  { id: 'not-found', name: '404', where: 'Not found', art: <NotFoundArt />, bright: true, wide: true },
];

export type VoxelGround = 'dark' | 'light';
export const voxelFile = (id: string, ground: VoxelGround) => `/brand/voxel/platinum-voxel-${id}-${ground}.svg`;

/**
 * The tones a piece is drawn in, as landing.css gives them: the --ingot-* metal from .landing-root and the
 * --vox-* tints from .pt-fcard-art (resting) or .pt-nf-art (the 404's bright set), each for the dark theme and,
 * merged over it, the light one.
 */
export function voxelTones(css: string, ground: VoxelGround, bright = false): Record<string, string> {
  const tokens = parseLandingTokens(css);
  const theme = ground === 'light' ? "[data-pt-theme='light'] " : '';
  const at = (s: string) => parseRuleVars(css, `${theme}.landing-root ${s}`);
  const dark = { ...parseRuleVars(css, '.landing-root .pt-fcard-art'), ...(bright ? parseRuleVars(css, '.landing-root .pt-nf-art') : {}) };
  const light = ground === 'light' ? { ...at('.pt-fcard-art'), ...(bright ? at('.pt-nf-art') : {}) } : {};
  return { ...(ground === 'light' ? tokens.light : tokens.dark), ...dark, ...light };
}

/** The markup as a standalone file: every var(--x) (with or without a fallback) replaced by its tone. */
export function voxelSvg(markup: string, tones: Record<string, string>): string {
  const out = markup.replace(/var\((--[a-z0-9-]+)(?:,\s*([^)]+))?\)/g, (_all, name: string, fallback?: string) => {
    const v = tones[name] ?? fallback?.trim();
    if (!v) throw new Error(`voxelSvg: no tone for ${name}`);
    return v;
  })
    // rgba() in a fill attribute is SVG 2; a hex colour and an opacity read everywhere (Figma, Illustrator, Inkscape)
    .replace(/(fill|stroke)="rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)"/g, (_m, attr: string, r: string, g: string, b: string, a: string) =>
      `${attr}="#${[r, g, b].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}" ${attr}-opacity="${a}"`)
    // float noise from the projection (31.849999999999998): three decimals is a thousandth of a pixel
    .replace(/-?\d+\.\d{4,}/g, (n) => String(Number(Number(n).toFixed(3))));
  const [, w, h] = out.match(/viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/) ?? [];
  // On the site a piece's <text> (the hallmark's Pt, 78, 195.08) inherits .landing-root's Inter; a file has no page
  // to inherit from, and without a family it renders in the viewer's default serif.
  const font = /<text[\s>]/.test(out) ? ' font-family="Inter, system-ui, -apple-system, sans-serif"' : '';
  return out.replace(/^<svg /, `<svg xmlns="http://www.w3.org/2000/svg"${w ? ` width="${w}" height="${h}"` : ''}${font} `).replace(/ aria-hidden="true"/, '') + '\n';
}
