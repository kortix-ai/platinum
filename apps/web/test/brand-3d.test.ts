// /design-system's 3D section. The journey's bands moved into app/_landing/journey/bands.ts so the landing's HUD
// and quote and the design-system page read one source; these tests hold the landing to what it showed before
// the move, and hold every still to the line its name promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ANCHORS, LINES, SCENES, STILLS, fieldOpacity, lineAt, scaleAt, sceneProgress } from '../app/_landing/journey/bands';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');

// The landing's code before the move, verbatim in behaviour (scale-hud.tsx, journey-quote.tsx, journey-noise-bg.tsx).
const OLD_ANCHORS = [0, -1, -9, -10.1, -18, -34.79, -34.79];
function oldScale(p: number) {
  const seg = Math.min(p, 0.999999) * 6; const i = Math.min(5, Math.floor(seg)); const f = seg - i;
  const metres = Math.pow(10, OLD_ANCHORS[i] + (OLD_ANCHORS[i + 1] - OLD_ANCHORS[i]) * f);
  const e = Math.floor(Math.log10(metres));
  return { mant: (metres / Math.pow(10, e)).toFixed(1), exp: e };
}
function oldLine(p: number) {
  const seg = Math.min(p, 0.999999) * 6; const i = Math.min(5, Math.floor(seg)); const f = seg - i;
  return i < 5 ? i : (f < 0.55 ? 5 : 6);
}
const ss = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const oldField = (p: number) => 1 - ss(0.45, 0.52, p) * (1 - ss(0.64, 0.71, p));

test('the shared band data is the landing’s: scale, line and field opacity at 1001 points', () => {
  assert.deepEqual(ANCHORS, OLD_ANCHORS);
  for (let k = 0; k <= 1000; k++) {
    const p = k / 1000;
    assert.deepEqual(scaleAt(p), oldScale(p), `scale at ${p}`);
    assert.equal(lineAt(p), oldLine(p), `line at ${p}`);
    assert.equal(fieldOpacity(p), oldField(p), `field at ${p}`);
  }
  assert.equal(LINES.length, 7);
});

test('the landing reads them from bands.ts, not its own copies', () => {
  assert.match(src('app/_landing/scale-hud.tsx'), /import \{ scaleAt \} from '\.\/journey\/bands'/);
  assert.match(src('app/_landing/journey-quote.tsx'), /import \{ LINES, lineAt \} from '\.\/journey\/bands'/);
  assert.match(src('app/_landing/journey-noise-bg.tsx'), /import \{ fieldOpacity \} from '\.\/journey\/bands'/);
  for (const f of ['app/_landing/scale-hud.tsx', 'app/_landing/journey-quote.tsx', 'app/_landing/journey-noise-bg.tsx']) {
    assert.doesNotMatch(src(f), /const (ANCHORS|LINES) = \[/, f);
  }
});

test('every journey still sits in the band whose line it is named for', () => {
  const expected: Record<string, number> = { platform: 0, 'ion-drive': 1, lattice: 2, atom: 3, quark: 4, foam: 5, cube: 6 };
  for (const st of STILLS) {
    if (st.scene === 'launch') continue;
    assert.equal(lineAt(sceneProgress(st.scene, st.s)), expected[st.id], `${st.id} at s=${st.s} reads "${LINES[lineAt(sceneProgress(st.scene, st.s))]}"`);
  }
  assert.deepEqual(STILLS.map((s) => s.id), [...Object.keys(expected), 'launch']);
});

test('each scene covers its own bands: the satellite two, the rest one, all six in order', () => {
  const covered = SCENES.flatMap((sc) => { const out: number[] = []; for (let b = sc.bands[0]; b <= sc.bands[1]; b++) out.push(b); return out; });
  assert.deepEqual(covered, [0, 1, 2, 3, 4, 5]);
  assert.equal(sceneProgress('satellite', 0), 0);
  assert.equal(sceneProgress('satellite', 1), 2 / 6);
  assert.equal(sceneProgress('planck', 1), 1);
});
