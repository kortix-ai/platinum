ALTER TABLE "sandbox_secret_bindings" ADD COLUMN "fallback_for" text;--> statement-breakpoint
ALTER TABLE "sandbox_secret_bindings" ADD COLUMN "fallback_rank" integer;--> statement-breakpoint
ALTER TABLE "sandbox_secret_bindings" ADD COLUMN "exhausted_until" timestamp with time zone;