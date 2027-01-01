-- A volume's own history retention (vol/retention.ts parseRetention): {"mode":"never_expire"} (with an
-- optional max_stored_bytes) keeps every commit, {"mode":"window","days":D,"keep_last":K} replaces the
-- default numbers. Expand-only: NULL, the default policy, for every existing row, and a nullable column
-- with no default is a catalog-only ADD COLUMN.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "retention" jsonb;--> statement-breakpoint
-- The setting a retention visit applied, on the volume's mark (vol/gc.ts retainVolume): a never_expire
-- mark lets the next visit skip the commit table. NULL for every existing mark, which the next visit
-- of a never_expire volume treats as not yet applied. Catalog-only, as above.
ALTER TABLE "volume_retention_marks" ADD COLUMN IF NOT EXISTS "retention" jsonb;
