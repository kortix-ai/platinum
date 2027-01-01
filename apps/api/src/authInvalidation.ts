// A REVOKED CREDENTIAL STOPS WORKING ON EVERY CONTROL-PLANE PROCESS, NOT ONLY
// ON THE ONE THAT REVOKED IT.
//
// authenticate() caches api_keys / bauth_member / bauth_session rows per
// process (authCache.ts), and every revoke path evicts its own process's copy.
// Nothing told the others. Prod runs an EU and a US control plane, and each
// runs two colours for the length of a blue-green swap, so a key revoked on one
// kept authenticating on the rest until their 30 s TTL ran out — measured at
// 30,180 ms EU→US (reports/us-east-repair-2026-09-27.md), and a removed member's
// role the same.
//
// THE MECHANISM. Each revoke appends the cache keys it evicts to
// auth_invalidations IN THE SAME TRANSACTION as the revoke itself
// (recordAuthInvalidations below). Every process polls that table about once a
// second and hands rows it has not seen to invalidateFromRemote(). No new
// dependency, no DB read on the request path: one indexed range read per second
// per process, on the reserved control pool so a request flood cannot starve
// it. LISTEN/NOTIFY is not an option behind the transaction pooler — see
// authCache.ts, "WHY TTL AND NOT PUB/SUB".
//
// THE REPLICA RULE — read the invalidation where the cache reads the row.
// A regional control plane (us-east) reads api_keys from a logically replicated
// copy that lags the home database. Polling the HOME copy of this table would
// learn of a revoke before the local replica holds it: the eviction lands, the
// next request reloads the still-unrevoked row from the replica, and the
// revoked key is cached as valid for a fresh 30 s — the poll would have made it
// worse. So the poll reads `db`'s own database, exactly as the cache's loaders
// do. Because the row was written in the revoke's own transaction, logical
// replication applies the two in ONE downstream transaction, in commit order:
// when the poll can see the invalidation, every loader can already see the
// revoke. A load that was already in flight when the eviction landed is refused
// the store by authCache.ts (note 3a). The table therefore MUST be in the
// pt_global publication; a regional process checks that and alerts when it is
// not (checkReplicated below), because without it the region silently falls
// back to the TTL.
//
// WHICH ROWS ARE NEW. Not `id > cursor`: bigserial ids are allocated at INSERT
// and become visible at COMMIT, so a revoke that took id 41 can commit after one
// that took 42 — a pure id cursor would step over it forever. Each poll reads a
// window of created_at (clock_timestamp() at insert) reaching OVERLAP_MS behind
// the newest row it has seen, and remembers ids inside that window. The window
// is anchored on DATA, not on this process's clock, so a lagging replica or a
// poll outage cannot open a gap: rows that arrive late are still newer than
// the newest one seen before them.
//
// FAIL-SAFE. A failing poll changes nothing but the latency of convergence:
// entries still expire on their TTL, exactly as before this existed. It is
// logged, and alerted once it has failed for longer than a TTL. A batch too big
// to prove complete flushes the whole cache, which can only cost reloads.
import { lt, sql } from 'drizzle-orm';
import * as client from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { authInvalidations } from './db/schema';
import { AUTH_CACHE_ENABLED, invalidateAllFromRemote, invalidateFromRemote } from './authCache';
import { capabilityLost } from './capabilityLoss';

/** How often every process asks. One small indexed read; the convergence bound. */
export const POLL_MS = Math.min(10_000, Math.max(200, parseInt(process.env.PT_AUTH_INVALIDATION_POLL_MS ?? '1000') || 1000));
/** How far behind the newest seen row each poll re-reads, for revokes that
 *  committed after a later one. A revoke transaction's insert is its last
 *  statement, so the real skew is one round trip; a minute is ample. */
const OVERLAP_MS = 60_000;
/** Rows per poll. Prod revokes a handful of credentials a day; reaching this
 *  inside one overlap window flushes the cache rather than paging. */
const BATCH_LIMIT = 5_000;
/** Older rows are worthless (every entry they could describe has expired by
 *  TTL) and are pruned by the global leader. */
const RETENTION = sql`interval '1 hour'`;
const PRUNE_EVERY_MS = 10 * 60_000;
/** A failing poll is a warning once it has outlasted the TTL it stands in for. */
const ALERT_AFTER_MS = 30_000;

/**
 * Record, inside the caller's transaction, the cache keys a revoke is about to
 * evict, so every other process evicts them too. Call it in the SAME
 * transaction as the revoke (that is what makes the replica rule hold) and keep
 * the local evict() calls after commit, as before.
 *
 * `tx` is the transaction (or handle) that wrote the revoke. Keys are
 * authCacheKey.* strings — never a credential. The table is global, like
 * api_keys: inside a dbGlobal transaction it lands in the home database with
 * the revoke. The host and cache-node revokes, whose rows are regional, reach
 * it through inGlobalHalf (db/global.ts), which is that same dbGlobal
 * transaction on a regional control plane and the caller's own one elsewhere.
 */
