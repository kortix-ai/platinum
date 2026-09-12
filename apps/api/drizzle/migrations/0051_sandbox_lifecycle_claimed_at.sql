-- A start claim is written before the host command. Keep its own timestamp so
-- the reconciler can distinguish that short hand-off from an abandoned
-- starting/resuming row without conflating it with guest activity or billing.
ALTER TABLE "sandboxes" ADD COLUMN "lifecycle_claimed_at" timestamp with time zone;
