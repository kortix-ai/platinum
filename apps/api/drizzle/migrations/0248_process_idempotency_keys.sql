CREATE TABLE "sandbox_process_idempotency_keys" (
	"sandbox_id" text NOT NULL,
	"actor_key" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"handle" text,
	"pid" integer,
	"pty" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_process_idempotency_keys_pkey" PRIMARY KEY("sandbox_id","actor_key","key")
);
--> statement-breakpoint
CREATE INDEX "sbx_proc_idem_created_at_idx" ON "sandbox_process_idempotency_keys" USING btree ("created_at");