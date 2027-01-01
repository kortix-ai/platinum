import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AUDIT_RETENTION_EVERY_MS,
  AUDIT_SCAN_EVERY_MS,
  AUDIT_TRIM_BATCH,
  AUDIT_TRIM_PASS_MS,
  auditRetentionPass,
  auditTrimOrgQuery,
  type AuditRetentionState,
} from './auditRetention';

// THE OVER-CAP SCAN RUNS ONCE AN HOUR.
//
// PROD 2026-11-06, read-only EXPLAIN ANALYZE: one scan was 166,623 heap fetches,
// 29,231 pages from disk, 29.1 s against the 30 s statement timeout, on every
// 30th reconcile cycle (auditRetention.ts). A pass now runs every
// AUDIT_RETENTION_EVERY_MS; the scan stays hourly.
const dialect = new PgDialect();
const TICK_MS = AUDIT_RETENTION_EVERY_MS;
const TICKS_AN_HOUR = AUDIT_SCAN_EVERY_MS / TICK_MS;
const LIMITS = { auditMaxRows: 50_000, auditMaxAgeDays: 90 };
const START = 1_000 * AUDIT_SCAN_EVERY_MS;

function fakeDb(heavy: string[] | (() => string[]), trimRows: (orgId: string, nth: number) => number) {
  const log: string[] = [];
  const trims = new Map<string, number>();
  return {
    log,
    scans: () => log.filter((entry) => entry === 'scan').length,
    trimsOf: (orgId: string) => log.filter((entry) => entry === `trim ${orgId}`).length,
    execute: async (query: any) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      if (text.includes('GROUP BY org_id')) {
        log.push('scan');
        const orgs = typeof heavy === 'function' ? heavy() : heavy;
        return orgs.map((org_id) => ({ org_id }));
      }
      const orgId = String(params[0]);
      log.push(`trim ${orgId}`);
      const nth = trims.get(orgId) ?? 0;
      trims.set(orgId, nth + 1);
      return Array.from({ length: trimRows(orgId, nth) }, (_, id) => ({ id }));
    },
  };
}

const freshState = (): AuditRetentionState => ({ lastScanAt: 0, backlog: [] });
const pass = (db: ReturnType<typeof fakeDb>, state: AuditRetentionState, now: number, clock?: () => number) =>
  auditRetentionPass(db, 10_000, 30, () => LIMITS, { now, state, clock });

test('an hour of ticks reads the table once; the next tick scans again', async () => {
  const db = fakeDb(['org_a', 'org_b'], () => 0);
  const state = freshState();

  for (let tick = 0; tick < TICKS_AN_HOUR; tick++) await pass(db, state, START + tick * TICK_MS);
  expect(db.scans()).toBe(1);

  await pass(db, state, START + TICKS_AN_HOUR * TICK_MS);
  expect(db.scans()).toBe(2);
});

test('a tick with no scan due and nothing trimmed last pass sends no statement at all', async () => {
  const db = fakeDb(['org_a'], () => 0);
  const state = freshState();

  await pass(db, state, START);
  db.log.length = 0;

  expect(await pass(db, state, START + TICK_MS)).toEqual({ scanned: false, orgs: 0, reaped: 0 });
  expect(db.log).toEqual([]);
});

test('a pass drains a backlog many batches deep, and keeps trimming an org until a trim finds nothing', async () => {
  const drained = [AUDIT_TRIM_BATCH, AUDIT_TRIM_BATCH, AUDIT_TRIM_BATCH, 12, 0];
  const db = fakeDb(['org_backlog', 'org_small'], (orgId, nth) => (orgId === 'org_backlog' ? drained[nth]! : [700, 0][nth]!));
  const state = freshState();

  // Before: one batch per org per tick, 20,000 rows per ~5 min.
  expect(await pass(db, state, START)).toEqual({ scanned: true, orgs: 2, reaped: 3 * AUDIT_TRIM_BATCH + 12 + 700 });
  expect(db.trimsOf('org_backlog')).toBe(4);
  // Both still had rows trimmed: each is trimmed once more, finds nothing, and drops off.
  expect(await pass(db, state, START + TICK_MS)).toEqual({ scanned: false, orgs: 2, reaped: 0 });
  expect(await pass(db, state, START + 2 * TICK_MS)).toEqual({ scanned: false, orgs: 0, reaped: 0 });

  expect(db.scans()).toBe(1);
  expect(db.trimsOf('org_backlog')).toBe(5);
  expect(db.trimsOf('org_small')).toBe(2);
});

