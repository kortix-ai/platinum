-- Delegated sandbox keys (POST /v1/sandboxes/:id/keys, sandboxKeys.ts): the sandbox a minted key is
-- confined to, and the key that minted it. Expand-only: both null for every existing key, and a
-- nullable column with no default is a catalog-only ADD COLUMN.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "sandbox_id" text;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "parent_key_id" text;
