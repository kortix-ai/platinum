// Cold Chrome art: the renderers every page of the direction shares (plates,
// covers, applications, merch prints) and the post list for the log.

import type { Render } from './metal-canvas';
import { fam } from './metal-canvas';
import { COBALT, INFRARED, INK, LUMEN, brushed, chromeLattice, fleet, ingot, liquid, scan, spinDisc } from './metal';
import { markPathAt } from '../../_kit/wordmark-geometry.mjs';

export const MONO = () => fam('--font-geist-mono', 'ui-monospace, monospace');
export const SANS = () => fam('--font-geist', 'ui-sans-serif, sans-serif');
type LS = CanvasRenderingContext2D & { letterSpacing: string };
const ls = (c: CanvasRenderingContext2D, v: number) => { (c as LS).letterSpacing = `${v}px`; };

// ── plates ─────────────────────────────────────────────────────────────────

export const rLiquid = (accent: string, light = false, seed = 7): Render => (c, w, h) => liquid(c, w, h, seed, accent, { light });
export const rIngot = (accent: string, light = true, serial?: string, scale?: number): Render => (c, w, h) => ingot(c, w, h, { accent, light, mono: MONO(), serial, scale });
export const rLattice = (accent: string, light = false): Render => (c, w, h, t) => chromeLattice(c, w, h, t, accent, light);
export const rDisc = (accent: string, seed = 3): Render => (c, w, h) => spinDisc(c, w, h, seed, accent);
export const rFleet = (accent: string): Render => (c, w, h, t) => fleet(c, w, h, t, accent);
export const rScan = (accent: string): Render => (c, w, h, t) => scan(c, w, h, t, accent);
export const rBrushed = (seed = 31, dark = false): Render => (c, w, h) => brushed(c, 0, 0, w, h, dark ? { seed, tone: 0.2, contrast: 0.08 } : { seed, tone: 0.9, contrast: 0.06, light: 0.7 });

/** The stamped square: the mark embossed into brushed platinum. */
export const rStamp: Render = (c, w, h) => {
  brushed(c, 0, 0, w, h, { seed: 21, tone: 0.84, contrast: 0.12 });
  const m = Math.min(w, h) * 0.42, x = (w - m) / 2, y = (h - m) / 2;
  emboss(c, x, y, m, 22);
};

function emboss(c: CanvasRenderingContext2D, x: number, y: number, m: number, seed: number) {
  const p = new Path2D(markPathAt(x, y, m));
  c.save(); c.translate(1.4, 1.4); c.fillStyle = 'rgba(255,255,255,.8)'; c.fill(p, 'evenodd'); c.restore();
  c.save(); c.translate(-1.1, -1.1); c.fillStyle = 'rgba(0,0,0,.55)'; c.fill(p, 'evenodd'); c.restore();
  c.save(); c.clip(p, 'evenodd'); brushed(c, x, y, m, m, { seed, tone: 0.62, contrast: 0.1, light: 0.4 }); c.restore();
}

// ── covers: a plate, a light title, a spec line ────────────────────────────

export type Post = { slug: string; title: string; tag: string; date: string; from: string; plate: Render; light?: boolean; accent: string; dek: string };

export function coverRender(cv: Pick<Post, 'title' | 'tag' | 'date' | 'plate' | 'light' | 'accent'>): Render {
  return (c, w, h, t) => {
    cv.plate(c, w, h, t);
    const u = w / 100;
    const fg = cv.light ? INK : '#f1f1f2';
    if (!cv.light) {
      const g = c.createLinearGradient(0, h * 0.35, 0, h);
      g.addColorStop(0, 'rgba(14,15,17,0)'); g.addColorStop(1, 'rgba(14,15,17,.88)');
      c.fillStyle = g; c.fillRect(0, 0, w, h);
    }
    c.fillStyle = fg;
    c.font = `500 ${1.5 * u}px ${MONO()}`; ls(c, 0.15 * u);
    c.textBaseline = 'top'; c.textAlign = 'left';
    c.fillText(`PLATINUM / ${cv.tag.toUpperCase()}`, 4 * u, 4 * u);
    c.textAlign = 'right'; c.fillText(cv.date.toUpperCase(), w - 4 * u, 4 * u);
    c.textAlign = 'left'; c.textBaseline = 'alphabetic';
    c.font = `300 ${5.6 * u}px ${SANS()}`; ls(c, -0.25 * u);
    const lines: string[] = [];
    let line = '';
    for (const wd of cv.title.split(' ')) {
      const next = line ? `${line} ${wd}` : wd;
      if (c.measureText(next).width > w * 0.64 && line) { lines.push(line); line = wd; } else line = next;
    }
    lines.push(line);
    lines.forEach((l, i) => c.fillText(l, 4 * u, h - 4 * u - (lines.length - 1 - i) * 6 * u));
    c.fillStyle = cv.accent; c.fillRect(w - 6 * u, h - 6 * u, 2 * u, 2 * u);
    ls(c, 0);
  };
}

