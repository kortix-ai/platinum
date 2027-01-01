// The edge's database route lookup, bounded. In its own module so the deadline,
// the breaker and the pool reset are unit-testable without Bun.serve or a
// database (same reason as routeHint.ts).
//
// WHY (kortix-ai/platinum#3249, prod eu-west, 2026-11-11). The lookup awaited
// postgres.js with no deadline. statement_timeout cannot be sent through the
// PlanetScale pooler, so nothing bounded a query. PlanetScale reset connections
// at 18:37:53 UTC. On two hosts a query was in flight on a pooled connection
// whose server side went away without a reset reaching the host, and it hung
// for 490 s (every request logged at 18:46:03 took ~490,000 ms). The pool holds
// 2 connections, so every later lookup queued behind the dead ones. Every
// preview on those hosts hung until the CP gave up at 32 s: 33 of 90 running
// boxes unreachable until an operator restarted the edge.
//
// THE CONTRACT. A lookup answers in at most `timeoutMs`:
//   route        the sandbox row
//   none         no such sandbox (a real answer from the database)
//   unavailable  the database did not answer in time, or failed
// On a timeout the pool is dropped (every pooled socket closed, so a silently
// dead connection cannot hold the next query) and, for `breakerMs`, every
// lookup answers `unavailable` at once instead of each waiting out its own
// deadline. The caller turns `unavailable` into a fast 503, never a hang.

export type LookupResult<R> =
  | { kind: 'route'; route: R }
  | { kind: 'none' }
  | { kind: 'unavailable'; reason: 'timeout' | 'error' | 'breaker-open' };

export interface RouteLookupDeps<R> {
  /** One database read. May hang: this module bounds it. */
  query: (shortId: string) => Promise<R | null>;
  /** The longest a lookup may take. */
  timeoutMs: number;
  /** After a timeout, how long every lookup answers `unavailable` at once. */
  breakerMs: number;
  /** Close every pooled connection and start a fresh pool. */
  resetPool: () => void;
  now?: () => number;
  log?: (line: string) => void;
}

export interface RouteLookupStats { db: number; none: number; timeouts: number; errors: number; shed: number }

/** A positive integer of ms from the environment, else the default. */
export function msFromEnv(raw: string | undefined, dflt: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(n) && n > 0 ? n : dflt;
}

export const LOOKUP_TIMEOUT_MS_DEFAULT = 1_500;
export const LOOKUP_BREAKER_MS_DEFAULT = 5_000;

const TIMED_OUT = Symbol('timed-out');

/**
 * Race `p` against `ms`. Resolves to TIMED_OUT when the deadline wins. The
 * timer is cleared either way, so a fast answer leaves nothing scheduled.
 */
export async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); });
  try { return await Promise.race([p, deadline]); }
  finally { clearTimeout(timer); }
}
export const isTimedOut = (v: unknown): v is typeof TIMED_OUT => v === TIMED_OUT;

export function makeRouteLookup<R>(deps: RouteLookupDeps<R>) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l: string) => console.error(l));
  const stats: RouteLookupStats = { db: 0, none: 0, timeouts: 0, errors: 0, shed: 0 };
  let openUntil = 0;

  async function lookup(shortId: string): Promise<LookupResult<R>> {
    if (now() < openUntil) { stats.shed++; return { kind: 'unavailable', reason: 'breaker-open' }; }
    stats.db++;
    const started = now();
    // A rejection after the deadline won must not surface as unhandled.
    const q = deps.query(shortId);
    q.catch(() => {});
    let r: R | null | typeof TIMED_OUT;
    try { r = await withDeadline(q, deps.timeoutMs); }
    catch (e: any) {
      stats.errors++;
      log(`[edge-route] database lookup failed for ${shortId} in ${now() - started} ms: ${e?.message ?? e}`);
      return { kind: 'unavailable', reason: 'error' };
    }
    if (isTimedOut(r)) {
      stats.timeouts++;
      // Only the first timeout of a burst resets: the requests queued behind it
      // time out together, and one fresh pool serves them all.
      const opening = now() >= openUntil;
      openUntil = now() + deps.breakerMs;
      if (opening) {
        log(`[edge-route] database lookup for ${shortId} gave no answer in ${deps.timeoutMs} ms: `
          + `dropping the pool and answering 503 route-lookup-unavailable for ${deps.breakerMs} ms`);
        try { deps.resetPool(); } catch (e: any) { log(`[edge-route] pool reset failed: ${e?.message ?? e}`); }
      }
      return { kind: 'unavailable', reason: 'timeout' };
    }
    if (!r) { stats.none++; return { kind: 'none' }; }
    return { kind: 'route', route: r };
  }

  /** Counters since the last call, then zeroed (for a periodic log line). */
  function drainStats(): RouteLookupStats {
    const out = { ...stats };
    stats.db = stats.none = stats.timeouts = stats.errors = stats.shed = 0;
    return out;
  }

  return { lookup, drainStats, breakerOpen: () => now() < openUntil };
}
