// sampleDb and the db capacity state on real Postgres (dbCapacityAlert.ts). The unit tests feed dbCapacityTick
// samples by hand; these prove the sampler's one statement counts what the alerts assume it does. Other test files
// share this server and run beside this one, so every assertion is a floor, never an exact count.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { url } from './db/client';
import { DB_CAPACITY_STATE_KEY, loadDbCapacityState, sampleDb, saveDbCapacityState } from './dbCapacityAlert';

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(1); });
afterAll(async () => { await pg?.end({ timeout: 5 }); });


describe('sampleDb', () => {
  dbTest('reads the slots a non-superuser may take, from the server settings', async () => {
    const [s] = await sampleDb(pg!, 1);
    const [r] = await pg!`SELECT current_setting('max_connections')::int AS m, current_setting('superuser_reserved_connections')::int AS su,
      COALESCE(NULLIF(current_setting('reserved_connections', true), ''), '0')::int AS rc`;
    expect(s!.maxConn).toBe(r!.m);
    expect(s!.reserved).toBe(r!.su + r!.rc);
  });

  dbTest('counts client connections in use, and these six among them', async () => {
    const app = `dbcap-int-${process.pid}`;
    const six = postgres(url, { max: 6, connect_timeout: 5, connection: { application_name: app } as any });
    try {
      // Six statements at once hold six connections while they sleep.
      const held = Promise.all(Array.from({ length: 6 }, () => six`SELECT pg_sleep(1.5)`));
      for (let i = 0; i < 50; i++) {
        const [r] = await pg!`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${app} AND state = 'active'`;
        if (r!.n >= 6) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      const [s] = await sampleDb(pg!, 1);
      // The six, and this test's own monitor connection.
      expect(s!.used).toBeGreaterThanOrEqual(7);
      // Sleeping is a wait (PgSleep), not CPU: the six are in `used` and never in `onCpu`.
      const [mine] = await pg!`SELECT count(*) FILTER (WHERE state = 'active' AND wait_event IS NULL)::int AS on_cpu FROM pg_stat_activity WHERE application_name = ${app}`;
      expect(mine!.on_cpu).toBe(0);
      await held;
    } finally {
      await six.end({ timeout: 5 });
    }
  }, 30_000);

  dbTest('counts a backend running a CPU-bound query as on CPU', async () => {
    const burner = postgres(url, { max: 1, connect_timeout: 5, connection: { application_name: `dbcap-int-cpu-${process.pid}` } as any });
    try {
      // Seconds of pure CPU: no lock, no I/O, so it waits on nothing.
      const burn = burner`SELECT count(*) FROM generate_series(1, 60000000)`.catch(() => null);
      await new Promise((res) => setTimeout(res, 300));
      const samples = await sampleDb(pg!, 5, 100, (ms) => new Promise((res) => setTimeout(res, ms)));
      expect(Math.max(...samples.map((s) => s.onCpu))).toBeGreaterThanOrEqual(1);
      await burner`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = ${`dbcap-int-cpu-${process.pid}`} AND pid <> pg_backend_pid()`.catch(() => null);
      await burn;
    } finally {
      await burner.end({ timeout: 5 });
    }
  }, 60_000);

  dbTest('takes as many samples as asked, sleeping between them', async () => {
    let slept = 0;
    const samples = await sampleDb(pg!, 3, 1000, async () => { slept += 1; });
    expect(samples).toHaveLength(3);
    expect(slept).toBe(2);
  });
});

describe('the state in region_state', () => {
  dbTest("round-trips one label and keeps another label's", async () => {
    const a = `int-a-${process.pid}`;
    const b = `int-b-${process.pid}`;
    await saveDbCapacityState(pg!, a, { connSince: 1000, busy: [[1000, 2, 5]] });
    await saveDbCapacityState(pg!, b, { connSince: null, busy: [[2000, 0, 5]] });
    expect(await loadDbCapacityState(pg!, a)).toEqual({ connSince: 1000, busy: [[1000, 2, 5]] });
    expect(await loadDbCapacityState(pg!, b)).toEqual({ connSince: null, busy: [[2000, 0, 5]] });
    expect(await loadDbCapacityState(pg!, `int-none-${process.pid}`)).toEqual({ connSince: null, busy: [] });
    await pg!`UPDATE region_state SET value = value - ${a}::text - ${b}::text WHERE key = ${DB_CAPACITY_STATE_KEY}`;
  });
});
