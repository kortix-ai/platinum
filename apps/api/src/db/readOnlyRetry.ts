// Survive a pooler that hands us a READ-ONLY backend, at the driver level.
//
// PROD INCIDENT 2026-08-11 17:30-17:45 UTC. 500+ of
//   PostgresError: cannot execute UPDATE in a read-only transaction
// plus [alert:cp_sampler_stale] after the status sampler stopped writing for
// 186s. The database was HEALTHY throughout: on a fresh connection using the
// CP's own DATABASE_URL, pg_is_in_recovery=false, default_transaction_read_only
// =off, 22/100 connections, and 10 of 10 fresh psql connections were writable.
//
// The cause is the transaction pooler. DATABASE_URL points at PlanetScale on
// :6432, which multiplexes every transaction onto whichever server backend is
// free, and it was intermittently routing transactions to a read-only/standby
// backend while still advertising a writable primary. So the fault is
// PER-TRANSACTION, not per-connection — which is why restarting the CP only
// dented the rate (18/15s -> 3/15s) and never cleared it, and why
// max_lifetime:120 in client.ts (aimed at evicting a poisoned CONNECTION) could
// not help either.
//
// A read-only refusal is therefore transient and safe to retry: Postgres aborts
// the statement server-side so nothing partial was written, and the next attempt
// goes through the pooler again and very likely lands on a writable backend.
//
// WHY AT THE DRIVER AND NOT AT CALL SITES
// We already had the retry — client.ts exported withWriteRetry() after the
// 2026-08-04 window. Fifteen months of writes later it guarded exactly ONE of
// the 306 write statements in this codebase (leader.ts). That is the whole
// lesson: a helper callers must remember to wrap is a helper that is absent
// wherever it matters, and it reads as protection in review. So the retry lives
// on the client every query already goes through, and no call site opts in.

import type { Sql } from 'postgres';
import { connectionAgeFields, isConnectTimeoutError, isDroppedConnectionError, isReadOnlyDbError, isUnsentStatementError } from '../dbErrors';

// Hardcoded on purpose (no new env knobs). 4 attempts over ~230ms: long enough
// for the pooler to route us somewhere else several times, short enough that the
// 10s reconciler tick and an inbound HTTP request both still finish inside it.
// MEASURED, not guessed. Within an hour of shipping the 4-attempt version, prod
// logged 40 recovered / 25 exhausted in three minutes. Each attempt is routed
// independently, so an exhaustion is p^ATTEMPTS: 25/65 = 0.38 = p^4 puts p, the
// share of pooler backends refusing writes, at ~0.78. FOUR attempts is simply
// too few against a majority-bad pool — it left ~8 hard failures a minute
// reaching callers (heartbeats, command polls, the reconciler).
//
// At p=0.78: 4 attempts -> 38% fail, 8 -> 14%, 12 -> 5%. Eight is where the
// curve stops paying: the added tail latency (~1.3s worst case) is still under
// the callers' own timeouts, and doubling again would buy 9 points for another
// two seconds.
//
// This is TOLERANCE, NOT A CURE. p=0.78 means most of PlanetScale's pooler
// backends are serving a read-only node on a healthy primary — their bug, and
// the exhaustion message says so, so nobody reads a raised attempt count as
// "handled". If exhaustions persist at these depths the answer is an incident
// with the provider, not more retries.
export const ATTEMPTS = 8;
const BACKOFF_MS = [20, 60, 150, 200, 200, 250, 300];

/** Retry counters, so pooler misrouting is a NUMBER instead of a log grep. */
export const readOnlyRetryStats = { retries: 0, recovered: 0, exhausted: 0 };

// A DROPPED CONNECTION under a pure read is retried too, twice.
//
// Prod, 2026-10-18, with no load problem left: 5-17 CONNECTION_CLOSED and ~3
// SQLSTATE 57P01 ("terminating connection due to administrator command") an
// hour, almost all under GET /v1/sandboxes and GET /v1/sandboxes/:id. Each was a
// 503 to a customer for a read the next connection answers at once. A write
// stays unretried: the server may have committed it before the socket died, and
// the caller cannot tell. So does a transaction, which can die inside COMMIT —
// unless it cannot have written anything:
//
//   - its BEGIN died, so its body never ran;
//   - it is READ ONLY: declared in begin()'s options, or (drizzle's
//     db.transaction(fn, { accessMode: 'read only' })) as the body's first
//     statement. PostgreSQL then refuses every write inside it, so a re-run
//     can only re-read.
//
// Prod, 2026-10-31: GET /v1/sandboxes?paginated=true (the CLI's and the Python
// SDK's list) reads its page and count in one read-only snapshot, and each of
// its drops answered the customer 503 in 7-30 ms.
export const DROP_ATTEMPTS = 3;
const DROP_BACKOFF_MS = [25, 100];
export const droppedReadRetryStats = { retries: 0, recovered: 0 };

