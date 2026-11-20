-- The record a format 2 commit's writer leaves of the blocks it stored
-- recipes for (vol/sweepIncremental.ts, vol/recipeWrites.ts). Expand only: a
-- new table nothing reads until the incremental sweep runs; no column of an
-- existing table changes.
CREATE TABLE IF NOT EXISTS "volume_recipe_writes" (
	"commit_id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"blocks" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_recipe_writes_created_idx" ON "volume_recipe_writes" USING btree ("created_at");
