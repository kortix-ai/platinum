// Docs code blocks failed WCAG AA on prod (axe, 2026-11-16): Fumadocs highlights them with Shiki's github-light and
// github-dark, and three of their token colours are too faint on the docs card (--color-fd-card):
//   light keywords (const, await, import)  #d73a49  4.46:1   ~1,200 spans
//   light variables / parameters           #e36209  3.40:1     ~160 spans
//   dark comments                          #6a737d  4.00:1     ~180 spans
// source.config.ts swaps them through Shiki's colorReplacements. These tests read the card colours out of docs.css,
// check every token colour either theme can paint, and run Fumadocs' own rehypeCode with the config so the option is
// proven to reach the rendered spans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { toHtml } from 'hast-util-to-html';
import { rehypeCode } from 'fumadocs-core/mdx-plugins';
import githubLight from '@shikijs/themes/github-light';
import githubDark from '@shikijs/themes/github-dark';
import config from '../source.config';
import { contrast } from '../lib/brand-kit';

const WEB = resolve(import.meta.dirname, '..');
const CSS = readFileSync(join(WEB, 'app/docs/(guides)/docs.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const AA = 4.5;

function hslHex(h: number, s: number, l: number) {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}
/** The code block background: --color-fd-card of the light (:root) or dark (.dark) block of docs.css. */
function card(theme: 'light' | 'dark') {
  const block = theme === 'dark' ? /\n\.dark \{([\s\S]*?)\n\}/.exec(CSS)?.[1] : CSS.slice(0, CSS.indexOf('\n.dark {'));
  const m = /--color-fd-card:\s*hsl\((\d+) (\d+)% (\d+)%\)/.exec(block ?? '');
  assert.ok(m, `docs.css ${theme} --color-fd-card`);
  return hslHex(+m[1], +m[2], +m[3]);
}

const options = (config as { mdxOptions?: { rehypeCodeOptions?: { colorReplacements?: Record<string, Record<string, string>> } } })
  .mdxOptions?.rehypeCodeOptions;
const replacements = options?.colorReplacements ?? {};
const THEMES = [
  { theme: githubLight, bg: card('light'), mode: 'light' },
  { theme: githubDark, bg: card('dark'), mode: 'dark' },
] as const;

test('the docs code card colours are the ones axe measured on prod', () => {
  assert.equal(card('light'), '#fcfcfd');
  assert.equal(card('dark'), '#0e0e11');
});

test('every token colour of github-light and github-dark passes AA on the docs card after the replacements', () => {
  const failing: string[] = [];
  for (const { theme, bg } of THEMES) {
    const map = replacements[theme.name!] ?? {};
    for (const key of Object.keys(map)) assert.equal(key, key.toLowerCase(), 'Shiki looks replacements up by lowercase hex');
    const colours = new Set<string>([String(theme.fg ?? theme.colors?.['editor.foreground']).toLowerCase()]);
    for (const rule of theme.tokenColors ?? theme.settings ?? []) {
      const fg = rule.settings?.foreground;
      // A rule with its own background (carriage-return, markup.ignored) is read against that, not the card.
      if (fg && !rule.settings?.background) colours.add(fg.toLowerCase().slice(0, 7));
    }
    for (const c of colours) {
      const shown = map[c] ?? c;
      const ratio = contrast(shown, bg);
      if (ratio < AA) failing.push(`${theme.name} ${c}${shown === c ? '' : ` → ${shown}`} ${ratio.toFixed(2)}:1 on ${bg}`);
    }
  }
  assert.deepEqual(failing, []);
});

test('the replacements are the only change: nothing that already passed is recoloured', () => {
  for (const { theme, bg } of THEMES) {
    for (const from of Object.keys(replacements[theme.name!] ?? {})) {
      assert.ok(contrast(from, bg) < AA, `${theme.name} ${from} already passes; leave it to the theme`);
    }
  }
});

test("Fumadocs' rehypeCode, with the docs config, paints a code block in passing colours only", async () => {
  const md = [
    '```ts',
    '// fork the sandbox, then wait for it',
    'export async function fork(id: string) {',
    '  const sbx = await client.sandboxes.get(id);',
    '  return sbx.fork({ waitForRunning: true });',
    '}',
    '```',
    '',
    '```python',
    'sbx = client.sandboxes.create(template="pt-base", ram_mb=512)',
    '```',
  ].join('\n');
  const tree = await unified().use(remarkParse).use(remarkRehype).use(rehypeCode, options).run(unified().use(remarkParse).parse(md));
  const html = toHtml(tree as never);
  const pairs = [...html.matchAll(/--shiki-light:(#[0-9a-fA-F]{6});--shiki-dark:(#[0-9a-fA-F]{6})/g)];
  assert.ok(pairs.length >= 10, `highlighted spans: ${pairs.length}`);
  const light = new Set(pairs.map((m) => m[1].toLowerCase()));
  const dark = new Set(pairs.map((m) => m[2].toLowerCase()));
  // The snippets carry a keyword, a comment and Python keyword arguments, so each replacement is exercised.
  for (const c of ['#cf222e', '#953800']) assert.ok(light.has(c), `light ${c} in ${[...light]}`);
  assert.ok(dark.has('#8b949e'), `dark #8b949e in ${[...dark]}`);
  for (const c of light) assert.ok(contrast(c, card('light')) >= AA, `light ${c} ${contrast(c, card('light')).toFixed(2)}:1`);
  for (const c of dark) assert.ok(contrast(c, card('dark')) >= AA, `dark ${c} ${contrast(c, card('dark')).toFixed(2)}:1`);
});
