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
  expect(await isValidBootstrapToken('htok_NEVERMINTED2345')).toBe(false);
});

test('expired htok_ → denied', async () => {
  await seed('htok_EXPIRED234567AB', { expiresAt: new Date(Date.now() - 1000) });
  expect(await isValidBootstrapToken('htok_EXPIRED234567AB')).toBe(false);
});

test('already-used htok_ → denied', async () => {
  await seed('htok_USED234567ABCDE', { usedAt: new Date() });
  expect(await isValidBootstrapToken('htok_USED234567ABCDE')).toBe(false);
});

test('valid unused unexpired htok_ → allowed', async () => {
  await seed('htok_GOOD234567ABCDE');
  expect(await isValidBootstrapToken('htok_GOOD234567ABCDE')).toBe(true);
  expect(await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_GOOD234567ABCDE' }))).toBeNull();
});

// ── the download must not burn the token ────────────────────────────────────
// An operator fetches /install.sh AND /install/source.tar.gz before the host
// ever registers. Consuming on download would break the install on request #2;
// marking used is /internal/hosts/register's job alone.
test('validating does not consume the token (no DB writes, row untouched)', async () => {
  await seed('htok_GOOD234567ABCDE');
  await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_GOOD234567ABCDE' }));
  await denyUnlessBootstrapped(ctx({ header: 'Bearer htok_GOOD234567ABCDE' })); // same token, second endpoint
  expect(writes).toBe(0);
  expect(rows[await sha256Hex('htok_GOOD234567ABCDE')].usedAt).toBeNull();
  expect(await isValidBootstrapToken('htok_GOOD234567ABCDE')).toBe(true); // still live
});

// ── token is matched by hash, never stored/compared in plaintext ────────────
test('lookup is by sha256 hash of the token', async () => {
  await seed('htok_GOOD234567ABCDE');
  await isValidBootstrapToken('htok_GOOD234567ABCDE');
  expect(lookedUpHash).toBe(await sha256Hex('htok_GOOD234567ABCDE'));
  expect(lookedUpHash).not.toContain('htok_');
});

// ── malformed tokens are rejected without touching the database ─────────────
// /install.sh is unauthenticated by nature, so everything reaching it is
// attacker-controlled. Pre-gate the route did zero DB work; junk must not turn
// into queries (nor into a sha256 over an arbitrarily long supplied string).
test('junk that cannot be a token never reaches the DB', async () => {
  const junk = [
    '', 'htok_', 'htok_short', 'hunter2', 'pt_live_a_b',
    'htok_' + 'A'.repeat(129),          // over the length bound
    'htok_has-a-dash', 'htok_has_underscore', "htok_' OR '1'='1",
    'htok_sp ace', 'htok_new\nline', 'htok_' + 'A'.repeat(100_000),
  ];
  for (const t of junk) {
    lookedUpHash = null;
    expect(await isValidBootstrapToken(t), `${t.slice(0, 24)} should be rejected`).toBe(false);
    expect(lookedUpHash, `${t.slice(0, 24)} reached the DB`).toBeNull();
  }
});

// The shape check must never reject a token this system actually issues.
// Both mint sites are `htok_` + 16 chars of the base32 alphabet
// (cluster.ts b32(16), providers.ts randomB32(16)).
test('real minted token shapes still reach the DB', async () => {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  for (let i = 0; i < 50; i++) {
    const secret = Array.from({ length: 16 }, (_, j) => B32[(i * 7 + j * 3) % 32]).join('');
    const token = `htok_${secret}`;
    lookedUpHash = null;
    await isValidBootstrapToken(token);
    // Read through a cast: TS narrows the variable to `null` from the
    // assignment above, not seeing that the mocked db.where() reassigns it.
    expect(lookedUpHash as string | null, `${token} was rejected before the DB`)
      .toBe(await sha256Hex(token));
  }
});

// ── token extraction ────────────────────────────────────────────────────────
test('header form is accepted, case-insensitively on the scheme', () => {
  expect(readBootstrapToken(ctx({ header: 'Bearer htok_XXXX234567ABCDE' }))).toBe('htok_XXXX234567ABCDE');
  expect(readBootstrapToken(ctx({ header: 'bearer htok_XXXX234567ABCDE' }))).toBe('htok_XXXX234567ABCDE');
  expect(readBootstrapToken(ctx({ header: '  Bearer   htok_XXXX234567ABCDE  ' }))).toBe('htok_XXXX234567ABCDE');
});

// ?token= stays supported for cloud-init/user_data paths that cannot set
// headers — and because the in-script bundle fetch already uses it.
test('query form is accepted as a fallback', () => {
  expect(readBootstrapToken(ctx({ query: 'htok_XXXX234567ABCDE' }))).toBe('htok_XXXX234567ABCDE');
});

test('header wins over query when both are present', () => {
  expect(readBootstrapToken(ctx({ header: 'Bearer htok_HEADER234567ABC', query: 'htok_QUERY234567ABCD' }))).toBe('htok_HEADER234567ABC');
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
  await seed('htok_EXPIRED234567AB', { expiresAt: new Date(Date.now() - 1000) });
  await seed('htok_USED234567ABCDE', { usedAt: new Date() });
  const denials = await Promise.all([
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_NOSUCH234567ABC' })),
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_EXPIRED234567AB' })),
    denyUnlessBootstrapped(ctx({ header: 'Bearer htok_USED234567ABCDE' })),
    denyUnlessBootstrapped(ctx()),
  ]);
  expect(new Set(denials).size).toBe(1);
  expect(denials[0]).toBe(BOOTSTRAP_DENIED);
});
