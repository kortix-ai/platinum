ALTER TABLE "hosts" ADD COLUMN "shared_volume_write_gateway_v" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "shared_volume_write_gateway_fingerprint" text;
--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_shared_volume_write_gateway_fingerprint_ck"
  CHECK (
    ("shared_volume_write_gateway_v" = 0 AND "shared_volume_write_gateway_fingerprint" IS NULL)
    OR
    ("shared_volume_write_gateway_v" > 0 AND "shared_volume_write_gateway_fingerprint" ~ '^[0-9a-f]{64}$')
  );
