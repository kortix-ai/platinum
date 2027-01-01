// components/base: the base components, adapted to Platinum by the copy step.
// These tests hold the rules that adaptation enforces, so a later edit cannot bring back what it
// removed: other icon sets, dark: variants (each theme scope sets its own tokens), the library's shadows and offset focus rings,
// raw stacking values, spinning loaders, the old overlay package, and colour tokens that read Tailwind's palette (the light scopes
// invert that ramp, so a palette step turns pastel on white). Square corners are held by test/ui-zero-radius.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DIR = join(WEB, 'components/base');
const walk = (d: string): string[] =>
  readdirSync(d).flatMap(n => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const tsx = walk(DIR).filter(f => /\.tsx?$/.test(f));
const code = (f: string) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

/** Every class-like token in the file that matches `re`, as "file:line: token". */
function hits(re: RegExp, files = tsx): string[] {
  return files.flatMap(f => {
    const src = code(f);
    return [...src.matchAll(re)].map(m => `${relative(WEB, f)}:${src.slice(0, m.index).split('\n').length}: ${m[0]}`);
  });
}

test('components/base holds the full component set', () => {
  const names = tsx.map(f => relative(DIR, f));
  for (const n of ['button.tsx', 'dialog.tsx', 'menu.tsx', 'select.tsx', 'combobox.tsx', 'tooltip.tsx', 'tabs.tsx', 'toast.tsx', 'card.tsx', 'frame.tsx'])
    assert.ok(names.includes(n), n);
  assert.ok(names.length >= 55, `${names.length} files`);
});

test('icons are Phosphor only, no hand-drawn glyphs', () => {
  assert.deepEqual(hits(/lucide/g), []);
  // The one inline SVG is the number field's drag cursor, a pointer image rather than an icon.
  const svgs = hits(/<svg\b/g);
  assert.deepEqual(svgs.map(s => s.split(':')[0]), ['components/base/number-field.tsx'], svgs.join('\n'));
});

test('no dark: variants: the theme scopes set the tokens', () => {
  assert.deepEqual(hits(/(?<=[\s"'`:])(?:not-)?dark:[^\s"'`]+/g), []);
});

test('no library shadows or offset focus rings: focus is the Platinum ring', () => {
  assert.deepEqual(hits(/(?<=[\s"'`:])(?:inset-|drop-)?shadow-(?!none\b)[^\s"'`]+/g), []);
  assert.deepEqual(hits(/ring-offset[^\s"'`]*/g), []);
  // forced-colors:… outlines are the Windows high-contrast fallback, the one outline a focus may draw.
  assert.deepEqual(hits(/(?<![\w-]|forced-colors:)(?<!forced-colors:)(?:focus|focus-visible|focus-within|has-focus-visible):(?:ring|outline)-[^\s"'`]+/g).filter(h => !/forced-colors:/.test(h)), []);
});

test('stacking goes through the layer tokens, never a raw z-index above 20 (in-page layout only)', () => {
  const raw = hits(/(?<=[\s"'`:])-?z-(?:\[\d+\]|\d+)(?=[\s"'`])/g).filter(h => Number(/(\d+)\]?$/.exec(h)![1]) > 20);
  assert.deepEqual(raw, []);
  const css = readFileSync(join(DIR, 'base.css'), 'utf8');
  for (const layer of ['dialog', 'popup', 'tooltip', 'toast']) assert.match(css, new RegExp(`--z-${layer}:\\s*\\d+`), layer);
});

test('no round shape hides in a mask or a data URL', () => {
  assert.deepEqual(hits(/%3Ccircle|%3Cellipse|circle\(|ellipse\(/g), []);
});

test('the loader is three square cells: nothing spins', () => {
  assert.deepEqual(hits(/animate-spin|rotate\(/g), []);
});

test('no old overlay package inside components/base', () => {
  assert.deepEqual(hits(/@radix-ui/g), []);
});

test('colour tokens resolve on the element onto Platinum --ui-* tokens', () => {
  const css = readFileSync(join(DIR, 'base.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const theme = /@theme inline\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(theme, '@theme inline block');
  const colors = [...theme![1].matchAll(/--color-([\w-]+):\s*([^;]+);/g)];
  assert.ok(colors.length >= 30, `${colors.length} colour tokens`);
  for (const [, name, value] of colors) assert.match(value.trim(), /^var\(--ui-[a-z-]+\)$/, `--color-${name}: ${value}`);
  assert.doesNotMatch(theme![1], /--color-(?:red|blue|emerald|green|amber|yellow|zinc|neutral|gray|black|white)-?\d*\)/);
  // A raw read of a colour token freezes on its :root value in a light scope.
  assert.deepEqual(hits(/var\(--(?:color-)?(?:background|foreground|card|popover|primary|secondary|muted|accent|border|input|ring|destructive|info|success|warning)\b[^)]*\)/g), []);
});

test('the app imports no old overlay package: overlays and controls go through components/base', () => {
  const roots = ['app', 'components', 'lib'].map(d => join(WEB, d));
  const files = roots.flatMap(walk).filter(f => /\.(tsx?|mjs)$/.test(f));
  assert.deepEqual(hits(/from ['"]@radix-ui\/[^'"]+['"]/g, files), []);
  const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(d => d.startsWith('@radix-ui/'));
  assert.deepEqual(deps, []);
});

test('pressing a control never moves or scales it: no active translate or scale anywhere', () => {
  const css = ['app', 'components'].flatMap(d => walk(join(WEB, d))).filter(f => f.endsWith('.css'));
  const app = ['app', 'components'].flatMap(d => walk(join(WEB, d))).filter(f => /\.tsx?$/.test(f));
  const inClasses = hits(/\bactive:[\w:-]*(?:translate|scale)[\w[\].-]*/g, app);
  const inCss = hits(/:active[^{}]*\{[^}]*\b(?:translate[XYZ]?|scale[XYZ]?)\s*\(/g, css);
  assert.deepEqual([...inClasses, ...inCss], []);
});
