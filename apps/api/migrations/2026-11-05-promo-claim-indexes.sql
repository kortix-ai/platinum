-- PROMO CLAIM: one offer per person, and the expiry sweep's queue.
--
-- Companion to drizzle/migrations/0174_promo_claim.sql (the columns). Built
-- CONCURRENTLY here because billing_promotion_redemptions already exists
-- (lint-migrations R1/R5). Unique INDEXES, not constraints: a 23505 from either
-- is the same to redeemPromotion, and an index can be built without a write lock.
--
--   *_mailbox_uniq        a second account on the same inbox (a+1@, a.b@ at
--                         Gmail, folded by credits.ts mailboxHash) is the same person
--   *_group_*_uniq        campaigns sharing a claim_group are one offer: the
--                         roll-up and flyer codes give one person $100, not $200
--   *_expiry_due_idx      promotionExpiry.ts reads only credit due to expire
--
-- NULLs are distinct in a unique index, so a NULL claim_group or mailbox_key
-- (every row before this change, every system redemption) binds nothing.
-- redeemPromotion refuses (billing_not_ready) until the four uniques are valid.
--
-- Each build first drops an INVALID copy an interrupted build left behind;
-- IF NOT EXISTS would otherwise skip it forever (lint-migrations R4).

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_promo_redemption_mailbox_uniq')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS billing_promo_redemption_mailbox_uniq
    ON billing_promotion_redemptions (promotion_id, mailbox_key);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_promo_group_user_uniq')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS billing_promo_group_user_uniq
    ON billing_promotion_redemptions (claim_group, actor_user_id);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_promo_group_org_uniq')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS billing_promo_group_org_uniq
    ON billing_promotion_redemptions (claim_group, org_id);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_promo_group_mailbox_uniq')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS billing_promo_group_mailbox_uniq
    ON billing_promotion_redemptions (claim_group, mailbox_key);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_promo_redemption_expiry_due_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_promo_redemption_expiry_due_idx
    ON billing_promotion_redemptions (expires_at)
 WHERE expires_at IS NOT NULL AND expired_at IS NULL;
