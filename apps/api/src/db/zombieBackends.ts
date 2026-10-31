// A database backend the control plane stopped talking to, still holding what
// its statement locked.
//
// Prod 2026-10-31 03:13-03:27: a control-pool backend sat `active` / ClientRead
// for 15 minutes on the reconciler's hosts health query. postgres.js sends a
// statement it has not prepared on that connection as Parse + Describe + Flush
// and only sends Bind/Execute/Sync once the describe reply is in, so the backend
// was mid-statement, waiting for a second half that never came, and holding the
// ACCESS SHARE lock on hosts that parsing took. A deploy's ALTER TABLE hosts
// queued for ACCESS EXCLUSIVE behind it, every query touching hosts queued
// behind the ALTER, and users got 612 503s in two minutes.
//
// Postgres never ends such a backend by itself: a backend waiting for client
// input ignores query cancels, statement_timeout included, and
// idle_in_transaction_session_timeout does not apply to an active one. So the
// control plane ends its own: a backend of ours waiting mid-statement for
// longer than any client ever legitimately takes between Describe and Bind, or
// idle inside a transaction past what statement_timeout allows a request.
//
// Only backends whose application_name starts with platinum-cp (every pool in
// db/client.ts names itself so): never a migration, an operator's psql, or
// another service. PT_DB_ZOMBIE_REAPER=0 turns it off.

import { sql } from 'drizzle-orm';

/** Mid-statement, waiting for the client: legitimately milliseconds. */
export const ZOMBIE_CLIENT_READ_S = 60;
/** Idle inside an open transaction: a request's statements are capped at 30 s. */
export const ZOMBIE_IDLE_IN_TX_S = 120;
export const ZOMBIE_REAP_EVERY_MS = 30_000;

export type ZombieBackend = { pid: number; app: string; state: string; wait_event: string | null; age_s: number; query: string; terminated: boolean };

type Executor = { execute: (q: ReturnType<typeof sql>) => Promise<unknown> };

export async function reapZombieBackends(
  ex: Executor,
  opts: { clientReadS?: number; idleInTxS?: number; appPrefix?: string } = {},
): Promise<ZombieBackend[]> {
  const clientReadS = opts.clientReadS ?? ZOMBIE_CLIENT_READ_S;
  const idleInTxS = opts.idleInTxS ?? ZOMBIE_IDLE_IN_TX_S;
  const appLike = `${(opts.appPrefix ?? 'platinum-cp').replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rows = await ex.execute(sql`
    SELECT pid, application_name AS app, state, wait_event,
           extract(epoch from now() - CASE WHEN state = 'active' THEN query_start ELSE state_change END)::int AS age_s,
           left(regexp_replace(query, '\s+', ' ', 'g'), 160) AS query,
           pg_terminate_backend(pid) AS terminated
      FROM pg_stat_activity
     WHERE backend_type = 'client backend'
       AND pid <> pg_backend_pid()
       AND application_name LIKE ${appLike}
       AND ((state = 'active' AND wait_event_type = 'Client' AND wait_event = 'ClientRead'
             AND query_start < now() - make_interval(secs => ${clientReadS}))
         OR (state IN ('idle in transaction', 'idle in transaction (aborted)')
             AND state_change < now() - make_interval(secs => ${idleInTxS})))
  `) as ZombieBackend[];
  for (const r of rows) {
    console.error(`[db.zombie] terminated backend ${r.pid} (${r.app}, ${r.state}/${r.wait_event ?? '-'} for ${r.age_s}s, ` +
      `terminated=${r.terminated}): ${r.query}`);
  }
  if (rows.length) {
    const { captureException } = await import('../observability');
    captureException(new Error(`terminated ${rows.length} stuck database backend(s) of the control plane`),
      { kind: 'db_zombie_backend', pids: rows.map((r) => r.pid).join(',') } as any);
  }
  return rows;
}

let started = false;

export function startZombieBackendReaper(ex: Executor): void {
  if (started || process.env.PT_DB_ZOMBIE_REAPER === '0') return;
  started = true;
  const tick = () => {
    reapZombieBackends(ex).catch((e) => console.warn(`[db.zombie] reap pass failed: ${e?.message ?? e}`));
  };
  setInterval(tick, ZOMBIE_REAP_EVERY_MS).unref();
}