// A CONNECT TIMEOUT is retried for ANY statement, writes included, twice.
//
// Prod, 2026-10-30, on the direct endpoint: `write CONNECT_TIMEOUT
// ...:5432` rose to ~800 an hour in bursts, under volume saves, reapers, merge
// dispatch and user requests that answered 503. The database had connections to
// spare and no long queries; some NEW connections simply took longer than
// connect_timeout to establish. postgres.js fails only the query that triggered
// the connect, before it was sent (dbErrors.isConnectTimeoutError), so nothing
// ran and a re-run cannot double-apply. Two retries, 100-500 ms jittered: the
// retry usually lands on an already-open pool connection, and the worst case
// (three full connect timeouts) stays under twenty seconds.
//
// A transaction is retried only when its BEGIN never got a connection, i.e. the
// callback was never entered. Once the body runs, a CONNECT_TIMEOUT it rethrows
// may come from another client and other statements may already have committed.
export const CONNECT_ATTEMPTS = 3;
const CONNECT_BACKOFF_MS: [number, number] = [100, 500];
export const connectTimeoutRetryStats = { retries: 0, recovered: 0, exhausted: 0 };

// A dropped connection under a statement that NEVER RAN is retried for any
// statement, writes included, twice — the same rule as a connect timeout.
//
// Prod, 2026-10-30: after the connect stall was fixed, CONNECTION_CLOSED on
// writes (heartbeats, command completion, sandbox creates) answered 503 several
// times an hour. Reproduced against a server ending sessions: every failed
// write had not run. The server's FATAL races the next statement onto the
// socket, a statement pipelined behind the one it ended was never started, and
// one queued for the next flush never left the process. The driver marks
// exactly those (dbErrors.isUnsentStatementError); the statement the session
// died under stays unretried. A transaction, as with a connect timeout, only
// when its BEGIN never ran.
const UNSENT_ATTEMPTS = 3;
const UNSENT_BACKOFF_MS = [25, 100];
const unsentRetryStats = { retries: 0, recovered: 0, exhausted: 0 };
const connectBackoff = () =>
  CONNECT_BACKOFF_MS[0] + Math.random() * (CONNECT_BACKOFF_MS[1] - CONNECT_BACKOFF_MS[0]);

// HEDGE: a pure read with no answer after HEDGE_MS is sent ONCE more, and the
// first answer wins.
//
// Prod 2026-11-02 00:00-20:00 UTC: 96 GET /v1/sandboxes/:id answered after 5-54 s
// (p50 8.1 s), 11 seconds with 3 or more of them, while [pool:req] SATURATED
// fired 0 times.
// Not a saturated pool: ONE connection gone silent (postgres.js queues queries
// per connection), every request routed to it waiting until the kernel's
// retransmits met a reset (15:59:24: 54 s, then read ECONNRESET). Neither
// statement_timeout (the server never got the query) nor TCP keepalive (the
// socket is busy, not idle) ends that wait. A second send goes to another
// connection — the stuck one is busy — so the answer comes in about HEDGE_MS.
//
// Only a pure read (re-running it changes nothing), only a top-level statement
// (never inside a transaction, never a stream), once per query. Bounded so it
// can never double a slow database: at most HEDGE_MAX_IN_FLIGHT at once and
// HEDGE_PER_MINUTE a minute; past either the read just waits, as before. The
// loser's late answer or error is swallowed and counted.
const HEDGE_MS = 5_000;
const HEDGE_MAX_IN_FLIGHT = 4;
const HEDGE_PER_MINUTE = 30;
const SILENT_CHECK_MS = 2_000;   // see recycleSilent
export const hedgeStats = { fired: 0, won: 0, skipped: 0 };
export const silentStats = { checked: 0, recycled: 0, busy: 0, answered: 0, inconclusive: 0 };
const HEDGE_DEFAULTS = { ms: HEDGE_MS, maxInFlight: HEDGE_MAX_IN_FLIGHT, perMinute: HEDGE_PER_MINUTE, checkMs: SILENT_CHECK_MS };
let hedge = { ...HEDGE_DEFAULTS };
let hedgesInFlight = 0;
let hedgeWindow = { start: 0, count: 0 };
/** Tests only: shorter waits and smaller caps. */
export function _setHedgeForTests(o: Partial<typeof hedge> | null): void {
  hedge = o ? { ...hedge, ...o } : { ...HEDGE_DEFAULTS };
  hedgesInFlight = 0;
  hedgeWindow = { start: 0, count: 0 };
  hedgeStats.fired = hedgeStats.won = hedgeStats.skipped = 0;
  silentStats.checked = silentStats.recycled = silentStats.busy = silentStats.answered = silentStats.inconclusive = 0;
}

