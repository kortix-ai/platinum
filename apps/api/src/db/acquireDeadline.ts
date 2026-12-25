// A REQUEST FAILS FAST WHEN THE REQUEST POOL IS STALLED, INSTEAD OF QUEUEING.
//
// During the database's synchronous-replication stalls on prod a request
// waited 17-280 s for the request pool: every connection held a statement
// the database was not answering, postgres.js pipelined each new statement
// behind one of them, and requests piled up for as long as the stall lasted.
// A caller that is told "retry" in a few seconds does better than one that
// waits a minute and times out anyway, and a host that retries a commit
// (host-agent cpRetry) does not need the control plane to hold its request.
//
// Two rules, for statements sent from inside a request (requestScope):
//
//  1. A statement still waiting for a connection when the deadline passes
//     (in the pool's queue, never sent) fails. Nothing ran, so the caller
//     can retry it as if it had not been sent.
//  2. While the pool is stalled, a new statement or transaction fails at
//     once and is never sent. Stalled: a statement has waited past the
//     deadline without starting, and no statement on the pool has been
//     answered for the deadline. One slow statement with others queued
//     behind it is not a stall while the pool's other connections answer.
//
// A statement already sent behind a busy connection is left alone: it may run
// yet, so failing it would tell the caller a write failed that later lands.
//
// The failure carries SQLSTATE 53300, which apiOnError answers as a 503 with
// Retry-After (dbErrors.isDatabaseUnavailableError) and readOnlyRetry does not
// retry. The deadline is the pool's connect_timeout (db/client.ts): how long a
// request waits to get a connection, whether a new one or one of the pool's.
//
// OVERFLOW (db.stall_overflow, db/client.ts stallOverflowClient). The stall is
// often a set of pooled connections the database's proxy stopped answering
// while a NEW connection works: prod EU 2026-12-25 10:50:03, the request pool's
// SELECT 1 took 5,556 ms and its re-check 5,008 ms while the status page's own
// client answered in 131 ms, 33 request connections silent the minute before.
// With an overflow client given, rule 2 sends a NEW request statement or
// transaction to it instead of failing it: it is created there and never on
// this pool, so nothing is sent twice, and a transaction is a transaction of
// the overflow's (one connection, as always). The overflow is a small pool of
// its own with this same deadline: if it answers nothing either, the statement
// fails 53300 exactly as before. Rule 1 and statements already sent are
// unchanged, and nothing outside a request is ever routed.
import { requestScope } from './backgroundStatements';

export const acquireStats = { shed: 0, expired: 0, overflowed: 0 };

/**
 * /metrics lines for the acquire deadline and the stall overflow (server.ts). The counters are
 * this process's, across every client wrapped here: shed = refused unsent at a stall, expired =
 * unsent past the deadline, overflowed = routed to the overflow pool (db.stall_overflow).
 */
export function acquireMetricsLines(overflowEnabled: boolean, overflowMax: number): string[] {
  return [
    `# HELP platinum_db_stall_overflow_enabled 1 when db.stall_overflow sends new request statements to the overflow pool while the request pool is stalled (db/acquireDeadline.ts), as this process applied it.`,
    `# TYPE platinum_db_stall_overflow_enabled gauge`,
    `platinum_db_stall_overflow_enabled ${overflowEnabled ? 1 : 0}`,
    `# HELP platinum_db_stall_overflow_max Connections the stall overflow pool may open (STALL_OVERFLOW_DB_MAX, counted in the connection budget whether or not it is on).`,
    `# TYPE platinum_db_stall_overflow_max gauge`,
    `platinum_db_stall_overflow_max ${overflowMax}`,
    `# HELP platinum_db_acquire_statements_total Request statements the acquire deadline refused unsent at a stall (shed), expired unsent past the deadline (expired) or routed to the stall overflow pool (overflowed).`,
    `# TYPE platinum_db_acquire_statements_total counter`,
    `platinum_db_acquire_statements_total{outcome="shed"} ${acquireStats.shed}`,
    `platinum_db_acquire_statements_total{outcome="expired"} ${acquireStats.expired}`,
    `platinum_db_acquire_statements_total{outcome="overflowed"} ${acquireStats.overflowed}`,
  ];
}

/** Where a request statement goes while this pool is stalled: the overflow client, or null to fail it as before. */
export type StallOverflow = { client: () => any | null };

