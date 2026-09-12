CREATE TABLE IF NOT EXISTS "billing_writer_fence_hits" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"old_billed_through" timestamp with time zone NOT NULL,
	"new_billed_through" timestamp with time zone NOT NULL,
	"seg_writer_at" timestamp with time zone,
	"terminal" boolean DEFAULT false NOT NULL,
	"boundary" text,
	"write_mode" text,
	"db_user" text NOT NULL,
	"application" text,
	"client_addr" text,
	"client_port" integer,
	"backend_pid" integer NOT NULL,
	"txid" bigint NOT NULL,
	"statement_start" timestamp with time zone NOT NULL,
	"query" text,
	"refused_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bill_wfence_refused_idx" ON "billing_writer_fence_hits" USING btree ("refused_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bill_wfence_sandbox_idx" ON "billing_writer_fence_hits" USING btree ("sandbox_id","refused_at");--> statement-breakpoint
-- THE FENCE. A control plane that cannot record usage may not claim it.
--
-- A build from between 2026-08-11 and 2026-09-08 understands
-- `billing.write_mode='accumulators'` and has no segment writer, so it never
-- stamps seg_writer_at. In that mode it advances billed_through and DEBITS THE
-- WALLET while recording the interval nowhere any reader can see: no raw row
-- (the mode says not to write one) and no segment (it cannot). The existing
-- coverage detector is blind by construction — it looks for raw rows with no
-- covering segment, and in this mode there are none. Worse than one flush:
-- leader.ts's lease claim carries no version predicate, so such a build can win
-- the sampler lease after the current leader dies and become the writer for the
-- WHOLE FLEET, undetected for as long as the process lives.
--
-- Nothing in the application can stop it. A heartbeat registry cannot — an old
-- build never registers, and the absence of a heartbeat is not evidence of
-- absence. The advisory generation lock cannot — an old build never takes it.
-- The database is the one party on the other side of every writer's connection,
-- so the database is where the bind has to live.
CREATE OR REPLACE FUNCTION billing_refuse_unstamped_settlement() RETURNS trigger AS $$
DECLARE
  v_boundary text;
  v_mode     text;
BEGIN
  -- ARMED ONLY AFTER THE CUTOVER, and this is the whole reason the check reads
  -- config rather than being unconditional. Below the boundary the raw rows are
  -- still authoritative, so a writer with no segment writer is LEGITIMATE: its
  -- rows are read, its money is right, and refusing it would break every
  -- pre-cutover fleet and every dev database. It is only above a boundary that
  -- an unstamped settlement records usage nowhere.
  --
  -- Read from the row, never from a cache: the offending process's own config
  -- cache is exactly the thing that cannot be trusted here.
  --
  -- Double-btrim because the two drivers in this repo write this value
  -- differently — drizzle binds the parameter as text so `#>> '{}'` extracts it
  -- bare, postgres.js JSON-encodes the string a second time and the extraction
  -- still carries its quotes. Both are "set"; only an absent (or empty) row is
  -- not. See boundaryLiteral in billingCutover.ts, which is the same rule.
  SELECT btrim(btrim(coalesce(value #>> '{}', ''), '"'))
    INTO v_boundary
    FROM app_config
   WHERE key = 'billing.compact_read_from';

  IF v_boundary IS NULL OR v_boundary = '' THEN
    RETURN NEW;
  END IF;

  -- Captured with the evidence rather than looked up later: both of these are
  -- mutable, and an operator reading this row tomorrow cannot recover either.
  SELECT btrim(btrim(coalesce(value #>> '{}', ''), '"'))
    INTO v_mode
    FROM app_config
   WHERE key = 'billing.write_mode';

  INSERT INTO billing_writer_fence_hits (
    sandbox_id, old_billed_through, new_billed_through, seg_writer_at, terminal,
    boundary, write_mode,
    db_user, application, client_addr, client_port, backend_pid, txid,
    statement_start, query
  ) VALUES (
    NEW.sandbox_id, OLD.billed_through, NEW.billed_through, OLD.seg_writer_at,
    (NEW.finalized_at IS NOT NULL),
    v_boundary, v_mode,
    current_user,
    -- The app pool sets application_name; psql does not, which is itself the
    -- tell. `true` = do not error when unset.
    current_setting('application_name', true),
    inet_client_addr()::text,
    inet_client_port(),
    pg_backend_pid(),
    txid_current(),
    -- Identical for every row of ONE statement, which is what groups a batched
    -- fleet-wide settlement back into the single UPDATE that produced it.
    -- clock_timestamp() differs per row and would lose exactly that.
    statement_timestamp(),
    -- Parameterised SQL from the drivers, so this is the statement TEXT with $1
    -- placeholders and no argument values.
    left(current_query(), 2000)
  );

  -- RETURN NULL — SKIP THE ROW SILENTLY. NOT `RAISE`.
  --
  -- This is the load-bearing choice and it is about where the money ends up.
  --
  -- Skipping puts the offender on a path it ALREADY HAS AND ALREADY HANDLES:
  -- its compare-and-swap matches zero rows, so finalizeInterval returns NONE and
  -- the sampler's winner set comes back empty. Both treat that as an ordinary
  -- lost race — which is precisely what this is, a claim lost to the database.
  -- The consequence is that it writes no usage AND no debit, the watermark stays
  -- exactly where it was, and the interval is still owed and still claimable. The
  -- NEXT compatible settlement reads that same unmoved anchor and bills the whole
  -- interval, at that settlement's prices, into both a segment and the wallet.
  -- The money is RETAINED, not lost.
  --
  -- RAISE would surface as a 500 on the DELETE and stop request paths — the two
  -- places finalizeInterval is called from a user request — because a raise
  -- inside the settlement's SAVEPOINT propagates out of the caller's unit of
  -- work. A wedged delete is a far worse outcome than an unbilled minute that
  -- the next cycle bills anyway, and this codebase already refuses that trade
  -- everywhere else in the flush (see the ghost-sandbox and dedup-guard branches,
  -- both of which return rather than throw).
  --
  -- The refusal is not silent to US: the row above is the alarm, read by
  -- cutoverBlockers, by the boundary sentinel's gauge, and by the alert cron.
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- BEFORE, because the row must not be written at all — an AFTER trigger cannot
-- refuse anything.
--
-- THE WHEN CLAUSE IS WHAT KEEPS THIS OFF THE HOT PATH, and it is not an
-- optimisation detail. sandbox_billing_watermark is the hottest row in the
-- system: every settlement in every write mode UPDATEs it. A WHEN clause is a
-- plain expression over OLD/NEW evaluated by the executor, so on a healthy
-- fleet the PL/pgSQL function is never entered and no app_config lookup ever
-- happens — the cost is one boolean per settlement, not one query.
--
-- THE CONDITION, and every clause of it is load-bearing:
--
--   NEW.billed_through > OLD.billed_through
--     Only a CLAIM is fenced. The cutover bumps open_ver on every watermark
--     without touching billed_through (billingCutover.ts, step 1); the
--     reconciler's stale and orphan close-outs stamp finalized_at alone; a
--     storage-only settlement leaves the compute watermark where it was. None
--     of those is claiming compute seconds and none of them may be refused.
--
--   OLD.finalized_at IS NULL
--     Exempts the UNDELETE (api/sandboxes.ts, the restore-from-backup path),
--     which re-opens a closed watermark with `finalized_at = NULL,
--     billed_through = now()` and no stamp. That is not a settlement — it is a
--     resurrection re-anchoring at now(), it bills nothing, and refusing it
--     would leave a live sandbox with a finalized watermark and therefore
--     invisible to the sampler forever, i.e. free.
--
--   NEW.seg_writer_at IS NOT DISTINCT FROM OLD.seg_writer_at
--     The discriminator. Every build that can write segments stamps
--     `seg_writer_at = now()` on the SAME UPDATE that advances the watermark —
--     billing.ts's sampler CAS and billingFinalize.ts's flush CAS both put it in
--     the accumulator SET clause. A build that cannot leaves it exactly as it
--     was. IS NOT DISTINCT FROM rather than `=` so the NULL case (a row never
--     settled by a segment-writing build) compares as unchanged instead of
--     evaluating to NULL and letting the offender through.
DROP TRIGGER IF EXISTS trg_billing_refuse_unstamped_settlement ON "sandbox_billing_watermark";--> statement-breakpoint
-- STORAGE HAS ITS OWN ARM, and leaving it out would have missed most of the
-- fleet. Compute and storage advance INDEPENDENT watermarks -- that separation
-- is the premise the whole compact representation rests on -- and the sampler
-- sets `next = billedCompute ? sampledIso : observed`, so a STOPPED box billing
-- storage never touches billed_through at all. On a representative fleet 595 of
-- 700 sandboxes are stopped, so a fence watching only billed_through would have
-- ignored roughly 85% of settlements while reading as though it covered them.
-- An old build could advance storage_billed_through, debit the GiB-hours, and
-- record them nowhere.
CREATE TRIGGER trg_billing_refuse_unstamped_settlement
  BEFORE UPDATE ON "sandbox_billing_watermark"
  FOR EACH ROW
  WHEN ((NEW.billed_through > OLD.billed_through
         OR NEW.storage_billed_through > OLD.storage_billed_through)
        AND OLD.finalized_at IS NULL
        AND NEW.seg_writer_at IS NOT DISTINCT FROM OLD.seg_writer_at)
  EXECUTE FUNCTION billing_refuse_unstamped_settlement();
