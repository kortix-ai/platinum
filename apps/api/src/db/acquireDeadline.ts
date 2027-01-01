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
//
// RECOVERY PROBE. The stall ends when the pool answers something. With every
// request statement routed away (or refused) and its queued ones expiring, a
// pool whose connections hang on connect (prod: 5.1 s) may be sent nothing it
// could answer, and the routing would never end. So while the overflow is on
// and this pool is stalled, it sends ONE `SELECT 1` of its own per deadline,
// from outside any request: unsent after the deadline it is withdrawn, never
// counted as a request statement, and its answer ends the stall. The overflow
// pool probes itself the same way (probe: true), so an overflow whose first
// connect hung does not refuse forever either.
import { requestScope } from './backgroundStatements';

/** Request statements a pool's acquire deadline refused unsent at a stall (shed), expired unsent (expired), or sent to
 *  the overflow (overflowed); probes are the recovery SELECT 1s it sent of its own (none of them a request's). */
export type AcquireCounters = { shed: number; expired: number; overflowed: number; probes: number };
/** The request pool's (and any pool wrapped without counters of its own). */
export const acquireStats: AcquireCounters = { shed: 0, expired: 0, overflowed: 0, probes: 0 };
/** The stall overflow pool's own: its refusals are not the request pool's. */
export const overflowAcquireStats: AcquireCounters = { shed: 0, expired: 0, overflowed: 0, probes: 0 };
/** Connections the stall overflow pool may open (db/client.ts stallOverflowClient). Not in the boot budget
 *  (db/poolSize.ts): it opens only when the database reports the room for it (db/stallOverflowRoom.ts). */
export const STALL_OVERFLOW_DB_MAX = 4;

/**
 * /metrics lines for the acquire deadline and the stall overflow (server.ts): this process's counters, the request
 * pool's and the overflow pool's apart, plus the overflow's refusals for want of room on the database.
 */
export function acquireMetricsLines(overflowEnabled: boolean, overflowMax: number, noRoom = 0): string[] {
  const rows = (pool: string, c: AcquireCounters) => [
    `platinum_db_acquire_statements_total{pool="${pool}",outcome="shed"} ${c.shed}`,
    `platinum_db_acquire_statements_total{pool="${pool}",outcome="expired"} ${c.expired}`,
    ...(pool === 'request' ? [`platinum_db_acquire_statements_total{pool="${pool}",outcome="overflowed"} ${c.overflowed}`] : []),
  ];
  return [
    `# HELP platinum_db_stall_overflow_enabled 1 when db.stall_overflow sends new request statements to the overflow pool while the request pool is stalled (db/acquireDeadline.ts), as this process applied it.`,
    `# TYPE platinum_db_stall_overflow_enabled gauge`,
    `platinum_db_stall_overflow_enabled ${overflowEnabled ? 1 : 0}`,
    `# HELP platinum_db_stall_overflow_max Connections the stall overflow pool may open (STALL_OVERFLOW_DB_MAX); it opens them only when the database reports room (db/stallOverflowRoom.ts).`,
    `# TYPE platinum_db_stall_overflow_max gauge`,
    `platinum_db_stall_overflow_max ${overflowMax}`,
    `# HELP platinum_db_acquire_statements_total Request statements the acquire deadline refused unsent at a stall (shed), expired unsent past the deadline (expired) or sent to the stall overflow (overflowed), by pool: request = the request pool, overflow = the overflow pool's own refusals.`,
    `# TYPE platinum_db_acquire_statements_total counter`,
    ...rows('request', acquireStats),
    ...rows('overflow', overflowAcquireStats),
    `# HELP platinum_db_stall_overflow_no_room_total Request statements refused 53300 at a stall because the database's last reading showed too few free connections for the overflow.`,
    `# TYPE platinum_db_stall_overflow_no_room_total counter`,
    `platinum_db_stall_overflow_no_room_total ${noRoom}`,
    `# HELP platinum_db_stall_probes_total Recovery SELECT 1s a stalled pool sent of its own, from outside any request, at most one per deadline.`,
    `# TYPE platinum_db_stall_probes_total counter`,
    `platinum_db_stall_probes_total{pool="request"} ${acquireStats.probes}`,
    `platinum_db_stall_probes_total{pool="overflow"} ${overflowAcquireStats.probes}`,
  ];
}

