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

dbTest('a dropped connection is logged with the connection age and idle time', async () => {
  const app = `dbdrop-age-${process.pid}`;
  const admin = postgres(url, { max: 1, onnotice() {} });
  const pg = postgres(url, { max: 1, onnotice() {}, connection: { application_name: app } as any });
  const warns: string[] = [];
  let wrapped0: postgres.Sql | null = null;
  const spy = spyOn(console, 'warn').mockImplementation(((...a: unknown[]) => { warns.push(a.join(' ')); }) as any);
  try {
    const [{ pid }] = await pg`SELECT pg_backend_pid() AS pid`;
    await Bun.sleep(1200);
    const running = pg`SELECT pg_sleep(30)`.then(() => null, (e) => e);
    await Bun.sleep(300);
    await admin`SELECT pg_terminate_backend(${pid}::int)`;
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
    await admin`SELECT 1`;
    // Long on a backend older than a second (the one killed below), instant
    // on the fresh connection the retry opens. The kill finds the backend
    // that really runs the read in pg_stat_activity: a pid read beforehand
    // was not always the read's, and a fixed sleep could end before a slow
    // runner's kill (staging deploys, 2026-11-04: no retry, no line).
    // A query runs once something awaits it: started now, so it is running
    // when the kill comes.
    const read = wrapped.unsafe(
      "SELECT pg_sleep(CASE WHEN (SELECT now() - backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid()) > interval '1 second' THEN 30 ELSE 0 END), 1 AS x",
    ).then((r: unknown) => r);
    let victim: number | undefined;
    for (const end = Date.now() + 10_000; victim === undefined && Date.now() < end; await Bun.sleep(50)) {
      const rows = await admin`SELECT pid FROM pg_stat_activity
        WHERE application_name = ${app} AND state = 'active' AND query LIKE '%backend_start%' AND pid <> pg_backend_pid()`;
      victim = rows[0]?.pid;
    }
    expect(victim, 'the read never showed up as active').toBeDefined();
    await admin`SELECT pg_terminate_backend(${victim!}::int)`;
    expect(((await read) as any)[0].x).toBe(1);
    // Either recovery path is legitimate (the kill can land on the sent
    // statement or race a pipelined one); both must carry the fields.
    let line: string | undefined;
    for (const end = Date.now() + 5000; !line && Date.now() < end; await Bun.sleep(50)) {
      line = warns.find((w) => /\[db\.(dropped|unsent)\] recovered/.test(w));
    }
    expect(line, `no recovered line among: ${JSON.stringify(warns)}`).toBeDefined();
    expect(line).toMatch(/ age_s=\d+\.\d idle_s=\d+\.\d/);
  } finally {
    spy.mockRestore();
    await pg.end({ timeout: 1 });
    await wrapped0?.end({ timeout: 1 });
    await admin.end({ timeout: 1 });
  }
}, 30_000);
