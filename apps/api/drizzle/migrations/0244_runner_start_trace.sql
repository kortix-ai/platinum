-- Runner start traces (runners/trace.ts): one row per span of a job's way from queued to its
-- first step, and the trace a runner VM's spans go under. Expand-only: a new table, and a
-- nullable column with no default (catalog-only ADD COLUMN), null for every existing VM.
CREATE TABLE "runner_trace_spans" (
	"trace_id" text NOT NULL,
	"span" text NOT NULL,
	"org_id" text,
	"at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"clock" text NOT NULL,
	"attrs" jsonb,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_trace_spans_pkey" PRIMARY KEY("trace_id","span")
);
--> statement-breakpoint
ALTER TABLE "runner_vms" ADD COLUMN "trace_id" text;--> statement-breakpoint
CREATE INDEX "runner_trace_spans_recorded_idx" ON "runner_trace_spans" USING btree ("recorded_at");