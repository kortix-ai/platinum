import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { REPLICATION_STREAK_KEY, bumpReplicationStreak, globalReplicationCheck } from './replicationAlert';

// The real queries against a real PostgreSQL. CI's database has no pt_global
// subscription, which is exactly what a regional database must never be: with
// a separate home URL configured, every tick is down, the streak climbs in
// region_state, and the alert warns at the second tick and pages at the fifth.
// The home side reads this same database's pg_replication_slots, so both
// catalogue queries run as written.
let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  await pg`DELETE FROM region_state WHERE key = ${REPLICATION_STREAK_KEY}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key = ${REPLICATION_STREAK_KEY}`.catch(() => {});
  await pg.end();
});

dbTest('a regional database without its subscription warns on the 2nd tick and pages on the 5th', async () => {
  const deps = { globalUrl: url, ownUrl: 'postgres://this-region.invalid/regional' };
  const severities: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const alerts = await globalReplicationCheck(pg!, deps);
    severities.push(alerts.map((a) => `${a.key}:${a.severity}`).join(',') || '-');
  }
  expect(severities).toEqual(['-', 'global_replication_down:warning', 'global_replication_down:warning',
    'global_replication_down:warning', 'global_replication_down:critical']);
  const [row] = await pg!`SELECT (value->>'streak')::int AS n FROM region_state WHERE key = ${REPLICATION_STREAK_KEY}`;
  expect(row.n).toBe(5);
}, 30_000);

dbTest('one good tick resets the streak', async () => {
  expect(await bumpReplicationStreak(pg!, true)).toBeGreaterThan(0);
  expect(await bumpReplicationStreak(pg!, false)).toBe(0);
  expect(await bumpReplicationStreak(pg!, true)).toBe(1);
});

dbTest('an unreachable home database still yields a verdict, not a throw', async () => {
  await pg!`DELETE FROM region_state WHERE key = ${REPLICATION_STREAK_KEY}`;
  const deps = { globalUrl: 'postgres://nobody@127.0.0.1:1/none', ownUrl: 'postgres://this-region.invalid/regional', timeoutMs: 3_000 };
  await globalReplicationCheck(pg!, deps);
  const alerts = await globalReplicationCheck(pg!, deps);
  expect(alerts.map((a) => a.severity)).toEqual(['warning']);
}, 30_000);
