// Classifiers for database errors the APPLICATION cannot cause and cannot fix.
//
// WHY THIS IS ITS OWN MODULE
// The read-only test lived inline in server.ts's onError, so only HTTP requests
// could use it. Everything else — the reconciler, seed-baker, the leader lease,
// billing, host-health — hit the same Postgres condition and had no way to say
// "this is infrastructure, not a bug". On 2026-08-04 a PlanetScale pooler window
// produced ~31 failures per minute across those workers, each captured as its
// own exception, which is how a single infra event becomes a pager flood.
//
// Splitting it out means one definition, tested once, used everywhere.

/**
 * The connected node refuses writes: a standby in recovery, or
 * `default_transaction_read_only = on`. SELECTs keep succeeding, which is what
 * makes it so confusing in the logs — and why /health (a bare `select 1`) reads
 * healthy right through it.
 *
 * SQLSTATE FIRST, and the message fallback is ANCHORED on purpose. An unanchored
 * substring match is a trap: the phrase can appear inside an error the
 * application really did cause — a 22P02 echoing caller-supplied input, a build
 * log, a misconfigured env value — and silently downgrade a genuine bug to
 * "infrastructure, ignore".
 */
export function isReadOnlyDbError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  if (e?.code === '25006') return true;
  const m = String(e?.message ?? err ?? '').trim();
  return /^cannot execute [A-Z ]+ in a read-only transaction$/i.test(m);
}

/**
 * The pooled connection went away underneath us. A fresh connection succeeds,
 * so the correct answer is a retryable 503 rather than a 500 — these are reaped
 * idle connections and pooler episodes, not bugs.
 */
export function isTransientDbConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  const codes = [
    'CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT',
    // Direct PostgreSQL (including the agent1 on-box primary) reports ordinary
    // socket errors rather than postgres-js' pooler-specific CONNECTION_* names.
    // These are infrastructure availability failures, never application bugs.
    'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
    // PostgreSQL operator-intervention states emitted by managed HA restart /
    // promotion. 57P01 was observed live from Scaleway as "terminating
    // connection due to administrator command" after the provider restart.
    // Keep this explicit: class 57 also contains 57014 query_canceled, which is
    // request-specific and must not open a database-wide outage circuit.
    '57P01', '57P02', '57P03',
  ];
  if (e?.code && codes.includes(e.code)) return true;
  return new RegExp(`\\b(${codes.join('|')})\\b`).test(String(e?.message ?? err ?? ''));
}

/**
 * A hard reachability failure that says the database endpoint itself cannot be
 * reached. Unlike a stale pooler connection (CONNECTION_ENDED), one of these is
 * evidence that immediately queueing more mutations is unsafe: postgres-js can
 * retain them until the endpoint returns, after the HTTP caller has timed out.
 */
export function isHardDbUnavailableError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  const codes = [
    'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
    '57P01', '57P02', '57P03',
  ];
  if (e?.code && codes.includes(e.code)) return true;
  return new RegExp(`\\b(${codes.join('|')})\\b`).test(String(e?.message ?? err ?? ''));
}

/**
 * Small process-local circuit for unsafe HTTP mutations during a hard DB
 * outage. Every observed refusal rolls the window forward. Reads remain open:
 * they are the recovery probes and their continuing failures keep the circuit
 * armed. Once the endpoint has been quiet for the window, the next mutation is
 * allowed to test the recovered database normally.
 */
export class DatabaseOutageGate {
  private unavailableUntilMs = 0;

  constructor(private readonly holdMs = 3_000) {}

  trip(nowMs = Date.now()): void {
    this.unavailableUntilMs = Math.max(this.unavailableUntilMs, nowMs + this.holdMs);
  }

  blocks(method: string, nowMs = Date.now()): boolean {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) return false;
    return nowMs < this.unavailableUntilMs;
  }
}

export const databaseOutageGate = new DatabaseOutageGate();

/**
 * A stable grouping key for infrastructure errors, so ONE episode is ONE alert.
 *
 * Without this every failing statement is its own exception — different SQL,
 * different stack — and a fifteen-minute pooler window pages dozens of times
 * with no indication they share a cause. Returns null when the error is not one
 * of the infrastructure classes, which is the signal to leave grouping alone.
 */
export function infraFingerprint(err: unknown): string | null {
  if (isReadOnlyDbError(err)) return 'db-read-only';
  if (isTransientDbConnectionError(err)) return 'db-connection-transient';
  return null;
}
