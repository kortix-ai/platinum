// Regression test for the unauthenticated host-installer secret leak.
//
// GET /install.sh was served to anyone, with no token of any kind, and its body
// embeds fleet-wide operator secrets: PT_S3_ACCESS_KEY / PT_S3_SECRET_KEY, the
// shared PT_VSOCK_PROXY_TOKEN, and — when PT_MIGRATE_SSH_KEY_B64 is set — the
// base64 cluster migration SSH PRIVATE key. `/install/source.tar.gz` was gated
// on a bootstrap token, but that bought nothing: the ungated script had already
// handed over the credentials by the time anyone reached the bundle.
//
// Both endpoints now share one gate (hostBootstrapAuth.ts). This suite pins its
// contract; installGate.guards.test.ts pins that server.ts actually calls it
// before reading any secret.
//
// DB is stubbed — this is about token-state logic, not Postgres.
import { test, expect, mock, beforeEach } from 'bun:test';

const HOUR = 3600_000;

// Rows keyed by token_hash, programmable per-test. `writes` counts any mutating
// call so we can prove the gate never consumes the token.
let rows: Record<string, any> = {};
let lookedUpHash: string | null = null;
let writes = 0;

/** Depth-limited, cycle-safe hunt for the value bound into a drizzle condition. */
function findBoundString(node: any, seen = new Set<any>(), depth = 0): string | null {
  if (depth > 8 || node == null) return null;
  if (typeof node === 'string') return /^[0-9a-f]{64}$/.test(node) || node.startsWith('htok_') ? node : null;
  if (typeof node !== 'object' || seen.has(node)) return null;
  seen.add(node);
  for (const v of Object.values(node)) {
    const hit = findBoundString(v, seen, depth + 1);
    if (hit) return hit;
  }
  return null;
}

mock.module('./db/client', () => {
  const db = {
    select: () => ({
      from() { return this; },
      where(cond: any) {
        // drizzle's eq() builds a cyclic SQL node holding the bound value; walk
        // it for the bound string so we can assert the token is looked up BY
        // HASH, never by plaintext.
        lookedUpHash = findBoundString(cond);
        return this;
      },
      limit() { return Promise.resolve(lookedUpHash && rows[lookedUpHash] ? [rows[lookedUpHash]] : []); },
    }),
    update: () => { writes++; return { set: () => ({ where: async () => undefined }) }; },
    insert: () => { writes++; return { values: async () => undefined }; },
    delete: () => { writes++; return { where: async () => undefined }; },
    execute: async () => { writes++; return []; },
  };
  return { db, sql: {}, url: '' };
});

const { isValidBootstrapToken, denyUnlessBootstrapped, readBootstrapToken, BOOTSTRAP_DENIED } =
  await import('./hostBootstrapAuth');
const { sha256Hex } = await import('./crypto');

/** Register a token row in the stub DB, hashed exactly as the gate hashes it. */
async function seed(token: string, over: Partial<{ usedAt: Date | null; expiresAt: Date }> = {}) {
  rows[await sha256Hex(token)] = {
    id: 'htok_row', tokenHash: await sha256Hex(token), label: null, region: null,
    createdBy: 'test', expiresAt: new Date(Date.now() + HOUR), usedAt: null,
    usedByHostId: null, createdAt: new Date(), ...over,
  };
}

/** Minimal Hono-shaped ctx: header + query. */
const ctx = (o: { header?: string; query?: string } = {}) => ({
  req: {
    header: (n: string) => (n.toLowerCase() === 'authorization' ? o.header : undefined),
    query: (n: string) => (n === 'token' ? o.query : undefined),
  },
});

beforeEach(() => { rows = {}; lookedUpHash = null; writes = 0; });

// ── the leak itself: no credential at all must be refused ───────────────────
test('no authorization header and no token param → denied', async () => {
  expect(await denyUnlessBootstrapped(ctx())).toBe(BOOTSTRAP_DENIED);
});

test('random bearer token (not a bootstrap token) → denied', async () => {
  expect(await denyUnlessBootstrapped(ctx({ header: 'Bearer hunter2' }))).toBe(BOOTSTRAP_DENIED);
});

