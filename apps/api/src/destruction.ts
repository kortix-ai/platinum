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
 * A sandbox is RESTORABLE when a completed backup object is recorded for it, OR
 * when it holds a complete stop-snapshot in the CAS (snap_refs) that unarchive
 * and resume can rebuild it from. Either is a copy a restore can reach.
 *
 * backup_s3_key IS the completed-backup record. It is written in one place, the
 * sandbox.backup completion in api/hosts.ts, and only on status 'done', after
 * the host has uploaded the object and checked its size (it is never written at
 * enqueue). A later attempt that fails or is still pending leaves it alone, and
 * the host uploads to the same key, so the object there is always a whole one.
 *
 * backup_state is NOT part of this. It is the status of the LATEST attempt:
 * 'pending' from the moment the next backup is claimed, 'error' after one fails.
 * Gating on it made a box with a good older backup read as unrestorable for as
 * long as a newer attempt was in flight or had failed, which handed it to the
 * failed-start sweep and kept it from the failover restore.
 *
 * This is the same key POST /:id/restore-from-backup itself keys off, so "the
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
  return sql`(
       ${p}backup_s3_key IS NOT NULL
    OR ${snapRefsRestorableFrag(p)})`;
}

/**
 * The second thing a restore can use: a complete stop-snapshot in the CAS.
 *
 * WHY THIS HAD TO BE ADDED. Until now RESTORABLE meant "a completed backup" and
 * RECOVERABLE meant "that, or an archive tarball" — and nothing in either knew
 * about snap_refs. That was true when the only way back was a tarball. It is no
 * longer: sandbox.unarchive rebuilds the jail from these refs over the CAS, and
 * sandbox.archive now skips writing a tarball when they are present.
 *
 * Leaving it out would have been a data-loss bug with a number on it. Of the
 * 29,747 archived sandboxes the tarball reaper can act on, 18,091 also hold a
 * completed backup and stay protected — but 11,656 of them, 23.03 TiB, do not.
 * Null their archive_s3_key without this clause and they stop being RECOVERABLE,
 * which is exactly what every destroying path filters on. A reclaim would have
 * quietly handed those rows to the next sweep.
 *
 * DELIBERATELY OVER-INCLUSIVE. These are the cheap necessary conditions of
 * hasCompleteImmutableResumeRefs (migration.ts), not the whole predicate — the
 * generation regex and the per-key generation-path containment are not expressed
 * here. For a PROTECTION guard that is the safe direction: a row this admits and
 * the exact predicate would reject is merely kept, not destroyed. Anything that
 * DESTROYS on the strength of refs — the tarball reaper — must use the exact
 * TypeScript predicate, and does.
 *
 * A DISK-ONLY generation counts. The archive memory drop (archiveMemoryDrop.ts)
 * NULLs snap_refs_mem_key of an old archive and records the generation it
 * dropped from; sandbox.unarchive then restores the rootfs and cold-boots it
 * (hasDiskOnlyImmutableResumeRefs). Without this arm the drop would turn every
 * such row without a backup or tarball into "not restorable" — exactly the
 * input every destroying path filters on — while its disk is intact in the CAS.
 * The arm tests snap_refs_mem_dropped_gen IS NOT NULL before comparing it: a bare
 * NULL = … is NULL, and NOT RESTORABLE of a NULL is NULL too, which would quietly
 * spare rows that are not restorable (archiveMemoryDrop.int.test.ts pins FALSE).
 */
export function snapRefsRestorable(alias?: string) {
  if (alias !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error(`snapRefsRestorable(): bad alias ${JSON.stringify(alias)}`);
  }
  return snapRefsRestorableFrag(sql.raw(alias ? `${alias}.` : ''));
}

function snapRefsRestorableFrag(p: ReturnType<typeof sql.raw>) {
  return sql`(
       ${p}snap_refs_descriptor_key IS NOT NULL
   AND ${p}snap_refs_descriptor_key LIKE '%/resume-v2.json'
   AND ${p}snap_refs_generation IS NOT NULL
   AND ${p}snap_refs_bucket IS NOT NULL
   AND ${p}snap_refs_rootfs_key IS NOT NULL
   AND (${p}snap_refs_mem_key IS NOT NULL
        OR (${p}snap_refs_mem_dropped_gen IS NOT NULL
            AND ${p}snap_refs_mem_dropped_gen = ${p}snap_refs_generation))
   AND ${p}snap_refs_sidecar_key IS NOT NULL
   AND ${p}snap_refs_sidecar_size > 0)`;
}

