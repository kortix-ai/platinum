// THE BILLING SAMPLER'S CANDIDATE SCAN RUNS ON A CONNECTION OF ITS OWN.
//
// Prod 2026-11-04 12:34:08-19: one per-minute scan of the billable sandboxes
// ran 6-10 s on a request-pool connection. postgres.js puts new statements on
// a busy connection once the pool is full, so ten request statements queued
// behind it (each rescued only by the 5 s hedge) and five
// GET /v1/sandboxes/:id answered in more than 5 s.
//
// Here the watermark table is locked so the scan cannot finish, and the test
// asks Postgres which client the waiting statement came from. Only the read
// moved: the settle transaction behind it stays on the request pool.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { K, loadConfig, setConfig } from './config';
import { sampleUptime } from './billing';

let pg: ReturnType<typeof postgres> | null = null;
let modeBefore: unknown = undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}` as any[];
  modeBefore = row?.value;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingReadOwnConnection.int');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  if (modeBefore === undefined) await pg`DELETE FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}`;
  else await setConfig(K.BILLING_WRITE_MODE, modeBefore as any, 'billingReadOwnConnection.int');
  await loadConfig();
  await pg.end();
});

async function waitingBackend(): Promise<{ application_name: string } | null> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const rows = await pg!`SELECT application_name FROM pg_stat_activity
                            WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                              AND position('s.created_by, s.cpu, s.ram_mb' in query) > 0`; // the scan's opening select list: pg_stat_activity keeps only the first 1 KB
    if (rows.length) return rows[0] as any;
    await Bun.sleep(25);
  }
  return null;
}

dbTest('the per-minute candidate scan waits on the billing read client, not on a request connection', async () => {
  let cycle: Promise<unknown> | null = null;
  await pg!.begin(async (tx) => {
    await tx.unsafe('LOCK TABLE sandbox_billing_watermark IN ACCESS EXCLUSIVE MODE');
    cycle = sampleUptime(undefined, { orgId: 'org_billing_read_conn_none' }).catch(() => null);
    const backend = await waitingBackend();
    expect(backend, 'the candidate scan never reached the lock').not.toBeNull();
    expect(backend!.application_name).toBe(`platinum-cp-billing-${process.pid}`);
  });
  await cycle;
}, 30_000);

// The post-cutover sentinel's checks (every 60 s on the leader) read the same
// way. Prod 2026-11-04 13:13:49-54: three of them ran 3-7 s each in
// IO/DataFileRead on request connections, side by side.
dbTest('the post-cutover sentinel checks wait on the billing read client, not on a request connection', async () => {
  const { startBoundarySentinel, resetSentinelForTests } = await import('./billingCutover');
  // The sentinel scans only once a cutover boundary exists.
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb((now() - interval '1 hour')::text), 'billingReadOwnConnection.int', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await loadConfig();
  resetSentinelForTests();
  let stop: (() => void) | null = null;
  try {
    await pg!.begin(async (tx) => {
      await tx.unsafe('LOCK TABLE billing_usage_segments IN ACCESS EXCLUSIVE MODE');
      stop = startBoundarySentinel(() => true, { tickMs: 50, summaryEveryMs: 60_000 });
      const until = Date.now() + 10_000;
      let rows: any[] = [];
      while (Date.now() < until) {
        rows = await pg!`SELECT application_name FROM pg_stat_activity
                          WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                            AND position('billing_usage_segments' in query) > 0`;
        if (rows.length) break;
        await Bun.sleep(25);
      }
      expect(rows.length, 'no sentinel check reached the lock').toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.application_name))).toEqual(new Set([`platinum-cp-billing-${process.pid}`]));
    });
  } finally {
    (stop as (() => void) | null)?.();
    await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
    await loadConfig();
  }
}, 30_000);
