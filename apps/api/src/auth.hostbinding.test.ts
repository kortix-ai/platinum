// AuthCtx.hostId must come from the structural api_keys.host_id column.
//
// It used to be derived as /^host:(.+)$/ over api_keys.name — a free-text,
// user-writable display label with no format constraint and no FK. Everything
// that pins a host credential to one host (hostSelfGuard, and therefore
// /internal/hosts/:id/{state,heartbeat,commands,vsock-cert}) trusted whatever
// string happened to be sitting in that field. A dedicated column, written once
// at mint time by /internal/hosts/register, removes the class.
//
// Expand-only: the column is nullable and the regex survives as a fallback for
// rows minted before it existed, so these tests pin BOTH — the column wins, and
// a pre-backfill row still resolves.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { sha256Hex } from './crypto';
import { apiKeys } from './db/schema';
import { bauthMember } from './auth/schema';

// The repo's standard fake credential (allowlisted by exact value in
// .gitleaks.toml), same one auth.hostrole.test.ts uses.
const TOKEN = 'pt_live_FAKEFAKE_FAKE_FAKE_X';
const PREFIX = 'pt_live_FAKEFAKE';
const TOKEN_HASH = await sha256Hex(TOKEN);

let keyRow: any;

mock.module('./db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      const chain: any = {
        from(value: any) { table = value; return this; },
        where() { return this; },
        orderBy() { return this; },
        limit() {
          if (table === apiKeys) return Promise.resolve(keyRow ? [keyRow] : []);
          if (table === bauthMember) return Promise.resolve([]);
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
// These suites reuse ONE token/prefix and mutate keyRow between tests. The auth
// cache is keyed by prefix and lives for the process, so without this each test
// would authenticate against the PREVIOUS test's row.
const { __clearAuthCacheForTests } = await import('./authCache');

beforeEach(() => {
  __clearAuthCacheForTests();
  keyRow = {
    id: 'key_host', orgId: 'org_admin', userId: null,
    prefix: PREFIX, hash: TOKEN_HASH,
    scopes: ['host:*'], name: 'host:host_1', hostId: 'host_1',
    revokedAt: null, expiresAt: null,
  };
});

describe('host_id is the binding', () => {
  test('a freshly minted host key binds to its host_id column', async () => {
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
    expect(ctx!.hostIdSource).toBe('binding');
    expect(ctx!.role).toBe('host');
  });

  test('the column WINS over a name that disagrees with it', async () => {
    // The regression in one line: renaming the key must not move the host it
    // is allowed to drive.
    keyRow.name = 'host:host_VICTIM';
    keyRow.hostId = 'host_1';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
    expect(ctx!.hostIdSource).toBe('binding');
    expect(ctx!.hostId).not.toBe('host_VICTIM');
  });

  test('a name edited to an arbitrary label does not unbind the key', async () => {
    keyRow.name = 'renamed by a dashboard user';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
  });
});

describe('the name fallback covers pre-backfill rows only', () => {
  test('a legacy row with no host_id still resolves from its name', async () => {
    keyRow.hostId = null;
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
    expect(ctx!.hostIdSource).toBe('legacy-name');
  });

  test('a legacy row whose name does not parse leaves hostId undefined, role still host', async () => {
    // Fail-OPEN on the id (no false 403s), fail-CLOSED on the role.
    keyRow.hostId = null;
    keyRow.name = 'not-a-host-name';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBeUndefined();
    expect(ctx!.hostIdSource).toBeUndefined();
    expect(ctx!.role).toBe('host');
  });

  test('an empty host_id is treated as absent, not as a host id of ""', async () => {
    keyRow.hostId = '';
    keyRow.name = 'host:host_1';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBe('host_1');
  });

  test('neither column nor name ⇒ undefined, never an empty string', async () => {
    keyRow.hostId = null;
    keyRow.name = null;
    const ctx = await authenticate(TOKEN);
    expect(ctx!.hostId).toBeUndefined();
  });
});

describe('non-host keys never pick up a binding', () => {
  test('an ordinary org key with a host-shaped name is not a host credential', async () => {
    // hostId is gated on the key carrying a host scope, so naming your own key
    // "host:h1" buys nothing.
    keyRow.scopes = ['sandboxes:write'];
    keyRow.name = 'host:h1';
    keyRow.hostId = null;
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('org');
    expect(ctx!.hostId).toBeUndefined();
  });

  test('an ordinary org key that somehow carries host_id is still not a host', async () => {
    keyRow.scopes = ['sandboxes:write'];
    keyRow.hostId = 'h1';
    const ctx = await authenticate(TOKEN);
    expect(ctx!.role).toBe('org');
    expect(ctx!.hostId).toBeUndefined();
  });
});
