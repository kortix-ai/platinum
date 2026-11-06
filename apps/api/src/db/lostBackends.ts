// The database backend behind a connection the control plane just lost.
//
// PlanetScale's edge ends busy connections at about four minutes (prod
// 2026-10-31: dead connections 174-264 s old, FIN from the edge). The client
// sees its socket close. The backend behind it does not: it stays active /
// ClientRead, or idle in its transaction, holding every row it locked, until
// the zombie reaper's next pass after 60 s (db/zombieBackends.ts).
//
// Prod 2026-11-05 23:02-23:16, an upload burst: 25 backends ended that way, each
// after 60-88 s, 16 of them on the chunk catalog's upsert, whose rows every
// other upload of the same chunks then waits for. Over the same minutes the
// fast routes' p90 went from ~60 ms to 2 s and POST /v1/sandboxes answered 65
// 503s. There were no such backends in the 40 minutes before it.
//
// The client knows the moment it happens and which backend it was, so it ends
// the backend at once, from another connection. This process will never speak
// to it again, so nothing is lost: an open transaction rolls back, as a dropped
// connection's should, and the statement that was running has already failed
// on the client.
//
// This pass matters beyond speed. The reaper ends a backend stuck mid-statement,
// but one idle in an open transaction it only reports while
// db.zombie_reap_idle_in_tx is off, because from the outside that looks like a
// request awaiting S3. Nothing else ends it: the database sets no idle timeout,
// so its locks would stay held. A report is therefore retried, not dropped.
//
// Live switch, read on every pass: db.end_lost_backends (default on).
//
// Imports nothing from the database or config at load: db/client.ts imports this
// file, and both of those import db/client.ts.

import { sql } from 'drizzle-orm';

export type LostBackend = { pid: number; app: string };
type Ended = { pid: number; app: string; state: string | null; wait_event: string | null; query: string | null; terminated: boolean };
type Executor = { execute: (q: ReturnType<typeof sql>) => Promise<unknown> };

/** Ended in one statement. */
const BATCH = 32;
/** Reports held while the database cannot answer. Past it, a report is dropped and said so. */
const PENDING_MAX = 1024;
/** Passes a report gets, and the wait between them: a drop often comes with its neighbours. */
export const LOST_TRIES = 8;
let retryMs = 2_000;

/** Tests: the wait between passes; returns a restore function. */
export function setLostRetryMs(ms: number): () => void {
  const prev = retryMs;
  retryMs = ms;
  return () => { retryMs = prev; };
}

/**
 * End these backends. A pid is only ever matched with the application_name of
 * the pool that lost it, so a pid the server has since given to something else
 * is left alone. One that has already gone is not an error: most have.
 */
export async function endLostBackends(ex: Executor, lost: LostBackend[]): Promise<Ended[]> {
  if (!lost.length) return [];
  const wanted = sql.join(lost.map((l) => sql`(${l.pid}::int, ${l.app}::text)`), sql`, `);
  return await ex.execute(sql`
    SELECT pid, application_name AS app, state, wait_event,
           left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query,
           pg_terminate_backend(pid) AS terminated
      FROM pg_stat_activity
     WHERE backend_type = 'client backend'
       AND pid <> pg_backend_pid()
       AND (pid, application_name) IN (VALUES ${wanted})
  `) as Ended[];
}

const pending = new Map<number, { app: string; tries: number }>();
let draining = false;

async function drain(): Promise<void> {
  let batch: Array<LostBackend & { tries: number }> = [];
  try {
    const { cfgBool, K } = await import('../config');
    const { dbControl } = await import('./client');
    while (pending.size) {
      batch = [...pending].slice(0, BATCH).map(([pid, l]) => ({ pid, ...l }));
      for (const l of batch) pending.delete(l.pid);
      if (cfgBool(K.DB_END_LOST_BACKENDS)) {
        for (const r of await endLostBackends(dbControl, batch)) {
          console.warn(`[db.lost] ${r.terminated ? 'ended' : 'could not end'} backend ${r.pid} (${r.app}, ${r.state ?? '-'}/${r.wait_event ?? '-'}): ${r.query ?? ''}`);
        }
      }
      batch = [];
    }
    draining = false;
  } catch (e: any) {
    for (const l of batch) {
      if (l.tries + 1 < LOST_TRIES) pending.set(l.pid, { app: l.app, tries: l.tries + 1 });
      else console.error(`[db.lost] gave up on backend ${l.pid} (${l.app}) after ${LOST_TRIES} passes: an open transaction there keeps its locks`);
    }
    console.warn(`[db.lost] pass failed (${pending.size} waiting): ${e?.message ?? e}`);
    if (pending.size) setTimeout(() => { void drain(); }, retryMs).unref?.();
    else draining = false;
  }
}

/** The socket of pool `app` went away with backend `pid` still working for it. */
export function noteLostBackend(pid: number | null | undefined, app: string): void {
  if (!pid) return;
  if (pending.size >= PENDING_MAX) {
    console.error(`[db.lost] dropped the report of backend ${pid} (${app}): ${PENDING_MAX} waiting`);
    return;
  }
  pending.set(pid, { app, tries: 0 });
  if (draining) return;
  draining = true;
  setTimeout(() => { void drain(); }, 0);
}

/** The postgres() option that reports a pool's lost backends. */
export function lostBackendOption(app: string): { onbackendlost: (pid: number) => void } {
  return { onbackendlost: (pid) => noteLostBackend(pid, app) };
}
