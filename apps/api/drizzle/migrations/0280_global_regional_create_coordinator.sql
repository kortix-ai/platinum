ALTER TABLE "webhook_create_receipts" ADD COLUMN "operation_id" text;--> statement-breakpoint
ALTER TABLE "webhook_create_receipts" ADD COLUMN "generation" bigint;--> statement-breakpoint
ALTER TABLE "webhook_create_receipts" ADD COLUMN "owner_region" text;--> statement-breakpoint
ALTER TABLE "webhook_create_receipts" ADD COLUMN "phase" text;--> statement-breakpoint
ALTER TABLE "webhook_create_receipts" ADD COLUMN "response_status" integer;--> statement-breakpoint
ALTER TABLE "webhook_create_receipts" ADD CONSTRAINT "webhook_create_receipts_coordinator_ck" CHECK ((
    "webhook_create_receipts"."operation_id" IS NULL AND "webhook_create_receipts"."generation" IS NULL AND "webhook_create_receipts"."owner_region" IS NULL AND "webhook_create_receipts"."phase" IS NULL AND "webhook_create_receipts"."response_status" IS NULL
  ) OR (
    "webhook_create_receipts"."operation_id" IS NOT NULL AND "webhook_create_receipts"."operation_id" <> '' AND "webhook_create_receipts"."generation" IS NOT NULL AND "webhook_create_receipts"."generation" > 0
    AND "webhook_create_receipts"."operation" IN ('sandbox', 'daytona', 'e2b')
    AND "webhook_create_receipts"."owner_region" IS NOT NULL AND "webhook_create_receipts"."owner_region" <> '' AND "webhook_create_receipts"."phase" IS NOT NULL
    AND "webhook_create_receipts"."phase" IN ('active', 'complete', 'closing', 'closed')
    AND ("webhook_create_receipts"."response_status" IS NULL OR "webhook_create_receipts"."response_status" BETWEEN 200 AND 599)
    AND ("webhook_create_receipts"."phase" <> 'complete' OR ("webhook_create_receipts"."response_status" IS NOT NULL AND "webhook_create_receipts"."webhook_id" <> ''))
  ));