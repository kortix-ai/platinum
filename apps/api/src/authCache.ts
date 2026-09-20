// Per-process credential cache for authenticate().
//
// WHY THIS EXISTS
// authenticate() had no cache except the process-lifetime cachedAdminOrgId, so
// EVERY authenticated request paid sequential Postgres round trips before a
// handler ran: api_keys by prefix (auth.ts), then bauth_member for a
// user-attributed key. The CP sits on Scaleway Amsterdam and the database is on
// AWS Frankfurt — measured 13.75 ms per round trip, ~16.3 ms including the
// pooler — so that is ~27-33 ms of pure network on every call, and it is the
// bulk of a 55-70 ms /v1/sandboxes.
//
// It also decides whether a second region is possible at all. From a US control
// plane the same round trip is 89.6 ms: a machine key costs 90 ms, a
// user-attributed key 179 ms, and a browser session up to 358 ms — before any
// work. Cached, all of them cost nothing.
//
// WHAT MAKES THIS SAFE (read before changing anything here)
//
//   1. A CACHE HIT IS STILL A REAL CREDENTIAL CHECK. We cache the api_keys ROW,
//      including its hash — never a verdict, never the token. authenticate()
//      still computes sha256(token) and compares it with ctEq on every single
//      request. A stolen prefix gets you a row you cannot authenticate against.
//      This is the difference between a credential cache and an allowlist.
//
//   2. EXPIRY IS ENFORCED FROM THE CACHED ROW, not by eviction. expiresAt rides
//      along and authenticate() checks it per request, so a key that expires
//      mid-TTL starts failing immediately rather than at the next refresh.
//
//   3. REVOCATION IS EXACT IN-PROCESS. Every revoke path calls evict() in the
//      same transaction scope, so the CP that performed it never serves a stale
//      row — not "within 30 s", but on the next request. The TTL is a backstop
//      for the one case that cannot be signalled: another process.
//
//   4. NEGATIVE ENTRIES ARE SHORT AND SEPARATE. A miss caches for 3 s, not 30.
//      An unknown key must not be cheap to probe, and a key minted a moment ago
//      must not 401 for half a minute.
//
//   5. THE CACHED ROW CANNOT GO STALE IN A WAY THAT MATTERS. api_keys rows are
//      immutable after mint — verified: there is no PATCH/PUT route, and the
//      only UPDATE outside revocation is `lastUsedAt`, a UX hint that no
//      authorization decision reads. So the row you cached is the row that
//      exists, until it is revoked (which evicts). If a scope/name edit route
//      is ever added, it MUST evict here.
//
//   6. SINGLE-USE CREDENTIALS ARE NEVER CACHED. Bootstrap tokens (htok_) are
//      consumed by /register; caching one would let it be redeemed twice. They
//      do not enter this module at all.
//
// WHY TTL AND NOT PUB/SUB
// The obvious answer is LISTEN/NOTIFY, and it is unavailable: prod talks to
// Postgres through a PgBouncer transaction pooler, which has no stable backend
// to deliver an asynchronous notification to. The codebase already learned this
// — apps/edge/src/server.ts documents its pt_token_revoked listener as
// "no-op/dropped behind a pooler" with a 30 s poll as the real mechanism, and
// commandWake.ts rules out LISTEN/NOTIFY for the same reason. E2B reaches the
// same shape from a different direction: their orchestrator cache reconciles on
// a 20 s ticker rather than trusting pushes.
//
// MULTI-REGION SEAM
// With one control plane, in-process eviction is exact and the TTL never
// matters. With two, a revoke on the EU CP must reach the US CP, and the
// answer is a polled invalidations table — NOT a new dependency. That hooks in
// at exactly one place, invalidateFromRemote() below, which is why eviction is
// funnelled through a single function today even though it has one caller.

/** Positive entries. Long enough to erase the round trip, short enough that a
 *  cross-process change converges without anyone thinking about it. */
const TTL_HIT_MS = 30_000;
/** Negative entries. Deliberately an order of magnitude shorter — see note 4. */
const TTL_MISS_MS = 3_000;
/** Hard ceiling on entries, so a key-probing flood cannot grow the heap. The
 *  real working set is tiny (prod: 37 active keys, 25 memberships), so this is
 *  a bound on abuse, not on normal load. */
const MAX_ENTRIES = 10_000;

/** Off switch. A cache on the auth hot path is exactly the kind of change that
 *  should be revertible without a deploy, and it doubles as the A/B control for
 *  benchmarking: same binary, one flag, no other variable. */
const ENABLED = process.env.PT_AUTH_CACHE !== '0';

type Entry<T> = { value: T | null; expiresAt: number };

const store = new Map<string, Entry<unknown>>();

let hits = 0;
let misses = 0;
let evictions = 0;

/** Wall clock, isolated so tests can drive expiry deterministically. */
let now = () => Date.now();
export function __setClockForTests(fn: () => number): void { now = fn; }
export function __resetClockForTests(): void { now = () => Date.now(); }

/**
 * Read through the cache.
 *
 * `loader` returns the row, or null when the credential does not exist. Both
 * outcomes are cached — the null at a much shorter TTL — because an
 * unauthenticated flood would otherwise hit Postgres on every request, which is
 * the cheapest denial-of-service in the system.
 *
 * A loader that THROWS is never cached. A transient database error must not
 * turn into 3 s of confident 401s.
 */
