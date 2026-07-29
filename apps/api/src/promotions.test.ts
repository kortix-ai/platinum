// Pure-function tests for the promo-code engine — no DB. Covers the code
// alphabet/format contract, code normalization, custom-code validation, and the
// lifecycle status precedence that redeemPromotion leans on to decide whether a
// promo is redeemable right now.

import { test, expect } from 'bun:test';
import { generateCode, normalizeCode, isValidCustomCode, promoStatus } from './promotions';

// ── generateCode ────────────────────────────────────────────────────────────

const CODE_RE = /^PT-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const AMBIGUOUS = /[O0I1]/;

test('generateCode: format is PT-XXXX-XXXX-XXXX', () => {
  for (let i = 0; i < 500; i++) {
    expect(generateCode()).toMatch(CODE_RE);
  }
});

test('generateCode: never contains O, 0, I, or 1, across many samples', () => {
  for (let i = 0; i < 2000; i++) {
    const code = generateCode();
    expect(AMBIGUOUS.test(code), `generated an ambiguous glyph: ${code}`).toBe(false);
  }
});

test('generateCode: is not a constant (CSPRNG is actually being drawn from)', () => {
  const samples = new Set(Array.from({ length: 50 }, () => generateCode()));
  // 50 draws over ~60 bits of entropy should never collide in practice.
  expect(samples.size).toBe(50);
});

// ── normalizeCode ────────────────────────────────────────────────────────────

test('normalizeCode: uppercases', () => {
  expect(normalizeCode('promo-code')).toBe('PROMO-CODE');
  expect(normalizeCode('MiXeD-CaSe-1')).toBe('MIXED-CASE-1');
});

test('normalizeCode: trims surrounding whitespace (spaces, tabs, newlines)', () => {
  expect(normalizeCode('  promo-code  ')).toBe('PROMO-CODE');
  expect(normalizeCode('\tpromo-code\n')).toBe('PROMO-CODE');
});

test('normalizeCode: uppercases AND trims together', () => {
  expect(normalizeCode('  MixedCase-Padded  ')).toBe('MIXEDCASE-PADDED');
});

test('normalizeCode: tolerates null/undefined/empty without throwing', () => {
  expect(normalizeCode(undefined as unknown as string)).toBe('');
  expect(normalizeCode(null as unknown as string)).toBe('');
  expect(normalizeCode('')).toBe('');
  expect(normalizeCode('   ')).toBe('');
});

// ── isValidCustomCode ────────────────────────────────────────────────────────

test('isValidCustomCode: accepts A-Z, 0-9, underscore and hyphen, 6..48 chars', () => {
  expect(isValidCustomCode('ABC123')).toBe(true);           // exactly 6 (lower bound)
  expect(isValidCustomCode('A'.repeat(48))).toBe(true);      // exactly 48 (upper bound)
  expect(isValidCustomCode('WELCOME_2026-SUMMER')).toBe(true);
});

test('isValidCustomCode: lowercase is accepted (normalized before the charset check)', () => {
  expect(isValidCustomCode('abc123')).toBe(true);
  expect(isValidCustomCode('welcome-summer')).toBe(true);
});

test('isValidCustomCode: rejects too-short (< 6) and too-long (> 48)', () => {
  expect(isValidCustomCode('A')).toBe(false);
  expect(isValidCustomCode('ABC12')).toBe(false);            // 5 chars
  expect(isValidCustomCode('A'.repeat(49))).toBe(false);      // 49 chars
  expect(isValidCustomCode('')).toBe(false);
});

test('isValidCustomCode: rejects bad-charset input even at valid lengths', () => {
  expect(isValidCustomCode('ABC 123')).toBe(false);          // space
  expect(isValidCustomCode('ABC.123')).toBe(false);           // dot
  expect(isValidCustomCode('ABC!123')).toBe(false);           // punctuation
  expect(isValidCustomCode('ABCDÉF')).toBe(false);            // accented char
  expect(isValidCustomCode('ABC@123#')).toBe(false);
});

// ── promoStatus ──────────────────────────────────────────────────────────────

const NOW = new Date('2026-07-15T12:00:00Z');
const HOUR = 3_600_000;

const base = () => ({
  enabled: true,
  disabledAt: null as Date | null,
  startsAt: new Date(NOW.getTime() - HOUR),
  endsAt: new Date(NOW.getTime() + HOUR),
  redemptionCount: 0,
  maxRedemptions: 10,
});

test('promoStatus: baseline (enabled, in-window, under cap) is active', () => {
  expect(promoStatus(base(), NOW)).toBe('active');
});

test('promoStatus: enabled=false is disabled', () => {
  expect(promoStatus({ ...base(), enabled: false }, NOW)).toBe('disabled');
});

test('promoStatus: disabledAt set (even though enabled=true) is disabled', () => {
  expect(promoStatus({ ...base(), disabledAt: new Date(NOW.getTime() - 1000) }, NOW)).toBe('disabled');
});

test('promoStatus: now past endsAt is expired', () => {
  expect(promoStatus({ ...base(), endsAt: new Date(NOW.getTime() - 1000) }, NOW)).toBe('expired');
});

test('promoStatus: redemptionCount >= maxRedemptions is exhausted', () => {
  expect(promoStatus({ ...base(), redemptionCount: 10, maxRedemptions: 10 }, NOW)).toBe('exhausted');
  expect(promoStatus({ ...base(), redemptionCount: 11, maxRedemptions: 10 }, NOW)).toBe('exhausted');
});

test('promoStatus: now before startsAt is scheduled', () => {
  expect(promoStatus({ ...base(), startsAt: new Date(NOW.getTime() + 1000) }, NOW)).toBe('scheduled');
});

// Precedence: disabled and expired outrank active — and each other's neighbors.

test('promoStatus precedence: disabled outranks expired', () => {
  const p = { ...base(), enabled: false, endsAt: new Date(NOW.getTime() - 1000) };
  expect(promoStatus(p, NOW)).toBe('disabled');
});

test('promoStatus precedence: disabled outranks exhausted', () => {
  const p = { ...base(), disabledAt: new Date(0), redemptionCount: 10, maxRedemptions: 10 };
  expect(promoStatus(p, NOW)).toBe('disabled');
});

test('promoStatus precedence: disabled outranks scheduled', () => {
  const p = { ...base(), enabled: false, startsAt: new Date(NOW.getTime() + 1000) };
  expect(promoStatus(p, NOW)).toBe('disabled');
});

test('promoStatus precedence: expired outranks exhausted', () => {
  const p = { ...base(), endsAt: new Date(NOW.getTime() - 1000), redemptionCount: 10, maxRedemptions: 10 };
  expect(promoStatus(p, NOW)).toBe('expired');
});

test('promoStatus precedence: exhausted outranks scheduled', () => {
  // A degenerate but legal shape (e.g. maxRedemptions was 0): not yet started, and
  // already "full". exhausted is checked before scheduled, so exhausted wins.
  const p = { ...base(), startsAt: new Date(NOW.getTime() + 1000), redemptionCount: 0, maxRedemptions: 0 };
  expect(promoStatus(p, NOW)).toBe('exhausted');
});
