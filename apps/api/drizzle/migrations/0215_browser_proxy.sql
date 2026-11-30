-- A browser's proxy (browsers/proxy.ts): `proxy` is what reads show (server, whether it signs in,
-- the exit and geo seen at start); `proxy_enc` the upstream with its credentials, sealed. Expand-only:
-- both null for every existing browser, and a nullable column with no default is a catalog-only ADD COLUMN.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "proxy" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "proxy_enc" jsonb;
