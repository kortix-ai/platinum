CREATE TABLE IF NOT EXISTS "volume_chunk_copy" (
	"id" integer PRIMARY KEY NOT NULL,
	"next_page" bigint DEFAULT 0 NOT NULL,
	"copied" bigint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "volume_chunk_copy_one_row_ck" CHECK ("volume_chunk_copy"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_chunk_refs" (
	"org_id" text NOT NULL,
	"sha" "bytea" NOT NULL,
	"pack_sha" "bytea" NOT NULL,
	"frame_off" bigint NOT NULL,
	"frame_stored" integer NOT NULL,
	"frame_raw" integer NOT NULL,
	"frame_at" integer NOT NULL,
	"raw_len" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_chunk_refs_org_id_sha_pk" PRIMARY KEY("org_id","sha"),
	CONSTRAINT "volume_chunk_refs_sha_len_ck" CHECK (octet_length("volume_chunk_refs"."sha") = 32 and octet_length("volume_chunk_refs"."pack_sha") = 32)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_chunk_refs_pack_idx" ON "volume_chunk_refs" USING btree ("org_id","pack_sha");