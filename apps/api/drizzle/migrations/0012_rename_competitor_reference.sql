-- One-time rename of the Finance-panel benchmark config key to a
-- competitor-agnostic name. The stored value (if an operator ever overrode the
-- default reference rates) moves to the new key so the Finance panel keeps its
-- numbers with no re-entry. No-op on any DB that never overrode the old key.
-- Only renames when the new key isn't already set, so it's safe to re-run.
UPDATE "app_config"
   SET "key" = 'pricing.competitor_reference'
 WHERE "key" = 'pricing.daytona_reference'
   AND NOT EXISTS (
     SELECT 1 FROM "app_config" WHERE "key" = 'pricing.competitor_reference'
   );
