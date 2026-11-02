-- A memory resume that moves a stopped sandbox to another host (a /start
-- relocation, or a /resume that migrates) records the host it left. That host
-- keeps the sandbox's directory until the new host reports the box running,
-- and a start that fails on the new host sends the box back to it
-- (src/relocationOrigin.ts).
--
-- A stop records the CPU features and kernel of the host it ran on: CH
-- compares a memory snapshot against the CPUID of the host that took it, so a
-- memory resume elsewhere is placed by these (src/cpuFeatures.ts).
--
-- Numbered 0168: 0167 is taken by an open PR. Expand-only: nullable, no
-- default, no index (read by primary key and inside the heartbeat's
-- id = ANY(...) keep-set).
ALTER TABLE "sandboxes" ADD COLUMN "relocation_origin_host_id" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "stop_cpu_features" jsonb;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "stop_kernel_release" text;
