// The sign-in screen (app/dashboard/page.tsx Login + ForgotPassword), the one page every account passes through. On
// prod (2026-11-15, axe 4.x, 1440 px and 390 px) the password box had no accessible name: its <label> was not tied to
// it and sign-in gives it no placeholder, so a screen reader read "secure edit text". The labels, the inactive tab,
// "Forgot password?", "New here?" and the lede were zinc-500 on the #09090b card (4.12:1), the "or" rule zinc-600 (2.57:1).
//
// 2026-11-23 redesign: the form side moved onto the components/ui primitives (Field, Input, Button) and its own
// stylesheet, app/dashboard/login.css, with no card. Text colours are now the --ui-* tokens, pinned to the dark set on
// .pt-login, so the checks below read the tokens instead of Tailwind zinc classes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const WEB = resolve(import.meta.dirname, '..');
const PAGE = readFileSync(join(WEB, 'app/dashboard/page.tsx'), 'utf8');
const CSS = readFileSync(join(WEB, 'app/dashboard/login.css'), 'utf8');
const FIELD = readFileSync(join(WEB, 'components/ui/field.tsx'), 'utf8');
const SCREEN = PAGE.slice(PAGE.indexOf('function Login('), PAGE.indexOf('// ── sidebar ──', PAGE.indexOf('function ForgotPassword(')));
const FORGOT = SCREEN.slice(SCREEN.indexOf('function ForgotPassword('));

// The dark token set pinned on the sign-in screen itself (the first .pt-login block of login.css).
const TOKENS: Record<string, string> = {};
for (const m of CSS.slice(CSS.indexOf('.pt-login {'), CSS.indexOf('}', CSS.indexOf('.pt-login {'))).matchAll(/--ui-([\w-]+):\s*(#[0-9a-f]{6})/gi)) {
  TOKENS[m[1]] = m[2].toLowerCase();
}

test('the screen is dark-only: its stylesheet pins the dark --ui-* tokens on .pt-login', () => {
  assert.ok(SCREEN.length > 5000 && FORGOT.length > 1000, 'Login and ForgotPassword found');
  assert.ok(PAGE.includes("import './login.css';"), 'page.tsx loads the form stylesheet');
  assert.ok(PAGE.includes('The light theme is scoped to the authed app; the sign-in screen'), 'the sign-in screen stays dark');
  // html.pt-boot-light is on while the session probe runs; without the pin the form would take the light tokens.
  assert.equal(TOKENS.page, '#0a0a0c');
  assert.equal(TOKENS.head, '#f4f4f7');
  assert.equal(TOKENS.accent, '#a78bfa');
});

test('every sign-in field is named by its label', () => {
  assert.ok(PAGE.includes("const fieldId = (label) => 'pt-login-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-');"), 'fieldId derives the id from the label');
  const fld = SCREEN.slice(SCREEN.indexOf('const fld = '), SCREEN.indexOf('const pwMismatch'));
  assert.match(fld, /h\(UiField, \{ id: fieldId\(label\), label,/);
  // Field puts that id on the control and points its label at it
  assert.match(FIELD, /<Label htmlFor=\{id\}>/);
  // …through the base Label (components/base/label.tsx): a <label> with the .ui-label look
  const LABEL = readFileSync(new URL('../components/base/label.tsx', import.meta.url), 'utf8');
  assert.match(LABEL, /defaultTagName: "label"/);
  assert.match(LABEL, /className: cn\(\s*"ui-label",/);
  assert.match(FIELD, /cloneElement\(children, \{ id, 'aria-describedby': describedBy, 'aria-invalid'/);
  // the show-password toggle is a named button
  assert.match(fld, /'aria-label': showPw \? 'Hide password' : 'Show password',/);
  // the reset screen's own labels and inputs (literal ids: test/forgot-password.test.mjs renders ForgotPassword cut
  // out of the page, without fieldId or the components)
  assert.match(FORGOT, /h\('label', \{ htmlFor: 'pt-reset-email',[^\n]*'Email'\),\s*h\('input', \{\s*id: 'pt-reset-email',/);
  assert.match(FORGOT, /h\('label', \{ htmlFor: 'pt-reset-new-password',[^\n]*'New password'\),\s*h\('input', \{\s*id: 'pt-reset-new-password',/);
  // no other bare <label> or <input> on the screen
  assert.equal((SCREEN.match(/h\('label', \{/g) ?? []).length, 2);
  assert.equal((SCREEN.match(/h\('input', \{/g) ?? []).length, 2);
  const ids = ['Email', 'Password', 'Confirm password', 'First name', 'Last name'].map((l) => 'pt-login-' + l.toLowerCase().replace(/[^a-z0-9]+/g, '-')).concat('pt-reset-email', 'pt-reset-new-password');
  assert.equal(new Set(ids).size, ids.length, 'one id per field');
});

test('every text colour on the sign-in screen passes AA on the page and on a note', () => {
  for (const t of ['head', 'body', 'muted', 'danger', 'accent']) {
    assert.ok(TOKENS[t], `--ui-${t} is pinned`);
    for (const ground of [TOKENS.page, TOKENS.surface]) {
      const r = contrast(TOKENS[t], ground);
      assert.ok(r >= 4.5, `--ui-${t} ${TOKENS[t]} on ${ground} is ${r.toFixed(2)}:1`);
    }
  }
  // a control's border must be seen (WCAG 1.4.11, 3:1)
  assert.ok(contrast(TOKENS.ctl, TOKENS.page) >= 3, 'control border');
  // the stylesheet colours text only with those tokens, and the screen has no Tailwind grey left that could fail
  const colours = [...CSS.matchAll(/(?<![-\w])color:\s*([^;]+);/g)].map((m) => m[1].trim());
  for (const c of colours) assert.match(c, /^(var\(--ui-(head|body|muted|danger)\)|currentColor)$/, `login.css text colour ${c}`);
  assert.deepEqual(SCREEN.match(/(?<![:\w-])text-zinc-\d00\b/g) ?? [], []);
});
