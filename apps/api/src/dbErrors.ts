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
 * Drizzle wraps driver errors in DrizzleQueryError and exposes the original
 * Postgres error through `cause`. Keep SQLSTATE/constraint decisions stable
 * across ORM upgrades without matching error-message strings.
 */
export function postgresError(err: unknown): any {
  let current: any = err;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    if (typeof current.code === 'string') return current;
    if (seen.has(current)) break;
    seen.add(current);
    current = current.cause;
  }
  return err as any;
}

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
  const e = postgresError(err) as { code?: string; message?: string } | null | undefined;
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
  const e = postgresError(err) as { code?: string; message?: string } | null | undefined;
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
  return null;
}
