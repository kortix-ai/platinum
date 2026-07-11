-- API keys — optional expiration. ADDITIVE: one nullable column, no changes to
-- existing rows (NULL = never expires, the prior behaviour). Enforced in
-- authenticate() (an expired key 401s) and surfaced in the create/list routes.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;
