BEGIN READ ONLY;
SET LOCAL statement_timeout = '60s';
SELECT h.public_ip, extract(epoch from c.created_at)::bigint,
       round(extract(epoch from (c.finished_at - c.picked_at))*1000)::int,
       round(extract(epoch from (c.finished_at - c.created_at))*1000)::int,
       coalesce(c.result->>'resumedFrom','?')
FROM host_commands c JOIN hosts h ON h.id = c.host_id
WHERE c.op = 'sandbox.start' AND c.status = 'done'
  AND c.created_at >= '2026-10-15 02:54+00' AND c.created_at < '2026-10-18 00:17+00'
  AND c.picked_at IS NOT NULL AND c.finished_at IS NOT NULL;
ROLLBACK;
