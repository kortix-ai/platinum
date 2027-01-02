// On-demand app deployment (EXPERIMENTAL, flag-gated by flags.apps_enabled).
//
// ISOLATED module: two thin orchestration tables. An App's real state lives in
// the REUSED tables — the built rootfs is a `templates` row, the live VM is a
// `sandboxes` row — so app VMs inherit billing/metering, backup, host-loss
// failover and audit for free. We deliberately add NO columns to
// sandboxes/templates; these two tables + their FKs are the entire footprint.
//
// Removability: drop these tables (migration is additive) + delete the apps/
// dir + the wiring lines and the feature is gone with zero residue in the core
// path. Nothing in the core schema references these.

import { bigint, boolean, check, doublePrecision, pgTable, primaryKey, text, integer, jsonb, timestamp, uniqueIndex, index, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';
import type { AppRepo } from './github';

// A deploy source is a tagged union. image + source (build-from-context) +
// git (clone). Either is built from its Dockerfile, or without one by Railpack.
// Stored as jsonb so adding a kind never migrates.
export type AppSource =
  // username, token_enc: the login of its registry, encrypted; only an app has the second (apps/imageLogin.ts).
  | { kind: 'image'; image: string; username?: string; token_enc?: { n: string; c: string } }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  // token_enc: an ENCRYPTED git access token (PAT / fine-grained / installation
  // token) for PRIVATE repos. Stored encrypted (secrets vault), decrypted only
  // at build time, injected as x-access-token into the clone URL, never logged.
  // connection_id: a reusable git_connections row (PAT or GitHub App install) —
  // resolved to a fresh token at build time. Preferred over inline token_enc.
  // static_dir: only this folder of the finished build is kept, and served as an uploaded one is (isSite). spa: as below.
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; token_enc?: { n: string; c: string }; connection_id?: string; static_dir?: string; spa?: boolean }
  // static: an uploaded folder served as it is, with no VM (apps/siteUpload.ts). The key names its org.
  // spa: a path with no file and no extension answers with index.html.
  | { kind: 'static'; bundle_s3_key: string; spa?: boolean };

/** Whether a release of this source is files alone, uploaded or built: it never has a VM. */
export const isSite = (source: AppSource | undefined): boolean =>
  source?.kind === 'static' || (source?.kind === 'git' && source.static_dir !== undefined);

// runtime_env value: a secret value is encrypted at rest (EncryptedSecret shape
// {n,c}); a plain value is a string. GET masks secrets (write-only).
export type AppEnvValue = { value: string } | { secret: { n: string; c: string } };

export type DeployTrigger = 'create' | 'manual' | 'push' | 'env' | 'rollback' | 'hook';
export type DeployStepName = 'build' | 'release' | 'boot' | 'health' | 'switch';
export type DeployStep = {
  name: DeployStepName;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  started_at: string | null;
  finished_at: string | null;
};
export type DeployErrorCode = 'build_failed' | 'release_failed' | 'boot_failed' | 'health_failed' | 'quota' | 'cancelled' | 'internal';
export type DeployError = {
  code: DeployErrorCode; step: DeployStepName | null; message: string; hint: string | null;
  /** The port the app listens on in place of the one it is set to, when that is why its health check failed. */
  listens_on?: number;
};
export type DeployCommit = {
  sha: string; branch: string | null; message: string | null; author: string | null;
  /** The repository it is in, which its address does not say for good: another can be given that. Absent: not known. */
  repo?: AppRepo;
};
/**
 * A volume an app mounts, keyed by its guest path. `volume` is the volume's id,
 * never its name: a rename must not move what a release or a rollback mounts.
 */
