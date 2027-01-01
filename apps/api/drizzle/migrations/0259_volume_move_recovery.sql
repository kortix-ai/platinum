CREATE TABLE "volume_move_recovery" (
	"volume_id" text PRIMARY KEY NOT NULL,
	"slots" jsonb NOT NULL,
	"frozen" boolean NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "volume_move_recovery" ADD CONSTRAINT "volume_move_recovery_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;