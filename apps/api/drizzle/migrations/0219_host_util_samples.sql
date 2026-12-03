-- Sold vs used per host, every 5 minutes (capacitySampler.ts sampleHostUtil; read by
-- hostUsage.ts and /internal/admin/host-usage.json). Expand-only: a new table nothing
-- reads until the control plane that writes it is live. Regional (db/ownership.ts).
CREATE TABLE IF NOT EXISTS "host_util_samples" (
	"ts" timestamp with time zone NOT NULL,
	"host_id" text NOT NULL,
	"region" text NOT NULL,
	"pool" text NOT NULL,
	"cpu_total" integer NOT NULL,
	"cpu_allocated" integer NOT NULL,
	"cpu_used_pct" double precision,
	"ram_total_mb" bigint NOT NULL,
	"ram_allocated_mb" bigint NOT NULL,
	"mem_used_pct" double precision,
	"vm_slice_mem_pct" double precision,
	"running" integer NOT NULL,
	"stopped" integer NOT NULL,
	"vm_sampled" integer NOT NULL,
	"vm_declared_mb" bigint NOT NULL,
	"vm_used_mb" bigint NOT NULL,
	"residency_p50" double precision,
	"residency_p90" double precision,
	"residency_max" double precision,
	"vm_cpu_cores" double precision,
	CONSTRAINT "host_util_samples_ts_host_id_pk" PRIMARY KEY("ts","host_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_util_samples_region_ts_idx" ON "host_util_samples" USING btree ("region","ts");