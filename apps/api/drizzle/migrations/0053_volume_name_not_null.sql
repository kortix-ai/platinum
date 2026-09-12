-- Contract after 0052's compatibility bridge: the legacy trigger/default
-- makes old inserts non-null, while all current API writes send a validated
-- user-facing name.  Keeping this as a separate migration preserves the
-- expand-only deployment window in 0052.
ALTER TABLE "volumes" ALTER COLUMN "name" SET NOT NULL;
