CREATE TABLE "runner_incident_updates" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"incident_id" bigint NOT NULL,
	"t" bigint NOT NULL,
	"status" text NOT NULL,
	"body" text NOT NULL,
	"author" text
);
--> statement-breakpoint
CREATE TABLE "runner_incidents" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"impact" text NOT NULL,
	"components" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text,
	"started_at" bigint NOT NULL,
	"resolved_at" bigint,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "runner_incidents_status_check" CHECK ("runner_incidents"."status" IN ('investigating', 'identified', 'monitoring', 'resolved')),
	CONSTRAINT "runner_incidents_impact_check" CHECK ("runner_incidents"."impact" IN ('none', 'minor', 'major', 'critical'))
);
--> statement-breakpoint
CREATE TABLE "runner_test_cases" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo" text NOT NULL,
	"repo_id" bigint,
	"test_key" text NOT NULL,
	"suite" text NOT NULL,
	"name" text NOT NULL,
	"file" text,
	"first_seen" bigint NOT NULL,
	"last_seen" bigint NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"fails" integer DEFAULT 0 NOT NULL,
	"skips" integer DEFAULT 0 NOT NULL,
	"flakes" integer DEFAULT 0 NOT NULL,
	"last_status" text NOT NULL,
	"last_failure_at" bigint,
	"last_message" text,
	"last_flake_at" bigint,
	"flaky_score" double precision DEFAULT 0 NOT NULL,
	"score_at" bigint DEFAULT 0 NOT NULL,
	"quarantined_at" bigint,
	"quarantined_by" text
);
--> statement-breakpoint
CREATE TABLE "runner_test_results" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"case_id" bigint NOT NULL,
	"upload_id" bigint NOT NULL,
	"repo" text NOT NULL,
	"repo_id" bigint,
	"sha" text,
	"status" text NOT NULL,
	"duration_ms" integer,
	"flaky" boolean DEFAULT false NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"message" text,
	"t" bigint NOT NULL,
	CONSTRAINT "runner_test_results_status_check" CHECK ("runner_test_results"."status" IN ('passed', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "runner_test_settings" (
	"org_id" text PRIMARY KEY NOT NULL,
	"collect" boolean DEFAULT true NOT NULL,
	"flaky_threshold" double precision DEFAULT 2 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_test_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"runner_name" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"uploads" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_test_uploads" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo" text NOT NULL,
	"repo_id" bigint,
	"branch" text,
	"sha" text,
	"workflow" text,
	"job_name" text,
	"job_id" bigint,
	"run_id" bigint,
	"run_attempt" integer DEFAULT 1 NOT NULL,
	"runner_name" text NOT NULL,
	"filename" text,
	"format" text NOT NULL,
	"sha256" text NOT NULL,
	"bytes" integer NOT NULL,
	"tests" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"flaky" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runner_incident_updates" ADD CONSTRAINT "runner_incident_updates_incident_id_runner_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."runner_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_cases" ADD CONSTRAINT "runner_test_cases_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_cases" ADD CONSTRAINT "runner_test_cases_quarantined_by_bauth_user_id_fk" FOREIGN KEY ("quarantined_by") REFERENCES "public"."bauth_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_results" ADD CONSTRAINT "runner_test_results_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_results" ADD CONSTRAINT "runner_test_results_case_id_runner_test_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."runner_test_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_results" ADD CONSTRAINT "runner_test_results_upload_id_runner_test_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."runner_test_uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_settings" ADD CONSTRAINT "runner_test_settings_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_tokens" ADD CONSTRAINT "runner_test_tokens_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_test_uploads" ADD CONSTRAINT "runner_test_uploads_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_incident_updates_incident_idx" ON "runner_incident_updates" USING btree ("incident_id","t");--> statement-breakpoint
CREATE INDEX "runner_incidents_started_idx" ON "runner_incidents" USING btree ("started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_incidents_open_idx" ON "runner_incidents" USING btree ("resolved_at") WHERE resolved_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_test_cases_org_repo_key_idx" ON "runner_test_cases" USING btree ("org_id","repo","test_key");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_test_cases_org_repo_id_key_idx" ON "runner_test_cases" USING btree ("org_id","repo_id","test_key") WHERE repo_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runner_test_cases_org_seen_idx" ON "runner_test_cases" USING btree ("org_id","last_seen" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_test_results_case_t_idx" ON "runner_test_results" USING btree ("org_id","case_id","t" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_test_results_org_t_idx" ON "runner_test_results" USING btree ("org_id","t" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_test_results_sha_idx" ON "runner_test_results" USING btree ("org_id","repo","sha","case_id","t" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_test_results_upload_idx" ON "runner_test_results" USING btree ("upload_id");--> statement-breakpoint
CREATE INDEX "runner_test_tokens_org_runner_idx" ON "runner_test_tokens" USING btree ("org_id","runner_name");--> statement-breakpoint
CREATE INDEX "runner_test_tokens_expires_idx" ON "runner_test_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_test_uploads_org_runner_sha_idx" ON "runner_test_uploads" USING btree ("org_id","runner_name","sha256");--> statement-breakpoint
CREATE INDEX "runner_test_uploads_org_created_idx" ON "runner_test_uploads" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_test_uploads_org_runner_idx" ON "runner_test_uploads" USING btree ("org_id","runner_name");