// The DATA path must survive the control plane's database going away.
//
// 2026-08-08: the CP's DB pool starved and lookupRoute threw the raw driver
// error straight into the proxy:
//
//     write CONNECT_TIMEOUT undefined:undefined   (lookupRoute, sandboxProxy.ts)
//
// Every byte of proxied sandbox traffic resolves through that function, so a
// database that could not answer for 13 minutes took the data path down with
// the control path. Traffic to a healthy, RUNNING VM stopped dead; the user
// reported "whole session bricked, doesn't heal". Platinum reported the sandbox
// as state:running, agent ready, for the entire incident — the VM was never the
// problem, and neither was the route: it had not changed.
//
// Run this file on its own (CI does: xargs -n1 bun test) — it asserts on the
// real exported decision, not a local re-implementation of it.

import { test, expect } from 'bun:test';
import {
  serveStaleRoute,
  RouteUnavailableError,
  ROUTE_STALE_MAX_MS,
  ROUTE_CACHE_TTL_MS,
} from './sandboxProxy';

const ROUTE: any = {
  sbxId: 'sbx_01TEST', publicIp: '10.0.0.7', state: 'running',
  internalIp: '172.16.0.3', orgId: 'org_1', exposedPorts: [8080],
  exposures: {}, deleted: false,
};

/** A cache entry written `ageMs` ago (entries record their EXPIRY, not birth). */
const entryAged = (ageMs: number, row: any = ROUTE) => ({
  row,
  until: Date.now() - ageMs + ROUTE_CACHE_TTL_MS,
});

const dbDown = new Error('write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432');

test('THE INCIDENT: a fresh-ish route survives the database going away', () => {
  // 30s into a DB stall, a sandbox that was routing a moment ago keeps routing.
  expect(serveStaleRoute('01TEST', entryAged(30_000), dbDown)).toEqual(ROUTE);
});

test('a route still serves at the edge of the stale window', () => {
  expect(serveStaleRoute('01TEST', entryAged(ROUTE_STALE_MAX_MS - 1_000), dbDown)).toEqual(ROUTE);
});

test('past the stale window it refuses rather than routing to a stranger', () => {
  // Unbounded staleness is not "more available" — a sandbox deleted an hour ago
  // would keep proxying to whatever now owns that host IP.
  expect(() => serveStaleRoute('01TEST', entryAged(ROUTE_STALE_MAX_MS + 1_000), dbDown))
    .toThrow(RouteUnavailableError);
});

test('with nothing cached it refuses — it cannot invent a route', () => {
  expect(() => serveStaleRoute('01TEST', undefined, dbDown)).toThrow(RouteUnavailableError);
});

test('a cached MISS is never resurrected into a route', () => {
  // The cache stores negative lookups too. A cached `null` means "no such
  // sandbox"; returning it is correct (the caller 404s) and must NOT become a
  // route. Asserted explicitly because the fail-open version of this function
  // would have had to invent one.
  expect(serveStaleRoute('01TEST', entryAged(5_000, null), dbDown)).toBeNull();
});

test('the refusal carries the driver error, so the cause is not lost', () => {
  try {
    serveStaleRoute('01TEST', undefined, dbDown);
    throw new Error('expected a throw');
  } catch (e: any) {
    expect(e).toBeInstanceOf(RouteUnavailableError);
    expect(e.message).toContain('CONNECT_TIMEOUT');
  }
});

test('an entry that has not even expired yet is trivially fresh enough', () => {
  // A lookup can fail while a valid entry exists: the caller only consults the
  // cache before the query, and the query can fail after a concurrent write.
  expect(serveStaleRoute('01TEST', entryAged(0), dbDown)).toEqual(ROUTE);
});

test('the stale window is minutes, not seconds — it must outlast a real stall', () => {
  // The measured stalls were 5-14 minutes. A window shorter than a stall would
  // make this fix decorative: it would expire mid-outage, exactly when needed.
  expect(ROUTE_STALE_MAX_MS).toBeGreaterThanOrEqual(10 * 60_000);
  // ...but not so long that a re-placed sandbox routes to its old host for ever.
  expect(ROUTE_STALE_MAX_MS).toBeLessThanOrEqual(30 * 60_000);
});

test('app routes share the same fallback (one key space, one policy)', () => {
  // lookupAppRoute caches under `app:<slug>`; the fallback is key-agnostic, so
  // an app URL degrades exactly like a sandbox URL rather than 500ing.
  expect(serveStaleRoute('app:my-app', entryAged(60_000), dbDown)).toEqual(ROUTE);
});
