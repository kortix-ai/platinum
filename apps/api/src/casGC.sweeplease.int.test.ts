// The CAS sweep's single-holder guard must survive a connection pool.
//
// THE FAILURE THIS PREVENTS
// The guard shipped as a session-level `pg_try_advisory_lock`, taken by one
// query and released by another. Neither query owns a connection: postgres-js
// hands each one whichever pooled connection is free, and prod adds a
// transaction pooler on top (db/client.ts, and leader.ts:3 spells out the same
// reasoning — it is why leader_lease exists at all). So the release runs on a
// backend that does not hold the lock, silently returns false, and the lock
// stays on the backend that took it. Every later sweep that draws a different
// connection then reports "another cas sweep is already running" and the GC is
// off FOR GOOD — the exact silent-never-runs failure the abort logging next to
// it was added to catch, reintroduced by its own concurrency guard.
//
// These drive the real lease against a real database, because the property that
// matters ("a finished sweep leaves nothing behind that blocks the next one")
// is a statement about database state, not about the shape of a call.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { claimSweepLease, SWEEP_LEASE_SCOPE } from './casGC';

let pg: ReturnType<typeof postgres> | null = null;

const A = 'cas-sweep-test-holder-a';
const B = 'cas-sweep-test-holder-b';

const clearLease = async () => { await pg!`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE}`; };
const release = async (holder: string) =>
  pg!`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE} AND holder = ${holder}`;
const row = async () => {
  const [r] = await pg!`SELECT holder, acquired_at, expires_at FROM leader_lease
                         WHERE scope = ${SWEEP_LEASE_SCOPE}` as any[];
  return r ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await clearLease();
});
afterAll(async () => {
  if (!pg) return;
  await clearLease();
  await pg.end();
});

describe('cas sweep lease', () => {
  dbTest('a second sweep is refused while the first holds the lease', async () => {
    await clearLease();
    expect(await claimSweepLease(A)).toBe(true);
    expect(await claimSweepLease(B)).toBe(false);
    expect((await row()).holder).toBe(A);
  });

  // The regression the advisory lock could not pass: whatever the release does,
  // it must leave the next run able to claim. Holder-scoped so a run that lost
  // its lease to a takeover cannot delete the supplanting run's row.
  dbTest('a released lease is immediately claimable by the next sweep', async () => {
    await clearLease();
    expect(await claimSweepLease(A)).toBe(true);
    await release(A);
    expect(await row()).toBeNull();
    expect(await claimSweepLease(B)).toBe(true);
  });

  dbTest('a release by a non-holder leaves the live lease alone', async () => {
    await clearLease();
    expect(await claimSweepLease(A)).toBe(true);
    await release(B);
    expect((await row()).holder).toBe(A);
  });

  // The renew the sweep runs on a timer: it must extend the lease without
  // looking like a fresh acquisition, so a long sweep is never stolen from.
  dbTest('the holder renews in place, extending expiry but not re-acquiring', async () => {
    await clearLease();
    expect(await claimSweepLease(A)).toBe(true);
    const first = await row();
    // Squeeze the expiry down to seconds FIRST, and measure the renew against
    // that. Comparing the two full-TTL expiries instead would put the whole
    // assertion inside the round-trip between two claims — sub-millisecond on a
    // warm local socket, and Date truncates to milliseconds, so the two are
    // occasionally equal and the test fails for no reason. Against the squeezed
    // value the gap is minutes and no clock resolution can close it.
    await pg!`UPDATE leader_lease SET expires_at = now() + interval '5 seconds'
               WHERE scope = ${SWEEP_LEASE_SCOPE}`;
    const squeezed = await row();
    expect(await claimSweepLease(A)).toBe(true);
    const second = await row();
    expect(second.holder).toBe(A);
    // Preserved verbatim by the CASE, so this one is exact by construction.
    expect(+new Date(second.acquired_at)).toBe(+new Date(first.acquired_at));
    expect(+new Date(second.expires_at) - +new Date(squeezed.expires_at)).toBeGreaterThan(60_000);
  });

  // A CP killed mid-sweep stops renewing. Nothing runs to clean up after it, so
  // takeover has to come from expiry alone or the sweep is wedged until a human
  // deletes a row.
  dbTest('a lapsed lease is taken over by the next sweep', async () => {
    await clearLease();
    expect(await claimSweepLease(A)).toBe(true);
    await pg!`UPDATE leader_lease SET expires_at = now() - interval '1 minute'
               WHERE scope = ${SWEEP_LEASE_SCOPE}`;
    expect(await claimSweepLease(B)).toBe(true);
    expect((await row()).holder).toBe(B);
  });

  // leader_lease is keyed on an opaque scope precisely so more than one
  // singleton can live in it; the sweep must not disturb the election.
  dbTest('the sweep lease does not touch the leader election row', async () => {
    await clearLease();
    await pg!`INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
              VALUES ('global', 'some-cp', now(), now(), now() + interval '30 seconds')
              ON CONFLICT (scope) DO UPDATE SET holder = 'some-cp',
                    expires_at = now() + interval '30 seconds'`;
    expect(await claimSweepLease(A)).toBe(true);
    const [g] = await pg!`SELECT holder FROM leader_lease WHERE scope = 'global'` as any[];
    expect(g.holder).toBe('some-cp');
    await pg!`DELETE FROM leader_lease WHERE scope = 'global' AND holder = 'some-cp'`;
  });
});
