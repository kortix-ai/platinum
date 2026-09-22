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
  /**
   * Gated on reconciler.ts's neverHeldData(row): started_at, backup_s3_key,
   * archive_s3_key and snap_refs_rootfs_key are ALL null.
   *
   * This is not a weaker cousin of 'restorable-checked', it is strictly
   * stronger, and the two are mutually exclusive by construction: RESTORABLE
   * requires backup_s3_key IS NOT NULL, neverHeldData requires it NULL, so no
   * row can satisfy both. A separate label rather than a reused one because the
   * proof is a different predicate — calling it 'restorable-checked' would send
   * the next reader to destruction.ts looking for a RESTORABLE filter that is
   * not there.
   */
  | 'never-held-data'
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
  'juicefs-unmaterialized-create-cancel': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'Retires only the original failed JuiceFS volume generation after exact host cancellation '
       + 'and directory, quota, and transport absence proof. Does not delete sandbox rows or artifacts.',
  },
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
  'cell-backend-destroy': {
    file: 'backends/cell.ts', sites: 1, safety: 'user-requested',
    why: 'SandboxBackend.destroy() for the cell runtime — the interface method a delete route calls, '
       + 'so it inherits that route\'s justification and adds none of its own. UNREACHABLE TODAY: nothing '
       + 'dispatches through BACKENDS yet and RUNTIMES.cell.status is still planned, so no cell row can exist '
       + 'to destroy. Registered anyway rather than left out, because a destructive call site with no caller '
       + 'is exactly the one that acquires a caller without anyone rereading it.',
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
  'shared-volume-delete-request': {
    file: 'api/volumes.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'DELETE /v1/volumes/:id atomically tombstones an unattached shared-volume row; the bounded object reaper removes its isolated S3 prefix later.',
  },
  'shared-volume-snapshot-generation-delete': {
    file: 'api/volumes.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE /v1/volumes/:id/snapshots/:snapshotId tombstones an immutable Shared Volume generation only after its run-fenced object deletion completes.',
  },
  'local-volume-snapshot-generation-delete': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'The Local Volume snapshot command reconciler tombstones only the named offline snapshot generation after its exact host command succeeds.',
  },
  'shared-volume-parent-reap-snapshots': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'The Shared Volume reaper tombstones child snapshot rows only after the user-tombstoned parent volume namespace has been confirmed empty in object storage.',
  },
  'local-volume-lease-release': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: "The SQL reads an already-terminal sandbox state but writes only the Local Volume row, releasing its exclusive lease after the sandbox is deleted.",
  },
  'juicefs-git-workspace-delete': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'A verified host receipt tombstones an isolated JuiceFS Git workspace row; it never changes a sandbox row.',
  },
  'juicefs-git-project-delete': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'A verified host receipt tombstones an isolated JuiceFS Git project row only after its canonical bare repository and quota are proven absent.',
  },
  'juicefs-snapshot-delete': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'A verified host receipt tombstones a JuiceFS snapshot generation row; it is not a sandbox lifecycle write.',
  },
  'juicefs-volume-delete': {
    file: 'reconciler.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'A verified host receipt tombstones a JuiceFS volume row only after its canonical namespace absence proof; it is not a sandbox lifecycle write.',
  },
  'volumes-v2-delete': {
    file: 'volumeGateway.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'Tombstones a /v2 JuiceFS volume row only after the host file gateway answered that its directory and quota are gone, fenced on the exact pending delete (gateway_op op_id) and state=deleting. It never changes a sandbox row.',
  },
  'juicefs-volume-delete-manual-resolution': {
    file: 'juicefsParkedResolution.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'Tombstones a JuiceFS volume row when a super-admin states the namespace is gone on a delete whose bounded retries were spent and whose outcome the control plane could not prove. It never changes a sandbox row, it is fenced on the exact volume generation the original delete was dispatched against plus state=deleting, and the assertion is audited synchronously with the operator. The alternative it replaces is hand-written SQL on the rig database, which is what an operator actually did for three volumes on 2026-09-19.',
  },
  'app-delete': {
    file: 'api/apps.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'DELETE of an app / a git connection; the backing sandbox is released, not tombstoned, here.',
  },
  'secret-delete': {
    file: 'api/secrets.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'soft-deletes org_secrets rows. TWO sites for one deletion: org_secrets is a global '
       + 'table and the bindings are regional (db/ownership.ts), so a control plane whose '
       + 'catalogue lives elsewhere cannot erase inside the regional transaction. One site is '
       + 'the single-database path, the other the global-database half that follows the '
       + 'regional revoke.',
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
       + 'checks nothing. Tracked on fix/no-destruction-without-proof, which MERGED as #634 on 2026-08-13 WITHOUT covering this site — it is UNOWNED and needs a new branch, not a reader who assumes the merged one handled it.',
  },
  'reconciler-auto-delete-days': {
    file: 'reconciler.ts', sites: 2, safety: 'UNSAFE',
    why: 'UNFIXED and UNOWNED. auto_delete_days retention: archived for N days → deleted_at + sandbox.delete. '
       + 'The org configured the policy, but the policy was written about the ARCHIVE, and it purges a live '
       + 'S3 BACKUP with it. Tracked on fix/purge-and-alert-restorable, which MERGED as #633 on '
       + '2026-08-13 WITHOUT covering this site, and did not merely miss it — #633 EXCLUDES '
       + "prev_state='archived' from both its 90-day purge exemption and its restorable_destroyed alert, on "
       + 'the measured grounds that all 54 such ledger rows come from this one statement and treating a '
       + 'customer-configured retention as platform destruction would have paged 6 times in 24 hours for a '
       + 'policy working correctly. That reasoning is about the ALERT, and it is right about the alert. It '
       + 'leaves the DESTRUCTION here untouched: this statement still tombstones rows holding a completed '
       + 'backup, nothing pages when it does, and the 30-day hard purge then reaps the object on the '
       + 'ordinary schedule because the exemption cannot see it either. Needs a new branch that separates '
       + '"the org asked for the archive to expire" from "the archive expiring also destroyed a live backup '
       + 'the org never asked about" — not a reader who assumes #633 handled it.',
  },
  'reconciler-archive-source-gone': {
    file: 'reconciler.ts', sites: 1, safety: 'UNSAFE',
    why: 'UNFIXED. Archive failing "cannot stat" terminalizes the row (#218, to break a 10-day retry loop). '
       + 'The claim "the data is unrecoverable" is about the LOCAL files — it says nothing about an S3 '
       + 'backup, which is a different key. Tracked on fix/no-destruction-without-proof, which MERGED as #634 on 2026-08-13 WITHOUT covering this site — it is UNOWNED and needs a new branch, not a reader who assumes the merged one handled it.',
  },
  'reconciler-drifted-tombstone': {
    file: 'reconciler.ts', sites: 2, safety: 'UNSAFE',
    why: 'UNFIXED. deleted_at set + live state → state=deleted + sandbox.delete. It authors no tombstone, but it '
       + 'is the step that converts ANY tombstone (however wrongly minted upstream) into an irreversible '
       + 'on-disk purge. Tracked on fix/no-destruction-without-proof, which MERGED as #634 on 2026-08-13 WITHOUT covering this site — it is UNOWNED and needs a new branch, not a reader who assumes the merged one handled it.',
  },

  // ── SAFE: the row provably never held data (#634) ─────────────────────────
  // These three were UNSAFE when this registry was written on 2026-08-13. #634
  // landed the same day and gated every one of them on neverHeldData(), so the
  // honest label changed under the branch. That is the guard working: the
  // allowlist is a claim about the source, and the source moved.
  'reconciler-provisioning-terminal': {
    file: 'reconciler.ts', sites: 1, safety: 'never-held-data',
    why: 'A row stuck in provisioning whose creating cmd went terminal. CREATE_OPS includes '
       + 'restore_from_backup, so this DOES fire on rows holding a completed backup — but #634 made the '
       + 'sandbox.delete conditional on neverHeldData(row), and the deleted_at stamp is gone entirely. A row '
       + 'with a backup now keeps its artifacts and only its capacity is released.',
  },
  'reconciler-stuck-start-reap': {
    file: 'reconciler.ts', sites: 1, safety: 'never-held-data',
    why: 'The 08-12 path itself, and the one entry point for both branches that used to reach it (failed '
       + 'driving cmd, and guest-dead ping). #634 collapsed them into releaseAndMaybeReap(), which releases '
       + 'capacity always and enqueues sandbox.delete only when neverHeldData(row). One chokepoint instead of '
       + 'two call sites is why this is now a single registry entry.',
  },
  'reconciler-coldboot-exhausted': {
    file: 'reconciler.ts', sites: 1, safety: 'never-held-data',
    why: 'Cold-boot budget spent. The tombstone that stopped the rescan is now spread by neverHeldData(row); '
       + 'bootFailedHosts is stamped either way, so the row stops being rescanned via the >= maxAttempts test '
       + 'without needing the tombstone at all.',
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
