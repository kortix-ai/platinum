-- An upload plan's base_id check (vol/files.ts planUpload, commitUpload): 'bound' when the plan named
-- base_id, so its commit lands only on that commit, on the head, also when the commit call names
-- none; 'head_moved' once the upload was released because the head was not its base, so every later
-- commit call of it answers 409 head_moved. Expand-only: NULL (no check) for every existing row, and
-- a nullable column with no default is a catalog-only ADD COLUMN.
ALTER TABLE "volume_commit_intents" ADD COLUMN IF NOT EXISTS "base_check" text;
