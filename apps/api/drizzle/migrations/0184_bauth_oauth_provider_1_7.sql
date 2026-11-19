-- better-auth / @better-auth/oauth-provider 1.7 schema. Expand-only: three new
-- tables and nullable columns on the OAuth and JWKS tables, so the 1.6 build
-- that is still serving during the roll reads and writes these tables exactly
-- as before (it never names the new columns).
--
--   bauth_oauth_resource         protected resources (token audiences), seeded
--                                at boot from oauthProvider({ resources }).
--   bauth_oauth_client_resource  per-client resource links (unused while
--                                enforcePerClientResources is off).
--   bauth_oauth_client_assertion private_key_jwt assertion replay guard.
--
-- bauth_oauth_client is a GLOBAL table on the pt_global publication: a
-- subscriber must have its new columns before the home database publishes a
-- row carrying them. infra/deploy-bundle.sh migrates subscriber regions before
-- the home node. The other tables here are regional.
CREATE TABLE IF NOT EXISTS "bauth_oauth_client_assertion" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_oauth_resource" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"name" text NOT NULL,
	"access_token_ttl" integer,
	"refresh_token_ttl" integer,
	"signing_algorithm" text,
	"signing_key_id" text,
	"allowed_scopes" text[],
	"custom_claims" jsonb,
	"dpop_bound_access_tokens_required" boolean DEFAULT false,
	"disabled" boolean DEFAULT false,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"policy_version" integer DEFAULT 1,
	"metadata" jsonb,
	CONSTRAINT "bauth_oauth_resource_identifier_key" UNIQUE("identifier")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_oauth_client_resource" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "bauth_jwks" ADD COLUMN IF NOT EXISTS "alg" text;--> statement-breakpoint
ALTER TABLE "bauth_jwks" ADD COLUMN IF NOT EXISTS "crv" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "authorization_code_id" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "resources" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "revoked" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "confirmation" jsonb;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "client_discovery_id" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "client_credentials_scopes" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "backchannel_logout_uri" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "backchannel_logout_session_required" boolean;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "application_type" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "jwks" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "jwks_uri" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "dpop_bound_access_tokens" boolean;--> statement-breakpoint
-- 1.7 reads a client's application type from application_type, no longer from
-- the legacy type column (left in place, unread). web and native carry over
-- as they are; user-agent-based has no 1.7 equivalent and stays NULL.
UPDATE "bauth_oauth_client" SET "application_type" = "type"
 WHERE "application_type" IS NULL AND "type" IN ('web', 'native');--> statement-breakpoint
ALTER TABLE "bauth_oauth_consent" ADD COLUMN IF NOT EXISTS "resources" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_consent" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "authorization_code_id" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "resources" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotation_replay_response" text;--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotation_replay_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "confirmation" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_oauth_client_resource" ADD CONSTRAINT "bauth_oauth_client_resource_client_id_bauth_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."bauth_oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_oauth_client_resource" ADD CONSTRAINT "bauth_oauth_client_resource_resource_id_bauth_oauth_resource_identifier_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."bauth_oauth_resource"("identifier") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_client_resource_client_idx" ON "bauth_oauth_client_resource" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_client_resource_resource_idx" ON "bauth_oauth_client_resource" USING btree ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bauth_oauth_client_resource_pair_key" ON "bauth_oauth_client_resource" USING btree ("client_id","resource_id");
