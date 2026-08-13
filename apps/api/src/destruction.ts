// THE FIREWALL for paths that destroy customer sandboxes.
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
//
// 2026-08-01. "Clear failed" tombstoned ten sandboxes across four orgs. FOUR of
// them held complete, minutes-old backups in S3 and were fully restorable. The
// fix was a predicate added to sweepFailed.ts: the sweep now refuses to touch a
// row a restore would bring back.
//
// 2026-08-12, ELEVEN DAYS LATER. The reconciler deleted customer sandbox
// sbx_01KZP370WDB8DGYNAQM1B875VR — a live workspace holding a COMPLETED 4.87 GB
// backup — by enqueueing sandbox.delete unconditionally, with no reference to
// backup_s3_key or backup_state. It surfaced 30 hours later because the customer
// complained.
//
// The 08-01 fix was LOCAL. It protected one function. Nothing forced any other
// path to adopt it, and nothing FAILED when a new destructive path was written
// without it. That is the defect this file exists to close: the predicate lives
// here once, and destructivePaths.guard.test.ts refuses to let a new site that
// stamps deleted_at / sets state='deleted' / enqueues sandbox.delete merge
// without appearing in DESTROY_SITES below with a stated justification.
//
// The registry is deliberately honest about today: several live paths are still
// UNSAFE. They say so. A firewall that pretends the fleet is already clean is
// the same failure as a fix that only protects one function.

import { sql } from 'drizzle-orm';

/**
 * A sandbox is RESTORABLE when a completed backup object is recorded for it.
 *
 * Both halves matter: backup_s3_key is written when a backup is ENQUEUED, but
 * only backup_state='completed' means the object finished uploading, and
 * restore-from-backup on a half-written key fails.
 *
 * This is the same pair POST /:id/restore-from-backup itself keys off, so "the
 * caller kept it" and "restore would work" cannot disagree. It is exported from
 * ONE place on purpose: the 08-01 fix was a copy that lived inside sweepFailed,
 * and a second copy is how the definition drifts apart from the restore path it
 * is supposed to mirror.
 *
 * @param alias optional SQL table alias (`restorable('s')` → `s.backup_s3_key …`)
 *              for the reconciler's aliased UPDATE … FROM statements.
 */
export function restorable(alias?: string) {
  if (alias !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error(`restorable(): bad alias ${JSON.stringify(alias)}`);
  }
  const p = sql.raw(alias ? `${alias}.` : '');
  return sql`(${p}backup_s3_key IS NOT NULL AND ${p}backup_state = 'completed')`;
}

/** Unaliased form, for statements with a single table in scope. */
export const RESTORABLE = restorable();

/**
 * Why a destructive site is allowed to exist.
 *
 * 'UNSAFE' is a first-class value, not an omission. Naming a path here is what
 * makes it trackable, and what stops the SEVENTH from being written silently.
 */
export type Safety =
  /** The statement filters on RESTORABLE — the 08-01 fix, applied. */
  | 'restorable-checked'
  /** The row's own owner asked for this (a user-facing DELETE). */
  | 'user-requested'
  /** A CP-owned row (probe / snapshot builder). Never a customer's, never backed up. */
  | 'never-customer-data'
  /** Not a sandbox at all — some other table's soft delete. */
  | 'not-a-sandbox'
  /** Destroys restorable rows TODAY. Tracked, not excused. */
  | 'UNSAFE';

type Site = { readonly file: string; readonly sites: number; readonly safety: Safety; readonly why: string };

/**
 * Every site in apps/api/src that stamps deleted_at, sets state='deleted', or
 * enqueues op:'sandbox.delete'.
 *
 * `sites` is the number of destructive SOURCE LINES the key covers, so adding a
 * line next to an existing justified one also trips the guard — the 08-12 shape
 * was exactly "a new destructive statement beside an old one".
 *
 * Keys double as the compile-time `destroys:` proof on enqueueHostCommand (see
 * DestroyReason below), so an enqueue site cannot exist without an entry here.
 */
