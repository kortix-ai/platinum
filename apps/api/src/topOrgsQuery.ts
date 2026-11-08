// GET /internal/admin/top-orgs.json, the admin panel's orgs · activity table.
//
// Per-org activity and storage attribution. The byte columns are deliberately
// LOGICAL/source sizes: CAS chunks are shared across templates and hosts, so
// summing them must never be presented as physically reclaimable disk.
//
// Every part reads an index, because prod's heap is the cost here: `sandboxes`
// is 405 MB for 274k rows, 75% of them deleted, and most of it is not in cache.
// Prod 2026-11-07: this query as two scans of every row, plus a NOT EXISTS per
// template, took 11-12 s on a good run and passed the 30 s statement timeout on
// a bad one (4 of 7 calls). The admin panel then showed a raw 503.
//
//   live              Under a thousand rows that are not archived, as two index
//                     ranges. `state != 'archived'` is not one: the planner read
//                     all 70k live rows from the heap to keep 917 (32,386 disk
//                     reads against 16).
//   archived          Index-only on sandboxes_billable_cover_idx, which carries
//                     disk_gb: 69k rows, 1 s cold.
//   created           Index-only on sandboxes_created_org_idx. created_1h and
//                     created_24h count deleted rows, so the partial
//                     sandboxes_created_idx cannot answer them.
//   template_activity NOT EXISTS reads sandboxes_live_template_idx, which holds
//                     live rows only. Through sbx_template_id_idx it fetched
//                     every deleted child from the heap: 878 templates, 33,318
//                     disk reads, 20.4 s.
//   region_breakdown  The running rows, an index range.
//
//   new_orgs          Orgs with a member, signed up in the last 48 hours. Someone
//                     who claimed credit and has not started a sandbox yet is
//                     what an admin looks for during an event.
//
// An org with nothing to show has no row: every source here is a live, recent or
// ready row. An archived org (org_tombstones) shows only while it still holds
// sandboxes, which is the case you would come here to chase.
import { sql } from 'drizzle-orm';

