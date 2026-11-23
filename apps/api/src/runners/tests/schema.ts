// Runners test analytics (runners/tests): the reports runner jobs upload
// (JUnit XML, go test -json, TAP), one row per test result, and one row per
// distinct test with its running flakiness.
//
// Times here are epoch milliseconds in bigint: the flaky score's decay is
// arithmetic on them (ingest.ts), and the Tests page reads them as numbers.
// Every table but the tokens' is the org's; reads filter on org_id.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import {
  pgTable, text, bigint, bigserial, boolean, integer, doublePrecision, timestamp, index, uniqueIndex, check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization, bauthUser } from '../../auth/schema';

const big = (name: string) => bigint(name, { mode: 'number' });
const ms = big;

/**
 * Upload credentials, one per runner VM, minted when its runner is spawned
 * (token.ts). Only the SHA-256 is stored, so a read of this table cannot
 * upload anything. A token is bound to one org, one repository and one runner
 * (so one job: a runner takes exactly one).
 */
export const runnerTestTokens = pgTable('runner_test_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  repo: text('repo').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  runnerName: text('runner_name').notNull(),
  createdAt: ms('created_at').notNull(),
  expiresAt: ms('expires_at').notNull(),
  uploads: integer('uploads').notNull().default(0),
}, (t) => ({
  orgRunner: index('runner_test_tokens_org_runner_idx').on(t.orgId, t.runnerName),
  expires: index('runner_test_tokens_expires_idx').on(t.expiresAt),
}));

/**
 * One uploaded report file. The post-job hook and an explicit upload step may
 * send the same file: (org, runner, content hash) makes the second a no-op.
 */
export const runnerTestUploads = pgTable('runner_test_uploads', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: a rename keeps it.
  repoId: big('repo_id'),
  branch: text('branch'),
  sha: text('sha'),
  workflow: text('workflow'),
  jobName: text('job_name'),
  // GitHub's job id, once the job is on record (it may arrive after the upload).
  jobId: big('job_id'),
  runId: big('run_id'),
  runAttempt: integer('run_attempt').notNull().default(1),
  runnerName: text('runner_name').notNull(),
  filename: text('filename'),
  format: text('format').notNull(),
  sha256: text('sha256').notNull(),
  bytes: integer('bytes').notNull(),
  tests: integer('tests').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  flaky: integer('flaky').notNull().default(0),
  createdAt: ms('created_at').notNull(),
}, (t) => ({
  once: uniqueIndex('runner_test_uploads_org_runner_sha_idx').on(t.orgId, t.runnerName, t.sha256),
  orgCreated: index('runner_test_uploads_org_created_idx').on(t.orgId, t.createdAt.desc()),
  runner: index('runner_test_uploads_org_runner_idx').on(t.orgId, t.runnerName),
}));

/**
 * One distinct test of a repository; test_key is suite + name, the identity a
 * test keeps across runs. flaky_score is a count of flake events that halves
 * every half-life: its value at time t is
 *   flaky_score * 0.5 ^ ((t - score_at) / half-life)
 * so it is only rewritten when a new flake lands. One test per (org,
 * repository id, key) once the id is known, per (org, name, key) before.
 */
export const runnerTestCases = pgTable('runner_test_cases', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  repo: text('repo').notNull(),
  repoId: big('repo_id'),
  testKey: text('test_key').notNull(),
  suite: text('suite').notNull(),
  name: text('name').notNull(),
  file: text('file'),
  firstSeen: ms('first_seen').notNull(),
  lastSeen: ms('last_seen').notNull(),
  runs: integer('runs').notNull().default(0),
  fails: integer('fails').notNull().default(0),
  skips: integer('skips').notNull().default(0),
  flakes: integer('flakes').notNull().default(0),
  lastStatus: text('last_status').notNull(),
  lastFailureAt: ms('last_failure_at'),
  lastMessage: text('last_message'),
  lastFlakeAt: ms('last_flake_at'),
  flakyScore: doublePrecision('flaky_score').notNull().default(0),
  scoreAt: ms('score_at').notNull().default(0),
  // Marked quarantined by an owner or admin (a label: nothing skips the test).
  quarantinedAt: ms('quarantined_at'),
  quarantinedBy: text('quarantined_by').references(() => bauthUser.id, { onDelete: 'set null' }),
}, (t) => ({
  byName: uniqueIndex('runner_test_cases_org_repo_key_idx').on(t.orgId, t.repo, t.testKey),
  byId: uniqueIndex('runner_test_cases_org_repo_id_key_idx').on(t.orgId, t.repoId, t.testKey).where(sql`repo_id IS NOT NULL`),
  orgSeen: index('runner_test_cases_org_seen_idx').on(t.orgId, t.lastSeen.desc()),
}));

/** One result of one test in one uploaded report. */
export const runnerTestResults = pgTable('runner_test_results', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  caseId: big('case_id').notNull().references(() => runnerTestCases.id, { onDelete: 'cascade' }),
  uploadId: big('upload_id').notNull().references(() => runnerTestUploads.id, { onDelete: 'cascade' }),
  repo: text('repo').notNull(),
  repoId: big('repo_id'),
  sha: text('sha'),
  status: text('status').notNull(),
  durationMs: integer('duration_ms'),
  // Disagreed with the previous result on the same commit, or the framework
  // retried it into a pass (Surefire's flakyFailure).
  flaky: boolean('flaky').notNull().default(false),
  retries: integer('retries').notNull().default(0),
  message: text('message'),
  t: ms('t').notNull(),
}, (t) => ({
  status: check('runner_test_results_status_check', sql`${t.status} IN ('passed', 'failed', 'skipped')`),
  caseT: index('runner_test_results_case_t_idx').on(t.orgId, t.caseId, t.t.desc()),
  orgT: index('runner_test_results_org_t_idx').on(t.orgId, t.t.desc()),
  // Flake detection: the last outcome of a test on a commit.
  sha: index('runner_test_results_sha_idx').on(t.orgId, t.repo, t.sha, t.caseId, t.t.desc()),
  upload: index('runner_test_results_upload_idx').on(t.uploadId),
}));

/** An org's test analytics settings; no row reads as the defaults. */
export const runnerTestSettings = pgTable('runner_test_settings', {
  orgId: text('org_id').primaryKey().references(() => bauthOrganization.id),
  // The org's runner VMs get upload tokens and their reports are stored.
  collect: boolean('collect').notNull().default(true),
  // The flaky score at which a test is suggested for quarantine.
  flakyThreshold: doublePrecision('flaky_threshold').notNull().default(2),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
