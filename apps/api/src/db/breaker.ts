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

// A call that is already queued when the link dies is not saved by the gate:
// postgres.js hands it a pool slot that is itself stuck connecting, so it waits
// behind connect_timeout after connect_timeout. Measured in the same drill: a
// template registration — a route that MUST write globally — took 51 s to
// answer 500. So every call also carries a deadline; hitting it is a
// connection failure like any other, and it is what trips the breaker for the
// calls behind it.
const CALL_TIMEOUT_MS = Math.max(1_000, parseInt(process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS ?? '10000') || 10_000);
const OPEN_MS = 5_000;        // first cooldown
const MAX_OPEN_MS = 30_000;   // cap after repeated failures
const TRIP_AFTER = 3;         // consecutive connection failures

export type BreakerState = {
  open: boolean;
  consecutiveFailures: number;
  openedAt: number | null;
  reopenCount: number;
  lastError: string | null;
  /** Calls refused without touching the database since process start. */
  shortCircuited: number;
};

export function isConnectionError(e: any): boolean {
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
  trialInFlight = false;
  lastError: string | null = null;
  shortCircuited = 0;
  constructor(private label: string, private onRecover?: () => void) {}

  /** null = go ahead; an Error = refuse now. */
  gate(): Error | null {
    if (this.openUntil === 0) return null;
    const now = Date.now();
    if (now >= this.openUntil) {
      // Half-open: let exactly ONE call through to decide.
      if (this.trialInFlight) return this.refusal();
      this.trialInFlight = true;
      return null;
    }
    return this.refusal();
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
    this.trialInFlight = false;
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
    this.trialInFlight = false;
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
      open: this.openUntil !== 0 && Date.now() < this.openUntil,
      consecutiveFailures: this.failures,
      openedAt: this.openedAt,
      reopenCount: this.reopens,
      lastError: this.lastError,
      shortCircuited: this.shortCircuited,
    };
  }
}

/**
 * Wrap a postgres.js client so connection failures trip a breaker.
 *
 * Instruments only `then` on the lazy query object, so a query is still built
 * lazily and `.values()`, `.cursor()`, `.execute()` and friends keep working;
 * tagged-template calls, `unsafe()` (drizzle's path) and `begin()/savepoint()`
 * all route through the same gate.
 */
export function withCircuitBreaker<T extends object>(
  client: T, label: string, onRecover?: () => void,
): { client: T; state: () => BreakerState } {
  const b = new Breaker(label, onRecover);

  const observe = (q: any): any => {
    if (!q || typeof q.then !== 'function') return q;
    // Record the outcome exactly once, whichever way the caller consumes the
    // query. `catch`/`finally` are re-implemented on top of the instrumented
    // `then` on purpose: the native ones would call the UNDERLYING query's
    // `then` (the proxy binds methods to the target), so a fire-and-forget
    // caller that only attaches `.catch()` — which is most of the global-write
    // call sites — would never tell the breaker anything.
    let settled = false;
    const withDeadline = (p: Promise<any>) => new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => {
        const e: any = new Error(`${label} did not answer within ${CALL_TIMEOUT_MS}ms`);
        e.code = 'CONNECT_TIMEOUT';
        e.ptCallTimeout = true;
        reject(e);
      }, CALL_TIMEOUT_MS);
      (t as any).unref?.();
      p.then(
        (v) => { clearTimeout(t); resolve(v); },
        (e) => { clearTimeout(t); reject(e); },
      );
    });
    const then = (onOk?: any, onErr?: any) =>
      withDeadline(q).then(
        (v: any) => { if (!settled) { settled = true; b.onSuccess(); } return onOk ? onOk(v) : v; },
        (e: any) => { if (!settled) { settled = true; b.onFailure(e); } if (onErr) return onErr(e); throw e; },
      );
    return new Proxy(q, {
      get(target, prop, recv) {
        if (prop === 'then') return then;
        if (prop === 'catch') return (onErr?: any) => then(undefined, onErr);
        if (prop === 'finally') return (fn?: any) => then(
          (v: any) => { fn?.(); return v; },
          (e: any) => { fn?.(); throw e; },
        );
        const v = Reflect.get(target, prop, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  };

  const guard = (run: () => any) => {
    const refusal = b.gate();
    if (refusal) return Promise.reject(refusal);
    try {
      return observe(run());
    } catch (e) {
      b.onFailure(e);
      throw e;
    }
  };

  const handler: ProxyHandler<any> = {
    apply(target, thisArg, args) {
      return guard(() => Reflect.apply(target, thisArg, args));
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') {
        return (...args: any[]) => guard(() => target.unsafe(...args));
      }
      if (prop === 'begin' || prop === 'savepoint') {
        return (...args: any[]) => guard(() => target[prop](...args));
      }
      return Reflect.get(target, prop, recv);
    },
  };

  return { client: new Proxy(client, handler) as T, state: () => b.state() };
}
