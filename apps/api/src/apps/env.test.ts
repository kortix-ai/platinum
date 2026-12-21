// What an edit of an app's environment keeps, replaces and removes.
// Run: bun test src/apps/env.test.ts
import { describe, expect, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { EnvEditZ, EnvInZ, UnknownEnvKey, decryptEnv, editEnv, maskEnv, patchEnv, redactSecrets, sealEnv, sourceSecret } = await import('./env');
const { encrypt } = await import('../secrets');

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

describe('redacting a log', () => {
  const env = sealEnv({
    TOKEN: { value: 'tok-123456', secret: true }, LONG: { value: 'tok-123456-and-more', secret: true },
    SHORT: { value: 'abc', secret: true }, PLAIN: { value: 'visible-plain' },
  });
  test('every secret value goes, a short one too; plain values stay', () => {
    const out = redactSecrets('a tok-123456-and-more b tok-123456 c abc d visible-plain', env);
    expect(out).toBe('a [REDACTED] b [REDACTED] c [REDACTED] d visible-plain');
  });
  test('the user:password of a URL goes, with or without a known secret in it', () => {
    expect(redactSecrets('cloning https://x-access-token:ghs_zzz@github.com/a/b.git', null))
      .toBe('cloning https://[REDACTED]@github.com/a/b.git');
    expect(redactSecrets('GET http://u:tok-123456@h/x and https://github.com/a/b', env))
      .toBe('GET http://[REDACTED]@h/x and https://github.com/a/b');
    expect(redactSecrets('DATABASE_URL=postgres://app:pw9@db:5432/x', null)).toBe('DATABASE_URL=postgres://[REDACTED]@db:5432/x');
  });
  test('every environment given counts, a git token too, and one that no longer decrypts is skipped', () => {
    const other = sealEnv({ B: { value: 'second-secret', secret: true } });
    const broken = { X: { secret: { n: 'AAAA', c: 'BBBB' } } };
    const git = sourceSecret({ kind: 'git', repo: 'https://github.com/a/b', token_enc: encrypt('ghp_inline_token') });
    expect(redactSecrets('tok-123456 second-secret ghp_inline_token', env, broken, other, git, undefined))
      .toBe('[REDACTED] [REDACTED] [REDACTED]');
  });
  test('empty text comes back as it is', () => {
    expect(redactSecrets('', env)).toBe('');
  });
});
