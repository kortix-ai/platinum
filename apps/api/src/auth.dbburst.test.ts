// A burst of dropped database connections must not shed hosts that are
// already verified.
//
// Prod, 2026-10-30: the managed Postgres closed a dozen pooled connections
// within a second, twice. Host agents got `503 overloaded` on
// /internal/hosts/:id/vol/commits. The auth lane wrapped the whole credential
// check, cache hits included, and every request for a key whose cached row had
// just expired ran its own lookup into the stalled pool — a few hosts filled
// the 'internal' lane and everyone behind them waited out the grace.
//
// Pinned here: a cache hit takes no slot; concurrent misses share one lookup; a
// verified row is served past its TTL (bounded) only while the database cannot
// answer; revocation and negative answers are never papered over.

import { test, expect, mock, describe, beforeEach, afterEach } from 'bun:test';
import { sha256Hex } from './crypto';
import { apiKeys } from './db/schema';

// Built at runtime so no credential-shaped literal sits in the source.
const tok = (pub: string) => ['pt', 'live', pub, 'SECRETPART'].join('_');
const pfx = (pub: string) => ['pt', 'live', pub].join('_');

const HOSTS = ['HOSTAAAA', 'HOSTBBBB', 'HOSTCCCC'];
const rows = new Map<string, any>();

// What the api_keys read does right now.
type Mode = { kind: 'ok' } | { kind: 'drop'; afterMs: number } | { kind: 'hang' };
let mode: Mode = { kind: 'ok' };
let reads = 0;
const hung: Array<() => void> = [];

function connectionClosed(): Error {
  return Object.assign(new Error('write CONNECTION_CLOSED db.example:6432'), { code: 'CONNECTION_CLOSED' });
}

mock.module('./db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      let wanted: string | undefined;
      const chain: any = {
        from(value: any) { table = value; return this; },
        where(cond: any) {
          // Recover the prefix the query is for from drizzle's SQL params.
          const walk = (n: any): void => {
            if (!n || typeof n !== 'object' || wanted) return;
            if (typeof n.value === 'string' && n.value.startsWith('pt_live_')) { wanted = n.value; return; }
            for (const c of n.queryChunks ?? []) walk(c);
          };
          walk(cond);
          return this;
        },
        orderBy() { return this; },
        async limit() {
          if (table !== apiKeys) return [];
          reads++;
          if (mode.kind === 'hang') await new Promise<void>((r) => hung.push(r));
          if (mode.kind === 'drop') { await Bun.sleep(mode.afterMs); throw connectionClosed(); }
          const row = wanted ? rows.get(wanted) : undefined;
          return row ? [row] : [];
        },
      };
      return chain;
    },
    update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined }) }) }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { authenticate } = await import('./auth');
const {
  __clearAuthCacheForTests, __setClockForTests, __resetClockForTests, evict, invalidateFromRemote,
  authCacheKey, authCacheStats, STALE_GRACE_MS,
} = await import('./authCache');
const { __resetLanesForTest, authSemaphoreCounters } = await import('./authSemaphore');

const TTL_HIT_MS = 30_000;
let t = 1_000_000;

beforeEach(async () => {
  __clearAuthCacheForTests();
  __resetLanesForTest();
  t = 1_000_000;
  __setClockForTests(() => t);
  mode = { kind: 'ok' };
  reads = 0;
  rows.clear();
  for (const [i, pub] of HOSTS.entries()) {
    rows.set(pfx(pub), {
      id: `key_${i}`, orgId: 'org_admin', userId: null, prefix: pfx(pub),
      hash: await sha256Hex(tok(pub)), scopes: ['host:*'], name: `host:host_${i}`,
      hostId: `host_${i}`, cacheNodeId: null, storageNodeId: null, revokedAt: null, expiresAt: null,
    });
  }
  process.env.PT_AUTH_MAX_CONC_INTERNAL = '2';
});

afterEach(() => {
  for (const r of hung.splice(0)) r();
  __resetClockForTests();
  delete process.env.PT_AUTH_MAX_CONC_INTERNAL;
});

async function verifyAll(): Promise<void> {
  for (const pub of HOSTS) expect((await authenticate(tok(pub), 'internal'))!.role).toBe('host');
}

