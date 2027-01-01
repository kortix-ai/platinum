-- Browser mode "auto" (browsers/auto.ts).
--
-- browser_site_routes is GLOBAL (db/ownership.ts), written through dbGlobal like browser_profiles:
-- per org and host, that the host needed the residential exit (written only after a move to the exit
-- for that host worked), used until expires_at. New table: its primary key is built empty.
--
-- browsers gains one nullable column with no default (catalog-only ADD COLUMN, null = not an auto
-- browser for every existing row): the auto browser's egress state. Expand-only.
--
-- Numbered 0237 behind wave 3's 0236 (pristine), stamped after it: renumber and restamp if another lands first.
CREATE TABLE IF NOT EXISTS "browser_site_routes" (
	"org_id" text NOT NULL,
	"host" text NOT NULL,
	"egress" text NOT NULL,
	"country" text,
	"signal" text,
	"ok_count" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "browser_site_routes_org_id_host_pk" PRIMARY KEY("org_id","host")
);
--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "auto" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_site_routes" ADD CONSTRAINT "browser_site_routes_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
