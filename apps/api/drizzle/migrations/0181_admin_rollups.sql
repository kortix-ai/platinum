CREATE TABLE IF NOT EXISTS "admin_inference_hourly" (
	"bucket" timestamp with time zone NOT NULL,
	"org_id" text NOT NULL,
	"upstream" text NOT NULL,
	"model" text NOT NULL,
	"status" text NOT NULL,
	"error_class" text NOT NULL,
	"http_status" integer NOT NULL,
	"requests" integer NOT NULL,
	"failed_over" integer NOT NULL,
	"input_tokens" double precision NOT NULL,
	"cached_input_tokens" double precision NOT NULL,
	"output_tokens" double precision NOT NULL,
	"charge_micros" double precision NOT NULL,
	"upstream_cost_micros" double precision NOT NULL,
	"busy_ms" double precision NOT NULL,
	"ttft_hist" integer[] NOT NULL,
	"total_hist" integer[] NOT NULL,
	CONSTRAINT "admin_inference_hourly_bucket_org_id_upstream_model_status_error_class_http_status_pk" PRIMARY KEY("bucket","org_id","upstream","model","status","error_class","http_status")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "admin_inference_upstream_hourly" (
	"bucket" timestamp with time zone NOT NULL,
	"upstream" text NOT NULL,
	"peak_minute_busy_ms" double precision NOT NULL,
	"phases_n" integer NOT NULL,
	"phases_hist" integer[] NOT NULL,
	"failovers" jsonb NOT NULL,
	CONSTRAINT "admin_inference_upstream_hourly_bucket_upstream_pk" PRIMARY KEY("bucket","upstream")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "admin_op_latency_daily" (
	"day" text NOT NULL,
	"op" text NOT NULL,
	"n" integer NOT NULL,
	"failed" integer NOT NULL,
	"excluded" integer NOT NULL,
	"avg_ms" double precision,
	"p99_ms" double precision,
	"queue_avg_ms" double precision,
	"queue_p99_ms" double precision,
	"run_avg_ms" double precision,
	"run_p99_ms" double precision,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_op_latency_daily_day_op_pk" PRIMARY KEY("day","op")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "admin_usage_hourly" (
	"bucket" timestamp with time zone NOT NULL,
	"org_id" text NOT NULL,
	"event_type" text NOT NULL,
	"size_class" text NOT NULL,
	"quantity" double precision NOT NULL,
	"micros" double precision NOT NULL,
	"qty_price" double precision NOT NULL,
	CONSTRAINT "admin_usage_hourly_bucket_org_id_event_type_size_class_pk" PRIMARY KEY("bucket","org_id","event_type","size_class")
);
