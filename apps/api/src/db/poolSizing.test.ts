// 2026-08-08, the night's actual root cause.
//
//   [db] CLAMPING request pool 8 -> 2
//
// The entire control plane — every API request, the reconciler, and
// sandboxProxy.lookupRoute — ran on TWO client connections. What that produced,
// hours later and looking like four unrelated incidents:
//
//   write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432   (lookupRoute)
//   canceling statement due to statement timeout
//   [alert:host_silent] 3 ready host(s) silent          (heartbeat reads stalled)
//   [alert:cp_cannot_see_fleet] ALL 3 ready host(s) went silent at once
//
// The clamp counts SERVER BACKENDS in pg_stat_activity and spends that budget on
// our CLIENT pool. That is correct for a DIRECT connection (5432) — the 2026-08-04
// incident, where PT_DB_POOL_MAX=40 against a 25-connection server made PgBouncer
// lose its auth connection and serve the read-only replica.
//
// We do not connect directly. DATABASE_URL is PgBouncer on 6432 in TRANSACTION
// mode, where a backend is held only for the length of a transaction, so N client
// connections consume far fewer than N backends. PlanetScale's own processes hold
// ~15 of the 25, which left free = 22 - 15 - 4 = 3 and clamped us to 2 — a
// shortage that pooling had already solved.
import { describe, test, expect } from 'bun:test';
import { isTransactionPooler } from './client';

const SRC = await Bun.file('src/db/client.ts').text();

describe('pool sizing behind a transaction pooler', () => {
  test('recognises the pooler by port, and only the pooler', () => {
    expect(isTransactionPooler('postgresql://u:p@eu-central-1.pg.psdb.cloud:6432/postgres?sslmode=verify-full')).toBe(true);
    // Direct Postgres must keep the clamp — that is the 2026-08-04 protection.
    expect(isTransactionPooler('postgresql://u:p@db.internal:5432/platinum')).toBe(false);
    expect(isTransactionPooler('postgres://localhost/platinum')).toBe(false);
    // Wrong in the SAFE direction: garbage falls back to the clamped path.
    expect(isTransactionPooler('not a url')).toBe(false);
    expect(isTransactionPooler('')).toBe(false);
  });

  test('a DIRECT connection still gets the 2026-08-04 clamp', () => {
    // The starvation fix must not become a licence to oversubscribe a real
    // server. The clamp branch has to survive.
    expect(SRC).toContain('CLAMPING request pool');
    const i = SRC.indexOf('const pooled = isTransactionPooler(url)');
    expect(i, 'the pooler check must gate the clamp').toBeGreaterThan(-1);
    expect(SRC.slice(i, i + 1500)).toContain('} else if (poolRequested > budget) {');
  });

  test('a starved pool is announced through observability, not just stdout', () => {
    // The whole failure mode was that this was survivable in silence. One log
    // line at boot, then hours of user-visible timeouts nobody could trace back.
    const i = SRC.indexOf('POOL_FLOOR');
    expect(i, 'there must be a floor').toBeGreaterThan(-1);
    const block = SRC.slice(i, i + 1600);
    expect(block).toContain('captureMessage');
    expect(block).toContain('STARVED POOL');
  });

  test('the floor is above the size that caused the outage', () => {
    const m = SRC.match(/const POOL_FLOOR = (\d+);/);
    expect(m).not.toBeNull();
    // It ran on 2. Anything that would not have caught 2 is not a floor.
    expect(Number(m![1])).toBeGreaterThan(2);
  });
});
