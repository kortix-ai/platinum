// The pricing comparison (app/_landing/economics.tsx): each competitor row writes its "N×" multiple at the right
// end of its bar. On the longest bar that label sits on the bar's fill, on a short one on the empty track, so it
// must read at WCAG AA (4.5:1, 10px text) on both, in both themes. With --pt-500 it read 4.43:1 on the dark fill
// (axe on prod 2026-11-15, every width up to 800 px: "3.1×" #a4a4ac on #3c3c42).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast, parseLandingTokens } from '../lib/brand-kit';

const WEB = resolve(import.meta.dirname, '..');
const SRC = readFileSync(join(WEB, 'app/_landing/economics.tsx'), 'utf8');
const TOKENS = parseLandingTokens(readFileSync(join(WEB, 'app/_landing/landing.css'), 'utf8'));

/** The var a style picks for a competitor row: the else branch of `r.hero ? … : 'var(--x)'` in that style. */
function rowVar(anchor: RegExp, prop: string): string {
  const at = SRC.search(anchor);
  assert.ok(at > 0, `${anchor} is in economics.tsx`);
  const style = SRC.slice(at, SRC.indexOf('}}', at));
  const m = new RegExp(`${prop}: r\\.hero \\? [^:]+ : 'var\\((--pt-\\d+)\\)'`).exec(style);
  assert.ok(m, `the ${prop} of a competitor row in ${anchor}`);
  return m[1];
}

test('a competitor bar’s multiple reads at 4.5:1 on its fill and on the empty track, in both themes', () => {
  const label = rowVar(/absolute inset-y-0 right-2 flex items-center text-\[10px\]/, 'color');
  const fill = rowVar(/className="h-full" style=\{\{/, 'background');
  const track = /className="pt-econ-bar[^"]*" style=\{\{ background: 'var\((--pt-\d+)\)'/.exec(SRC)?.[1];
  assert.ok(track, 'the bar track colour');
  for (const theme of ['dark', 'light'] as const) {
    const t = TOKENS[theme];
    for (const [where, bg] of [['fill', fill], ['track', track]] as const) {
      const ratio = contrast(t[label], t[bg]);
      assert.ok(ratio >= 4.5, `${theme}: ${label} ${t[label]} on the ${where} ${bg} ${t[bg]} is ${ratio.toFixed(2)}:1`);
    }
  }
});
