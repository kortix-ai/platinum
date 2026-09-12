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
  if (isDatabaseUnavailableError(err)) return 'db-unavailable';
  return null;
}

/**
 * SQLSTATE classes that mean "the database could not serve this", never "the
 * caller presented a bad credential".
 *
 *   08  connection exception      — the link failed or was never established
 *   53  insufficient resources    — out of connections, memory, or disk
 *   57  operator intervention     — cancelled, shutting down, cannot connect yet
 *   58  system error              — I/O failure underneath Postgres
 *
 * CLASS, not a list of codes. The codes inside these classes are added to by
 * Postgres releases and by poolers, and an allowlist that has to be kept current
 * fails in the direction that matters: an unlisted 53-class code would be read
 * as an application fault. Nothing in these four classes can be produced by a
 * wrong password, a missing session row, or an expired key.
 *
 * 57014 (query_canceled) lives here deliberately. It is what a server-side
 * statement_timeout produces, and a statement_timeout firing is the database
 * declining to finish the work — not a statement about who asked.
 */
export function isDatabaseUnavailableError(err: unknown): boolean {
  const e = err as { code?: string } | null | undefined;
  const code = typeof e?.code === 'string' ? e.code : '';
  if (!/^[0-9A-Z]{5}$/.test(code)) return false;
  return ['08', '53', '57', '58'].includes(code.slice(0, 2));
}

/**
 * Anything the application cannot cause and cannot fix by being written better.
 *
 * One predicate so the request path, the auth path and the background workers
 * cannot drift apart about what counts as infrastructure — the drift is what
 * let a pool stumble surface to a dashboard user as `401 unauthorized`.
 */
export function isInfrastructureDbError(err: unknown): boolean {
  return infraFingerprint(err) !== null;
}
