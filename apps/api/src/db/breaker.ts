// A CIRCUIT BREAKER FOR THE GLOBAL DATABASE.
//
// A regional control plane's own database is local; the GLOBAL one is an ocean
// away (db/global.ts). When that link is down, every call that touches it pays
// `connect_timeout` (5 s, db/client.ts) — and with a small pool the calls queue
// behind each other, so the cost compounds.
//
// Measured on us-east, 2026-09-17, with the Frankfurt database firewalled off:
// a create took 50.1 s, stop 5.1 s, start 5.3 s, delete 5.6 s. The regional
// database, the host and the guest were all healthy the whole time. That is the
// failure this breaker exists for: an outage in another region must cost this
// region ~nothing, not 10x its latency budget.
//
// So: after a few consecutive CONNECTION failures the breaker opens and every
// call fails instantly (no pool slot, no socket) until a cooldown elapses; then
// one trial call decides whether to close it again. Only connection-class
// errors count — a constraint violation is an answer from a healthy database.
//
// The error thrown while open carries code CONNECT_TIMEOUT on purpose: every
// caller that already maps a dead database to a 503, a warn line or a skip
// keeps working unchanged, and the settlement/audit outboxes keep their rows.

import { isPureRead } from './readOnlyRetry';

// A call that is already queued when the link dies is not saved by the gate:
// postgres.js hands it a pool slot that is itself stuck connecting, so it waits
// behind connect_timeout after connect_timeout. Measured in the same drill: a
// template registration — a route that MUST write globally — took 51 s to
// answer 500. So every call also carries a deadline; hitting it is a
// connection failure like any other, and it is what trips the breaker for the
// calls behind it.
//
// THE DEADLINE STOPS WHAT WAS NOT SENT, AND SAYS WHAT IS KNOWN. It used to reject
// the caller and leave the call running: withReadOnlyRetry (inside this wrapper)
// went on retrying a CONNECT_TIMEOUT, and a later attempt ran the write after the
// caller had been answered "retry". Reproduced against a real Postgres behind a
// proxy that blackholed new connections for 2.3 s, with a 1.5 s deadline: the
// caller got CONNECT_TIMEOUT at 1,504 ms and the row was in the table afterwards.
// Since #5590 every drizzle `... RETURNING` write meets the deadline too. So on
// the deadline no other attempt starts and an attempt no connection has taken is
// dropped (readOnlyRetry.ts ptCancelUnsent), and the caller is told what is known:
// a statement that was not sent, or a read, is the retryable CONNECT_TIMEOUT it
// always was; a write or transaction a connection had taken may be applied, and
// says so (DB_OUTCOME_UNKNOWN, apiOnError.ts: 500 outcome_unknown, never
// "retry"). That one is left to finish.
const CALL_TIMEOUT_MS = Math.max(1_000, parseInt(process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS ?? '10000') || 10_000);
const OPEN_MS = 5_000;        // first cooldown
const MAX_OPEN_MS = 30_000;   // cap after repeated failures
const TRIP_AFTER = 3;         // consecutive connection failures
// A trial that has not reported by now never will: every awaited call settles
// within CALL_TIMEOUT_MS. The next call becomes the trial instead.
const TRIAL_EXPIRES_MS = 2 * CALL_TIMEOUT_MS;

export type BreakerState = {
  /** True from the trip until a call succeeds, the half-open wait for that call included. */
  open: boolean;
  consecutiveFailures: number;
  openedAt: number | null;
  reopenCount: number;
  lastError: string | null;
  /** Calls refused without touching the database since process start. */
  shortCircuited: number;
};

export function isConnectionError(e: any): boolean {
  // This wrapper's own deadline, whatever the caller was told about the statement.
  if (e?.ptCallTimeout === true) return true;
  const code = String(e?.code ?? '');
  if (/^08/.test(code)) return true;
  return /CONNECT_TIMEOUT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|CONNECTION_CLOSED|CONNECTION_DESTROYED|CONNECTION_ENDED/i.test(code)
    || /CONNECT_TIMEOUT|ECONNREFUSED|ETIMEDOUT|connection closed/i.test(String(e?.message ?? ''));
}

