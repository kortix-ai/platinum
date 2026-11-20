-- Config the retired volume engines (JuiceFS, shared, local, storage nodes)
-- left behind. Nothing reads any of it: these keys are not in the registry, so
-- loadConfig skips them and the admin page never lists them, and no code reads
-- the removed limit fields (the validators accept unknown fields). Data only.
--
-- pricing.cpu_second_micros, pricing.ram_gib_second_micros and
-- pricing.storage_gb_hour_micros are code constants (BILLING_POLICY in
-- config.ts); a stored row for them is ignored.
DELETE FROM app_config WHERE key IN (
  'flags.juicefs_multi_rw_enabled', 'flags.juicefs_volumes_enabled',
  'flags.local_volume_creation_enabled', 'flags.local_volumes_enabled',
  'flags.shared_volume_creation_enabled', 'flags.shared_volume_emergency_write_lock',
  'flags.shared_volume_rw_mounts_enabled', 'flags.shared_volumes_enabled',
  'flags.shared_volume_snapshots_enabled', 'flags.storage_nodes_enabled',
  'flags.volumes_enabled', 'flags.vol_v1_enabled',
  'pricing.cpu_second_micros', 'pricing.ram_gib_second_micros', 'pricing.storage_gb_hour_micros');
--> statement-breakpoint
-- Removes the juicefs* and sharedVolume* fields from every org override and
-- tier entry, and `sandboxes` (the concurrent-sandbox cap, no longer
-- enforced). An entry left with no fields stays an empty object: a null entry
-- would fail the load validator, which drops the whole key.
UPDATE app_config c
   SET value = (
         SELECT jsonb_object_agg(e.key,
                  CASE WHEN jsonb_typeof(e.value) = 'object' THEN COALESCE((
                    SELECT jsonb_object_agg(f.key, f.value)
                      FROM jsonb_each(e.value) f
                     WHERE f.key NOT LIKE 'juicefs%'
                       AND f.key NOT LIKE 'sharedVolume%'
                       AND f.key <> 'sandboxes'), '{}'::jsonb)
                  ELSE e.value END)
           FROM jsonb_each(c.value) e),
       updated_at = now()
 WHERE c.key IN ('limits.tiers', 'limits.org_overrides')
   AND jsonb_typeof(c.value) = 'object'
   AND c.value <> '{}'::jsonb
   AND EXISTS (SELECT 1 FROM jsonb_each(c.value) e, jsonb_object_keys(
                 CASE WHEN jsonb_typeof(e.value) = 'object' THEN e.value ELSE '{}'::jsonb END) f
                WHERE f LIKE 'juicefs%' OR f LIKE 'sharedVolume%' OR f = 'sandboxes');
