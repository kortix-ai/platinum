-- Apps: the port that was given to the app because its owner set none (src/apps/expose.ts takesPort).
--
-- Expand-only, null for every app there is: each has the port it was given. Code from before this migration keeps
-- working, and a port that it sets is the owner's, though it leaves this column as it was.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "port_taken" integer;
