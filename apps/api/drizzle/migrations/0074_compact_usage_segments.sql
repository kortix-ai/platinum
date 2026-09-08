DROP INDEX IF EXISTS "billing_usage_segments_org_time_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "billing_usage_segments_open_uniq";--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD COLUMN "period_start" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD COLUMN "settled_through" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD COLUMN "settle_count" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_org_end_idx" ON "billing_usage_segments" USING btree ("org_id","ended_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_sbx_end_idx" ON "billing_usage_segments" USING btree ("sandbox_id","ended_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_end_idx" ON "billing_usage_segments" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_org_period_idx" ON "billing_usage_segments" USING btree ("org_id","period_start");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_user_period_idx" ON "billing_usage_segments" USING btree ("org_id","user_id","period_start");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "billing_usage_segments_open_res_uniq" ON "billing_usage_segments" USING btree ("sandbox_id","bill_state") WHERE "billing_usage_segments"."ended_at" is null;--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD CONSTRAINT "billing_usage_segments_sane_chk" CHECK (
    "billing_usage_segments"."cpu_secs" >= 0 AND "billing_usage_segments"."ram_gib_secs" >= 0 AND "billing_usage_segments"."storage_gib_secs" >= 0
    AND "billing_usage_segments"."billed_secs" >= 0 AND "billing_usage_segments"."settle_count" >= 0
    AND "billing_usage_segments"."bill_state" IN ('compute', 'storage')
    AND "billing_usage_segments"."settled_through" >= "billing_usage_segments"."started_at");--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD CONSTRAINT "billing_usage_segments_close_aligned_chk" CHECK ("billing_usage_segments"."ended_at" IS NULL OR "billing_usage_segments"."ended_at" = "billing_usage_segments"."settled_through");--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD CONSTRAINT "billing_usage_segments_billed_span_chk" CHECK ("billing_usage_segments"."billed_secs" <= EXTRACT(EPOCH FROM ("billing_usage_segments"."settled_through" - "billing_usage_segments"."started_at")));--> statement-breakpoint
-- Storage parameters, and they are load-bearing rather than tuning.
--
-- Every settlement UPDATEs the accumulated columns of each open segment, ~1 per
-- open row per 60s cycle. None of those columns is indexed (enforced by
-- billingSegmentSchema.test.ts), so the update is HOT-eligible -- but HOT also
-- needs free space on the SAME page to put the new tuple version. At the
-- default fillfactor of 100 a freshly filled page has none, so the FIRST update
-- of every row goes off-page: a non-HOT update, new index entries in all seven
-- indexes, and heap growth that scales with cycles. That is precisely the
-- time-driven growth this table exists to remove, reintroduced by a default.
--
-- At 50 the page keeps room for the next version, single-page pruning reclaims
-- the previous one in place, and the heap stays proportional to the LIVE set.
-- Applied here, on an empty table, so it governs every page from the first.
--
-- Not expressible in schema.ts: drizzle does not model storage parameters, so
-- this stanza is hand-written and is invisible to the db:gen drift check.
ALTER TABLE "billing_usage_segments" SET (
  fillfactor = 50,
  -- The defaults are a 20% scale factor, which on a table whose live set is a
  -- few thousand rows means autovacuum waits for hundreds of dead tuples that a
  -- HOT workload should never accumulate -- and then has nothing to do. These
  -- make it wake early and cheaply, which is what keeps a transient dead-tuple
  -- ramp (a long-running snapshot blocks pruning) from persisting.
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 500,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 500
);