export const DESTROY_SITES = {
  // ── SAFE: the 08-01 predicate, applied ────────────────────────────────────
  'sweep-failed-start': {
    file: 'sweepFailed.ts', sites: 1, safety: 'restorable-checked',
    why: 'the 08-01 fix itself: UPDATE … AND NOT RESTORABLE, and reports what it spared.',
  },

  // ── SAFE: the user asked ──────────────────────────────────────────────────
  'user-delete-sandbox': {
    file: 'api/sandboxes.ts', sites: 2, safety: 'user-requested',
    why: 'DELETE /v1/sandboxes/:id — the owner asking to destroy their own box is the one case that needs no proof.',
  },
  'admin-purge-org-storage': {
    file: 'api/admin.ts', sites: 2, safety: 'user-requested',
    why: 'POST /admin/orgs/:orgId/purge-storage, dryRun-first + audited: an operator explicitly asking to reclaim ONE named org.',
  },

  // ── SAFE: never a customer row ────────────────────────────────────────────
  'probation-probe-teardown': {
    file: 'probation.ts', sites: 2, safety: 'never-customer-data',
    why: 'the CP booted this probe VM seconds ago to test a cordoned host; it has no user data and no backup.',
  },
  'seedbaker-builder-cleanup': {
    file: 'seedBaker.ts', sites: 2, safety: 'never-customer-data',
    why: 'the snapshot builder is a CP-owned scratch VM in BUILDER_ORG_ID; leaking it pins a 100%-CPU CH process.',
  },
  'reconciler-snapshot-builder': {
    file: 'reconciler.ts', sites: 2, safety: 'never-customer-data',
    why: "scoped to metadata->>'snapshotBuilder'='true' — the orphan half of seedbaker-builder-cleanup.",
  },

  // ── SAFE: some other table ────────────────────────────────────────────────
  'org-tombstone-upsert': {
    file: 'auth/index.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'writes org_tombstones.deleted_at; touches no sandbox row.',
  },
  'volume-delete': {
    file: 'api/volumes.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE /v1/volumes/:id soft-deletes a volume row.',
  },
  'app-delete': {
    file: 'api/apps.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'DELETE of an app / a git connection; the backing sandbox is released, not tombstoned, here.',
  },
  'secret-delete': {
    file: 'api/secrets.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'soft-deletes org_secrets rows.',
  },

  // ── UNSAFE TODAY — being fixed on sibling branches ────────────────────────
  // These are the paths the 08-12 loss came out of. They are listed, not
  // excused: an entry here does NOT mean the path is safe, it means the path is
  // known and tracked. Flipping one to a safe Safety is the sibling branch's
  // job; this guard's job is to stop an unlisted EIGHTH from appearing.
  'host-reports-deleted': {
    file: 'api/hosts.ts', sites: 1, safety: 'UNSAFE',
    why: "UNFIXED. POST /:id/commands/complete stamps deleted_at on ANY host-reported state='deleted'. "
       + 'The host only reports it after a CP-issued sandbox.delete, so this amplifies an upstream '
       + 'decision rather than making one — but it is the write that made the 08-12 row vanish, and it '
       + 'checks nothing. Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-stale-backup-failover': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. Host lost + backup older than 1.5× the interval → failed-start + deleted_at. The row is '
       + 'RESTORABLE by definition (that is what the staleness test read); refusing to auto-restore stale '
       + 'bytes is right, hiding the row and starting the 30-day purge clock is not. '
       + 'Tracked on fix/purge-and-alert-restorable.',
  },
  'reconciler-auto-delete-days': {
    file: 'reconciler.ts', sites: 2, safety: 'UNSAFE',
    why: 'UNFIXED. auto_delete_days retention: archived for N days → deleted_at + sandbox.delete. The org '
       + 'configured the policy, but the policy was written about the ARCHIVE, and it purges a live S3 '
       + 'BACKUP with it. Tracked on fix/purge-and-alert-restorable.',
  },
  'reconciler-provisioning-terminal': {
    file: 'reconciler.ts', sites: 2, safety: 'UNSAFE',
    why: 'UNFIXED. A row stuck in provisioning whose creating cmd went terminal → deleted_at + sandbox.delete. '
       + "CREATE_OPS includes restore_from_backup, so this fires on rows that hold a completed backup BY "
       + 'CONSTRUCTION. Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-stuck-start-failed-cmd': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. starting/resuming with a failed driving cmd → failed-start + sandbox.delete. The in-place '
       + "restore case was carved out in 2026-06-14 ('data intact, no delete'); the BACKUP case was not. "
       + 'Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-stuck-start-guest-dead': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. Same reap via the guest-dead ping branch. This is the "reconcile stuck-starting" path named '
       + 'in the 08-12 write-up. Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-archive-source-gone': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. Archive failing "cannot stat" terminalizes the row (#218, to break a 10-day retry loop). '
       + 'The claim "the data is unrecoverable" is about the LOCAL files — it says nothing about an S3 '
       + 'backup, which is a different key. Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-drifted-tombstone': {
    file: 'reconciler.ts', sites: 2, safety: 'UNSAFE',
    why: 'UNFIXED. deleted_at set + live state → state=deleted + sandbox.delete. It authors no tombstone, but it '
       + 'is the step that converts ANY tombstone (however wrongly minted upstream) into an irreversible '
       + 'on-disk purge. Tracked on fix/no-destruction-without-proof.',
  },
  'reconciler-restore-exhausted': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. restore_from_backup exhausted its hosts → failed-start + deleted_at. Every row it touches has '
       + 'a completed backup by definition, and tombstoning it is what puts the backup out of reach of a retry. '
       + 'Tracked on fix/restore-reaches-tombstoned.',
  },
  'reconciler-coldboot-exhausted': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. Cold-boot budget spent → deleted_at "so it stops being rescanned". A boot that failed on N '
       + 'hosts says nothing about whether the box has a backup. Tracked on fix/no-destruction-without-proof.',
  },
} as const satisfies Record<string, Site>;

/**
 * The compile-time half of the firewall.
 *
 * enqueueHostCommand refuses to type-check an `op: 'sandbox.delete'` call that
 * does not name one of these. A compiler error beats a test failure: it lands on
 * the author's screen while they are writing the line, not in CI after it looks
 * finished.
 */
export type DestroyReason = keyof typeof DESTROY_SITES;
