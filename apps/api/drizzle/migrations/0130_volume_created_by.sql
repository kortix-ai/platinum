ALTER TABLE "billing_usage_period_user" ADD COLUMN "volume_accrued_micros" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "created_by" text;--> statement-breakpoint
-- A sandbox's own root volume is attributed to the sandbox's creator. The
-- create path hands it to the sandbox (attached_to, mount_path '/'), so that
-- link proves the attribution for every existing one. Other volumes stay NULL:
-- unattributed, they count toward the org cap only, as before.
UPDATE "volumes" v
   SET "created_by" = s."created_by"
  FROM "sandboxes" s
 WHERE v."attached_to" = s."id"
   AND v."driver" = 'vold'
   AND v."mount_path" = '/'
   AND v."created_by" IS NULL
   AND s."created_by" IS NOT NULL;
