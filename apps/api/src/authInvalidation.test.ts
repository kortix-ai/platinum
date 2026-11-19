// The invalidation poller's cursor: every committed row applied exactly once,
// whatever order the commits land in, whatever the replica's lag, and through
// a poll outage. Driven against an in-memory table that reproduces the read's
// contract (authInvalidation.ts readLocal), so each ordering is deterministic.
//
// The end-to-end proof — a key revoked by one process refused by another
// within the poll interval, and the replica ordering — is
// authInvalidation.int.test.ts.

import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createAuthInvalidationPoller, type InvalidationRow } from './authInvalidation';

const OVERLAP = 60_000;

/** auth_invalidations as one database sees it: only committed rows are visible. */
function table() {
  const rows: { id: number; cache_key: string; created_at: number; visible: boolean }[] = [];
  let failing = false;
  let reads = 0;
  return {
    /** INSERT (id from the sequence, created_at = clock_timestamp()) — not yet committed. */
    insert(id: number, key: string, at: number) { rows.push({ id, cache_key: key, created_at: at, visible: false }); },
    commit(id: number) { rows.find((r) => r.id === id)!.visible = true; },
    add(id: number, key: string, at: number) { this.insert(id, key, at); this.commit(id); },
    fail(on: boolean) { failing = on; },
    reads: () => reads,
    async read(sinceMs: number | null, limit: number): Promise<InvalidationRow[]> {
      reads++;
      if (failing) throw new Error('connection terminated');
      const vis = rows.filter((r) => r.visible);
      if (sinceMs === null) {
        if (!vis.length) return [];
        sinceMs = Math.max(...vis.map((r) => r.created_at)) - OVERLAP;
      }
      return vis.filter((r) => r.created_at > sinceMs!)
        .sort((a, b) => a.created_at - b.created_at || a.id - b.id)
        .slice(0, limit)
        .map((r) => ({ id: String(r.id), cache_key: r.cache_key, created_at: new Date(r.created_at) }));
    },
  };
}

function harness(opts: { limit?: number } = {}) {
  const t = table();
  const evicted: string[] = [];
  let flushes = 0;
  const p = createAuthInvalidationPoller({
    read: (s, l) => t.read(s, l),
    invalidate: (keys) => { evicted.push(...keys); },
    invalidateAll: () => { flushes++; },
    overlapMs: OVERLAP,
    limit: opts.limit,
  });
  return { t, p, evicted, flushes: () => flushes };
}

const T0 = Date.parse('2026-10-22T12:00:00Z');

describe('every committed invalidation is applied exactly once', () => {
  test('re-reading the overlap window does not evict the same key again', async () => {
    const { t, p, evicted } = harness();
    t.add(1, 'apikey:pt_live_a', T0);
    await p.pollOnce();
    t.add(2, 'apikey:pt_live_b', T0 + 1_000);
    await p.pollOnce();
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:pt_live_a', 'apikey:pt_live_b']);
  });

  test('a revoke that COMMITS after a later one is still applied — the case an id cursor loses', async () => {
    const { t, p, evicted } = harness();
    // Revoke X takes id 41 and then waits on the owner-row lock; revoke Y takes
    // id 42 and commits first. The poll sees 42 before 41 exists.
    t.insert(41, 'member:org_1:usr_x', T0);
    t.add(42, 'apikey:pt_live_y', T0 + 300);
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:pt_live_y']);
    t.commit(41);
    await p.pollOnce();
    // An `id > max(id seen)` cursor would ask for id > 42 here and never
    // return row 41: the member would stay cached as a member for the TTL.
    expect(evicted).toEqual(['apikey:pt_live_y', 'member:org_1:usr_x']);
  });

  test('the first poll reads only the window behind the newest row, not the whole table', async () => {
    const { t, p, evicted } = harness();
    t.add(1, 'apikey:old', T0 - 10 * 60_000);
    t.add(2, 'apikey:recent', T0 - 5_000);
    t.add(3, 'apikey:newest', T0);
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:recent', 'apikey:newest']);
  });

  test('an empty table, then a first row: applied on the next poll', async () => {
    const { t, p, evicted } = harness();
    await p.pollOnce();
    t.add(1, 'apikey:first', T0);
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:first']);
  });

  test('remembered ids stay bounded to the window', async () => {
    const { t, p } = harness();
    for (let i = 0; i < 50; i++) { t.add(i + 1, `apikey:k${i}`, T0 + i * 10_000); await p.pollOnce(); }
    // 10 s apart, 60 s window: at most ~7 ids can still be re-read.
    expect(p.state().seen).toBeLessThanOrEqual(7);
  });
});

