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
//
// WHY EVERY PREDICATE WALKS `.cause`
// These read `err.code`, and a SQLSTATE only sits on `code` while the error is
// still the one postgres.js raised. The moment a library catches it and rethrows
// its own error the code moves to `err.cause.code` — or disappears. Reading only
// the outermost link is how an infrastructure failure gets classified as an
// application fault one layer above where it happened. The walk is bounded and
// cycle-safe; nothing else about the classification changes, and an error with
// no cause classifies exactly as it did before.

/** How far down a `.cause` chain to look. Deep enough for a library wrapping a
 * driver error (observed depth: 1), shallow enough that a pathological chain
 * cannot turn classification into work. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The error and its `.cause` ancestry, nearest link first.
 *
 * Cycle-safe: `a.cause = b; b.cause = a` is a shape a library can produce by
 * accident, and a classifier that hangs on it is worse than one that misses.
 */
function* causeChain(err: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur != null; depth++) {
    if (typeof cur === 'object' || typeof cur === 'function') {
      if (seen.has(cur)) return;
      seen.add(cur);
    }
    yield cur;
    cur = (cur as { cause?: unknown } | null)?.cause;
  }
}

/** True when `pred` holds for the error or anywhere in its `.cause` ancestry. */
function anyLink(err: unknown, pred: (link: unknown) => boolean): boolean {
  for (const link of causeChain(err)) if (pred(link)) return true;
  return false;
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
  return anyLink(err, isReadOnlyLink);
}

function isReadOnlyLink(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  if (e?.code === '25006') return true;
  const m = String(e?.message ?? err ?? '').trim();
  return /^cannot execute [A-Z ]+ in a read-only transaction$/i.test(m);
}

/**
 * A failure the Postgres client itself raised: its own connection codes
 * (postgres.js CONNECTION_ENDED / CLOSED / DESTROYED, CONNECT_TIMEOUT) or a
 * SQLSTATE the server sent. Unlike isTransientDbConnectionError, never a bare
 * runtime socket error (ECONNRESET, EPIPE, "Socket is closed"): those can come
 * from any connection in the request, a cross-region fetch included, so they
 * say nothing about which side of a database COMMIT a failure fell on.
 */
export function isPostgresClientFailure(err: unknown): boolean {
  return anyLink(err, (e) => {
    const x = e as { code?: unknown; name?: unknown } | null | undefined;
    if (typeof x?.code !== 'string') return false;
    return ['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT'].includes(x.code)
      || (x.name === 'PostgresError' && /^[0-9A-Z]{5}$/.test(x.code));
  });
}

/**
 * The pooled connection went away underneath us. A fresh connection succeeds,
 * so the correct answer is a retryable 503 rather than a 500 — these are reaped
 * idle connections and pooler episodes, not bugs.
 */
export function isTransientDbConnectionError(err: unknown): boolean {
  return anyLink(err, isTransientConnectionLink);
}

// The socket was reset or broken under a statement: the runtime's own errno
// error (`read ECONNRESET`, `write EPIPE`), with no pooler code. Prod
// 2026-11-02 15:59:24: a connection hung ~54 s and was then reset; requests on
// it answered 500 (GET /v1/volumes/:id, a host meta-flushed) and a pure read was
// not re-run. The message match is anchored, like the read-only one below: the
// phrase quoted inside another error is not this.
const SOCKET_RESET_CODES = ['ECONNRESET', 'EPIPE'];
const SOCKET_RESET_MESSAGE = /^(read|write) (ECONNRESET|EPIPE)\b/;

function isTransientConnectionLink(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  const codes = ['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT'];
  if (e?.code && (codes.includes(e.code) || SOCKET_RESET_CODES.includes(e.code))) return true;
  const msg = String(e?.message ?? err ?? '');
  // Bun's socket layer: a write on a connection the pooler already closed.
  return new RegExp(`\\b(${codes.join('|')})\\b`).test(msg) || /\bSocket is closed\b/.test(msg)
    || SOCKET_RESET_MESSAGE.test(msg.trim());
}

/**
 * The connection died under a statement that was already sent: the socket
 * closed (CONNECTION_ENDED/CLOSED/DESTROYED) or the server ended the session
 * (57P01 admin_shutdown, 57P02 crash_shutdown). PlanetScale ends sessions
 * several times an hour on a healthy database. Unlike CONNECT_TIMEOUT the
 * statement may have run, so only a pure read is safe to re-run
 * (readOnlyRetry.ts).
 */
export function isDroppedConnectionError(err: unknown): boolean {
  return anyLink(err, isDroppedConnectionLink);
}