function hedgeAllowed(now: number): boolean {
  if (now - hedgeWindow.start >= 60_000) hedgeWindow = { start: now, count: 0 };
  return hedgesInFlight < hedge.maxInFlight && hedgeWindow.count < hedge.perMinute;
}

// `pure` is asked only when the timer fires: rendering the statement's text on
// the happy path is the cost the lazy label above exists to avoid.
function hedged<T>(attempt: () => Promise<T>, what: StatementLabel, pure: () => boolean,
  onStuck?: (since: number, unanswered: () => boolean) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t0 = Date.now();
    const since = performance.now();
    let settled = false;
    let second: Promise<T> | null = null;
    let firstError: unknown = undefined;
    let firstFailed = false;
    let firstDone = false;
    let secondFailed = false;
    const win = (v: T, byHedge: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (byHedge) {
        hedgeStats.won++;
        console.warn(`[db.hedge] ${label(what)} had no answer in ${hedge.ms}ms; the re-sent read answered after ` +
          `${Date.now() - t0}ms (fired=${hedgeStats.fired}, won=${hedgeStats.won}, skipped=${hedgeStats.skipped})`);
        // The first send is still unanswered: its connection may be silent.
        onStuck?.(since, () => !firstDone);
      }
      resolve(v);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      if (!pure()) return;
      const now = Date.now();
      if (!hedgeAllowed(now)) { hedgeStats.skipped++; return; }
      hedgesInFlight++; hedgeWindow.count++; hedgeStats.fired++;
      second = attempt();
      second.then((v) => win(v, true), (e) => {
        secondFailed = true;
        // Both failed: the first's error is the one the caller would have seen.
        if (!settled && firstFailed) { settled = true; reject(firstError ?? e); }
      }).finally(() => { hedgesInFlight--; });
    }, hedge.ms);
    (timer as any).unref?.();
    attempt().then((v) => { firstDone = true; win(v, false); }, (e) => {
      firstDone = true;
      if (settled) return;
      if (second && !secondFailed) { firstFailed = true; firstError = e; return; }   // the re-sent read may still answer
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

// SILENT CONNECTION: a hedge that wins says the first send's connection gave
// no answer for HEDGE_MS while another answered at once. postgres.js pipelines
// new statements onto a busy connection, so a silent one keeps collecting them,
// more than the hedge budget can re-send (lane, 2026-11-02: 5 of 28 connections
// silenced under 16 clients; 14 requests answered at ~5 s, 16 waited ~100 s,
// until the packets flowed again). So the connection itself is ended, the way a
// reset would end it: its pure reads re-run elsewhere (DROP_ATTEMPTS), what never
// left the process re-runs (UNSENT_ATTEMPTS), and a write that may have run
// fails now instead of after the kernel's retransmits.
//
// Only when it is provably not working: nothing received on it for HEDGE_MS, the
// first send still unanswered, and the server reports that backend `idle`, gone,
// or `active` waiting on Client/ClientRead (mid-statement, waiting for the rest
// of it from us). Any other `active` is a slow statement ahead of ours, never ended. No answer from
// the server within SILENT_CHECK_MS, any other state, or a byte arriving
// meanwhile: left alone.
//
// Quiet time, not "no byte since the send": a busy connection takes the replies
// of what was pipelined ahead right up to the moment it goes silent, so a byte
// after the send says nothing about now (prod, 2026-11-02, 19 min on 5612afa08:
// 64 hedges won, 0 sockets ended, while the lane, whose fault starts before the
// send, ended every one). A socket quiet for less than HEDGE_MS gets the rest of
// that window first.
const recycling = new WeakSet<object>();

export async function recycleSilent(client: any, q: any, since: number, unanswered: () => boolean = () => true): Promise<void> {
  const conn = q?.ptConnection;
  const pid = q?.state?.pid;
  if (!conn || typeof conn.destroySilent !== 'function' || typeof pid !== 'number' || recycling.has(conn)) return;
  recycling.add(conn);
  const quietFor = () => performance.now() - conn.lastData;
  const left = (why: string) => console.warn(`[db.silent] backend ${pid} left alone: ${why} (quiet ${Math.round(quietFor())}ms, ` +
    `checked=${silentStats.checked}, recycled=${silentStats.recycled}, busy=${silentStats.busy}, answered=${silentStats.answered}, inconclusive=${silentStats.inconclusive})`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    silentStats.checked++;
    if (quietFor() < hedge.ms) {
      // Rounded up: a timer of 4,999.4 ms fires at 4,999, and "quiet for less than the
      // window" would then leave a silent socket alone by a fraction of a millisecond.
      await new Promise((r) => { const t = setTimeout(r, Math.ceil(hedge.ms - quietFor()) + 1); (t as any).unref?.(); });
    }
    if (!unanswered()) { silentStats.answered++; left('its first send ended (an answer, or an error that was retried)'); return; }
    if (quietFor() < hedge.ms) { silentStats.answered++; left('bytes arrived on it'); return; }
    const rows: any = await Promise.race([
      // What it runs too, for the log: on prod the backend behind a hedge was mostly
      // `active` (4 of 6 checks in the first 8 minutes of 362909291), a read queued
      // behind a slow statement on the same connection, and the line could not say which.
      client.unsafe(`select state, wait_event_type, wait_event, round(extract(epoch from now() - query_start) * 1000) as ms,
        left(regexp_replace(query, '\\s+', ' ', 'g'), 140) as q from pg_stat_activity where pid = $1`, [pid]),
      new Promise((r) => { timer = setTimeout(() => r(null), hedge.checkMs); (timer as any).unref?.(); }),
    ]);
    if (rows === null) { silentStats.inconclusive++; left('the server did not answer the check'); return; }
    const state = rows[0]?.state;   // no row: the backend is gone
    const r0 = rows[0] ?? {};
    // `active` waiting on Client/ClientRead is not a slow statement ahead of ours: the server is in the middle of
    // a statement and waits for the rest of it from us (the Bind/Execute/Sync after a Describe, or the tail of a
    // pipelined write) while this side has heard nothing for HEDGE_MS. The bytes are lost one way or the other,
    // and TCP's retransmit backoff decides when they move again. Prod 2026-11-11 17:50-17:54: backends 1924472
    // (UPDATE volume_commits) and 1924407 (INSERT billing_events) sat exactly so, quiet 117 s, left alone here,
    // while 87 GET /v1/sandboxes/:id queued behind them and answered after 40-227 s; the zombie reaper ends the
    // same state server-side only after 60 s (db/zombieBackends.ts). Ending the socket is safe for the same reason
    // as an idle one: lostBackends.ts terminates the backend at once, so its statement, uncommitted without its
    // Sync, rolls back, pure reads re-run elsewhere, and a write fails now instead of minutes from now.
    const stuckSend = state === 'active' && r0.wait_event_type === 'Client' && r0.wait_event === 'ClientRead';
    // `idle in transaction` while a statement of that transaction waits here for its answer: the server is done
    // and waits for us; the statement or its reply was lost (watchTransaction below asks for this check). Prod
    // 2026-11-11 17:22-18:51: four backends sat so for 220-456 s, two holding row locks, one blocking a request,
    // and nothing ended them (db.zombie_reap_idle_in_tx is report-only).
    const idleInTx = state === 'idle in transaction' || state === 'idle in transaction (aborted)';
    if (state !== undefined && state !== 'idle' && !idleInTx && !stuckSend) {
      silentStats.busy++;
      const wait = r0.wait_event ? `, waiting on ${r0.wait_event_type}/${r0.wait_event}` : '';
      const ran = r0.ms != null ? `, ${r0.ms}ms into` : '';
      left(`the server reports it ${state}${wait}${ran}: ${r0.q ?? '?'}`);
      return;
    }
    if (!unanswered()) { silentStats.answered++; left('its first send ended (an answer, or an error that was retried)'); return; }
    if (quietFor() < hedge.ms) { silentStats.answered++; left('bytes arrived on it'); return; }
    if (conn.destroySilent()) {
      silentStats.recycled++;
      const where = stuckSend ? `active on the server waiting for the rest of its statement (Client/ClientRead, ${r0.ms ?? '?'}ms into: ${r0.q ?? '?'})`
        : `${state ?? 'gone'} on the server`;
      console.warn(`[db.silent] backend ${pid} is ${where}, and its connection here received ` +
        `nothing for ${Math.round(quietFor())}ms: closed, its statements re-run or failed ` +
        `(checked=${silentStats.checked}, recycled=${silentStats.recycled})`);
    }
  } catch {
    silentStats.inconclusive++;
    left('the check failed');
  } finally {
    clearTimeout(timer);
    recycling.delete(conn);
  }
}

// A statement whose re-run changes nothing. Locking reads, sequence calls,
// advisory locks, NOTIFY and SELECT INTO are excluded.
export function isPureRead(text: string): boolean {
  return /^\s*select\b/i.test(text)
    && !/\b(for\s+(no\s+key\s+)?update|for\s+(key\s+)?share|nextval|setval|pg_advisory\w*|pg_try_advisory\w*|pg_notify|into)\b/i.test(text);
}

/** One line, bounded — enough to identify the statement without dumping a query. */
function brief(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/**
 * The statement label, rendered only when a message actually needs it.
 *
 * It used to be rendered for EVERY statement, before the statement ran: a
 * whitespace-collapsing regex over the full SQL text, and drizzle's text for a
 * `sandboxes` row is ~3 KB of quoted column names. The label is read only on a
 * retry or an exhaustion, which is to say almost never, so the work was 2-4% of
 * the control plane's JavaScript time on the read path (CPU profile, Dev,
 * 2026-10-18) for a string nobody looked at.
 */
type StatementLabel = string | (() => string);
function label(what: StatementLabel): string {
  return typeof what === 'function' ? what() : what;
}

/**
 * The loud, DIFFERENT error for "every attempt hit a read-only backend".
 *
 * Requirement born from this incident: the page we got said `cannot execute
 * UPDATE in a read-only transaction`, which reads like the 2026-08-04 event
 * whose cause WAS pool exhaustion — so the first 15 minutes went into
 * pg_stat_activity and connection counts while the pool was completely healthy.
 * Exhaustion means something categorically different from a single retryable
 * blip, so it must not be worded the same.
 *
 * Keeps code '25006' so the existing classifiers (dbErrors.infraFingerprint,
 * server.ts onError) still group it as infrastructure rather than a 500.
 */
function exhausted(last: unknown, what: StatementLabel): Error {
  const original = (last as { message?: string })?.message ?? String(last);
  const spent = BACKOFF_MS.reduce((a, b) => a + b, 0);
  return Object.assign(
    new Error(
      `[db.readonly] EXHAUSTED after ${ATTEMPTS} attempts over ~${spent}ms: every attempt was refused ` +
      `by a read-only backend (SQLSTATE 25006). Statement: ${label(what)}. Original: ${original}. ` +
      `THIS IS NOT CONNECTION SATURATION AND NOT POOL SIZING — do not start in pg_stat_activity; ` +
      `that misread cost the first 15 minutes of the 2026-08-11 incident. Behind a transaction pooler ` +
      `each attempt is routed independently, so ${ATTEMPTS} refusals in a row means it is no longer one ` +
      `misrouted backend: either the pooler is sending ALL traffic to a standby, or the cluster really ` +
      `failed over. Check "SELECT pg_is_in_recovery(), current_setting('default_transaction_read_only')" ` +
      `on a FRESH connection with the CP's own DATABASE_URL before touching anything else.`,
    ),
    { code: '25006', cause: last, poolerReadOnlyExhausted: true },
  );
}

/**
 * Run one attempt-producing thunk until it stops hitting a read-only backend.
 *
 * SQLSTATE 25006 is retried; a dropped connection when pureRead() says the
 * statement is a plain SELECT (DROP_ATTEMPTS); a connect timeout or a drop
 * before the statement ran when connectRetryable() allows it (CONNECT_ATTEMPTS,
 * UNSENT_ATTEMPTS; always, for a single statement). Everything else — a
 * constraint violation, a write that may have run, a bug
 * — rethrows on the first attempt, because retrying those hides real problems
 * and doubles the damage of a non-idempotent write.
 */
async function retrying<T>(
  run: () => PromiseLike<T>, what: StatementLabel, pureRead?: () => boolean,
  connectRetryable: () => boolean = () => true, cancelled: () => boolean = () => false,
): Promise<T> {
  let drops = 0;
  let connects = 0;
  let unsent = 0;
  let readOnly = 0;
  let dropFields = '';
  let unsentFields = '';
  for (;;) {
    try {
      const out = await run();
      if (drops > 0) {
        droppedReadRetryStats.recovered++;
        console.warn(
          `[db.dropped] recovered after ${drops} dropped connection(s) under ${label(what)} ` +
          `(total retries=${droppedReadRetryStats.retries}, recovered=${droppedReadRetryStats.recovered})${dropFields}`,
        );
      }
      if (unsent > 0) {
        unsentRetryStats.recovered++;
        console.warn(
          `[db.unsent] recovered after ${unsent} statement(s) lost before they ran under ${label(what)} ` +
          `(total retries=${unsentRetryStats.retries}, recovered=${unsentRetryStats.recovered})${unsentFields}`,
        );
      }
      if (connects > 0) {
        connectTimeoutRetryStats.recovered++;
        console.warn(
          `[db.connect] recovered after ${connects} CONNECT_TIMEOUT(s) under ${label(what)} ` +
          `(total retries=${connectTimeoutRetryStats.retries}, recovered=${connectTimeoutRetryStats.recovered})`,
        );
      }
      if (readOnly > 0) {
        readOnlyRetryStats.recovered++;
        // The success line is the point of the whole exercise: before this, a
        // misrouted transaction was either a 503 or nothing at all, so the true
        // rate of pooler misrouting was invisible.
        console.warn(
          `[db.readonly] recovered on attempt ${readOnly + 1}/${ATTEMPTS} — the pooler had handed us a ` +
          `read-only backend for ${label(what)} (total retries=${readOnlyRetryStats.retries}, ` +
          `recovered=${readOnlyRetryStats.recovered})`,
        );
      }
      return out;
    } catch (e) {
      // The caller stopped waiting and cancelled (cancelledError): no other attempt.
      if (cancelled()) throw e;
      if (isConnectTimeoutError(e) && connectRetryable()) {
        if (connects + 1 < CONNECT_ATTEMPTS) {
          connects++;
          connectTimeoutRetryStats.retries++;
          await new Promise((r) => setTimeout(r, connectBackoff()));
          continue;
        }
        connectTimeoutRetryStats.exhausted++;
        throw e;
      }
      if (isUnsentStatementError(e) && connectRetryable()) {
        if (unsent + 1 < UNSENT_ATTEMPTS) {
          unsentRetryStats.retries++;
          unsentFields = connectionAgeFields(e);
          await new Promise((r) => setTimeout(r, UNSENT_BACKOFF_MS[unsent++]));
          continue;
        }
        unsentRetryStats.exhausted++;
        throw e;
      }
      if (!isReadOnlyDbError(e)) {
        if (drops + 1 < DROP_ATTEMPTS && isDroppedConnectionError(e) && pureRead?.()) {
          droppedReadRetryStats.retries++;
          dropFields = connectionAgeFields(e);
          await new Promise((r) => setTimeout(r, DROP_BACKOFF_MS[drops++]));
          continue;
        }
        throw e;
      }
      if (readOnly + 1 >= ATTEMPTS) {
        readOnlyRetryStats.exhausted++;
        const err = exhausted(e, what);
        console.error(err.message);
        throw err;
      }
      readOnlyRetryStats.retries++;
      await new Promise((r) => setTimeout(r, BACKOFF_MS[readOnly++]));
    }
  }
}

// postgres.js Query methods that only set a flag and return the query, so they
// can be replayed onto the fresh Query each attempt builds. Drizzle uses
// .values() on every mapped select, which is why this list cannot be empty.
const REPLAYABLE = ['values', 'raw', 'simple', 'describe'] as const;

// Streaming members we deliberately do NOT retry: a cursor/forEach delivers rows
// as they arrive, so replaying mid-stream would hand the caller duplicates.
// These bind to ONE real query and behave exactly as the driver intends.
const STREAMING = ['cursor', 'forEach', 'readable', 'writable'] as const;

/**
 * What a cancelled statement or transaction rejects with when it is stopped
 * before its next attempt. No connection code: nothing retries it.
 */
function cancelledError(): Error {
  return Object.assign(new Error('the statement was cancelled before it was sent again: its caller stopped waiting'), { ptCancelled: true });
}

/**
 * A lazy stand-in for a postgres.js Query that rebuilds the Query per attempt.
 *
 * It cannot simply wrap one Query: Query is single-shot (`executed` latches in
 * handle()), so a retry MUST construct a new one — hence the thunk plus a
 * replayed chain of .values()/.raw()/... calls.
 *
 * It extends Promise for the same reason postgres.js's own Query does: callers
 * and tooling treat a query AS a promise (Promise.all, `instanceof Promise`,
 * bun's expect().rejects). A bare thenable passes `await` and then fails those,
 * which is the kind of difference that shows up only in the one place nobody
 * tested. Execution still starts on then/catch/finally, never at construction,
 * so an un-awaited query runs nothing and cannot raise an unhandled rejection.
 */
class RetryingQuery extends Promise<any> {
  // Chained .then() must produce plain Promises, not more RetryingQuerys.
  static get [Symbol.species]() { return Promise; }
  start?: () => void;
  then(...a: any[]) { this.start?.(); return super.then(...(a as [any, any])); }
  catch(...a: any[]) { this.start?.(); return super.catch(...(a as [any])); }
  finally(...a: any[]) { this.start?.(); return super.finally(...(a as [any])); }
}

function retryingQuery(make: () => any, what: StatementLabel, text?: () => string,
  recycle?: (q: any, since: number, unanswered: () => boolean) => void, hedges = true): any {
  const chain: string[] = [];
  const build = () => chain.reduce((q: any, m) => q[m](), make());
  let live: any;
  let resolve!: (v: any) => void;
  let reject!: (e: any) => void;

  const q: any = new RetryingQuery((res, rej) => { resolve = res; reject = rej; });
  let started = false;
  // CANCEL WHAT WAS NOT SENT. The global database's breaker (db/breaker.ts)
  // stops waiting after its call deadline. Then no other attempt starts, and an
  // attempt no connection has taken yet is dropped in the driver (postgres.js
  // removes it from the pool's queue, or, when it was opening a connection,
  // never runs it and hands the connection to the pool). An attempt a connection
  // has taken is left to finish: it may already be running, and a CancelRequest
  // would turn a slow success into a rollback after its caller was told the
  // outcome is unknown. Without this, an attempt retried after a CONNECT_TIMEOUT
  // ran a write after its caller had been answered "retry" (#5590 review).
  let cancelled = false;
  const inFlight = new Set<any>();
  q.start = () => {
    if (started) return;
    started = true;
    const pure = text && (() => isPureRead(text()));
    // The first send's query object: its connection is the suspect when a
    // hedge wins (recycleSilent).
    let first: any;
    let sends = 0;
    const attempt = () => {
      const mine = sends++;
      return retrying(() => {
        if (cancelled) throw cancelledError();
        const x = build();
        if (mine === 0) first = x;
        inFlight.add(x);
        return Promise.resolve(x).finally(() => inFlight.delete(x));
      }, what, pure, undefined, () => cancelled);
    };
    const onStuck = recycle && ((since: number, unanswered: () => boolean) => recycle(first, since, unanswered));
    (pure && hedges ? hedged(attempt, what, pure, onStuck) : attempt()).then(resolve, reject);
  };
  for (const m of REPLAYABLE) q[m] = () => (chain.push(m), q);
  for (const m of STREAMING) q[m] = (...a: any[]) => (live ??= build())[m](...a);
  // .execute() means "start now, await later" — it must drive the SAME retrying
  // path, not a second query alongside it.
  q.execute = () => (q.start(), q);
  q.cancel = () => live?.cancel?.();
  q.ptCancelUnsent = () => {
    cancelled = true;
    for (const x of inFlight) if (x?.state == null) x.cancel?.();
  };
  // Whether an attempt in flight was taken by a connection (postgres.js sets
  // `state` when a connection executes it), so it may have reached the server.
  // An attempt that failed and was retried did not run, or is a pure read:
  // retrying() re-runs a write only after a connect timeout or a drop before it
  // was sent.
  q.ptSent = () => [...inFlight].some((x) => x?.state != null) || (live?.state != null);
  return q;
}

const READ_ONLY_TX = /\bread\s+only\b/i;

/**
 * Every statement of a transaction body, watched for an answer that never comes.
 *
 * The hedge covers only top-level pure reads, so a statement inside a transaction
 * whose bytes or reply are lost waited for TCP's retransmit backoff while its
 * backend sat `idle in transaction` holding what it locked. Prod 2026-11-11
 * 17:22-18:51, during bursts of packet loss toward the database: four backends
 * sat so for 220-456 s, two holding row locks, one blocking a request for
 * volumes, and nothing ended them (db.zombie_reap_idle_in_tx is report-only,
 * because from the server alone a transaction awaiting S3 looks the same).
 *
 * This side knows the difference: only a statement it is awaiting gets checked.
 * HEDGE_MS after `then`, if it has no answer, recycleSilent runs its usual check
 * (connection quiet for HEDGE_MS, server reports the backend idle, idle in
 * transaction, gone, or waiting for the rest of a statement) and ends the socket;
 * lostBackends.ts then terminates the backend, the transaction rolls back, and
 * the body's await fails now instead of minutes from now. A slow statement is
 * `active` on the server and left alone. Armed on `then` only (await uses it):
 * a `.catch()`-only caller is not watched, rather than watched without knowing
 * when the statement answered.
 */
export function watchTransaction(tx: any, recycle: (q: any, since: number, unanswered: () => boolean) => void): any {
  const watch = (q: any): any => {
    if (!q || typeof q.then !== 'function') return q;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const settle = () => { done = true; clearTimeout(timer); };
    const arm = () => {
      if (timer !== undefined || done) return;
      const since = performance.now();
      timer = setTimeout(() => { if (!done) recycle(q, since, () => !done); }, hedge.ms);
      (timer as any).unref?.();
    };
    const p: any = new Proxy(q, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        if (prop === 'then') {
          return (onOk?: (x: any) => any, onErr?: (e: any) => any) => {
            arm();
            return v.call(target, (x: any) => { settle(); return onOk ? onOk(x) : x; },
              (e: any) => { settle(); if (onErr) return onErr(e); throw e; });
          };
        }
        // .values()/.raw()/... return the query itself: keep handing out the watched one.
        return (...a: any[]) => { const r = v.apply(target, a); return r === target ? p : r; };
      },
    });
    return p;
  };
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const r = Reflect.apply(target, thisArg, args);
      const [strings] = args;
      return strings && Array.isArray((strings as any).raw) ? watch(r) : r;
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') return (...a: any[]) => watch(target.unsafe(...a));
      return Reflect.get(target, prop, recv);
    },
  });
}

