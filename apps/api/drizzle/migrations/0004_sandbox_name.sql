-- Optional per-sandbox display name (Daytona-style "Name"). Nullable; the
-- dashboard falls back to the id when absent.
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "name" text;--> statement-breakpoint
-- One live name per org. Partial (deleted_at IS NULL) so a name frees up once
-- its sandbox is destroyed; NULL names are unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS "sandboxes_org_name_uniq" ON "sandboxes" USING btree ("org_id","name") WHERE "sandboxes"."deleted_at" is null and "sandboxes"."name" is not null;