export type AppVolumeMount = { volume: string; read_only?: boolean; subdir?: string };
export type AppVolumesMap = Record<string, AppVolumeMount>;
/** The app's shape as a release runs it: editing the app changes the next release, never the live one. */
export type ReleaseConfig = {
  /** `health_path` null, and no `health_cmd`: well while its program runs (apps/health.ts). */
  port: number; health_path: string | null; health_allow_auth: boolean;
  cpu: number | null; ram_mb: number | null; disk_gb: number | null; region: string | null;
  /** Idle minutes before the VM sleeps; null = always on. Absent on releases from before it. */
  sleep_after_minutes?: number | null;
  /** A rollback's: the app's policy its own takes the place of when it goes live (apps/state.ts switchApp). */
  sleep_replaces?: number | null;
  /**
   * Mounts belong to a release, as its port and variables do: one that is
   * removed goes away when a release without it goes live. Until then the live
   * release keeps it, through a restart, a recovery and a rebuild of a lost VM.
   * Absent: none.
   */
  volumes?: AppVolumesMap;
  /** Run once per release, in a VM of its own, before the release's VM boots (apps/worker.ts). Not part of the build. */
  release_cmd?: string[] | null;
  /**
   * Where its VMs are told to send their traces (apps/traceVars.ts). Decided once, as the release is made: each try to
   * make a VM has to ask for the same one. Absent: they are told nothing.
   */
  traces_to?: string;
  /** Where the app answers, as its VMs are told in PT_APP_URL. Decided once, as traces_to is. Absent: they are told nothing. */
  app_url?: string;
  /** Starts the app in place of the image's own command (apps/startCmd.ts). Not part of the build. Absent: the image's. */
  start_cmd?: string[] | null;
  /** Run in each of its VMs, in place of the request for `health_path`: well when it exits 0 (apps/health.ts). Absent: none. */
  health_cmd?: string[] | null;
  /**
   * Ports beside the main one, by name: the app answers on them at <slug>--<name> (sandboxProxy.ts lookupAppRoute), to
   * whom it lets in on the main one. No health check asks them. Absent: none.
   */
  ports?: Record<string, number>;
  /** How many minutes its VMs may take to start, and its release command to run (apps/limits.ts, which has the usual ones). Absent: those. */
  start_timeout_minutes?: number;
  release_timeout_minutes?: number;
  /** The cron jobs the request that queued it brought, and who sent that. They go live with it (apps/cronJobs.ts), and are gone from here once they have, or never will. */
  crons?: { by: string | null; jobs: AppCronSpec[]; /** The release they were sent with: an edit that overtakes it on its way has them too. */ of: string };
  /** The names of those that it, or the release it is made from, went live without (apps/cronJobs.ts jobsNotTaken). */
  crons_not_taken?: string[];
};
/** A cron job as a deploy brings it. What it leaves out is the usual, or stays as it is. */
export type AppCronSpec = { name: string; schedule: string; command: string[]; timezone?: string; timeout_s?: number };
/** 'sleeping': a scale-to-zero app's VM stopped for idleness, and the next request wakes it. */
export type AppHealth = 'healthy' | 'unhealthy' | 'sleeping' | 'unknown';
/** `none`: the app has no address at all (apps/routeSql.ts). */
export type AppAccessMode = 'public' | 'password' | 'token' | 'none';
/**
 * One sample of the VMs that ran: epoch seconds, CPU % of their allocation, resident MB of all of them together.
 * And of how many the memory is, and what those could have held: mem_mb is to be read against that, not against
 * what the app has now. A point from before these were kept has neither, and was of one VM.
 * mem_mb is what their host sees in use, file cache included. mem_own_mb is what their programs hold, as the VMs' own
 * kernels count it, of mem_own_limit_mb: absent unless each of them reported it.
 */
export type AppMetricPoint = { t: number; cpu_pct: number | null; mem_mb: number | null; vms?: number; mem_limit_mb?: number | null; mem_own_mb?: number; mem_own_limit_mb?: number };

/** The platform keeps the app's CPU under `cpu` percent with `min` to `max` VMs, by moving `replicas` (apps/autoscale.ts). */
export type AppAutoscale = { min: number; max: number; cpu: number };
/**
 * What became of that, times as ISO text. `last`: the last change it made. `waits`: why it adds no VM now, though one is
 * needed. `adding`: since when those of a step up are on their way. `gave_up`: when some of them never came.
 */
export type AppAutoscaleNote = { last?: { at: string; from: number; to: number; reason: string }; waits?: string; adding?: string; gave_up?: string };

/** What an app can be alerted about (apps/alertRules.ts). */
export type AppAlertKind = 'app_down' | 'deploy_failed' | 'cpu' | 'memory' | 'disk';
/**
 * What the owner chose for one alert; a field that is absent is the default's. `on_since`: when it was last turned on,
 * so that what failed while it was off stays untold.
 */
export type AppAlertSetting = { on?: boolean; on_since?: string; changed_at?: string; threshold?: number; for_minutes?: number; email?: boolean; webhook?: boolean };
export type AppAlertSettings = Partial<Record<AppAlertKind, AppAlertSetting>>;
/** Why an alert is over. Only `recovered` is mailed: the owner knows of the others. */
export type AppAlertResolution = 'recovered' | 'asleep' | 'stopped' | 'off' | 'deleted';
/**
 * What became of one notice: who it is for, and who of them has it. `to` is settled once, when the mails are taken
 * from the day's limit, and holds user ids, never addresses. `skipped`: it is not sent, and why.
 * `untold`: how many alerts like it nobody was told of. `via`: by whom, which mail provider gave no clear answer.
 */
export type AppAlertNotice = { at: string; to?: string[]; sent?: string[]; skipped?: string; untold?: number; via?: Record<string, string> };
export type AppAlertNotices = Partial<Record<'email' | 'webhook', Partial<Record<'fired' | 'resolved', AppAlertNotice>>>>;

/**
 * What an owner chose for the previews of an app's pull requests. `on_since`: since when they are made, null = not
 * now; the rest outlives that. `repo`, `address` and `connection_id` are what the app built from at that moment, empty
 * if there never was one: once it builds from anything else, its previews go. A preview gets these variables and none
 * of the app's own.
 */
export type AppPreviews = {
  on_since: string | null; on_by: string | null;
  repo: AppRepo; address: string; connection_id: string;
  runtime_env: Record<string, AppEnvValue>; build_env: Record<string, AppEnvValue>;
};
/**
 * What the code host said of a pull request, all of it from one answer: half an answer is not kept. `fork`: its branch
 * is not in the repository itself. `title` and `author` are to be read, and decide nothing.
 */
export type PullRequestFacts = { open: boolean; fork: boolean; base: string; default_branch: string; branch: string; sha: string; title: string; author: string | null };
/**
 * What became of a pull request for one app: its preview, and what the commit that is to be deployed to it `waits` for
 * (apps/previewPass.ts). `held`: the commit that is not started again unless a person asks, and `asked`: one did.
 */
