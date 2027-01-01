// A SLOW STATEMENT A BACKGROUND LOOP SENDS ON THE REQUEST POOL IS LOGGED.
//
// Prod 2026-11-04 had three background reads on the request pool that held up
// user requests (#2632 #2633 #2639), each found by hand. These tests drive the
// real request pool (db/client.ts) against Postgres: a slow statement sent
// from outside any request must produce a [db.background.slow] line, through
// every way code reaches the pool (raw tagged template, drizzle, drizzle
// transaction), and the same statement sent from inside a request must not.
import { expect, afterEach } from 'bun:test';
import { sql as drizzleSql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { db, sql } from './client';
import { requestScope, resetBackgroundStatementsForTests, scopeServe, backgroundSummary } from './backgroundStatements';

let lines: string[] = [];
const capture = () => { lines = []; resetBackgroundStatementsForTests((l) => lines.push(l), 40); };
afterEach(() => resetBackgroundStatementsForTests());

const slowLines = () => lines.filter((l) => l.startsWith('[db.background.slow]'));

dbTest('a raw tagged statement from a background loop is logged; the same one inside a request is not', async () => {
  capture();
  await requestScope.run(true, async () => { await sql`SELECT pg_sleep(0.08) AS in_request_raw`; });
  expect(slowLines()).toEqual([]);
  await sql`SELECT pg_sleep(0.08) AS background_raw`;
  expect(slowLines().length).toBe(1);
  expect(slowLines()[0]).toContain('background_raw');
  expect(slowLines()[0]).toMatch(/\[db\.background\.slow\] \d+ ms on the request pool, outside any request/);
});

// drizzle builds the statement when it is AWAITED (a thenable, then
// withReadOnlyRetry's lazy start), not when the builder is called. The scope
// must survive that hop or every drizzle statement in a request would be
// reported as background.
dbTest('drizzle statements are attributed to the scope that awaits them', async () => {
  capture();
  await requestScope.run(true, async () => {
    await db.execute(drizzleSql`SELECT pg_sleep(0.08) AS in_request_drizzle`);
  });
  expect(slowLines()).toEqual([]);
  await db.execute(drizzleSql`SELECT pg_sleep(0.08) AS background_drizzle`);
  expect(slowLines().length).toBe(1);
  expect(slowLines()[0]).toContain('background_drizzle');
});

dbTest('a background transaction is logged, named by its first statement', async () => {
  capture();
  await requestScope.run(true, () => db.transaction(async (tx) => { await tx.execute(drizzleSql`SELECT pg_sleep(0.08) AS in_request_tx`); }));
  expect(slowLines()).toEqual([]);
  await db.transaction(async (tx) => {
    await tx.execute(drizzleSql`SELECT 1 AS background_tx_first`);
    await tx.execute(drizzleSql`SELECT pg_sleep(0.08)`);
  });
  expect(slowLines().length).toBe(1);
  expect(slowLines()[0]).toContain('transaction starting: SELECT 1 AS background_tx_first');
});

dbTest('fast background statements are counted for the summary but not logged one by one', async () => {
  capture();
  await sql`SELECT 1 AS quick_background`;
  expect(slowLines()).toEqual([]);
  const summary = backgroundSummary();
  expect(summary).toContain('quick_background');
  expect(backgroundSummary()).toBeNull();
});

dbTest('one statement that stays slow is logged once a minute, with the count it skipped', async () => {
  capture();
  for (let i = 0; i < 3; i++) await sql`SELECT pg_sleep(0.05) AS repeat_background`;
  expect(slowLines().length).toBe(1);
});

// Bun.serve is what puts requests in scope: a fetch or WebSocket handler run
// through scopeServe sees the scope, keeps its `this`, and returns its value.
dbTest('scopeServe runs fetch and every WebSocket event inside the request scope', async () => {
  const seen: Record<string, boolean> = {};
  const self = { name: 'server' };
  const opts = scopeServe({
    port: 0,
    fetch(this: unknown, _req: Request) { seen.fetch = requestScope.getStore() === true; return (this as any)?.name; },
    websocket: {
      open() { seen.open = requestScope.getStore() === true; },
      message() { seen.message = requestScope.getStore() === true; },
      close() { seen.close = requestScope.getStore() === true; },
    },
  });
  expect((opts.fetch as any).call(self, new Request('http://x/'))).toBe('server');
  opts.websocket.open();
  opts.websocket.message();
  opts.websocket.close();
  expect(seen).toEqual({ fetch: true, open: true, message: true, close: true });
  expect(requestScope.getStore()).toBeUndefined();
  expect(opts.port).toBe(0);
});
