// A connection the server ends mid-statement must not hand that statement's
// state to the next one (patches/postgres@3.4.9.patch, reset() in closed()).
//
// postgres.js keeps the statement in flight per Connection, and a Connection
// outlives its socket: it reconnects. A FATAL (pg_terminate_backend, a pooler
// recycling its backend) arrives after some DataRows, and the ReadyForQuery that
// would clear them never comes. Unpatched, the first statement on the
// reconnected socket failed with the old 57P01, or resolved with undefined rows
// ahead of its own. CI 2026-10-30: the block sweep read `undefined` as a commit
// row ("undefined is not an object (evaluating 'c.kept')") and aborted the
// org's pass before its first shard.
import { expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';

dbTest('the first statement after a mid-statement kill gets its own rows, not the killed one\'s state', async () => {
  const app = `reconnect-state-${process.pid}`;
  const pg = postgres(url, { max: 1, connection: { application_name: app } as any, onnotice() {} });
  const admin = postgres(url, { max: 1 });
  try {
    for (let round = 0; round < 3; round++) {
      // A result already streaming, then a sleep: the session is ended in
      // the middle of the statement, as a pooler or an operator ends it.
      const killed = pg`SELECT g, repeat('x', 100) AS pad, CASE WHEN g = 2001 THEN pg_sleep(30)::text END AS s FROM generate_series(1, 2001) g`
        .then(() => 'resolved', (e) => String(e?.code));
      for (let i = 0; ; i++) {
        const [r] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${app} AND wait_event = 'PgSleep'`;
        if (r!.n > 0) break;
        if (i > 200) throw new Error('the statement never reached its sleep');
        await Bun.sleep(25);
      }
      await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
      expect(await killed).not.toBe('resolved');
      expect(await pg`SELECT ${round}::int AS x`).toEqual([{ x: round }] as any);
      expect(await pg`SELECT 7 AS y`).toEqual([{ y: 7 }] as any);
    }
  } finally {
    await pg.end({ timeout: 1 });
    await admin.end({ timeout: 1 });
  }
}, 30_000);
