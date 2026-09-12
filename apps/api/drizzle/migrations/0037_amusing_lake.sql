ALTER TABLE "sandbox_secret_bindings" ADD COLUMN "header_name" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "secrets_leased_epoch" bigint DEFAULT 0 NOT NULL;