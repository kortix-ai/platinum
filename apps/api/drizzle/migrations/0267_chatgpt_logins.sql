CREATE TABLE "chatgpt_logins" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"secret_id" text,
	"account" jsonb,
	"error" text,
	"device_enc" jsonb,
	"poll_interval_s" integer,
	"next_poll_at" timestamp with time zone,
	"code_expires_at" timestamp with time zone,
	"refresh_enc" jsonb,
	"refresh_gen" integer DEFAULT 0 NOT NULL,
	"access_expires_at" timestamp with time zone,
	"refresh_at" timestamp with time zone,
	"refreshed_at" timestamp with time zone,
	"refresh_failures" integer DEFAULT 0 NOT NULL,
	"claim_id" text,
	"claimed_until" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chatgpt_logins" ADD CONSTRAINT "chatgpt_logins_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chatgpt_logins" ADD CONSTRAINT "chatgpt_logins_secret_id_org_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."org_secrets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chatgpt_logins_secret_uniq" ON "chatgpt_logins" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "chatgpt_logins_org_idx" ON "chatgpt_logins" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "chatgpt_logins_refresh_idx" ON "chatgpt_logins" USING btree ("refresh_at") WHERE "chatgpt_logins"."status" = 'active';