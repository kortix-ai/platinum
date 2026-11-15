// Text contrast in the docs that the docs theme owns. axe-core 4.10 on live platinum.dev/docs (2026-11-15):
// every code block failed WCAG 1.4.3 (4.5:1). Fumadocs' default Shiki pair put dark comments at #6a737d on the
// #0e0e11 card (4.0:1) and light keywords at #d73a49 on the #fcfcfd card (4.46:1), up to 84 failing spans on a
// page. And fumadocs-openapi's method labels are Tailwind -600 on light: GET green-600 is 3.2:1. This reads the
// real theme files and the real docs.css, so a theme or token change that drops under 4.5:1 fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const CSS = src('app/docs/(guides)/docs.css');
const CONFIG = src('source.config.ts');

const lum = (hex: string) => {
  const c = hex.replace('#', '').slice(0, 6).match(/../g)!.map((x) => parseInt(x, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const hsl = (h: number, s: number, l: number) => {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
};
/** --color-fd-card in a docs.css block: the code block's own background. */
const card = (block: string) => {
  const m = block.match(/--color-fd-card:\s*hsl\((\d+) (\d+)% (\d+)%\)/);
  assert.ok(m, 'docs.css sets --color-fd-card');
  return hsl(+m[1], +m[2] / 100, +m[3] / 100);
};
const LIGHT_CARD = card(CSS.slice(CSS.indexOf(':root {'), CSS.indexOf('}', CSS.indexOf(':root {'))));
const DARK_CARD = card(CSS.slice(CSS.indexOf('.dark {'), CSS.indexOf('}', CSS.indexOf('.dark {'))));

test('the code card colours are the ones axe measured', () => {
  assert.equal(LIGHT_CARD, '#fcfcfd');
  assert.equal(DARK_CARD, '#0e0e11');
});

test('every text colour of the docs Shiki themes reads 4.5:1 on its code card', async () => {
  // Without a themes option Fumadocs uses github-light / github-dark (fumadocs-core defaultThemes).
  const themes = CONFIG.match(/themes: \{ light: '([a-z-]+)', dark: '([a-z-]+)' \}/) ?? ['', 'github-light', 'github-dark'];
  const replaced = Object.fromEntries([...CONFIG.matchAll(/'([a-z-]+)': \{ '(#[0-9a-f]{6})': '(#[0-9a-f]{6})' \}/g)]
    .map(([, theme, from, to]) => [theme, { [from]: to }]));
  const bad: string[] = [];
  for (const [name, bg] of [[themes[1], LIGHT_CARD], [themes[2], DARK_CARD]] as const) {
    const theme = (await import(`@shikijs/themes/${name}`)).default as {
      colors: Record<string, string>; tokenColors: { scope?: string | string[]; settings: { foreground?: string; background?: string } }[];
    };
    const colours = new Map<string, string>([[theme.colors['editor.foreground'].toLowerCase(), 'editor.foreground']]);
    for (const t of theme.tokenColors) {
      // a token that brings its own background (diff markup, carriage return) is not text on the card
      if (!t.settings.foreground || t.settings.background) continue;
      colours.set(t.settings.foreground.toLowerCase(), [t.scope ?? ''].flat().join(',').slice(0, 50));
    }
    for (const [fg, scope] of colours) {
      const shown = replaced[name]?.[fg] ?? fg;
      const r = contrast(shown, bg);
      if (r < 4.5) bad.push(`${name}: ${shown} on ${bg} is ${r.toFixed(2)}:1 (${scope})`);
    }
  }
  assert.deepEqual(bad, []);
});

test("fumadocs-openapi's method labels read 4.5:1 on the light page", () => {
  const found = new Map([...CSS.matchAll(/\.font-mono\.text-(green|blue|yellow|orange|red)-600\s*\{\s*color:\s*(#[0-9a-f]{6})/g)]
    .map(([, c, hex]) => [c, hex]));
  assert.deepEqual([...found.keys()].sort(), ['blue', 'green', 'orange', 'red', 'yellow'], 'every MethodLabel colour is themed');
  for (const [c, hex] of found) assert.ok(contrast(hex, LIGHT_CARD) >= 4.5, `${c}: ${hex} is ${contrast(hex, LIGHT_CARD).toFixed(2)}:1`);
});
