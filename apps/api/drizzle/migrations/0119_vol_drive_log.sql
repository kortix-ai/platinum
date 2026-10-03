-- The drive change log (vol/driveLog.ts): per-file changes a writable drive
-- mount appends after its commit is durable, applied by the other mounts ahead
-- of the block merge. Expand-only: a new table nothing reads before this deploy.
CREATE TABLE IF NOT EXISTS "volume_drive_log" (
	"volume_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"op_id" text NOT NULL,
	"path" text NOT NULL,
	"op" text NOT NULL,
	"commit_id" text NOT NULL,
	"image_sha" text NOT NULL,
	"index_sha" text NOT NULL,
	"commit_size_bytes" bigint DEFAULT 0 NOT NULL,
	"vid" text DEFAULT '' NOT NULL,
	"base_vid" text DEFAULT '' NOT NULL,
	"file_size" bigint DEFAULT 0 NOT NULL,
	"src_path" text DEFAULT '' NOT NULL,
	"src_base_vid" text DEFAULT '' NOT NULL,
	"mount_id" text NOT NULL,
	"contested" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_drive_log_volume_id_seq_pk" PRIMARY KEY("volume_id","seq"),
	CONSTRAINT "volume_drive_log_op_ck" CHECK ("volume_drive_log"."op" in ('put','del','mv','mkdir','rmdir'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_drive_log_op_uq" ON "volume_drive_log" USING btree ("volume_id","op_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_drive_log_path_idx" ON "volume_drive_log" USING btree ("volume_id","path","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_drive_log_src_idx" ON "volume_drive_log" USING btree ("volume_id","src_path") WHERE "volume_drive_log"."src_path" <> '';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_drive_log_created_idx" ON "volume_drive_log" USING btree ("created_at");