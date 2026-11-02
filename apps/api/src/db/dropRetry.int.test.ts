// A dropped connection under a fixed-id insert: the retry lands exactly one
// row, and a drop is logged with the connection's age and idle time (stamped
// by the patched driver).
import { expect, spyOn } from 'bun:test';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { db, url } from './client';
import { dbGlobal } from './global';
import { auditEvents } from './schema';
import { auditRaw } from '../audit';
import { withReadOnlyRetry } from './readOnlyRetry';

dbTest('a sync audit whose first attempt committed and then lost its connection lands one row', async () => {
  const action = `test.dbdrop_${process.pid}_${Date.now()}`;
  const real = dbGlobal.insert.bind(dbGlobal);
  let calls = 0;
  const spy = spyOn(dbGlobal, 'insert').mockImplementation(((table: any) => {
    if (++calls > 1) return real(table);
    // The worst case: the server committed, the connection died before the reply.
    return { values: (v: any) => ({ onConflictDoNothing: async (o: any) => {
      await real(table).values(v).onConflictDoNothing(o);
      throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    } }) };
  }) as any);
  try {
    await auditRaw({ orgId: null, action, actorType: 'system', status: 'ok' }, { sync: true });
    expect(calls).toBe(2);
    const rows = await db.execute(sql`SELECT id FROM audit_events WHERE action = ${action}`) as unknown[];
    expect(rows.length).toBe(1);
  } finally {
    spy.mockRestore();
    await db.execute(sql`DELETE FROM audit_events WHERE action = ${action}`).catch(() => {});
  }
});

/**
 * Until the app's backend is running `query`. A backend ended before the
 * statement reached it makes the statement `unsent` (logged as [db.unsent]), not
 * dropped under it: the order under test is "running, then ended".
 */
async function untilRunning(admin: postgres.Sql, app: string, query: string) {
  for (let i = 0; i < 200; i++) {
    const [r] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE application_name = ${app} AND state = 'active' AND query LIKE ${'%' + query + '%'}`;
    if (r!.n > 0) return;
    await Bun.sleep(25);
  }
  throw new Error(`${app} never ran ${query}`);
}

dbTest('a dropped connection is logged with the connection age and idle time', async () => {
  const app = `dbdrop-age-${process.pid}`;
  const admin = postgres(url, { max: 1, onnotice() {} });
  const pg = postgres(url, { max: 1, onnotice() {}, connection: { application_name: app } as any });
  const warns: string[] = [];
  let wrapped0: postgres.Sql | null = null;
  const spy = spyOn(console, 'warn').mockImplementation(((...a: unknown[]) => { warns.push(a.join(' ')); }) as any);
  try {
    await pg`SELECT 1`;
    await Bun.sleep(1200);
    const running = pg`SELECT pg_sleep(30)`.then(() => null, (e) => e);
    await Bun.sleep(300);   // the age asserted below
    await untilRunning(admin, app, 'pg_sleep(30)');
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    const e: any = await running;
    expect(e?.code).toBe('CONNECTION_CLOSED');
    expect(e.connAgeMs).toBeGreaterThanOrEqual(1400);
    expect(e.connIdleMs).toBeGreaterThanOrEqual(1400);

    // The recovered-read line carries it: a pure read the server's session
    // end cut short is re-run on a fresh connection.
    const wrapRaw = postgres(url, { max: 1, onnotice() {}, connection: { application_name: app } as any });
    wrapped0 = wrapRaw;
    const wrapped = withReadOnlyRetry(wrapRaw);
    await wrapped.unsafe('SELECT 1');
    await Bun.sleep(1200);
    // .then sends it now: the wrapper's query is lazy, and awaited only below it
    // would be sent after the terminate (CI, 2026-11-02: no [db.dropped] line).
    const read = wrapped.unsafe("SELECT pg_sleep(1.5), 1 AS x").then((r: any) => r);
    await Bun.sleep(300);
    await untilRunning(admin, app, 'pg_sleep(1.5)');
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    expect(((await read) as any)[0].x).toBe(1);
    const line = warns.find((w) => w.includes('[db.dropped] recovered'));
    expect(line).toMatch(/ age_s=\d+\.\d idle_s=\d+\.\d/);
  } finally {
    spy.mockRestore();
    await pg.end({ timeout: 1 });
    await wrapped0?.end({ timeout: 1 });
    await admin.end({ timeout: 1 });
  }
}, 30_000);
