-- Sealing-key trust soak, stored instead of inferred.
--
-- The lease gate used to derive the soak from hosts.sealing_trusted_at, which
-- applies it to a host's FIRST key as well as to a rotation. A first key has no
-- prior key to protect and no rotation alert to beat, so that window bought
-- nothing and made every freshly installed host unable to serve credentials for
-- 15 minutes. The soak is a property of a key CHANGE, so it gets its own column:
-- NULL = nothing to wait for, a future instant = quarantined until then.
--
-- Expand-only: nullable, no default, and sealing_trusted_at keeps its meaning
-- ("since when is this the key we seal to") rather than being backdated to fake
-- an absent soak.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "sealing_soak_until" timestamp with time zone;--> statement-breakpoint
-- Backfill: an in-flight quarantine must survive the deploy. A host that rotated
-- in the 15 minutes before this ran is still inside its soak, and defaulting the
-- new column to NULL would release it early — the one direction this change must
-- not fail in. For every host trusted longer ago than the window (all of them,
-- normally) the computed instant is already past, so the gate treats it exactly
-- as NULL. The interval mirrors SEALING_SOAK_MS in src/orgSecrets/sealing.ts.
UPDATE "hosts"
   SET "sealing_soak_until" = "sealing_trusted_at" + interval '15 minutes'
 WHERE "sealing_trusted_at" IS NOT NULL
   AND "sealing_soak_until" IS NULL;
