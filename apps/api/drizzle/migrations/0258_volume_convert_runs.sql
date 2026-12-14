CREATE TABLE "volume_convert_runs" (
	"volume_id" text PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"target" text NOT NULL,
	"state" text NOT NULL,
	"result" text,
	"step" text,
	"detail" text,
	"live_mounts" integer,
	"pause_ms" integer,
	"created_by" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "volume_convert_runs" ADD CONSTRAINT "volume_convert_runs_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;