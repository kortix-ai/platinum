ALTER TABLE "volumes" ADD COLUMN "swept_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "swept_at" timestamp with time zone;--> statement-breakpoint
-- Hand-written backfill. Until now unique_bytes held only what the last block
-- sweep measured, so that is each volume's swept figure, as of the start of
-- the last sweep run (a commit during that run counts again: high, not low).
-- No recorded run: a day back, as the upload budget assumed.
UPDATE "volumes" SET "swept_bytes" = "unique_bytes",
  "swept_at" = COALESCE((SELECT to_timestamp(("value"->>'lastRunAt')::bigint / 1000.0) FROM "region_state"
                          WHERE "key" = 'vol.gc.block_sweep'), now() - interval '1 day')
 WHERE "driver" = 'vold' AND "swept_at" IS NULL;
