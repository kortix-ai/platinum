// In-process sandbox creates and the per-IP spawn bucket, through the dispatcher the browsers service and
// the compat layers create with (compat/core/dispatch.ts internalRequest), against a real Postgres.
//
// Such a create carries no client address (clientIp answers 'unknown'). Every org's used to share one
// per-IP bucket, `spawn:unknown` (5/s, burst 20 by default), so one org's burst of browser creates
// refused every other org's until it refilled. Now an addressless create keys that bucket on its org
// (rateLimit.ts spawnIpKey). The probe is free: a create with an invalid body is charged by the limiter
// before its body is read, answering 400 when admitted and 429 when refused, and making no sandbox.
//
// Run: DATABASE_URL=<migrated db> bun test src/api/sandboxes.spawn-inprocess.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { internalRequest } from '../compat/core/dispatch';
import { __resetBucketsForTest } from '../rateLimit';
import type { AuthCtx } from '../auth';

const pg = DB_READY ? intPg(2) : (null as any);
let orgA = '', orgB = '';
const as = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org' });
// No template, a wrong type: refused by the body check after the limiter, so nothing is ever made.
const probe = (orgId: string) => internalRequest<any>(as(orgId), 'POST', '/', { template: 12345 });

beforeAll(async () => { if (!DB_READY) return; orgA = await makeOrg(pg); orgB = await makeOrg(pg); });
afterAll(async () => { if (!DB_READY) return; await cleanupOrg(pg, orgA).catch(() => {}); await cleanupOrg(pg, orgB).catch(() => {}); await pg.end(); });
beforeEach(() => __resetBucketsForTest());

// A burst arrives at once (a browser benchmark's 50 creates): fired together, as the bucket sees them.
const burst = (orgId: string, n: number) => Promise.all(Array.from({ length: n }, () => probe(orgId)));

dbTest("one org's burst of in-process creates leaves another org's in-process creates admitted", async () => {
  const a = await burst(orgA, 50);
  const refused = a.filter((r) => r.status === 429);
  // A meets the IP axis's burst (20 by default) on its own key: the rest of its 50 are refused...
  expect(a.filter((r) => r.status === 400).length).toBeGreaterThanOrEqual(20);
  expect(refused.length).toBeGreaterThanOrEqual(25);
  expect(refused.every((r) => r.body?.code === 'rate_limited' && String(r.body?.error).includes('per-IP'))).toBe(true);
  // ...and B, in the same moment, has its whole burst: before this change all 20 of these answered 429.
  const b = await burst(orgB, 20);
  expect(b.map((r) => r.status)).toEqual(Array(20).fill(400));
});
