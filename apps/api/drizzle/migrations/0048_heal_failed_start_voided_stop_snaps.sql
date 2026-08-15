-- The prevention lands in api/hosts.ts; this is the same fix applied backwards, to
-- the rows the bug already broke. Without it the PR is forward-only: it stops the
-- next sandbox being voided and leaves the ones already voided permanently stuck.
--
-- WHAT WENT WRONG. /commands/complete stamped stopped_at = NOW() on every terminal
-- transition, 'failed-start' included. stopped_at is the freshness fence for the
-- off-host stop-snap (refsFresh, `snap_refs_uploaded_at >= stopped_at`, in
-- api/sandboxes.ts §start and §resume, and crossHostTransferRefusal in
-- migration.ts), and nothing ever moves snap_refs_uploaded_at forward again for a
-- stopped box. So one host-side refusal marked the box's own memory image
-- permanently stale, and /start answered 503 relocation_snapshot_unavailable for
-- ever after (mustRelocate && !refsFresh).
--
-- MEASURED ON PROD, read-only, 2026-08-14 18:52:45 UTC — one instant, so these
-- figures are mutually consistent. The live counts move as boxes stop, which is
-- why the same population reads 745 in api/hosts.ts (measured earlier the same
-- day) and 746 here. The number that has not moved all day is the 6.
--   2 674  live sandboxes
--     746  stopped rows carrying S3 snapshot refs
--       6  of those read stale — every one carrying a guest-IP refusal in
--          error_message and a failed sandbox.start that finished 28-34 ms before
--          the stamp it left behind
--       5  this migration repairs
--       1  it deliberately declines (sbx_01KZEBV7A6XC0DKK6B7HR6ZFB3, below)
--
-- THE 28-34 ms NO LONGER HOLDS ON ONE OF THE SIX, and the count of 6 is now a
-- floor rather than a snapshot. Re-measured read-only 2026-08-15 01:5x UTC:
-- sbx_01KZB7DTTQEW18DR841EM6P719's stopped_at has walked 12 h 43 m forward from
-- its refusal because its owner keeps retrying and a reconciler race restamps it
-- on the way through. The witness clause is widened for exactly that reason —
-- see "EXISTS a failed guest-IP sandbox.start" below. The 5/1 split above is
-- what the widened predicate still produces, verified against prod.
--
-- THE REPAIRED VALUE IS snap_refs_uploaded_at, AND THAT CHOICE IS THE SAFETY
-- ARGUMENT. It is the LATEST timestamp that satisfies the fence, so the repair can
-- only ever under-claim freshness, never over-claim it: one microsecond later and
-- the row stays exactly as stuck as it is now, which is the correct way to be
-- wrong. It is also a recorded fact rather than a reconstruction — the stop pauses
-- the guest, and the S3 upload it kicks off finishes afterwards, so the box was
-- already stopped at the instant this column was written. The earlier, more
-- precise instant (when the guest was actually paused) is in no column of this
-- database; the last successful sandbox.stop's finished_at is only a proxy for it,
-- and on one of these six that proxy lands 5.3 s AFTER the upload. So the recorded
-- fact is used and the proxy is not.
--
-- Cost of that choice, stated because it is a real consequence and not a rounding
-- error: moving stopped_at back also moves the auto-archive clock back
-- (reconciler.ts enforceAutoArchive keys on COALESCE(stopped_at, created_at)).
-- Measured on the five: two (…HT8V and …PQNG, auto_archive_days = 2) become
-- archive-eligible immediately instead of on 2026-08-15; the other three do not
-- cross their window at all. That is benign, and it is also what would have
-- happened if the failed start had never restamped them. Archive is
-- non-destructive and reversible (tar+zstd to S3, then unarchive), all five carry
-- auto_delete_days = 0 so nothing is ever deleted, and the host-agent's own
-- unarchive path names this very recovery: "the later sandbox.start refuses rather
-- than double-allocating, and the CP can relocate from the preserved S3 snapshot"
-- (hosts/host-agent/cmd/host-agent/main.go §sandbox.unarchive).
--
-- ── WHY EACH CLAUSE IS THERE ────────────────────────────────────────────────
--
-- The predicate has to separate two populations that are identical in the
-- stopped_at / snap_refs_uploaded_at pair alone:
--
--   (a) a failed start restamped a fence over an INTACT snapshot   -> repair
--   (b) the box really did stop again and the upload never landed  -> DO NOT
--       TOUCH. Restoring those refs resurrects pre-stop memory against a newer
--       disk, which is the corruption the fence exists to prevent. A repair that
--       marks a torn snapshot fresh is far worse than a box that stays stuck.
--
-- Fleet-wide, 208 rows carry stopped_at > snap_refs_uploaded_at and the shape
-- alone does not tell (a) from (b): 188 are tombstoned (deleted_at set, gaps
-- clustered at ~29 d 23 h 58 m — the retention purge stamping stopped_at at delete
-- time), 14 are 'archived', 6 are 'stopped'. Hence, clause by clause:
--
--   state = 'stopped' AND deleted_at IS NULL
--       Excludes all 202 of those. A tombstoned row is not being started by
--       anyone, and an 'archived' row never reaches the fence — /start takes the
--       needsUnarchive branch (api/sandboxes.ts), which does not consult refsFresh
--       at all. Neither is stuck, so neither needs repairing.
--
--   the snap_refs_* columns non-null, sizes > 0
--       The refs must describe a COMPLETE snapshot. The `cleared: true` arm of
--       hosts.ts §snap-refs NULLs every pointer when a stop degrades to disk-only,
--       precisely so a stale memory image cannot be restored; nothing here may
--       put a fence back over a half-set of pointers that path took down.
--
--   error_message LIKE '%refusing to double-allocate%'
--       The literal substring isGuestIpConflict() matches (buildRetry.ts:169).
--       The refusal is issued by reclaimGuestIP/pause.go BEFORE the resume begins:
--       no VM ran, no snapshot was consumed, nothing moved. It is also what /start
--       reads back (refusedHereBefore) to force the re-placement — which is why
--       this migration deliberately does NOT clear error_message. Clearing it
--       would tidy the row and remove the evidence that drives the recovery.
--
--   EXISTS a failed guest-IP sandbox.start that finished AFTER the upload and at
--   or before stopped_at
--       Proves the stamp came FROM that refusal and not from a real stop: the box
--       has been sitting in the refusal ever since its snapshot was taken.
--
--       THIS CLAUSE WAS "within 5 s BEFORE stopped_at", and it had to be widened,
--       because a 5 s window is a claim about a clock that is still moving. The
--       original measured a lag of 28, 28, 29, 29, 30, 34 ms on all six rows — true
--       when it was written (2026-08-14 18:52 / 22:48 UTC) and no longer true of
--       the row this migration exists for. sbx_01KZB7DTTQEW18DR841EM6P719's owner
--       has been retrying every ~16 min, and its stopped_at has walked forward with
--       the retries: it now reads 2026-08-15 00:41:23.112446, which is 12 h 43 m
--       after the 11:57:43.633 refusal that actually voided it. Under the 5 s
--       window that row NO LONGER MATCHES — measured read-only on prod as the
--       SELECT form of this exact predicate, which returned 4 rows, not 5.
--
--       The restamp is not this file's failure mode, it is a SECOND door onto the
--       same bug, and hosts.ts's COALESCE does not close it. /start flips the row
--       to 'starting' and then 503s out of the relocation branch without enqueueing
--       anything; reconcileStuckTransitions (reconciler.ts, "starting w/ failed cmd
--       → failed-start") sees a 'starting' row whose latest lifecycle command is
--       that 13-hour-old FAILED start, and converges it with a raw
--       `stopped_at = NOW()`. Caught in the act in the CP journal at 00:41:23, and
--       the column agrees: .112446 carries microseconds, so it was written by
--       Postgres NOW() and not by hosts.ts's millisecond JS Date (the other five
--       rows all end in 3 digits). That prevention is NOT in this PR and is filed
--       as follow-up; it is why this clause must not depend on the gap staying
--       small.
--
--       What replaces it is a bound that cannot decay: the refusal finished after
--       snap_refs_uploaded_at (so it postdates the snapshot) and at or before
--       stopped_at (so it precedes the fence). Re-measured read-only on prod, this
--       form matches exactly 5 rows — the same 4, plus the target — and still
--       declines sbx_01KZEBV7A6XC0DKK6B7HR6ZFB3 on both of its independent
--       clauses. That is the 5-repaired / 1-declined split this file's header
--       already claims, restored rather than changed. It admits no row the 5 s
--       version would have admitted at any earlier instant, and it is not what
--       separates (a) from (b) anyway — the two NOT EXISTS clauses below are, and
--       they are untouched.
--
--   NOT EXISTS a DONE create/start/restore_from_backup/restore_clone/exec
--   finishing after the upload
--       The core safety claim: the guest has not run since this snapshot was
--       taken, so the snapshot IS its latest state. The op list is not guessed —
--       it is the subset of the 23 ops that have ever run on this fleet which can
--       put a guest into a running state. sandbox.archive and sandbox.unarchive
--       are deliberately NOT in it: main.go shows both are tar out of / tar into a
--       stopped jaildir with no CH involvement, so neither is evidence the guest
--       ran, and excluding them would decline the two boxes whose recovery the
--       unarchive path itself points at.
--
--   NOT EXISTS a DONE sandbox.stop finishing after the upload
--       Case (b), directly. No grace period, and that is deliberate — a grace
--       period here is exactly how (b) would slip through. None is needed either.
--       Re-measured read-only on prod 2026-08-14 22:48 UTC, and stated with the
--       population and the interval named, because the first version of this
--       sentence gave a range a reviewer could not re-derive from it: over the
--       FIVE repaired rows, and over the PRODUCING stop only (the last DONE
--       sandbox.stop finishing at or before the upload), that stop finished
--       19.1-130.1 s BEFORE its upload while taking just 1.118-3.144 s itself
--       (finished_at - created_at; host_commands has no started_at). Widen the
--       population and the numbers move, which is why they are pinned: over every
--       DONE stop these six boxes ever ran the fastest is 0.452 s, and fleet-wide
--       over all 1 629 DONE sandbox.stop commands still in the 7-day queue p50 is
--       1.444 s and the max 227.968 s. The clause does not rest on stops being
--       short — a 228 s stop still fits — it rests on that 19 s floor between a
--       stop finishing and its upload landing, so a stop that finishes AFTER an
--       upload is already the anomaly.
--
--   NOT EXISTS a stop_without_snapshot / prefault_ram_discarded event from ~the
--   same stop onward
--       The host telling us, in its own words, that the snapshot is not what these
--       columns claim. hostEvents.ts:45 defines stop_without_snapshot as "the stop
--       force-tore the VM down with NO snapshot: the sandbox is stopped but CANNOT
--       resume". The 10-minute lookback covers the whole producing stop and
--       everything after it; the longest stop->upload span among all six is 130 s.
--
-- ── THE ONE IT DECLINES, AND WHY ────────────────────────────────────────────
--
-- sbx_01KZEBV7A6XC0DKK6B7HR6ZFB3 was voided by exactly the same kind of failed
-- start as the other five and is NOT repaired, because its snapshot is
-- contradicted on the record. Its timeline, from host_commands and host_events:
--
--   16:41:48 -> 16:44:13      sandbox.restore_from_backup   ok, ip 10.42.2.135
--   16:44:24.616 -> :25.55    sandbox.stop  (done, 0.9 s)
--   16:44:24.662 -> 16:45:21.147  sandbox.stop  (done, 57 s)  <- duplicate
--   16:45:00 / 16:45:15       rootfs.manifest / memory.manifest written to S3
--   16:45:15.848              snap-refs POST -> snap_refs_uploaded_at
--   16:45:21.046              host_events: stop_without_snapshot — "the VM could
--                             not be paused (VMM wedged), so no snapshot could be
--                             taken"
--
-- The benign reading is that the first stop snapshotted and uploaded and the
-- duplicate then failed to pause a VM that was already gone. But hosts.ts
-- §no-stop-snapshot is also reached when "a snapshot fails and the VM cannot be
-- resumed", and that path writes an error_message which the later failed start
-- overwrote — so the evidence that would decide between the two is gone. Two
-- clauses decline it independently (its stop finished +5.299 s after the upload,
-- and the event exists), which is deliberate: one clause is an argument, two are a
-- structure. Healing this box needs a host-side check that the snapshot on disk
-- actually restores. That is not a claim SQL can make.
--
-- ── THE EVIDENCE EXPIRES, AND THAT IS WHY THIS SHIPS WITH THE FIX ───────────
--
-- host_commands is a queue with a 7-day TTL (reconciler.ts, "purged N old
-- host_commands (>7d)"); host_events is on the same horizon. Measured: the oldest
-- surviving command is 7 d 00 h old, and the six witness rows this predicate needs
-- are 3 h 52 m to 23 h 25 m old. So there are about six days of headroom on the
-- two oldest victims, after which their failed-start row is purged, the EXISTS
-- clause stops matching, and they are quietly not repaired. That failure is SAFE —
-- a declined row is a stuck row, never a corrupted one — but it is a deadline, and
-- it is the reason the repair belongs in the same PR as the prevention rather than
-- in a follow-up.
--
-- ── SCOPE AND IDEMPOTENCE ───────────────────────────────────────────────────
--
-- Not a blanket UPDATE: 5 rows of 2 674 live sandboxes. It repairs one incident
-- and is not a standing rule — the standing rule is the COALESCE in hosts.ts.
-- Idempotent by construction: it sets stopped_at = snap_refs_uploaded_at, after
-- which `stopped_at > snap_refs_uploaded_at` is false for every row it touched, so
-- a second run matches nothing. Verified on prod by substituting the repaired
-- value into the entry condition: 0 rows.
--
-- LOCKS. ROW EXCLUSIVE on `sandboxes` (any UPDATE takes one) plus row locks on the
-- 5 rows it matches. It does not conflict with SELECT, INSERT or UPDATE traffic —
-- only with another writer of those same 5 stopped rows. EXPLAIN (ANALYZE,
-- BUFFERS) of the SELECT form of this exact predicate, against real prod: Planning
-- Time 3.403 ms, Execution Time 4.016 ms. The outer scan rides sbx_host_state_idx,
-- filters 753 stopped rows down to 6, and hands only those 6 to the four
-- subqueries, which ride host_commands_sbx_idx and host_events_sbx_time_idx.
--
-- TRIGGER NOTE. pg_get_triggerdef on prod, 2026-08-14 22:48 UTC, for every
-- trigger matching trg_%sandbox%. Exactly two exist, and this statement fires
-- neither:
--   trg_record_sandbox_deletion     AFTER UPDATE OF deleted_at ON sandboxes
--                                   FOR EACH ROW WHEN (old.deleted_at IS NULL
--                                   AND new.deleted_at IS NOT NULL)
--   trg_record_sandbox_hard_delete  AFTER DELETE ON sandboxes FOR EACH ROW
-- The UPDATE below SETs stopped_at and nothing else, so it is outside the first
-- trigger's UPDATE OF column list, and it is not a DELETE. No ledger row is
-- written for what is not a deletion.
--
-- 0047's trg_refuse_sandbox_truncate was NOT in that read, because at the time
-- 0047 was on PR #660, unmerged, and the trigger did not yet exist on prod. It
-- does now: #660 merged and deployed as 26447118, and pg_get_triggerdef on prod
-- at 2026-08-15 01:4x UTC returns FOUR user triggers across the two tables —
-- the two above, plus trg_refuse_sandbox_truncate BEFORE TRUNCATE ON
-- public.sandboxes and trg_refuse_ledger_truncate BEFORE TRUNCATE ON
-- public.sandbox_deletions, both FOR EACH STATEMENT EXECUTE FUNCTION
-- refuse_truncate(). BEFORE TRUNCATE cannot be fired by an UPDATE, so the
-- statement below still fires none of the four — and that sentence is now read
-- back from prod under the same authority as the rest of this note, rather than
-- from a diff.
--
-- ── WHERE THIS SITS IN THE JOURNAL, AND WHY THE NUMBER MATTERS ──────────────
--
-- meta/_journal.json gives this entry when = 1786712921522: 0046's
-- 1786712919522 plus 2 000 ms, continuing the +1 000 run 0045 -> 0046 -> (0047).
-- Not cosmetic. drizzle reads ONE watermark before applying anything —
-- `select … order by created_at desc limit 1` — and applies an entry only if its
-- `when` is strictly greater (drizzle-orm pg-core/dialect.cjs:59-64). An entry at
-- or below the watermark is skipped with no error and exit 0.
--
-- This entry first carried 1786820400000 = 2026-08-15T19:00:00Z: 29.9 h past
-- 0046 and ~20 h past the moment it was written. drizzle-kit stamps
-- `when: +new Date()` (drizzle-kit/bin.cjs), so every migration generated in that
-- window would have sorted BELOW this one and been silently skipped on prod the
-- moment this deployed. Measured on scratch PostgreSQL 15.3 driving the real
-- src/db/migrate.ts against a ledger set to prod's max 1786712919522: with
-- when = 1786820400000 a probe migration carrying 1786747559845 never applied and
-- its ADD COLUMN never ran; with when = 1786712921522 the same probe applied. The
-- 2 s window that remains is closed and entirely in the past.
--
-- The idx gap (46 -> 48) reserved 47 for PR #660. Both orders were run:
-- #660 first -> both apply. THIS first -> prod's watermark becomes 1786712921522
-- and #660's 0047 (1786712920522) is silently skipped, trg_refuse_sandbox_truncate
-- absent afterwards. No timestamp fixes both orders — whichever lands second must
-- sort above what prod has already applied, and that is not knowable from here.
-- What is fixed is that it can no longer be SILENT: db-migrations.yml now seeds
-- the shadow ledger from the PR's base tree and asserts every journal entry
-- reached it (src/db/assert-journal-applied.ts), so the second PR goes red and
-- raises its `when` instead of shipping a no-op.
--
-- RESOLVED, and this is why the ordering above is now history rather than a
-- risk: #660 landed FIRST. Read back from prod read-only before this rebase —
-- drizzle.__drizzle_migrations holds 48 rows with max(created_at) =
-- 1786712920522, and its newest row (id 80) carries hash
-- b1d49cf1de7c920293547ca72653d633f1a3b9c6e4803bc5ce47e6286c621efe, which is
-- `shasum -a 256` of 0047_refuse_sandbox_truncate.sql — so the watermark is
-- 0047's and not merely "a row appeared". This entry's 1786712921522 is
-- strictly above it, which is the condition on dialect.cjs:64, so this
-- migration applies rather than being skipped.
UPDATE "sandboxes" AS s
   SET stopped_at = s.snap_refs_uploaded_at
 WHERE s.state = 'stopped'
   AND s.deleted_at IS NULL
   AND s.snap_refs_uploaded_at IS NOT NULL
   AND s.stopped_at > s.snap_refs_uploaded_at
   AND s.snap_refs_bucket      IS NOT NULL
   AND s.snap_refs_rootfs_key  IS NOT NULL AND s.snap_refs_rootfs_size > 0
   AND s.snap_refs_mem_key     IS NOT NULL AND s.snap_refs_mem_size    > 0
   AND s.error_message LIKE '%refusing to double-allocate%'
   AND EXISTS (
         SELECT 1 FROM "host_commands" c
          WHERE c.sandbox_id = s.id
            AND c.op = 'sandbox.start' AND c.status = 'failed'
            AND c.error_message LIKE '%refusing to double-allocate%'
            AND c.finished_at >  s.snap_refs_uploaded_at
            AND c.finished_at <= s.stopped_at)
   AND NOT EXISTS (
         SELECT 1 FROM "host_commands" c
          WHERE c.sandbox_id = s.id AND c.status = 'done'
            AND c.op IN ('sandbox.create', 'sandbox.start', 'sandbox.restore_from_backup',
                         'sandbox.restore_clone', 'sandbox.exec')
            AND c.finished_at > s.snap_refs_uploaded_at)
   AND NOT EXISTS (
         SELECT 1 FROM "host_commands" c
          WHERE c.sandbox_id = s.id AND c.op = 'sandbox.stop' AND c.status = 'done'
            AND c.finished_at > s.snap_refs_uploaded_at)
   AND NOT EXISTS (
         SELECT 1 FROM "host_events" e
          WHERE e.sandbox_id = s.id
            AND e.kind IN ('stop_without_snapshot', 'prefault_ram_discarded')
            AND e.ts >= s.snap_refs_uploaded_at - INTERVAL '10 minutes');