export function topOrgsQuery() {
  return sql`
      WITH live AS (
        SELECT x.org_id,
               COUNT(*) FILTER (WHERE x.state = 'running')      ::int AS running,
               COUNT(*) FILTER (WHERE x.state = 'stopped')      ::int AS stopped,
               COUNT(*) FILTER (WHERE x.state = 'failed-start') ::int AS failed,
               COALESCE(SUM(x.ram_mb) FILTER (WHERE x.state = 'running'), 0)::bigint AS ram_mb_live,
               COALESCE(SUM(x.cpu)    FILTER (WHERE x.state = 'running'), 0)::bigint AS cpu_live,
               COALESCE(SUM(x.disk_gb), 0)::bigint AS disk_gb,
               COALESCE(SUM(
                 COALESCE(x.snap_refs_rootfs_size, 0) +
                 COALESCE(x.snap_refs_mem_size, 0)
               ), 0)::bigint AS snapshot_manifest_bytes
          FROM (
            SELECT s.org_id, s.state, s.ram_mb, s.cpu, s.disk_gb, s.snap_refs_rootfs_size, s.snap_refs_mem_size
              FROM sandboxes s
             WHERE s.deleted_at IS NULL AND s.state < 'archived'
            UNION ALL
            SELECT s.org_id, s.state, s.ram_mb, s.cpu, s.disk_gb, s.snap_refs_rootfs_size, s.snap_refs_mem_size
              FROM sandboxes s
             WHERE s.deleted_at IS NULL AND s.state > 'archived'
          ) x
         WHERE x.org_id != 'org_pool_warm_internal'
         GROUP BY x.org_id
      ), archived AS (
        SELECT s.org_id,
               COUNT(*)::int AS archived,
               COALESCE(SUM(s.disk_gb), 0)::bigint AS disk_gb
          FROM sandboxes s
         WHERE s.deleted_at IS NULL
           AND s.state = 'archived'
           AND (s.metadata->>'pool') IS DISTINCT FROM 'true'
           AND s.org_id != 'org_pool_warm_internal'
         GROUP BY s.org_id
      ), created AS (
        SELECT s.org_id,
               COUNT(*) FILTER (WHERE s.created_at > NOW() - INTERVAL '1 hour')::int AS created_1h,
               COUNT(*)::int AS created_24h
          FROM sandboxes s
         WHERE s.created_at > NOW() - INTERVAL '24 hours'
           AND s.org_id != 'org_pool_warm_internal'
         GROUP BY s.org_id
      ), template_activity AS (
        SELECT t.org_id,
               COUNT(*)::int AS ready_templates,
               COALESCE(SUM(t.total_size_bytes), 0)::bigint AS ready_template_source_bytes,
               COUNT(*) FILTER (
                 WHERE COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
               )::int AS inactive_ready_templates_7d,
               COUNT(*) FILTER (
                 WHERE COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '30 days'
               )::int AS inactive_ready_templates_30d,
               COUNT(*) FILTER (WHERE t.last_used_at IS NULL)::int AS never_used_ready_templates,
               COUNT(*) FILTER (
                 WHERE COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
                   AND NOT EXISTS (
                     SELECT 1 FROM sandboxes ref
                      WHERE ref.template_id = t.id AND ref.deleted_at IS NULL
                   )
               )::int AS safe_inactive_ready_templates_7d,
               COALESCE(SUM(t.total_size_bytes) FILTER (
                 WHERE COALESCE(t.last_used_at, t.created_at) < NOW() - INTERVAL '7 days'
                   AND NOT EXISTS (
                     SELECT 1 FROM sandboxes ref
                      WHERE ref.template_id = t.id AND ref.deleted_at IS NULL
                   )
               ), 0)::bigint AS safe_inactive_ready_template_source_bytes
          FROM templates t
         WHERE t.state = 'ready'
           AND t.org_id IS NOT NULL
           AND t.org_id != 'org_pool_warm_internal'
         GROUP BY t.org_id
      ), region_breakdown AS (
        -- Per-org running sandboxes split by the raw datacenter they're placed
        -- on. The handler folds DC -> public region for display. A region with
        -- zero running sandboxes is noise in the per-org strip, so it has no row.
        SELECT ra.org_id,
               jsonb_agg(
                 jsonb_build_object('region', ra.region, 'running', ra.running, 'cpu', ra.cpu, 'ram', ra.ram)
                 ORDER BY ra.running DESC
               ) AS regions
          FROM (
            SELECT s.org_id,
                   COALESCE(s.region, 'unknown') AS region,
                   COUNT(*)::int AS running,
                   COALESCE(SUM(s.cpu), 0)::bigint AS cpu,
                   COALESCE(SUM(s.ram_mb), 0)::bigint AS ram
              FROM sandboxes s
             WHERE s.deleted_at IS NULL
               AND s.state = 'running'
               AND s.org_id != 'org_pool_warm_internal'
             GROUP BY s.org_id, COALESCE(s.region, 'unknown')
          ) ra
         GROUP BY ra.org_id
      ), new_orgs AS (
        SELECT o.id AS org_id
          FROM bauth_organization o
         WHERE o.created_at > NOW() - INTERVAL '48 hours'
           AND EXISTS (SELECT 1 FROM bauth_member m WHERE m.organization_id = o.id)
      ), orgs AS (
        SELECT org_id FROM live
        UNION SELECT org_id FROM archived
        UNION SELECT org_id FROM created
        UNION SELECT org_id FROM template_activity
        UNION SELECT org_id FROM new_orgs
      )
      SELECT g.org_id AS org_id,
             o.name AS org_name,
             o.slug AS org_slug,
             COALESCE(l.running, 0)::int AS running,
             COALESCE(l.stopped, 0)::int AS stopped,
             COALESCE(a.archived, 0)::int AS archived,
             COALESCE(l.failed, 0)::int AS failed,
             COALESCE(c.created_1h, 0)::int AS created_1h,
             COALESCE(c.created_24h, 0)::int AS created_24h,
             COALESCE(l.ram_mb_live, 0)::bigint AS ram_mb_live,
             COALESCE(l.cpu_live, 0)::bigint AS cpu_live,
             (COALESCE(l.disk_gb, 0) + COALESCE(a.disk_gb, 0))::bigint AS logical_disk_gb,
             COALESCE(l.snapshot_manifest_bytes, 0)::bigint AS snapshot_manifest_bytes,
             COALESCE(t.ready_templates, 0)::int AS ready_templates,
             COALESCE(t.ready_template_source_bytes, 0)::bigint AS ready_template_source_bytes,
             COALESCE(t.inactive_ready_templates_7d, 0)::int AS inactive_ready_templates_7d,
             COALESCE(t.inactive_ready_templates_30d, 0)::int AS inactive_ready_templates_30d,
             COALESCE(t.never_used_ready_templates, 0)::int AS never_used_ready_templates,
             COALESCE(t.safe_inactive_ready_templates_7d, 0)::int AS safe_inactive_ready_templates_7d,
             COALESCE(t.safe_inactive_ready_template_source_bytes, 0)::bigint AS safe_inactive_ready_template_source_bytes,
             COALESCE(r.regions, '[]'::jsonb) AS regions
        FROM orgs g
   LEFT JOIN live l ON l.org_id = g.org_id
   LEFT JOIN archived a ON a.org_id = g.org_id
   LEFT JOIN created c ON c.org_id = g.org_id
   LEFT JOIN template_activity t ON t.org_id = g.org_id
        -- LEFT so an org whose row was deleted still shows its activity (with a
        -- null name) instead of vanishing from the very view you'd use to chase
        -- a capacity spike.
   LEFT JOIN bauth_organization o ON o.id = g.org_id
   LEFT JOIN region_breakdown r ON r.org_id = g.org_id
       WHERE l.org_id IS NOT NULL
          OR a.org_id IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM org_tombstones tomb WHERE tomb.org_id = g.org_id)
       ORDER BY running DESC, created_24h DESC, ready_template_source_bytes DESC, o.created_at DESC NULLS LAST
       LIMIT 100
    `;
}
