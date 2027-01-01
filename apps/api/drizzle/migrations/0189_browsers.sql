CREATE TABLE IF NOT EXISTS "browsers" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text,
	"name" text,
	"region" text,
	"idle_timeout_minutes" integer DEFAULT 0 NOT NULL,
	"idempotency_key" text,
	"actor_key" text,
	"ready_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browsers" ADD CONSTRAINT "browsers_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browsers_sandbox_id_uniq" ON "browsers" USING btree ("sandbox_id") WHERE "browsers"."sandbox_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browsers_org_actor_idem_uniq" ON "browsers" USING btree ("org_id","actor_key","idempotency_key") WHERE "browsers"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_org_created_idx" ON "browsers" USING btree ("org_id","created_at") WHERE "browsers"."deleted_at" is null;
