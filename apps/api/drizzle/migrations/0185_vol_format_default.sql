-- Every volume is stored chunked (format 2) and the control plane no longer
-- reads vol_format. Expand-only: the default covers a row written without the
-- column, so a control plane rolled back to a release that reads it sees 2.
-- The column itself is dropped in a later contract migration.
ALTER TABLE "volumes" ALTER COLUMN "vol_format" SET DEFAULT 2;