describe('a burst of dropped connections', () => {
  test('already-verified hosts see 0 overloaded responses; refreshes fail, rows are served', async () => {
    await verifyAll();
    expect(reads).toBe(3);
    t += TTL_HIT_MS + 1;                                 // every row due for refresh
    mode = { kind: 'drop', afterMs: 40 };                // every read dies on a dropped connection
    const shedBefore = authSemaphoreCounters().internal;

    // 600 concurrent host calls against a lane of 2.
    const results = await Promise.all(Array.from({ length: 600 }, (_, i) =>
      authenticate(tok(HOSTS[i % 3]), 'internal').then((a) => a, (e) => e)));

    const errors = results.filter((r) => r instanceof Error);
    expect(errors).toEqual([]);
    expect(results.every((r: any, i) => r.role === 'host' && r.hostId === `host_${i % 3}`)).toBe(true);
    expect(authSemaphoreCounters().internal).toBe(shedBefore);
    expect(reads - 3).toBeLessThanOrEqual(3);            // one shared refresh per key, not one per request
    expect(authCacheStats().staleServed).toBeGreaterThan(0);
  });

  test('cache hits take no slot: a lane held by stalled reads still admits verified hosts', async () => {
    await verifyAll();
    mode = { kind: 'hang' };
    // Two unknown keys stall in the database and hold both 'internal' slots.
    const stalled = [authenticate(tok('UNKNOWN1'), 'internal'), authenticate(tok('UNKNOWN2'), 'internal')]
      .map((p) => p.catch((e) => e));
    await Bun.sleep(5);
    const t0 = performance.now();
    const ok = await Promise.all(Array.from({ length: 200 }, (_, i) => authenticate(tok(HOSTS[i % 3]), 'internal')));
    expect(ok.every((a) => a?.role === 'host')).toBe(true);
    expect(performance.now() - t0).toBeLessThan(250);    // did not queue behind the stalled slots
    for (const r of hung.splice(0)) r();
    await Promise.all(stalled);
  });

  test('a host never verified on this process gets a retryable error, never a pass', async () => {
    mode = { kind: 'drop', afterMs: 1 };
    const err = await authenticate(tok(HOSTS[0]), 'internal').catch((e) => e);
    expect(err?.code).toBe('CONNECTION_CLOSED');
  });

  test('the grace is bounded: past TTL + grace a failing refresh fails the request', async () => {
    await verifyAll();
    t += TTL_HIT_MS + STALE_GRACE_MS + 1;
    mode = { kind: 'drop', afterMs: 1 };
    const err = await authenticate(tok(HOSTS[0]), 'internal').catch((e) => e);
    expect(err?.code).toBe('CONNECTION_CLOSED');
  });

  test('a revoke on this process stops the key at once, database up or down', async () => {
    await verifyAll();
    evict(authCacheKey.apiKey(pfx(HOSTS[0])));          // what every revoke path calls after commit
    mode = { kind: 'drop', afterMs: 1 };
    const err = await authenticate(tok(HOSTS[0]), 'internal').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err?.role).toBeUndefined();
    // The other hosts are unaffected.
    expect((await authenticate(tok(HOSTS[1]), 'internal'))!.role).toBe('host');
  });

  test('a revoke from another process stops the key the same way', async () => {
    await verifyAll();
    t += TTL_HIT_MS + 1;
    invalidateFromRemote([authCacheKey.apiKey(pfx(HOSTS[2]))]);
    mode = { kind: 'drop', afterMs: 1 };
    await expect(authenticate(tok(HOSTS[2]), 'internal')).rejects.toBeInstanceOf(Error);
  });

  test('a revoke that lands while a refresh is in flight is not undone by the join', async () => {
    await verifyAll();
    t += TTL_HIT_MS + 1;
    mode = { kind: 'hang' };
    const first = authenticate(tok(HOSTS[0]), 'internal');           // starts the shared refresh
    await Bun.sleep(1);
    evict(authCacheKey.apiKey(pfx(HOSTS[0])));
    rows.delete(pfx(HOSTS[0]));                                      // revoked in the database
    const after = authenticate(tok(HOSTS[0]), 'internal');           // must NOT join or get the stale row
    await Bun.sleep(1);
    for (const r of hung.splice(0)) r();
    await first;
    expect(await after).toBeNull();
  });

  test('when the database answers, its answer wins over the old row', async () => {
    await verifyAll();
    t += TTL_HIT_MS + 1;
    rows.delete(pfx(HOSTS[1]));                                      // revoked elsewhere, no invalidation seen
    expect(await authenticate(tok(HOSTS[1]), 'internal')).toBeNull();
  });

  test('a wrong secret against a stale row still fails the hash compare', async () => {
    await verifyAll();
    t += TTL_HIT_MS + 1;
    mode = { kind: 'drop', afterMs: 1 };
    const forged = ['pt', 'live', HOSTS[0], 'WRONGSECRET'].join('_');
    expect(await authenticate(forged, 'internal')).toBeNull();
  });
});
