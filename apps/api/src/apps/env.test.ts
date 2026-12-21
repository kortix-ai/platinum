// What an edit of an app's environment keeps, replaces and removes.
// Run: bun test src/apps/env.test.ts
import { describe, expect, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { EnvEditZ, EnvInZ, UnknownEnvKey, decryptEnv, editEnv, maskEnv, sealEnv, releaseSecrets, secretsOf, sourceSecrets } = await import('./env');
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

describe('the secrets to take out of a log', () => {
  test('every secret value of every environment, whatever its length, and no plain one', () => {
    const env = sealEnv({ TOKEN: { value: 'tok-123456', secret: true }, PIN: { value: '7', secret: true }, PLAIN: { value: 'visible' } });
    expect(secretsOf(env, null, sealEnv({ B: { value: 'second', secret: true } }), { OLD: 'plain' }, undefined)).toEqual(['tok-123456', '7', 'second']);
  });
  test('the token stored with a git source', () => {
    const git = { kind: 'git' as const, repo: 'https://github.com/a/b' };
    expect(sourceSecrets({ ...git, token_enc: encrypt('inline-token') })).toEqual(['inline-token']);
    for (const none of [null, undefined, { kind: 'image' as const, image: 'x:1' }, git]) expect(sourceSecrets(none)).toEqual([]);
  });
  test('one that cannot be decrypted is an error, never left out', () => {
    const broken = { n: 'AAAA', c: 'BBBB' };
    expect(() => secretsOf({ X: { secret: broken } })).toThrow();
    expect(() => sourceSecrets({ kind: 'git', repo: 'https://github.com/a/b', token_enc: broken })).toThrow();
    const d = { buildEnv: sealEnv({ A: { value: 'build', secret: true } }), envSnapshot: sealEnv({ B: { value: 'run', secret: true } }), source: { kind: 'image' as const, image: 'x:1' } };
    expect(releaseSecrets(d)).toEqual(['build', 'run']);
    expect(releaseSecrets({ ...d, envSnapshot: { X: { secret: broken } } })).toBeNull();
  });
});
