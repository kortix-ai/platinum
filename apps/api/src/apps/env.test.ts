// What an edit of an app's environment keeps, replaces and removes.
// Run: bun test src/apps/env.test.ts
import { describe, expect, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { EnvEditZ, EnvInZ, UnknownEnvKey, decryptEnv, editEnv, maskEnv, patchEnv, sealEnv } = await import('./env');

const stored = sealEnv({ DB_URL: { value: 'postgres://x', secret: true }, MODE: { value: 'prod' } });

describe('editing an environment', () => {
  test('a secret the edit does not mention is kept; a plain value it does not mention goes', () => {
    expect(decryptEnv(editEnv(stored, { LEVEL: { value: 'info' } }))).toEqual({ DB_URL: 'postgres://x', LEVEL: 'info' });
  });
  test('keep holds either kind, and null removes either kind', () => {
    expect(decryptEnv(editEnv(stored, { MODE: { keep: true }, DB_URL: null }))).toEqual({ MODE: 'prod' });
  });
  test('a kept secret is the same ciphertext, so an unchanged environment compares equal', () => {
    expect(editEnv(stored, { MODE: { value: 'prod' } })).toEqual(stored);
  });
  test('keeping a key with nothing stored is refused by name', () => {
    expect(() => editEnv(stored, { NOPE: { keep: true } })).toThrow(UnknownEnvKey);
  });
  test('a build_env row from before values could be secret still reads', () => {
    expect(decryptEnv(editEnv({ OLD: 'plain' }, { OLD: { keep: true } }))).toEqual({ OLD: 'plain' });
    expect(maskEnv({ OLD: 'plain' })).toEqual({ OLD: { secret: false, value: 'plain' } });
  });
  test('a secret is never shown', () => {
    expect(JSON.stringify(maskEnv(stored))).not.toContain('postgres');
  });
});

test('names a shell cannot export are refused, but one already stored can be removed', () => {
  expect(EnvInZ.safeParse({ 'A-B': { value: '1' } }).success).toBe(false);
  expect(EnvEditZ.safeParse({ 'A-B': { value: '1' } }).success).toBe(false);
  expect(EnvEditZ.safeParse({ 'A-B': null }).success).toBe(true);
});

describe('merging into an environment', () => {
  test('only the keys it names change: every other key stays, plain or secret', () => {
    expect(decryptEnv(patchEnv(stored, { LEVEL: { value: 'info' } }))).toEqual({ DB_URL: 'postgres://x', MODE: 'prod', LEVEL: 'info' });
    expect(decryptEnv(patchEnv(stored, { MODE: { value: 'dev' }, KEY: { value: 'k', secret: true } }))).toEqual({ DB_URL: 'postgres://x', MODE: 'dev', KEY: 'k' });
  });
  test('null removes either kind; keep leaves it; a kept secret is the same ciphertext', () => {
    expect(decryptEnv(patchEnv(stored, { DB_URL: null }))).toEqual({ MODE: 'prod' });
    expect(decryptEnv(patchEnv(stored, { MODE: null }))).toEqual({ DB_URL: 'postgres://x' });
    expect(patchEnv(stored, { DB_URL: { keep: true }, GONE: null })).toEqual(stored);
    expect(patchEnv(stored, {})).toEqual(stored);
  });
  test('keeping a key with nothing stored is refused by name, also one every object inherits', () => {
    for (const k of ['NOPE', 'constructor', 'toString']) {
      expect(() => patchEnv(stored, { [k]: { keep: true } })).toThrow(UnknownEnvKey);
      expect(() => editEnv(stored, { [k]: { keep: true } })).toThrow(UnknownEnvKey);
    }
    const odd = sealEnv({ constructor: { value: 'odd-secret', secret: true } });
    expect(decryptEnv(editEnv(odd, {}))).toEqual({ constructor: 'odd-secret' } as any);
  });
  test('a plain string of an old build_env stays as it is stored until its value changes', () => {
    const old = { OLD: 'plain', B: 'b' };
    expect(patchEnv(old, {})).toEqual(old);
    expect(patchEnv(old, { OLD: { keep: true }, B: { value: 'b' } })).toEqual(old);
    expect(patchEnv(old, { B: { value: 'c' } })).toEqual({ OLD: 'plain', B: { value: 'c' } });
    expect(decryptEnv(patchEnv(old, { B: { value: 'b', secret: true } }))).toEqual(old);
    expect(maskEnv(patchEnv(old, { B: { value: 'b', secret: true } })).B).toEqual({ secret: true });
  });
});

test('a variable named __proto__ is refused, not dropped', () => {
  for (const [shape, raw] of [[EnvInZ, '{"__proto__":{"value":"x"},"A":{"value":"1"}}'], [EnvEditZ, '{"__proto__":{"value":"x"},"A":{"value":"1"}}'], [EnvEditZ, '{"__proto__":null}']] as const) {
    const r = shape.safeParse(JSON.parse(raw));
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]).toMatchObject({ path: ['__proto__'], message: '__proto__ cannot be a variable name' });
  }
  expect(EnvInZ.parse({ constructor: { value: 'x' } })).toEqual({ constructor: { value: 'x' } } as any);
  expect(EnvEditZ.safeParse('text').success).toBe(false);
});