export async function cached<T>(key: string, loader: () => Promise<T | null>): Promise<T | null> {
  if (!ENABLED) return loader();

  const hit = store.get(key);
  if (hit && hit.expiresAt > now()) {
    hits++;
    return hit.value as T | null;
  }
  misses++;
  const value = await loader();
  // Re-check the budget at insert time rather than on read: eviction is the
  // rare path and must not cost anything on a hit.
  if (store.size >= MAX_ENTRIES) evictOldest();
  store.set(key, { value, expiresAt: now() + (value === null ? TTL_MISS_MS : TTL_HIT_MS) });
  return value;
}

/**
 * Drop one entry. Called by every revoke/rotate/removal path so the CP that
 * made the change never serves its own stale row.
 *
 * Deliberately a no-op when the key is absent — callers should not have to know
 * whether a credential was ever cached, and a revoke of something never used
 * must not throw inside a transaction.
 */
export function evict(key: string): void {
  if (store.delete(key)) evictions++;
}

/** Drop every entry whose key starts with `prefix`. For changes that invalidate
 *  a family at once — removing a member invalidates their role in that org, and
 *  every key they minted. */
export function evictPrefix(prefix: string): void {
  for (const k of store.keys()) if (k.startsWith(prefix)) evict(k);
}

/**
 * The multi-region seam. Today nothing calls this: one control plane means
 * evict() is already exact. When a second CP exists, a poller reads new rows
 * from an invalidations table and feeds them here — the cache itself does not
 * change, and neither does any call site in auth.ts.
 */
export function invalidateFromRemote(keys: string[]): void {
  for (const k of keys) evict(k);
}

/** Oldest-expiry-first eviction. O(n) over a bounded map, on a path that only
 *  runs when something is abusing us. */
function evictOldest(): void {
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (const [k, v] of store) {
    if (v.expiresAt < oldestAt) { oldestAt = v.expiresAt; oldestKey = k; }
  }
  if (oldestKey) evict(oldestKey);
}

/** Cache keys. Centralised so a call site cannot invent a key that eviction
 *  will then fail to match — the failure mode would be a credential that stays
 *  valid after revocation, which is the one bug this module must not have. */
export const authCacheKey = {
  apiKey: (prefix: string) => `apikey:${prefix}`,
  member: (orgId: string, userId: string) => `member:${orgId}:${userId}`,
  /** Every entry belonging to one org's membership, for bulk removal. */
  memberOrgPrefix: (orgId: string) => `member:${orgId}:`,
  /** The authoritative bauth_session row (active org, impersonation). */
  session: (sessionId: string) => `session:${sessionId}`,
};

/** How long a session row may be served from memory. Short on purpose: an org
 *  switch made on ANOTHER control plane becomes visible within this window, and
 *  the process that made the switch evicts its own entry, so locally it is
 *  immediate as before. Five seconds is one dashboard navigation, not one
 *  session. */
export const TTL_SESSION_MS = 5_000;

/** The session cache is OPT-IN, per control plane (PT_SESSION_CACHE=1).
 *
 *  Off, authenticate() re-reads bauth_session on every dashboard request, so a
 *  revoked session is refused on the very next request — the guarantee
 *  auth.session-membership.test.ts pins, and the right default next to the
 *  database (13 ms). On, a revocation made outside this process (better-auth's
 *  sign-out-everywhere, an admin revoke) is honoured within TTL_SESSION_MS, and
 *  org switches made HERE stay immediate because api/auth.ts evicts the key. That
 *  trade is worth making only where the round trip is the problem: a control
 *  plane ~90 ms from the database. Set it in that node's /etc/platinum/node.env. */
export const SESSION_CACHE_ENABLED = process.env.PT_SESSION_CACHE === '1';

/**
 * Read through the cache, caching ONLY a non-null answer, at the caller's TTL.
 *
 * For rows where "absent" is a security verdict rather than a fact about the
 * world: a missing bauth_session row means the session was REVOKED, and the
 * caller fails closed on it. Caching that null — even for 3 s — would be a
 * negative cache on a revocation check, which is the wrong direction; caching
 * the positive row for a few seconds merely delays the next revocation check by
 * that long, which is the same window the cookie cache already allows.
 *
 * A loader that throws is never cached, as in cached().
 */
export async function cachedPositive<T>(key: string, ttlMs: number, loader: () => Promise<T | null>): Promise<T | null> {
  if (!ENABLED) return loader();
  const hit = store.get(key);
  if (hit && hit.expiresAt > now() && hit.value !== null) {
    hits++;
    return hit.value as T;
  }
  misses++;
  const value = await loader();
  if (value === null) return null;
  if (store.size >= MAX_ENTRIES) evictOldest();
  store.set(key, { value, expiresAt: now() + ttlMs });
  return value;
}

export function authCacheStats(): {
  enabled: boolean; size: number; hits: number; misses: number; evictions: number; hitRate: number;
} {
  const total = hits + misses;
  return { enabled: ENABLED, size: store.size, hits, misses, evictions, hitRate: total ? hits / total : 0 };
}

/** Full reset. Tests only — production eviction is per-key on purpose. */
export function __clearAuthCacheForTests(): void {
  store.clear();
  hits = 0; misses = 0; evictions = 0;
}
