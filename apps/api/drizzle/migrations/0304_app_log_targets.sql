-- Apps: where an organization wants the log lines of its apps sent, and how each box that sends them does
-- (src/apps/schema.ts). Nothing writes either yet.
--
-- Expand-only: two new tables. The foreign key to apps takes a short lock there and has no row to check.
-- Bounded: three targets an organization, by the slot check and its unique index; one row of state for a target and
-- box, written over, that goes two days after it was last written.
CREATE TABLE IF NOT EXISTS "app_log_target_state" (
	"target_id" text NOT NULL,
	"box" text NOT NULL,
	"org_id" text NOT NULL,
	"rev" integer NOT NULL,
	"status" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"http_status" integer,
	"error" text,
	"sent_at" timestamp with time zone,
	"sent_lines" bigint DEFAULT 0 NOT NULL,
	"sent_bytes" bigint DEFAULT 0 NOT NULL,
	"dropped_lines" bigint DEFAULT 0 NOT NULL,
	"waiting_bytes" bigint DEFAULT 0 NOT NULL,
	"oldest_at" timestamp with time zone,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_log_target_state_target_id_box_pk" PRIMARY KEY("target_id","box")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "app_log_targets" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"slot" integer NOT NULL,
	"app_id" text,
	"format" text NOT NULL,
	"host" text NOT NULL,
	"header_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"secret_enc" jsonb NOT NULL,
	"rev" integer DEFAULT 1 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_log_targets_slot_check" CHECK ("app_log_targets"."slot" between 1 and 3),
	CONSTRAINT "app_log_targets_format_check" CHECK ("app_log_targets"."format" in ('otlp', 'jsonl'))
);
--> statement-breakpoint
ALTER TABLE "app_log_targets" ADD CONSTRAINT "app_log_targets_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_log_targets_slot_uniq" ON "app_log_targets" USING btree ("org_id","slot");