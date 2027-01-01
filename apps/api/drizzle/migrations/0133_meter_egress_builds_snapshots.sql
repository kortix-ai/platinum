CREATE TABLE IF NOT EXISTS "sandbox_egress_cursor" (
	"sandbox_id" text NOT NULL,
	"epoch" text NOT NULL,
	"host_id" text NOT NULL,
	"last_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_egress_cursor_sandbox_id_epoch_pk" PRIMARY KEY("sandbox_id","epoch")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandbox_egress_hourly" (
	"sandbox_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"settled_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_egress_hourly_sandbox_id_hour_pk" PRIMARY KEY("sandbox_id","hour")
);
--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN "billed_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "created_by" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_egress_hourly_hour_idx" ON "sandbox_egress_hourly" USING btree ("hour");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "snapshots_user_created_idx" ON "snapshots" USING btree ("created_at") WHERE "snapshots"."kind" = 'user';