-- Bind each attachment state transition to the exact host command generation.
-- Stable attachment ids survive VM generations, so matching any historical
-- command by payload alone can incorrectly settle a newly-pending remount.
ALTER TABLE "volume_attachments" ADD COLUMN "operation_command_id" text;
CREATE INDEX "volume_attachments_operation_command_idx"
  ON "volume_attachments" ("operation_command_id")
  WHERE "operation_command_id" IS NOT NULL;
