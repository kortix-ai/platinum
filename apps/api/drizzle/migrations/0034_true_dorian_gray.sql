-- Structural host binding for machine credentials.
--
-- authenticate() used to derive a host key's bound host id by regexing the
-- free-text `name` column for `^host:(.+)$`. That made a mutable display
-- label the identity that hostSelfGuard pins /internal/hosts/:id/* to.
-- The column below is written once, at mint time, by /internal/hosts/register.
--
-- Expand-only: nullable, backfilled from the legacy name shape, nothing
-- dropped. authenticate() keeps the regex as a fallback for any row this
-- backfill cannot reach (it only matches keys that already carry the
-- `host:*` scope, so an ordinary key named "host:whatever" is not adopted).
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "host_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_host_id_idx" ON "api_keys" USING btree ("host_id") WHERE "api_keys"."host_id" is not null;--> statement-breakpoint
UPDATE "api_keys"
   SET "host_id" = substring("name" from '^host:(.+)$')
 WHERE "host_id" IS NULL
   AND "name" LIKE 'host:%'
   AND ("scopes" @> '["host:*"]'::jsonb OR "scopes" @> '["host"]'::jsonb);
