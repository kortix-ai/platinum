// The reapers' two long statements run on the sweep's own client (gc.ts
// sweepDb), not the shared request pool where postgres.js pipelines requests
// behind them. Prod 2026-11-05: nine late-index reads (1.7-2.0 s) and four
// drive-log DELETE batches (1.8-3.0 s) in one hour were logged as
// [db.background.slow] "on the request pool, outside any request".
//
// Proof by pg_stat_activity: hold the table, run the step, and read the
// application_name of the backend waiting on the lock.
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { reapDriveLog, reconcileLateIndexes } from './gc';
import { DB_READY, dbTest, intPg } from '../test/integration';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(() => { if (DB_READY) pg = intPg(2); });
afterAll(async () => { await pg?.end(); });

async function clientWaitingOn(table: string, run: () => Promise<unknown>): Promise<string | undefined> {
  let pending: Promise<unknown> | null = null;
  let app: string | undefined;
  try {
    await pg!.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      pending = run().catch(() => null);
      let hit: { application_name: string } | undefined;
      for (const until = Date.now() + 10_000; !hit && Date.now() < until; await Bun.sleep(25)) {
        [hit] = await pg!`SELECT application_name FROM pg_stat_activity
                           WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                             AND query ILIKE ${`%${table}%`}
                             AND application_name LIKE ${`%-${process.pid}`}` as any[];
      }
      app = hit?.application_name;
    });
  } finally {
    // The step finishes once the lock is gone; never let it run into the next test.
    await pending;
  }
  return app;
}

dbTest('the drive-log compaction waits on the sweep client, not a request connection', async () => {
  expect(await clientWaitingOn('volume_drive_log', reapDriveLog)).toBe(`platinum-cp-sweep-${process.pid}`);
}, 30_000);

dbTest('the late-index read waits on the sweep client, not a request connection', async () => {
  expect(await clientWaitingOn('volume_commits', reconcileLateIndexes)).toBe(`platinum-cp-sweep-${process.pid}`);
}, 30_000);
