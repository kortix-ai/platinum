import { expect, test, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cachedAnalytics, _resetAnalyticsCache } from './analyticsCache';

// /metrics builds its body once per 30 s however many readers there are, and the
// heavy reads stay off the request pool. Prod 2026-11-17 15:53-16:01Z: a loop of
// 40 reads (5 s curl timeout) stacked ~22 builds on the request pool, and user
// GETs (p90 790 ms) and one start (29 s) waited behind them.

const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const routeAt = src.indexOf("app.get('/metrics'");
const route = src.slice(routeAt, src.indexOf('\n});', routeAt));
const bodyAt = src.indexOf('async function metricsBody(): Promise<string> {');
const body = src.slice(bodyAt, src.indexOf('\n}\n', bodyAt));

test('the route serves the body through the single-flight cache, after the admin check', () => {
  expect(routeAt).toBeGreaterThan(0);
  expect(route).toContain("cachedAnalytics('metrics:body', METRICS_TTL_MS, metricsBody)");
  // A cached body must never reach a caller the admin check refused.
  expect(route.indexOf("who?.role !== 'admin'")).toBeGreaterThan(0);
  expect(route.indexOf("who?.role !== 'admin'")).toBeLessThan(route.indexOf('cachedAnalytics('));
  expect(src).toContain('export const METRICS_TTL_MS = 30_000;');
});

test('the fleet counts and billing health read on the admin pool', () => {
  expect(bodyAt).toBeGreaterThan(routeAt);
  expect(body).toContain('const hRows = await adminReadDb().execute(');
  expect(body).toContain('const bhm = await readBillingHealth(adminReadDb());');
  expect(body).not.toContain('readBillingHealth(db)');
  expect(body).not.toContain('const hRows = await db.execute(');
});

beforeEach(() => _resetAnalyticsCache());

test('40 overlapping reads cost one build, and the next read within 30 s costs none', async () => {
  let builds = 0;
  const build = async () => { builds++; await new Promise((r) => setTimeout(r, 30)); return `body ${builds}`; };
  const reads = await Promise.all(Array.from({ length: 40 }, () => cachedAnalytics('metrics:body', 30_000, build)));
  expect(builds).toBe(1);
  expect(new Set(reads)).toEqual(new Set(['body 1']));
  expect(await cachedAnalytics('metrics:body', 30_000, build)).toBe('body 1');
  expect(builds).toBe(1);
});
