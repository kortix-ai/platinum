// The API mails the verification link with the sign-up (emailVerification.
// sendOnSignUp), and better-auth builds that link from the sign-up body's
// callbackURL; with none it returns to "/", the landing page. The dashboard's
// sign-up must send the same return the Billing strip's resend uses.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');

test('the return is absolute, lands on the dashboard, and has no fragment', () => {
  const start = source.indexOf('const verifyReturnUrl = () => {');
  expect(start).toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf('\n};', start));
  const returns = [...body.matchAll(/return `([^`]+)`;/g)].map((m) => m[1]);
  // Default: the dashboard's Billing tab. Sent from another page (?next=, a
  // promo claim page): back to that page, flagged verified.
  expect(returns).toEqual([
    '${location.origin}${next}${next.includes(\'?\') ? \'&\' : \'?\'}verified=1',
    '${location.origin}/dashboard?verified=1&tab=billing',
  ]);
  expect(body).toContain('const next = safeNext();');   // only a same-site path, never //host
  for (const r of returns) expect(r).not.toContain('#');   // the relative-callback allowlist refuses '#'
});

test('sign-up and the resend button both send it', () => {
  const login = source.slice(source.indexOf('const submitCreds = async'), source.indexOf('const submitCreds = async') + 900);
  expect(login).toContain('callbackURL: verifyReturnUrl()');
  const resend = source.slice(source.indexOf("'/api/auth/send-verification-email'") - 200, source.indexOf("'/api/auth/send-verification-email'") + 400);
  expect(resend).toContain('callbackURL: verifyReturnUrl()');
});