export async function recordAuthInvalidations(tx: any, keys: Iterable<string>): Promise<void> {
  const unique = [...new Set(keys)].filter((k) => k.length > 0);
  // In slices, so a revoke of tens of thousands of keys never passes the
  // driver's limit on parameters per statement (postgres.js: 65534).
  for (let i = 0; i < unique.length; i += INVALIDATION_INSERT_BATCH) {
    await tx.insert(authInvalidations).values(unique.slice(i, i + INVALIDATION_INSERT_BATCH).map((cacheKey) => ({ cacheKey })));
  }
}
const INVALIDATION_INSERT_BATCH = 1000;

export type InvalidationRow = { id: string | number | bigint; cache_key: string; created_at: Date | string };

/**
 * The cursor logic, with its I/O injected so it can be driven without a
 * database. `read(sinceMs, limit)` returns rows with created_at > sinceMs in
 * (created_at, id) order — or, when sinceMs is null, the rows of the last
 * OVERLAP_MS before the newest one in the table.
 */
export function createAuthInvalidationPoller(deps: {
  read: (sinceMs: number | null, limit: number) => Promise<InvalidationRow[]>;
  invalidate: (keys: string[]) => void;
  invalidateAll: () => void;
  overlapMs?: number;
  limit?: number;
}) {
  const overlapMs = deps.overlapMs ?? OVERLAP_MS;
  const limit = deps.limit ?? BATCH_LIMIT;
  /** Newest created_at seen, on the database's clock. */
  let newestMs: number | null = null;
  /** Raised past a flushed batch so the next poll makes progress (see below). */
  let floorMs = -Infinity;
  /** ids already applied that are still inside the re-read window. */
  const seen = new Map<string, number>();

  async function pollOnce(): Promise<{ applied: number; flushed: boolean }> {
    const sinceMs = newestMs === null ? null : Math.max(newestMs - overlapMs, floorMs);
    const rows = await deps.read(sinceMs, limit);
    if (rows.length >= limit) {
      // Cannot prove this is everything. A flush covers every revoke committed
      // before it — including the rows the limit cut off — and the floor moves
      // the next read past this batch, so a burst bigger than the limit costs
      // one flush, not one per second for as long as it sits in the window.
      deps.invalidateAll();
      seen.clear();
      newestMs = floorMs = Math.max(...rows.map((r) => new Date(r.created_at).getTime()));
      return { applied: rows.length, flushed: true };
    }
    const fresh: string[] = [];
    for (const r of rows) {
      const id = String(r.id);
      if (seen.has(id)) continue;
      const at = new Date(r.created_at).getTime();
      seen.set(id, at);
      fresh.push(r.cache_key);
      if (newestMs === null || at > newestMs) newestMs = at;
    }
    if (fresh.length) deps.invalidate(fresh);
    if (newestMs !== null) {
      const windowStart = newestMs - overlapMs;
      for (const [id, at] of seen) if (at < windowStart) seen.delete(id);
    }
    return { applied: fresh.length, flushed: false };
  }

  return { pollOnce, state: () => ({ newestMs, floorMs, seen: seen.size }) };
}

/** The production read: this process's own database (THE REPLICA RULE), on the
 *  control pool. A namespace import because route suites stub './db/client'
 *  with `{ db }` alone; a missing dbControl falls back rather than crashing. */
async function readLocal(sinceMs: number | null, limit: number): Promise<InvalidationRow[]> {
  return readInvalidations((client as { dbControl?: typeof client.db }).dbControl ?? client.db, sinceMs, limit);
}

/** The poll's query, against whichever database `handle` is. Exported so the
 *  integration test can run it against a simulated lagging replica. */
export async function readInvalidations(
  handle: { execute: (q: ReturnType<typeof sql>) => PromiseLike<unknown> },
  sinceMs: number | null, limit: number,
): Promise<InvalidationRow[]> {
  const since = sinceMs === null ? null : new Date(sinceMs).toISOString();
  const rows = await handle.execute(sql`
    SELECT id, cache_key, created_at
      FROM auth_invalidations
     WHERE created_at > COALESCE(${since}::timestamptz,
             (SELECT max(created_at) FROM auth_invalidations) - make_interval(secs => ${OVERLAP_MS / 1000}))
     ORDER BY created_at, id
     LIMIT ${limit}`);
  return rows as unknown as InvalidationRow[];
}

