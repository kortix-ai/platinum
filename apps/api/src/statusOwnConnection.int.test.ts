// A SLOW STATUS-PAGE READ MUST NOT HOLD UP API REQUESTS.
//
// Prod 2026-11-04 00:48: the status page's performance read (queryPerformance,
// all of host_commands, 463 MB mostly from disk) ran for 30 s on a request-pool
// connection. postgres.js puts a new statement on a BUSY connection once every
// connection in the pool is in use, so 19 request statements queued behind it,
// and GET /v1/sandboxes/:id answered in more than 5 s, each statement rescued
// only by the 5 s hedge.
//
// Here the status page's tables are locked so its reads cannot finish. While
// they wait, the request pool has to answer three times as many statements as
// it has connections: enough that postgres.js puts some of them on a busy
// connection, and if one of those connections is the status read's, those
// statements wait for the lock.
//
// The read is run once on every connection before the lock. A parameterized
// statement a connection has not prepared yet is described first, and parse
// takes the table lock, so it would wait in the describe step, where
// postgres.js treats the connection as full and sends it nothing more. A
// prepared one waits in execution with the connection open for more
// statements, which is where the prod read was when the requests piled up.

import { expect, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { sql as requestSql } from './db/client';
import { requestPoolMax } from './db/poolSize';
import { queryPerformance, queryVolumes } from './status';

const pg: ReturnType<typeof postgres> | null = DB_READY ? intPg(4) : null;
afterAll(async () => { await pg?.end(); });

/** The backend of a statement waiting on a lock, by a fragment of its text. */
async function waitingOn(fragment: string): Promise<{ application_name: string } | null> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const rows = await pg!`SELECT application_name FROM pg_stat_activity
                            WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                              AND position(${fragment} in query) > 0`;
    if (rows.length) return rows[0] as any;
    await Bun.sleep(25);
  }
  return null;
}

/** Wall time for the request pool to answer 3x its size of statements at once. */
async function requestBurstMs(): Promise<number> {
  const n = requestPoolMax() * 3;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: n }, (_, i) => requestSql`SELECT ${i}::int AS i`));
  return performance.now() - t0;
}

for (const c of [
  { name: 'performance', table: 'host_commands', fragment: 'WITH cmds AS MATERIALIZED', read: () => queryPerformance() },
  { name: 'volumes', table: 'volumes', fragment: 'WITHIN GROUP (ORDER BY create_ms', read: () => queryVolumes() },
]) {
  dbTest(`the ${c.name} read waits on a connection of its own, and requests do not wait with it`, async () => {
    // Prepared on every connection it can land on (see the header).
    await Promise.all(Array.from({ length: requestPoolMax() * 2 }, () => c.read()));
    let blocked: Promise<unknown> | null = null;
    await pg!.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${c.table} IN ACCESS EXCLUSIVE MODE`);
      blocked = c.read().catch(() => null);
      const backend = await waitingOn(c.fragment);
      expect(backend, `the ${c.name} read never reached the lock`).not.toBeNull();
      // Not the request pool (platinum-cp-<pid>): the status page's own client.
      expect(backend!.application_name).toBe(`platinum-cp-status-${process.pid}`);
      // A statement that landed behind the stuck read would wait for this
      // transaction to end; the hedge would rescue a pure read only after 5 s.
      expect(await requestBurstMs()).toBeLessThan(2_000);
    });
    await blocked;
  }, 30_000);
}

// The page's live components and its 90-day uptime read the same way. Prod
// 2026-11-04 12:57:19: the provisioning SLI (15 minutes of host_commands with
// each command's sandbox) sat 5 s in IO/DataFileRead on a request connection,
// with three request statements queued behind it.
for (const c of [
  { name: 'provisioning SLI', table: 'host_commands', fragment: 'AS attempts', read: async () => (await import('./status')).computeComponents() },
  { name: '90-day uptime', table: 'status_samples', fragment: 'FROM status_samples', read: async () => (await import('./status')).queryUptime() },
]) {
  dbTest(`the ${c.name} read waits on the status page's client, not on a request connection`, async () => {
    let blocked: Promise<unknown> | null = null;
    await pg!.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${c.table} IN ACCESS EXCLUSIVE MODE`);
      blocked = c.read().catch(() => null);
      const backend = await waitingOn(c.fragment);
      expect(backend, `the ${c.name} read never reached the lock`).not.toBeNull();
      expect(backend!.application_name).toBe(`platinum-cp-status-${process.pid}`);
    });
    await blocked;
  }, 30_000);
}