export type PullRequestApp = { preview?: string; waits?: string; held?: string; asked?: true };
/**
 * Our one comment on a pull request (apps/previewComment.ts): its number, a hash of what it was last made from, and when
 * that was. No `id`: it is not known, or not whether there is one. `gone`: somebody deleted it. `went`: when a preview
 * went that it can name.
 */
export type PullRequestComment = { id?: number; hash: string; at: string; gone?: true; went?: string };

// Apps that belong together (apps/projects.ts), and the variables that all of them are given: the same maps as an
// app's own. Bounded: MAX_PROJECTS rows an organization, deleted for good with the project.
export const appProjects = pgTable('app_projects', {
  id: text('id').primaryKey(),                    // prj_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  runtimeEnv: jsonb('runtime_env').$type<Record<string, AppEnvValue>>().notNull().default({}),
  buildEnv: jsonb('build_env').$type<Record<string, AppEnvValue>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  nameUniq: uniqueIndex('app_projects_org_name_uniq').on(t.orgId, sql`lower(${t.name})`),
}));

/** The last push that was not deployed, as none of its files is in the app's watch paths (apps/watchPaths.ts). `release`: the commit of the release it came after. */
export type SkippedPush = { sha: string; message: string | null; author: string | null; files: number; at: string; release: string };

/**
 * An app's deploy hook (api/appDeployHook.ts): what its key hashes to, never the key. `volumes`: the mounts the app had,
 * of one made with a key that may not mount every volume. It ends when they change.
 */
export type AppDeployHook = { hash: string; created_at: string; volumes?: AppVolumesMap };

/** The most VMs one app runs on. */
export const MAX_REPLICAS = 10;

// An App = stable identity (app_<ulid>, org-unique slug) + source + env +
// pointers to the CURRENT live deployment/VM + a stable name-based URL.
export const apps = pgTable('apps', {
  id: text('id').primaryKey(),                    // app_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  slug: text('slug').notNull(),                   // DNS label → <slug>.apps.<domain>
  name: text('name'),
  // The project it is in; null = none. No foreign key: a deleted app keeps its row, and would keep its project.
  projectId: text('project_id'),
  source: jsonb('source').$type<AppSource>().notNull(),
  // Build-time variables (apps/env.ts). Rows from before a build value could be
  // secret hold plain strings.
  buildEnv: jsonb('build_env').$type<Record<string, AppEnvValue | string>>().notNull().default({}),
  // Runtime env (→ /etc/pt-env). Secret values encrypted at rest.
  runtimeEnv: jsonb('runtime_env').$type<Record<string, AppEnvValue>>().notNull().default({}),
  port: integer('port').notNull(),                // the app's HTTP port (health + URL front)
  // The port that was given to the app because its owner set none (apps/expose.ts takesPort). Null = they did.
  portTaken: integer('port_taken'),
  // Null = not asked over HTTP: by `health_cmd`, or else well while its program runs (apps/health.ts).
  healthPath: text('health_path').default('/'),
  // The health path may answer 401 or 403 and still pass: for an app whose every
  // path asks for a login. Off, only 2xx and 3xx pass.
  healthAllowAuth: boolean('health_allow_auth').notNull().default(false),
  cpu: integer('cpu'),
  ramMb: integer('ram_mb'),
  diskGb: integer('disk_gb'),
  region: text('region'),
  // What the next release mounts (apps/volumes.ts).
  volumes: jsonb('volumes').$type<AppVolumesMap>().notNull().default({}),
  // A command each release runs before it serves, in a VM of its own that is
  // deleted after (database migrations). Null = none. Changing it never rebuilds.
  releaseCmd: jsonb('release_cmd').$type<string[] | null>(),
  // What starts the app in place of the image's own command (apps/startCmd.ts). Null = the image's. Changing it never rebuilds.
  startCmd: jsonb('start_cmd').$type<string[] | null>(),
  // Asks whether the app is well, in place of a request for health_path (apps/health.ts). Null = none. Changing it never rebuilds.
  healthCmd: jsonb('health_cmd').$type<string[] | null>(),
  // Its ports beside `port`, by name (ReleaseConfig.ports). Null = none. Changing them never rebuilds.
  ports: jsonb('ports').$type<Record<string, number> | null>(),
  // How long a release may take to start, and its command to run (ReleaseConfig). Null = the usual time.
  startTimeoutMinutes: integer('start_timeout_minutes'),
  releaseTimeoutMinutes: integer('release_timeout_minutes'),
  // How many VMs the owner wants, 1 to MAX_REPLICAS (apps/vms.ts). No part of a release: changing it builds nothing.
  replicas: integer('replicas').notNull().default(1),
  // The range in which the platform moves `replicas` by itself. Null = it does not.
  autoscale: jsonb('autoscale').$type<AppAutoscale>(),
  // The live release + its VM. app_vms says what serves; this names one of them
  // for control planes from before that table. current_sandbox_id is denormalized so the CP
  // proxy resolves the slug → VM in one JOIN. Both null until the first deploy
  // reaches healthy.
  currentDeploymentId: text('current_deployment_id'),
  currentSandboxId: text('current_sandbox_id'),
  // The live release's number. The switch moves it forward only, in the same
  // statement as current_*, so an older deploy can never replace a newer one.
  currentSeq: integer('current_seq'),
  // Deploy on push. auto_deploy_hold is why it is paused without the user having
  // turned it off ('rollback'): the next manual deploy lifts it.
  autoDeploy: boolean('auto_deploy').notNull().default(true),
  autoDeployHold: text('auto_deploy_hold'),
  // The folders and files of the repository that a push has to touch to be deployed. Null = every push is.
  watchPaths: jsonb('watch_paths').$type<string[] | null>(),
  skippedPush: jsonb('skipped_push').$type<SkippedPush | null>(),
  deployHook: jsonb('deploy_hook').$type<AppDeployHook | null>(),
  // Scale to zero: idle this many minutes, the VM stops with its memory and the
  // next request wakes it. Null = always on. Changing it rebuilds nothing.
  sleepAfterMinutes: integer('sleep_after_minutes'),
  // The owner stopped the app: nothing but Start or a deploy of theirs wakes it.
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  // Who may open the app's URL (apps/access.ts): anyone, a visitor who knows the
  // password, a client sending the token, or nobody: it has no URL then. The secret is encrypted at rest
  // and never returned. Read by the proxy, not by a release: a change applies
  // at once, without a redeploy.
  accessMode: text('access_mode').$type<AppAccessMode>().notNull().default('public'),
  accessSecretEnc: jsonb('access_secret_enc').$type<{ n: string; c: string } | null>(),
  // Which alerts the owner changed, one entry per kind; none = every default (apps/alertRules.ts).
  alerts: jsonb('alerts').$type<AppAlertSettings>().notNull().default({}),
  // A preview is an app of its own, for one pull request of another app (apps/previewPass.ts makes it).
  // On the app that has previews: what its owner chose. Null = never turned on.
  previews: jsonb('previews').$type<AppPreviews>(),
  // On a preview: the app it is of, and its pull request. Written as its row is made and never after, so a preview
  // never becomes an ordinary app. No foreign key: erasing an organization deletes its apps in no order.
  previewOf: text('preview_of'),
  previewRepository: bigint('preview_repository', { mode: 'number' }),
  previewNumber: integer('preview_number'),
  // created | deploying | running | degraded | stopped | failed
  state: text('state').notNull().default('created'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  // Slug is unique per org among live apps — mirrors sandboxes' org-name uniq.
  // It is also unique across orgs, on lower(slug): apps_live_slug_uniq, built
  // CONCURRENTLY in migrations/2026-12-21-apps-global-slug-uniq.sql.
  replicasCk: check('apps_replicas_ck', sql`${t.replicas} between 1 and 10`),
  // A preview names all three, and has no previews of its own. One live preview per app and pull request:
  // apps_live_preview_uniq, built in migrations/2026-12-27-apps-previews-indexes.sql.
  previewCk: check('apps_preview_ck', sql`num_nonnulls(${t.previewOf}, ${t.previewRepository}, ${t.previewNumber}) in (0, 3) and (${t.previewOf} is null or ${t.previews} is null)`),
  slugUniq: uniqueIndex('apps_org_slug_uniq').on(t.orgId, t.slug).where(sql`${t.deletedAt} is null`),
}));

