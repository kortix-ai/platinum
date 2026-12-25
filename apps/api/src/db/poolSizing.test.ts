// 2026-08-08. The control plane served every API request, the reconciler and
// sandboxProxy.lookupRoute from TWO client connections, for hours, and the
// damage arrived later as four unrelated-looking incidents:
//
//   write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432   (lookupRoute)
//   canceling statement due to statement timeout
//   [alert:host_silent] 3 ready host(s) silent          (hosts were healthy)
//   customer: "Cannot verify sandbox image … provider state is unknown"
//
// The clamp counts SERVER BACKENDS and spends that budget on the CLIENT pool.
// Correct for a DIRECT connection — that is the 2026-08-04 read-only outage,
// where PT_DB_POOL_MAX=40 against this 25-connection server exhausted it. But
// DATABASE_URL is PgBouncer on :6432 in TRANSACTION mode, where a backend is
// held only for the length of a transaction, so N client connections consume
// far fewer than N backends.
//
// These tests exercise the DECISION, not the shape of the source. The first
// version of this file asserted on source text — and a source assertion cannot
// tell you whether a branch is taken, which is precisely how this shipped.
import { describe, test, expect } from 'bun:test';
import { isTransactionPooler, decidePoolSize } from './client';
import { REQUEST_LIFETIME_TOP_S, controlPlaneDbConnections, controlPlaneFixedDbMax, requestLifetimeS } from './poolSize';

const SRC = await Bun.file('src/db/client.ts').text();

// The real production numbers, measured on pt-cp during the incident.
const PROD = { requested: 8, controlRequested: 8, usable: 22, others: 15, headroom: 4 };

describe('pool sizing', () => {
  test('THE OUTAGE: behind the pooler the CP keeps its pool', () => {
    expect(decidePoolSize({ ...PROD, pooled: true }),
      'clamping a client pool to a backend budget starved the CP to 2').toBe(8);
  });

  test('a DIRECT connection is still clamped — the 08-04 protection', () => {
    expect(decidePoolSize({ ...PROD, pooled: false })).toBe(2);
    // and the clamp scales with what is genuinely free
    expect(decidePoolSize({ requested: 40, controlRequested: 8, usable: 22, others: 5, pooled: false }))
      .toBe(5);   // 22 - 5 - 4 - 8
    // it never INFLATES a modest request…
    expect(decidePoolSize({ requested: 4, controlRequested: 2, usable: 100, others: 5, pooled: false }))
      .toBe(4);
    // …and never returns below the floor of 2, however tight the server is
    expect(decidePoolSize({ requested: 40, controlRequested: 8, usable: 22, others: 21, pooled: false }))
      .toBe(2);
  });

  test('the pooler is recognised by port, and wrong in the SAFE direction', () => {
    expect(isTransactionPooler('postgresql://u:p@eu-central-1.pg.psdb.cloud:6432/postgres?sslmode=verify-full')).toBe(true);
    expect(isTransactionPooler('postgresql://u:p@db.internal:5432/platinum')).toBe(false);
    expect(isTransactionPooler('postgres://localhost/platinum')).toBe(false);
    // Garbage must fall back to the CLAMPED path, never to the permissive one.
    expect(isTransactionPooler('not a url')).toBe(false);
    expect(isTransactionPooler('')).toBe(false);
  });
});

describe('pool saturation is actually measurable', () => {
  test('the monitor does not read postgres.js internals that do not exist', () => {
    // The previous monitor read client.parameters?.length and client.queue?.length.
    // Neither exists in postgres.js 3.4.9: `parameters` is the SERVER-parameter
    // object and the wait queue is closure-local. Verified against a real pool —
    // with 20 queries outstanding on max:4 it computed active=0 queued=0, so it
    // never printed a line while OPS.md told operators to grep for it.
    // Strip comments first: the block that replaced it EXPLAINS the old bug by
    // name, and a test that cannot tell code from prose would forbid saying why.
    const code = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    // Matched on the PROPERTY ACCESS, not the receiver name: `(client as any).queue`
    // is the same bug wearing a cast, and the first version of this assertion
    // let it straight through.
    expect(code, '.queue does not exist on a postgres.js handle — it always read 0')
      .not.toMatch(/\.queue\s*\?\./);
    expect(code, '.parameters is the server-parameter object, not a count')
      .not.toMatch(/\.parameters\s*\?\./);
  });

  test('it measures acquisition latency, which is the user-visible symptom', () => {
    const i = SRC.indexOf('POOL SATURATION');
    expect(i, 'the saturation monitor must still exist').toBeGreaterThan(-1);
    const block = SRC.slice(i, i + 2600);
    expect(block).toContain('SELECT 1');
    expect(block).toMatch(/Date\.now\(\)/);
    // and it must escalate, not just log — the 08-08 failure was silence
    expect(block).toContain('capabilityLost');
  });

  test('it needs two consecutive slow probes before paging', () => {
    // One slow probe can be a checkpoint or a failover blip. This must not
    // become the noise it was written to end.
    const i = SRC.indexOf('POOL SATURATION');
    expect(SRC.slice(i, i + 2600)).toContain('consecutive[label] === 2');
  });
});

