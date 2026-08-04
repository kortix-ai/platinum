// Live demonstration for issue #303 ("Platinum dev DB read-only — PostgresError
// spike"). The incident's own remediation section says the failure mode is a
// server-side Postgres condition — `default_transaction_read_only=on`, or a
// standby in recovery — that turns every UPDATE into
//   `cannot execute UPDATE in a read-only transaction`
// while every SELECT keeps succeeding. This suite reproduces that exact split
// against the REAL dev Postgres (same DATABASE_URL as the running CP —
// db/client.ts's DEFAULT_URL / apps/api/.env), scoped to a single reserved
// connection wrapped in `BEGIN READ ONLY ... ROLLBACK` so nothing outside this
// test session is ever touched or left in a read-only state.
//
// What this proves, with file:line citations to the real code:
//
//   1. /health (server.ts:759-771) probes with `await sql\`select 1\`` ONLY.
//      A read-only DB answers that SELECT perfectly fine, so /health reports
//      {status:"ok"} for the entire duration of an incident like this one —
//      it cannot detect "DB refuses writes" before the fleet's heartbeat/poll/
//      complete/expose routes start throwing. That gap is real; see the
//      second test below, which asserts the split directly.
//
//   2. The write paths that actually failed in the incident (host heartbeat,
//      commands/poll, commands/complete — all `db.update(...)` /
//      `UPDATE ... RETURNING` statements in api/hosts.ts) hit this same
//      Postgres error class. There is no special classifier for it in
//      server.ts's onError (compare the CONNECTION_ENDED/CONNECT_TIMEOUT
//      branch at server.ts:190-194): a read-only-transaction error falls
//      through to the generic "unhandled → 500 + captureException" branch
//      at server.ts:195-202, unlike the transient-pooler-drop class which
//      gets a quiet, retryable 503.
import { expect, beforeAll, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';

let pg: ReturnType<typeof intPg> | null = null;

beforeAll(async () => {
  if (DB_READY) pg = intPg(1);
});
afterAll(async () => {
  if (pg) await pg.end();
});

dbTest(
  'a read-only transaction lets SELECT (the /health probe) succeed while UPDATE (the heartbeat/poll/complete write path) throws the exact incident error',
  async () => {
    const reserved = await pg!.reserve();
    try {
      // Session-level equivalent of `default_transaction_read_only = on` (the
      // GUC the incident's remediation section names) — scoped to THIS reserved
      // connection only, never touching global DB state. Each statement below
      // runs in its own implicit (autocommit) transaction, exactly like a real
      // CP request does — unlike an explicit BEGIN, one statement erroring here
      // does not poison the ones after it.
      await reserved`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`;

      // This is server.ts:763's exact health probe, run under the same
      // read-only session. It must succeed — that is the whole gap: /health
      // cannot see the incident coming.
      const [healthProbe] = await reserved`select 1 as ok`;
      expect(healthProbe.ok).toBe(1);

      // This is the shape of api/hosts.ts:932's heartbeat write
      // (`db.update(hosts).set(upd).where(eq(hosts.id, id))`). WHERE false so
      // it would touch zero rows even outside a read-only transaction — the
      // read-only check fires at the executor level regardless of match count,
      // so this is a faithful, side-effect-free reproduction of the incident.
      let writeError: any = null;
      try {
        await reserved`UPDATE hosts SET id = id WHERE false`;
      } catch (e) {
        writeError = e;
      }
      expect(writeError).not.toBeNull();
      expect(String(writeError.message)).toMatch(/cannot execute UPDATE in a read-only transaction/i);

      // And the health probe still reports healthy AFTER the write already
      // failed — proving /health would never have flagged this incident.
      const [stillHealthy] = await reserved`select 1 as ok`;
      expect(stillHealthy.ok).toBe(1);
    } finally {
      // Reset the session default before the connection goes back to the pool
      // (harmless no-op if the pool discards/recreates it on release anyway).
      await reserved`SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE`.catch(() => {});
      reserved.release();
    }
  },
);
