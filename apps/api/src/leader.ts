// Singleton-worker leader election via a renewable DB lease.
//
// Why not pg_advisory_lock: a session-level advisory lock needs a connection
// pinned for the process lifetime. Through a transaction pooler (PlanetScale
// PSBouncer, PgBouncer transaction mode) the session isn't pinned, so the lock
// silently doesn't hold — BOTH control planes think they're leader, or neither
// does. A lease row claimed by ONE atomic transactional UPSERT is pooler-safe
// and is the standard HA-singleton pattern. Works identically on a direct local
// Postgres (dev) and a pooled PlanetScale (prod) — no session state, one cheap
// query per renew tick.
//
// Safety: at most one holder of a non-expired lease PER scope. The leader renews
// every RENEW_MS; the lease lives TTL_MS (= 3× renew, so two missed renewals are
// tolerated before a standby can take over). All expiry math runs on the DB
// clock (now()), so node clock skew can't trigger a false takeover. On graceful
// shutdown the leader releases the lease, so a blue-green swap fails over in
// ~one renew tick instead of waiting out the TTL.
//
// A leader that stalls long enough to LOSE its lease (>TTL, with a standby up)
// is degraded — it exits so the supervisor restarts it as a follower, rather
// than leaving its already-started singleton loops double-running alongside the
// new leader. A single-CP deployment has no contender, so this never fires and
// the lease just renews itself forever.
//
// MULTI-REGION SCOPES. There is one lease row per `scope` (PK), and a single CP
// process can hold SEVERAL disjoint scopes at once (each is an independent
// election). We use two:
//   'global'      — exactly-once fleet-wide singletons (casGC S3 GC, billing
//                   sampler, status sampler, webhook retry). Running these twice
//                   would double-delete chunks / double-bill, so exactly ONE CP
//                   across ALL regions holds this.
//   'region:<x>'  — per-region singletons (reconciler, host-reachability probe,
//                   seedBaker). These reach hosts over the region-LOCAL network,
//                   so one leader PER region owns them (a US leader must not probe
//                   EU host internal_ips, and vice-versa).
// A CP learns its own region from PT_REGION. In a SINGLE-region deploy PT_REGION
// is unset and `regionLeader` IS `globalLeader`, so every singleton runs on the
// one elected CP exactly as before — same machinery, just one lease row until
// PT_REGION is set. Setting PT_REGION=eu-west on today's CP is a behaviour no-op
// (two lease rows, same holder) that dark-launches the split.

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
// The lease claim/renew runs on the reserved control pool: if a request flood
// could delay it past the TTL this process would exit and hand every singleton
// loop to a standby (or to nobody). `sql` is still imported for the shutdown
// drain of the REQUEST pool, which is a different concern.
import { sql, sqlControl } from './db/client';
import { PT_REGION, PT_HOME_REGION, isHomeRegion } from './cpRegion';

export { PT_REGION };

const TTL_MS = 30_000;
const RENEW_MS = 10_000;

export interface Leader {
  /** Live leadership flag for this scope (e.g. a /health readiness field). */
  isLeader(): boolean;
  /** Register a singleton start; runs exactly once when this CP holds the lease. */
  runAsLeader(start: () => void): void;
  /** Drop the lease on graceful shutdown (CAS on holder). No-op if not leader. */
  release(): Promise<void>;
}

/**
 * An independent renewable-lease election over ONE `scope` row. Multiple
 * createLeader() instances in the same process elect independently, so a CP can
 * hold 'global' AND 'region:<x>' simultaneously. runAsLeader may be called more
 * than once on the same instance to register several start callbacks under the
 * same lease.
 */
