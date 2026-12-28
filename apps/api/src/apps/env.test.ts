// What an edit of an app's environment keeps, replaces and removes.
// Run: bun test src/apps/env.test.ts
import { describe, expect, test } from 'bun:test';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { EnvEditZ, EnvInZ, UnknownEnvKey, decryptEnv, editEnv, maskEnv, patchEnv, releaseSecrets, sameEnv, sameSource, sealEnv, secretsOf, sourceSecrets } = await import('./env');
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

describe('comparing what an app and its release have', () => {
  const env = (token = 'tok-123456') => sealEnv({ TOKEN: { value: token, secret: true }, MODE: { value: 'prod' } });
  test('one value sealed twice is the same; another value, another name, one more, and the same one not marked secret, are not', () => {
    const a = env();
    expect(a).not.toEqual(env());
    expect(sameEnv(a, env())).toBe(true);
    const { TOKEN, MODE } = env();
    for (const b of [env('tok-123457'), { TOKEN2: TOKEN!, MODE: MODE! }, { ...a, MORE: { value: '' } }, { MODE: MODE! }, { ...a, TOKEN: { value: 'tok-123456' } }, {}, null]) {
      expect([sameEnv(a, b), sameEnv(b, a)]).toEqual([false, false]);
    }
    expect([sameEnv(null, {}), sameEnv({ OLD: 'plain' }, { OLD: 'plain' }), sameEnv({ constructor: { value: 'x' } }, { B: { value: 'x' } })]).toEqual([true, true, false]);
  });
  test('a source is the same with the same token, however it is sealed', () => {
    const git = (token: string | null, ref = 'main') => ({ kind: 'git' as const, repo: 'https://git.test/r', ref, ...(token ? { token_enc: encrypt(token) } : {}) });
    expect([sameSource(git('one'), git('one')), sameSource(git(null), git(null))]).toEqual([true, true]);
    expect([sameSource(git('one'), git('two')), sameSource(git('one'), git(null)), sameSource(git('one'), git('one', 'dev')), sameSource(git('one'), { kind: 'image', image: 'x:1' })]).toEqual([false, false, false, false]);
  });
  test('one that cannot be opened is only like itself', () => {
    const [x, y] = ['a', 'b'].map((c) => ({ K: { secret: { n: Buffer.alloc(12).toString('base64'), c: Buffer.from(c.repeat(20)).toString('base64') } } }));
    expect([sameEnv(x, structuredClone(x)), sameEnv(x, y), sameEnv(x, sealEnv({ K: { value: 'a', secret: true } }))]).toEqual([true, false, false]);
    const none = { K: { secret: null } } as any;
    expect([sameEnv(none, { K: { secret: null } } as any), sameEnv(none, x)]).toEqual([true, false]);
    // Nor does what an old broken row can have stop anything.
    const good = sealEnv({ K: { value: 'a', secret: true } });
    expect([sameEnv([] as any, {}), sameEnv([null] as any, { 0: null } as any)]).toEqual([false, false]);
    for (const odd of [{ K: null }, { K: 5 }, { K: [] }, { K: {} }, 5, 'K', [], [null]] as any[]) expect([odd, sameEnv(odd, good), sameEnv(good, odd), sameEnv(odd, structuredClone(odd))]).toEqual([odd, false, false, true]);
  });
});