function isDroppedConnectionLink(err: unknown): boolean {
  const e = err as { code?: string } | null | undefined;
  // A reset socket (ECONNRESET, EPIPE) is the same: the statement may have run.
  return ['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', '57P01', '57P02', ...SOCKET_RESET_CODES]
    .includes(String(e?.code ?? ''));
}

/**
 * How old the dropped connection was and how long since the server last spoke
 * on it, as ` age_s=N idle_s=N` (empty when the error carries none). The patched
 * driver stamps connAgeMs/connIdleMs on a connection-level error; logged with a
 * drop, they show whether the proxy ends connections at a max age or an idle
 * timeout.
 */
export function connectionAgeFields(err: unknown): string {
  for (const link of causeChain(err)) {
    const e = link as { connAgeMs?: unknown; connIdleMs?: unknown } | null | undefined;
    if (typeof e?.connAgeMs === 'number' && typeof e?.connIdleMs === 'number') {
      return ` age_s=${(e.connAgeMs / 1000).toFixed(1)} idle_s=${(e.connIdleMs / 1000).toFixed(1)}`;
    }
  }
  return '';
}

/**
 * The connection was never established: postgres.js gave up opening it after
 * connect_timeout. Its connect timer runs only until the server's first
 * ReadyForQuery, and on expiry it fails just the query that triggered the
 * connect, which had not been sent. So the statement never reached the server
 * and re-running it is safe whatever it is, a write included.
 *
 * The message fallback applies only to an error with no code of its own: a
 * server error (which carries a SQLSTATE) that merely quotes the word did reach
 * the server.
 */
export function isConnectTimeoutError(err: unknown): boolean {
  return anyLink(err, (link) => {
    const e = link as { code?: unknown; message?: unknown } | null | undefined;
    if (e?.code === 'CONNECT_TIMEOUT') return true;
    return e?.code == null && /\bCONNECT_TIMEOUT\b/.test(String(e?.message ?? ''));
  });
}

/**
 * The connection died before the statement reached a backend that could run
 * it. Our postgres.js patch (patches/postgres@3.4.9.patch, unsent()) marks the
 * error `unsent: true` only when that is certain: the statement's bytes were
 * never handed to the socket, or the server had already ended the session
 * (a FATAL) and this was not the statement it was running. Nothing ran, so a
 * re-run is safe whatever the statement is, a write included.
 */
export function isUnsentStatementError(err: unknown): boolean {
  return anyLink(err, (link) => (link as { unsent?: unknown } | null | undefined)?.unsent === true);
}

/**
 * A statement the global database's breaker gave up on after a connection had
 * taken it (db/breaker.ts deadlineError): it was cancelled, but it may have been
 * applied first. Not transient and not retryable: a caller that re-sent it could
 * apply it twice.
 */
export function isDbOutcomeUnknownError(err: unknown): boolean {
  return anyLink(err, isOutcomeUnknownLink);
}

function isOutcomeUnknownLink(err: unknown): boolean {
  return (err as { ptOutcomeUnknown?: unknown } | null | undefined)?.ptOutcomeUnknown === true;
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
  // Nearest link wins. Walking the chain once — rather than running each
  // predicate over the whole chain in turn — keeps the fingerprint describing
  // the outermost infrastructure fault rather than the deepest one, so a
  // connection drop wrapped by a read-only complaint still groups by the drop.
  for (const link of causeChain(err)) {
    if (isOutcomeUnknownLink(link)) return 'db-outcome-unknown';
    if (isAuthAdapterUnavailable(link)) return 'db-unavailable';
    if (isReadOnlyLink(link)) return 'db-read-only';
    if (isTransientConnectionLink(link)) return 'db-connection-transient';
    if (isDatabaseUnavailableLink(link)) return 'db-unavailable';
  }
  return null;
}

/**
 * The marker `auth/dbAdapterInfra.ts` puts on a Better Auth database failure.
 *
 * It lives here, in the ONE predicate, for the reason the module header gives:
 * the request path, the auth path and the workers must not drift about what
 * counts as infrastructure. Kept as a duck-type rather than an `instanceof` so
 * this module stays free of any Better Auth import — it is loaded at boot and
 * the auth library deliberately is not.
 *
 * Nothing a caller sends can produce this shape: it is minted inside our own
 * adapter wrapper, only for a failure that wrapper already classified.
 */
export const DB_UNAVAILABLE_CODE = 'DATABASE_UNAVAILABLE';

function isAuthAdapterUnavailable(err: unknown): boolean {
  const e = err as { name?: string; body?: { code?: string } } | null | undefined;
  return e?.name === 'APIError' && e?.body?.code === DB_UNAVAILABLE_CODE;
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
  return anyLink(err, isDatabaseUnavailableLink);
}

function isDatabaseUnavailableLink(err: unknown): boolean {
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