// A Deployment = one immutable release, and its place in the deploy queue
// (apps/worker.ts). env_snapshot, build_env and config freeze what it was made
// from, so a rollback restores that release.
export const appDeployments = pgTable('app_deployments', {
  id: text('id').primaryKey(),                    // dpl_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),                // denormalized for org-scoped queries
  seq: integer('seq').notNull(),                  // 1,2,3… human release number
  source: jsonb('source').$type<AppSource>().notNull(),
  templateId: text('template_id'),                // built rootfs (null while building)
  sandboxId: text('sandbox_id'),                  // booted VM (null until boot)
  siteId: text('site_id'),                        // a static release's files (app_sites), once all of them are stored
  // The VM the release command runs in, while it exists; null once deleted.
  releaseSandboxId: text('release_sandbox_id'),
  // Set in the statement that takes the one run of the release command, before
  // it is sent: from here it may have run, whatever becomes of the release.
  releaseSentAt: timestamp('release_sent_at', { withTimezone: true }),
  // The command's name in its VM, once the VM has said that it runs: whoever has the release next goes on waiting for it.
  releaseProcess: text('release_process'),
  envSnapshot: jsonb('env_snapshot').$type<Record<string, AppEnvValue>>(),
  buildEnv: jsonb('build_env').$type<Record<string, AppEnvValue | string>>(),
  config: jsonb('config').$type<ReleaseConfig>(), // null on releases from before the column
  // Fingerprint of everything the build reads. Two releases with the same one
  // can share a template (an environment change needs no rebuild).
  buildKey: text('build_key'),
  // queued | building | booting | checking | live | superseded | failed | cancelled (apps/state.ts)
  status: text('status').notNull().default('building'),
  trigger: text('trigger').$type<DeployTrigger>().notNull().default('manual'),
  commit: jsonb('commit').$type<DeployCommit>(),
  rollbackOf: text('rollback_of'),                // the release this one restores
  // The release this one is again: a rollback's, or the live one's when its VM
  // was lost (which is no rollback). Its release command is not run again.
  restoreOf: text('restore_of'),
  steps: jsonb('steps').$type<DeployStep[]>().notNull().default([]),
  error: jsonb('error').$type<DeployError>(),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // Set just before the URL moves: from here the deploy cannot be cancelled.
  switchingAt: timestamp('switching_at', { withTimezone: true }),
  // When this row next needs work; null = none. A finished release keeps one
  // until its VM (after the drain) and any template it must give up are deleted.
  runAt: timestamp('run_at', { withTimezone: true }),
  leaseOwner: text('lease_owner'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  vmRetiredAt: timestamp('vm_retired_at', { withTimezone: true }),
  templateDeletedAt: timestamp('template_deleted_at', { withTimezone: true }),
}, (t) => ({
  seqUniq: uniqueIndex('app_deployments_app_seq_uniq').on(t.appId, t.seq),
  // One deploy of an app at a time, in the database, not in a process.
  oneActive: uniqueIndex('app_deployments_one_active').on(t.appId).where(sql`${t.status} in ('building', 'booting', 'checking')`),
  // The releases of all apps of an organization, newest first (apps/list.ts). Read backwards; built by apps/api/migrations/2026-12-30-app-deployments-org-index.sql.
  orgIdx: index('app_deployments_org_idx').on(t.orgId, t.createdAt, t.id),
  dueIdx: index('app_deployments_due_idx').on(t.runAt).where(sql`${t.runAt} is not null`),
}));

// What a release printed: its build's output and, when its health check failed,
// the app's own log. Apart from app_deployments so listing releases never reads
// it. Bounded per release (apps/log.ts) and dropped with old releases.
export const appDeploymentLogs = pgTable('app_deployment_logs', {
  deploymentId: text('deployment_id').primaryKey().references(() => appDeployments.id, { onDelete: 'cascade' }),
  buildLog: text('build_log').notNull().default(''),
  appLog: text('app_log'),
});

// The files of a static site, as one upload of them was unpacked (apps/siteStore.ts).
// Written once and never changed: every release made from that upload points at
// it (app_deployments.site_id), a rollback included. Its bytes are under a
// storage prefix of its own, which no other site has ever used.
export const appSites = pgTable('app_sites', {
  id: text('id').primaryKey(),                    // site_<ulid>
  appId: text('app_id').notNull(),
  orgId: text('org_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// One row per file of a site, deleted with it. Bounded: at most 10,000 a site,
// and an app keeps the sites of its last ten releases that went live.
export const appSiteFiles = pgTable('app_site_files', {
  siteId: text('site_id').notNull().references(() => appSites.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),                   // no leading slash: index.html, assets/app.1a2b3c4d.js
  sha256: text('sha256').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  contentType: text('content_type').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.siteId, t.path] }),
}));

