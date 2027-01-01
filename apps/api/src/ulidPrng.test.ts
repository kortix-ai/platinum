// ULID'S RANDOM CHARACTERS COME FROM A POOL OF RANDOM BYTES (patches/ulid@2.4.0.patch).
//
// ulid 2.4.0 drew each of a ulid's 16 random characters with crypto.randomBytes(1)
// under Node and Bun: 11.6 us per ulid, 2.9% of a create's control-plane CPU in a
// local 100-create burst (2026-12-16). The patch draws the same thing (one random
// byte / 0xff) from a 4096-byte pool refilled with crypto.randomFillSync.
import { describe, expect, test } from 'bun:test';
import { decodeTime, detectPrng, factory, ulid } from 'ulid';

// The module object ulid's own require("crypto") gets.
const nodeCrypto = require('crypto') as typeof import('node:crypto');
const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function counting<T>(fn: () => T): { value: T; randomBytes: number; randomFillSync: number } {
  const realBytes = nodeCrypto.randomBytes;
  const realFill = nodeCrypto.randomFillSync;
  let randomBytes = 0;
  let randomFillSync = 0;
  (nodeCrypto as any).randomBytes = (...a: any[]) => { randomBytes++; return (realBytes as any)(...a); };
  (nodeCrypto as any).randomFillSync = (...a: any[]) => { randomFillSync++; return (realFill as any)(...a); };
  try { return { value: fn(), randomBytes, randomFillSync }; } finally {
    (nodeCrypto as any).randomBytes = realBytes;
    (nodeCrypto as any).randomFillSync = realFill;
  }
}

describe('ulid draws its random characters from a pool', () => {
  test('1,000 ulids make no randomBytes call and refill the pool 4 times (16,000 draws of 4,096)', () => {
    const make = factory();
    const { value, randomBytes, randomFillSync } = counting(() => Array.from({ length: 1000 }, () => make()));
    expect(randomBytes).toBe(0);
    expect(randomFillSync).toBe(4);
    expect(new Set(value).size).toBe(1000);
  });

  test('each draw is a random byte / 0xff: 256 distinct values in [0, 1], 0 and 1 included', () => {
    const prng = detectPrng();
    const seen = new Set<number>();
    for (let i = 0; i < 200_000; i++) {
      const v = prng();
      expect(v >= 0 && v <= 1).toBe(true);
      seen.add(Math.round(v * 0xff));
      expect(v * 0xff).toBeCloseTo(Math.round(v * 0xff), 9);
    }
    expect(seen.size).toBe(256);
  });

  test('a ulid is still 10 time characters and 16 random ones, every character of the alphabet in use', () => {
    const now = Date.now();
    const ids = Array.from({ length: 2000 }, () => ulid(now));
    const random = new Set<string>();
    for (const id of ids) {
      expect(id).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{26}$/);
      expect(decodeTime(id)).toBe(now);
      for (const ch of id.slice(10)) random.add(ch);
    }
    expect([...random].sort().join('')).toBe(ENCODING);
  });
});