export const POSTS: Post[] = [
  { slug: 'inference-ledger', title: 'Every inference request, recorded', tag: 'Inference', date: 'Oct 21, 2026', from: '#1844', plate: rScan(COBALT), accent: COBALT, dek: 'Metrics for every request and capacity-first routing for our own GPUs.' },
  { slug: 'standard-price', title: 'The standard price, all hours, zero retention', tag: 'Inference', date: 'Oct 20, 2026', from: '#1839', plate: rLiquid(COBALT, false, 19), accent: COBALT, dek: 'One per-token price per model, every hour of the day, with no data retained.' },
  { slug: 'aborted-streams', title: 'Billing a stream the caller walked away from', tag: 'Inference', date: 'Oct 19, 2026', from: '#1843', plate: rDisc(COBALT, 8), accent: COBALT, dek: 'Inference is billed like every meter, including streams that never finished.' },
  { slug: 'volumes-merge', title: 'Volumes that merge per file', tag: 'Volumes', date: 'Oct 18, 2026', from: '#1268', plate: rLattice(COBALT, true), light: true, accent: COBALT, dek: 'One volume type with commit and pull, and the last writer wins file by file.' },
  { slug: 'bound-secret', title: 'A secret bound to one sandbox', tag: 'Security', date: 'Oct 16, 2026', from: '#1640', plate: rIngot(INFRARED, true, 'SBX-SECRET', 0.8), light: true, accent: INFRARED, dek: 'A secret bound to a running sandbox is trusted by the commands it runs, and nothing else.' },
  { slug: 'snapshot-fork', title: 'Snapshot & fork', tag: 'Sandboxes', date: 'Oct 14, 2026', from: 'docs', plate: rFleet(COBALT), accent: COBALT, dek: 'Freeze one sandbox and fork it into a hundred identical runs.' },
  { slug: 'cold-start', title: 'Cold start in 400 ms', tag: 'Engineering', date: 'Oct 10, 2026', from: 'docs', plate: rDisc(LUMEN), accent: LUMEN, dek: 'From create to running, a full microVM with its own kernel.' },
  { slug: 'fenced-mount', title: 'Hosts that fence a stranded mount', tag: 'Infrastructure', date: 'Oct 08, 2026', from: '#1641', plate: rLiquid(COBALT), accent: COBALT, dek: 'A host stranded by two restores fences its old data mount instead of retrying forever.' },
  { slug: 'terminal-keys', title: 'Keystrokes that reach the shell the instant it opens', tag: 'Sandboxes', date: 'Oct 06, 2026', from: '#1639', plate: rScan(COBALT), accent: COBALT, dek: 'And a large paste arrives whole.' },
  { slug: 'allowlists', title: 'Domain allowlists on hosts with no input chain', tag: 'Security', date: 'Oct 05, 2026', from: '#1629', plate: rIngot(INFRARED, false, 'EGRESS-01', 0.8), accent: INFRARED, dek: 'Egress allowlists and cell storage start on every host shape.' },
];

// ── applications ───────────────────────────────────────────────────────────

export const rPoster: Render = (c, w, h) => {
  liquid(c, w, h, 12, COBALT);
  const u = w / 100;
  c.fillStyle = '#f1f1f2';
  c.font = `200 ${30 * u}px ${SANS()}`; ls(c, -1.6 * u);
  c.fillText('400', 6 * u, h - 22 * u);
  const w400 = c.measureText('400').width;
  c.font = `300 ${7 * u}px ${SANS()}`; ls(c, -0.2 * u);
  c.fillText('ms', 6 * u + w400 + 2 * u, h - 22 * u);
  c.font = `400 ${2.4 * u}px ${MONO()}`; ls(c, 0.2 * u);
  c.fillText('COLD START · EVERY SANDBOX · EVERY TIME', 6 * u, h - 13 * u);
  c.fillText('PLATINUM.DEV', 6 * u, h - 6 * u);
  c.textAlign = 'right'; c.fillText('PT 999.5', w - 6 * u, h - 6 * u); c.textAlign = 'left';
  c.fillStyle = COBALT; c.fillRect(w - 9 * u, 6 * u, 3 * u, 3 * u);
  ls(c, 0);
};

