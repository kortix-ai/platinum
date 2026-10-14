-- Covering partial index for claimedGuestIps() — an index-only scan for the
-- per-host guest-IP bitmap the host edge polls.
--
-- claimedGuestIps() (src/claimedGuestIps.ts) answers POST
-- /internal/hosts/:id/claimed-ips on every host-agent poll with
--
--     SELECT DISTINCT internal_ip FROM sandboxes
--      WHERE host_id = $1 AND internal_ip IS NOT NULL AND deleted_at IS NULL
--        AND state IN (<guest-ip-claiming states>)
--
-- sbx_host_state_idx(host_id, state) matches the WHERE, but internal_ip is not
-- in it, so the planner Bitmap-Heap-Scanned ~11,880 heap blocks per host per
-- poll to read the address off each row (prod 2026-10-14: ~15.5k rows ->
-- 6.3k distinct IPs, 12.5k shared buffers / ~100 MB touched per call). With a
-- host agent per host polling on a loop, that heap I/O is a steady contributor
-- to the disk saturation of the shared request pool that inflates
-- sandbox.create's pre-commit pickup time.
--
-- Adding internal_ip as the trailing key, with the claiming-state set and the
-- NOT-NULL / NOT-deleted filters baked into the partial predicate, lets the
-- whole query run as an INDEX-ONLY SCAN: no heap. HypoPG on prod (read-only):
-- Bitmap Heap Scan cost 8991 (11,880 heap blocks) -> Index Only Scan cost
-- 464.86 (0 heap blocks); estimated index size ~3.9 MB.
--
-- RESULT-IDENTICAL, DROPS NO RESERVATION. This changes the access path only —
-- every row the query counted before, it counts now (archived rows included,
-- which is deliberate: an archived box resumes onto the IP baked into its memory
-- image, so its claim must stand — see GUEST_IP_CLAIMING_STATES). It is NOT the
-- archived-IP retention TTL; that needs the late-unarchive re-address pairing and
-- is proposed separately for human review. This PR only makes the existing,
-- unchanged scan cheap.
--
-- The partial `state IN (...)` list MUST equal GUEST_IP_CLAIMING_STATES
-- (src/guestIpPlacement.ts). If a claiming state is added there without being
-- added here, the predicate no longer implies the query and the planner silently
-- falls back to the heap scan. sandboxes.claimed-ip-index.test.ts fails if they
-- drift.
--
-- Lives in apps/api/migrations/ (hand lane, psql outside any transaction)
-- because sandboxes is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY is
-- illegal inside the transactional drizzle migrator (25001). IDEMPOTENT +
-- expand-only; safe to re-run.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later `IF NOT EXISTS` silently skips. Before/after
-- deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   -- if sandboxes_host_claimed_ip_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_host_claimed_ip_idx;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_host_claimed_ip_idx
    ON sandboxes (host_id, internal_ip)
 WHERE deleted_at IS NULL AND internal_ip IS NOT NULL
   AND state IN ('running', 'starting', 'resuming', 'restoring', 'stopping',
                 'migrating', 'stopped', 'failed-start', 'archived');
