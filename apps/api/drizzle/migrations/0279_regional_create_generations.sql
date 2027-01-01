CREATE TABLE "regional_create_generations" (
	"org_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"closed_at" timestamp with time zone,
	"resource_id" text,
	CONSTRAINT "regional_create_generations_org_id_operation_id_generation_pk" PRIMARY KEY("org_id","operation_id","generation"),
	CONSTRAINT "regional_create_generations_positive_ck" CHECK ("regional_create_generations"."generation" > 0)
);
