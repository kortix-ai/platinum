CREATE TABLE IF NOT EXISTS "volume_chunks" (
	"org_id" text NOT NULL,
	"sha" text NOT NULL,
	"state" text NOT NULL,
	"owner" text NOT NULL,
	"raw_len" integer NOT NULL,
	"pack_sha" text,
	"frame_off" bigint,
	"frame_stored" integer,
	"frame_raw" integer,
	"frame_at" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_chunks_org_id_sha_pk" PRIMARY KEY("org_id","sha"),
	CONSTRAINT "volume_chunks_state_ck" CHECK ("volume_chunks"."state" in ('pending','stored'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_chunks_pack_idx" ON "volume_chunks" USING btree ("org_id","pack_sha") WHERE "volume_chunks"."pack_sha" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_chunks_pending_idx" ON "volume_chunks" USING btree ("updated_at") WHERE "volume_chunks"."state" = 'pending';