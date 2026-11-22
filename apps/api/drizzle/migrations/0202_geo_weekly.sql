CREATE TABLE "geo_weekly" (
	"week" text PRIMARY KEY NOT NULL,
	"starts_on" date NOT NULL,
	"complete" boolean NOT NULL,
	"data" jsonb NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "geo_weekly_week_ck" CHECK ("geo_weekly"."week" ~ '^[0-9]{4}-W[0-9]{2}$')
);
--> statement-breakpoint
CREATE INDEX "geo_weekly_starts_on_idx" ON "geo_weekly" USING btree ("starts_on" DESC NULLS LAST);