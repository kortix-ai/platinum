-- OIDC trusts (oidc/service.ts): which CI identity tokens may be exchanged at
-- POST /v1/auth/oidc/exchange for a short-lived API key of an organization,
-- and the api_keys column that ties each minted key to its trust.
--
-- oidc_trusts is GLOBAL (db/ownership.ts) beside api_keys: every read and write
-- goes through dbGlobal; add it to the pt_global publication as for
-- browser_signing_keys (docs/multi-region-db.md).
--
-- api_keys.oidc_trust_id is nullable with no default: a catalog-only ADD COLUMN,
-- null for every existing key. Its partial index (only OIDC keys) is built
-- CONCURRENTLY by migrations/2026-12-04-api-keys-oidc-trust-index.sql.
-- Expand-only.
CREATE TABLE IF NOT EXISTS "oidc_trusts" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"issuer" text NOT NULL,
	"audience" text NOT NULL,
	"subject_pattern" text NOT NULL,
	"claims" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scopes" jsonb NOT NULL,
	"ttl_seconds" integer NOT NULL,
	"name" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "oidc_trust_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "oidc_trusts" ADD CONSTRAINT "oidc_trusts_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_trusts_issuer_idx" ON "oidc_trusts" USING btree ("issuer");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_trusts_org_idx" ON "oidc_trusts" USING btree ("org_id");