/** Where a request statement goes while this pool is stalled. enabled: the switch (no client is made when it is
 *  off); client: the overflow, or null to fail the statement as before (e.g. no room on the database). */
export type StallOverflow = { enabled: () => boolean; client: () => any | null };
export type AcquireOptions = {
  /** Route new request statements here while stalled (the request pool). */
  overflow?: StallOverflow;
  /** Send the recovery SELECT 1 while stalled even without an overflow (the overflow pool itself). */
  probe?: boolean;
  /** Counters to keep; acquireStats by default. */
  stats?: AcquireCounters;
};

/** A tagged-template call (sql`...`): a statement. Any other call of the client builds a helper (sql(rows),
 *  sql('name')), which holds no connection, so it is never routed or counted. */
function isStatementCall(args: unknown[]): boolean {
  const a = args[0] as { raw?: unknown } | undefined;
  return Array.isArray(a) && Array.isArray(a.raw);
}

export class PoolStalledError extends Error {
  code = '53300';
  constructor(ms: number) {
    super(`the database pool answered nothing for ${ms} ms; retry`);
  }
}

type Waiter = { q: any; at: number };

export function withAcquireDeadline<T extends object>(client: T, ms: number, now: () => number = Date.now, opts: AcquireOptions = {}): T {
  const overflow = opts.overflow;
  const stats = opts.stats ?? acquireStats;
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
  // The recovery probe: while stalled, one SELECT 1 per deadline on this pool itself, from outside any request.
  let probedAt = -Infinity;
  const probing = (): boolean => opts.probe === true || (overflow !== undefined && overflow.enabled());
  const probe = (): void => {
    const t = now();
    if (!probing() || t - probedAt < ms) return;
    probedAt = t;
    let q: any;
    try { q = requestScope.exit(() => (client as any)`SELECT 1`); } catch { return; }
    if (!q || typeof q.then !== 'function') return;
    stats.probes++;
    let done = false;
    // Only a row is an answer: a connect error or a timeout of ours says nothing about the pool answering.
    q.then(() => { done = true; answeredAt = now(); expiredSinceAnswer = false; }, () => { done = true; });
    const timer = setTimeout(() => {
      // Still in the pool's queue: withdrawn, so a stall that lasts never piles probes up in it.
      if (!done && !q.state && !q.active) { try { q.cancel(); } catch { /* it left the queue meanwhile */ } }
    }, ms);
    (timer as any).unref?.();
  };
  // Drizzle mutates the primary client's options.parsers/serializers at construction
  // (transparent json/jsonb/timestamp handlers). An overflow client opened lazily
  // later never saw drizzle(), so without copying those handlers it double-encodes
  // jsonb strings (breaking host_commands.payload, cell_states jsonb_to_recordset,
  // and hosts.metadata || changed::jsonb) and parses timestamps into Date objects.
  const syncedOverflow = new WeakSet<object>();
  const syncOverflowOptions = (o: any): void => {
    if (!o || (typeof o !== 'object' && typeof o !== 'function') || syncedOverflow.has(o)) return;
    syncedOverflow.add(o);
    const src = (client as any)?.options;
    const dst = o.options;
    if (!src || !dst) return;
    // Not the array types, which the driver adds by itself when a pool first connects: one it finds
    // there already it does not note down, and then sql.array sends the list as its element type.
    const own = (type: string) => !src.parsers?.[type]?.array;
    for (const k of ['parsers', 'serializers'] as const) {
      if (src[k] && dst[k]) for (const type of Object.keys(src[k])) if (own(type)) dst[k][type] = src[k][type];
    }
  };
  // A request statement while this pool is stalled: the overflow client when one is on, else null (refused below).
  const overflowFor = (args?: unknown[]): any | null => {
    if (!overflow || requestScope.getStore() !== true || (args && !isStatementCall(args)) || !stalled()) return null;
    if (!overflow.enabled()) return null;
    probe();
    let o: any = null;
    try { o = overflow.client(); } catch { o = null; }
    if (o) {
      syncOverflowOptions(o);
      stats.overflowed++;
    }
    return o;
  };
  const refuse = (q: any): any => {
    probe();
    stats.shed++;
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
          stats.expired++;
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
      const o = overflowFor(args);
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
            probe();
            stats.shed++;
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
              stats.expired++;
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
