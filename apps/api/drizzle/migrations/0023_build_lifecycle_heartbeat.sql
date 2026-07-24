-- Build LIVENESS heartbeat, separate from build_last_output_at (PROGRESS)
-- (provider-migration hardening, Phase 5, 2026-07-23). ADDITIVE: one nullable
-- column on templates, no changes to existing rows. The outer build supervisor
-- stamps this on EVERY /build-logs POST (including bare "still alive" heartbeats);
-- build_last_output_at only advances on defensible progress. The stall-detector
-- reads both so a chatty log goroutine can't mask a wedged child, and treats
-- non-null as the agent-capability signal that gates stall enforcement during
-- rollout. NULL until the first heartbeat; only read while state='building'.
-- IF NOT EXISTS so a partial apply / re-run is safe (matches 0020_build_progress).
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "build_last_heartbeat_at" timestamp with time zone;