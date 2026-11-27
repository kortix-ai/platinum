// A volume write reads its open billing interval through the index
// (migration 0209). The trigger passed the table's name, collation "C", and
// every comparison in volume_billing_record ran under it, which the
// interval index (database collation) cannot serve: each write of a volume
// row was a sequential scan of volume_billing_intervals.
//
// Run:
//   DATABASE_URL=... bun test src/volumeBillingTriggerIndex.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const VOL = `vol_bti_${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes)
           VALUES (${VOL}, ${ORG}, ${'bti-' + VOL.slice(8)}, 10, 'available', 'vol', 'vold', 100)`;
  // Other resources' open intervals, written first: a read that is not by
  // the index reads them too, even one that stops at its match.
  await pg`INSERT INTO volume_billing_intervals (org_id, resource_id, resource_kind, source_kind, billable_bytes, started_at, settled_through, last_attempt_at)
           SELECT ${ORG}, ${VOL} || '_' || i, 'volume', 'volumes', 100, now(), now(), now() FROM generate_series(1, 3000) i`;
  await pg`INSERT INTO volume_billing_intervals (org_id, resource_id, resource_kind, source_kind, billable_bytes, started_at, settled_through, last_attempt_at)
           VALUES (${ORG}, ${VOL}, 'volume', 'volumes', 100, now(), now(), now())`;
  await pg`ANALYZE volume_billing_intervals`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a volume write that leaves its bill as it is reads its open interval by index, not every interval', async () => {
  // A connection of its own: PL/pgSQL keeps a session's plans.
  const own = intPg(1);
  const read = await own.begin(async (tx: any) => {
    await tx`UPDATE volumes SET logical_bytes = logical_bytes + 1 WHERE id = ${VOL}`;
    const [r] = await tx`SELECT COALESCE(seq_tup_read, 0)::int + COALESCE(idx_tup_fetch, 0)::int AS n
                           FROM pg_stat_xact_user_tables WHERE relname = 'volume_billing_intervals'`;
    return Number(r?.n ?? 0);
  }).finally(() => own.end());
  // Its own interval, not the 3,000 others (under "C" it read them all).
  expect(read).toBeLessThan(10);
  // The bill is as it was: one open interval, same bytes.
  const open = await pg!`SELECT billable_bytes::int AS b FROM volume_billing_intervals WHERE resource_id = ${VOL} AND ended_at IS NULL`;
  expect(open.map((r: any) => r.b)).toEqual([100]);
});
