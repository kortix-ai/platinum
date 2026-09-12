// Unit tests for the org-secret placeholder token. Pure module, no DB, no env.

import { describe, test, expect } from 'bun:test';
import {
  mint, isPlaceholder, containsPlaceholder,
  PLACEHOLDER_PREFIX, PLACEHOLDER_BYTES, PLACEHOLDER_BODY_CHARS, PLACEHOLDER_ENTROPY_BITS,
} from './placeholder';

describe('placeholder shape', () => {
  test('is exactly 36 bytes', () => {
    expect(PLACEHOLDER_BYTES).toBe(36);
    for (let i = 0; i < 200; i++) {
      const p = mint();
      expect(p.length).toBe(36);
      expect(Buffer.byteLength(p, 'utf8')).toBe(36);  // pure ASCII: chars === bytes
    }
  });

  test('is prefix + 26 Crockford-base32 chars, >=128 bits', () => {
    expect(PLACEHOLDER_BODY_CHARS).toBe(26);
    expect(PLACEHOLDER_ENTROPY_BITS).toBe(130);
    expect(PLACEHOLDER_ENTROPY_BITS).toBeGreaterThanOrEqual(128);
    for (let i = 0; i < 200; i++) {
      const p = mint();
      expect(p.startsWith(PLACEHOLDER_PREFIX)).toBe(true);
      expect(p.slice(PLACEHOLDER_PREFIX.length)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    }
  });

  test('body never contains I, L, O or U (Crockford ambiguity set)', () => {
    for (let i = 0; i < 500; i++) {
      const body = mint().slice(PLACEHOLDER_PREFIX.length);
      expect(body).not.toMatch(/[ILOU]/);
    }
  });

  test('the whole alphabet is reachable in the LAST position too', () => {
    // Regression fence for the base32-encode-16-bytes approach, where the final
    // char would carry only 3 bits and take just 8 of the 32 possible values.
    const last = new Set<string>();
    for (let i = 0; i < 4000; i++) last.add(mint()[35]!);
    expect(last.size).toBe(32);
  });
});

describe('mint uniqueness', () => {
  test('20k mints are all distinct', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20000; i++) seen.add(mint());
    expect(seen.size).toBe(20000);
  });
});

describe('isPlaceholder', () => {
  test('accepts a freshly minted token', () => {
    expect(isPlaceholder(mint())).toBe(true);
  });

  test('is anchored — a placeholder embedded in text is NOT a placeholder', () => {
    const p = mint();
    expect(isPlaceholder(`Bearer ${p}`)).toBe(false);
    expect(isPlaceholder(`${p} `)).toBe(false);
    expect(isPlaceholder(` ${p}`)).toBe(false);
    expect(isPlaceholder(`${p}${p}`)).toBe(false);
    expect(isPlaceholder(`${p}\n`)).toBe(false);
  });

  test('is case-sensitive: Crockford decode aliases are NOT honoured', () => {
    const p = mint();
    expect(isPlaceholder(p.toLowerCase())).toBe(false);
    expect(isPlaceholder(p.replace(PLACEHOLDER_PREFIX, 'PT_SECRET_'))).toBe(false);
  });

  test('rejects the ambiguous letters, wrong lengths, and wrong prefixes', () => {
    const body = 'ABCDEFGHJKMNPQRSTVWXYZ0123';                 // 26 valid chars
    expect(body.length).toBe(26);
    expect(isPlaceholder(`pt_secret_${body}`)).toBe(true);
    expect(isPlaceholder(`pt_secret_${'I'.repeat(26)}`)).toBe(false);
    expect(isPlaceholder(`pt_secret_${'L'.repeat(26)}`)).toBe(false);
    expect(isPlaceholder(`pt_secret_${'O'.repeat(26)}`)).toBe(false);
    expect(isPlaceholder(`pt_secret_${'U'.repeat(26)}`)).toBe(false);
    expect(isPlaceholder(`pt_secret_${body.slice(0, 25)}`)).toBe(false);   // short
    expect(isPlaceholder(`pt_secret_${body}A`)).toBe(false);               // long
    expect(isPlaceholder(`pt_token_${body}`)).toBe(false);
    expect(isPlaceholder(`xpt_secret_${body}`)).toBe(false);
    expect(isPlaceholder('')).toBe(false);
  });

  test('rejects non-strings without throwing', () => {
    expect(isPlaceholder(undefined)).toBe(false);
    expect(isPlaceholder(null)).toBe(false);
    expect(isPlaceholder(42)).toBe(false);
    expect(isPlaceholder({ toString: () => mint() })).toBe(false);
  });
});

describe('containsPlaceholder', () => {
  test('finds one anywhere in the string', () => {
    const p = mint();
    expect(containsPlaceholder(p)).toBe(true);
    expect(containsPlaceholder(`Bearer ${p}`)).toBe(true);
    expect(containsPlaceholder(`{"token":"${p}"}`)).toBe(true);
    expect(containsPlaceholder(`${p} trailing`)).toBe(true);
  });

  test('is stateless across calls (no shared regex lastIndex bug)', () => {
    const p = mint();
    for (let i = 0; i < 10; i++) expect(containsPlaceholder(p)).toBe(true);
  });

  test('does not fire on lookalikes', () => {
    expect(containsPlaceholder('pt_secret_')).toBe(false);
    expect(containsPlaceholder('pt_secret_short')).toBe(false);
    expect(containsPlaceholder(`pt_secret_${'i'.repeat(26)}`)).toBe(false);
    expect(containsPlaceholder('sk-live-abcdefghijklmnopqrstuvwxyz')).toBe(false);
    expect(containsPlaceholder('')).toBe(false);
  });
});
