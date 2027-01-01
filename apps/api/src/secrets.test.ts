import { describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { openSealed, parseSecretKeys, sealedUnder, type SecretKeys } from './secrets';

// PT_SECRETS_KEY rotation (secrets.ts ROTATION). Only the pure functions are
// exercised here, with explicit keys: the process-wide key cache is left alone
// so this file cannot disturb another file's PT_SECRETS_KEY.

const OLD = 'ab'.repeat(32);
const NEW = 'cd'.repeat(32);
const OTHER = 'ef'.repeat(32);

// The stored wire format, written independently of secrets.ts:
// { n: base64(12-byte nonce), c: base64(ciphertext || 16-byte tag) }.
function sealRaw(plaintext: string, keyHex: string, aad: Buffer | null = null): { n: string; c: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), nonce);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { n: nonce.toString('base64'), c: Buffer.concat([ct, cipher.getAuthTag()]).toString('base64') };
}

const rotating: SecretKeys = parseSecretKeys({ PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: OLD });
const settled: SecretKeys = parseSecretKeys({ PT_SECRETS_KEY: NEW });

describe('parseSecretKeys', () => {
  test('the previous key is optional', () => {
    expect(settled.previous).toBeNull();
    expect(rotating.previous?.toString('hex')).toBe(OLD);
    expect(rotating.current.toString('hex')).toBe(NEW);
  });

  test('refuses a missing or malformed key, and a previous key equal to the current one', () => {
    expect(() => parseSecretKeys({})).toThrow('PT_SECRETS_KEY is required');
    // No key is in it, not even one made up: what prints this promises to show none.
    expect(() => parseSecretKeys({})).not.toThrow(/[0-9a-f]{64}/i);
    expect(() => parseSecretKeys({ PT_SECRETS_KEY: 'abc' })).toThrow('PT_SECRETS_KEY must be 64 hex chars');
    expect(() => parseSecretKeys({ PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: 'xyz' }))
      .toThrow('PT_SECRETS_PREVIOUS_KEY must be 64 hex chars');
    // Hex case differs, bytes do not: still the same key.
    expect(() => parseSecretKeys({ PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: NEW.toUpperCase() }))
      .toThrow('nothing is rotated');
  });
});

describe('openSealed / sealedUnder', () => {
  const aad = Buffer.from('row-7');

  test('a row sealed under the previous key opens while rotating, and not after', () => {
    const legacy = sealRaw('legacy-secret', OLD);
    const bound = sealRaw('bound-secret', OLD, aad);
    expect(openSealed(legacy, null, rotating)).toBe('legacy-secret');
    expect(openSealed(bound, aad, rotating)).toBe('bound-secret');
    expect(sealedUnder(legacy, null, rotating)).toBe('previous');
    expect(sealedUnder(bound, aad, rotating)).toBe('previous');
    // PT_SECRETS_PREVIOUS_KEY removed: the old rows are what breaks.
    expect(() => openSealed(legacy, null, settled)).toThrow();
    expect(sealedUnder(legacy, null, settled)).toBeNull();
  });

  test('a row sealed under the current key reports current', () => {
    const fresh = sealRaw('fresh-secret', NEW, aad);
    expect(openSealed(fresh, aad, rotating)).toBe('fresh-secret');
    expect(sealedUnder(fresh, aad, rotating)).toBe('current');
    expect(sealedUnder(fresh, aad, settled)).toBe('current');
  });

  test('neither key: the current key\'s error, not a silent fallback', () => {
    const foreign = sealRaw('foreign-secret', OTHER);
    let currentErr = '';
    try { openSealed(foreign, null, settled); } catch (e: any) { currentErr = e.message; }
    expect(currentErr).not.toBe('');
    expect(() => openSealed(foreign, null, rotating)).toThrow(currentErr);
    expect(sealedUnder(foreign, null, rotating)).toBeNull();
  });

  test('the fallback keeps the AAD: another row\'s ciphertext opens under neither key', () => {
    const bound = sealRaw('bound-secret', OLD, aad);
    expect(() => openSealed(bound, Buffer.from('row-8'), rotating)).toThrow();
    expect(sealedUnder(bound, Buffer.from('row-8'), rotating)).toBeNull();
  });
});
