-- Browser list v2 (browsers/list.ts, browsers/cursor.ts): a stored end, a keyset cursor, typed filters.
--
-- ended_at and end_reason record how a browser ended ('deleted', 'failed', 'orphaned'), written
-- once with failed_at or deleted_at by the path that ended it; live status stays derived from the
-- sandbox. Lists show live browsers by default, and ended rows are purged after the retention
-- window (browsers/service.ts purgeEndedBrowsers). profile_id is the saved profile a browser
-- started from, for the profile_id filter; rows made before this read null.
--
-- created_at becomes millisecond precision: the cursor and the merge of several regions' pages
-- compare the created_at reads show, which is milliseconds, and a hidden microsecond would put a
-- row on both sides of a page boundary. Existing rows are truncated once below; new ones default
-- to it.
--
-- browsers is regional: each control plane runs this on its own table. Every statement is
-- expand-only for an older build: the new columns are nullable, it never reads them, and the
-- check only binds writes that set ended_at, which an older build never makes.
DROP INDEX IF EXISTS "browsers_org_created_idx";--> statement-breakpoint
ALTER TABLE "browsers" ALTER COLUMN "created_at" SET DEFAULT date_trunc('milliseconds', now());--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "end_reason" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "profile_id" text;--> statement-breakpoint
UPDATE "browsers" SET "created_at" = date_trunc('milliseconds', "created_at")
 WHERE "created_at" <> date_trunc('milliseconds', "created_at");--> statement-breakpoint
-- The ends already on record. A browser that failed and was deleted later ended when it failed.
UPDATE "browsers" SET "ended_at" = "failed_at", "end_reason" = 'failed'
 WHERE "failed_at" IS NOT NULL AND "ended_at" IS NULL;--> statement-breakpoint
-- The orphan sweep (#3903) marked its rows deleted with this last_error; any other deleted row
-- was deleted by its caller.
UPDATE "browsers" SET "ended_at" = "deleted_at",
       "end_reason" = CASE WHEN "last_error" = 'the browser sandbox was deleted outside the browsers API' THEN 'orphaned' ELSE 'deleted' END
 WHERE "deleted_at" IS NOT NULL AND "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_org_created_id_idx" ON "browsers" USING btree ("org_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_org_active_idx" ON "browsers" USING btree ("org_id","created_at","id") WHERE "browsers"."ended_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_org_profile_idx" ON "browsers" USING btree ("org_id","profile_id") WHERE "browsers"."profile_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_ended_idx" ON "browsers" USING btree ("ended_at") WHERE "browsers"."ended_at" is not null;--> statement-breakpoint
ALTER TABLE "browsers" ADD CONSTRAINT "browsers_end_ck" CHECK (("browsers"."ended_at" IS NULL) = ("browsers"."end_reason" IS NULL) AND ("browsers"."ended_at" IS NULL OR "browsers"."deleted_at" IS NOT NULL OR "browsers"."failed_at" IS NOT NULL));
