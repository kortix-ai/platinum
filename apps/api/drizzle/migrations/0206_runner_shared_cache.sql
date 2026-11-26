CREATE TABLE "runner_cache_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"repo_id" bigint NOT NULL,
	"owner_id" bigint NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"version" text NOT NULL,
	"state" text NOT NULL,
	"upload_id" text,
	"blob_id" text NOT NULL,
	"lease_owner" text,
	"lease_exp" bigint,
	"size" bigint,
	"trusted" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	"committed_at" bigint,
	"last_access_at" bigint,
	"run_id" text,
	"job_id" text,
	"event" text,
	"sha" text,
	"head_repo_id" bigint,
	"node" text,
	"prev_upload_id" text,
	"prev_node" text,
	"sha256" text,
	"s3_at" bigint,
	"s3_attempts" integer DEFAULT 0 NOT NULL,
	"s3_next_at" bigint,
	"s3_error" text,
	CONSTRAINT "runner_cache_entries_upload_id_unique" UNIQUE("upload_id"),
	CONSTRAINT "runner_cache_entries_blob_id_unique" UNIQUE("blob_id"),
	CONSTRAINT "runner_cache_entries_state_check" CHECK ("runner_cache_entries"."state" IN ('pending', 'committed'))
);
--> statement-breakpoint
CREATE TABLE "runner_cache_policies" (
	"org_id" text PRIMARY KEY NOT NULL,
	"retention_days" integer NOT NULL,
	"plan" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "runner_cache_policies_retention_check" CHECK ("runner_cache_policies"."retention_days" > 0)
);
--> statement-breakpoint
CREATE TABLE "runner_cache_repo_stats" (
	"org_id" text NOT NULL,
	"repo_id" bigint NOT NULL,
	"hits" bigint DEFAULT 0 NOT NULL,
	"misses" bigint DEFAULT 0 NOT NULL,
	"saves" bigint DEFAULT 0 NOT NULL,
	"write_denied" bigint DEFAULT 0 NOT NULL,
	"bytes_saved" bigint DEFAULT 0 NOT NULL,
	"bytes_restored" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "runner_cache_repo_stats_org_id_repo_id_pk" PRIMARY KEY("org_id","repo_id")
);
--> statement-breakpoint
CREATE TABLE "runner_cache_sweeps" (
	"name" text PRIMARY KEY NOT NULL,
	"node" text NOT NULL,
	"until" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runner_cache_entries" ADD CONSTRAINT "runner_cache_entries_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_cache_policies" ADD CONSTRAINT "runner_cache_policies_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_cache_repo_stats" ADD CONSTRAINT "runner_cache_repo_stats_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_cache_entries_identity_uniq" ON "runner_cache_entries" USING btree ("org_id","repo_id","scope","key","version");--> statement-breakpoint
CREATE INDEX "runner_cache_entries_org_idx" ON "runner_cache_entries" USING btree ("org_id","repo_id","committed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_cache_entries_lookup_idx" ON "runner_cache_entries" USING btree ("org_id","repo_id","scope","version","state","committed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_cache_entries_lease_idx" ON "runner_cache_entries" USING btree ("state","lease_exp");--> statement-breakpoint
CREATE INDEX "runner_cache_entries_lru_idx" ON "runner_cache_entries" USING btree ("org_id","repo_id","trusted","last_access_at");--> statement-breakpoint
CREATE INDEX "runner_cache_entries_s3_queue_idx" ON "runner_cache_entries" USING btree ("node","s3_next_at") WHERE s3_at IS NULL AND state = 'committed';