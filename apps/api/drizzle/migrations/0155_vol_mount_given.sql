-- What a mount was given, kept where the start's re-point cannot erase it.
--
-- WHY. A merge applies Diff(base, side) to head, so a commit's base decides
-- what it deletes; submitCommit (vol/commits.ts givenBase) merges a mount's
-- commit against nothing newer than what the control plane knows that mount
-- was given. A start re-points the row at head before any host has it
-- (mounted_commit_id = base_commit_id = head, generation + 1), but a memory
-- resume brings the guest back on the generation and commit the snapshot
-- holds. Until its mounted report lands, the row described a head that
-- generation never saw, and its commit naming that head deleted every file
-- the head had added (the 2026-10-25 shape: stop, files-API upload, start).
--
-- prev_generation / prev_mounted_commit_id / prev_base_commit_id: the row's
-- generation, mounted and base commit as they stood when a start last moved it
-- to a new generation (only from a generation that was not itself a pending
-- re-point). A commit of that older generation is judged against these.
--
-- synced_head_seq: the newest head (by commit seq) a head read handed this
-- mount's host. A drive sync places copies of that head's files, even when it
-- runs out of budget part way and mounted_commit_id stays put; a removed copy
-- of a version that reached head after it was never the mount's to remove.
--
-- drive_log_read_seq: the newest drive change-log row a log read handed this
-- mount's host. A receiver applies other mounts' writes from the log before
-- they reach head; a removed copy of such a version is the mount's to remove
-- once the log handed it out.
ALTER TABLE "volume_mounts" ADD COLUMN "prev_generation" integer;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "prev_mounted_commit_id" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "prev_base_commit_id" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "synced_head_seq" bigint;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "drive_log_read_seq" bigint;
