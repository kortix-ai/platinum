-- Bind each Shared Volume to the non-secret object namespace identity that
-- owned it at creation. NULL preserves Local Volume rows and makes legacy
-- Shared rows fail closed instead of silently remapping data after config drift.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "storage_config_fingerprint" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'volumes_storage_config_fingerprint_ck'
       AND conrelid = 'volumes'::regclass
  ) THEN
    ALTER TABLE "volumes" ADD CONSTRAINT "volumes_storage_config_fingerprint_ck"
      CHECK (
        "storage_config_fingerprint" IS NULL
        OR "storage_config_fingerprint" ~ '^[0-9a-f]{64}$'
      );
  END IF;
END $$;
