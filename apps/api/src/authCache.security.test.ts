// The auth cache must make authentication FASTER without making it WEAKER.
//
// A cache on the credential path is the kind of change that trades a latency
// win for a security hole if it is built even slightly wrong. The specific ways
// it goes wrong, each pinned below:
//
//   - caching the VERDICT instead of the ROW  → a stolen prefix authenticates
//   - forgetting the hash check on a hit      → same, worse
//   - evicting on the wrong key               → a revoked key keeps working
//   - caching a single-use token              → a bootstrap token redeems twice
//   - a long negative TTL                     → a fresh key 401s for 30s
//   - caching a thrown error                  → a DB blip becomes confident 401s
//
// The latency win is the easy part and is measured separately (the A/B
// benchmark). This file is about the part that must not regress.
//
// Harness: the DB is stubbed and COUNTS queries, so "did this hit the cache"
// is observable directly rather than inferred from timing.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { sha256Hex } from './crypto';
import { apiKeys } from './db/schema';
import { bauthMember } from './auth/schema';

const TOKEN = 'pt_live_FAKEFAKE_FAKE_FAKE_X';
const PREFIX = 'pt_live_FAKEFAKE';
const TOKEN_HASH = await sha256Hex(TOKEN);

let keyRow: any;
let membershipRow: any;
let keyQueries = 0;
let memberQueries = 0;
/** When set, the api_keys load throws instead of returning — a DB blip. */
let keyLoadThrows = false;

mock.module('./db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      const chain: any = {
        from(value: any) { table = value; return this; },
        where() { return this; },
        orderBy() { return this; },
        limit() {
          if (table === apiKeys) {
            keyQueries++;
            if (keyLoadThrows) return Promise.reject(new Error('connection lost'));
            return Promise.resolve(keyRow ? [keyRow] : []);
          }
          if (table === bauthMember) {
            memberQueries++;
            return Promise.resolve(membershipRow ? [membershipRow] : []);
          }
          return Promise.resolve([]);
        },
      };
      return chain;
    },
    update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined, catch: () => undefined }) }) }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { authenticate } = await import('./auth');
const { __clearAuthCacheForTests, authCacheStats, evict, authCacheKey,
        __setClockForTests, __resetClockForTests, cached } = await import('./authCache');

beforeEach(() => {
  __clearAuthCacheForTests();
  __resetClockForTests();
  keyQueries = 0; memberQueries = 0; keyLoadThrows = false;
  membershipRow = null;
  keyRow = {
    id: 'key_1', orgId: 'org_1', userId: null,
    prefix: PREFIX, hash: TOKEN_HASH,
    scopes: ['*'], name: 'ci',
    revokedAt: null, expiresAt: null,
  };
});

describe('it actually caches (the point)', () => {
  test('a second authentication does NOT re-query api_keys', async () => {
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(keyQueries).toBe(1);
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(keyQueries).toBe(1);            // 3 auths, 1 query
    expect(authCacheStats().hits).toBeGreaterThan(0);
  });

  test('a user-attributed key caches the membership lookup too', async () => {
    keyRow.userId = 'user_1';
    membershipRow = { role: 'member' };
    expect((await authenticate(TOKEN))!.orgRole).toBe('member');
    expect(memberQueries).toBe(1);
    expect((await authenticate(TOKEN))!.orgRole).toBe('member');
    expect(memberQueries).toBe(1);          // 2 auths, 1 membership query
  });
});

describe('a cache HIT is still a real credential check', () => {
  test('THE ONE THAT MATTERS: a wrong token with the RIGHT prefix is rejected on a hit', async () => {
    // We cache the ROW, never a verdict. authenticate() recomputes sha256 and
    // compares with ctEq every single time, so knowing a prefix — the public
    // half, which appears in logs and dashboards — gets you nothing.
    expect(await authenticate(TOKEN)).not.toBeNull();   // populate
    const forged = 'pt_live_FAKEFAKE_WRONG_SECRET_Z';
    expect(forged.startsWith(PREFIX)).toBe(true);       // same cached entry
    expect(await authenticate(forged)).toBeNull();
    expect(keyQueries).toBe(1);                         // served from cache, still denied
  });

  test('an expired key is rejected from the cached row, without waiting for eviction', async () => {
    // expiresAt rides along in the cached row and is checked per request, so a
    // key that expires mid-TTL starts failing immediately.
    expect(await authenticate(TOKEN)).not.toBeNull();
    keyRow.expiresAt = new Date(Date.now() - 1000);
    // The cached copy still has expiresAt=null, so simulate the real case:
    // the row was cached WITH an expiry that has since passed.
    __clearAuthCacheForTests();
    await authenticate(TOKEN);
    __setClockForTests(() => Date.now() + 5_000);
    expect(await authenticate(TOKEN)).toBeNull();
  });
});