class Breaker {
  failures = 0;
  openUntil = 0;
  openedAt: number | null = null;
  reopens = 0;
  trialStartedAt: number | null = null;
  lastError: string | null = null;
  shortCircuited = 0;
  constructor(private label: string, private onRecover?: () => void) {}

  private refusing(now: number): boolean {
    if (this.openUntil === 0) return false;
    if (now < this.openUntil) return true;
    return this.trialStartedAt !== null && now - this.trialStartedAt < TRIAL_EXPIRES_MS;
  }

  /** null = the call may be built; an Error = refuse now. Claims nothing: a query is lazy and may never be sent. */
  check(): Error | null {
    return this.refusing(Date.now()) ? this.refusal() : null;
  }

  /** null = send it; an Error = refuse now. Half-open, exactly ONE call gets through to decide. */
  claim(): Error | null {
    const now = Date.now();
    if (this.refusing(now)) return this.refusal();
    if (this.openUntil !== 0) this.trialStartedAt = now;
    return null;
  }

  private refusal(): Error {
    this.shortCircuited++;
    const e: any = new Error(
      `${this.label} is unreachable — circuit open for another ${Math.max(0, this.openUntil - Date.now())}ms (last: ${this.lastError ?? 'unknown'})`,
    );
    e.code = 'CONNECT_TIMEOUT';
    e.ptBreakerOpen = true;
    return e;
  }

  onSuccess() {
    this.trialStartedAt = null;
    const wasOpen = this.openUntil !== 0;
    if (wasOpen) {
      console.log(`[db] ${this.label} reachable again — circuit closed`);
      // Tell whoever is holding work for this link that it can go now. Without
      // it, everything queued during the outage waits out a backoff that was
      // computed FROM the outage: measured on us-east, settlement rows that had
      // failed three times sat for five more minutes after the link came back,
      // while the link was healthy the whole time.
      try { this.onRecover?.(); } catch { /* a recovery hook must never re-break the recovery */ }
    }
    this.failures = 0;
    this.openUntil = 0;
    this.openedAt = null;
    this.reopens = 0;
  }

  onFailure(e: any) {
    this.trialStartedAt = null;
    // Our own refusal, thrown out of a transaction body that called the wrapped client: no news about the link.
    if (e?.ptBreakerOpen || e?.cause?.ptBreakerOpen) return;
    if (!isConnectionError(e)) return;   // a real answer from a healthy database
    this.lastError = String(e?.code ?? e?.message ?? e).slice(0, 200);
    this.failures++;
    if (this.failures < TRIP_AFTER && this.openUntil === 0) return;
    const wasOpen = this.openUntil !== 0;
    if (wasOpen) this.reopens++;
    const cooldown = Math.min(MAX_OPEN_MS, OPEN_MS * Math.pow(2, Math.min(3, this.reopens)));
    this.openUntil = Date.now() + cooldown;
    if (!wasOpen) {
      this.openedAt = Date.now();
      console.warn(`[db] ${this.label} unreachable (${this.failures} consecutive) — circuit OPEN for ${cooldown}ms: ${this.lastError}`);
    }
  }

  state(): BreakerState {
    return {
      open: this.openUntil !== 0,
      consecutiveFailures: this.failures,
      openedAt: this.openedAt,
      reopenCount: this.reopens,
      lastError: this.lastError,
      shortCircuited: this.shortCircuited,
    };
  }
}

export type BreakerHealth =
  | { separate: false }
  | { separate: true; circuit: 'closed' | 'open'; open_s: number };
/**
 * A breaker's state as GET /health shows it (db/global.ts globalDbHealth); null =
 * no separate database behind a breaker. `open_s`: seconds since it tripped with no
 * call answered since (0 when closed).
 */
export function breakerHealth(s: BreakerState | null, now: number): BreakerHealth {
  if (!s) return { separate: false };
  if (!s.open || s.openedAt === null) return { separate: true, circuit: 'closed', open_s: 0 };
  return { separate: true, circuit: 'open', open_s: Math.max(0, Math.round((now - s.openedAt) / 1000)) };
}