// What an app used, over all its VMs (apps/monitor.ts). One row per app, deleted
// with it; `metrics` is a ring of bounded length, never a growing log. The
// rest is the health of its VM while it has one (apps/vms.ts, WHO DECIDES).
export const appRuntime = pgTable('app_runtime', {
  appId: text('app_id').primaryKey().references(() => apps.id, { onDelete: 'cascade' }),
  health: text('health').$type<AppHealth>().notNull().default('unknown'),
  detail: text('detail'),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  healthySince: timestamp('healthy_since', { withTimezone: true }),
  unhealthySince: timestamp('unhealthy_since', { withTimezone: true }),
  // Automatic recoveries since it was last healthy for long, and when the next may run.
  restarts: integer('restarts').notNull().default(0),
  nextRestartAt: timestamp('next_restart_at', { withTimezone: true }),
  metrics: jsonb('metrics').$type<AppMetricPoint[]>().notNull().default([]),
  // More than one VM: app_vms says what serves, and how each is (apps/vms.ts).
  perVm: boolean('per_vm').notNull().default(false),
  // What the platform last did about the number of VMs: one value, written over. Null = it never did anything.
  autoscale: jsonb('autoscale').$type<AppAutoscaleNote>(),
});

// One VM of an app (apps/vms.ts), from before it is made until it is deleted.
// Bounded: at most `replicas` for each of the live release and the one on its
// way, and those that drain, each of which is a VM that still exists.
export const appVms = pgTable('app_vms', {
  id: text('id').primaryKey(),                    // avm_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  deploymentId: text('deployment_id').notNull(),  // the release it runs
  sandboxId: text('sandbox_id'),                  // written in the transaction that makes the VM
  state: text('state').$type<'starting' | 'checking' | 'ready' | 'serving' | 'draining'>().notNull().default('starting'),
  stateAt: timestamp('state_at', { withTimezone: true }).defaultNow().notNull(),
  // Draining: when its VM is deleted. Until then it finishes the requests it has.
  drainUntil: timestamp('drain_until', { withTimezone: true }),
  // Why its VM could not be made, or deleted, the last time that was tried.
  error: text('error'),
  deleteFailures: integer('delete_failures').notNull().default(0),
  health: text('health').$type<AppHealth>().notNull().default('unknown'),
  detail: text('detail'),
  // What is left of a restart the owner asked for, null = nothing (apps/state.ts VmRestart).
  restart: text('restart').$type<'cold' | 'start' | 'check'>(),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  healthySince: timestamp('healthy_since', { withTimezone: true }),
  unhealthySince: timestamp('unhealthy_since', { withTimezone: true }),
  // Automatic recoveries since it was last healthy for long, and when the next may run.
  restarts: integer('restarts').notNull().default(0),
  nextRestartAt: timestamp('next_restart_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  appIdx: index('app_vms_app_idx').on(t.appId),
  deploymentIdx: index('app_vms_deployment_idx').on(t.deploymentId),
  sandboxUniq: uniqueIndex('app_vms_sandbox_uniq').on(t.sandboxId).where(sql`${t.sandboxId} is not null`),
}));