/** Unaliased form, for statements with a single table in scope. */
export const RESTORABLE = restorable();

/**
 * Why a destructive site is allowed to exist.
 *
 * 'UNSAFE' is a first-class value, not an omission. Naming a path here is what
 * makes it trackable, and what stops the SEVENTH from being written silently.
 */
type Safety =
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
  /**
   * Never handed out: the service that made the sandbox gives a caller access
   * to it (a URL, an endpoint) only after it sets a marker, and the destroying
   * statement reads that marker unset, so nobody was given the box and nothing
   * in it is anyone's work. The browsers service hands a CDP URL out only after
   * ready_at is set; its proof is `ready_at IS NULL` in the statement (PROOFS in
   * destructivePaths.guard.test.ts).
   */
  | 'never-handed-out'
  /**
   * A sandbox its automation created for one job and nothing else, with backups
   * off (backup_interval_min: 0) and auto_delete_days: 1: it never holds a
   * backup a restore could use, and the sandbox layer deletes it within a day
   * regardless. What the job produced leaves through the job, not the box.
   */
  | 'single-use'
  /** Not a sandbox at all — some other table's soft delete. */
  | 'not-a-sandbox'
  /**
   * A browser's sandbox whose browser was never made ready: the browser is failed through
   * browsers/service.ts failNeverReady(), one UPDATE that requires its row's ready_at to be NULL,
   * and the sandbox is deleted only when it returned the row; or a later retry of that delete picks
   * it through failedNeverReady(), which requires failed_at set and ready_at NULL
   * (exitStep.guard.test.ts holds both to that). No client was ever handed the browser ready, so it
   * holds nothing a caller made in it.
   */
  | 'never-handed-out'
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
    why: 'the 08-01 fix itself: UPDATE … AND NOT RESTORABLE AND archive_s3_key IS NULL (a failed-start row with a '
       + 'tarball is unarchived by /start), and reports what it spared.',
  },

  // ── SAFE: the user asked ──────────────────────────────────────────────────
  'user-delete-sandbox': {
    file: 'api/sandboxes.ts', sites: 2, safety: 'user-requested',
    why: 'DELETE /v1/sandboxes/:id — the owner asking to destroy their own box is the one case that needs no proof.',
  },
  // In-process calls into DELETE /v1/sandboxes/:id: the route's tombstone above,
  // reached from code that is not the route. Each caller is its own entry, because
  // 'user-delete-sandbox' is only honest for a request the owner sent to the route.
  // Managed PI (agents/): a session's own sandboxes. The volumes (state and
  // workspace) are the session; its sandbox holds nothing they do not.
  'agents-sandbox-delete': {
    file: 'agents/provisioner.ts', sites: 1, safety: 'user-requested',
    why: 'PlatinumProvisioner.deleteSandbox, through DELETE /v1/sandboxes/:id in-process as the session\'s caller: '
       + 'DELETE /v1/sessions/:id (the owner deletes the session), or a sandbox replaced on the same volumes '
       + '(gone, broken, would not start, or out of date while stopped: ensureWorker), or a sandbox a failed create '
       + 'just made. The session\'s state and workspace live on its volumes, so no replaced sandbox holds data.',
  },
  'agents-session-delete': {
    file: 'agents/service.ts', sites: 1, safety: 'user-requested',
    why: 'DELETE /v1/sessions/:id: the owner deletes the session row (deleted_at), then its sandbox, volumes and '
       + 'journaled history.',
  },
  'api-runner-finish': {
    file: 'runners/apiRunner.ts', sites: 1, safety: 'user-requested',
    why: 'POST /v1/sandboxes/:id/runner/finish: the owner ends the runner VM it names (metadata runner=api); its cache forks '
       + 'are promoted or discarded first, then the sandbox goes through DELETE /v1/sandboxes/:id in-process as the same caller.',
  },
  'api-runner-over-cap': {
    file: 'runners/apiRunner.ts', sites: 1, safety: 'user-requested',
    why: 'inside the owner\'s own POST /v1/sandboxes { runner } request: the sandbox that request created seconds earlier put '
       + 'the org over a runner cap on the recheck, or its cache copies could not be bound to it, so it is deleted through '
       + 'DELETE /v1/sandboxes/:id as the same caller before the create answers with the refusal (and deleted: true); its id is '
       + 'never handed out as a created runner.',
  },
  'api-runner-stop': {
    file: 'runners/apiRunners.ts', sites: 1, safety: 'single-use',
    why: 'deleteApiRunner: an API runner VM (metadata runner=api) stopped by the platform, for abuse, its job time limit (abuseResponse.ts, '
       + 'apiAbuse.ts) or org suspension, through DELETE /v1/sandboxes/:id in-process as the org. The create forces '
       + 'backup_interval_min 0 (runners/apiRunner.ts planRunner), so the VM never holds a backup a restore could use; '
       + 'it also has a hard ttl_seconds lifetime. What its job produced leaves through the job, not the box.',
  },
  'sandbox-ttl-expiry': {
    file: 'sandboxTtl.ts', sites: 1, safety: 'user-requested',
    why: 'the expiry sweep: DELETE /v1/sandboxes/:id in-process for a sandbox whose owner gave it a hard lifetime at create '
       + '(ttl_seconds, #4043), admitted by the route only while expires_at is still the value the sweep read and past.',
  },
  'browser-sandbox-delete': {
    file: 'browsers/service.ts', sites: 1, safety: 'user-requested',
    why: 'deleteSandboxes: the browser\'s own sandbox, inside its owner\'s request: DELETE /v1/browsers/:id, the '
       + 'owner\'s create failing (before it hands the browser out, or after browser.ready only when the sandbox is '
       + 'already gone or failed) or finding its browser deleted meanwhile, the owner\'s retry with the same Idempotency-Key.',
  },
  'browser-lost-release': {
    file: 'browsers/service.ts', sites: 1, safety: 'user-requested',
    why: 'retryLostReleases (region leader, every 5 min): the sandbox of a browser its owner already deleted (deleted_at set, '
       + 'never failed, never pooled), still live a minute after that DELETE: an instant release whose background sandbox '
       + 'delete did not land, or a DELETE that landed during a create that then died. Deleted through deleteSandboxes, '
       + 'exactly as the DELETE would have; only rows deleted within the last day, never-ready ones only once their create '
       + 'can no longer be running (STARTING_STALE_MS).',
  },
  'browser-never-ready-sandbox': {
    file: 'browsers/service.ts', sites: 1, safety: 'never-handed-out',
    why: 'deleteNeverReadySandboxes, from the region leader\'s stale-start sweep (failStaleStarts, cleanFailedStarts): '
       + 'nobody asked. The browser row, read again in the statement, failed with ready_at IS NULL, and a create hands '
       + 'its CDP URL out only after ready_at is set. The sandbox is the one the row records, else the one tagged '
       + 'with its browser_id, which only the browsers service can set.',
  },
  'app-retire-vm': {
    file: 'apps/platform.ts', sites: 1, safety: 'user-requested',
    why: 'deleteVm, called by the deploy worker for a release that is over: replaced by the owner\'s newer deploy (after '
       + 'the drain), failed or cancelled before it served, or its app deleted by the owner; and by the runner of cron jobs for the VM of a run that is over. Never the VM the app\'s URL '
       + 'points at (apps/worker.ts giveBack). An app VM boots from its release\'s template; a deploy replaces its disk by design.',
  },
  'app-cron-vm-again': {
    file: 'apps/platform.ts', sites: 1, safety: 'single-use',
    why: 'deleteAgain, called by the runner of an app\'s cron jobs (apps/cron.ts endVm): the VM of one run, made by the runner '
       + 'for that run alone and already deleted through deleteVm. Its row says deleted and its host answered that the delete '
       + 'failed, so the host is asked again. It authors no tombstone.',
  },
  'compat-delete-sandbox': {
    file: 'compat/core/sandboxService.ts', sites: 1, safety: 'user-requested',
    why: 'the compat APIs\' delete-sandbox call, forwarded to DELETE /v1/sandboxes/:id as the caller; the owner asked.',
  },
  'compat-delete-browser': {
    file: 'compat/browsers/core/native.ts', sites: 1, safety: 'user-requested',
    why: 'the cloud-browser compat APIs\' release or delete call (Browserbase, Steel), forwarded to DELETE /v1/browsers/:id as the caller; the owner asked.',
  },
  'runner-vm-delete': {
    file: 'runners/controller.ts', sites: 1, safety: 'UNSAFE',
    why: 'deleteSandboxes in the runner controller, one site for two callers. A judged runner VM is single-use: one '
       + 'just-in-time GitHub runner the controller started for one job (runners/image.ts sandboxSpec: '
       + 'backup_interval_min 0, auto_delete_days 1), removed once its job is done or it is judged dead. sweepOrphans '
       + 'is not: it deletes any live sandbox of the org whose metadata.runner_name matches one of the org\'s runner '
       + 'rows, and runner_name is not reserved (api/sandboxes.ts stripReservedMetadata), so a sandbox the org tagged '
       + 'by hand, with backups of its own, is in reach. Reserving the key needs the controller to pass it on the '
       + 'service channel, as browser_id is (serviceMetadataOf), because its create goes through the same route. '
       + 'Tracked on #3925\'s review: UNOWNED, it needs its own runners branch.',
  },
  'runner-image-smoke-vm': {
    file: 'runners/images/pipeline.ts', sites: 1, safety: 'single-use',
    why: 'the boot check of a runner image build: a VM the pipeline started from the image seconds earlier to run '
       + 'the smoke script (backup_interval_min 0, auto_delete_days 1), deleted when the check ends.',
  },
  'user-delete-schedule': {
    file: 'sandboxSchedules.ts', sites: 1, safety: 'user-requested',
    why: 'DELETE /v1/sandboxes/:id/schedules/:scheduleId soft-deletes ONE schedule row of a sandbox the caller owns; '
       + 'no sandbox, disk or backup is touched, and a run in progress finishes.',
  },
  'browser-expired-delete': {
    file: 'browsers/expiry.ts', sites: 1, safety: 'user-requested',
    why: 'the expiry sweep deletes a browser the owner created with on_expire "delete", once it has run past max_duration_minutes. '
       + 'Proof that the owner asked: the policy is metadata.browser_lifetime on the browser\'s own recorded sandbox, which only the '
       + 'browsers service can write (browsers/lifetimeKey.ts: a caller\'s is dropped on create, fork and clone, and a copy never '
       + 'carries it). It acts only on ready, undeleted, unfailed browsers whose recorded sandbox runs past that policy, or which it '
       + 'paused itself while a delete waited on a child (that retry first takes a mark, atomically, only on a sandbox still stopped '
       + 'or archived and still pending, and the start claims refuse while it holds, so an owner\'s resume always wins or loses whole). '
       + 'It deletes through deleteBrowser, exactly as DELETE /v1/browsers/:id: the sandbox through DELETE /v1/sandboxes/:id first '
       + '(deleteSandboxes; #3925 registers that in-process call as browser-sandbox-delete), the row marked only once that answered. '
       + 'A sandbox with a live child (409 sandbox_has_children) is paused instead, memory and disk kept.',
  },
  'browser-compat-idle-end': {
    file: 'compat/browsers/idleEnd.ts', sites: 1, safety: 'user-requested',
    why: 'the compat idle sweep ends a Kernel or Anchor session left idle past the inactivity timeout its create asked for '
       + '(Kernel timeout_seconds, Anchor session.timeout.idle_timeout: in both vendors\' contracts the session is terminated then). '
       + 'Proof that the owner asked: the minutes are pt.compat.idle_end_minutes in the browser\'s own metadata, a reserved key only '
       + 'the compat layer\'s in-process create can write (api/browsers.ts refuses pt.compat. keys from any other caller), beside '
       + 'pt.compat.vendor kernel or anchor. It acts only on ready, undeleted, unfailed browsers of its own region whose sandbox has had no '
       + 'activity for that long (the auto-stop idle clock, with a fresh start\'s grace; an open CDP or live-view socket refreshes it, '
       + 'compat/browsers/heldActivity.ts), never on one a person holds (an active handoff) nor on a paused one whose profile this layer saves. '
       + 'It claims each, atomically with that condition, by taking the browser delete mark the start and resume claims refuse '
       + '(browsers/lifetimeKey.ts deletingSql), re-checks the mark, the state and the absence of activity since the claim before the profile '
       + 'save and again before the delete (any doubt gives the mark back), checks it still leads before each browser, and deletes through '
       + 'deleteBrowser, exactly as DELETE /v1/browsers/:id (the sandbox through DELETE /v1/sandboxes/:id first; a live child refuses it, the '
       + 'mark goes back and the browser is retried after 10 minutes).',
  },
  'org-erasure': {
    file: 'orgErasure.ts', sites: 2, safety: 'user-requested',
    why: 'the DPA Section 6 erasure of an org its owner deleted (org_tombstones), at least 30 days after the delete (the '
       + 'return window, a constant), only while storage.org_erasure is on (default off; dry_run reports and writes nothing '
       + 'else). The owner asked for the org to go and the contract says what then happens to its data: every sandbox of the '
       + 'org is tombstoned with sandbox.delete, its objects deleted, and its row purged once its host and bill are done. '
       + 'The tombstone is re-read before every step, so an org restored meanwhile is left alone; the builder org is never picked.',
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
  'scratch-disk-row-deleted': {
    file: 'scratchDisk.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'marks sandbox_scratch_disks rows of sandboxes already deleted as deleted (billing bookkeeping); touches no sandbox row, and a scratch disk is never saved or backed up (ptxp-v2: rebuildable data).',
  },
  'sandbox-pool-retire': {
    file: 'sandboxPool.ts', sites: 1, safety: 'never-handed-out',
    why: 'routeDeps().retire, from the region leader\'s sandbox warm-pool keeper (keepSandboxPoolsOnce): deletes a sandbox its '
       + 'org\'s pool made ahead and no create claimed (it waited past POOL_TTL_MS, its bucket or org is no longer wanted, or it '
       + 'failed or never came up). First retirePooled, one UPDATE that marks it pool_retiring only while metadata.pool is still '
       + 'true, under its row lock: the claim takes the mark off in the transaction that hands it to a caller and skips a '
       + 'retiring row, so a sandbox a create claimed is never deleted here and a retired one was never anyone\'s.',
  },
  'browser-pool-retire': {
    file: 'browsers/service.ts', sites: 1, safety: 'never-handed-out',
    why: 'retirePoolBrowser, from the region leader\'s warm-pool keeper (browsers/warmPool.ts): deletes a browser its org\'s warm pool '
       + 'made ahead and no create claimed (it waited past browsers.warm_pool_ttl_minutes, its org lost the grant or changed the '
       + 'settings its pool is keyed on, its bucket is above its size or had no claim in browsers.warm_pool_idle_minutes, its '
       + 'sandbox stopped running, or its fill did not finish), and its sandbox. The mark is one '
       + 'UPDATE that requires pool_key still set: the claim clears it in the transaction that hands the browser to a caller, and '
       + 'mints its first CDP URL only after, so a retired browser was never anyone\'s and holds nothing a caller made. A create '
       + 'that finds no host with room retires the fewest pooled browsers on one host for it the same way (api/sandboxes.ts, '
       + 'service.ts evictPooledFor).',
  },
  'browser-stranded-start': {
    file: 'browsers/service.ts', sites: 1, safety: 'never-handed-out',
    why: 'reapStrandedStarts (region leader, every 5 min) deletes the sandbox of a browser still starting 5 min after its create '
       + 'began, left by a control plane that died mid-create. Only when its guest answers held (with no exit its check recorded), '
       + 'refused or never-held, or its sandbox is already gone; a guest that says released, or held with a recorded exit, is '
       + 'marked ready instead, and a silent guest or a sandbox not running is left for the next pass. The fail mark is one guarded '
       + 'UPDATE (ready_at, failed_at and deleted_at all NULL) returning the row, and only a returned row is cleaned up and audited.',
  },
  'browser-stranded-cleanup-retry': {
    file: 'browsers/service.ts', sites: 1, safety: 'never-handed-out',
    why: 'retryStrandedCleanups (region leader, every 5 min) deletes again the sandbox of a browser that failed and was never '
       + 'made ready, when the stranded-start reaper or a failed early-answer check marked it for cleanup (sandbox metadata '
       + 'browser_cleanup) and its first delete did not land. At most 5 tries in all, counted on the sandbox by a guarded UPDATE '
       + 'before each; one audit row when it lands, one when it gives up.',
  },
  'browser-orphan-row-deleted': {
    file: 'browsers/service.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'marks browsers rows deleted whose sandbox row already says deleted (reapOrphanedBrowsers); the flagged line is the '
       + 'read of that sandbox state, used as proof. It writes no sandbox row and enqueues nothing; the browser row stays readable by id.',
  },
  'org-tombstone-upsert': {
    file: 'auth/index.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'writes org_tombstones.deleted_at; touches no sandbox row.',
  },
  'app-delete': {
    file: 'apps/remove.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE of an app; the backing sandbox is released, not tombstoned, here. A preview of a pull request also goes '
       + 'by itself (apps/previews.ts dropPreview): only the one its pull request names, and only while noPreview() says '
       + 'why, both asked in the transaction that deletes it. One audit row each.',
  },
  'git-connection-delete': {
    file: 'api/apps.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE of a git connection; touches no sandbox row.',
  },
  'apps-test-rig': {
    file: 'apps/testRig.ts', sites: 1, safety: 'never-customer-data',
    why: 'the integration tests\' stand-in for a host: it reports as ended a VM the test\'s own app already deleted (deleted_at is set). Nothing outside tests imports it.',
  },
  'volume-delete': {
    file: 'vol/service.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE /v1/volumes/:v soft-deletes a volumes row the owner named, and refuses while any mount pins it. '
       + 'The reapers of owned and TEMPORARY volumes (10 minutes after their last heartbeat) delete through it too. '
       + 'Its commits stay readable for 48 h before the block sweep may reclaim anything.',
  },
  'secret-delete': {
    file: 'api/secrets.ts', sites: 2, safety: 'not-a-sandbox',
    why: 'soft-deletes org_secrets rows. TWO sites for one deletion: org_secrets is a global '
       + 'table and the bindings are regional (db/ownership.ts), so a control plane whose '
       + 'catalogue lives elsewhere cannot erase inside the regional transaction. One site is '
       + 'the single-database path, the other the global-database half that follows the '
       + 'regional revoke.',
  },
  'agent-profile-delete': {
    file: 'agentProfiles/service.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE /v1/secrets/profiles/:ref soft-deletes an agent_profiles row the org owner/admin named. '
       + 'The secrets it points at stay, and so do the sandboxes created with it.',
  },
  'oidc-trust-delete': {
    file: 'oidc/service.ts', sites: 1, safety: 'not-a-sandbox',
    why: 'DELETE /v1/auth/oidc/trusts/:id soft-deletes an oidc_trusts row the org owner/admin named and '
       + 'revokes the short-lived API keys it minted. No sandbox, volume or backup is touched.',
  },

  // ── UNSAFE TODAY — being fixed on sibling branches ────────────────────────
  // These are the paths the 08-12 loss came out of. They are listed, not
  // excused: an entry here does NOT mean the path is safe, it means the path is
  // known and tracked. Flipping one to a safe Safety is the sibling branch's
  // job; this guard's job is to stop an unlisted EIGHTH from appearing.
  'host-reports-deleted': {
    file: 'api/hosts.ts', sites: 1, safety: 'UNSAFE',
    why: "POST /:id/commands/complete stamps deleted_at on a host-reported state='deleted'. It is accepted "
       + 'only from a sandbox.delete or sandbox.snapshot command issued for that same sandbox, from the host '
       + 'the row is placed on, so this amplifies an upstream '
       + 'decision rather than making one — but it is the write that made the 08-12 row vanish, and it '
       + 'still does not check RESTORABLE itself. Tracked on fix/no-destruction-without-proof, which MERGED as #634 on 2026-08-13 WITHOUT covering this site — it is UNOWNED and needs a new branch, not a reader who assumes the merged one handled it.',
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
    file: 'reconciler.ts', sites: 1, safety: 'restorable-checked',
    why: 'Archive failing "cannot stat" (local jaildir gone) tombstones the row ONLY when NOT RESTORABLE '
       + 'and it holds no earlier archive tarball (no complete CAS stop-snapshot, no completed S3 backup, no '
       + "archive_s3_key). With a snapshot the row converges to 'archived' (unarchive rebuilds from the refs); "
       + "with only a completed backup or a tarball it is kept as 'failed-start' without deleted_at. Prod "
       + '2026-10-11..14: all 21 rows the old unguarded branch tombstoned held a complete stop-snapshot. '
       + 'Original loop fix: #218.',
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