describe('a request connection is retired before the edge ends most of them', () => {
  // Ages of the connections the edge closed with a statement on them, as the
  // 5th-95th percentiles (every 5%) of the 1,215 caught on prod in 6 hours of
  // 2026-11-11 ([db.dropped]/[db.unsent] age_s, db/poolSize.ts). The 2026-11-06
  // capture (p50 205 s) no longer describes the edge: it closes busy connections
  // sooner, and 150 s retired only ~3% of these first.
  const EDGE_CLOSES_S = [59, 68, 72, 77, 81, 84, 87, 91, 94, 97, 100, 103, 107, 110, 113, 117, 120, 124, 132];

  test('every value drawn is under at least 85% of those closes, and they spread', () => {
    const lo = requestLifetimeS({}, () => 0)!;
    const hi = requestLifetimeS({}, () => 1)!;
    expect(hi).toBe(REQUEST_LIFETIME_TOP_S);
    expect(EDGE_CLOSES_S.filter((s) => s > hi).length / EDGE_CLOSES_S.length).toBeGreaterThanOrEqual(0.85);
    expect(hi - lo).toBeGreaterThanOrEqual(25);
  });

  test('PT_DB_REQUEST_LIFETIME_S moves the top, 0 and nonsense turn it off', () => {
    expect(requestLifetimeS({ PT_DB_REQUEST_LIFETIME_S: '100' }, () => 1)).toBe(100);
    expect(requestLifetimeS({ PT_DB_REQUEST_LIFETIME_S: '0' })).toBeNull();
    expect(requestLifetimeS({ PT_DB_REQUEST_LIFETIME_S: 'soon' })).toBeNull();
    expect(requestLifetimeS({ PT_DB_REQUEST_LIFETIME_S: ' ' }, () => 1)).toBe(REQUEST_LIFETIME_TOP_S);
  });

  test('the request pool draws it, and only the request pool', () => {
    const request = SRC.slice(SRC.indexOf('export const sql = laneRouted(withReadOnlyRetry'), SRC.indexOf('export const db = drizzle(sql'));
    expect(request).toContain('max_lifetime: (() => requestLifetimeS() ?? baseOpts.max_lifetime)');
    const control = SRC.slice(SRC.indexOf('export const sqlControl'), SRC.indexOf('export const dbControl'));
    expect(control).not.toContain('max_lifetime');
  });
});


describe('control-plane connection budget', () => {
  test('one colour is request + control + every dedicated client', () => {
    // request 8 + control 8 + settlement 1 + blockers 1 + sweep 4 + status 2 +
    // billing 2 + admin 1 + prewarm 1 + catalog 6 + usage 2 + spend guard 1 +
    // retention 1 + vol loops 2 + live poll 2 + background 4 + stall overflow 4 = 50.
    // 34 = 30 + the stall overflow's 4 (STALL_OVERFLOW_DB_MAX, db.stall_overflow): counted whether or not the switch is on.
    expect(controlPlaneFixedDbMax({})).toBe(34);
    expect(controlPlaneDbConnections({})).toBe(50);
  });

  test('it follows the environment the pools follow', () => {
    expect(controlPlaneDbConnections({ PT_DB_POOL_MAX: '16', PT_DB_POOL_CONTROL_MAX: '4' })).toBe(16 + 4 + 34);
    expect(controlPlaneDbConnections({ PT_DB_CATALOG_MAX: '0' })).toBe(44);
    expect(controlPlaneDbConnections({ PT_DB_POOL_MAX: 'nonsense' })).toBe(50);
  });
});
