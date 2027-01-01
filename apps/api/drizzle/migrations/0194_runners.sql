CREATE TABLE IF NOT EXISTS "runner_installations" (
	"installation_id" bigint PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"account_login" text NOT NULL,
	"account_id" bigint,
	"account_type" text DEFAULT 'Organization' NOT NULL,
	"repository_selection" text,
	"link_method" text NOT NULL,
	"linked_by" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"suspended_at" timestamp with time zone,
	"suspended_repos" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_jobs" (
	"org_id" text NOT NULL,
	"id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"repo" text NOT NULL,
	"workflow" text,
	"name" text NOT NULL,
	"label" text NOT NULL,
	"status" text NOT NULL,
	"conclusion" text,
	"html_url" text,
	"head_branch" text,
	"head_sha" text,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"runner_name" text,
	"sandbox_id" text,
	"seen_at" timestamp with time zone,
	"seen_via" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_jobs_pkey" PRIMARY KEY("org_id","id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_repos" (
	"org_id" text NOT NULL,
	"full_name" text NOT NULL,
	"repo_id" bigint,
	"owner_id" bigint,
	"owner_type" text DEFAULT 'User' NOT NULL,
	"private" boolean DEFAULT true NOT NULL,
	"default_branch" text,
	"installation_id" bigint,
	"enabled" boolean DEFAULT false NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_repos_pkey" PRIMARY KEY("org_id","full_name")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_runs" (
	"org_id" text NOT NULL,
	"id" bigint NOT NULL,
	"repo" text NOT NULL,
	"workflow" text NOT NULL,
	"run_number" integer,
	"run_attempt" integer DEFAULT 1 NOT NULL,
	"event" text,
	"title" text,
	"actor" text,
	"actor_avatar" text,
	"head_branch" text,
	"head_sha" text,
	"pr_number" integer,
	"status" text NOT NULL,
	"conclusion" text,
	"html_url" text,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_runs_pkey" PRIMARY KEY("org_id","id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_spawn_failures" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"failed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"repo" text NOT NULL,
	"label" text NOT NULL,
	"sandbox_id" text,
	"attempts" integer NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_vms" (
	"sandbox_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo" text NOT NULL,
	"label" text NOT NULL,
	"runner_name" text NOT NULL,
	"state" text NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"create_requested_at" timestamp with time zone,
	"running_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"busy_at" timestamp with time zone,
	"held_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"reason" text,
	"spawn_why" text,
	"job_id" bigint,
	"gh_runner_id" bigint,
	"pool_requested" text,
	"pool" text,
	"guest_vcpu" integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "runner_webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text,
	"job_id" bigint,
	"action" text
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_installations" ADD CONSTRAINT "runner_installations_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_installations" ADD CONSTRAINT "runner_installations_linked_by_bauth_user_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."bauth_user"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_jobs" ADD CONSTRAINT "runner_jobs_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_repos" ADD CONSTRAINT "runner_repos_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_repos" ADD CONSTRAINT "runner_repos_installation_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."runner_installations"("installation_id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_runs" ADD CONSTRAINT "runner_runs_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_spawn_failures" ADD CONSTRAINT "runner_spawn_failures_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_vms" ADD CONSTRAINT "runner_vms_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "runner_webhook_deliveries" ADD CONSTRAINT "runner_webhook_deliveries_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_installations_org_idx" ON "runner_installations" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_jobs_org_created_idx" ON "runner_jobs" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_jobs_queue_idx" ON "runner_jobs" USING btree ("org_id","repo","label","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_jobs_org_run_idx" ON "runner_jobs" USING btree ("org_id","run_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_jobs_runner_name_idx" ON "runner_jobs" USING btree ("runner_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_repos_installation_idx" ON "runner_repos" USING btree ("installation_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_runs_org_created_idx" ON "runner_runs" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_runs_org_repo_workflow_idx" ON "runner_runs" USING btree ("org_id","repo","workflow","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_spawn_failures_org_failed_idx" ON "runner_spawn_failures" USING btree ("org_id","failed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_vms_org_created_idx" ON "runner_vms" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_vms_org_repo_label_state_idx" ON "runner_vms" USING btree ("org_id","repo","label","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_webhook_deliveries_received_idx" ON "runner_webhook_deliveries" USING btree ("received_at");