// A live cluster super-admin key must NOT open this route either: the gate is
// deliberately htok_-only, so the blast radius of a leaked pt_live_ key does not
// extend to "download the fleet's S3 secret".
test('a pt_live_ admin-shaped key → denied (htok_ only)', async () => {
  expect(await denyUnlessBootstrapped(ctx({ header: 'Bearer pt_live_abc_def' }))).toBe(BOOTSTRAP_DENIED);
});

// ── token-state matrix ──────────────────────────────────────────────────────
test('htok_ that is not in the DB → denied', async () => {
  expect(await isValidBootstrapToken('htok_neverminted')).toBe(false);
});

test('expired htok_ → denied', async () => {
  await seed('htok_expired', { expiresAt: new Date(Date.now() - 1000) });
  expect(await isValidBootstrapToken('htok_expired')).toBe(false);
});

test('already-used htok_ → denied', async () => {
  await seed('htok_used', { usedAt: new Date() });
  expect(await isValidBootstrapToken('htok_used')).toBe(false);
});

test('valid unused unexpired htok_ → allowed', async () => {
  await seed('htok_good');
  expect(await isValidBootstrapToken('htok_good')).toBe(true);
  expect(await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_good' }))).toBeNull();
});

// ── the download must not burn the token ────────────────────────────────────
// An operator fetches /install.sh AND /install/source.tar.gz before the host
// ever registers. Consuming on download would break the install on request #2;
// marking used is /internal/hosts/register's job alone.
test('validating does not consume the token (no DB writes, row untouched)', async () => {
  await seed('htok_good');
  await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_good' }));
  await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_good' })); // same token, second endpoint
  expect(writes).toBe(0);
  expect(rows[await sha256Hex('htok_good')].usedAt).toBeNull();
  expect(await isValidBootstrapToken('htok_good')).toBe(true); // still live
});

// ── token is matched by hash, never stored/compared in plaintext ────────────
test('lookup is by sha256 hash of the token', async () => {
  await seed('htok_good');
  await isValidBootstrapToken('htok_good');
  expect(lookedUpHash).toBe(await sha256Hex('htok_good'));
  expect(lookedUpHash).not.toContain('htok_');
});

// ── token extraction ────────────────────────────────────────────────────────
test('header form is accepted, case-insensitively on the scheme', () => {
  expect(readBootstrapToken(ctx({ header: 'Bearer htok_x' }))).toBe('htok_x');
  expect(readBootstrapToken(ctx({ header: 'bearer htok_x' }))).toBe('htok_x');
  expect(readBootstrapToken(ctx({ header: '  Bearer   htok_x  ' }))).toBe('htok_x');
});

// ?token= stays supported for cloud-init/user_data paths that cannot set
// headers — and because the in-script bundle fetch already uses it.
test('query form is accepted as a fallback', () => {
  expect(readBootstrapToken(ctx({ query: 'htok_x' }))).toBe('htok_x');
});

test('header wins over query when both are present', () => {
  expect(readBootstrapToken(ctx({ header: 'Bearer htok_header', query: 'htok_query' }))).toBe('htok_header');
});

// Non-Bearer schemes must not be silently treated as a token.
test('a Basic authorization header is not read as a bootstrap token', async () => {
  expect(readBootstrapToken(ctx({ header: 'Basic aHRva19hZG1pbg==' }))).toBe('');
  expect(await denyUnlessBootstrapped(ctx({ header: 'Basic aHRva19hZG1pbg==' }))).toBe(BOOTSTRAP_DENIED);
});

// ── failure mode is uniform ────────────────────────────────────────────────
// Invalid / expired / used must be indistinguishable, or the response tells an
// unauthenticated prober which of their guesses hit a real row.
test('invalid, expired and used all return the same denial string', async () => {
  await seed('htok_expired', { expiresAt: new Date(Date.now() - 1000) });
  await seed('htok_used', { usedAt: new Date() });
  const denials = await Promise.all([
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_nosuch' })),
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_expired' })),
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_used' })),
    denyUnlessBootstrapped(ctx()),
  ]);
  expect(new Set(denials).size).toBe(1);
  expect(denials[0]).toBe(BOOTSTRAP_DENIED);
});
