CREATE TABLE IF NOT EXISTS "volume_retention_marks" (
	"volume_id" text PRIMARY KEY NOT NULL,
	"visited_at" timestamp with time zone NOT NULL,
	"next_at" timestamp with time zone NOT NULL
);
