-- What a commit's uploaded bytes count, whole, for blocks still on their way to S3, while the writing host may replace
-- it with what storing them really uploaded (vol/fastack.ts settledSql, volSettleUploads). Null: the whole count stays.
--
-- Expand-only. Nullable with no default, so the ADD is catalog-only, and code from before this migration keeps working.
ALTER TABLE "volume_pending_commits" ADD COLUMN IF NOT EXISTS "provisional_bytes" bigint;
