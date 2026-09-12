CREATE TABLE IF NOT EXISTS "org_secret_versions" (
	"secret_id" text NOT NULL,
	"gen" integer NOT NULL,
	"value_enc" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"retired_at" timestamp with time zone,
	CONSTRAINT "org_secret_versions_pkey" PRIMARY KEY("secret_id","gen")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "org_secrets" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"current_gen" integer DEFAULT 1 NOT NULL,
	"allow" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"headers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"on_echo" text DEFAULT 'block' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"last_used_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandbox_secret_bindings" (
	"id" text PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"org_id" text NOT NULL,
	"secret_id" text NOT NULL,
	"env_name" text NOT NULL,
	"placeholder" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "sandbox_secret_bindings_placeholder_key" UNIQUE("placeholder")
);
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_pubkey" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_kid" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_state" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_trusted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "secret_policy_v" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "secrets_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "org_secret_versions" ADD CONSTRAINT "org_secret_versions_secret_id_org_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."org_secrets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "org_secrets" ADD CONSTRAINT "org_secrets_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandbox_secret_bindings" ADD CONSTRAINT "sandbox_secret_bindings_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandbox_secret_bindings" ADD CONSTRAINT "sandbox_secret_bindings_secret_id_org_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."org_secrets"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "org_secrets_org_name_uniq" ON "org_secrets" USING btree ("org_id","name") WHERE "org_secrets"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "org_secrets_org_idx" ON "org_secrets" USING btree ("org_id") WHERE "org_secrets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sandbox_secret_bindings_sandbox_env_uniq" ON "sandbox_secret_bindings" USING btree ("sandbox_id","env_name") WHERE "sandbox_secret_bindings"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_secret_bindings_secret_idx" ON "sandbox_secret_bindings" USING btree ("secret_id") WHERE "sandbox_secret_bindings"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_secret_bindings_sandbox_idx" ON "sandbox_secret_bindings" USING btree ("sandbox_id") WHERE "sandbox_secret_bindings"."revoked_at" is null;