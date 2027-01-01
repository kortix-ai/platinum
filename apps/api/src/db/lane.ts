// BACKGROUND WORK ON ITS OWN POOL, WITHOUT THREADING A CLIENT THROUGH IT.
//
// The volume reapers (vol/gc.ts runReapers) call into a dozen modules that all
// import `db` from db/client. They ran on the request pool: during a database
// stall on prod they held its connections for 40-48 s at a time and user
// requests queued behind them. Passing a client into every function they reach
// would touch most of vol/. Instead the request pool's client routes: inside
// runInLane(client, fn), every statement and transaction that reaches the
// request pool goes to `client`, wherever in the call tree it is sent from.
//
// The routing follows async context (AsyncLocalStorage), so work started inside
// the lane and not awaited (a `void dispatchMerge()`) stays in it, and nothing
// a request handler does is ever routed: a request is never inside a lane.
import { AsyncLocalStorage } from 'node:async_hooks';

const lane = new AsyncLocalStorage<object>();

/** Run `fn` with every request-pool statement it reaches sent to `client` instead. */
export function runInLane<T>(client: object | null, fn: () => Promise<T>): Promise<T> {
  return client ? lane.run(client, fn) : fn();
}

/** Whether a lane is active here (tests). */
export const inLane = (): boolean => lane.getStore() !== undefined;

// THE DEFAULT BACKGROUND LANE.
//
// A lane above is opt-in: only the volume reapers run in one. Every other timer,
// sweeper and leader loop still sends its statements on the request pool, where
// postgres.js queues a user's statement behind a busy connection once the pool
// is full. Prod 2026-12-07: 36-40k statements per 10 min from outside any
// request on the request pool, 75-149 of them over 1 s, up to 30 s
// ([db.background] summaries). At 17:48:40 five of them took ~1 s at once, and
// a create that began then waited 5,025 ms in its reserve phase (the 5 s hedge).
//
// With a background lane set (db/client.ts syncBackgroundPool, behind
// db.background_pool), a statement or transaction sent from OUTSIDE any request
// scope, and in no explicit lane, goes to that lane's client instead. Only what
// sends a statement is routed (a tagged query, unsafe, begin, reserve, file):
// end, listen, notify and the helpers stay on the request pool's client, so a
// shutdown outside a request still ends the request pool. Work a request starts
// and does not await keeps the request's scope and stays on the request pool,
// as backgroundStatements.ts already assumes.
let background: object | null = null;
let requestHere: () => boolean = () => true;
const BACKGROUND_ROUTED = new Set<PropertyKey>(['unsafe', 'begin', 'reserve', 'file']);

/** Set (or clear, with null) the default background lane: `inRequest` tells a request's code from the rest. */
export function setBackgroundLane(client: object | null, inRequest: () => boolean): void {
  background = client;
  requestHere = inRequest;
}

/** Whether a default background lane is set (tests, startup log). */
export const backgroundLaneOn = (): boolean => background !== null;

// THE REQUEST POOL, ON PURPOSE.
//
// One reader outside any request must stay on the request pool: the public
// status page's liveness probe (status.ts computeComponents), whose job is to
// measure what a user's statement waits for there. It runs in the status
// sampler, a leader loop, so once db.background_pool came on in Production
// (2026-12-09 13:04) its SELECT 1 went to the background lane's few
// connections, where postgres.js queues it behind whatever leader-loop
// statement holds the connection it lands on. Prod 2026-12-10 01:26 and 06:42
// and 2026-12-14 11:40: the probe and its re-check both took over a second, and
// each sample turned the public day yellow. In those seconds no host saw an
// error, and user creates were written and claimed by their hosts in 0.1-0.3 s.
const requestPoolHere = new AsyncLocalStorage<true>();

/** Run `fn` with every statement it sends to the request pool kept there:
 *  neither the default background lane nor an explicit lane takes it. Work it
 *  starts and does not await stays on the request pool too. What `fn` returns
 *  is awaited inside: a drizzle query is lazy and picks its pool only when
 *  awaited, so `onRequestPool(() => db.execute(q))` would otherwise send it
 *  from the caller's context. */
export function onRequestPool<T>(fn: () => PromiseLike<T>): Promise<T> {
  return lane.exit(() => requestPoolHere.run(true, async () => await fn()));
}