// When an app was in trouble: one row from the moment an alert fires, updated
// when it is over. Nothing is written while things are fine.
//
// The row is also the record of what is still to be told, so an alert and its
// notices are written together or not at all: notify_at is when they are next
// looked at (null = nothing is owed), lease_until who is at it now.
//
// ONCE. An ongoing trouble has no ref, and an app has at most one open row of
// each kind. A failed deploy names its release in ref, and has one row ever,
// open or over. Both are held by an index, so of two control planes one writes it.
//
// Bounded: an app's newest 200 rows and 30 days, and the deploys that failed within 2 hours. Deleted with the app.
export const appAlertEvents = pgTable('app_alert_events', {
  id: text('id').primaryKey(),                    // ale_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  kind: text('kind').$type<AppAlertKind>().notNull(),
  ref: text('ref'),
  // The number of the release in ref: which one is newer goes by it, also when the release's own row is gone.
  refSeq: integer('ref_seq'),
  // What was measured, and the limit it went past; null for a kind without a number.
  value: doublePrecision('value'),
  threshold: doublePrecision('threshold'),
  detail: text('detail'),                         // at most 500 characters
  firedAt: timestamp('fired_at', { withTimezone: true }).defaultNow().notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolution: text('resolution').$type<AppAlertResolution>(),
  notifyAt: timestamp('notify_at', { withTimezone: true }),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  notices: jsonb('notices').$type<AppAlertNotices>().notNull().default({}),
  // Mails taken from the org's daily limit for this row, and when last.
  mailedAt: timestamp('mailed_at', { withTimezone: true }),
  mails: integer('mails').notNull().default(0),
}, (t) => ({
  openUniq: uniqueIndex('app_alert_events_open_uniq').on(t.appId, t.kind).where(sql`${t.resolvedAt} is null and ${t.ref} is null`),
  refUniq: uniqueIndex('app_alert_events_ref_uniq').on(t.kind, t.ref).where(sql`${t.ref} is not null`),
  openIdx: index('app_alert_events_open_idx').on(t.appId).where(sql`${t.resolvedAt} is null`),
  appIdx: index('app_alert_events_app_idx').on(t.appId, t.firedAt),
  orgMailedIdx: index('app_alert_events_org_mailed_idx').on(t.orgId, t.mailedAt),
  firedIdx: index('app_alert_events_fired_idx').on(t.firedAt),
  dueIdx: index('app_alert_events_due_idx').on(t.notifyAt).where(sql`${t.notifyAt} is not null`),
}));

// Since when an app has been well or in trouble, for an alert that waits for it
// to last. Here and not in a control plane's memory, so whoever leads next goes
// on from it. No row: it was never seen well, and what was broken before alerts
// existed raises none. Written only as it changes; at most one row per app and
// kind, deleted with the app.
export const appAlertState = pgTable('app_alert_state', {
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<AppAlertKind>().notNull(),
  orgId: text('org_id').notNull(),
  state: text('state').$type<'ok' | 'bad' | 'unsure'>().notNull(),
  since: timestamp('since', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.appId, t.kind] }),
}));

// A command that an app runs on a schedule (apps/cron.ts), each time in a VM of its own made from the live release.
// At most 10 an app, held by who makes one. Regional, beside the deploys it runs from.
export const appCrons = pgTable('app_crons', {
  id: text('id').primaryKey(),                    // crn_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  name: text('name').notNull(),
  schedule: text('schedule').notNull(),           // five fields or an alias (cronExpr.ts)
  timezone: text('timezone').notNull().default('UTC'),
  command: jsonb('command').$type<string[]>().notNull(),
  timeoutS: integer('timeout_s').notNull().default(300),
  // When it is next due; null = it is turned off.
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),                  // whose spend cap its runs are under
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  nameUniq: uniqueIndex('app_crons_app_name_uniq').on(t.appId, t.name),
  dueIdx: index('app_crons_due_idx').on(t.nextRunAt).where(sql`${t.nextRunAt} is not null`),
}));

export type AppCronRunStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'skipped' | 'missed' | 'cancelled';

