// The SQL stop deadline equals the TypeScript stop deadline, size for size.
//
// The one-statement stop claim computes visibility_timeout_s inside Postgres
// from the claimed row's ram_mb (stopVisibilityTimeoutSql). Every other stop
// enqueue path still uses stopVisibilityTimeoutS in TypeScript. If the two
// ever disagree, a host could be reaped mid-prefault or held past its budget,
// so this sweeps the sizes that matter — unknown, zero, negative, sub-GiB,
// exact GiBs, the ceiling and far past it — and demands equality.
import { test, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { DB_READY } from './test/integration';
import { db } from './db/client';
import { stopVisibilityTimeoutS, stopVisibilityTimeoutSql, PREFAULT_HOST_CEILING_S, STOP_WORK_SLACK_S } from './hostCommandPolicy';

const SIZES: Array<number | null> = [null, 0, -5, 1, 100, 512, 1023, 1024, 1025, 1536, 4096, 8192, 16384, 29184, 29185, 65536, 262144, 10_000_000];

test.skipIf(!DB_READY)('stopVisibilityTimeoutSql(ram_mb) == stopVisibilityTimeoutS(ramMb) across the size sweep', async () => {
  for (const ramMb of SIZES) {
    const rows = await db.execute(sql`SELECT ${stopVisibilityTimeoutSql(sql`${ramMb}::int`)} AS v`) as Array<{ v: number | string }>;
    expect({ ramMb, v: Number(rows[0].v) }).toEqual({ ramMb, v: stopVisibilityTimeoutS(ramMb) });
  }
});

test('the unknown-size answer is the ceiling plus slack (guards the constants the SQL inlines)', () => {
  expect(stopVisibilityTimeoutS(null)).toBe(PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S);
  expect(stopVisibilityTimeoutS(0)).toBe(PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S);
});
