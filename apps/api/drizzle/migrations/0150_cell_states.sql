CREATE TABLE IF NOT EXISTS "cell_states" (
	"sandbox_id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"ok" boolean NOT NULL,
	"error" text,
	"state" jsonb,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cell_states_host_idx" ON "cell_states" USING btree ("host_id");