export function createLeader(scope: string): Leader {
  const SCOPE = scope.slice(0, 128);
  // Unique per process, so a CP only ever renews/releases its OWN lease.
  const SELF = `${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;

  let _isLeader = false;
  let _ticking = false;
  // Set once by release(): no tick may claim the lease after it, or a renew
  // landing in the shutdown window re-inserts the row and the standby waits out
  // the whole TTL instead of one renew tick.
  let _released = false;
  let _timer: ReturnType<typeof setInterval> | null = null;
  // The tick in flight, so overlapping slow ticks don't stack and release() can
  // wait for a claim already sent before it deletes the row.
  let _inflight: Promise<void> | null = null;
  const _pending: Array<() => void> = []; // starts not yet fired

  // Fire every start registered before/after we won — each exactly once.
  const drainStarts = () => {
    while (_pending.length) {
      const s = _pending.shift()!;
      try { s(); } catch (e: any) {
        console.error(`[leader] start callback threw (scope=${SCOPE}): ${e?.stack ?? e}`);
      }
    }
  };

  /** One atomic claim/renew. Returns true iff we now hold a fresh lease. */
  const claim = async (): Promise<boolean> => {
    const ttl = `${Math.round(TTL_MS / 1000)} seconds`;
    const rows = await sqlControl<{ holder: string }[]>`
      INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
      VALUES (${SCOPE}, ${SELF}, now(), now(), now() + ${ttl}::interval)
      ON CONFLICT (scope) DO UPDATE
        SET holder      = ${SELF},
            acquired_at = CASE WHEN leader_lease.holder = ${SELF}
                               THEN leader_lease.acquired_at ELSE now() END,
            renewed_at  = now(),
            expires_at  = now() + ${ttl}::interval
        WHERE leader_lease.holder = ${SELF}
           OR leader_lease.expires_at < now()
      RETURNING holder
    `;
    return rows.length > 0 && rows[0]!.holder === SELF;
  };

  const tick = (): Promise<void> => {
    if (_released || _inflight) return _inflight ?? Promise.resolve();
    _inflight = tickOnce().finally(() => { _inflight = null; });
    return _inflight;
  };

  const tickOnce = async () => {
    let won: boolean;
    try {
      // A read-only backend is retried inside the db client itself
      // (db/readOnlyRetry.ts), so this claim no longer wraps its own retry —
      // stacking the two would give 4x4 attempts and stall the lease tick.
      //
      // Why it matters here specifically: on 2026-08-04 a PlanetScale pooler
      // window pinned a fraction of backends read-only for ~15 minutes. Every
      // claim that landed on one threw, the catch below kept the old role, and
      // the lease drifted toward expiry while the DB was perfectly writable on
      // the next connection. Losing the lease stops EVERY leader-only pass —
      // auto-stop, backups, drain, rebalance.
      won = await claim();
    } catch (e: any) {
      // DB blip: keep the current role rather than flap. If we were leader, no
      // standby can claim while the DB is unreachable to it either, so staying
      // leader is safe (fail-open, matching the previous behaviour).
      console.warn(`[leader] tick error (scope=${SCOPE}, keeping role=${_isLeader ? 'leader' : 'follower'}): ${e?.message ?? e}`);
      if (_isLeader && !_released) drainStarts();
      return;
    }
    // release() ran while this claim was in flight: it waits for us and then
    // deletes the row, so just record the outcome and start nothing.
    if (_released) { if (won) _isLeader = true; return; }
    if (won) {
      if (!_isLeader) console.log(`[leader] acquired lease (scope=${SCOPE}, self=${SELF})`);
      _isLeader = true;
      drainStarts();
    } else if (_isLeader) {
      // We held it and a standby took over → we stalled past the TTL. Exit so the
      // supervisor restarts us as a follower instead of double-running the loops.
      console.error(`[leader] LOST lease (scope=${SCOPE}) — another CP took over after a >${TTL_MS}ms stall. Exiting to restart as a follower.`);
      try { await sql.end({ timeout: 2 }); } catch {}
      process.exit(1);
    } else {
      _isLeader = false; // steady-state follower
    }
  };

  const runAsLeader = (start: () => void): void => {
    if (_isLeader) { try { start(); } catch (e: any) { console.error(`[leader] start threw (scope=${SCOPE}): ${e?.stack ?? e}`); } return; }
    _pending.push(start);
    if (_ticking) return;
    if (_released) return;
    _ticking = true;
    void tick();                      // immediate first attempt
    _timer = setInterval(() => { void tick(); }, RENEW_MS);
    _timer.unref();
  };

  const release = async (): Promise<void> => {
    _released = true;
    if (_timer) { clearInterval(_timer); _timer = null; }
    // A claim sent just before release() may commit after our DELETE and
    // re-insert the row; wait for it so the DELETE below is the last word.
    if (_inflight) { try { await _inflight; } catch {} }
    if (!_isLeader) return;
    _isLeader = false;
    try {
      await sqlControl`DELETE FROM leader_lease WHERE scope = ${SCOPE} AND holder = ${SELF}`;
      console.log(`[leader] released lease (scope=${SCOPE}) on shutdown`);
    } catch (e: any) {
      console.warn(`[leader] release failed (scope=${SCOPE}): ${e?.message ?? e}`);
    }
  };

  return { isLeader: () => _isLeader, runAsLeader, release };
}

// ── The CP's own region + the two lease scopes ───────────────────────────────
// PT_REGION is the public region this CP serves (e.g. 'eu-west' / 'us-east').
// Unset ⇒ single-region legacy: regionLeader === globalLeader, so ALL singletons
// run on one elected CP exactly as before. Also accept a legacy
// PT_LEADER_SCOPE='region:<x>' as the region source for backwards-compat.
/**
 * A scope this process may never lead. The global scope on a control plane
 * outside the home region: its database holds read-only copies of the tables
 * the global workers write, so winning that lease here would only make those
 * workers fail loudly against REVOKEd grants — or, before the grants, fork the
 * data. Regional work (regionLeader) is unaffected.
 */
function neverLeader(scope: string, why: string): Leader {
  let said = false;
  return {
    isLeader: () => false,
    runAsLeader: () => { if (!said) { said = true; console.log(`[leader] scope=${scope} not eligible here: ${why}`); } },
    release: async () => {},
  };
}
export const globalLeader: Leader = isHomeRegion()
  ? createLeader('global')
  : neverLeader('global', `PT_REGION=${PT_REGION} is not the home region ${PT_HOME_REGION} (PT_HOME_REGION)`);
export const regionLeader: Leader = PT_REGION ? createLeader(`region:${PT_REGION}`) : globalLeader;

// Backward-compat: the 'global' leader is the canonical "am I THE leader" signal
// (casGC re-checks it at fire time; a legacy runAsLeader() runs under 'global').
export const isLeader = (): boolean => globalLeader.isLeader();
export function runAsLeader(start: () => void): void { globalLeader.runAsLeader(start); }
export async function releaseLeadership(): Promise<void> {
  await globalLeader.release();
  if (regionLeader !== globalLeader) await regionLeader.release();
}
