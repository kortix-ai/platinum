CREATE TABLE IF NOT EXISTS "audit_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_outbox_created_idx" ON "audit_outbox" USING btree ("created_at");
