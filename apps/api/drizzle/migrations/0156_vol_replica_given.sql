-- What a node replica was given, and which mount generation made a commit.
--
-- WHY. A merge applies Diff(base, side) to head, so a commit's base decides
-- what it deletes. 0155 holds a mount's commit to what the control plane
-- knows that mount was given (vol/commits.ts givenBase, givenRemovedCopies).
-- A node replica (volume_node_replicas, vnr_) commits under its replica id
-- with no volume_mounts row, so its commit was still taken at the base it
-- named: a replica opened at B whose commit named a newer head H was a fast
-- commit of a tree without H's files (the 2026-10-25 shape on node share).
--
-- volume_node_replicas.open_commit_id: the commit the replica's current
-- epoch was opened at (volume.replica.open's payload), written with the
-- epoch at dispatch, before the host has it. A reopen replaces it.
--
-- volume_node_replicas.synced_head_seq / drive_log_read_seq: as on
-- volume_mounts (0155), for the replica's current epoch: the newest head a
-- head read handed its host, and the newest change-log row a log read or a
-- sequencer push handed it. A reopen clears both.
--
-- volume_commits.generation: the mount generation (a replica's epoch) that
-- made a mount's commit. A replica's own earlier commit counts as given only
-- when its current epoch made it; one of an earlier epoch may hold files the
-- current epoch never had. NULL for every commit before this migration and
-- for commits that no mount made.
ALTER TABLE "volume_node_replicas" ADD COLUMN "open_commit_id" text;--> statement-breakpoint
ALTER TABLE "volume_node_replicas" ADD COLUMN "synced_head_seq" bigint;--> statement-breakpoint
ALTER TABLE "volume_node_replicas" ADD COLUMN "drive_log_read_seq" bigint;--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN "generation" integer;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "prev_synced_head_seq" bigint;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "prev_drive_log_read_seq" bigint;
