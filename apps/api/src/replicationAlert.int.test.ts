import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import {
  REPLICATION_STATE_KEY, globalReplicationCheck, loadReplicationState, publisherQuery, publisherSettingsQuery, subscriberQuery,
  type SubscriptionRow,
} from './replicationAlert';

// The real catalogue queries and the region_state round trip against a real
// PostgreSQL. CI's database has no subscription and no logical slot (wal_level
// replica), so the subscriber side is injected where a test needs one; the
// publisher side always runs publisherQuery against this database. A broken
// publisherQuery would read as "did not answer", which these tests tell apart
// from "does not exist".
let pg: ReturnType<typeof postgres> | null = null;
const MIN = 60_000;
const regional = 'postgres://this-region.invalid/regional';
const ours: SubscriptionRow = { name: 'pt_int_test', enabled: true, slot: 'pt_int_test_slot' };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  await pg`DELETE FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`.catch(() => {});
  await pg.end();
});

dbTest('both catalogue queries run as written', async () => {
  expect(Array.isArray(await subscriberQuery(pg!))).toBe(true);
  const slots = await publisherQuery(pg!);
  expect(Array.isArray(slots)).toBe(true);
  // CI runs Postgres 16 (no failover column, no sync_replication_slots); the home database runs 18.
  const s = await publisherSettingsQuery(pg!);
  expect(s.hot_standby_feedback === 'on' || s.hot_standby_feedback === 'off').toBe(true);
  const major = Number((await pg!`SHOW server_version_num`)[0].server_version_num) / 10000 | 0;
  expect(s.sync_replication_slots === null).toBe(major < 17);
});

dbTest('the failover column reads on any Postgres: a real slot answers true/false on 17+, null on 16', async () => {
  const name = `pt_failover_probe_${process.pid}`;
  const level = (await pg!`SHOW wal_level`)[0].wal_level;
  if (level !== 'logical') return; // CI's database: wal_level replica, no logical slot can exist
  await pg!`SELECT pg_create_logical_replication_slot(${name}, 'pgoutput')`;
  try {
    const row = (await publisherQuery(pg!)).find((r) => r.slot_name === name)!;
    const major = Number((await pg!`SHOW server_version_num`)[0].server_version_num) / 10000 | 0;
    expect(row.failover).toBe(major >= 17 ? false : null);
  } finally { await pg!`SELECT pg_drop_replication_slot(${name})`; }
});

dbTest('a missing slot on a reachable home database: warns at 4 min, pages at 10, state persists between ticks', async () => {
  await pg!`DELETE FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`;
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  const out: string[] = [];
  try {
    for (let i = 0; i <= 5; i++) {
      const alerts = await globalReplicationCheck(pg!, { globalUrl: url, ownUrl: regional,
        readSubscriptions: async () => [ours], now: () => i * 2 * MIN });
      out.push(alerts.map((a) => `${a.severity}#${a.count}`).join(',') || '-');
    }
  } finally { console.log = log; }
  expect(out).toEqual(['-', '-', 'warning#1', 'warning#1', 'warning#1', 'critical#1']);
  expect(logs.at(-1)).toContain('slot pt_int_test_slot does not exist on the home database');
  const state = await loadReplicationState(pg!);
  expect(state).toMatchObject({ downSince: 0, episode: 1, alerting: true });
}, 30_000);

dbTest('an unreachable home database is "did not answer", not a throw', async () => {
  await pg!`DELETE FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`;
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  try {
    const alerts = await globalReplicationCheck(pg!, { globalUrl: 'postgres://nobody@127.0.0.1:1/none', ownUrl: regional,
      readSubscriptions: async () => [ours], timeoutMs: 3_000 });
    expect(alerts).toEqual([]);
  } finally { console.log = log; }
  expect(logs.join('\n')).toContain('the home database did not answer the replication-slot read');
}, 30_000);

dbTest('this region with no pt_global subscription at all is down', async () => {
  await pg!`DELETE FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`;
  const t = (i: number) => globalReplicationCheck(pg!, { globalUrl: url, ownUrl: regional, now: () => i * 2 * MIN });
  await t(0); await t(1);
  expect((await t(2)).map((a) => a.message).join('')).toContain('no pt_global subscription');
}, 30_000);
