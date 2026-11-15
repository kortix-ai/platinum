// Three WCAG failures axe found on prod docs pages (2026-11-15), each fixed outside the code we render ourselves:
//  1. Every API reference page: the copy-link button beside each parameter (@fumadocs/api-docs, ObjectProperty) is an
//     icon with no accessible name, so a screen reader says only "button", 1 to 27 times a page. patches/ names it.
//  2. Light theme: fumadocs-openapi's method labels (text-<hue>-600) are 2.7-3.5:1 on the docs card and page. docs.css
//     darkens them under .pt-docs-root.
//  3. Dark theme: mermaid's edge labels are #ccc on #585858, 4.43:1. components/mermaid.tsx sets the chip colour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const WEB = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(WEB, p), 'utf8');
const CSS = read('app/docs/(guides)/docs.css').replace(/\/\*[\s\S]*?\*\//g, '');
const AA = 4.5;

function hslHex(h: number, s: number, l: number) {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}
/** A --color-fd-* token of the light (:root) or dark (.dark) block of docs.css, as hex. */
function token(theme: 'light' | 'dark', name: string) {
  const block = theme === 'dark' ? /\n\.dark \{([\s\S]*?)\n\}/.exec(CSS)?.[1] : CSS.slice(0, CSS.indexOf('\n.dark {'));
  const m = new RegExp(`--color-fd-${name}:\\s*hsl\\((\\d+) (\\d+)% (\\d+)%\\)`).exec(block ?? '');
  assert.ok(m, `docs.css ${theme} --color-fd-${name}`);
  return hslHex(+m[1], +m[2], +m[3]);
}

test('the copy-link button patch is registered, names the button, and is what bun installed', () => {
  const pkg = JSON.parse(read('package.json'));
  const file = pkg.patchedDependencies?.['@fumadocs/api-docs@0.0.4'];
  assert.equal(file, 'patches/@fumadocs%2Fapi-docs@0.0.4.patch');
  assert.match(read('bun.lock'), /"patchedDependencies": \{\s*"@fumadocs\/api-docs@0\.0\.4": "patches\/@fumadocs%2Fapi-docs@0\.0\.4\.patch"/);
  const patch = read(file);
  // One file, two added lines: a patch made by `bun patch --commit` also deletes the package's bundled dist/node_modules.
  assert.deepEqual([...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]), ['dist/components/schema/client.js']);
  assert.deepEqual(patch.split('\n').filter((l) => /^[+-][^+-]/.test(l)), ['+\t\t\t\t\ttype: "button",', '+\t\t\t\t\t"aria-label": `Copy link to ${name}`,']);
  const installed = read('node_modules/@fumadocs/api-docs/dist/components/schema/client.js');
  assert.match(installed, /jsx\("button", \{\s*type: "button",\s*"aria-label": `Copy link to \$\{name\}`,\s*className: cn\(buttonVariants\(\{\s*size: "icon-xs"/);
});

test('fumadocs-openapi still colours its method labels with the -600 classes docs.css overrides', () => {
  const label = read('node_modules/fumadocs-openapi/dist/ui/components/method-label.js');
  for (const hue of ['green', 'yellow', 'red', 'blue', 'orange']) assert.match(label, new RegExp(`${hue}: "text-${hue}-600 dark:text-${hue}-400"`));
  assert.match(label, /cva\("font-mono font-medium"/);
});

test('each light method label passes AA on the docs page, the card, and the accent a card hovers to', () => {
  const bgs = { page: token('light', 'background'), card: token('light', 'card'), accent: token('light', 'accent') };
  for (const hue of ['green', 'blue', 'yellow', 'orange', 'red']) {
    const m = new RegExp(`:root:not\\(\\.dark\\) \\.pt-docs-root \\.font-mono\\.text-${hue}-600\\s*\\{\\s*color:\\s*(#[0-9a-f]{6})`).exec(CSS);
    assert.ok(m, `light override for text-${hue}-600`);
    for (const [where, bg] of Object.entries(bgs)) {
      const r = contrast(m[1], bg);
      assert.ok(r >= AA, `${hue} ${m[1]} on the ${where} ${bg}: ${r.toFixed(2)}:1`);
    }
  }
});

test('mermaid edge labels in the dark theme pass AA: #ccc text on the chip the component sets', () => {
  const src = read('components/mermaid.tsx');
  const bg = /const DARK_EDGE_LABEL_BG = '(#[0-9a-f]{6})'/.exec(src)?.[1];
  assert.ok(bg);
  assert.equal(bg, token('dark', 'border'), 'the chip is the dark border token');
  assert.match(src, /resolvedTheme === 'dark' \? \{ themeVariables: \{ edgeLabelBackground: DARK_EDGE_LABEL_BG \} \}/);
  // #ccc on #585858 is what mermaid's dark theme computed on prod (it lightens its label background by 25%).
  assert.ok(contrast('#cccccc', '#585858') < AA, 'the stock chip fails, so the override matters');
  assert.ok(contrast('#cccccc', bg) >= AA, `#ccc on ${bg}: ${contrast('#cccccc', bg).toFixed(2)}:1`);
});
