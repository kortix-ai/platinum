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
// A backend whose socket this process saw go away is ended at once
// (db/lostBackends.ts). This pass is the backstop, and it covers what no client
// saw: a process that died, a socket that stayed open with nothing on it.
//
// Only backends whose application_name starts with platinum-cp: every pool in
// db/client.ts names itself so and closes a connection after 30 s idle. A
// connection that legitimately stays idle by design must not carry that prefix
// (the db-wake LISTEN session in dbWake.ts is platinum-listen). Never a
// migration, an operator's psql, or another service.
//
// Two live switches, read on every pass so neither needs a restart:
//   db.zombie_reaper_enabled (default on): the whole reaper.
//   db.zombie_reap_idle_in_tx (default off): idle-in-transaction backends are
//     only REPORTED until a day of reports shows what it would have ended. A
//     backend waiting mid-statement for a minute is dead; one idle in an open
//     transaction may be a request awaiting S3, HTTP or a host command before
//     COMMIT, and terminating it would roll that operation back.
//
// An ABORTED transaction is ended regardless of that switch: a statement in it
// already failed, so nothing it did can commit, and ending it loses nothing.
// Prod 2026-11-05: pipelined chunk claims left main-pool connections idle in
// aborted transactions with no COMMIT or ROLLBACK ever coming, 12 in 47
// minutes, each a pool connection that never came back. Ending the backend
// closes the socket, which fails whatever the client still waits on there and
// gives the connection back to the pool.
//
// A backend of ours IDLE outside any transaction for minutes is wedged on our
// side: every pool closes a connection after 30 s idle (idle_timeout), so the
// only way one stays idle at the server is a client that still counts it busy,
// waiting on a reply it will never take (the server answered and went idle).
// Prod 2026-11-10 18:02-19:39: 21 request-pool connections went that way, each
// right after connecting (idle for exactly its age, 17-96 min), and nothing
// noticed: no transaction, no lock, so neither rule above sees them, and the
// silent-read check only covers hedged reads. The pool was down to a few
// working connections and GET /v1/sandboxes/:id p50 reached 23 s while the
// database sat idle; ending them took it from 15.7 s to 0.1 s in a minute.
// Ending such a backend loses nothing (no transaction, nothing held): the
// client's stuck statement fails and the pool opens a fresh connection. So it
// is always ended, like an aborted transaction.
//
// Runs on the region leader. During a handover two processes can overlap for a
// pass, which is harmless: terminating a backend is idempotent.

import { sql } from 'drizzle-orm';
import { cfgBool, K } from '../config';

/** Mid-statement, waiting for the client: legitimately milliseconds. */
const ZOMBIE_CLIENT_READ_S = 60;
/** Idle inside an open transaction: a request's statements are capped at 30 s. */
const ZOMBIE_IDLE_IN_TX_S = 120;
/** Idle outside a transaction: 10x the pools' idle_timeout (30 s), past which the client has lost it. */
const ZOMBIE_IDLE_S = 300;
const ZOMBIE_REAP_EVERY_MS = 30_000;

type ZombieBackend = { pid: number; app: string; state: string; wait_event: string | null; age_s: number; connection_s: number | null; wrote: boolean; query: string; terminated: boolean };

type Executor = { execute: (q: ReturnType<typeof sql>) => Promise<unknown> };

export async function reapZombieBackends(
  ex: Executor,
  opts: { clientReadS?: number; idleInTxS?: number; idleS?: number; appPrefix?: string; reapIdleInTx?: boolean } = {},
): Promise<ZombieBackend[]> {
  const clientReadS = opts.clientReadS ?? ZOMBIE_CLIENT_READ_S;
  const idleInTxS = opts.idleInTxS ?? ZOMBIE_IDLE_IN_TX_S;
  const idleS = opts.idleS ?? ZOMBIE_IDLE_S;
  const reapIdleInTx = opts.reapIdleInTx ?? cfgBool(K.DB_ZOMBIE_REAP_IDLE_IN_TX);
  const appLike = `${(opts.appPrefix ?? 'platinum-cp').replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rows = await ex.execute(sql`
    SELECT pid, application_name AS app, state, wait_event,
           extract(epoch from now() - CASE WHEN state = 'active' THEN query_start ELSE state_change END)::int AS age_s,
           extract(epoch from now() - backend_start)::int AS connection_s,
           backend_xid IS NOT NULL AS wrote,
           left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query,
           CASE WHEN state IN ('active', 'idle', 'idle in transaction (aborted)') OR ${reapIdleInTx} THEN pg_terminate_backend(pid) ELSE false END AS terminated
      FROM pg_stat_activity
     WHERE backend_type = 'client backend'
       AND pid <> pg_backend_pid()
       AND application_name LIKE ${appLike}
       AND ((state = 'active' AND wait_event_type = 'Client' AND wait_event = 'ClientRead'
             AND query_start < now() - make_interval(secs => ${clientReadS}))
         OR (state IN ('idle in transaction', 'idle in transaction (aborted)')
             AND state_change < now() - make_interval(secs => ${idleInTxS}))
         OR (state = 'idle' AND backend_xid IS NULL AND backend_xmin IS NULL
             AND state_change < now() - make_interval(secs => ${idleS})))
  `) as ZombieBackend[];
  for (const r of rows) {
    const verb = r.terminated ? 'terminated' : (r.state === 'idle in transaction' ? 'would terminate (report-only)' : 'could not terminate');
    console.error(`[db.zombie] ${verb} backend ${r.pid} (${r.app}, ${r.state}/${r.wait_event ?? '-'} for ${r.age_s}s, connection ${r.connection_s ?? '?'} s old, ${r.wrote ? 'holding a write' : 'nothing written'}): ${r.query}`);
  }
  if (rows.length) {
    const { captureException } = await import('../observability');
    const ended = rows.filter((r) => r.terminated).length;
    captureException(new Error(`${ended} of ${rows.length} stuck database backend(s) of the control plane terminated`), {
      kind: 'db_zombie_backend', pids: rows.map((r) => r.pid).join(','), reportOnly: String(rows.length - ended),
      // Keep the diagnostic with the event: console breadcrumbs are disabled.
      // Never ship query text or an arbitrary application_name (both can carry data).
      ...(cfgBool(K.DB_ZOMBIE_EVIDENCE) ? {
        backends: rows.slice(0, 20).map((r) => ({
          pid: r.pid,
          pool: /^platinum-cp-\d+$/.test(r.app) ? 'req'
            : r.app.match(/^platinum-cp-(ctl|ctl-vms|ctl-vms-crons|bg|admin|billing|blockers|catalog|global|live|prewarm|requests|retention|spendguard|status|sweep|usage|vol-loops)-\d+$/)?.[1] ?? 'other',
          state: r.state, wait_event: r.wait_event, age_s: r.age_s, connection_s: r.connection_s,
          wrote: r.wrote, terminated: r.terminated,
        })),
        backendsOmitted: Math.max(0, rows.length - 20),
      } : {}),
    });
  }
  return rows;
}

let started = false;

export function startZombieBackendReaper(ex: Executor): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!cfgBool(K.DB_ZOMBIE_REAPER_ENABLED)) return;
    reapZombieBackends(ex).catch((e) => console.warn(`[db.zombie] reap pass failed: ${e?.message ?? e}`));
  };
  setInterval(tick, ZOMBIE_REAP_EVERY_MS).unref();
}