// Query methods that change how the answer is shaped and return the query itself.
const CHAINABLE = ['values', 'raw', 'simple', 'describe', 'execute'] as const;

/**
 * What a refused statement answers with: a query that rejects when awaited.
 * It keeps the chainable methods, because drizzle calls `unsafe(...).values()`
 * before it awaits: on a bare rejected promise that is a TypeError, which
 * callers answered as a 500 instead of the retryable 503 the refusal maps to.
 */
function refusedQuery(refusal: Error): any {
  const q: any = {
    then: (onOk?: any, onErr?: any) => Promise.reject(refusal).then(onOk, onErr),
    catch: (onErr?: any) => Promise.reject(refusal).catch(onErr),
    finally: (fn?: any) => Promise.reject(refusal).finally(fn),
    cancel() {},
  };
  for (const m of CHAINABLE) q[m] = () => q;
  for (const m of ['cursor', 'forEach', 'stream', 'readable', 'writable']) q[m] = () => { throw refusal; };
  return q;
}

/** A tagged template (sql`...`) is a statement. sql('name') and sql(rows) build a fragment that is never sent alone. */
const isStatement = (args: any[]): boolean => Array.isArray(args[0]?.raw);

/** Whether a statement's text is a pure read (readOnlyRetry.ts isPureRead): re-running it changes nothing. */
const readText = (args: any[]): boolean => {
  try {
    const text = Array.isArray(args[0]?.raw) ? args[0].raw.join(' ') : args[0];
    return typeof text === 'string' && isPureRead(text);
  } catch { return false; }
};

/**
 * Whether a connection had taken the call when its deadline came: readOnlyRetry's
 * ptSent(), else a postgres.js Query's `state` (set when a connection executes
 * it). Anything else may have been sent.
 */
function maybeSent(q: any): boolean {
  try {
    if (typeof q?.ptSent === 'function') return !!q.ptSent();
    if (q && typeof q === 'object' && 'state' in q) return q.state != null;
  } catch { /* unknown: assume sent */ }
  return true;
}

/**
 * Stop what the deadline gave up on, unless it was sent: readOnlyRetry's
 * ptCancelUnsent() (no other attempt; an attempt no connection has taken is
 * dropped), else a bare postgres.js query no connection has taken. A statement
 * that was sent is left to finish: cancelling it would turn a slow success into
 * a rollback, after its caller was told the outcome is unknown.
 */
function cancelUnsent(q: any, sent: boolean): void {
  if (typeof q?.ptCancelUnsent === 'function') return q.ptCancelUnsent();
  if (!sent && typeof q?.cancel === 'function') q.cancel()?.catch?.(() => {});
}

/** The deadline's error: retryable CONNECT_TIMEOUT, or DB_OUTCOME_UNKNOWN for a write that may have been applied. */
function deadlineError(label: string, unknown: boolean): Error {
  if (!unknown) {
    return Object.assign(new Error(`${label} did not answer within ${CALL_TIMEOUT_MS}ms`), { code: 'CONNECT_TIMEOUT', ptCallTimeout: true });
  }
  return Object.assign(
    new Error(`${label} did not answer within ${CALL_TIMEOUT_MS}ms after the statement was sent; it was cancelled, but it may have been applied`),
    { code: 'DB_OUTCOME_UNKNOWN', ptCallTimeout: true, ptOutcomeUnknown: true },
  );
}

/**
 * Wrap a postgres.js client so connection failures trip a breaker.
 *
 * Instruments `then` on the lazy query object, and hands the instrumented query
 * back from `.values()`, `.execute()` and friends, which return the query
 * itself. Handing back the bare one hid the outcome of every drizzle select:
 * when such a select was the half-open trial, the breaker waited for it for
 * ever and refused every later call against a healthy database (us-east,
 * 2026-12-29, 21:12-23:58 UTC, until the process was replaced).
 *
 * Tagged-template calls, `unsafe()` (drizzle's path) and `begin()/savepoint()`
 * all go through the same gate. A query is lazy, so it takes the trial when it
 * is sent, not when it is built.
 */
