-- What dated a mount's dirty_bytes and unsaved_since (vol/hostApi.ts
-- hostVolSave, vol/commits.ts saveAfterQuery): generation * 2^32 + the
-- host's save sequence. A commit writes what it leaves unsaved as it lands;
-- a heartbeat sampled before that no longer overwrites it. Expand-only: NULL
-- is "undated", and every beat applies to it as before.
ALTER TABLE "volume_mounts" ADD COLUMN IF NOT EXISTS "dirty_seq" bigint;
