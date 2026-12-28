-- Apps: whether the owner left the port to the Dockerfile (src/apps/expose.ts).
--
-- Expand-only. A constant default, so the ADD is catalog-only, and code from
-- before this migration keeps working: every app there is has the port it was given.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "port_auto" boolean DEFAULT false NOT NULL;
