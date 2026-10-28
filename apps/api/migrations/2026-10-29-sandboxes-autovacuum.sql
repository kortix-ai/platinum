-- Vacuum sandboxes after 1% of its rows change, not the default 20%.
--
-- sandboxes takes tens of millions of updates and only ~160k rows, and on prod
-- 2026-10-28 12% of its heap pages were not all-visible. Every index-only scan
-- on it pays a heap fetch per row on such a page: claimed-ips
-- (claimedGuestIps.ts) did 3,372 heap fetches and 888 disk reads, 4.1 s, for one
-- host's IP list that takes 33 ms when the pages are all-visible. Vacuuming
-- after ~1.6k changed rows instead of ~32k keeps the visibility map current.
--
-- A reloption, so no rewrite and no index build: ALTER TABLE ... SET takes a
-- SHARE UPDATE EXCLUSIVE lock, which reads and writes never wait on. The
-- lock_timeout is for the one thing that can hold it, a running VACUUM or
-- index build. IDEMPOTENT: setting the same value again is a no-op.

BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER TABLE sandboxes SET (autovacuum_vacuum_scale_factor = 0.01);
COMMIT;
