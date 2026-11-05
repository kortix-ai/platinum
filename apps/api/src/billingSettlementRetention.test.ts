// Settlement retention: a week, drained in paced batches, off the shipper's path.
//
// Prod 2026-11-05: billing_settlement_outbox 2.7 GB / 4.65 M rows and
// billing_settlement_claims 1.65 GB / 4.8 M rows, ~300k new rows of each a day,
// kept 35 days although nothing reads a shipped row and no writer can record a
// committed key again (billingSettlementShip.ts, RETENTION). These pin the
// horizon, the pacing that lets a drain of the old backlog share a small,
// I/O-bound database with the requests, and that the shipper never waits for it.
import { test, expect, mock, beforeEach } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
type Call = { side: 'regional' | 'global'; sql: string; params: unknown[] };
const calls: Call[] = [];
let due: string[] = [];
/** Runs on each batch's key read: a test's way to make the database slow. */
let onRead: (() => void) | null = null;

const isRead = (s: string) => s.includes('SELECT key FROM billing_settlement_outbox');
const realClient = { ...(await import('./db/client')) };
const realGlobal = { ...(await import('./db/global')) };
mock.module('./db/client', () => ({
  ...realClient,
  db: {
    execute: async (q: any) => {
      const r = dialect.sqlToQuery(q);
      calls.push({ side: 'regional', sql: r.sql, params: r.params });
      if (isRead(r.sql)) {
        onRead?.();
        const limit = Number(r.params[r.params.length - 1]);
        return due.splice(0, limit).map((key) => ({ key }));
      }
      if (r.sql.includes('DELETE FROM billing_settlement_outbox')) return r.params.map(() => 1);
      return [];
    },
  },
}));
mock.module('./db/global', () => ({
  ...realGlobal,
  dbGlobal: {
    execute: async (q: any) => {
      const r = dialect.sqlToQuery(q);
      calls.push({ side: 'global', sql: r.sql, params: r.params });
      return r.params.map(() => 1);
    },
  },
}));

const ship = await import('./billingSettlementShip');

beforeEach(() => {
  calls.length = 0;
  due = [];
  onRead = null;
  ship.resetSettlementPruneForTests();
});

const keys = (n: number) => Array.from({ length: n }, (_, i) => `acc:k${i}`);
const reads = () => calls.filter((c) => isRead(c.sql));
const deletes = () => calls.filter((c) => c.sql.includes('DELETE FROM'));

test('a shipped row is kept a week, not 35 days', async () => {
  expect(ship.SHIPPED_RETENTION_DAYS).toBe(7);
  await ship.pruneShippedSettlements({ pauseMs: 0 });
  // created_at and shipped_at both bounded by the horizon, then the batch size.
  expect(reads()[0]!.params).toEqual([7, 7, 1000]);
});

test('a pass pauses between batches and deletes each batch\'s claims before its rows', async () => {
  due = keys(3500);
  const slept: number[] = [];
  const r = await ship.pruneShippedSettlements({ sleep: async (ms) => { slept.push(ms); } });
  expect(r).toEqual({ outbox: 3500, claims: 3500 });
  // Four batches (1000, 1000, 1000, 500): a pause before each but the first.
  expect(ship.PRUNE_PAUSE_MS).toBeGreaterThan(0);
  expect(slept).toEqual([ship.PRUNE_PAUSE_MS, ship.PRUNE_PAUSE_MS, ship.PRUNE_PAUSE_MS]);
  expect(deletes().map((c) => c.side)).toEqual(['global', 'regional', 'global', 'regional', 'global', 'regional', 'global', 'regional']);
  expect(deletes()[0]!.sql).toContain('DELETE FROM billing_settlement_claims');
});

test('a pass stops at its time budget and leaves the rest to the next one', async () => {
  // A slow database: each batch costs 20 s of the pass's own clock. The
  // budget (30 s) lets two batches run.
  due = keys(5000);
  let clock = 0;
  onRead = () => { clock += 20_000; };
  const r = await ship.pruneShippedSettlements({ now: () => clock, sleep: async () => {} });
  expect(ship.PRUNE_BUDGET_MS).toBe(30_000);
  expect(reads().length).toBe(2);
  expect(r).toEqual({ outbox: 2000, claims: 2000 });
  expect(due.length).toBe(3000);
});

test('passes run every 10 minutes, one at a time, and the shipper does not wait for one', async () => {
  expect(ship.PRUNE_EVERY_MS).toBeLessThanOrEqual(10 * 60_000);
  let release!: (v: { outbox: number; claims: number }) => void;
  let runs = 0;
  const run = () => { runs++; return new Promise<{ outbox: number; claims: number }>((res) => { release = res; }); };
  const t0 = 1_000_000_000;
  const p = ship.maybePruneSettlements(t0, run);
  // Started, and handed back: the caller is not made to wait.
  expect(p).toBeInstanceOf(Promise);
  expect(runs).toBe(1);
  // Still running 20 minutes later: no second pass beside it.
  expect(ship.maybePruneSettlements(t0 + 20 * 60_000, run)).toBeNull();
  release({ outbox: 0, claims: 0 });
  await p;
  // Finished; the next one is due PRUNE_EVERY_MS after the last start.
  expect(ship.maybePruneSettlements(t0 + ship.PRUNE_EVERY_MS - 1, run)).toBeNull();
  const q = ship.maybePruneSettlements(t0 + ship.PRUNE_EVERY_MS, run);
  expect(q).toBeInstanceOf(Promise);
  expect(runs).toBe(2);
  release({ outbox: 1, claims: 1 });
  await q;
});
