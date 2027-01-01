-- Apps: the deploy hook of an app (src/api/appDeployHook.ts): what the key in its address hashes to, and when it was made.
--
-- Expand-only, null for every app there is: none has one. Code from before this migration keeps working, and knows no
-- hook. At most one small value for each app, which the next hook takes the place of.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "deploy_hook" jsonb;
