-- admin_usage_hourly.gpu_seconds: the GPU-seconds of the hour, priced or not, for the usage chart
-- (GET /v1/billing/usage?series=, apps/api/src/billing.ts getOrgUsageSeries). NULL = the hour was built before this
-- column and is not rebuilt; such rows leave with the table's 90 days. No new rows. A nullable column with no default
-- is a catalog-only ADD. Expand-only.
ALTER TABLE "admin_usage_hourly" ADD COLUMN IF NOT EXISTS "gpu_seconds" double precision;
