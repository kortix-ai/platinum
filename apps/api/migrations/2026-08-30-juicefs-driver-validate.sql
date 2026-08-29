-- Finish the storage-driver columns that 0066_juicefs_shared_volumes.sql
-- deliberately left unvalidated.
--
-- 0066 runs inside the drizzle migrator's single transaction, on every deploy,
-- in every environment. A plain ADD CONSTRAINT ... CHECK and an ALTER COLUMN
-- ... SET NOT NULL each hold ACCESS EXCLUSIVE on the table for the length of a
-- full validating scan, and `volumes`, `volume_attachments`,
-- `volume_snapshots` and `shared_volume_rw_capabilities` are on the sandbox
-- attach/create path. So 0066 adds every one of those constraints NOT VALID --
-- which still enforces them for new and updated rows -- and this file, applied
-- by the deploy with psql immediately afterwards and outside any transaction,
-- performs the scans. VALIDATE CONSTRAINT takes only SHARE UPDATE EXCLUSIVE,
-- and SET NOT NULL then skips its own scan because a validated CHECK already
-- proves the column (PostgreSQL 12+), so it needs ACCESS EXCLUSIVE for nothing
-- but the catalog update. 0066's backfills already populated every row, so the
-- validation itself is cheap.
--
-- Idempotent and cheap to re-run: each step is guarded by a catalog lookup, so
-- a steady-state deploy takes no table lock at all. The presence CHECK is a
-- scaffold for the NOT NULL conversion and is dropped once the column carries
-- it, which is why a later re-run finds nothing to do.

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('volumes',                        'volumes_driver_ck'),
      ('volumes',                        'volumes_inode_quota_ck'),
      ('volumes',                        'volumes_usage_inodes_ck'),
      ('volumes',                        'volumes_juicefs_quota_recovery_ck'),
      ('volumes',                        'volumes_driver_present_ck'),
      ('volume_attachments',             'volume_attachments_driver_ck'),
      ('volume_attachments',             'volume_attachments_driver_present_ck'),
      ('volume_snapshots',               'volume_snapshots_state_ck'),
      ('volume_snapshots',               'volume_snapshots_driver_ck'),
      ('volume_snapshots',               'volume_snapshots_type_ck'),
      ('volume_snapshots',               'volume_snapshots_juicefs_logical_ck'),
      ('volume_snapshots',               'volume_snapshots_driver_present_ck'),
      ('shared_volume_rw_capabilities',  'shared_volume_rw_capabilities_driver_ck'),
      ('shared_volume_rw_capabilities',  'shared_volume_rw_capabilities_driver_present_ck')
    ) AS t(table_name, constraint_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = target.table_name
         AND c.conname = target.constraint_name
         AND NOT c.convalidated
    ) THEN
      EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', target.table_name, target.constraint_name);
    END IF;
  END LOOP;
END $$;

-- Separate statement, therefore a separate transaction: the CHECK above is
-- committed and validated before SET NOT NULL consults it, so the scan is
-- provably skipped rather than relying on same-transaction visibility.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('volumes',                       'driver', 'volumes_driver_present_ck'),
      ('volume_attachments',            'driver', 'volume_attachments_driver_present_ck'),
      ('volume_snapshots',              'driver', 'volume_snapshots_driver_present_ck'),
      ('shared_volume_rw_capabilities', 'driver', 'shared_volume_rw_capabilities_driver_present_ck')
    ) AS t(table_name, column_name, constraint_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_attribute a
        JOIN pg_class r ON r.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = target.table_name
         AND a.attname = target.column_name
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND NOT a.attnotnull
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I SET NOT NULL', target.table_name, target.column_name);
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = target.table_name
         AND c.conname = target.constraint_name
    ) THEN
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', target.table_name, target.constraint_name);
    END IF;
  END LOOP;
END $$;
