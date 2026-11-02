// The API mails the verification link with the sign-up (emailVerification.
// sendOnSignUp), and better-auth builds that link from the sign-up body's
// callbackURL; with none it returns to "/", the landing page. The dashboard's
// sign-up must send the same return the Billing strip's resend uses.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');

test('the return is absolute, lands on the dashboard, and has no fragment', () => {
  const def = /const verifyReturnUrl = \(\) => `([^`]+)`;/.exec(source)?.[1];
  expect(def).toBe('${location.origin}/dashboard?verified=1&tab=billing');
  expect(def).not.toContain('#');   // the relative-callback allowlist refuses '#'
});

test('sign-up and the resend button both send it', () => {
  const login = source.slice(source.indexOf('const submitCreds = async'), source.indexOf('const submitCreds = async') + 900);
  expect(login).toContain('callbackURL: verifyReturnUrl()');
  const resend = source.slice(source.indexOf("'/api/auth/send-verification-email'") - 200, source.indexOf("'/api/auth/send-verification-email'") + 400);
  expect(resend).toContain('callbackURL: verifyReturnUrl()');
});
