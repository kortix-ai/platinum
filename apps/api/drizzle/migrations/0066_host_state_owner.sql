-- A scheduling state needs provenance: an operator cordon is sticky, while an
-- agent capability quarantine is automatically recoverable. Existing cordons
-- predate provenance, so backfill them as operator-owned (the fail-safe choice).
ALTER TABLE "hosts" ADD COLUMN "state_owner" text NOT NULL DEFAULT 'system';
--> statement-breakpoint
UPDATE "hosts"
   SET "state_owner" = 'operator'
 WHERE "state" IN ('draining', 'quarantined');
--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_state_owner_ck"
  CHECK ("state_owner" IN ('operator', 'agent', 'system'));
