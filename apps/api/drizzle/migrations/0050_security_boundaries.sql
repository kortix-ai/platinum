CREATE TABLE IF NOT EXISTS "github_install_states" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"created_by" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "github_install_states" ADD CONSTRAINT "github_install_states_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "github_install_states" ADD CONSTRAINT "github_install_states_created_by_bauth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."bauth_user"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_install_states_live_idx" ON "github_install_states" USING btree ("expires_at");
--> statement-breakpoint
WITH ranked AS (
	SELECT id,
	       row_number() OVER (PARTITION BY org_id, installation_id ORDER BY created_at, id) AS position
	  FROM git_connections
	 WHERE installation_id IS NOT NULL AND deleted_at IS NULL
)
UPDATE git_connections
   SET deleted_at = now()
 WHERE id IN (SELECT id FROM ranked WHERE position > 1);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "git_connections_live_installation_uniq"
	ON "git_connections" USING btree ("org_id", "installation_id")
	WHERE "installation_id" IS NOT NULL AND "deleted_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "client_discovery_id" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "client_credentials_scopes" text[] DEFAULT '{}'::text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "backchannel_logout_uri" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "backchannel_logout_session_required" boolean;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "application_type" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "jwks" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "jwks_uri" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_client" ADD COLUMN IF NOT EXISTS "dpop_bound_access_tokens" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "authorization_code_id" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "resources" text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotation_replay_response" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "rotation_replay_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_refresh_token" ADD COLUMN IF NOT EXISTS "confirmation" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_refresh_token_authorization_code_idx"
	ON "bauth_oauth_refresh_token" USING btree ("authorization_code_id");
--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "authorization_code_id" text;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "resources" text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "revoked" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "bauth_oauth_access_token" ADD COLUMN IF NOT EXISTS "confirmation" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_access_token_authorization_code_idx"
	ON "bauth_oauth_access_token" USING btree ("authorization_code_id");
--> statement-breakpoint
ALTER TABLE "bauth_oauth_consent" ADD COLUMN IF NOT EXISTS "resources" text[];
--> statement-breakpoint
ALTER TABLE "bauth_oauth_consent" ADD COLUMN IF NOT EXISTS "requested_user_info_claims" text[];
--> statement-breakpoint
ALTER TABLE "bauth_jwks" ADD COLUMN IF NOT EXISTS "alg" text;
--> statement-breakpoint
ALTER TABLE "bauth_jwks" ADD COLUMN IF NOT EXISTS "crv" text;
--> statement-breakpoint
ALTER TABLE "bauth_account" ADD COLUMN IF NOT EXISTS "issuer" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "bauth_invitation" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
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
	"dpop_bound_access_tokens_required" boolean DEFAULT false NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"policy_version" integer DEFAULT 1 NOT NULL,
	"metadata" jsonb,
	CONSTRAINT "bauth_oauth_resource_identifier_key" UNIQUE("identifier")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_oauth_client_resource" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_oauth_client_resource" ADD CONSTRAINT "bauth_oauth_client_resource_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."bauth_oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_oauth_client_resource" ADD CONSTRAINT "bauth_oauth_client_resource_resource_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."bauth_oauth_resource"("identifier") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bauth_oauth_client_resource_uniq"
	ON "bauth_oauth_client_resource" USING btree ("client_id", "resource_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_client_resource_client_idx"
	ON "bauth_oauth_client_resource" USING btree ("client_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_oauth_client_resource_resource_idx"
	ON "bauth_oauth_client_resource" USING btree ("resource_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_oauth_client_assertion" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
