-- Shared volumes (type "sharedfs"): a second volume type next to the block
-- (ext4) volumes. Expand-only: one new column with a default every existing
-- row already satisfies, and a schema of its own for the metadata service.
--
-- volumes.fs_type picks the mount mechanism and is fixed at create. Every
-- existing volume is a block volume.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "fs_type" text NOT NULL DEFAULT 'block';
--> statement-breakpoint
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_fs_type_ck" CHECK ("fs_type" in ('block', 'sharedfs')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "volumes" VALIDATE CONSTRAINT "volumes_fs_type_ck";
--> statement-breakpoint
-- The shared-volume metadata service (hosts/sharedfs, `sharedfs metad`)
-- keeps its key-value store here. It connects with search_path=sharedfs
-- through a pool of its own and only checks these objects at start: they
-- are created here, never by the service. The control plane never reads
-- them. Advisory locks taken by the service are the two-key form with
-- class 7600 (see hosts/sharedfs/internal/metad/kv_pg.go).
CREATE SCHEMA IF NOT EXISTS "sharedfs";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sharedfs"."kv" ("k" bytea PRIMARY KEY, "v" bytea NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sharedfs"."kvd" ("k" bytea NOT NULL, "id" bigserial, "op" smallint NOT NULL, "d" bigint NOT NULL, PRIMARY KEY ("k", "id"));
--> statement-breakpoint
-- One stamp space for all volumes; starts past every per-partition value.
CREATE SEQUENCE IF NOT EXISTS "sharedfs"."sfs_stamp_g" START 1000000001;
--> statement-breakpoint
-- Per volume partition: the last stamp committed in it.
CREATE TABLE IF NOT EXISTS "sharedfs"."sfs_heads" ("p" int PRIMARY KEY, "s" bigint NOT NULL);
--> statement-breakpoint
INSERT INTO "sharedfs"."sfs_heads" SELECT g, 0 FROM generate_series(0, 63) g ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Per partition (64): a sequence whose last_value is always a used value.
DO $$
BEGIN
  FOR p IN 0..63 LOOP
    IF to_regclass(format('sharedfs.sfs_stamp_%s', p)) IS NULL THEN
      EXECUTE format('CREATE SEQUENCE sharedfs.sfs_stamp_%s START 1000', p);
      PERFORM nextval(format('sharedfs.sfs_stamp_%s', p)::regclass);
    END IF;
  END LOOP;
END $$;
