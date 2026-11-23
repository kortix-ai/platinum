// components/ui: the Platinum primitives the dashboard moves onto.
// Corner radius is zero, everywhere: buttons, inputs, menus, dialogs, toasts, avatars, badges, checkboxes,
// radios, switches, sliders, progress, tooltips, focus rings. Status is a square, never a round dot.
// These tests read every file under components/ui and fail on any way to round a corner: a Tailwind
// `rounded*` class, a non-zero `border-radius` (any corner, CSS or inline style), `rx`/`ry` on an SVG shape,
// a circle or ellipse element, or a round clip-path. They also pin the stylesheet's own guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DIR = join(WEB, 'components/ui');
const walk = (d: string): string[] =>
  readdirSync(d).flatMap(n => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const files = walk(DIR).filter(f => /\.(tsx?|css)$/.test(f));

/** Comments say things like "never a rounded tile"; only code counts. */
const stripComments = (src: string, css: boolean) =>
  css ? src.replace(/\/\*[\s\S]*?\*\//g, '') : src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

const ZERO = /^(?:0(?:\.0+)?(?:px|rem|em|%)?\s*)+(?:!important)?$/;

/** Every way the file rounds a corner, as "line: snippet". Empty means the file is square. */
function roundings(src: string, css: boolean): string[] {
  const code = stripComments(src, css);
  const hits: string[] = [];
  const at = (i: number, what: string) => hits.push(`${code.slice(0, i).split('\n').length}: ${what}`);
  for (const m of code.matchAll(/border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius\s*:\s*([^;}\n]+)/gi))
    if (!ZERO.test(m[1].trim())) at(m.index!, m[0]);
  for (const m of code.matchAll(/border(?:Top|Bottom|Start|End)?(?:Left|Right|Start|End)?Radius\s*:\s*([^,}\n]+)/g))
    if (!ZERO.test(m[1].trim().replace(/^['"`]|['"`]$/g, ''))) at(m.index!, m[0]);
  for (const m of code.matchAll(/(?<![\w-])rounded(?:-[\w[\]./%-]+)?(?=[\s'"`}:]|$)/g)) at(m.index!, m[0]);
  for (const m of code.matchAll(/\br[xy]\s*[=:]\s*\{?\s*['"]?([\d.]+)/g)) if (Number(m[1]) !== 0) at(m.index!, m[0]);
  for (const m of code.matchAll(/<(circle|ellipse)\b/g)) at(m.index!, m[0]);
  for (const m of code.matchAll(/clip-path\s*:\s*(circle|ellipse)\(|clipPath\s*:\s*['"`](circle|ellipse)\(/g)) at(m.index!, m[0]);
  for (const m of code.matchAll(/stroke-?[lL]inejoin\s*[=:]\s*['"]?round|stroke-?[lL]inecap\s*[=:]\s*['"]?round/g)) at(m.index!, m[0]);
  return hits;
}

test('components/ui exists and holds the primitives and their stylesheet', () => {
  const names = files.map(f => relative(DIR, f));
  assert.ok(names.includes('ui.css'), 'components/ui/ui.css');
  assert.ok(names.filter(n => n.endsWith('.tsx')).length >= 8, `component files: ${names.join(', ')}`);
});

test('no file under components/ui rounds a corner', () => {
  const bad = files.flatMap(f => roundings(readFileSync(f, 'utf8'), f.endsWith('.css')).map(h => `${relative(WEB, f)}:${h}`));
  assert.deepEqual(bad, [], 'corner radius is zero, everywhere');
});

test('the detector catches every form of rounding and passes square code', () => {
  const rounded: Array<[string, boolean]> = [
    ['.a { border-radius: 4px; }', true],
    ['.a { border-top-left-radius: 2px; }', true],
    ['.a { border-radius: 0 0 4px 0; }', true],
    ['.a { border-radius: 50%; }', true],
    ['.a { border-radius: var(--r); }', true],
    ['.a { clip-path: circle(50%); }', true],
    ['<span className="rounded-full" />', false],
    ['<span className="p-2 rounded" />', false],
    ['<span className={cx("x", "rounded-[3px]")} />', false],
    ['<span className="sm:rounded-md" />', false],
    ['<span style={{ borderRadius: 6 }} />', false],
    ["<span style={{ borderTopLeftRadius: '2px' }} />", false],
    ['<rect rx="2" width="4" height="4" />', false],
    ['<rect ry={3} />', false],
    ['<circle cx="4" cy="4" r="3" />', false],
    ['<ellipse cx="4" cy="4" rx="3" ry="2" />', false],
    ['<path strokeLinejoin="round" />', false],
    ['.a { stroke-linecap: round; }', true],
  ];
  for (const [src, css] of rounded) assert.notDeepEqual(roundings(src, css), [], `should flag: ${src}`);
  const square: Array<[string, boolean]> = [
    ['.a { border-radius: 0; } .b { border-radius: 0px !important; } .c { border-radius: 0 0 0 0; }', true],
    ['/* never a rounded tile, border-radius: 8px */ .a { color: red; }', true],
    ['// a rounded corner would break the brand\n<span className="ui-btn" style={{ borderRadius: 0 }} />', false],
    ['<rect rx="0" width="4" height="4" />', false],
    ['<span className="ui-square" />', false],
  ];
  for (const [src, css] of square) assert.deepEqual(roundings(src, css), [], `should pass: ${src}`);
});

test('ui.css squares every primitive and its pseudo-elements, and cuts icon strokes square', () => {
  const css = stripComments(readFileSync(join(DIR, 'ui.css'), 'utf8'), true);
  assert.match(css, /\[class\*='ui-'\],\s*\[class\*='ui-'\]::before,\s*\[class\*='ui-'\]::after\s*\{\s*border-radius:\s*0;\s*\}/);
  assert.match(css, /\[class\*='ui-'\] svg\.lucide\s*\{\s*stroke-linecap:\s*square;\s*stroke-linejoin:\s*miter;\s*\}/);
  // the native range thumb and track draw outside the class guard, so each sets its own zero
  for (const part of ['::-webkit-slider-thumb', '::-moz-range-thumb', '::-webkit-slider-runnable-track', '::-moz-range-track']) {
    const rule = css.match(new RegExp(`\\.ui-slider${part.replace(/[-:]/g, m => `\\${m}`)}\\s*\\{([^}]*)\\}`));
    assert.ok(rule, `.ui-slider${part} rule`);
    assert.match(rule![1], /border-radius:\s*0/, `.ui-slider${part} sets border-radius: 0`);
  }
});

test('status and loader are squares: the loader has three cells and no rotation', () => {
  const css = stripComments(readFileSync(join(DIR, 'ui.css'), 'utf8'), true);
  assert.doesNotMatch(css, /rotate\(|@keyframes\s+\S*spin/, 'no spinning ring');
  const button = readFileSync(join(DIR, 'button.tsx'), 'utf8');
  assert.match(button, /<span \/><span \/><span \/>/, 'Loader renders three cells');
  assert.match(css, /\.ui-square\s*\{[^}]*width:\s*8px;[^}]*height:\s*8px;/);
});
