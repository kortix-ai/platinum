-- An organization's Chrome extensions (browsers/extensions.ts), and the extensions a browser
-- was created with.
--
-- browser_extensions is GLOBAL (db/ownership.ts): an org's extensions are attached to its
-- browsers in any region. Every read and write goes through dbGlobal; add it to the pt_global
-- publication as for browser_profiles (docs/multi-region-db.md). `bundle` holds the extension's
-- normalized files, gzipped (at most 40 MiB unpacked, 10 MiB uploaded).
--
-- browsers is regional. Its new column is nullable with no default: a catalog-only ADD COLUMN,
-- null (no extensions) for every existing browser. Expand-only.
CREATE TABLE IF NOT EXISTS "browser_extensions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"description" text,
	"chrome_id" text NOT NULL,
	"permissions" jsonb NOT NULL,
	"host_permissions" jsonb NOT NULL,
	"allowed_permissions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"content_script_worlds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"bundle" bytea NOT NULL,
	"size_bytes" integer NOT NULL,
	"unpacked_bytes" integer NOT NULL,
	"files" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "extensions" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_extensions" ADD CONSTRAINT "browser_extensions_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_extensions_org_created_idx" ON "browser_extensions" USING btree ("org_id","created_at");
