// One button rule across the dashboard (components/ui/button.tsx, DESIGN_SYSTEM.md): a surface's main action is
// `accent`, everything beside it is secondary or ghost. The solid `primary` variant is the sign-in screen's alone,
// so a stray one (Runners' "Add repositories" was one) reads as a different kind of button on one page.
// node:test like the other web .ts tests (the web tsconfig has no bun types).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const files = [
  ...readdirSync(join(ROOT, 'app/dashboard')).filter((f) => /\.tsx?$/.test(f)).map((f) => join('app/dashboard', f)),
  ...readdirSync(join(ROOT, 'components')).filter((f) => /\.tsx?$/.test(f)).map((f) => join('components', f)),
];
// A literal primary variant: `variant: 'primary'`, `variant="primary"`, or a ternary arm `? 'primary'`.
const PRIMARY = /variant[:=]\s*["']primary["']|\?\s*'primary'\s*:/;

test('no dashboard button uses the primary variant outside the sign-in screen', () => {
  const hits: string[] = [];
  for (const f of files) {
    readFileSync(join(ROOT, f), 'utf8').split('\n').forEach((line, i) => {
      if (!PRIMARY.test(line)) return;
      if (line.includes('pt-login-submit')) return;          // the sign-in screen's submit
      if (line.includes("'aria-pressed'")) return;           // a pressed toggle marks state, not a main action
      hits.push(`${f}:${i + 1} ${line.trim().slice(0, 90)}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('a dialog Cancel beside the main action is secondary', () => {
  const page = readFileSync(join(ROOT, 'app/dashboard/page.tsx'), 'utf8');
  assert.match(page, /variant: 'secondary', disabled: busy, onClick: \(\) => close\(false\) \}, opts\.cancelLabel \|\| 'Cancel'/);
});
