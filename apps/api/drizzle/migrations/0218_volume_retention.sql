-- A volume's own history retention (vol/retention.ts parseRetention): {"mode":"never_expire"} (with an
-- optional max_stored_bytes) keeps every commit, {"mode":"window","days":D,"keep_last":K} replaces the
-- default numbers. Expand-only: NULL, the default policy, for every existing row, and a nullable column
-- with no default is a catalog-only ADD COLUMN.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "retention" jsonb;
