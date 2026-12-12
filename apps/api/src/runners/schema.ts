// Runners: GitHub Actions jobs run on one ephemeral sandbox each, through a
// GitHub App installed on the customer's GitHub account.
//
// Every row belongs to one Platinum org. GitHub's ids (installation, repo,
// run, job, runner) are global numbers and stored as bigint; rows that GitHub
// numbers carry (org_id, github id) as their key, so the same GitHub id seen
// by two orgs is two rows and a write for one org can never land on another's.
// The one exception is runner_installations: an installation is linked to at
// most one org, and its global id being the key is what enforces that.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import {
  pgTable, text, bigint, bigserial, boolean, integer, jsonb, real, timestamp, index, uniqueIndex, primaryKey, foreignKey, check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization, bauthUser } from '../auth/schema';

const ts = (name: string) => timestamp(name, { withTimezone: true });
const big = (name: string) => bigint(name, { mode: 'number' });

/** A GitHub App installation linked to an org. Its repositories are that org's. */
export const runnerInstallations = pgTable('runner_installations', {
  installationId: big('installation_id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  accountLogin: text('account_login').notNull(),
  accountId: big('account_id'),
  accountType: text('account_type').notNull().default('Organization'),   // 'Organization' | 'User'
  // 'all' | 'selected', as GitHub reports it.
  repositorySelection: text('repository_selection'),
  // 'verified': the installer's GitHub token listed the installation and its
  // repositories; 'manual': an operator linked it; 'legacy': imported.
  linkMethod: text('link_method').notNull(),
  linkedBy: text('linked_by').references(() => bauthUser.id, { onDelete: 'set null' }),
  linkedAt: ts('linked_at').defaultNow().notNull(),
  suspendedAt: ts('suspended_at'),
  // The repositories a suspension switched off, so unsuspending restores exactly those.
  suspendedRepos: text('suspended_repos').array().notNull().default(sql`'{}'::text[]`),
  createdAt: ts('created_at').defaultNow().notNull(),
}, (t) => ({
  org: index('runner_installations_org_idx').on(t.orgId),
}));

/** A repository an installation grants. Only enabled ones get runners. */
export const runnerRepos = pgTable('runner_repos', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  fullName: text('full_name').notNull(),                       // owner/name, as GitHub spells it
  repoId: big('repo_id'),
  ownerId: big('owner_id'),
  ownerType: text('owner_type').notNull().default('User'),
  private: boolean('private').notNull().default(true),
  defaultBranch: text('default_branch'),
  // Null once the installation no longer grants it (or is gone): the row stays
  // so its jobs keep a name, disabled.
  installationId: big('installation_id'),
  enabled: boolean('enabled').notNull().default(false),
  addedAt: ts('added_at').defaultNow().notNull(),
  // Its runner VMs mount the repository's sticky disk (runners/sticky.ts).
  stickyDisk: boolean('sticky_disk').notNull().default(false),
  // Minutes a runner VM is kept after a failed job, for a debug shell; 0 is off (runners/debugShell.ts).
  debugHoldMinutes: integer('debug_hold_minutes').notNull().default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.fullName], name: 'runner_repos_pkey' }),
  // Named: the generated name runs past Postgres's 63 characters.
  installationFk: foreignKey({
    columns: [t.installationId], foreignColumns: [runnerInstallations.installationId], name: 'runner_repos_installation_id_fk',
  }).onDelete('set null'),
  installation: index('runner_repos_installation_idx').on(t.installationId),
  // One row per GitHub repository per org. Partial: rows from before ids were
  // recorded have none. The hand migration 2026-11-23-runner-repo-id-indexes.sql builds it only when no rows break it;
  // otherwise the leader builds it once they are merged (repoIdFill.ts).
  byId: uniqueIndex('runner_repos_org_repo_id_key').on(t.orgId, t.repoId).where(sql`repo_id IS NOT NULL`),
}));