/**
 * Is auth_invalidations part of this database's pt_global subscription? Only
 * meaningful where the global database is separate (a regional control plane).
 * Adding a table to a publication is an operator step (docs/multi-region-db.md),
 * and missing it fails silently: the poll reads an empty local copy and the
 * region is back on the 30 s TTL. null = could not tell.
 */
async function checkReplicated(): Promise<boolean | null> {
  try {
    const rows = await client.db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_subscription_rel r
          JOIN pg_subscription s ON s.oid = r.srsubid
         WHERE r.srrelid = to_regclass('public.auth_invalidations')
           AND 'pt_global' = ANY(s.subpublications)) AS ok`) as unknown as { ok: boolean }[];
    return rows[0]?.ok === true;
  } catch {
    return null;
  }
}

/** Start the per-process poller. Idempotent; a no-op when the cache is off. */
let started: { stop(): void } | null = null;
export function startAuthInvalidationPoller(): { stop(): void } {
  if (started) return started;
  if (!AUTH_CACHE_ENABLED) return (started = { stop() {} });
  const poller = createAuthInvalidationPoller({
    read: readLocal, invalidate: invalidateFromRemote, invalidateAll: invalidateAllFromRemote,
  });
  let busy = false;
  let failingSince: number | null = null;
  let alerted = false;
  let lastWarnAt = 0;
  const tick = async () => {
    if (busy) return; // a slow poll is not doubled up; the next tick catches up
    busy = true;
    try {
      const { flushed } = await poller.pollOnce();
      if (flushed) console.warn(`[auth-invalidation] more than ${BATCH_LIMIT} invalidations in one window — flushed the credential cache`);
      if (failingSince !== null) {
        console.log(`[auth-invalidation] poll recovered after ${Math.round((Date.now() - failingSince) / 1000)}s`);
        failingSince = null; alerted = false;
      }
    } catch (e: any) {
      const t = Date.now();
      if (failingSince === null) failingSince = t;
      if (t - lastWarnAt >= 60_000) {
        lastWarnAt = t;
        console.warn(`[auth-invalidation] poll failed (${e?.message ?? e}); revocations from other processes fall back to the cache TTL`);
      }
      if (!alerted && t - failingSince >= ALERT_AFTER_MS) {
        alerted = true;
        capabilityLost('auth.invalidation.poll',
          'this control plane cannot read auth_invalidations, so a key revoked or a member removed on ANOTHER ' +
          'control-plane process keeps authenticating here until the 30 s cache TTL. Nothing is lost: the poll ' +
          'resumes from the newest row it saw.',
          { failingForS: Math.round((t - failingSince) / 1000), error: String(e?.message ?? e) }, 'warning');
      }
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, POLL_MS);
  timer.unref?.();

  let replicaTimer: ReturnType<typeof setInterval> | undefined;
  if (GLOBAL_DB_IS_SEPARATE) {
    let warned = false;
    const check = async () => {
      const ok = await checkReplicated();
      if (ok === false && !warned) {
        warned = true;
        capabilityLost('auth.invalidation.unreplicated',
          'auth_invalidations is not in this database\'s pt_global subscription, so revocations made in the home ' +
          'region reach this control plane only by the 30 s cache TTL. Add it on the home database ' +
          '(ALTER PUBLICATION pt_global ADD TABLE auth_invalidations) and refresh this region\'s subscription ' +
          '(ALTER SUBSCRIPTION <name> REFRESH PUBLICATION) — docs/multi-region-db.md.',
          {}, 'warning');
      } else if (ok === true && warned) {
        warned = false;
        console.log('[auth-invalidation] auth_invalidations is now replicated to this region');
      }
    };
    void check();
    replicaTimer = setInterval(() => { void check(); }, PRUNE_EVERY_MS);
    replicaTimer.unref?.();
  }

  return (started = {
    stop() { clearInterval(timer); if (replicaTimer) clearInterval(replicaTimer); started = null; },
  });
}

/**
 * Delete rows past RETENTION. A global-table write, so it runs where the table
 * is writable: under the global leader, through dbGlobal. Never throws.
 */
export async function pruneAuthInvalidations(): Promise<number> {
  try {
    const gone = await dbGlobal.delete(authInvalidations)
      .where(lt(authInvalidations.createdAt, sql`now() - ${RETENTION}`))
      .returning({ id: authInvalidations.id });
    return gone.length;
  } catch (e: any) {
    console.warn(`[auth-invalidation] prune failed: ${e?.message ?? e}`);
    return 0;
  }
}

/** Retention loop; `isLeader` is checked per tick so a lost lease stops it. */
export function startAuthInvalidationRetention(isLeader: () => boolean): void {
  const t = setInterval(() => { if (isLeader()) void pruneAuthInvalidations(); }, PRUNE_EVERY_MS);
  t.unref?.();
}
