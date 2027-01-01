CREATE TABLE "agent_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"default_agent" text,
	"keys" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"agents" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_profiles_org_name_uniq" ON "agent_profiles" USING btree ("org_id","name") WHERE "agent_profiles"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_profiles_org_default_uniq" ON "agent_profiles" USING btree ("org_id") WHERE "agent_profiles"."is_default" and "agent_profiles"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "agent_profiles_org_idx" ON "agent_profiles" USING btree ("org_id") WHERE "agent_profiles"."deleted_at" is null;