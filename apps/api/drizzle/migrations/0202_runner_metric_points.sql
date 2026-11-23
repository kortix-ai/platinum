CREATE TABLE "runner_metric_points" (
	"sandbox_id" text NOT NULL,
	"org_id" text NOT NULL,
	"t" timestamp with time zone NOT NULL,
	"cpu" real NOT NULL,
	"vcpus" integer NOT NULL,
	"mem_bytes" bigint,
	"disk_used_bytes" bigint,
	CONSTRAINT "runner_metric_points_sandbox_id_t_pk" PRIMARY KEY("sandbox_id","t")
);
--> statement-breakpoint
ALTER TABLE "runner_metric_points" ADD CONSTRAINT "runner_metric_points_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_metric_points_org_t_idx" ON "runner_metric_points" USING btree ("org_id","t");--> statement-breakpoint
CREATE INDEX "runner_metric_points_t_idx" ON "runner_metric_points" USING btree ("t");