/**
 * The pool floor's ping (PT_DB_POOL_MIN, db/client.ts): `n` statements at once on the REQUEST pool, so n of its
 * connections stay open and warm. It runs on a timer, outside any request, and the lane router sends such
 * statements to the background lane: from db.background_pool on (Production 2026-12-09) the floor warmed the
 * background lane's 4 connections instead, and the request pool fell back to the few its traffic kept
 * (us-east 2026-12-22: 4 open against a floor of 16). A create needing one more opened it on its own path: TCP,
 * TLS and SCRAM to a database 11 ms away, ~130-150 ms of a lone create's org admission on prod.
 */
export function warmRequestPool(sql: (strings: TemplateStringsArray) => PromiseLike<unknown>, n: number): Promise<void> {
  return onRequestPool(() => Promise.all(Array.from({ length: n }, () => sql`select 1`))).then(() => {}, () => {});
}

const backgroundHere = (): object | null =>
  (background && !requestHere() && requestPoolHere.getStore() !== true ? background : null);

/**
 * The request pool's client, routed: the lane's client when one is active,
 * else the default background lane's for a statement sent outside any request,
 * `base` otherwise. Wraps the outermost client, so a routed statement goes
 * through everything the lane's client is built with (retries, prepare) and
 * nothing of the request pool's.
 */
export function laneRouted<T extends object>(base: T): T {
  return new Proxy(base, {
    apply(target, thisArg, args) {
      const to = lane.getStore() ?? backgroundHere() ?? target;
      return Reflect.apply(to as any, thisArg, args);
    },
    get(target, prop) {
      const explicit = lane.getStore();
      if (explicit) return Reflect.get(explicit, prop, explicit);
      if (BACKGROUND_ROUTED.has(prop)) {
        const b = backgroundHere();
        if (b) return Reflect.get(b, prop, b);
      }
      return Reflect.get(target, prop, target);
    },
  }) as T;
}

/**
 * A statement deadline enforced by the client: each statement still unanswered
 * `ms` after it is sent (queued on the pool counts) is cancelled, and fails
 * with 57014 as a server statement_timeout would. The server's own
 * statement_timeout cannot be set per pool here: it is a startup parameter the
 * transaction pooler rejects (db-client-guards.test.ts), and a session SET
 * does not survive a pooler either. Statements inside a transaction get the
 * same deadline each; a cancelled one aborts its transaction.
 *
 * Wraps the raw postgres() client, inside the retry and prepare proxies.
 */
export function withStatementDeadline<T extends object>(client: T, ms: number): T {
  const arm = (q: any): any => {
    if (!q || typeof q.cancel !== 'function' || typeof q.resolve !== 'function' || typeof q.reject !== 'function') return q;
    let settled = false;
    const t = setTimeout(() => {
      // Only a statement that was sent: a fragment interpolated into another
      // statement is never executed, and cancelling it would reject a promise
      // nobody awaits.
      if (!settled && q.executed) { try { q.cancel(); } catch { /* the statement ended meanwhile */ } }
    }, ms);
    (t as any).unref?.();
    const resolve = q.resolve;
    const reject = q.reject;
    q.resolve = (x: unknown) => { settled = true; clearTimeout(t); return resolve(x); };
    q.reject = (e: unknown) => { settled = true; clearTimeout(t); return reject(e); };
    return q;
  };
  const handler: ProxyHandler<any> = {
    apply(target, thisArg, args) { return arm(Reflect.apply(target, thisArg, args)); },
    get(target, prop, recv) {
      if (prop === 'unsafe') return (...a: any[]) => arm(target.unsafe(...a));
      if (prop === 'commitWithTail') {
        return (build: (tail: any) => any) => target.commitWithTail((tail: any) => build(new Proxy(tail, handler)));
      }
      if (prop === 'begin' || prop === 'savepoint' || prop === 'savepointPipelined') {
        return (...args: any[]) => {
          const last = args.length - 1;
          if (typeof args[last] === 'function') {
            const fn = args[last];
            args[last] = (tx: any) => fn(new Proxy(tx, handler));
          }
          return target[prop](...args);
        };
      }
      return Reflect.get(target, prop, recv);
    },
  };
  return new Proxy(client, handler) as T;
}
