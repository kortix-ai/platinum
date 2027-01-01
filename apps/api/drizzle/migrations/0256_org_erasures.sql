CREATE TABLE "org_erasures" (
	"org_id" text PRIMARY KEY NOT NULL,
	"archived_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'planned' NOT NULL,
	"mode" text NOT NULL,
	"claimed_by" text,
	"claim_expires_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"erased_at" timestamp with time zone,
	"last_pass_at" timestamp with time zone,
	"passes" integer DEFAULT 0 NOT NULL,
	"remaining" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"erased" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"templates" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_error" text,
	CONSTRAINT "org_erasures_state_ck" CHECK ("org_erasures"."state" IN ('planned', 'erasing', 'erased')),
	CONSTRAINT "org_erasures_mode_ck" CHECK ("org_erasures"."mode" IN ('dry_run', 'on'))
);
