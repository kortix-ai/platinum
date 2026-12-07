-- An organization's own Web Bot Auth signing keys (browsers/signingKeys.ts), and the key a
-- browser signs with (browsers/webBotAuth.ts).
--
-- browser_signing_keys is GLOBAL (db/ownership.ts): an org's keys sign for its browsers in any
-- region and its directory is served from any region. Every read and write goes through
-- dbGlobal, so no region waits on replication for it; add it to the pt_global publication as
-- for browser_profiles (docs/multi-region-db.md). The private key is only ever stored sealed
-- (secrets.ts AES-256-GCM, AAD naming the org and the key).
--
-- browsers is regional. Its two new columns are nullable with no default: a catalog-only ADD
-- COLUMN, null (the platform key, or no signing) for every existing browser. Expand-only.
--
-- Numbered 0219 behind #3899 (0217) and #3912 (0218): merge after both, or renumber.
CREATE TABLE IF NOT EXISTS "browser_signing_keys" (
	"org_id" text NOT NULL,
	"kid" text NOT NULL,
	"name" text,
	"x" text NOT NULL,
	"private_key_enc" jsonb NOT NULL,
	"source" text NOT NULL,
	"signature_agent" text NOT NULL,
	"agent_type" text NOT NULL,
	"directory_id" text NOT NULL,
	"lineage" text NOT NULL,
	"replaces" text,
	"replaced_by" text,
	"retires_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_signing_keys_org_id_kid_pk" PRIMARY KEY("org_id","kid")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_signing_keys" ADD CONSTRAINT "browser_signing_keys_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_signing_keys_directory_idx" ON "browser_signing_keys" USING btree ("directory_id");--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "web_bot_auth_key_id" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "web_bot_auth_key_lineage" text;
