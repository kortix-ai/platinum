-- QR card links (platinum.dev/cm/<id>) and their scan records. GLOBAL tables
-- (db/ownership.ts), written through dbGlobal by api/cardLinksAdmin.ts only.
-- No rows are inserted here: a migration also runs on a regional database,
-- where these tables are read-only copies filled by replication. The printed
-- cards are loaded once per lane with POST /internal/admin/card-links/import
-- (the admin panel's "import printed cards" button), which is idempotent.
-- card_link_scans stores no IP address, no User-Agent string and no cookie.
CREATE TABLE "card_link_scans" (
	"id" text PRIMARY KEY NOT NULL,
	"link_id" text NOT NULL,
	"scanned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text DEFAULT 'open' NOT NULL,
	"device" text NOT NULL,
	"city" text,
	"country" text,
	CONSTRAINT "card_link_scans_action_ck" CHECK ("card_link_scans"."action" in ('open', 'book', 'email', 'self'))
);
--> statement-breakpoint
CREATE TABLE "card_links" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"offer" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"notes" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	"scan_count" integer DEFAULT 0 NOT NULL,
	"last_scan_at" timestamp with time zone,
	"scan_window_start" timestamp with time zone,
	"scan_window_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "card_links_id_ck" CHECK ("card_links"."id" ~ '^[a-km-np-z2-9]{6}$')
);
--> statement-breakpoint
ALTER TABLE "card_link_scans" ADD CONSTRAINT "card_link_scans_link_id_card_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."card_links"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_link_scans_link_time_idx" ON "card_link_scans" USING btree ("link_id","scanned_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "card_links_created_idx" ON "card_links" USING btree ("created_at" DESC NULLS LAST);