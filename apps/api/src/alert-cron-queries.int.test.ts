// Every alert-cron check must actually RUN against Postgres.
//
// alert-cron.test.ts mocks `sql` with a tagged-template stub, so it verifies the
// evaluate() logic but never executes a query. That let a type-invalid one ship:
// `ram_total_mb * ${0.8}` binds 0.8 as a parameter against an integer column, and
// prod answered
//     check ramTightHosts failed: invalid input syntax for type integer: "0.8"
// on the first cron tick after deploy (2026-07-29). Green unit tests, broken
// check. It failed CLOSED — the metric reads 0 and is counted as failed, so it
// never alerted falsely — but it also never worked.
//
// gather() runs each check with allSettled and degrades a failing one to 0 while
// naming it in `failed`, so the assertion that matters is simply: nothing is in
// `failed`. That is only meaningful against a real database.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { gather, readConfig } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) await pg.end(); });

dbTest('every check executes against real Postgres', async () => {
  const g = await gather(pg!, readConfig({}));
  // The whole point: a query that does not type-check against the real schema
  // lands here, not in production.
  expect(g.failed).toEqual([]);
  expect(g.total).toBeGreaterThan(0);
});

dbTest('every metric comes back a finite number', async () => {
  const g = await gather(pg!, readConfig({}));
  for (const [k, v] of Object.entries(g.metrics)) {
    expect(Number.isFinite(v as number), `metric ${k} must be numeric`).toBe(true);
    expect(v as number).toBeGreaterThanOrEqual(0);
  }
});

dbTest('the RAM-headroom check specifically survives its float ratio', async () => {
  // The regression: a fractional ratio multiplied against an integer column.
  // Exercised across the range the config permits.
  for (const ratio of [0.5, 0.8, 0.95, 1]) {
    const g = await gather(pg!, { ...readConfig({}), ramAllocRatio: ratio });
    expect(g.failed).not.toContain('ramTightHosts');
    expect(Number.isFinite(g.metrics.ramTightHosts)).toBe(true);
  }
});
