-- Hot pause (limits.org_overrides[org].hotPause, flags.hot_pause; apps/api/src/hotPause.ts).
--
-- sandboxes.hot_paused_until: the end of a stopped box's hot pause window, while its VM is still paused in
-- place on its host (hosts/host-agent hot_pause.go) holding that host's capacity. Written only by the host's
-- completion of a hot pause, cleared when the host reports the pause ended or the box runs again. NULL for
-- every existing row and every other sandbox: a nullable column with no default is a catalog-only ADD.
-- Expand-only. One table per migration (0283 is the reservations' column): a migration runs in one
-- transaction, and holding one table's lock while waiting for the other's could deadlock with a writer that
-- takes them in the other order.
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "hot_paused_until" timestamp with time zone;
