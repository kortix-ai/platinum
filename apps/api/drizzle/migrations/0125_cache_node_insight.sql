CREATE TABLE IF NOT EXISTS "cache_node_insight" (
	"node_id" text PRIMARY KEY NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"profile" jsonb NOT NULL,
	"prev_profile" jsonb,
	"sample" jsonb NOT NULL,
	"l1" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dead" jsonb,
	"dead_checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cache_node_insight" ADD CONSTRAINT "cache_node_insight_node_id_cache_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."cache_nodes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
