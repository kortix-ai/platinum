-- Reflink/CoW support probe + auto-rootfs-sizing capability flags, dedicated
-- columns (not metadata) — same rationale as proxy_reachable
-- (0002_host_proxy_reachable.sql): the heartbeat handler REPLACES
-- hosts.metadata wholesale roughly every 5s (see /heartbeat's
-- `upd.metadata = md` write in api/hosts.ts), so any capability flag stored
-- inside metadata gets clobbered on the very next beat unless every writer
-- painstakingly re-merges it. A dedicated column sidesteps that class of bug.
--
-- reflink_supported: tri-state (NULL = UNKNOWN / not yet probed by this
-- host-agent version, never coerced to false). true = the host's data-root
-- filesystem supports copy-on-write reflinks (cp --reflink=auto is a real
-- fast path, not a silent full copy); false = probed and NOT supported.
-- reflink_probe_error carries the probe's failure detail when known (e.g.
-- an errno-ish string) — advisory free text, never parsed by the CP.
--
-- auto_rootfs_sizing: tri-state, same discipline. true = this host-agent can
-- auto-size a template's rootfs from actual on-disk usage rather than
-- trusting the caller-declared size_mb. NULL/false hosts keep the existing
-- declared-size behaviour.
--
-- REPORT-ONLY / INERT: nothing reads either column for scheduling or build
-- routing yet — see api/templates.ts pickHealthyBuildHost's
-- PT_ROUTE_AUTOSIZE-gated predicate (defaulted OFF: zero hosts report this
-- capability today, so a fail-closed gate would be a total build outage).
-- Populated only when the host-agent's heartbeat/register body includes the
-- corresponding field; absent stays NULL (UNKNOWN), never coerced to false.
--
-- templates.rootfs_size_bytes: dedicated column for the measured on-disk
-- rootfs size (bytes) once a build reports it. NULL = unknown/not yet
-- reported. Also inert today — see the ratify guard in
-- POST /:id/commands/complete (api/hosts.ts) that never null-overwrites a
-- previously-recorded size on a later failed re-ratify (e.g. a failed CAS
-- upload).
--
-- IF NOT EXISTS so a partial apply / re-run is safe (matches 0002, 0023).
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "reflink_supported" boolean;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "reflink_probe_error" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "auto_rootfs_sizing" boolean;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "rootfs_size_bytes" bigint;
