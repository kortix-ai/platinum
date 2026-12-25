// The slow-probe record on a real database (status.ts recordApiStall): newest first, the last API_STALL_KEEP kept.
import { afterAll, expect } from 'bun:test';
import { dbTest } from './test/integration';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { API_STALL_KEEP, API_STALL_KEY, recordApiStall, type ApiStall } from './status';

const entry = (i: number): ApiStall => ({ at: `2026-12-24T00:00:${String(i % 60).padStart(2, '0')}Z#${i}`, status: 'degraded', apiMs: 1000 + i, recheckMs: 1100, statusPoolMs: 9, loopLagMs: 2 });
const read = async () => ((await db.execute(sql`SELECT value FROM region_state WHERE key = ${API_STALL_KEY}`)) as any[])[0]?.value as ApiStall[] | undefined;

afterAll(async () => { await db.execute(sql`DELETE FROM region_state WHERE key = ${API_STALL_KEY}`); });

dbTest('slow probes are kept newest first, at most API_STALL_KEEP of them', async () => {
  await db.execute(sql`DELETE FROM region_state WHERE key = ${API_STALL_KEY}`);
  await recordApiStall(entry(1));
  expect(await read()).toEqual([entry(1)]);
  for (let i = 2; i <= API_STALL_KEEP + 5; i++) await recordApiStall(entry(i));
  const v = await read();
  expect(v).toHaveLength(API_STALL_KEEP);
  expect(v![0]).toEqual(entry(API_STALL_KEEP + 5));
  expect(v![API_STALL_KEEP - 1]).toEqual(entry(6));
}, 30_000);

dbTest('a row that is not an array is replaced, not appended to', async () => {
  await db.execute(sql`INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${API_STALL_KEY}, '{"x":1}'::jsonb, 'test', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await recordApiStall(entry(7));
  expect(await read()).toEqual([entry(7)]);
}, 30_000);
