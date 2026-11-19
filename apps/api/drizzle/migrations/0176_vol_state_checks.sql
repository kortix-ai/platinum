-- The volume state columns that had no CHECK, only a comment, get one
-- (vol/volumeMountState.ts is the same move for volume_mounts, which has had
-- its CHECK since 0111). A typo'd state was stored silently and read as
-- "neither" by every reader comparing literals.
--
--   volume_merge_jobs.state      pending | running | done | failed
--   volume_commit_intents.state  active | done | released | expired
--   volumes.state                vold: available | deleted | retired
--                                ('retired' is written by the admin retire of
--                                a legacy row but was never declared), plus
--                                the legacy drivers' vocabulary still on old
--                                rows: pending attaching attached detaching
--                                restoring deleting failed
--
-- NOT VALID: no scan, and a row from before that holds another value is left
-- as it is (an UPDATE of such a row that keeps its state would be refused, so
-- the sets include every value any writer, current or legacy, ever wrote).
-- Every new row and every state write is checked from here on. Idempotent.
DO $$ BEGIN
 ALTER TABLE "volume_commit_intents" ADD CONSTRAINT "volume_commit_intents_state_ck" CHECK ("volume_commit_intents"."state" in ('active','done','released','expired')) NOT VALID;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_merge_jobs" ADD CONSTRAINT "volume_merge_jobs_state_ck" CHECK ("volume_merge_jobs"."state" in ('pending','running','done','failed')) NOT VALID;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volumes" ADD CONSTRAINT "volumes_state_ck" CHECK ("volumes"."state" in ('pending','available','attaching','attached','detaching','restoring','deleting','deleted','failed','retired')) NOT VALID;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
