ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "access_mode" text DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "access_secret_enc" jsonb;
