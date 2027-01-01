CREATE TABLE IF NOT EXISTS "inference_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"api_key_id" text,
	"model" text NOT NULL,
	"stream" boolean NOT NULL,
	"status" text NOT NULL,
	"http_status" integer NOT NULL,
	"upstream" text,
	"attempts" integer NOT NULL,
	"trail" jsonb NOT NULL,
	"ttft_ms" integer,
	"total_ms" integer,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"charge_micros" double precision DEFAULT 0 NOT NULL,
	"upstream_cost_micros" double precision DEFAULT 0 NOT NULL,
	"region" text,
	"session_hash" text,
	"error_class" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inference_requests_ts_idx" ON "inference_requests" USING btree ("ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inference_requests_org_ts_idx" ON "inference_requests" USING btree ("org_id","ts");