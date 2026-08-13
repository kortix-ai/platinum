import { afterEach, describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';
import {
  CACHE_GRANT_PURPOSE,
  CACHE_GRANT_TTL_SECONDS,
  cacheGrantPublicKey,
  cacheGrantPublicKeys,
  issueCacheGrant,
  resetCacheGrantSignerForTest,
} from './cacheGrant';

const ENV_NAMES = [
  'PT_CACHE_GRANT_PRIVATE_KEY',
  'PT_CACHE_GRANT_ACTIVE_KID',
  'PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS',
  'PT_PRODUCTION',
] as const;
const oldEnv = new Map(ENV_NAMES.map(name => [name, process.env[name]]));

function rawPublicKey(seed: Buffer): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const der = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
  return der.subarray(-32).toString('base64url');
}

afterEach(() => {
  for (const name of ENV_NAMES) {
    const value = oldEnv.get(name);
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  resetCacheGrantSignerForTest();
});

describe('cache grants', () => {
  test('bind versioned kid, purpose, host and region with a short-lived Ed25519 signature', () => {
    process.env.PT_PRODUCTION = '1';
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 7).toString('base64url');
    resetCacheGrantSignerForTest();
    const issued = issueCacheGrant('host_par_1', 'fr-par', new Date('2026-08-13T00:00:00Z'))!;
    const [version, kid, encoded, signature] = issued.token.split('.');
    expect(version).toBe('v1');
    expect(kid).toBe('prod-2026-08');
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    expect(payload).toEqual({ v: 1, purpose: CACHE_GRANT_PURPOSE, host_id: 'host_par_1', region: 'fr-par', iat: 1786579200, exp: 1786579200 + CACHE_GRANT_TTL_SECONDS });
    const rawPub = Buffer.from(cacheGrantPublicKey()!, 'base64url');
    const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawPub]), format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from(`${CACHE_GRANT_PURPOSE}\0${kid}\0${encoded}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(verify(null, Buffer.from(`${CACHE_GRANT_PURPOSE}\0other-kid\0${encoded}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(false);
    expect(verify(null, Buffer.from(`other-purpose\0${kid}\0${encoded}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(false);
  });

  test('fails closed in every lane without a stable dedicated key and kid', () => {
    delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
    delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
    resetCacheGrantSignerForTest();
    expect(issueCacheGrant('host_par_1', 'fr-par')).toBeNull();
    expect(cacheGrantPublicKey()).toBeNull();
    expect(cacheGrantPublicKeys()).toEqual([]);
  });

  test('rejects partial, malformed, or noncanonical active signer configuration', () => {
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-current';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = 'abc';
    resetCacheGrantSignerForTest();
    expect(() => issueCacheGrant('host', 'fr-par')).toThrow();

    delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 3).toString('base64url');
    resetCacheGrantSignerForTest();
    expect(() => issueCacheGrant('host', 'fr-par')).toThrow('PT_CACHE_GRANT_ACTIVE_KID');

    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-current';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = `${Buffer.alloc(32, 3).toString('base64url')}=`;
    resetCacheGrantSignerForTest();
    expect(() => issueCacheGrant('host', 'fr-par')).toThrow('canonically');
  });

  test('publishes an ordered active-plus-previous trust root set for rotation overlap', () => {
    const activeSeed = Buffer.alloc(32, 11);
    const previousSeed = Buffer.alloc(32, 12);
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = activeSeed.toString('base64url');
    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = JSON.stringify([
      { kid: 'prod-2026-07', public_key: rawPublicKey(previousSeed) },
    ]);
    resetCacheGrantSignerForTest();

    expect(cacheGrantPublicKeys()).toEqual([
      { kid: 'prod-2026-08', public_key: rawPublicKey(activeSeed) },
      { kid: 'prod-2026-07', public_key: rawPublicKey(previousSeed) },
    ]);
    expect(issueCacheGrant('host', 'fr-par')!.token.split('.')[1]).toBe('prod-2026-08');
  });

  test('rejects malformed, duplicate, or active-kid previous trust roots', () => {
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-current';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 13).toString('base64url');

    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = '{';
    resetCacheGrantSignerForTest();
    expect(() => cacheGrantPublicKeys()).toThrow('valid JSON');

    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = JSON.stringify([
      { kid: 'prod-old', public_key: rawPublicKey(Buffer.alloc(32, 14)) },
      { kid: 'prod-old', public_key: rawPublicKey(Buffer.alloc(32, 15)) },
    ]);
    resetCacheGrantSignerForTest();
    expect(() => cacheGrantPublicKeys()).toThrow('duplicate kid');

    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = JSON.stringify([
      { kid: 'prod-current', public_key: rawPublicKey(Buffer.alloc(32, 16)) },
    ]);
    resetCacheGrantSignerForTest();
    expect(() => cacheGrantPublicKeys()).toThrow('duplicate kid');
  });
});
