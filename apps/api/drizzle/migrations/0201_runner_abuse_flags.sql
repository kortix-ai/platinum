CREATE TABLE "runner_abuse_flags" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"repo" text NOT NULL,
	"label" text NOT NULL,
	"job_id" bigint,
	"kind" text NOT NULL,
	"detail" text NOT NULL,
	"flagged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" text,
	"resolution" text
);
--> statement-breakpoint
ALTER TABLE "runner_abuse_flags" ADD CONSTRAINT "runner_abuse_flags_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_abuse_flags_sandbox_kind_idx" ON "runner_abuse_flags" USING btree ("sandbox_id","kind");--> statement-breakpoint
CREATE INDEX "runner_abuse_flags_flagged_idx" ON "runner_abuse_flags" USING btree ("flagged_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runner_abuse_flags_org_idx" ON "runner_abuse_flags" USING btree ("org_id","flagged_at" DESC NULLS LAST);