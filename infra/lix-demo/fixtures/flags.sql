-- Feature configuration for the demo organization.
--
-- The EXPERIMENTAL Lix backend is gated three ways, and all three must be true
-- (apps/api/src/config.ts lixVolumesEnabled):
--   1. flags.volumes_enabled
--   2. flags.lix_volumes_enabled
--   3. limits.org_overrides[<orgId>].lixVolumes === true
-- A valid PT_LIX_* backend configuration is the fourth term, and it comes from
-- the environment, not from this table.
--
-- The control plane re-reads app_config on a 20 s timer, so a write here takes
-- up to one refresh interval to take effect. seed.sh waits for it rather than
-- assuming it.
--
-- psql -v org_id=… -f fixtures/flags.sql
\set ON_ERROR_STOP on

INSERT INTO app_config (key, value, updated_by) VALUES
  ('flags.volumes_enabled',      'true'::jsonb, 'lix-demo'),
  ('flags.lix_volumes_enabled',  'true'::jsonb, 'lix-demo')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'lix-demo';

-- The grant plus a small Shared Volume allowance: the default free-tier
-- allowance is 0 GiB, and a Lix volume is admitted through the same
-- sharedVolumeLimits() ceilings as any other Shared Volume. These numbers are a
-- demo allowance, not a recommendation.
--
-- Merged into any existing overrides rather than replacing the map.
INSERT INTO app_config (key, value, updated_by)
VALUES ('limits.org_overrides',
        jsonb_build_object(:'org_id'::text, jsonb_build_object(
          'lixVolumes', true,
          'sharedVolumeMaxCount', 5,
          'sharedVolumeMaxSizeGiB', 5,
          'sharedVolumeMaxTotalGiB', 10)),
        'lix-demo')
ON CONFLICT (key) DO UPDATE
  SET value = COALESCE(app_config.value, '{}'::jsonb)
              || jsonb_build_object(
                   :'org_id'::text,
                   COALESCE(app_config.value -> :'org_id'::text, '{}'::jsonb) || jsonb_build_object(
                     'lixVolumes', true,
                     'sharedVolumeMaxCount', 5,
                     'sharedVolumeMaxSizeGiB', 5,
                     'sharedVolumeMaxTotalGiB', 10)
                 ),
      updated_at = now(), updated_by = 'lix-demo';
