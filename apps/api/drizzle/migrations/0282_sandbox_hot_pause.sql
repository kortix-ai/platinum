-- Hot pause (limits.org_overrides[org].hotPause, flags.hot_pause; apps/api/src/hotPause.ts).
--
-- sandboxes.hot_paused_until: the end of a stopped box's hot pause window, while its VM is still paused in
-- place on its host (hosts/host-agent hot_pause.go) holding that host's capacity. Written only by the host's
-- completion of a hot pause, cleared when the host reports the pause ended or the box runs again.
-- host_recent_reservations.sandbox_id: the box a hot pause's capacity hold keeps booked, so the end of that
-- pause takes its hold away; NULL for every placement's reservation.
-- Both NULL for every existing row: nullable columns with no default are catalog-only ADDs. Expand-only.
ALTER TABLE "host_recent_reservations" ADD COLUMN IF NOT EXISTS "sandbox_id" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "hot_paused_until" timestamp with time zone;
