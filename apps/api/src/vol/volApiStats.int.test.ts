import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { sql as cpSql } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { INSTANCE_TTL_MS, __resetVolApiStatsForTests, flushVolApiStats, recordS3Answer, recordSfsCall, volApiHealthCheck } from './volApiStats';

// The flush's one-statement merge and prune against a real PostgreSQL, under a
// key of its own (the real one is STATS_KEY). The writes go through the
// control plane's own client (db/client), the one server.ts passes.
const KEY = 'alert.vol_api_stats.int_test';
const L = { windowMin: 10, s3ErrPct: 5, s3MinRequests: 20, s3P95Ms: 2000, s3MinLatency: 20, sfsFailPct: 5, sfsBusyPct: 10, sfsMinCalls: 20 };
let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  await pg`DELETE FROM region_state WHERE key = ${KEY}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key = ${KEY}`.catch(() => {});
  await pg.end();
});

dbTest('two instances merge into one row, a silent one is dropped, and the check sums them', async () => {
  const now = Date.now();
  __resetVolApiStatsForTests();
  expect(await flushVolApiStats(cpSql, 'quiet', now, KEY)).toBe(false); // nothing counted: no write
  // an instance last heard from past the TTL
  await pg!`INSERT INTO region_state (key, value, updated_by) VALUES (${KEY}, ${pg!.json({ old: { at: now - INSTANCE_TTL_MS - 1, b: [] } } as any)}, 'test')`;
  for (let i = 0; i < 15; i++) recordS3Answer(i < 3 ? 500 : 200, false, null, now);
  expect(await flushVolApiStats(cpSql, 'cp-a', now, KEY)).toBe(true);
  __resetVolApiStatsForTests();
  for (let i = 0; i < 15; i++) recordS3Answer(200, false, null, now);
  for (let i = 0; i < 25; i++) recordSfsCall(i < 5 ? 'unreachable' : 'ok', now);
  expect(await flushVolApiStats(cpSql, 'cp-b', now, KEY)).toBe(true);
  __resetVolApiStatsForTests();
  const [row] = await pg!`SELECT value FROM region_state WHERE key = ${KEY}`;
  expect(Object.keys(row!.value).sort()).toEqual(['cp-a', 'cp-b']);
  const a = await volApiHealthCheck(pg!, L, now, KEY);
  expect(a.map((x) => `${x.key}/${x.severity}`).sort()).toEqual(['vol_s3_5xx_rate/warning', 'vol_sharedfs_api_failing/warning']);
});
