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
  const codes = ['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT'];
  if (e?.code && codes.includes(e.code)) return true;
  return new RegExp(`\\b(${codes.join('|')})\\b`).test(String(e?.message ?? err ?? ''));
}

/**
 * PostgreSQL canceled a statement after the role's server-side timeout.
 *
 * SQLSTATE 57014 also covers an explicit pg_cancel_backend(), so prefer the
 * canonical message as the second half of the check. postgres.js preserves
 * both fields on PostgresError. A timeout is retryable infrastructure pressure,
 * not a deterministic application 500.
 */
export function isStatementTimeoutDbError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  const message = String(e?.message ?? err ?? '').trim();
  // An explicit, different SQLSTATE is authoritative. This prevents a caller
  // error that merely quotes PostgreSQL's text from being buried as infra.
  if (e?.code && e.code !== '57014') return false;
  return /^canceling statement due to statement timeout$/i.test(message);
}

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
  if (isStatementTimeoutDbError(err)) return 'db-statement-timeout';
  return null;
}
