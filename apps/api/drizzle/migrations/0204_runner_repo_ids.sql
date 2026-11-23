-- Runners: GitHub's repository id on every row that records a repository, so
-- a rename keeps a repository's history, sticky disk and live state, and a
-- new repository that takes an old one's name never inherits them. Expand
-- only: nullable columns, the previous release ignores them.
ALTER TABLE "runner_abuse_flags" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_jobs" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_runs" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_spawn_failures" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_sticky_disks" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "runner_vms" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
-- Live rows and the small tables are filled here, from the org's runner_repos
-- row of the same name, and only when that row is older than the row filled:
-- a name reused by a newer repository does not take the old one's rows.
-- Finished history is filled by the leader in batches (repoIdBackfill.ts).
UPDATE "runner_jobs" x SET "repo_id" = r."repo_id" FROM "runner_repos" r
  WHERE x."repo_id" IS NULL AND x."status" <> 'completed' AND r."org_id" = x."org_id" AND r."full_name" = x."repo"
    AND r."repo_id" IS NOT NULL AND r."added_at" <= x."updated_at";--> statement-breakpoint
UPDATE "runner_runs" x SET "repo_id" = r."repo_id" FROM "runner_repos" r
  WHERE x."repo_id" IS NULL AND x."status" <> 'completed' AND r."org_id" = x."org_id" AND r."full_name" = x."repo"
    AND r."repo_id" IS NOT NULL AND r."added_at" <= x."updated_at";--> statement-breakpoint
UPDATE "runner_vms" x SET "repo_id" = r."repo_id" FROM "runner_repos" r
  WHERE x."repo_id" IS NULL AND x."finished_at" IS NULL AND r."org_id" = x."org_id" AND r."full_name" = x."repo"
    AND r."repo_id" IS NOT NULL AND r."added_at" <= x."created_at";--> statement-breakpoint
UPDATE "runner_sticky_leases" x SET "repo_id" = r."repo_id" FROM "runner_repos" r
  WHERE x."repo_id" IS NULL AND x."state" <> 'discarded' AND r."org_id" = x."org_id" AND r."full_name" = x."repo"
    AND r."repo_id" IS NOT NULL AND r."added_at" <= x."created_at";--> statement-breakpoint
UPDATE "runner_abuse_flags" x SET "repo_id" = r."repo_id" FROM "runner_repos" r
  WHERE x."repo_id" IS NULL AND r."org_id" = x."org_id" AND r."full_name" = x."repo"
    AND r."repo_id" IS NOT NULL AND r."added_at" <= x."flagged_at";--> statement-breakpoint
-- A disk takes the id under the same rule; should one repository have two
-- disks of a key (not possible by name, but kept safe), the one used last does.
UPDATE "runner_sticky_disks" d SET "repo_id" = c."repo_id" FROM (
  SELECT DISTINCT ON (x."org_id", r."repo_id", x."key") x."id", r."repo_id"
  FROM "runner_sticky_disks" x JOIN "runner_repos" r ON r."org_id" = x."org_id" AND r."full_name" = x."repo"
  WHERE x."repo_id" IS NULL AND r."repo_id" IS NOT NULL AND r."added_at" <= x."created_at"
  ORDER BY x."org_id", r."repo_id", x."key", x."last_used_at" DESC
) c WHERE d."id" = c."id";--> statement-breakpoint
CREATE UNIQUE INDEX "runner_sticky_disks_org_repo_id_key_idx" ON "runner_sticky_disks" USING btree ("org_id","repo_id","key") WHERE repo_id IS NOT NULL;--> statement-breakpoint
-- One runner_repos row per repository id per org. A rename merges rows by id
-- (service.ts carryRenames), so duplicates should not exist; if some do, the
-- index is skipped here rather than failing the migration, and the region
-- leader builds it once they are merged (repoIdFill.ts ensureRepoIdIndex).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "runner_repos" WHERE "repo_id" IS NOT NULL GROUP BY "org_id", "repo_id" HAVING count(*) > 1) THEN
    RAISE NOTICE 'runner_repos has rows sharing a repository id; runner_repos_org_repo_id_key is left for the leader to build';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "runner_repos_org_repo_id_key" ON "runner_repos" USING btree ("org_id","repo_id") WHERE repo_id IS NOT NULL;
  END IF;
END $$;
