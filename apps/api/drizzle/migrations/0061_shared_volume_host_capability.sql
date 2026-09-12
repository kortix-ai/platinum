-- Shared Volume scheduling must distinguish a capable host configured for the
-- exact CP object namespace from an old, rolled-back, or differently configured
-- host. Dedicated scalar columns can fall on an absent heartbeat; metadata's
-- merge semantics cannot safely represent capability removal.
ALTER TABLE "hosts" ADD COLUMN "shared_volume_v" integer DEFAULT 0 NOT NULL;
ALTER TABLE "hosts" ADD COLUMN "shared_volume_config_fingerprint" text;

ALTER TABLE "hosts" ADD CONSTRAINT "hosts_shared_volume_v_nonnegative_ck"
  CHECK ("shared_volume_v" >= 0);
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_shared_volume_config_fingerprint_ck"
  CHECK (
    "shared_volume_config_fingerprint" IS NULL
    OR "shared_volume_config_fingerprint" ~ '^[0-9a-f]{64}$'
  );
