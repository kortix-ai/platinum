-- Browser login credentials (browsers/credentials.ts): an org's username, password and optional
-- TOTP secret for an exact set of https origins, which its browsers sign in with
-- (POST /v1/browsers/:id/login) without any CDP client seeing them.
--
-- browser_credentials is GLOBAL (db/ownership.ts): an org's credentials serve its browsers in any
-- region. Every read and write goes through dbGlobal, so no region waits on replication for it;
-- add it to the pt_global publication as for browser_signing_keys (docs/multi-region-db.md). The
-- secret fields are only ever stored sealed (secrets.ts AES-256-GCM, an AAD naming the org, the
-- credential and its origins).
--
-- browsers is regional. Its two new columns are nullable with no default: catalog-only ADD COLUMNs,
-- null for every existing browser (no credentials; a CDP access from before it was recorded, which
-- a login treats as not restricted). Expand-only.
CREATE TABLE IF NOT EXISTS "browser_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"origins" jsonb NOT NULL,
	"login_url" text,
	"secret_enc" jsonb NOT NULL,
	"has_totp" boolean DEFAULT false NOT NULL,
	"window_start" timestamp with time zone,
	"window_uses" integer DEFAULT 0 NOT NULL,
	"refusals" integer DEFAULT 0 NOT NULL,
	"login_started_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"last_outcome" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "credential_ids" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "cdp_access" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_credentials" ADD CONSTRAINT "browser_credentials_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_credentials_org_name_uniq" ON "browser_credentials" USING btree ("org_id","name");
