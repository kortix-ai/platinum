-- Who a volume commit was written for, and why (vol/validate.ts parseOnBehalfOf, parseMessage):
-- the on_behalf_of {kind, id, label} and message a files-API write, upload or restore may name,
-- added to author_kind/author_id. volume_commit_intents holds an upload plan's pair until its
-- commit lands. Expand-only: null for every existing row, and a nullable column with no default
-- is a catalog-only ADD COLUMN.
ALTER TABLE "volume_commit_intents" ADD COLUMN IF NOT EXISTS "on_behalf_of" jsonb;--> statement-breakpoint
ALTER TABLE "volume_commit_intents" ADD COLUMN IF NOT EXISTS "message" text;--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN IF NOT EXISTS "on_behalf_of" jsonb;--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN IF NOT EXISTS "message" text;
