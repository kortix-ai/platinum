-- Optional mounts: a mount a create or attach marked required: false never
-- fails its request (vol/optionalMounts.ts). Prod 2026-11-01: one drive
-- folder's sub_path derivation failed, and every create that mounted it
-- answered 503.
--
-- volume_mounts.required     false = the caller accepts the mount may be absent.
-- volume_mounts.error_code   machine code of the mount's last failure.
-- volume_mounts.error_detail extra fields of that failure (bytes, max_bytes, head).
-- volume_mounts.retry_at     set while the control plane holds the mount (no
--                            host has a device for it) and retries it.
-- volume_mounts.attempts     retries taken so far (the backoff exponent).
--
-- Expand-only: every column is nullable or has a default, and a CP that does
-- not read them sees every mount required, as before. The retry index is in
-- the hand lane (migrations/2026-11-01-volume-mounts-retry-index.sql).
ALTER TABLE "volume_mounts" ADD COLUMN "required" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "error_code" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "error_detail" jsonb;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;
