-- A deleted sealed profile's id (browsers/profiles.ts deleteProfile), written in the same transaction
-- as the delete, so a browser started from the profile is still known to hold sealed state once the
-- profile is gone, in every region (browsers/sealedSandbox.ts browserSandboxSealed).
--
-- sealed_profile_tombstones is GLOBAL (db/ownership.ts), beside browser_profiles. Every read and
-- write goes through dbGlobal, so no region reads a copy and none waits on replication for it.
-- A new table: expand-only.
CREATE TABLE IF NOT EXISTS "sealed_profile_tombstones" (
	"profile_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
