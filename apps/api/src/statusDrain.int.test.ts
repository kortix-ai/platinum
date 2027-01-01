// A routine drain is not "Degraded performance" on the PUBLIC status page.
// The compute component counted every non-gone host as known, so a host an
// operator drained on purpose (still heartbeating, its sandboxes running) read
// as "some hosts affected" (2026-10-30: the fast host drained for slow creates).
// COUNTED_HOST is the predicate status.ts uses; this pins it on hosts we own.
//
// Run this file on its own (CI: one process per file).
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { COUNTED_HOST } from './status';

let pg: ReturnType<typeof postgres> | null = null;
const P = 'host_statusdrain_';
const stale = new Date(Date.now() - 10 * 60_000);
const cases: Array<[string, string, Date | undefined, boolean]> = [
  ['ready',              'ready',       undefined, true ],
  ['drained_alive',      'draining',    undefined, false],   // the decision: not affected
  ['drained_dead',       'draining',    stale,     true ],   // a drained host that went down IS affected
  ['quarantined',        'quarantined', undefined, true ],   // a fault, always counted
  ['lost',               'lost',        stale,     true ],
  ['gone',               'gone',        undefined, false],
  ['installing',         'installing',  stale,     false],   // a host being installed is not capacity yet
  ['verifying',          'verifying',   undefined, false],   // nor before its first self-test passes
];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const [name, state, hb] of cases) await makeHost(pg, { id: P + name, state, lastHeartbeat: hb });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id LIKE ${P + '%'}`;
  await pg.end();
});

dbTest('COUNTED_HOST counts faults and down hosts, not an operator drain that is alive nor a host still joining', async () => {
  const where = new PgDialect().sqlToQuery(COUNTED_HOST);
  const rows = await pg!.unsafe(`SELECT id FROM hosts WHERE id LIKE '${P}%' AND (${where.sql})`, where.params as any[]);
  const counted = new Set(rows.map((r: any) => r.id));
  for (const [name, , , want] of cases) expect(counted.has(P + name), name).toBe(want);
});
