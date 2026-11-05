-- Profile pictures move to object storage when PT_S3_* is configured: the row
-- keeps the content type, the bucket and the object key, and `data` is null.
-- Installs without a bucket keep writing `data` as before.
-- Expand-only: existing rows are untouched and still served from `data`.
ALTER TABLE "bauth_user_avatar" ALTER COLUMN "data" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bauth_user_avatar" ADD COLUMN IF NOT EXISTS "s3_key" text;--> statement-breakpoint
ALTER TABLE "bauth_user_avatar" ADD COLUMN IF NOT EXISTS "s3_bucket" text;
