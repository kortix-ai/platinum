// authenticate() must resolve a host credential to role 'host' — never 'admin'.
//
// This is the root of SEC-B1: the promotion happened here, and everything
// downstream (68 `role === 'admin'` gates, orgScope's cross-org `true`) simply
// believed it. Pinning the mapping here is what keeps the rest of the fix
// meaningful, so these tests assert on the AuthCtx that leaves authenticate().
//
// Harness: stub the DB so no Postgres is needed (same pattern as
// api/auth.hostscope.test.ts), returning one api_keys row whose hash matches
// the token under test.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { sha256Hex } from './crypto';
import { apiKeys } from './db/schema';
import { bauthMember } from './auth/schema';

// The repo's standard fake credential (allowlisted by exact value in
// .gitleaks.toml). Reused rather than invented so the secret scanner has
// nothing new to pin. Still parses as pt_live_<pub>_<sec>, which is all
// authenticate() needs; prefix works out to `pt_live_FAKEFAKE`.
const TOKEN = 'pt_live_FAKEFAKE_FAKE_FAKE_X';
const PREFIX = 'pt_live_FAKEFAKE';
const TOKEN_HASH = await sha256Hex(TOKEN);

// The api_keys row authenticate() will find. Mutated per-test.
let keyRow: any;
let membershipRow: any;

mock.module('./db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      const chain: any = {
        from(value: any) { table = value; return this; },
        where() { return this; },
        // getAdminOrgId's selects are ordered; without this the ADMIN_TOKEN /
        // htok paths die on `.orderBy is not a function`.
        orderBy() { return this; },
        limit() {
          if (table === apiKeys) return Promise.resolve(keyRow ? [keyRow] : []);
          if (table === bauthMember) return Promise.resolve(membershipRow ? [membershipRow] : []);
          return Promise.resolve([]);
        },
      };
      return chain;
    },
    update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined, catch: () => undefined }) }) }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
    // getAdminOrgId's create-on-demand path runs inside a transaction.
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { authenticate } = await import('./auth');
// These suites reuse ONE token/prefix and mutate keyRow between tests. The auth
// cache is keyed by prefix and lives for the process, so without this each test
// would authenticate against the PREVIOUS test's row.
const { __clearAuthCacheForTests } = await import('./authCache');

beforeEach(() => {
  __clearAuthCacheForTests();
  membershipRow = null;
  keyRow = {
    id: 'key_host', orgId: 'org_admin', userId: null,
    prefix: PREFIX, hash: TOKEN_HASH,
    scopes: ['host:*'], name: 'host:host_1',
    revokedAt: null, expiresAt: null,
  };
});

describe('host key → role host', () => {
  test("a host:* key resolves to role 'host', NOT 'admin'", async () => {
    const ctx = await authenticate(TOKEN);
    expect(ctx).not.toBeNull();
    expect(ctx!.role).toBe('host');
    // The specific regression: this used to be 'admin'.
    expect(ctx!.role).not.toBe('admin');
  });

  test('the bound host id is still parsed (hostSelfGuard depends on it)', async () => {
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
  });

  test('scopes are a real array, not undefined', async () => {
    // Several gates bypass on a non-array `scopes` ("unscoped ⇒ full access").
    // Handing host keys `undefined` re-opened exactly what the role change closed.
    const ctx = await authenticate(TOKEN);
    expect(Array.isArray(ctx!.scopes)).toBe(true);
    expect(ctx!.scopes).toEqual(['host:*']);
  });

  test("the legacy bare 'host' scope spelling maps the same way", async () => {
    keyRow.scopes = ['host'];
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('host');
    expect(Array.isArray(ctx!.scopes)).toBe(true);
  });

  test('a host key with an unparseable name is still role host', async () => {
    // hostId parsing is fail-open; the ROLE must not be.
    keyRow.name = 'not-a-host-name';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('host');
    expect(ctx!.hostId).toBeUndefined();
  });
});

describe('non-host keys are unchanged', () => {
  test('an ordinary org key stays role org with its own scopes', async () => {
    keyRow.scopes = ['sandboxes:write'];
    keyRow.name = 'my key';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('org');
    expect(ctx!.scopes).toEqual(['sandboxes:write']);
    expect(ctx!.hostId).toBeUndefined();
  });

  test('a scopeless org key still defaults to full access', async () => {
    keyRow.scopes = [];
    keyRow.name = 'legacy key';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('org');
    expect(ctx!.scopes).toEqual(['*']);
  });

  test('revoked / expired keys still authenticate as nobody', async () => {
    keyRow.expiresAt = new Date(Date.now() - 1000);
    expect(await authenticate(TOKEN)).toBeNull();
  });

  test('a wrong secret with a valid prefix is rejected', async () => {
    // Same prefix, different secret — derived so no second literal exists.
    expect(await authenticate(TOKEN + 'x')).toBeNull();
  });
});

describe('user-attributed key membership', () => {
  beforeEach(() => {
    keyRow.userId = 'usr_member';
    keyRow.scopes = ['sandboxes:write'];
    keyRow.name = 'member key';
  });

  test('a key whose creator is still an org member authenticates with their live role', async () => {
    membershipRow = { role: 'member' };
    const ctx = await authenticate(TOKEN);
    expect(ctx).not.toBeNull();
    expect(ctx!.userId).toBe('usr_member');
    expect(ctx!.orgRole).toBe('member');
  });

  test('a key whose creator is no longer an org member authenticates as nobody', async () => {
    membershipRow = null;
    expect(await authenticate(TOKEN)).toBeNull();
  });
});
