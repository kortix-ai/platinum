-- Apps: the name a release's command has in its VM while it runs, so that another control plane can go on waiting
-- for it (src/apps/worker.ts).
--
-- Expand-only. Nullable with no default, so the ADD is catalog-only, and code from before this migration keeps
-- working. One short value a release, and releases are bounded (worker.ts keepDeployments).
ALTER TABLE "app_deployments" ADD COLUMN IF NOT EXISTS "release_process" text;