/**
 * The transaction's client, watched for its FIRST statement only: when that is
 * `set transaction ... read only` (how drizzle applies accessMode), every
 * statement after it runs read-only. Anything else first, and the transaction
 * stays write-capable. The watch never touches the statements themselves.
 */
function watchFirstStatement(tx: any, onReadOnly: () => void): any {
  let seen = false;
  const look = (text: string) => {
    if (seen) return;
    seen = true;
    if (/^\s*set\s+transaction\b/i.test(text) && READ_ONLY_TX.test(text)) onReadOnly();
  };
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const [strings] = args;
      if (strings && Array.isArray((strings as any).raw)) look((strings as any).raw.join(' '));
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') return (...a: any[]) => { look(String(a[0] ?? '')); return target.unsafe(...a); };
      return Reflect.get(target, prop, recv);
    },
  });
}

/**
 * Wrap a postgres.js client so every statement it issues survives a read-only
 * backend. Returns a proxy; the original is untouched, so postgres.js internals
 * (begin's own `begin`/`commit`, savepoints) never re-enter this logic.
 *
 * Three entry points, which together are every way a query reaches the server:
 *   sql`...`      raw tagged templates (67 files import the client directly)
 *   sql.unsafe()  EVERY drizzle query — select/insert/update/delete/execute all
 *                 funnel through client.unsafe() in drizzle-orm/postgres-js
 *   sql.begin()   transactions, including drizzle's db.transaction()
 *
 * begin() is retried AS A WHOLE and its body is not retried statement-by-
 * statement. That is forced by postgres.js and verified against a real server:
 * begin() calls Sql(handler) to build a FRESH client for the callback, so this
 * proxy provably does not reach inside (an interception counter recorded 0 calls
 * during a transaction body). It is also the only correct shape — 25006 aborts
 * the whole transaction, so re-running one statement inside it would just draw
 * 25P02 current_transaction_is_aborted. Postgres has already rolled the
 * transaction back, so replaying the callback cannot double-write.
 *
 * CAVEAT, deliberate: a retried transaction callback re-runs any NON-database
 * side effect it performs (an HTTP call, a queue publish). Same contract as the
 * existing db/retry.ts withRetry() for 40001/40P01, and no transaction body here
 * does that today.
 */
