CREATE TABLE IF NOT EXISTS "auth_invalidations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"cache_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_invalidations_created_at_idx" ON "auth_invalidations" USING btree ("created_at");