export function withCircuitBreaker<T extends object>(
  client: T, label: string, onRecover?: () => void,
): { client: T; state: () => BreakerState } {
  const b = new Breaker(label, onRecover);

  /** `claimed`: the call is already on its way (begin), so the gate was passed before it was made.
   *  `read`: a pure read, retryable whether or not it was sent. */
  const observe = (q: any, claimed = false, read = false): any => {
    if (!q || typeof q.then !== 'function') return q;
    // Record the outcome exactly once, whichever way the caller consumes the
    // query. `catch`/`finally` are re-implemented on top of the instrumented
    // `then` on purpose: the native ones would call the UNDERLYING query's
    // `then` (the proxy binds methods to the target), so a fire-and-forget
    // caller that only attaches `.catch()` — which is most of the global-write
    // call sites — would never tell the breaker anything.
    let settled = false;
    let sent = claimed;
    let refusal: Error | null = null;
    /** Pass the gate once, at the first thing that sends the query. */
    const send = (): Error | null => {
      if (!sent) { sent = true; refusal = b.claim(); }
      return refusal;
    };
    const withDeadline = (p: any) => new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => {
        // Read before cancelling: a cancel can move the query on.
        const sent = maybeSent(p);
        try { cancelUnsent(p, sent); } catch { /* the deadline answers either way */ }
        reject(deadlineError(label, !read && sent));
      }, CALL_TIMEOUT_MS);
      (t as any).unref?.();
      p.then(
        (v: any) => { clearTimeout(t); resolve(v); },
        (e: any) => { clearTimeout(t); reject(e); },
      );
    });
    const then = (onOk?: any, onErr?: any): Promise<any> => {
      const no = send();
      if (no) return Promise.reject(no).then(onOk, onErr);
      return withDeadline(q).then(
        (v: any) => { if (!settled) { settled = true; b.onSuccess(); } return onOk ? onOk(v) : v; },
        (e: any) => { if (!settled) { settled = true; b.onFailure(e); } if (onErr) return onErr(e); throw e; },
      );
    };
    const watched: any = new Proxy(q, {
      get(target, prop, recv) {
        if (prop === 'then') return then;
        if (prop === 'catch') return (onErr?: any) => then(undefined, onErr);
        if (prop === 'finally') return (fn?: any) => then(
          (v: any) => { fn?.(); return v; },
          (e: any) => { fn?.(); throw e; },
        );
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== 'function') return v;
        // execute() sends at once; a refused one must not reach the client.
        if (prop === 'execute') return (...a: any[]) => { if (!send()) v.apply(target, a); return watched; };
        return (...a: any[]) => { const r = v.apply(target, a); return r === target ? watched : r; };
      },
    });
    return watched;
  };

  /** A lazy statement: refused now, or handed out to take the gate when it is sent. */
  const statement = (build: () => any, read: boolean) => {
    const refusal = b.check();
    return refusal ? refusedQuery(refusal) : observe(build(), false, read);
  };

  /** A transaction: it starts when it is called. */
  const transaction = (run: () => any) => {
    const refusal = b.claim();
    if (refusal) return Promise.reject(refusal);
    try {
      return observe(run(), true);
    } catch (e) {
      b.onFailure(e);
      throw e;
    }
  };

  const handler: ProxyHandler<any> = {
    apply(target, thisArg, args) {
      const call = () => Reflect.apply(target, thisArg, args);
      return isStatement(args) ? statement(call, readText(args)) : call();
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') {
        return (...args: any[]) => statement(() => target.unsafe(...args), readText(args));
      }
      if (prop === 'begin' || prop === 'savepoint') {
        return (...args: any[]) => transaction(() => target[prop](...args));
      }
      return Reflect.get(target, prop, recv);
    },
  };

  return { client: new Proxy(client, handler) as T, state: () => b.state() };
}