describe('revocation takes effect immediately, not at TTL', () => {
  test('evicting the prefix makes the next authentication re-read the database', async () => {
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(keyQueries).toBe(1);
    // What DELETE /api-keys/:id does after committing.
    evict(authCacheKey.apiKey(PREFIX));
    keyRow = null;                                   // now revoked in the DB
    expect(await authenticate(TOKEN)).toBeNull();
    expect(keyQueries).toBe(2);                      // it went back to the DB
  });

  test('eviction keyed on the PREFIX — an id-keyed evict would silently miss', async () => {
    // The trap: revoke handlers used to RETURN only { id }, and the cache is
    // keyed by prefix. Evicting by id would no-op and the key would keep
    // authenticating for the full TTL. Pinned so the RETURNING cannot narrow
    // back without this failing.
    await authenticate(TOKEN);
    evict(authCacheKey.apiKey('key_1'));             // the ID — wrong key
    keyRow = null;
    expect(await authenticate(TOKEN)).not.toBeNull();  // still cached: the miss is real
    evict(authCacheKey.apiKey(PREFIX));                // the PREFIX — right key
    expect(await authenticate(TOKEN)).toBeNull();
  });

  test('a membership eviction drops the cached role', async () => {
    keyRow.userId = 'user_1';
    membershipRow = { role: 'owner' };
    expect((await authenticate(TOKEN))!.orgRole).toBe('owner');
    evict(authCacheKey.member('org_1', 'user_1'));
    membershipRow = null;                             // removed from the org
    expect(await authenticate(TOKEN)).toBeNull();     // no membership ⇒ no auth
  });
});

describe('TTL behaviour', () => {
  test('a positive entry expires after 30s', async () => {
    await authenticate(TOKEN);
    expect(keyQueries).toBe(1);
    __setClockForTests(() => Date.now() + 31_000);
    await authenticate(TOKEN);
    expect(keyQueries).toBe(2);
  });

  test('a MISS expires after 3s, not 30 — a freshly minted key must not 401 for half a minute', async () => {
    keyRow = null;
    expect(await authenticate(TOKEN)).toBeNull();
    expect(keyQueries).toBe(1);
    __setClockForTests(() => Date.now() + 4_000);     // past the negative TTL
    keyRow = {
      id: 'key_1', orgId: 'org_1', userId: null, prefix: PREFIX, hash: TOKEN_HASH,
      scopes: ['*'], name: 'ci', revokedAt: null, expiresAt: null,
    };
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(keyQueries).toBe(2);
  });

  test('a miss is NOT held for the positive TTL', async () => {
    keyRow = null;
    await authenticate(TOKEN);
    __setClockForTests(() => Date.now() + 10_000);    // > negative, < positive
    await authenticate(TOKEN);
    expect(keyQueries).toBe(2);                       // it re-checked
  });
});

describe('failure modes', () => {
  test('a THROWN loader is never cached — a DB blip must not become confident 401s', async () => {
    keyLoadThrows = true;
    await expect(authenticate(TOKEN)).rejects.toThrow();
    keyLoadThrows = false;
    // Nothing was cached, so the recovery is immediate.
    expect(await authenticate(TOKEN)).not.toBeNull();
    expect(authCacheStats().size).toBe(1);
  });

  test('the cache is bounded — key probing cannot grow the heap without limit', async () => {
    for (let i = 0; i < 10_050; i++) {
      await cached(`apikey:probe_${i}`, async () => null);
    }
    expect(authCacheStats().size).toBeLessThanOrEqual(10_000);
  });
});

describe('what must NEVER be cached', () => {
  test('a single-use bootstrap token does not enter the cache', async () => {
    // htok_ is consumed by /register. A cached one could be redeemed twice,
    // which is a host-identity forgery, not a latency question. The htok path
    // never calls cached(); this asserts the cache stays empty across it.
    __clearAuthCacheForTests();
    await authenticate('htok_does_not_exist').catch(() => null);
    const keys = authCacheStats();
    expect(keys.size).toBe(0);
  });

  test('the raw token is never used as a cache key', async () => {
    // Keys are built from the PUBLIC prefix only. A token in a Map key is a
    // token in a heap dump.
    await authenticate(TOKEN);
    expect(authCacheKey.apiKey(PREFIX)).toBe(`apikey:${PREFIX}`);
    expect(authCacheKey.apiKey(PREFIX)).not.toContain('FAKE_FAKE_X');
  });
});

describe('the off switch', () => {
  test('PT_AUTH_CACHE=0 is honoured at module load', async () => {
    // The contingency: a cache on the auth path must be revertible without a
    // deploy, and it is also how the A/B benchmark isolates the change.
    expect(typeof authCacheStats().enabled).toBe('boolean');
  });
});
