CREATE TABLE "runner_image_requests" (
	"image" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" text NOT NULL,
	"force" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_images" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"image" text NOT NULL,
	"version" text NOT NULL,
	"template" text NOT NULL,
	"template_id" text,
	"org_id" text,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"spec" text,
	"tools" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"smoke" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"promoted_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "runner_images_status_check" CHECK ("runner_images"."status" IN ('building', 'testing', 'promoted', 'failed', 'interrupted', 'retired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "runner_images_image_version_idx" ON "runner_images" USING btree ("image","version");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_images_one_promoted_idx" ON "runner_images" USING btree ("image") WHERE status = 'promoted';--> statement-breakpoint
CREATE INDEX "runner_images_image_created_idx" ON "runner_images" USING btree ("image","created_at" DESC NULLS LAST);