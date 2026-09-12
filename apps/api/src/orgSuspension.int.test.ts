// getOrgSuspension() against a REAL Postgres.
//
// These have to be integration tests: the whole point of the module is a SQL
// predicate (`expires_at > now()`) plus a cache whose lifetime is clamped by a
// value that comes out of that same row. A mocked query builder would happily
// "pass" while returning a lapsed suspension forever, which is precisely the
// failure this file exists to catch.
//
// Isolation: the suite owns a throwaway schema with its own org_suspensions,
// reached by pinning search_path on a single-connection client, so it never
// reads or writes the ambient dev database. (Same shape as
// auth.adminorg.int.test.ts.)

import { expect, mock, beforeEach, afterAll, describe } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { url } from './db/client';
import { DB_READY, dbTest } from './test/integration';

const SCHEMA = `pt_test_orgsusp_${Math.random().toString(36).slice(2, 8)}`;

const root = postgres(url, { max: 1, prepare: false });
const pg = postgres(url, { max: 1, prepare: false, connection: { search_path: `${SCHEMA},public` } });

if (DB_READY) {
  await root`CREATE SCHEMA IF NOT EXISTS ${root(SCHEMA)}`;
  // No FK to bauth_organization: this suite is testing the predicate and the
  // cache, not referential integrity, and pulling the org table in would couple
  // it to unrelated schema churn.
  await root.unsafe(`
    CREATE TABLE IF NOT EXISTS ${SCHEMA}.org_suspensions (
      org_id              text PRIMARY KEY,
      reason              text NOT NULL,
      suspended_at        timestamptz NOT NULL DEFAULT now(),
      suspended_by        text,
      expires_at          timestamptz NOT NULL,
      cleanup_grace_hours integer
    )`);
}

mock.module('./db/client', () => ({ db: drizzle(pg), sql: pg, url }));

const { getOrgSuspension, isOrgSuspended, invalidateOrgSuspension, _resetOrgSuspensionCache } =
  await import('./orgSuspension');

async function suspend(orgId: string, opts: { minutesFromNow?: number; reason?: string; graceHours?: number | null } = {}) {
  const mins = opts.minutesFromNow ?? 60;
  await pg`
    INSERT INTO org_suspensions (org_id, reason, expires_at, cleanup_grace_hours)
    VALUES (${orgId}, ${opts.reason ?? 'test suspension'},
            now() + ${`${mins} minutes`}::interval, ${opts.graceHours ?? null})
    ON CONFLICT (org_id) DO UPDATE
      SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at,
          cleanup_grace_hours = EXCLUDED.cleanup_grace_hours`;
}

beforeEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM org_suspensions`;
  _resetOrgSuspensionCache();
});

afterAll(async () => {
  if (DB_READY) await root.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pg.end();
  await root.end();
});

describe('getOrgSuspension', () => {
  dbTest('an org with no row is not suspended', async () => {
    expect(await getOrgSuspension('org_none')).toBeNull();
    expect(await isOrgSuspended('org_none')).toBe(false);
  });

  dbTest('a live suspension is returned with its reason and grace', async () => {
    await suspend('org_live', { reason: 'payment dispute', graceHours: 12 });
    const s = await getOrgSuspension('org_live');
    expect(s).not.toBeNull();
    expect(s!.reason).toBe('payment dispute');
    expect(s!.cleanupGraceHours).toBe(12);
    expect(s!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await isOrgSuspended('org_live')).toBe(true);
  });

  // The headline behaviour: expiry is enforced in the predicate, so a lapsed
  // suspension stops blocking with no sweep and no operator action. A row is
  // deliberately LEFT in the table here — "expired" must mean "not suspended",
  // not "someone remembered to delete it".
  dbTest('a lapsed suspension reads as not suspended even though the row is still there', async () => {
    await suspend('org_lapsed', { minutesFromNow: -1 });
    expect(await getOrgSuspension('org_lapsed')).toBeNull();
    const [row] = await pg`SELECT count(*)::int AS n FROM org_suspensions WHERE org_id = 'org_lapsed'`;
    expect(row.n).toBe(1);      // the row survives; only the predicate lifted it
  });

  dbTest('cleanup_grace_hours 0 survives as 0, not as null', async () => {
    // The distinction is load-bearing: NULL means "leave running sandboxes
    // alone", 0 means "stop them on the next cycle". A `?? null` on a falsy 0
    // anywhere in the chain silently turns the second into the first.
    await suspend('org_zero', { graceHours: 0 });
    const s = await getOrgSuspension('org_zero');
    expect(s!.cleanupGraceHours).toBe(0);
  });

  dbTest('a negative answer is cached only briefly, so a new suspension lands fast', async () => {
    expect(await getOrgSuspension('org_soon')).toBeNull();   // primes the negative cache
    await suspend('org_soon');
    // Still inside the 3s negative TTL, so the stale "not suspended" is served —
    // this is the documented, deliberate window, asserted so a change to it is
    // a conscious one.
    expect(await getOrgSuspension('org_soon')).toBeNull();
    // The writer is expected to invalidate; after that the block is immediate.
    invalidateOrgSuspension('org_soon');
    expect(await getOrgSuspension('org_soon')).not.toBeNull();
  });

  dbTest('invalidate makes a lift take effect immediately', async () => {
    await suspend('org_lift');
    expect(await getOrgSuspension('org_lift')).not.toBeNull();
    await pg`DELETE FROM org_suspensions WHERE org_id = 'org_lift'`;
    invalidateOrgSuspension('org_lift');
    expect(await getOrgSuspension('org_lift')).toBeNull();
  });

  // A suspension ending sooner than the positive cache TTL must not be held for
  // the full TTL, or the expiry silently appears not to work for up to 30s.
  dbTest('a positive answer is never cached past the row own expiry', async () => {
    await suspend('org_brief', { minutesFromNow: 0.02 });   // ~1.2s out
    const s = await getOrgSuspension('org_brief');
    expect(s).not.toBeNull();
    await Bun.sleep(1600);
    // No invalidate call: the cache entry has to have expired on its own,
    // because nothing lifts a suspension that simply ran out of time.
    expect(await getOrgSuspension('org_brief')).toBeNull();
  });
});
