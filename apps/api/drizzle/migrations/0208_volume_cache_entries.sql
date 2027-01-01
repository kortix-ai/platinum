CREATE TABLE "volume_cache_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"volume_id" text,
	"source_volume_id" text,
	"source_commit_id" text,
	"region" text,
	"size_bytes" bigint NOT NULL,
	"file_count" bigint DEFAULT 0 NOT NULL,
	"ttl_seconds" integer NOT NULL,
	"hits" bigint DEFAULT 0 NOT NULL,
	"last_hit_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"evicted_at" timestamp with time zone,
	"evict_reason" text
);
--> statement-breakpoint
ALTER TABLE "volume_cache_entries" ADD CONSTRAINT "volume_cache_entries_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "volume_cache_entries_key_uq" ON "volume_cache_entries" USING btree ("org_id","namespace","key") WHERE evicted_at IS NULL;--> statement-breakpoint
CREATE INDEX "volume_cache_entries_ns_idx" ON "volume_cache_entries" USING btree ("org_id","namespace","created_at");--> statement-breakpoint
CREATE INDEX "volume_cache_entries_evicted_idx" ON "volume_cache_entries" USING btree ("evicted_at") WHERE evicted_at IS NOT NULL;