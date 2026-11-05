-- A mount's bounded RPO, overridden by an operator (vol/mounts.ts
-- mountPolicy; admin PUT /internal/admin/vol/mounts/:id/rpo): seconds, -1 off,
-- NULL the configured target. Applied live by the host (volume.rpo) and kept
-- for the mount's next open. prod 2026-11-05: relaxing main2's /work RPO
-- needed a box restart. Expand-only: NULL keeps every mount as it was.
ALTER TABLE "volume_mounts" ADD COLUMN IF NOT EXISTS "rpo_target_override_s" integer;