/**
 * A GitHub workflow run, as its latest attempt: created_at is that attempt's
 * start, so a re-run lists when it ran. updated_at is when the row was last written.
 */
export const runnerRuns = pgTable('runner_runs', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  id: big('id').notNull(),                                     // GitHub run id
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  workflow: text('workflow').notNull(),
  runNumber: integer('run_number'),
  runAttempt: integer('run_attempt').notNull().default(1),
  event: text('event'),
  title: text('title'),
  actor: text('actor'),
  actorAvatar: text('actor_avatar'),
  headBranch: text('head_branch'),
  headSha: text('head_sha'),
  prNumber: integer('pr_number'),
  status: text('status').notNull(),
  conclusion: text('conclusion'),
  htmlUrl: text('html_url'),
  createdAt: ts('created_at').notNull(),
  startedAt: ts('started_at'),
  completedAt: ts('completed_at'),
  updatedAt: ts('updated_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.id], name: 'runner_runs_pkey' }),
  orgCreated: index('runner_runs_org_created_idx').on(t.orgId, t.createdAt.desc()),
  orgRepoWorkflow: index('runner_runs_org_repo_workflow_idx').on(t.orgId, t.repo, t.workflow, t.createdAt.desc()),
}));

/** A GitHub Actions job that asked for one of the runner labels. */
export const runnerJobs = pgTable('runner_jobs', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  id: big('id').notNull(),                                     // GitHub job id
  runId: big('run_id').notNull(),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  workflow: text('workflow'),
  name: text('name').notNull(),
  label: text('label').notNull(),
  // queued -> in_progress -> completed; 'waiting', 'requested' and 'pending' come before queued.
  status: text('status').notNull(),
  conclusion: text('conclusion'),
  htmlUrl: text('html_url'),
  headBranch: text('head_branch'),
  headSha: text('head_sha'),
  createdAt: ts('created_at').notNull(),
  startedAt: ts('started_at'),
  completedAt: ts('completed_at'),
  runnerName: text('runner_name'),
  sandboxId: text('sandbox_id'),
  // When the job was first seen queued, and through what ('webhook', 'poll').
  seenAt: ts('seen_at'),
  seenVia: text('seen_via'),
  updatedAt: ts('updated_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.id], name: 'runner_jobs_pkey' }),
  orgCreated: index('runner_jobs_org_created_idx').on(t.orgId, t.createdAt.desc()),
  queue: index('runner_jobs_queue_idx').on(t.orgId, t.repo, t.label, t.status),
  run: index('runner_jobs_org_run_idx').on(t.orgId, t.runId),
  runner: index('runner_jobs_runner_name_idx').on(t.runnerName),
}));