// One time that a job was due: what became of it, and the VM it runs in.
//
// look_at is when it next needs work: until its VM has ended, so a job has no run beside one whose VM may still write.
// The index holds that, not a process.
//
// Bounded: the newest 50 of a job, none older than 30 days, 16 KiB of output each (apps/cron.ts CRON), and at most one more
// whose VM has not ended. No foreign key to the job: a deleted one leaves that one, and it goes on counting among the
// app's 10 until then (api/appCrons.ts).
export const appCronRuns = pgTable('app_cron_runs', {
  id: text('id').primaryKey(),                    // crr_<ulid>, so they sort by age
  cronId: text('cron_id').notNull(),
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  deploymentId: text('deployment_id'),            // the release it runs; null when it never came to one
  release: integer('release'),                    // that release's number
  status: text('status').$type<AppCronRunStatus>().notNull().default('running'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
  timeoutS: integer('timeout_s').notNull(),
  // As the job had it when this was admitted: an edit is for the next run. Cleared with look_at, for it can be 16 KiB.
  command: jsonb('command').$type<string[]>(),
  createdBy: text('created_by'),                  // who it is charged to: the job's maker, or who asked for it
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  // One more each time it is taken. Who took it writes to it only while this is still the number it got.
  claim: integer('claim').notNull().default(0),
  lookAt: timestamp('look_at', { withTimezone: true }),
  sandboxId: text('sandbox_id'),                  // written in the transaction that makes the VM
  sentAt: timestamp('sent_at', { withTimezone: true }), // set before the command is sent: from here it may have run
  process: text('process'),                       // what the VM calls the running command
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  exitCode: integer('exit_code'),
  error: text('error'),
  output: text('output'),
  // Skipped again and again for the same reason is one row that counts them: scheduled_at is then the last of them.
  times: integer('times').notNull().default(1),
}, (t) => ({
  cronIdx: index('app_cron_runs_cron_idx').on(t.cronId, t.id),
  appIdx: index('app_cron_runs_app_idx').on(t.appId),
  oneUniq: uniqueIndex('app_cron_runs_one_uniq').on(t.cronId).where(sql`${t.lookAt} is not null`),
  lookIdx: index('app_cron_runs_look_idx').on(t.lookAt).where(sql`${t.lookAt} is not null`),
  sandboxIdx: index('app_cron_runs_sandbox_idx').on(t.sandboxId).where(sql`${t.sandboxId} is not null`),
  createdIdx: index('app_cron_runs_created_idx').on(t.createdAt),
}));

// A pull request of a repository whose apps have previews, one row per organization: what is to be done for it, what the
// code host last said of it, and what became of it.
//
// A message adds 1 to `gen` and makes the row due, no more. The work is done after, by who holds the lease, and is over
// once `done_gen` has caught up: two messages at once are one piece of work, and one that comes meanwhile is not lost.
//
// Global, and read and written through dbGlobal only, so a preview and its row here are made in one transaction. No
// foreign key, as for a preview (above).
//
// At most 1,000 rows an organization and 20,000 in all, of 8 KiB of JSON each, and one that has nothing left to do goes
// a day after its last message: previews.ts says the numbers (PREVIEWS) and holds to them.
export const appPullRequests = pgTable('app_pull_requests', {
  // The code host's own numbers: a repository can be renamed, and its address given to another.
  repositoryId: bigint('repository_id', { mode: 'number' }).notNull(),
  number: integer('number').notNull(),
  orgId: text('org_id').notNull(),
  // The installation that reaches it. `gone`: the code host said that it is no more.
  installationId: bigint('installation_id', { mode: 'number' }).notNull(),
  gone: boolean('gone').notNull().default(false),
  gen: integer('gen').notNull().default(1),
  doneGen: integer('done_gen').notNull().default(0),
  eventAt: timestamp('event_at', { withTimezone: true }),   // when the last message came, or a person asked for a deploy; null = none did
  nextAt: timestamp('next_at', { withTimezone: true }),     // when it next needs work; null = never
  leaseToken: text('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  said: jsonb('said').$type<PullRequestFacts>(),            // null = it was not asked yet, or never answered
  saidAt: timestamp('said_at', { withTimezone: true }),
  // By the id of the app whose previews are on.
  apps: jsonb('apps').$type<Record<string, PullRequestApp>>().notNull().default({}),
  comment: jsonb('comment').$type<PullRequestComment>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // Repository first: a message names that and the pull request, and not whose apps they are.
  pk: primaryKey({ columns: [t.repositoryId, t.number, t.orgId] }),
  dueIdx: index('app_pull_requests_due_idx').on(t.nextAt).where(sql`${t.nextAt} is not null`),
}));

/** How a target takes lines: OTLP over HTTP as protobuf, or an object of JSON a line. */
export type AppLogTargetFormat = 'otlp' | 'jsonl';
export type AppLogTargetStatus = 'ok' | 'failing' | 'off';

// Where an organization wants the log lines of its apps sent: a place of its own, for all its apps or for one.
//
// The address and the headers are one ciphertext, bound to this row: either can hold a token. `host` and `header_names`
// are what is shown of them. An organization has as many as there are slots, whatever the code does.
//
// Global, and read and written through dbGlobal only: its apps can run in any region. A row here is deleted for good. An
// app that is deleted stays as a row, so who deletes it has to delete these.
export const appLogTargets = pgTable('app_log_targets', {
  id: text('id').primaryKey(),                    // alt_<ulid>
  orgId: text('org_id').notNull(),
  slot: integer('slot').notNull(),
  // Null = all apps of the organization, also those to come.
  appId: text('app_id').references(() => apps.id, { onDelete: 'cascade' }),
  format: text('format').$type<AppLogTargetFormat>().notNull(),
  host: text('host').notNull(),
  headerNames: jsonb('header_names').$type<string[]>().notNull().default([]),
  secretEnc: jsonb('secret_enc').$type<{ v: 2; n: string; c: string }>().notNull(),
  // Goes up with every change (logTargets.ts nextRev). What a box says of a target is about one of these, so a change starts one anew that was off.
  rev: integer('rev').notNull().default(1),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  slotUniq: uniqueIndex('app_log_targets_slot_uniq').on(t.orgId, t.slot),
  slotCheck: check('app_log_targets_slot_check', sql`${t.slot} between 1 and 3`),
  formatCheck: check('app_log_targets_format_check', sql`${t.format} in ('otlp', 'jsonl')`),
}));

