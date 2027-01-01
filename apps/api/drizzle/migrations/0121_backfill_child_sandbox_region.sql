-- Backfill sandboxes.region for fork and clone rows.
--
-- The fork and clone inserts (api/sandboxes.ts) never set region, so every
-- child row carried NULL even after 0018 filled the legacy rows. A NULL region
-- serializes as region: null with the home apex as api_url, and the home
-- control plane, unable to prove where the box lives, answers GET and DELETE
-- with 503 region_unavailable: on prod (2026-10-04) a us-east fork could not be
-- deleted through api.platinum.dev and kept billing. The inserts now record the
-- placed host's region (childRegion); this fills the rows written before that.
--
-- Same statement as 0018, run once more on each regional database (sandboxes is
-- a regional table). Idempotent: it touches only NULLs.
UPDATE "sandboxes" s
   SET "region" = h."region"
  FROM "hosts" h
 WHERE s."host_id" = h."id"
   AND s."region" IS NULL
   AND h."region" IS NOT NULL;
