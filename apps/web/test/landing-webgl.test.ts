// The landing without WebGL. On 2026-11-14 a browser that could not create a WebGL context (Firefox 142
// headless here; in the field: hardware acceleration off, a blocklisted GPU, a VM without one, a hardened
// browser) got "This page couldn't load" instead of platinum.dev: GrainGradient threw "Paper Shaders: WebGL is
// not supported in this browser" and the journey's THREE.WebGLRenderer threw "Error creating WebGL context",
// both from effects, with no boundary below app/error. These tests hold the guard in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { probeWebGL } from '../app/_landing/webgl-only';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const doc = (getContext: (kind: string) => unknown) => ({ createElement: () => ({ getContext }) }) as unknown as Document;

test('probeWebGL: no context, a throwing canvas, webgl1 only, webgl2 (and the probe context is released)', () => {
  assert.equal(probeWebGL(doc(() => null)), false);
  assert.equal(probeWebGL(doc(() => { throw new Error('blocked'); })), false);
  assert.equal(probeWebGL(doc((k) => (k === 'webgl' ? { getExtension: () => null } : null))), true);
  let lost = 0;
  assert.equal(probeWebGL(doc(() => ({ getExtension: (n: string) => (n === 'WEBGL_lose_context' ? { loseContext: () => { lost++; } } : null) }))), true);
  assert.equal(lost, 1);
});

test('every WebGL component on the landing mounts only inside WebGLOnly', () => {
  const noise = src('app/_landing/journey-noise-bg.tsx');
  assert.match(noise, /<WebGLOnly[\s\S]*fallback=[\s\S]*<GrainGradient[\s\S]*<\/WebGLOnly>/, 'the shader backdrop has a guard and a still');
  assert.match(noise, /GROUNDS\.field/, 'the still is the same violet field');
  assert.match(src('app/_landing/journey-mount.tsx'), /<WebGLOnly><JourneyCanvas \/><\/WebGLOnly>/);
  // The home page serves the classic copy (app/_landing_classic, restored 2026-11-30): the same guards hold there.
  assert.match(src('app/_landing_classic/journey-noise-bg.tsx'), /<WebGLOnly[\s\S]*fallback=[\s\S]*<GrainGradient[\s\S]*<\/WebGLOnly>/);
  assert.match(src('app/_landing_classic/journey-mount.tsx'), /<WebGLOnly><JourneyCanvas \/><\/WebGLOnly>/);
  // The product pictures (art/): the canvas loads on demand, inside the guard, with the picture's still as the fallback.
  assert.match(src('app/_landing_classic/art/stage.tsx'), /import\('\.\/pieces'\), \{ ssr: false \}[\s\S]*<WebGLOnly near=\{NEAR\} fallback=\{<Still [\s\S]*?<Pieces [\s\S]*?<\/WebGLOnly>/);
  // Any other module that pulls in a WebGL library must be unreachable or guarded too.
  const files = (dir: string): string[] => readdirSync(join(WEB, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []);
  const all = [...files('app'), ...files('components')];
  const gl = all.filter((f) => /from ['"](three|@paper-design\/shaders-react|@react-three\/[a-z]+)['"]|import\(['"]@paper-design\/shaders-react['"]\)/.test(src(f)));
  const entry = gl.filter((f) => !f.includes('/journey/') && !f.endsWith('journey-canvas.tsx'));
  assert.deepEqual(entry.sort(), ['app/_landing/hex-3d.tsx', 'app/_landing/journey-noise-bg.tsx', 'app/_landing_classic/art/engine.ts', 'app/_landing_classic/art/scenes.ts', 'app/_landing_classic/hex-3d.tsx', 'app/_landing_classic/journey-noise-bg.tsx'], 'a new WebGL entry point needs WebGLOnly');
  // art/engine.ts and art/scenes.ts reach the page only through that canvas (types aside).
  const reaches = (mod: RegExp) => all.filter((f) => src(f).split('\n').some((l) => mod.test(l) && !/^import type /.test(l))).sort();
  assert.deepEqual(reaches(/from '(\.|\.\/art|\.\.\/art)\/(engine|scenes)'/).filter((f) => f.includes('_landing_classic')), ['app/_landing_classic/art/pieces.tsx']);
  assert.deepEqual(reaches(/from '.*\/pieces'/).filter((f) => f.includes('_landing_classic')), [], 'the canvas is only ever imported dynamically');
  const importsHexMount = all.filter((f) => /hex-3d-mount'/.test(src(f)));
  assert.deepEqual(importsHexMount, [], 'hex-3d is imported nowhere; if it comes back, wrap it in WebGLOnly');
});

test('the 3D blocks have a still for every single piece and every picture, and the single pieces load no 3D code', () => {
  const stills = readdirSync(join(WEB, 'public/landing/art')).sort();
  const products = ['sandboxes', 'volumes', 'browsers', 'runners', 'ai-gateway'];
  assert.deepEqual(stills, [...[...products, 'machines', 'isolated', 'surfaces'].map((x) => `figure-${x}.webp`), ...products.map((x) => `still-${x}.webp`)].sort());
  assert.match(src('app/_landing_classic/art/figure.tsx'), /src=\{`\/landing\/art\/figure-\$\{id\}\.webp`\}/);
  assert.doesNotMatch(src('app/_landing_classic/art/figure.tsx'), /import\(|WebGLOnly/);
});

test('the still follows the light theme like the canvases it stands in for', () => {
  assert.match(src('app/_landing/landing.css'), /\[data-pt-theme='light'\] \.landing-root \.pt-left \.pt-field-still,/);
});
