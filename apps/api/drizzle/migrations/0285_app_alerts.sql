-- Apps: what the owner chose for an app's alerts, the history of the alerts that
-- fired, and since when an app has been well or in trouble (src/apps/alerts.ts).
-- Nothing writes them yet.
--
-- Expand-only: a column with a constant default and two new tables.
-- Bounded: at most 200 events an app and 30 days, one state row per app and kind.
CREATE TABLE IF NOT EXISTS "app_alert_events" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"org_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref" text,
	"value" double precision,
	"threshold" double precision,
	"detail" text,
	"fired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"notify_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"notices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"mailed_at" timestamp with time zone,
	"mails" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "app_alert_events_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "app_alert_state" (
	"app_id" text NOT NULL,
	"kind" text NOT NULL,
	"org_id" text NOT NULL,
	"state" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	CONSTRAINT "app_alert_state_app_id_kind_pk" PRIMARY KEY("app_id","kind"),
	CONSTRAINT "app_alert_state_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "alerts" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_alert_events_open_uniq" ON "app_alert_events" USING btree ("app_id","kind") WHERE "app_alert_events"."resolved_at" is null and "app_alert_events"."ref" is null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_alert_events_ref_uniq" ON "app_alert_events" USING btree ("kind","ref") WHERE "app_alert_events"."ref" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_alert_events_open_idx" ON "app_alert_events" USING btree ("app_id") WHERE "app_alert_events"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_alert_events_app_idx" ON "app_alert_events" USING btree ("app_id","fired_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_alert_events_org_mailed_idx" ON "app_alert_events" USING btree ("org_id","mailed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_alert_events_fired_idx" ON "app_alert_events" USING btree ("fired_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_alert_events_due_idx" ON "app_alert_events" USING btree ("notify_at") WHERE "app_alert_events"."notify_at" is not null;