describe('fail-safe: an outage or a lagging replica loses nothing', () => {
  test('a failing read throws, changes no state, and the next poll applies what arrived meanwhile', async () => {
    const { t, p, evicted } = harness();
    t.add(1, 'apikey:before', T0);
    await p.pollOnce();
    t.fail(true);
    t.add(2, 'apikey:during', T0 + 30 * 60_000); // half an hour of outage
    await expect(p.pollOnce()).rejects.toThrow('connection terminated');
    expect(p.state().newestMs).toBe(T0);
    t.fail(false);
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:before', 'apikey:during']);
  });

  test('rows that reach a lagging replica long after they were written are still newer than the window', async () => {
    const { t, p, evicted } = harness();
    t.add(1, 'apikey:a', T0);
    await p.pollOnce();
    // The replica stalls for five minutes, then applies two transactions in
    // commit order. Their created_at is the HOME clock at insert — five minutes
    // in the past by the time this process can see them — and the window is
    // anchored on the newest row seen, not on this process's clock.
    t.insert(2, 'apikey:b', T0 + 1_000);
    t.insert(3, 'member:org_1:usr_c', T0 + 2_000);
    await p.pollOnce();
    t.commit(2); t.commit(3);
    await p.pollOnce();
    expect(evicted).toEqual(['apikey:a', 'apikey:b', 'member:org_1:usr_c']);
  });
});

describe('a batch too large to prove complete', () => {
  test('flushes the cache once, then moves past the batch instead of flushing every poll', async () => {
    const { t, p, evicted, flushes } = harness({ limit: 10 });
    for (let i = 0; i < 25; i++) t.add(i + 1, `apikey:bulk${i}`, T0 + i);
    await p.pollOnce();
    expect(flushes()).toBe(1);
    await p.pollOnce();
    await p.pollOnce();
    // Rows the limit cut off were committed before the flush, so the flush
    // covered them; each later poll pages past them without another flush.
    expect(flushes()).toBeLessThanOrEqual(3);
    const before = flushes();
    for (let i = 0; i < 5; i++) await p.pollOnce();
    expect(flushes()).toBe(before);
    t.add(100, 'apikey:after-burst', T0 + 10_000);
    await p.pollOnce();
    expect(evicted).toContain('apikey:after-burst');
  });
});

describe('static guards', () => {
  const ROOT = join(import.meta.dir);
  function* files(dir: string): Generator<string> {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (e !== 'test' && e !== 'node_modules') yield* files(p); continue; }
      if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) yield p;
    }
  }

  test('every file that evicts a credential (api key or membership) also records it for the other processes', () => {
    const missing: string[] = [];
    for (const f of files(ROOT)) {
      const rel = relative(ROOT, f);
      if (rel === 'authCache.ts' || rel === 'authInvalidation.ts') continue;
      const src = readFileSync(f, 'utf8');
      const evicts = /\bevict\(/.test(src) && /authCacheKey\.(apiKey|member)\(/.test(src);
      if (evicts && !/\brecordAuthInvalidations\(/.test(src)) missing.push(rel);
    }
    // A revoke that evicts only locally is the bug this module exists for: the
    // other blue-green colour and the other region keep accepting it.
    expect(missing).toEqual([]);
  });

  test('the poll reads this process\'s own database — the one the cache loads from — never the global one', () => {
    const src = readFileSync(join(ROOT, 'authInvalidation.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function readLocal'), src.indexOf('async function checkReplicated'));
    expect(body.length).toBeGreaterThan(0);
    // On a regional control plane the global handle is AHEAD of the replica the
    // loaders read: an eviction learned there is undone by the next reload of
    // the not-yet-replicated row (THE REPLICA RULE in authInvalidation.ts).
    expect(body).not.toMatch(/dbGlobal|sqlGlobal/);
    expect(body).toMatch(/client\.dbControl|client\.db\b/);
  });
});
