-- PROMO CLAIM (expand-only): credit that expires, one offer per person, printed
-- codes. billing_promotions: credit_ttl_seconds (NULL = never expires, what every
-- existing campaign keeps), claim_group (campaigns sharing one are ONE offer per
-- person), is_public (a printed code the claim page may look up unsigned).
-- billing_promotion_redemptions: mailbox_key (folded, hashed verified mailbox),
-- claim_group (copied for the group uniques), expires_at/expired_at/expired_micros.
-- The uniques and the expiry index are built CONCURRENTLY in the hand lane:
-- migrations/2026-11-05-promo-claim-indexes.sql.
ALTER TABLE "billing_promotion_redemptions" ADD COLUMN IF NOT EXISTS "mailbox_key" text;--> statement-breakpoint
ALTER TABLE "billing_promotion_redemptions" ADD COLUMN IF NOT EXISTS "claim_group" text;--> statement-breakpoint
ALTER TABLE "billing_promotion_redemptions" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_promotion_redemptions" ADD COLUMN IF NOT EXISTS "expired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_promotion_redemptions" ADD COLUMN IF NOT EXISTS "expired_micros" bigint;--> statement-breakpoint
ALTER TABLE "billing_promotions" ADD COLUMN IF NOT EXISTS "credit_ttl_seconds" integer;--> statement-breakpoint
ALTER TABLE "billing_promotions" ADD COLUMN IF NOT EXISTS "claim_group" text;--> statement-breakpoint
ALTER TABLE "billing_promotions" ADD COLUMN IF NOT EXISTS "is_public" boolean DEFAULT false NOT NULL;