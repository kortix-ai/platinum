// The API mails the verification link with the sign-up (emailVerification.
// sendOnSignUp), and better-auth builds that link from the sign-up body's
// callbackURL; with none it returns to "/", the landing page. The dashboard's
// sign-up must send the same return the resend button uses.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');

test('the return is absolute, lands on the dashboard, and has no fragment', () => {
  const start = source.indexOf("const verifyReturnUrl = (tab = 'billing') => {");
  expect(start).toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf('\n};', start));
  const returns = [...body.matchAll(/return `([^`]+)`;/g)].map((m) => m[1]);
  // Default: the dashboard's Billing tab; a caller may name another tab. Sent
  // from another page (?next=, a promo claim page): back to that page, flagged.
  expect(returns).toEqual([
    '${location.origin}${next}${next.includes(\'?\') ? \'&\' : \'?\'}verified=1',
    '${location.origin}/dashboard?verified=1&tab=${tab}',
  ]);
  expect(body).toContain('const next = safeNext();');   // only a same-site path, never //host
  for (const r of returns) expect(r).not.toContain('#');   // the relative-callback allowlist refuses '#'
});

test('sign-up and the resend button both send it', () => {
  const login = source.slice(source.indexOf('const submitCreds = async'), source.indexOf('const submitCreds = async') + 900);
  expect(login).toContain('callbackURL: verifyReturnUrl()');
  const resend = source.slice(source.indexOf("'/api/auth/send-verification-email'") - 200, source.indexOf("'/api/auth/send-verification-email'") + 400);
  expect(resend).toContain('callbackURL: verifyReturnUrl(returnTab)');
});

test('every tab a resend returns to is a real dashboard tab', () => {
  // The return leg honours only a known TAB_META key and drops anything else.
  const meta = source.slice(source.indexOf('const TAB_META = {'), source.indexOf('\n};', source.indexOf('const TAB_META = {')));
  const tabs = [...source.matchAll(/returnTab(?: = |: )'([a-z]+)'/g)].map((m) => m[1]);
  expect(tabs.length).toBeGreaterThan(1);
  for (const t of tabs) expect(meta).toMatch(new RegExp(`\\n  ${t}:`));
});
