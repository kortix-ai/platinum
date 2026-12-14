// SLOW BACKGROUND STATEMENTS ON THE REQUEST POOL, SURFACED.
//
// postgres.js puts a new statement on a BUSY connection once its pool is full.
// A slow statement that a timer, sweeper or leader loop sends on the request
// pool therefore holds up every user statement queued behind it. Prod
// 2026-11-04 had three in one day, each found by hand from pg_stat_activity
// samples: the restart pass's sandboxes scan (#2633), the status page's
// performance read (#2632) and the billing sampler's candidate scan (#2639).
//
// Every HTTP request and WebSocket event runs inside requestScope (server.ts,
// scopeServe). A statement or transaction sent on the request pool from outside
// any request is timed; one that takes BACKGROUND_SLOW_MS or longer is logged
// as [db.background.slow], at most once a minute per statement. A summary of
// all of them ([db.background]) is logged every SUMMARY_MS.
//
// Work a request starts and does not await (a `void` call in a handler, a
// timer it arms) inherits the request's scope and is NOT reported.
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestScope = new AsyncLocalStorage<true>();
const inRequest = (): boolean => requestScope.getStore() === true;
/** Whether this code runs inside a request or WebSocket event's scope (server.ts scopeServe). */
export const inRequestScope = inRequest;

const BACKGROUND_SLOW_MS = 1_000;
let slowMs = BACKGROUND_SLOW_MS;
const SLOW_LOG_EVERY_MS = 60_000;
const SUMMARY_MS = 10 * 60_000;
const MAX_KEYS = 500;

type Stat = { n: number; slow: number; maxMs: number; lastSlowLog: number; suppressed: number };
const stats = new Map<string, Stat>();
let summaryArmed = false;
let log: (line: string) => void = (line) => console.warn(line);

/** Tests only: capture lines instead of printing them, lower the bar, start from empty. */
export function resetBackgroundStatementsForTests(sink?: (line: string) => void, slow = BACKGROUND_SLOW_MS): void {
  stats.clear();
  log = sink ?? ((line) => console.warn(line));
  slowMs = slow;
}

const brief = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 160);

function record(key: string, ms: number): void {
  let s = stats.get(key);
  if (!s) {
    if (stats.size >= MAX_KEYS) key = '(other statements)';
    s = stats.get(key) ?? { n: 0, slow: 0, maxMs: 0, lastSlowLog: 0, suppressed: 0 };
    stats.set(key, s);
  }
  s.n++;
  if (ms > s.maxMs) s.maxMs = ms;
  if (ms < slowMs) return;
  s.slow++;
  const now = Date.now();
  if (now - s.lastSlowLog < SLOW_LOG_EVERY_MS) { s.suppressed++; return; }
  const more = s.suppressed ? ` (+${s.suppressed} more since the last line)` : '';
  s.lastSlowLog = now;
  s.suppressed = 0;
  log(`[db.background.slow] ${Math.round(ms)} ms on the request pool, outside any request${more}: ${key}`);
}

/** The summary since the last call, worst first; empty when nothing ran. */
export function backgroundSummary(): string | null {
  if (!stats.size) return null;
  const rows = [...stats.entries()].sort((a, b) => b[1].maxMs - a[1].maxMs);
  const total = rows.reduce((t, [, s]) => t + s.n, 0);
  const slow = rows.reduce((t, [, s]) => t + s.slow, 0);
  const top = rows.slice(0, 3).map(([k, s]) => `${s.n}x max ${Math.round(s.maxMs)} ms: ${k.slice(0, 80)}`).join(' | ');
  stats.clear();
  return `[db.background] ${total} statements outside requests on the request pool (${slow} >= ${slowMs} ms), worst: ${top}`;
}

function armSummary(): void {
  if (summaryArmed) return;
  summaryArmed = true;
  const t = setInterval(() => { const line = backgroundSummary(); if (line) log(line); }, SUMMARY_MS);
  (t as any).unref?.();
}

/** The transaction's client, watched for the text of its first statement. */
function firstStatement(tx: any, see: (text: string) => void): any {
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const [strings] = args;
      if (strings && Array.isArray((strings as any).raw)) see((strings as any).raw.join('?'));
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') return (...a: any[]) => { see(String(a[0] ?? '')); return target.unsafe(...a); };
      return Reflect.get(target, prop, recv);
    },
  });
}

/** Time a raw postgres.js Query from now until the server answers it. */
function timeQuery(q: any, key: string): any {
  if (!q || typeof q.resolve !== 'function' || typeof q.reject !== 'function') return q;
  const t0 = performance.now();
  const resolve = q.resolve;
  const reject = q.reject;
  let done = false;
  const finish = () => { if (!done) { done = true; record(key, performance.now() - t0); } };
  q.resolve = (x: unknown) => { finish(); return resolve(x); };
  q.reject = (e: unknown) => { finish(); return reject(e); };
  return q;
}

/**
 * Wrap the request pool's client. Sits INSIDE withReadOnlyRetry (which builds
 * each statement when it is awaited, in the awaiting code's scope) and around
 * the raw client, so what it times is the postgres.js Query itself. A hedged
 * re-send is a second Query and is timed on its own.
 */
export function withBackgroundWatch<T extends object>(client: T): T {
  armSummary();
  return new Proxy(client, {
    apply(target, thisArg, args) {
      const q = Reflect.apply(target as any, thisArg, args);
      const [strings] = args;
      if (inRequest() || !strings || !Array.isArray((strings as any).raw)) return q;
      return timeQuery(q, brief((strings as any).raw.join('?')));
    },
    get(target, prop, recv) {
      if (prop === 'unsafe') {
        return (...args: any[]) => {
          const q = (target as any).unsafe(...args);
          return inRequest() ? q : timeQuery(q, brief(String(args[0] ?? '')));
        };
      }
      if (prop === 'begin') {
        return (...args: any[]) => {
          const last = args.length - 1;
          if (inRequest() || typeof args[last] !== 'function') return (target as any).begin(...args);
          // begin() is an async function: its promise is eager, so watching it
          // starts nothing. No caller frame survives withReadOnlyRetry's async
          // hop, so the transaction is named by its first statement.
          let first = '';
          const fn = args[last];
          args[last] = (tx: any, ...a: any[]) => fn(firstStatement(tx, (text) => { first ||= brief(text); }), ...a);
          const t0 = performance.now();
          const p = (target as any).begin(...args);
          const finish = () => record(`transaction starting: ${first || '(no statement)'}`.slice(0, 180), performance.now() - t0);
          p.then(finish, finish);
          return p;
        };
      }
      return Reflect.get(target, prop, recv);
    },
  }) as T;
}

/**
 * Run every fetch and WebSocket event of a Bun.serve options object inside
 * requestScope. Statements they send are request work; everything else that
 * reaches the request pool is background work and gets timed.
 */
export function scopeServe<O extends { fetch?: any; websocket?: any }>(opts: O): O {
  const wrap = (fn: any) => (typeof fn === 'function'
    ? function (this: unknown, ...a: unknown[]) { return requestScope.run(true, () => fn.apply(this, a)); }
    : fn);
  const out: any = { ...opts, fetch: wrap(opts.fetch) };
  if (opts.websocket) {
    out.websocket = { ...opts.websocket };
    for (const k of ['open', 'message', 'close', 'drain', 'ping', 'pong'] as const) {
      if (typeof opts.websocket[k] === 'function') out.websocket[k] = wrap(opts.websocket[k]);
    }
  }
  return out as O;
}
