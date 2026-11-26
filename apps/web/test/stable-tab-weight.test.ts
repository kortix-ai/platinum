// A selected tab, segment or toggle never changes font weight. Bolder glyphs are wider, so "active = font-medium"
// shifted every label after the selected one by a few pixels on each switch (Billing's Overview / Usage / Invoices /
// Limits tabs jumped; reported 2026-11-25). Selection is shown by colour, fill and the underline, never by weight.
//
// This fails on any conditional class where one branch adds a font weight the other branch does not:
//   cond ? 'text-zinc-100 font-medium' : 'text-zinc-500'      ← fails
//   cond ? 'text-zinc-100' : 'text-zinc-500'                   ← fine
//   'font-medium ' + (cond ? 'text-zinc-100' : 'text-zinc-500') ← fine (same weight either way)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..');
const DIRS = ['app/dashboard', 'app/admin', 'components'];
const WEIGHT = /\bfont-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)\b/;
// cond ? '<a>' : '<b>'   (single quotes or backticks, one line)
const TERNARY = /\?\s*(['`])([^'`\n]*)\1\s*:\s*(['`])([^'`\n]*)\3/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|mjs)$/.test(name) ? [p] : [];
  });
}

test('no selected state changes the font weight', () => {
  const hits: string[] = [];
  for (const dir of DIRS) {
    for (const file of files(join(ROOT, dir))) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const m of line.matchAll(TERNARY)) {
          const a = m[2].match(WEIGHT)?.[0] ?? '';
          const b = m[4].match(WEIGHT)?.[0] ?? '';
          // Only class strings: both branches look like Tailwind classes, and exactly one names a weight.
          if (a !== b && (a || b)) hits.push(`${relative(ROOT, file)}:${i + 1}  ${m[0].slice(0, 120)}`);
        }
      });
    }
  }
  assert.deepEqual(hits, [], 'a selected state changes font weight (labels shift on switch):\n' + hits.join('\n'));
});
