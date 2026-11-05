// Pure rules behind the printed-code claim (no database): which codes may be
// public, what expiry takes back, who may spend on inference, and that the
// trial's mailbox key did not move when the mailbox fold became shared.

import { test, expect } from 'bun:test';
import { isValidCustomCode, RESERVED_PUBLIC_CODES } from './promotions';
import { unspentPromoMicros } from './promotionExpiry';
import { inferencePayAllows } from './inferencePaid';
import { mailboxHash, trialEmailKey } from './credits';

const USD = 1_000_000;

test('a public code may be short (it is printed); a private one still needs 6', () => {
  expect(isValidCustomCode('g4j42', { public: true })).toBe(true);
  expect(isValidCustomCode('0x4e', { public: true })).toBe(true);
  expect(isValidCustomCode('g4j42')).toBe(false);
  expect(isValidCustomCode('abc', { public: true })).toBe(false);
  expect(isValidCustomCode('has space', { public: true })).toBe(false);
});

test('a public code may not shadow a page the site serves at the top level', () => {
  for (const c of ['docs', 'dashboard', 'terms', 'status', 'admin']) {
    expect(RESERVED_PUBLIC_CODES.has(c.toUpperCase())).toBe(true);
    expect(isValidCustomCode(c, { public: true })).toBe(false);
  }
});

test('expiry takes back the unspent promo only: never below 0, never more than the wallet', () => {
  expect(unspentPromoMicros(100 * USD, 0, 100 * USD)).toBe(100 * USD);             // untouched
  expect(unspentPromoMicros(100 * USD, 12_340_000, 87_660_000)).toBe(87_660_000);    // part spent
  expect(unspentPromoMicros(100 * USD, 5 * USD, 115 * USD)).toBe(95 * USD);          // $20 cash stays
  expect(unspentPromoMicros(100 * USD, 130 * USD, 20 * USD)).toBe(0);                // all spent
  expect(unspentPromoMicros(100 * USD, 10 * USD, 30 * USD)).toBe(30 * USD);          // wallet is the cap
  expect(unspentPromoMicros(100 * USD, 0, -5 * USD)).toBe(0);                        // negative wallet
  expect(unspentPromoMicros(100 * USD, -50 * USD, 100 * USD)).toBe(100 * USD);       // a refunded debit is not credit
});

test('inference is for orgs that paid, plus operator-trusted ones', () => {
  const s = { override: undefined, internal: false, postpaid: false, cashPaidCents: 0 };
  expect(inferencePayAllows(s)).toBe(false);                                // free: trial / promo only
  expect(inferencePayAllows({ ...s, cashPaidCents: 500 })).toBe(true);      // paid $5
  expect(inferencePayAllows({ ...s, cashPaidCents: -500 })).toBe(false);    // refunded back to below zero
  expect(inferencePayAllows({ ...s, internal: true })).toBe(true);
  expect(inferencePayAllows({ ...s, postpaid: true })).toBe(true);
  expect(inferencePayAllows({ ...s, override: true })).toBe(true);          // an operator let it in
});

test('one inbox is one person: case, +tags and Gmail dots fold to the same mailbox', () => {
  const h = mailboxHash('ab@gmail.com');
  expect(mailboxHash('A.b+promo@GoogleMail.com')).toBe(h);
  expect(mailboxHash(' a.b@gmail.com ')).toBe(h);
  expect(mailboxHash('a.b@example.com')).not.toBe(mailboxHash('ab@example.com'));   // dots matter off Gmail
});

test('the trial key is byte-for-byte what production wrote before the fold was shared', () => {
  // Rows in prod carry this exact key; a change here would hand every existing
  // mailbox a second trial.
  expect(trialEmailKey('a.b+x@googlemail.com'))
    .toBe('trial-email:86ca2ad27318696b41cfc650acfad97bb32194c43e119e465a16359ea74c7105');
});
