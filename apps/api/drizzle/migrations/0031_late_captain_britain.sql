-- Preflight, inside the migration so it cannot be skipped or forgotten.
--
-- This constraint rejects data the previous behaviour explicitly allowed: one
-- user redeeming the same promotion across several orgs. Where that happened,
-- ADD CONSTRAINT fails with a raw duplicate-key error naming one arbitrary pair,
-- which gives an operator nothing to act on. Raise something actionable instead.
--
-- Deliberately does NOT delete anything. Which redemption to keep, and whether
-- the credit already granted for the others is clawed back, is a business
-- decision, not a migration's to make.
DO $$
DECLARE dup_pairs int;
BEGIN
  SELECT count(*) INTO dup_pairs FROM (
    SELECT 1 FROM billing_promotion_redemptions
     WHERE actor_user_id IS NOT NULL
     GROUP BY promotion_id, actor_user_id
    HAVING count(*) > 1
  ) d;
  IF dup_pairs > 0 THEN
    RAISE EXCEPTION USING
      MESSAGE = format('billing_promo_redemption_user: %s (promotion, user) pair(s) already hold more than one redemption, so this constraint cannot be created. Nothing has been changed.', dup_pairs),
      HINT    = 'Review with: SELECT promotion_id, actor_user_id, count(*), array_agg(id) FROM billing_promotion_redemptions WHERE actor_user_id IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1; then decide which redemption to keep and whether the extra credit is reversed, before re-running.';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "billing_promotion_redemptions" ADD CONSTRAINT "billing_promo_redemption_user" UNIQUE("promotion_id","actor_user_id");
