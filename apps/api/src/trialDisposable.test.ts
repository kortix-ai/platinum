// The trial is skipped for a disposable mailbox before any ledger work.
import { test, expect } from 'bun:test';
import { isDisposableEmail } from './promoAbuse';

test('the domains a farmer would use are disposable; the big providers are not', () => {
  for (const e of ['a@mailinator.com', 'b@guerrillamail.com', 'c@10minutemail.com', 'd@sub.mailinator.com']) expect(isDisposableEmail(e)).toBe(true);
  for (const e of ['a@gmail.com', 'b@outlook.com', 'c@yahoo.com', 'd@icloud.com', 'e@proton.me', 'f@kortix.ai']) expect(isDisposableEmail(e)).toBe(false);
});

test('grantTrialCredits refuses a disposable mailbox before it touches the ledger', async () => {
  const src = await Bun.file(new URL('./credits.ts', import.meta.url)).text();
  const fn = src.slice(src.indexOf('export async function grantTrialCredits('));
  const guard = fn.indexOf('isDisposableEmail(email)');
  expect(guard).toBeGreaterThan(0);
  expect(guard).toBeLessThan(fn.indexOf('dbGlobal.transaction('));
});