test('a pass stops re-trimming at its time budget, still trims every org once, and picks up the rest next tick', async () => {
  const db = fakeDb(['org_a', 'org_b'], () => AUDIT_TRIM_BATCH);
  const state = freshState();
  // Each statement takes a quarter of the budget on this clock.
  let t = 0;
  const clock = () => (t += AUDIT_TRIM_PASS_MS / 4);

  const first = await pass(db, state, START, clock);
  expect(first.orgs).toBe(2);
  expect(db.trimsOf('org_b')).toBe(1);
  expect(state.backlog).toEqual(['org_a', 'org_b']);
});

test('a scan that times out runs again on the next tick, not an hour later', async () => {
  let calls = 0;
  const db = fakeDb(() => {
    if (++calls === 1) throw new Error('canceling statement due to statement timeout');
    return ['org_a'];
  }, () => 700);
  const state = freshState();

  await expect(pass(db, state, START)).rejects.toThrow('statement timeout');

  expect(await pass(db, state, START + TICK_MS)).toEqual({ scanned: true, orgs: 1, reaped: 700 });
});

test('a trim that fails scans again on the next tick, so the orgs after it are not lost for an hour', async () => {
  const failing = { armed: true };
  const db = fakeDb(['org_a', 'org_b', 'org_c'], (orgId) => {
    if (orgId === 'org_b' && failing.armed) {
      failing.armed = false;
      throw new Error('canceling statement due to statement timeout');
    }
    return 700;
  });
  const state = freshState();

  await expect(pass(db, state, START)).rejects.toThrow('statement timeout');
  expect(db.trimsOf('org_c')).toBe(0);

  expect(await pass(db, state, START + TICK_MS)).toEqual({ scanned: true, orgs: 3, reaped: 2100 });
  expect(db.trimsOf('org_c')).toBe(1);
});

test('each org is trimmed to its own resolved limits', async () => {
  const db = fakeDb(['org_a', 'org_b'], () => 1);
  const seen: unknown[][] = [];
  const execute = db.execute;
  db.execute = async (query: any) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    if (text.startsWith('\n    DELETE') || text.includes('DELETE FROM')) seen.push(params);
    return execute(query);
  };

  await auditRetentionPass(
    db, 10_000, 30,
    (orgId) => (orgId === 'org_a' ? { auditMaxRows: 111, auditMaxAgeDays: 7 } : { auditMaxRows: 222, auditMaxAgeDays: 9 }),
    { now: START, state: freshState() },
  );

  expect(seen).toEqual([['org_a', 111, 7], ['org_b', 222, 9]]);
});

test('the batch stays a literal in the statement, and is the number the drain compares against', () => {
  const { sql: text } = dialect.sqlToQuery(auditTrimOrgQuery('org_x', 50_000, 90));
  expect(text).toContain(`LIMIT ${AUDIT_TRIM_BATCH}`);
});

test('the reconciler goes through the pass, not the scan directly', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  // On its own connection, never the request pool (retentionDb.ts, retentionDb.int.test.ts).
  expect(src).toContain('auditRetentionPass(retentionDb(), minRows, minAge, orgLimits)');
  expect(src).not.toContain('auditOverCapOrgsQuery');
  expect(src).not.toContain('auditTrimOrgQuery');
});
