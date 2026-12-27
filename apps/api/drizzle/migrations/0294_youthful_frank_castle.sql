ALTER TABLE "agent_sessions" ADD COLUMN "overrides" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "env_enc" jsonb;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "forked_from" jsonb;--> statement-breakpoint
CREATE INDEX "agent_session_blobs_key_idx" ON "agent_session_blobs" USING btree ("storage_key");