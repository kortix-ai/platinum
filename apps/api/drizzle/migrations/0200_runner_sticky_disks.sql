CREATE TABLE "runner_sticky_disks" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo" text NOT NULL,
	"key" text NOT NULL,
	"volume_id" text,
	"generation" integer DEFAULT 0 NOT NULL,
	"committed_at" timestamp with time zone,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_sticky_leases" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"disk_id" text,
	"repo" text NOT NULL,
	"key" text NOT NULL,
	"volume_id" text,
	"base_generation" integer NOT NULL,
	"runner_name" text NOT NULL,
	"sandbox_id" text,
	"job_id" bigint,
	"conclusion" text,
	"state" text NOT NULL,
	"reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runner_repos" ADD COLUMN "sticky_disk" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_repos" ADD COLUMN "debug_hold_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_vms" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runner_sticky_disks" ADD CONSTRAINT "runner_sticky_disks_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD CONSTRAINT "runner_sticky_leases_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD CONSTRAINT "runner_sticky_leases_disk_id_runner_sticky_disks_id_fk" FOREIGN KEY ("disk_id") REFERENCES "public"."runner_sticky_disks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_sticky_disks_org_repo_key_idx" ON "runner_sticky_disks" USING btree ("org_id","repo","key");--> statement-breakpoint
CREATE INDEX "runner_sticky_leases_org_created_idx" ON "runner_sticky_leases" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_sticky_leases_open_idx" ON "runner_sticky_leases" USING btree ("state") WHERE state IN ('forking', 'leased', 'discarding');--> statement-breakpoint
CREATE INDEX "runner_sticky_leases_runner_name_idx" ON "runner_sticky_leases" USING btree ("runner_name");