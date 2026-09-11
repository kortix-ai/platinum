ALTER TABLE "juicefs_transport_closures"
  ADD COLUMN IF NOT EXISTS "frozen_proofs" jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "freeze_commands" jsonb NOT NULL DEFAULT '{}';
ALTER TABLE "juicefs_transport_closures" DROP CONSTRAINT IF EXISTS "juicefs_transport_closures_state_ck";
ALTER TABLE "juicefs_transport_closures" ADD CONSTRAINT "juicefs_transport_closures_state_ck"
  CHECK ("state" IN ('proving','freezing','acknowledged','releasing','released','manual_required'));
