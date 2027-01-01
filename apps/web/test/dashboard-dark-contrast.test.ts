// The signed-in dashboard in dark. Tailwind's stock zinc-500 (#71717b) is 4.1:1 on the #0a0a0c page and zinc-600
// (#52525c) 2.6:1, and the dashboard sets ~445 muted text runs in them: every tab failed WCAG AA (axe 4.x over a local
// build with mocked API answers, 2026-11-15: region and id cells, "created … · never used", empty-state lines, section
// labels, the sidebar email). globals.css re-declares the two steps under html.pt-dash-dark, which the SPA sets only
// while signed in and dark, the same way the light ramp works under .pt-light / html.pt-boot-light.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const WEB = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(WEB, p), 'utf8');
const CSS = read('app/globals.css');
const PAGE = read('app/dashboard/page.tsx');

const STOCK = { '500': '#71717b', '600': '#52525c' }; // what the browser resolved on prod
const PAGE_BG = '#0a0a0c';
const SURFACES = [PAGE_BG, '#09090b', '#18181b']; // the page, the sidebar, a zinc-900 card

const block = (selector: string) => {
  const at = CSS.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `${selector} is declared`);
  return CSS.slice(at, CSS.indexOf('}', at));
};
const step = (body: string, n: string) => /#[0-9a-f]{6}/i.exec(new RegExp(`--color-zinc-${n}:\\s*(#[0-9a-f]{6})`, 'i').exec(body)?.[1] ?? '')?.[0];

test('the dark ramp lifts zinc-500 and zinc-600 to AA on the page, the sidebar and a zinc-900 card', () => {
  const body = block('html.pt-dash-dark');
  const z5 = step(body, '500'), z6 = step(body, '600');
  assert.ok(z5 && z6, 'both steps are re-declared');
  for (const bg of SURFACES) {
    for (const [n, c] of [['500', z5], ['600', z6]] as const) {
      const r = contrast(c, bg);
      assert.ok(r >= 4.5, `zinc-${n} ${c} on ${bg} is ${r.toFixed(2)}:1`);
    }
  }
  // the muting order survives: 600 never reads brighter than 500
  assert.ok(contrast(z6, PAGE_BG) <= contrast(z5, PAGE_BG));
  // and the stock values it replaces fail on the page
  assert.ok(contrast(STOCK['500'], PAGE_BG) < 4.5 && contrast(STOCK['600'], PAGE_BG) < 3);
});

test('the muted badge follows the ramp in dark', () => {
  const m = /html\.pt-dash-dark \.b-mut \{ color: (#[0-9a-f]{6}); \}/i.exec(CSS);
  assert.ok(m, 'html.pt-dash-dark .b-mut is set');
  assert.ok(contrast(m[1], PAGE_BG) >= 4.5);
});

test('the SPA sets pt-dash-dark only while signed in and dark, and drops it on unmount', () => {
  assert.ok(PAGE.includes("const dashDark = resolvedTheme !== 'light' && sessionAuthed === true;"));
  assert.ok(PAGE.includes("document.documentElement.classList.toggle('pt-dash-dark', dashDark);"));
  assert.ok(PAGE.includes("document.documentElement.classList.remove('pt-boot-light', 'pt-dash-dark');"));
});

test('the light table header passes on its #f4f4f5 band', () => {
  const m = /\.pt-light th \{\s*color: (#[0-9a-f]{6});/i.exec(CSS);
  assert.ok(m);
  assert.ok(contrast(m[1], '#f4f4f5') >= 4.5, `${m[1]} on #f4f4f5 is ${contrast(m[1], '#f4f4f5').toFixed(2)}:1`);
});

test('the avatar is an image with a name, and a member role picker says whose role it is', () => {
  assert.match(read('app/dashboard/Avatar.tsx'), /role="img"\s*aria-label=\{label\}/);
  assert.match(read('app/dashboard/OrganizationTab.tsx'), /value=\{m\.role\}[\s\S]{0,120}aria-label=\{`Role of \$\{m\.user\?\.name \|\| m\.user\?\.email \|\| 'member'\}`\}/);
});

test('the crash panel label passes on its #0a0a0a panel', () => {
  const m = /textTransform: 'uppercase',\s*color: '(#[0-9a-f]{6})'/i.exec(read('components/panel-error.tsx'));
  assert.ok(m);
  assert.ok(contrast(m[1], '#0a0a0a') >= 4.5);
});
