ALTER TABLE "agent_sessions" ADD COLUMN "overrides" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "env_enc" jsonb;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "forked_from" jsonb;
-- agent_session_blobs_key_idx is built in migrations/2026-12-27-agent-session-blobs-key-index.sql: CONCURRENTLY cannot run here.
