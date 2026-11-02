-- A memory resume that moves a stopped sandbox to another host (a /start
-- relocation, or a /resume that migrates) records the host it left. That host
-- keeps the sandbox's directory until the new host reports the box running,
-- and a start that fails on the new host sends the box back to it with its
-- memory image (src/relocationOrigin.ts).
--
-- Expand-only: nullable, no default, no index (read by primary key and inside
-- the heartbeat's id = ANY(...) keep-set).
ALTER TABLE "sandboxes" ADD COLUMN "relocation_origin_host_id" text;
