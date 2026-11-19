-- CP->host :18048 address the hostHealth probe fell back to when the private path
-- failed ('public'), NULL otherwise. prod us-east 2026-11-19: the CP's private NIC
-- lost its address and every RPC dialled only internal_ip. Nullable, no default:
-- a metadata-only ALTER, no table rewrite.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "proxy_via" text;