/** One row per runner VM: the sandbox, and the one job it serves. */
export const runnerVms = pgTable('runner_vms', {
  // No .references() to sandboxes: db/schema.ts re-exports this file, so the
  // import would be a cycle (same call as browsers.sandbox_id).
  sandboxId: text('sandbox_id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  label: text('label').notNull(),
  runnerName: text('runner_name').notNull(),
  state: text('state').notNull(),
  // The stages, in order: the scale decision that reserved it, the spawn
  // starting (created_at), the sandbox create request, the sandbox running,
  // the runner registered (ready_at), its job seen in progress (busy_at), a
  // hold keeping it past its job (held_at), and the reap (finished_at).
  decidedAt: ts('decided_at'),
  createdAt: ts('created_at').defaultNow().notNull(),
  createRequestedAt: ts('create_requested_at'),
  runningAt: ts('running_at'),
  readyAt: ts('ready_at'),
  busyAt: ts('busy_at'),
  heldAt: ts('held_at'),
  // A debug hold keeps the VM until then; a release sets it to now (runners/debugShell.ts).
  holdUntil: ts('hold_until'),
  finishedAt: ts('finished_at'),
  reason: text('reason'),
  // What asked for it ('webhook', 'poll', 'warm', ...).
  spawnWhy: text('spawn_why'),
  jobId: big('job_id'),
  ghRunnerId: big('gh_runner_id'),
  // The host pool asked for and the one the VM landed in.
  poolRequested: text('pool_requested'),
  pool: text('pool'),
  // Guest vCPUs the VM booted with; null reads as the label's size.
  guestVcpu: integer('guest_vcpu'),
  // The start trace this VM's spans go under (runners/trace.ts): the trace of
  // the queued job it was started for. Null: started before traces, or for no job.
  traceId: text('trace_id'),
}, (t) => ({
  orgCreated: index('runner_vms_org_created_idx').on(t.orgId, t.createdAt.desc()),
  state: index('runner_vms_org_repo_label_state_idx').on(t.orgId, t.repo, t.label, t.state),
}));

/**
 * Start traces (runners/trace.ts): one row per span of a job's way from
 * queued to its first step, each with the clock it was read on (the control
 * plane's, the database's, the host's, the guest's or GitHub's) as it was
 * read. Clock offsets are spans of their own (`clock.<name>`), applied when
 * the trace is read. A span is recorded once: the first write wins.
 */
export const runnerTraceSpans = pgTable('runner_trace_spans', {
  traceId: text('trace_id').notNull(),
  span: text('span').notNull(),
  orgId: text('org_id'),
  at: ts('at').notNull(),
  // cp | db | host | guest | github
  source: text('source').notNull(),
  // The clock read: 'cp', 'db', 'host:<host id>', 'guest:<sandbox id>', 'github'.
  clock: text('clock').notNull(),
  attrs: jsonb('attrs'),
  recordedAt: ts('recorded_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.traceId, t.span], name: 'runner_trace_spans_pkey' }),
  recorded: index('runner_trace_spans_recorded_idx').on(t.recordedAt),
}));

/** Webhook deliveries already handled (`sha256:` and the signed body's hash, else X-GitHub-Delivery), so a redelivery is acknowledged and dropped. */
export const runnerWebhookDeliveries = pgTable('runner_webhook_deliveries', {
  id: text('id').primaryKey(),
  // Null until (or unless) the delivery resolves to an org.
  orgId: text('org_id').references(() => bauthOrganization.id, { onDelete: 'set null' }),
  receivedAt: ts('received_at').defaultNow().notNull(),
  kind: text('kind'),
  jobId: big('job_id'),
  action: text('action'),
}, (t) => ({
  received: index('runner_webhook_deliveries_received_idx').on(t.receivedAt),
}));

/** Spawns that never produced a runner, with why. */
export const runnerSpawnFailures = pgTable('runner_spawn_failures', {
  id: text('id').primaryKey(),                                 // rsf_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  failedAt: ts('failed_at').defaultNow().notNull(),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  label: text('label').notNull(),
  sandboxId: text('sandbox_id'),
  attempts: integer('attempts').notNull(),
  reason: text('reason').notNull(),
  // The queued job a label refusal is about (a label the org cannot run is
  // recorded once per job); null for a spawn that failed.
  jobId: big('job_id'),
}, (t) => ({
  orgFailed: index('runner_spawn_failures_org_failed_idx').on(t.orgId, t.failedAt.desc()),
}));

/**
 * A sticky disk: a volume per (org, repository, key) that persists between
 * jobs (runners/sticky.ts). volume_id is the current version. No job ever
 * mounts it: each job mounts its own fork (a lease), and the fork of a job
 * that succeeded becomes the next version, the last finished job winning.
 */
export const runnerStickyDisks = pgTable('runner_sticky_disks', {
  id: text('id').primaryKey(),                                 // rsd_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  repo: text('repo').notNull(),
  // The repository the disk is for: a disk is only ever mounted by the
  // repository with this id, so a new repository at an old one's name never
  // gets the old one's data. Null: a disk from before ids, matched by name.
  repoId: big('repo_id'),
  key: text('key').notNull(),
  // Null until a first job's copy is promoted.
  volumeId: text('volume_id'),
  generation: integer('generation').notNull().default(0),
  // When the job whose copy is the current version finished: orders last-writer-wins.
  committedAt: ts('committed_at'),
  lastUsedAt: ts('last_used_at').defaultNow().notNull(),
  createdAt: ts('created_at').defaultNow().notNull(),
}, (t) => ({
  orgRepoKey: uniqueIndex('runner_sticky_disks_org_repo_key_idx').on(t.orgId, t.repo, t.key),
  orgRepoIdKey: uniqueIndex('runner_sticky_disks_org_repo_id_key_idx').on(t.orgId, t.repoId, t.key).where(sql`repo_id IS NOT NULL`),
}));

/**
 * One job's copy of a sticky disk: a fork made at spawn and mounted into one
 * runner VM. Every volume a sticky disk ever owns is one lease's, so the
 * lease is also how a replaced or discarded copy is deleted (state discarding,
 * retried until the volume layer confirms).
 *
 *   forking     the row exists; the fork is being made
 *   leased      the fork exists and is (or is about to be) mounted in its VM
 *   current     promoted: it is the disk's volume_id
 *   discarding  to delete (a failed job, a replaced version, a deleted disk)
 *   discarded   deleted
 */
export const runnerStickyLeases = pgTable('runner_sticky_leases', {
  id: text('id').primaryKey(),                                 // rsl_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  diskId: text('disk_id').references(() => runnerStickyDisks.id, { onDelete: 'set null' }),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  key: text('key').notNull(),
  volumeId: text('volume_id'),
  baseGeneration: integer('base_generation').notNull(),
  runnerName: text('runner_name').notNull(),
  sandboxId: text('sandbox_id'),
  jobId: big('job_id'),
  conclusion: text('conclusion'),
  state: text('state').notNull(),
  reason: text('reason'),
  attempts: integer('attempts').notNull().default(0),
  // A named cache's copy (runners/apiCaches.ts, repo API_CACHE_REPO): where the
  // runner VM mounts it, and when POST /v1/sandboxes/:id/runner/finish ended
  // it (conclusion success|failure). Null on a sticky disk's copies.
  mountPath: text('mount_path'),
  finishedAt: ts('finished_at'),
  createdAt: ts('created_at').defaultNow().notNull(),
  updatedAt: ts('updated_at').defaultNow().notNull(),
}, (t) => ({
  orgCreated: index('runner_sticky_leases_org_created_idx').on(t.orgId, t.createdAt.desc()),
  open: index('runner_sticky_leases_open_idx').on(t.state).where(sql`state IN ('forking', 'leased', 'discarding')`),
  runner: index('runner_sticky_leases_runner_name_idx').on(t.runnerName),
}));

/**
 * A runner VM whose usage looked like abuse to the guard (runners/abuse.ts):
 * one row per VM per kind. Flagged for an operator, never acted on by itself;
 * the operator reviews it in /_admin (and may stop the VM or suspend the org).
 */
export const runnerAbuseFlags = pgTable('runner_abuse_flags', {
  id: text('id').primaryKey(),                                 // raf_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  sandboxId: text('sandbox_id').notNull(),
  repo: text('repo').notNull(),
  // GitHub's repository id when known: the identity (a name can change, or be
  // taken by another repository). repo is the name it was recorded under.
  repoId: big('repo_id'),
  label: text('label').notNull(),
  jobId: big('job_id'),
  // 'cpu': every vCPU pinned and flat with nothing else moving, the shape of a miner.
  kind: text('kind').notNull(),
  detail: text('detail').notNull(),
  flaggedAt: ts('flagged_at').defaultNow().notNull(),
  reviewedAt: ts('reviewed_at'),
  reviewedBy: text('reviewed_by'),
  // 'confirmed' | 'dismissed', set with reviewed_at.
  resolution: text('resolution'),
}, (t) => ({
  once: uniqueIndex('runner_abuse_flags_sandbox_kind_idx').on(t.sandboxId, t.kind),
  flagged: index('runner_abuse_flags_flagged_idx').on(t.flaggedAt.desc()),
  org: index('runner_abuse_flags_org_idx').on(t.orgId, t.flaggedAt.desc()),
}));

/**
 * One heartbeat sample of a busy runner VM (runners/rightsize.ts): what its job
 * used, for the per-job resource view and Rightsize. The guard records it
 * (runners/abuse.ts); kept for rightsize.ts RETENTION_DAYS.
 */
export const runnerMetricPoints = pgTable('runner_metric_points', {
  sandboxId: text('sandbox_id').notNull(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  t: ts('t').notNull(),
  // vCPUs busy, 0..vcpus.
  cpu: real('cpu').notNull(),
  // The VM's vCPUs when sampled.
  vcpus: integer('vcpus').notNull(),
  memBytes: big('mem_bytes'),
  diskUsedBytes: big('disk_used_bytes'),
}, (t) => ({
  pk: primaryKey({ columns: [t.sandboxId, t.t] }),
  orgT: index('runner_metric_points_org_t_idx').on(t.orgId, t.t),
  t: index('runner_metric_points_t_idx').on(t.t),
}));

/**
 * Runner image versions (runners/images/pipeline.ts): every template the
 * rebuild built, how its boot check went, and which one each image key
 * boots now. The controller resolves label -> image -> the promoted row's
 * template (image.ts), and the pinned recipe's name while none is promoted.
 *
 * `image` is an image key ('2404', '2204') for the global runner images, or
 * `warm:<org id>:<repository id>:<image>` for a repository's warm template
 * (runners/images/warm.ts), which is that org's own template (org_id).
 *
 *   building     the template is being built
 *   testing      built; a VM from it is running the boot check
 *   promoted     what new VMs of this image boot (at most one per image)
 *   failed       the build or the boot check failed, or rolled back from
 *   interrupted  stopped by a restart or a leader change; retried at once
 *   retired      was promoted, replaced since; kept for rollback until pruned
 *                (deleted_at: its template is gone, rollback refuses it)
 */
export const runnerImages = pgTable('runner_images', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  image: text('image').notNull(),
  version: text('version').notNull(),
  // The template's name, and its id once the build was queued.
  template: text('template').notNull(),
  templateId: text('template_id'),
  // null: a global template (the runner images); an org: its warm template.
  // No foreign key: an org's removal must never wait on its image history.
  orgId: text('org_id'),
  status: text('status').notNull(),
  // scheduled | manual | warm
  source: text('source').notNull(),
  // The recipe's name without a rebuild stamp: what changes when the spec does.
  spec: text('spec'),
  tools: jsonb('tools').notNull().default(sql`'{}'::jsonb`),
  smoke: jsonb('smoke'),
  error: text('error'),
  createdAt: ts('created_at').defaultNow().notNull(),
  updatedAt: ts('updated_at').defaultNow().notNull(),
  promotedAt: ts('promoted_at'),
  retiredAt: ts('retired_at'),
  deletedAt: ts('deleted_at'),
}, (t) => ({
  version: uniqueIndex('runner_images_image_version_idx').on(t.image, t.version),
  onePromoted: uniqueIndex('runner_images_one_promoted_idx').on(t.image).where(sql`status = 'promoted'`),
  byImage: index('runner_images_image_created_idx').on(t.image, t.createdAt.desc()),
  status: check('runner_images_status_check', sql`${t.status} IN ('building', 'testing', 'promoted', 'failed', 'interrupted', 'retired')`),
}));

/**
 * "Rebuild now" for one image key: the scheduled workflow and operators
 * record it on any instance, and the region leader's loop picks it up (builds
 * only ever run there, one at a time). `force`: build even when the spec is
 * unchanged (a fresh apt layer).
 */
export const runnerImageRequests = pgTable('runner_image_requests', {
  image: text('image').primaryKey(),
  requestedAt: ts('requested_at').defaultNow().notNull(),
  requestedBy: text('requested_by').notNull(),
  force: boolean('force').notNull().default(false),
});
