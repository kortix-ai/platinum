-- Apps: the number of the release an alert about a failed deploy is about, kept with the alert: whether a newer
-- release has gone live goes by it, and the release's own row may be pruned first (src/apps/alerts.ts).
-- Expand-only: a nullable column with no default. Alerts of the other kinds have none, so nothing is filled in.
ALTER TABLE "app_alert_events" ADD COLUMN IF NOT EXISTS "ref_seq" integer;
