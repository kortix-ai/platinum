-- Stop declaring the retired volume engines (local disk images, object-FUSE
-- shared volumes, JuiceFS, storage nodes) and the retired block node share
-- (volume_node_replicas) in db/schema.ts.
--
-- Expand-contract: this release only stops the code from naming 41 tables and
-- 52 columns (the drizzle snapshot moves with it, so the next generated
-- migration does not drop them by surprise). The tables and columns stay in the
-- database until the contract migration in apps/api/migrations drops them, one
-- release later, so a control plane still on the previous build keeps working.
--
-- The first statement replaces the generation half of volumes_usage_inodes_ck,
-- which goes away with usage_inodes.
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_generation_ck" CHECK ("volumes"."generation" > 0);
--> statement-breakpoint
-- Every block volume is format 2. A row inserted without vol_format is format
-- 2 too, never NULL (which read as the retired format 1). Expand-only: every
-- build already writes 2 for a block volume and NULL for a shared one.
ALTER TABLE "volumes" ALTER COLUMN "vol_format" SET DEFAULT 2;