// How a target does, as each box that sends to it last said: written over, never added to, once a minute at most. So one
// row for a target and box, and one that was not written for two days is of a target or box that is gone, and goes. That
// a target is off is said in one more, of the box '': one for a target, by the primary key, and it stays while that is so.
// The region that sends has it, so there is no foreign key.
export const appLogTargetState = pgTable('app_log_target_state', {
  targetId: text('target_id').notNull(),
  box: text('box').notNull(),
  orgId: text('org_id').notNull(),
  rev: integer('rev').notNull(),
  status: text('status').$type<AppLogTargetStatus>().notNull(),
  since: timestamp('since', { withTimezone: true }).notNull(),
  // Why the last request failed: the HTTP status, or a word of ours. Never what the receiver wrote.
  httpStatus: integer('http_status'),
  error: text('error'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  // Since this box first had the target.
  sentLines: bigint('sent_lines', { mode: 'number' }).notNull().default(0),
  sentBytes: bigint('sent_bytes', { mode: 'number' }).notNull().default(0),
  droppedLines: bigint('dropped_lines', { mode: 'number' }).notNull().default(0),
  waitingBytes: bigint('waiting_bytes', { mode: 'number' }).notNull().default(0),
  oldestAt: timestamp('oldest_at', { withTimezone: true }),
  seenAt: timestamp('seen_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.targetId, t.box] }),
}));

// A reusable git provider connection, per org. Two kinds:
//   'pat'                      — token_enc = encrypted {pat}
//   'github_app_installation'  — token_enc = {} (minted just-in-time from
//                                installation_id via the App private key)
// Referenced by a git AppSource's connection_id → resolved to a fresh clone
// token at build time. Isolated + additive; drop with the apps feature.
type GitConnectionKind = 'pat' | 'github_app_installation';
export const gitConnections = pgTable('git_connections', {
  id: text('id').primaryKey(),                        // gc_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  provider: text('provider').notNull().default('github'),
  kind: text('kind').$type<GitConnectionKind>().notNull(),
  name: text('name'),                                 // user-facing label
  accountLogin: text('account_login'),                // GitHub user/org the creds belong to
  tokenEnc: jsonb('token_enc').$type<{ n: string; c: string }>(),   // encrypted {pat} for kind='pat'
  installationId: integer('installation_id'),         // for kind='github_app_installation'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgIdx: index('git_connections_org_idx').on(t.orgId),
}));

// A hostname of the customer's own that serves an app (apps/domains.ts). Added
// as pending with a token; verified once DNS carries the token and points at
// the app. At most one verified or active row per hostname across every org,
// held by the partial unique index, so a pending claim can never squat a name
// someone else proved. Its DNS is looked at again for as long as it serves, and
// it is suspended once that has been wrong for days (apps/domainChecks.ts):
// checked_at and failures are of confirmed answers only. Bounded: MAX_CUSTOM_DOMAINS_PER_APP rows per app, and
// deleted with the app (cascade, and by hand on the app's soft delete).
export type CustomDomainStatus = 'pending' | 'verified' | 'active' | 'suspended';
export const appCustomDomains = pgTable('app_custom_domains', {
  id: text('id').primaryKey(),                        // dom_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  hostname: text('hostname').notNull(),               // lowercase FQDN, no trailing dot
  verificationToken: text('verification_token').notNull(),
  status: text('status').$type<CustomDomainStatus>().notNull().default('pending'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }), // null unless it serves
  failingSince: timestamp('failing_since', { withTimezone: true }),
  failures: integer('failures').notNull().default(0),
  checkCode: text('check_code'),                      // why it is failing, or was suspended
  checkError: text('check_error'),
  // Another domain of this app that visitors of this one are sent to. Only while that one serves and sends nobody on
  // itself, which is asked at every read (routeSql.ts): else this domain serves the app.
  redirectTo: text('redirect_to').references((): AnyPgColumn => appCustomDomains.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // Hostname first: it is also how a hostname's rows are found, whatever their status.
  hostnameAppUniq: uniqueIndex('app_custom_domains_hostname_app_uniq').on(t.hostname, t.appId),
  verifiedHostnameUniq: uniqueIndex('app_custom_domains_verified_hostname_uniq').on(t.hostname).where(sql`${t.status} in ('verified', 'active')`),
  appIdx: index('app_custom_domains_app_idx').on(t.appId),
  dueIdx: index('app_custom_domains_due_idx').on(t.nextCheckAt).where(sql`${t.nextCheckAt} is not null`),
}));
