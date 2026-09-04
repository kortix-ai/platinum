// Shared accessors for Postgres driver error shapes.
//
// `postgres.js` maps ErrorResponse field 110 onto `constraint_name` on the
// thrown error object (node_modules/postgres/src/connection.js), via a bare
// `Object.assign` — there is no `.constraint` and no `.cause`. drizzle-orm
// 0.36.4 does not wrap driver errors either, so a handler that reads
// `.constraint` or `.cause.constraint` is reading properties that are never
// set and silently falls through to its default/500 branch on every real
// database round-trip; only a synthetic `{code, constraint}` test object
// would ever satisfy it.
//
// Read defensively (both the real field and the historically-assumed ones)
// so this keeps working if the driver or ORM version changes underneath it.

type PgErrorLike = {
  code?: unknown;
  constraint_name?: unknown;
  constraint?: unknown;
  cause?: { code?: unknown; constraint_name?: unknown; constraint?: unknown } | null;
} | null | undefined;

/** The unique/foreign-key/etc constraint name a Postgres error names, if any. */
export function pgConstraintName(error: unknown): string | undefined {
  const e = error as PgErrorLike;
  const raw = e?.constraint_name ?? e?.constraint ?? e?.cause?.constraint_name ?? e?.cause?.constraint;
  return typeof raw === 'string' ? raw : undefined;
}

/** The Postgres SQLSTATE (e.g. '23505') a driver error carries, if any. */
export function pgErrorCode(error: unknown): string | undefined {
  const e = error as PgErrorLike;
  const raw = e?.code ?? e?.cause?.code;
  return typeof raw === 'string' ? raw : undefined;
}

/** True for a unique-violation (SQLSTATE 23505). */
export function isUniqueViolation(error: unknown): boolean {
  return pgErrorCode(error) === '23505';
}