export const rSocial: Render = (c, w, h) => {
  brushed(c, 0, 0, w, h, { seed: 41, tone: 0.9, contrast: 0.07, light: 0.75 });
  c.save(); c.translate(w * 0.5, 0); ingot(c, w * 0.5, h, { accent: COBALT, light: true, mono: MONO(), scale: 0.95 }); c.restore();
  const u = w / 100;
  c.fillStyle = INK;
  c.fill(new Path2D(markPathAt(5 * u, 6 * u, 2.6 * u)), 'evenodd');
  c.font = `300 ${6 * u}px ${SANS()}`; ls(c, -0.25 * u);
  ['The sandbox cloud', 'for AI agents.'].forEach((l, i) => c.fillText(l, 5 * u, h * 0.52 + i * 6.6 * u));
  c.font = `400 ${1.6 * u}px ${MONO()}`; ls(c, 0.15 * u);
  c.fillText('PLATINUM.DEV · BOOT 400 MS · BILLED PER SECOND', 5 * u, h - 6 * u);
  ls(c, 0);
};

export const rCardFront: Render = (c, w, h) => {
  brushed(c, 0, 0, w, h, { seed: 51, tone: 0.86, contrast: 0.1 });
  const m = h * 0.26;
  emboss(c, (w - m) / 2, (h - m) / 2, m, 52);
};

// ── merch prints: drawn on transparent so they sit on any garment colour ───

/** Tee back: the hallmark ingot over a spec block. */
export const rPrintIngot: Render = (c, w, h) => {
  c.clearRect(0, 0, w, h);
  const u = w / 100;
  c.save(); c.beginPath(); c.rect(0, 0, w, h * 0.62); c.clip();
  ingot(c, w, h * 0.62, { accent: COBALT, mono: MONO(), serial: 'SBX-0001', scale: 1.15 });
  c.restore();
  c.fillStyle = '#e9e9ea';
  c.font = `250 ${10 * u}px ${SANS()}`; ls(c, -0.45 * u);
  c.fillText('Isolation, cast.', 4 * u, h * 0.75);
  c.font = `400 ${2.7 * u}px ${MONO()}`; ls(c, 0.3 * u);
  ['ONE MICROVM PER AGENT', 'BOOT 0.400 S · BILLED PER SECOND', 'PLATINUM · SANDBOX CLOUD'].forEach((l, i) => c.fillText(l, 4 * u, h * 0.83 + i * 4.8 * u));
  ls(c, 0);
};

/** Hoodie back: the chrome lattice, its scale, the hallmark line. */
export const rPrintLattice: Render = (c, w, h, t) => {
  chromeLattice(c, w, h * 0.78, t, COBALT);
  const u = w / 100;
  c.fillStyle = INK; c.fillRect(0, h * 0.78, w, h * 0.22);
  c.fillStyle = '#e9e9ea';
  c.font = `400 ${3 * u}px ${MONO()}`; ls(c, 0.5 * u);
  c.textAlign = 'center';
  c.fillText('PT · FCC · A = 3.92 Å · 999.5', w / 2, h * 0.86);
  c.font = `250 ${7 * u}px ${SANS()}`; ls(c, -0.2 * u);
  c.fillText('The sandbox cloud', w / 2, h * 0.95);
  c.textAlign = 'left'; ls(c, 0);
};

/** Poster tee: the spin-polished disc with the boot readout. */
export const rPrintDisc: Render = (c, w, h) => {
  spinDisc(c, w, h * 0.72, 5, LUMEN);
  const u = w / 100;
  c.fillStyle = INK; c.fillRect(0, h * 0.72, w, h * 0.28);
  c.fillStyle = '#e9e9ea';
  c.font = `200 ${18 * u}px ${SANS()}`; ls(c, -0.9 * u);
  c.textAlign = 'center';
  c.fillText('0.400 s', w / 2, h * 0.9);
  c.font = `400 ${2.6 * u}px ${MONO()}`; ls(c, 0.4 * u);
  c.fillText('COLD START · PLATINUM', w / 2, h * 0.97);
  c.textAlign = 'left'; ls(c, 0);
};
