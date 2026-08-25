-- Durable, low-cardinality bins for create/start/resume -> guest-ready latency.
-- One terminal host-command completion increments one bin for each fixed phase;
-- /metrics converts these non-cumulative bins into Prometheus histograms.
CREATE TABLE IF NOT EXISTS "sandbox_startup_histogram" (
	"operation" text NOT NULL,
	"path" text NOT NULL,
	"phase" text NOT NULL,
	"outcome" text NOT NULL,
	"bucket_upper_ms" integer NOT NULL,
	"bin_count" bigint DEFAULT 0 NOT NULL,
	"sample_sum_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_startup_histogram_pkey" PRIMARY KEY("operation", "path", "phase", "outcome", "bucket_upper_ms"),
	CONSTRAINT "sandbox_startup_histogram_operation_ck" CHECK ("operation" IN ('create', 'start', 'resume')),
	CONSTRAINT "sandbox_startup_histogram_path_ck" CHECK ("path" IN ('cold_boot', 'warm_clone', 'stateful')),
	CONSTRAINT "sandbox_startup_histogram_phase_ck" CHECK ("phase" IN ('queue', 'host_to_ready', 'enqueue_to_ready')),
	CONSTRAINT "sandbox_startup_histogram_outcome_ck" CHECK ("outcome" IN ('success', 'failure')),
	CONSTRAINT "sandbox_startup_histogram_bucket_ck" CHECK ("bucket_upper_ms" IN (-1, 100, 250, 500, 750, 1000, 1500, 2000, 3000, 5000, 8000, 13000, 20000, 30000, 45000, 60000, 90000, 120000, 180000, 300000, 600000, 1200000, 1800000)),
	CONSTRAINT "sandbox_startup_histogram_count_ck" CHECK ("bin_count" >= 0),
	CONSTRAINT "sandbox_startup_histogram_sum_ck" CHECK ("sample_sum_ms" >= 0)
);
