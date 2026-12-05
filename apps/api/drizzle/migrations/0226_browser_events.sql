-- Browser lifecycle events (browsers/events.ts): one row per state change the browsers service
-- decides, read back for 7 days by GET /v1/browsers/:id/events and GET /v1/browsers/events and sent
-- to the org's webhooks as browser.* events. Expand-only: a new table nothing reads yet, its
-- indexes built on zero rows, and an FK to browsers checked against an empty table.
CREATE TABLE IF NOT EXISTS "browser_events" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"browser_id" text NOT NULL,
	"seq" integer NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"sandbox_id" text,
	"region" text,
	"reason" text,
	"occurred_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_events" ADD CONSTRAINT "browser_events_browser_id_browsers_id_fk" FOREIGN KEY ("browser_id") REFERENCES "public"."browsers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_events_browser_seq_uniq" ON "browser_events" USING btree ("browser_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_events_org_time_idx" ON "browser_events" USING btree ("org_id","occurred_at","seq","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_events_browser_time_idx" ON "browser_events" USING btree ("browser_id","occurred_at","seq","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_events_occurred_idx" ON "browser_events" USING btree ("occurred_at");
