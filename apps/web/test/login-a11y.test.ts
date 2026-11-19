// The sign-in screen (app/dashboard/page.tsx Login + ForgotPassword), the one page every account passes through. On
// prod (2026-11-15, axe 4.x, 1440 px and 390 px) the password box had no accessible name: its <label> was not tied to
// it and sign-in gives it no placeholder, so a screen reader read "secure edit text". The labels, the inactive tab,
// "Forgot password?", "New here?" and the lede were zinc-500 on the #09090b card (4.12:1), the "or" rule zinc-600 (2.57:1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const PAGE = readFileSync(join(resolve(import.meta.dirname, '..'), 'app/dashboard/page.tsx'), 'utf8');
const SCREEN = PAGE.slice(PAGE.indexOf('function Login('), PAGE.indexOf('// ── sidebar ──', PAGE.indexOf('function ForgotPassword(')));
const FORGOT = SCREEN.slice(SCREEN.indexOf('function ForgotPassword('));

// Tailwind v4 zinc, as the browser resolves it (axe read #71717b for zinc-500 and #52525c for zinc-600 on prod).
const ZINC: Record<string, string> = {
  '100': '#f4f4f5', '200': '#e4e4e7', '300': '#d4d4d8', '400': '#9f9fa9', '500': '#71717b', '600': '#52525c',
};
const CARD = '#09090b'; // the frame's bg-zinc-950/60 over the dark page, as axe measured it

test('the screen is the one measured: a zinc-950/60 frame, always dark', () => {
  assert.ok(SCREEN.length > 5000 && FORGOT.length > 1000, 'Login and ForgotPassword found');
  assert.match(SCREEN, /className: 'w-full max-w-md frame bg-zinc-950\/60 p-6'/);
  assert.ok(PAGE.includes('The light theme is scoped to the authed app; the sign-in screen'), 'the sign-in screen stays dark');
});

test('every sign-in field is named by its label', () => {
  assert.ok(PAGE.includes("const fieldId = (label) => 'pt-login-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-');"), 'fieldId derives the id from the label');
  const fld = SCREEN.slice(SCREEN.indexOf('const fld = '), SCREEN.indexOf("opts.reveal && h('button'"));
  assert.match(fld, /h\('label', \{ htmlFor: fieldId\(label\),/);
  assert.match(fld, /h\('input', \{\s*id: fieldId\(label\),/);
  // the reset step's own label and input, and the request step's lone email box
  // (literal ids: test/forgot-password.test.mjs renders ForgotPassword cut out of the page, without fieldId)
  assert.match(FORGOT, /h\('label', \{ htmlFor: 'pt-reset-new-password',[^\n]*'New password'\),\s*h\('input', \{\s*id: 'pt-reset-new-password',/);
  assert.match(FORGOT, /type: 'email',[\s\S]{0,200}'aria-label': 'Email'/);
  // no other bare <label> or <input> on the screen
  assert.equal((SCREEN.match(/h\('label', \{/g) ?? []).length, 2);
  assert.equal((SCREEN.match(/h\('input', \{/g) ?? []).length, 3);
  const ids = ['Email', 'Password', 'Confirm password', 'First name', 'Last name'].map((l) => 'pt-login-' + l.toLowerCase().replace(/[^a-z0-9]+/g, '-')).concat('pt-reset-new-password');
  assert.equal(new Set(ids).size, ids.length, 'one id per field');
});

test('every zinc text colour on the sign-in screen passes AA on the card', () => {
  // Skip hover states (hover:text-zinc-300 is brighter still) and the show-password eye, an icon held to 3:1.
  const lines = SCREEN.split('\n').filter((l) => !/absolute right-0 top-0 h-full px-3/.test(l));
  const greys = new Set<string>();
  for (const l of lines) for (const m of l.matchAll(/(?<![:\w-])text-zinc-(\d00)\b/g)) greys.add(m[1]);
  assert.ok(greys.has('400'), 'the muted grey is zinc-400');
  for (const g of greys) {
    assert.ok(ZINC[g], `zinc-${g} has a measured value`);
    const r = contrast(ZINC[g], CARD);
    assert.ok(r >= 4.5, `text-zinc-${g} on ${CARD} is ${r.toFixed(2)}:1`);
  }
  assert.ok(contrast(ZINC['500'], CARD) < 4.5 && contrast(ZINC['600'], CARD) < 3, 'the greys it replaced fail');
});
