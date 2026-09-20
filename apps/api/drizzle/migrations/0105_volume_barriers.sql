-- A DURABILITY BARRIER RECEIPT.
--
-- What a caller was told about its own writes, written down before the answer
-- is sent. A control plane that dies between admitting a barrier and returning
-- it must be able to reach the same verdict afterwards instead of losing the
-- claim, so the reconciler re-drives anything still `pending`.
--
-- `attachments` is the covered set, frozen at admission: the live read-write
-- attachments that existed the instant the barrier was accepted. It is never
-- widened, so writers that carried on afterwards are outside the receipt by
-- construction rather than by a later filter someone could forget.
--
-- `covers` is the verbatim coverage statement the caller received, stored so
-- an old receipt re-reads exactly as it did on the day it was issued.
--
-- `uncertain` is a first-class state alongside settled and failed. A check
-- that could not be completed must never collapse into either of the other
-- two, which is why the CHECK constraint names all four and why settled_at is
-- constrained to exist if and only if the state is `settled`.
--
-- Expand-only: one new table, no column, default, constraint or index on any
-- existing one.
CREATE TABLE IF NOT EXISTS "volume_barriers" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"covers" jsonb NOT NULL,
	"attachments" jsonb NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settle_deadline_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_barriers_state_ck" CHECK ("volume_barriers"."state" in ('pending', 'settled', 'failed', 'uncertain')),
	CONSTRAINT "volume_barriers_settled_ck" CHECK (("volume_barriers"."state" = 'settled') = ("volume_barriers"."settled_at" is not null)),
	CONSTRAINT "volume_barriers_hash_ck" CHECK ("volume_barriers"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "volume_barriers_generation_ck" CHECK ("volume_barriers"."generation" > 0)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_barriers" ADD CONSTRAINT "volume_barriers_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_barriers" ADD CONSTRAINT "volume_barriers_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_barriers_idempotency_uq" ON "volume_barriers" USING btree ("org_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_barriers_pending_idx" ON "volume_barriers" USING btree ("state","settle_deadline_at") WHERE "volume_barriers"."state" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_barriers_volume_idx" ON "volume_barriers" USING btree ("volume_id","created_at" DESC NULLS LAST);