export class PoolStalledError extends Error {
  code = '53300';
  constructor(ms: number) {
    super(`the database pool answered nothing for ${ms} ms; retry`);
  }
}

type Waiter = { q: any; at: number };

export function withAcquireDeadline<T extends object>(client: T, ms: number, now: () => number = Date.now, overflow?: StallOverflow): T {
  const waiting = new Set<Waiter>();
  let answeredAt = now();
  // A statement failed for waiting past the deadline since the last answer.
  let expiredSinceAnswer = false;
  const stalled = (): boolean => {
    const t = now();
    if (t - answeredAt < ms) return false;
    if (expiredSinceAnswer) return true;
    for (const w of waiting) if (!w.q.active && t - w.at >= ms) return true;
    return false;
  };
  // A request statement while this pool is stalled: the overflow client when one is on, else null (refused below).
  const overflowFor = (): any | null => {
    if (!overflow || requestScope.getStore() !== true || !stalled()) return null;
    let o: any = null;
    try { o = overflow.client(); } catch { o = null; }
    if (o) acquireStats.overflowed++;
    return o;
  };
  const refuse = (q: any): any => {
    acquireStats.shed++;
    // Marked executed so awaiting it never sends it.
    q.executed = true;
    q.reject(new PoolStalledError(ms));
    return q;
  };
  const watch = (q: any): any => {
    if (!q || typeof q.resolve !== 'function' || typeof q.reject !== 'function') return q;
    const inRequest = requestScope.getStore() === true;
    if (inRequest && stalled()) return refuse(q);
    const w: Waiter = { q, at: now() };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const resolve = q.resolve;
    const reject = q.reject;
    let settled = false;
    const settle = (answered: boolean) => {
      settled = true;
      if (answered) { answeredAt = now(); expiredSinceAnswer = false; }
      waiting.delete(w);
      if (timer) clearTimeout(timer);
    };
    q.resolve = (x: unknown) => { if (!settled) settle(true); return resolve(x); };
    // An error the database sent is an answer too; one of ours is not.
    q.reject = (e: unknown) => { if (!settled) settle(!(e instanceof PoolStalledError)); return reject(e); };
    waiting.add(w);
    if (inRequest) {
      timer = setTimeout(() => {
        // Still in the pool's queue (no connection took it): never sent.
        if (!settled && q.executed && !q.state && !q.active) {
          acquireStats.expired++;
          expiredSinceAnswer = true;
          q.reject(new PoolStalledError(ms));
          try { q.cancel(); } catch { /* it left the queue meanwhile */ }
        }
      }, ms);
      (timer as any).unref?.();
    }
    return q;
  };
  return new Proxy(client, {
    apply(target, thisArg, args) {
      // Decided before the statement exists: one routed to the overflow is never created on this pool.
      const o = overflowFor();
      if (o) return Reflect.apply(o, thisArg, args);
      return watch(Reflect.apply(target as any, thisArg, args));
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') {
        return (...a: any[]) => {
          const o = overflowFor();
          if (o) return o.unsafe(...a);
          return watch((target as any).unsafe(...a));
        };
      }
      if (prop === 'begin') {
        return (...args: any[]) => {
          const last = args.length - 1;
          if (requestScope.getStore() !== true || typeof args[last] !== 'function') return (target as any).begin(...args);
          if (stalled()) {
            // The whole transaction on the overflow's one connection, or refused as before.
            const o = overflowFor();
            if (o) return o.begin(...args);
            acquireStats.shed++;
            return Promise.reject(new PoolStalledError(ms));
          }
          // A transaction waits for a connection of its own: one not granted
          // within the deadline fails, and if it is granted later its body
          // never runs (the throw rolls it back).
          let started = false;
          let expired = false;
          const fn = args[last];
          args[last] = (...a: any[]) => {
            if (expired) throw new PoolStalledError(ms);
            started = true;
            return fn(...a);
          };
          const p: Promise<unknown> = (target as any).begin(...args);
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => {
              if (started) return;
              expired = true;
              expiredSinceAnswer = true;
              acquireStats.expired++;
              p.catch(() => { /* answered already */ });
              reject(new PoolStalledError(ms));
            }, ms);
            (t as any).unref?.();
            p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
          });
        };
      }
      return Reflect.get(target, prop, recv);
    },
  }) as T;
}