export function withReadOnlyRetry<T extends Sql<any>>(client: T, opts: { hedge?: boolean } = {}): T {
  const hedges = opts.hedge !== false;
  const recycle = (q: any, since: number, unanswered: () => boolean) => { void recycleSilent(client, q, since, unanswered); };
  return new Proxy(client, {
    // sql`...` — tagged template only. sql('ident') and sql({...}) build
    // Identifier/Builder FRAGMENTS that get embedded into a parent query and are
    // never executed on their own; wrapping those would break interpolation.
    // Same discrimination postgres.js itself uses (index.js: strings.raw check).
    apply(target, thisArg, args) {
      const [strings] = args;
      if (!strings || !Array.isArray((strings as any).raw)) {
        return Reflect.apply(target as any, thisArg, args);
      }
      return retryingQuery(
        () => Reflect.apply(target as any, thisArg, args),
        () => brief((strings as any).raw.join('?')),
        () => (strings as any).raw.join(' '),
        recycle,
        hedges,
      );
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') {
        return (...args: any[]) =>
          retryingQuery(() => (target as any).unsafe(...args), () => brief(String(args[0] ?? '')), () => String(args[0] ?? ''), recycle, hedges);
      }
      if (prop === 'begin') {
        return (...args: any[]) => {
          // begin(fn) / begin(options, fn). Anything else isn't a transaction.
          if (typeof args[args.length - 1] !== 'function') return (target as any).begin(...args);
          const fn = args[args.length - 1];
          // postgres.js reserves a connection and sends BEGIN before it calls
          // the callback, so "not entered" is exactly "BEGIN failed": the
          // only point at which a connect timeout, or a drop before the
          // statement ran, is safe to retry here. A drop is retried when the
          // body never ran or the transaction is READ ONLY (DROP_ATTEMPTS).
          let entered = false;
          let cancelled = false;
          const declared = args.length > 1 && READ_ONLY_TX.test(String(args[0]));
          let readOnly = declared;
          const body = (tx: any, ...a: any[]) => {
            // Cancelled (db/breaker.ts deadline) before the body ran: run none of
            // it. The transaction rolls back with nothing in it.
            if (cancelled) throw cancelledError();
            entered = true;
            const watched = hedges ? watchTransaction(tx, recycle) : tx;
            return fn(declared ? watched : watchFirstStatement(watched, () => { readOnly = true; }), ...a);
          };
          const call = () => {
            // Cancelled during a retry's backoff: no other BEGIN.
            if (cancelled) throw cancelledError();
            entered = false;
            readOnly = declared;
            return (target as any).begin(...args.slice(0, -1), body);
          };
          const p: any = retrying(call, () => (readOnly ? 'read-only transaction' : 'transaction'),
            () => readOnly || !entered, () => !entered, () => cancelled);
          // A body that started may still commit: this cannot stop it.
          p.ptCancelUnsent = () => { cancelled = true; };
          p.ptSent = () => entered;
          return p;
        };
      }
      return Reflect.get(target, prop, recv);
    },
  }) as T;
}
