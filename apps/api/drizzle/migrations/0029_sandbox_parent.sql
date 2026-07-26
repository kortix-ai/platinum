ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "parent_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_parent_id_sandboxes_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
