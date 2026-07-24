-- Partial expression index: "template ID from LIVE producing commands"
-- (provider-migration hardening, DB + indexes, 2026-07-23).
--
-- The reconciler build reapers (reconcileWedgedTemplateBuilds host-loss,
-- reconcileStalledTemplateBuilds, and the §3.15 wedge-guard's NOT-EXISTS) all
-- join/exist-check host_commands on (payload->>'templateId') for a LIVE
-- (pending/in_progress) artifact-PRODUCING op every 10s cycle. Without an index
-- that matches the exact predicate, each pass sequential-scans the full
-- host_commands history (a hot, never-audited queue table that only its TTL
-- purge trims) — the "10s reconciliation scan over full host-command history"
-- the hardening spec calls out.
--
-- This partial index is tiny (only LIVE producing rows — a handful at any moment,
-- vs the whole finished-command history) and its predicate is exactly the reapers'
-- WHERE, so the planner can satisfy the template lookup from the index alone.
-- The producing-op list is the centralized allow-list from apps/api/src/buildOps.ts
-- (kept in sync by hand here — SQL can't import it): build_from_{image,spec,context,
-- git} + patch, and DELIBERATELY excludes template.build_cancel (destroys, never
-- produces) and template.snapshot (separate lifecycle).
--
-- CONCURRENTLY + IF NOT EXISTS + hand-dir (apps/api/migrations, applied by psql
-- OUTSIDE any transaction), NOT the drizzle dir: host_commands is a HOT_TABLE
-- (lint-migrations.ts R1) — a plain in-transaction CREATE INDEX would take a
-- SHARE lock for the whole build and block every dispatch mid-deploy. Applied
-- AFTER db:migrate, BEFORE the deploy that ships the reapers (order in
-- .github/workflows/tests.yml + the deploy: drizzle first, then this dir).
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_live_build_tpl_idx
  ON host_commands ((payload->>'templateId'))
  WHERE status IN ('pending', 'in_progress')
    AND op IN (
      'template.build_from_image',
      'template.build_from_spec',
      'template.build_from_context',
      'template.build_from_git',
      'template.patch'
    );
