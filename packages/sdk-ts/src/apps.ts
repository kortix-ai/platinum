// Apps: a long-running service built from an image, an uploaded build context
// or a git repository, behind a stable URL (/v1/apps). Each create, edit,
// deploy or rollback queues a release; the API builds it, boots it, checks its
// health path and switches the URL to it. `waitForLive` sends the change once and
// then asks for its release until that has ended: one that does not go live is
// then an error carrying the release.
//
// Environment values may be secret: a secret is encrypted at rest and never
// comes back (`runtime_env.KEY` reads `{ secret: true }`). An edit leaves a
// stored secret it does not name as it is, removes a plain value it does not
// name, and `null` removes either.

import type { components, operations } from './generated/schema.js';
import type { Platinum, RequestOptions } from './index.js';
import { PlatinumConnectionError, PlatinumError, ValidationError } from './errors.js';
import { resourceIdSegment } from './resource-id.js';
import { retryRuntime } from './retry.js';

/** The states an app is in. */
export const APP_STATES = ['created', 'deploying', 'running', 'sleeping', 'degraded', 'stopped', 'failed'] as const;
export type AppState = typeof APP_STATES[number];

/** What the app's health checks last saw. */
export const APP_HEALTHS = ['healthy', 'unhealthy', 'sleeping', 'unknown'] as const;
export type AppHealth = typeof APP_HEALTHS[number];

/** A release's status, from queued to the end it reached. */
export type AppDeploymentStatus = 'queued' | 'building' | 'booting' | 'checking' | 'live' | 'superseded' | 'failed' | 'cancelled';

/** Where a release is built from. An image must be pinned (a tag other than
 *  `latest`, or a digest). When its registry asks for a login, give `username`
 *  and `token`, its password or access token (write-only). Without them the app
 *  keeps the login it has for that repository; `token: null` removes it. `source` is a build context uploaded through
 *  /v1/templates/from-build/presign. `git` clones `repo` at `ref` (its default
 *  branch when omitted); a private repository needs `token` (write-only) or a
 *  `connection_id` from `apps.connections`. */
export type AppSource =
  | { kind: 'image'; image: string; username?: string; token?: string | null }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; token?: string | null; connection_id?: string };

/** A source as the API shows it: a token is never returned, only whether one is stored. */
export type AppSourceView =
  | { kind: 'image'; image: string; username?: string; has_token?: boolean }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; connection_id?: string; has_token: boolean };

/** One environment value to store. A bare string is a plain value. */
export type AppEnvValue = string | { value: string; secret?: boolean };
/** One environment edit: a new value, `{ keep: true }` to leave a stored one as it is, or `null` to remove it. */
export type AppEnvEdit = AppEnvValue | { keep: true } | null;
/** One environment value as the API shows it: a secret's value never comes back. */
export interface AppEnvView { secret: boolean; value?: string }

/** Who may open the app's URL: anyone, whoever sends the app's password or token (`access_secret`), or nobody (`none`): the app has no address then, and `url` is empty. */
export const APP_ACCESS_MODES = ['public', 'password', 'token', 'none'] as const;
export type AppAccessMode = typeof APP_ACCESS_MODES[number];

/** A volume to mount in the app at the key's path: its name or id, or one with options. */
export type AppVolumeMount = string | { volume: string; read_only?: boolean; subdir?: string };
/** A volume mounted in the app, as the API shows it: `volume` is its id, `subdir` an absolute path in it. */
export interface AppVolumeView { volume: string; read_only?: true; subdir?: string }

/** What a mutation that queued a release says about it. `error` is set when a waited release did not go live. */
export interface AppDeploymentRef {
  id: string;
  seq: number;
  status: AppDeploymentStatus;
  error?: string | null;
  /** The release ended without going live after its release command was sent: the command may have run. */
  release_cmd_may_have_run?: true;
}

/** The stages a release goes through, in order. */
export type AppDeploymentStepName = 'build' | 'release' | 'boot' | 'health' | 'switch';

/** One stage of a release and how far it got. */
export interface AppDeploymentStep {
  name: AppDeploymentStepName;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  started_at: string | null;
  finished_at: string | null;
}

/** Why a release failed: the stage it failed in and, when there is one, what to do about it. */
export interface AppDeploymentError {
  code: 'build_failed' | 'release_failed' | 'boot_failed' | 'health_failed' | 'quota' | 'cancelled' | 'internal';
  step: AppDeploymentStepName | null;
  message: string;
  hint: string | null;
}

/** The commit a git release builds. */
export type DeployCommit = { sha: string; branch: string | null; message: string | null; author: string | null };

/** One release of an app. */
export interface AppDeployment {
  id: string;
  appId: string;
  orgId: string;
  /** The release number: 1, 2, 3… */
  seq: number;
  status: AppDeploymentStatus;
  source: AppSourceView;
  templateId: string | null;
  sandboxId: string | null;
  errorMessage: string | null;
  createdAt: string;
  createdBy: string | null;
  env_snapshot: Record<string, AppEnvView>;
  /** The names of the variables it has from the app's project, as they were when it was made; null: none. */
  project_env?: { runtime_env: string[]; build_env: string[] } | null;
  /** What queued it: a create, a deploy by hand, a push, an edit, or a rollback. */
  trigger: 'create' | 'manual' | 'push' | 'env' | 'rollback' | 'hook';
  commit: DeployCommit | null;
  rollback_of: string | null;
  steps: AppDeploymentStep[];
  error: AppDeploymentError | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  /** How long `waitForLive` waits for it, by the time limits it was queued with. An API from before says none: 20 minutes. */
  wait_ms?: number;
  /** True while this superseded release can be restored by `rollback`. */
  can_rollback: boolean;
  /** The release ended without going live after its release command was sent: the command may have run. */
  release_cmd_may_have_run?: true;
  [k: string]: unknown;
}

/** An app as the API shows it. */
export interface AppInfo {
  id: string;
  orgId: string;
  slug: string;
  name: string | null;
  source: AppSourceView;
  port: number;
  /** null: it is not asked over HTTP. */
  healthPath: string | null;
  health_allow_auth: boolean;
  /** The command run once for each release before it serves; null: none. */
  release_cmd: string[] | null;
  /** What the app starts with in place of its image's command; null: the image's own. Absent: this API cannot set it yet. */
  start_cmd?: string[] | null;
  /** Its port beside `port`, by name; empty: none. Absent: this API cannot set one yet. */
  ports?: Record<string, number>;
  /** The address of each of `ports`, by its name. A preview whose name is too long for one has none. Absent as `ports` is. */
  port_urls?: Record<string, string>;
  /** What is run in the app to see whether it is well, in place of `healthPath`; null: none. Absent: this API cannot set it yet. */
  health_cmd?: string[] | null;
  /** The project it is in; null: none. Absent: this API cannot put an app in one yet. */
  project_id?: string | null;
  /** Whether an edit of the app or of its project waits for the next release; a changed time limit alone does not count. In `apps.get` only, and absent from an API that does not tell yet. */
  changes_not_deployed?: boolean;
  /** How many minutes the app may take to start; null: the usual 3. Absent: this API cannot set it yet. */
  start_timeout_minutes?: number | null;
  /** How many minutes the release command may run; null: the usual 5. Absent: this API cannot set it yet. */
  release_timeout_minutes?: number | null;
  /** By their path in the app. */
  volumes: Record<string, AppVolumeView>;
  /** The size its owner set; null: not set. What it then gets is in `size`. */
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  /** What each VM of its next release gets, with the platform's usual size for what is not set. null: a static site, which
   *  has no VM. Absent: this API does not say it yet. */
  size?: { cpu: number; ram_mb: number; disk_gb: number } | null;
  region: string | null;
  /** How many VMs it is to run on, each of its whole size. */
  replicas: number;
  currentDeploymentId: string | null;
  currentSandboxId: string | null;
  state: AppState;
  health: AppHealth;
  /** The app's stable URL; empty when this API serves no apps domain. */
  url: string;
  runtime_env: Record<string, AppEnvView>;
  build_env: Record<string, AppEnvView>;
  access_mode: AppAccessMode;
  /** Whether a password or token is stored. It is never returned. */
  has_access_secret: boolean;
  /** Whether a push deploys now: on, and not paused. */
  auto_deploy: boolean;
  /** `'rollback'` while a rollback holds deploy-on-push off, until the next `deploy`; null otherwise. */
  auto_deploy_paused_by: string | null;
  /** The folders and files of its repository that a push has to change to be deployed; empty: every push is. Absent: this
   *  API cannot leave a push out yet. */
  watch_paths?: string[];
  stopped_at: string | null;
  /** Minutes without traffic before the app sleeps; null: always on. */
  sleep_after_minutes: number | null;
  /** The range in which the platform moves `replicas` by the app's CPU load; null: off. Absent: this API cannot do it yet. */
  autoscale?: Required<AppAutoscale> | null;
  /** What it last changed the number to, when and why; null: nothing yet. */
  autoscale_last?: { at: string; from: number; to: number; reason: string } | null;
  /** Why it does not add a VM that is needed (credits, a limit), or takes none away (a VM's CPU is not reported); null: nothing is in its way. */
  autoscale_waits?: string | null;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  deletedAt: string | null;
  [k: string]: unknown;
}

/** One entry of `apps.listDeployments()`: a release and the app it belongs to. */
export interface AppDeploymentWithApp extends AppDeployment {
  app: { id: string; slug: string; name: string | null; state: AppState };
}

/** `apps.get()`'s answer: the app, its latest releases and, for a git app, its push webhook. */
export interface AppDetail extends AppInfo {
  deployments?: AppDeployment[];
  /** The webhook a git host signs pushes with. `secret` is null for a key that may
   *  not change apps, or not mount this app's volumes. `via_github_app`: the connected
   *  GitHub App is set up to send the pushes, so this one should not be needed. GitHub does not
   *  say whether they arrive: the App's webhook can be off. */
  git_webhook?: { path: string; secret: string | null; content_type: string; events: string[]; via_github_app?: boolean };
  /** The last push since its newest release that was not deployed, as it changed none of `watch_paths`. `files`: how many it did change. */
  skipped_push?: { sha: string; message: string | null; author: string | null; files: number; at: string } | null;
  /** When its deploy hook was made; null: it has none. The hook's address is never shown again. Absent: this API has no deploy hooks. */
  deploy_hook?: { created_at: string } | null;
  /** For an app built from a repository on GitHub: what its connection allows there. */
  github_access?: components['schemas']['AppGithubAccess'];
  /** The VMs that serve it now, the oldest first. `detail`: why it is unhealthy, at most 500 bytes, and null for one that is
   *  not. It can be the app's own words: show it as text and do not act on it. Absent from an API that does not say it. */
  vms?: { id: string; state: string; health: AppHealth; detail?: string | null }[];
  /** For a preview: the pull request, and the app it is of. It follows both, so a change of its own is a 409 `app_is_preview`. */
  preview_of?: { app_id: string; app_slug: string | null; pull_request: number };
}

/** `apps.deployHook.create()`'s answer, the only one that has the `key`: a secret, for whoever has it can deploy the app. */
export interface AppDeployHook {
  /** A POST here with the header `Authorization: Bearer <key>` deploys the app. A tool that can only call an address
   *  uses `<url>?key=<key>`, which a proxy on the way can log. */
  url: string;
  key: string;
  created_at: string;
}

/** `apps.create()` / `apps.update()`'s answer: the app, and the release it queued if any. */
export interface AppMutation extends AppInfo {
  deployment?: AppDeploymentRef;
  redeploy_queued?: boolean;
  redeployed?: boolean;
}

/** Keep the app's CPU, averaged over its VMs, under `cpu` percent with `min` to `max` VMs. */
export interface AppAutoscale {
  /** 1 to 10. */
  min: number;
  /** 1 to 10, at least `min`. Each VM is charged as any other. */
  max: number;
  /** 10 to 90. Default 70. */
  cpu?: number;
}

export interface AppCreateOptions {
  /** One DNS label: the app's URL is `<slug>.<apps domain>`. */
  slug: string;
  name?: string;
  /** Without a source the app is created but nothing is deployed. */
  source?: AppSource;
  /** The port the app serves HTTP on. An app from a git repository can leave it out: it takes the one its Dockerfile
   *  exposes, else 3000. So can one with `access_mode` `none`: it is then not asked over HTTP. */
  port?: number;
  /** Default `/`. null: not asked over HTTP; without a `health_cmd` the app is well while its program runs. */
  health_path?: string | null;
  /** A command run in the app to see whether it is well, in place of `health_path` (`['pg_isready', '-q']`): the program
   *  and its arguments, not a shell line. It must exit 0 within 5 s. null: none. An API that cannot set it yet refuses it
   *  (400, `not available yet`). */
  health_cmd?: string[] | null;
  /** Let the health path answer 401 or 403 and still pass. */
  health_allow_auth?: boolean;
  /** Deploy on every push to a git app's branch. Default true. */
  auto_deploy?: boolean;
  /** Of a git app: the folders and files, from the top of the repository, that a push has to change to be deployed
   *  (`['apps/web', 'go.mod']`). At most 20, no patterns. Empty or left out: every push is. */
  watch_paths?: string[];
  build_env?: Record<string, AppEnvValue>;
  runtime_env?: Record<string, AppEnvValue>;
  cpu?: number;
  ram_mb?: number;
  disk_gb?: number;
  /** How many VMs run it (1-10), each of its whole size. Default 1. */
  replicas?: number;
  region?: string;
  /** Minutes without traffic (at most 1440) before the app sleeps; 0 or null: always on. */
  sleep_after_minutes?: number | null;
  /** Who may open the app's URL. Default `public`; `password` and `token` need an `access_secret`. */
  access_mode?: AppAccessMode;
  /** The password or token, 8-512 characters. Write-only. */
  access_secret?: string | null;
  /** Path in the app → volume. One mounted writable must be a shared volume (a Drive). null or {}: none. */
  volumes?: Record<string, AppVolumeMount> | null;
  /** A command run once for each release before it serves (a database migration, say), in a VM of its own: the program
   *  and its arguments, not a shell line. If it fails the release does not go live. null: none. */
  release_cmd?: string[] | null;
  /** The program the app starts with and its arguments, in place of its image's command, word for word: no shell reads
   *  them. null: the image's own. An API that cannot set it yet refuses it (400, `not available yet`). */
  start_cmd?: string[] | null;
  /** A port beside the main one, by name: `{ admin: 9000 }`. The app answers on it at an address of its own
   *  (`port_urls`), to whom it lets in on the main one. At most one. null or {}: none.
   *  An API that cannot set it yet refuses it (400, `not available yet`). */
  ports?: Record<string, number> | null;
  /** Let the platform choose `replicas` by the app's CPU load, within a range; not beside a number of your own. An API that cannot do it yet refuses it (400, `not available yet`). */
  autoscale?: AppAutoscale | null;
  /** The project to make it in, whose shared variables its releases get. */
  project_id?: string | null;
  /** How many minutes the app may take to start, 1 to 15, before a release is given up. null: the usual 3.
   *  An API that cannot set it yet refuses it (400, `not available yet`). */
  start_timeout_minutes?: number | null;
  /** How many minutes the release command may run, 1 to 30. null: the usual 5. */
  release_timeout_minutes?: number | null;
}

export interface AppUpdateOptions {
  name?: string | null;
  /** `{ kind: 'image', token: null }` removes the login of the image the app has, whichever that is by then, and deploys
   *  nothing. An app without one refuses it (400 `no_image_login`). */
  source?: AppSource | { kind: 'image'; image?: undefined; token: null };
  port?: number;
  runtime_env?: Record<string, AppEnvEdit>;
  build_env?: Record<string, AppEnvEdit>;
  /** null: not asked over HTTP; without a `health_cmd` the app is well while its program runs. */
  health_path?: string | null;
  /** A command run in the app to see whether it is well, in place of `health_path`: the program and its arguments, not a
   *  shell line. It must exit 0 within 5 s. null: none. An API that cannot set it yet refuses it (400, `not available yet`). */
  health_cmd?: string[] | null;
  health_allow_auth?: boolean;
  auto_deploy?: boolean;
  /** Of a git app: the folders and files that a push has to change to be deployed. Replaces the list; `[]`: every push is. */
  watch_paths?: string[];
  cpu?: number | null;
  ram_mb?: number | null;
  disk_gb?: number | null;
  /** How many VMs run it (1-10), each of its whole size. Changed without a release. */
  replicas?: number;
  /** Minutes without traffic (at most 1440) before the app sleeps; 0 or null: always on. */
  sleep_after_minutes?: number | null;
  /** Who may open the app's URL. `password` and `token` need an
   *  `access_secret`, sent now or stored. */
  access_mode?: AppAccessMode;
  /** The password or token, 8-512 characters. Write-only. */
  access_secret?: string | null;
  /** Path in the app → volume. One mounted writable must be a shared volume (a Drive). null or {}: none, removing every mount. */
  volumes?: Record<string, AppVolumeMount> | null;
  /** A command run once for each release before it serves (a database migration, say), in a VM of its own: the program
   *  and its arguments, not a shell line. If it fails the release does not go live. null: none. */
  release_cmd?: string[] | null;
  /** The program the app starts with and its arguments, in place of its image's command, word for word: no shell reads
   *  them. Setting it deploys the image the app has, without a build. null: the image's own. An API that cannot set it
   *  yet refuses it (400, `not available yet`). */
  start_cmd?: string[] | null;
  /** A port beside the main one, by name: `{ admin: 9000 }`. The app answers on it at an address of its own
   *  (`port_urls`), to whom it lets in on the main one. At most one; setting it deploys the image the app has, without a
   *  build. null or {}: none. An API that cannot set it yet refuses it (400, `not available yet`). */
  ports?: Record<string, number> | null;
  /** Let the platform choose `replicas` by the app's CPU load, within a range; a number alone is then refused (409 `autoscale_on`). Null: off, and it keeps the number it has or takes `replicas`. An API that cannot do it yet refuses it (400, `not available yet`). */
  autoscale?: AppAutoscale | null;
  /** The project to put it in; null takes it out. Neither deploys anything: the next release has the variables of the project it is in then. */
  project_id?: string | null;
  /** How many minutes the app may take to start, 1 to 15, before a release is given up. Setting it deploys nothing: the next deploy has it.
   *  null: the usual 3.
   *  An API that cannot set it yet refuses it (400, `not available yet`). */
  start_timeout_minutes?: number | null;
  /** How many minutes the release command may run, 1 to 30. Setting it deploys nothing: the next deploy has it.
   *  null: the usual 5. */
  release_timeout_minutes?: number | null;
  /**
   * How `runtime_env` and `build_env` apply. `'replace'` (the API's default): a
   * plain value the edit does not name is removed, a secret it does not name is
   * kept. `'merge'`: only the keys named change (`null` removes one), so two
   * edits made at once cannot remove each other's new variables.
   */
  env_mode?: 'replace' | 'merge';
}

export interface AppDeployOptions {
  /** Deploy from this source (it becomes the app's). Without one, the app's own source again. */
  source?: AppSource;
}

export interface AppRollbackOptions {
  /** The release number to go back to. */
  to_release?: number;
  to_deployment_id?: string;
}

/** Whether the call waits for the release it queues to end. */
export interface AppWaitOptions {
  /** Answer once the release has ended. One that did not go live (failed, cancelled, superseded, or still under way
   *  after 20 minutes, and as much more as the time limits it was queued with are above the usual) throws
   *  `AppDeploymentNotLiveError`. The change is sent once; the release is then asked for until it has ended. */
  waitForLive?: boolean;
  /** Ends the call, and with it the wait: a `PlatinumConnectionError`. A release that is queued by then goes on. */
  signal?: AbortSignal;
}

/** A deploy's or rollback's answer. */
export interface AppQueued {
  queued?: true;
  deployment: AppDeploymentRef;
  rolling_back_to?: number;
  rolled_back_to?: number;
  /** The names of the variables that the release a rollback restores has from a project, and that no project gives the app now: the release after it is without them. Absent: none. */
  no_longer_shared?: { runtime_env: string[]; build_env: string[] };
  /** The release this ended had sent its release command, which may have run. */
  release_cmd_may_have_run?: true;
  [k: string]: unknown;
}

/** A stop, start or restart's answer. */
export interface AppOpResult {
  id: string;
  op: 'stop' | 'start' | 'restart';
  state: AppState | null;
  deployment?: AppDeploymentRef;
  /** The release this ended had sent its release command, which may have run. */
  release_cmd_may_have_run?: true;
  [k: string]: unknown;
}

/** A command to run in an app. */
export interface AppExecOptions {
  /** The program and its arguments, at most 64 words. Not a shell line: for one, `['sh', '-c', line]`. */
  cmd: string[];
  /** Run it in this one of the VMs that serve the app. Without it, one is chosen: the same each time while it is healthy. */
  vm?: string;
  cwd?: string;
  /** Values set for this command: plain strings here, not `{ value }`. */
  env?: Record<string, string>;
  /** Stop the command after this long: 100-85000, default 30000. */
  timeout_ms?: number;
}

/** How a command in an app ended. */
export interface AppExecResult {
  /** -1 when it has none. */
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  /** True when stdout or stderr was cut, each at 1 MiB. */
  truncated: boolean;
  timed_out?: boolean;
  /** Why it did not run, or did not end. */
  error?: string;
  /** The VM it ran in, and how many more serve the app. Absent from an API older than them. */
  vm?: string;
  other_vms?: number;
}

/** The tail of the app's own output. */
/** `truncated`: the app printed more than this. `vm`: the VM this is of; `other_vms`: how many more serve the app. Each
 *  is absent from an API older than it. */
export interface AppLogs { logs: string; truncated?: boolean; exit_code?: number; vm?: string; other_vms?: number }

/** One page of a release's build log: pass `cursor` back for what comes next; `done` once the release ended. */
export interface AppDeploymentLogPage { text: string; cursor: number; done: boolean }

export interface AppMetrics {
  /** `disk_*`: of the VM whose disk was fullest; null when not known, absent from an older control plane. */
  points: Array<{ t: number; cpu_pct: number | null; mem_mb: number | null; disk_used_mb?: number | null; disk_limit_mb?: number | null }>;
  /** Seconds between two points, while the app runs. */
  step_s?: number;
  /** How full the disks are could not be read just now. */
  disk_unavailable?: boolean;
  mem_limit_mb: number | null;
}

/** What the API answers a read with. */
type Answer<O extends keyof operations> = operations[O] extends { responses: { 200: { content: { 'application/json': infer A } } } } ? A : never;

/** Which of an app's saved lines. */
export interface AppLogFilters {
  /** Text the line holds, at most 256 characters. */
  q?: string;
  level?: AppLogLevel | AppLogLevel[];
  /** Printed by this VM, also one that is gone. */
  vm?: string;
  /** Printed by the release with this number. */
  release?: number;
  /** Said to be of this trace. */
  trace?: string;
}
export type AppLogLevel = 'info' | 'warn' | 'error';
/** The time and the lines to count: the last hour unless it says, at most 31 days. Times are ISO 8601 with an offset or `Z`. */
export interface AppLogsSummaryOptions extends AppLogFilters { since?: string; until?: string }
export interface AppLogsSearchOptions extends AppLogsSummaryOptions {
  /** 1-1000, default 200. */
  limit?: number;
  /** `older` of the page before, with the same filters. */
  cursor?: string;
}
export interface AppLogsTailOptions extends AppLogFilters {
  /** `tail` of the answer before, with the same filters. */
  tail: string;
  limit?: number;
}
type LogAnswer = Answer<'getV1AppsIdLogsSearch'>;
/** A page of an app's saved lines, the newest first. */
export type AppLogsPage = Extract<LogAnswer, { searched_to: string }>;
/** What came in since the answer whose `tail` was sent. */
export type AppLogsTail = Extract<LogAnswer, { more: boolean }>;
export type AppLogLine = AppLogsPage['lines'][number];
/** How many lines there were, by time and level. */
export type AppLogsSummary = Answer<'getV1AppsIdLogsSummary'>;

/** Of the last hour unless `range` says, of every VM and release unless they are named. */
export interface AppRequestsOptions { range?: '1h' | '6h' | '24h' | '7d' | '30d'; vm?: string; release?: number }
/** The visits an app had: how many, how they were answered and how long they waited. */
export type AppRequests = Answer<'getV1AppsIdRequests'>;

export interface AppTracesOptions {
  /** ISO 8601 with an offset or `Z`: the last hour unless they say. */
  since?: string;
  until?: string;
  /** Those that took at least this long. */
  min_ms?: number;
  /** Only those that failed. */
  errors?: boolean;
  /** Only this route, as `routes` names it: `GET /users/:id`. */
  route?: string;
  vm?: string;
  release?: number;
  /** The newest first (default), or the slowest. */
  sort?: 'new' | 'slow';
  /** 1-100, default 50. */
  limit?: number;
  /** `older` of the page before, with the same filters. */
  cursor?: string;
}
/** The requests an app sent traces of. */
export type AppTraces = Answer<'getV1AppsIdTraces'>;
/** One trace, step by step. */
export type AppTrace = Answer<'getV1AppsIdTracesTrace'>;
/** How long an app's logs, requests and measurements are kept, and how much of its day it has used. */
export type AppTelemetry = Answer<'getV1AppsIdTelemetry'>;

/** `pending`: add its DNS records, then verify it. `suspended`: its DNS was wrong for days, or another app proved the name. */
export type AppCustomDomainStatus = 'pending' | 'verified' | 'active' | 'suspended';

/** The DNS records that verify a custom domain and point it at the app. */
export interface AppDomainDnsInstructions {
  /** Proves the hostname is yours. */
  txt: { type: 'TXT'; host: string; value: string };
  /** Sends the hostname's traffic to the app. */
  cname: { type: 'CNAME'; host: string; target: string };
  /** An apex domain cannot hold a CNAME at most DNS providers: `apex_note` says what to use instead. */
  is_apex: boolean;
  apex_note: string | null;
}

/** A hostname of the user's that serves the app once verified. */
export interface AppCustomDomain {
  id: string;
  app_id: string;
  hostname: string;
  status: AppCustomDomainStatus;
  verified_at: string | null;
  created_at: string;
  /** The app's other hostname that visitors of this one are sent to, while that one serves; null: this one serves the app. An older API leaves it out. */
  redirect_to?: string | null;
  checked_at: string | null;
  /** Since when its DNS checks fail; null while they pass. */
  failing_since: string | null;
  /** Why its last check failed. */
  reason: { code: 'txt_missing' | 'dns_not_pointed' | 'dns_timeout' | 'claimed'; message: string | null } | null;
  dns_instructions: AppDomainDnsInstructions;
}

/** A repository a git connection can reach. */
export interface GitRepository {
  /** `owner/name`. */
  full_name: string;
  private: boolean;
  default_branch: string;
  clone_url: string;
}

/** A saved git credential (a token or a GitHub App installation). Its secret never comes back. */
export interface GitConnection {
  id: string;
  provider: string;
  kind: 'pat' | 'github_app_installation';
  name: string | null;
  account_login: string | null;
  installation_id: number | null;
  created_at: string;
}

export interface GitConnectionList {
  connections: GitConnection[];
  github_app: { configured: boolean; slug: string; install_path: string };
}

type PullRequest = components['schemas']['AppPullRequest'];
/** A pull request that has a preview, whose newest commit waits for one (`waits` says for what), or whose preview was deleted (`held`). */
export type AppPullRequest = Omit<PullRequest, 'preview'> & {
  /** An app of its own: `apps.get`, `apps.logs` and `apps.delete` take its `id`. `deployment` is its newest release. */
  preview: Omit<NonNullable<PullRequest['preview']>, 'state' | 'health' | 'deployment'>
    & { state: AppState; health: AppHealth; deployment: AppDeployment | null } | null;
};
/** An app's previews: whether it has any, for which pull requests, and what one is given, costs and is held to. */
export type AppPreviews = Omit<components['schemas']['AppPreviews'], 'pull_requests'> & { pull_requests: AppPullRequest[] };

/** What an app's owner can be alerted about. */
export type AppAlertKind = components['schemas']['AppAlert']['kind'];
/** One alert of an app: what sets it off, who is told, and how it stands. */
export type AppAlert = components['schemas']['AppAlert'];
/** One time an alert went off: when, why it is over, and who was told. */
export type AppAlertEvent = components['schemas']['AppAlertEvent'];
/** An app's alerts, the latest 50 times one went off, and which ways of telling are set up. */
export interface AppAlerts { alerts: AppAlert[]; events: AppAlertEvent[]; channels: { email: boolean; webhook: boolean } }
/** What to change of an alert; what is left out stays as it is. */
export type AppAlertOptions = NonNullable<operations['putV1AppsIdAlertsKind']['requestBody']>['content']['application/json'];

/** A place the log lines of apps are sent to, and how that goes. Its address and the values of its headers never come back. */
export type AppLogTarget = components['schemas']['AppLogTarget'];
export interface AppLogTargetCreateOptions {
  /** `otlp`: OTLP over HTTP, as protobuf. `jsonl`: one JSON object a line. */
  format: AppLogTarget['format'];
  /** https, on port 443, and a service outside the platform: an app or a sandbox here cannot receive logs yet. */
  url: string;
  /** Sent with every request, `{ authorization: 'Bearer …' }` say; at most 5. Write-only. */
  headers?: Record<string, string>;
  /** Only the lines of this app. Without it: of every app of the organization, those to come too. */
  app_id?: string | null;
}
export interface AppLogTargetUpdateOptions {
  /** With a new address the headers have to be sent again, or `{}` for none (400 `headers_required`). */
  url?: string;
  /** All of them: they take the place of those it has. `{}`: none. */
  headers?: Record<string, string>;
  /** Try again now, also one that is `off` because it failed for days. Any other change does that too. */
  resume?: true;
}
/** What a log target answered to a test line. `error` says why there was no answer. */
export type AppLogTargetTest = { ok: boolean; http_status: number | null; error: AppLogTarget['error'] };

/** An app of a project. `changes_not_deployed`: what runs is without an edit of the project or of the app, which `projects.deploy`
 *  puts in use; false for one that is stopped or was never deployed. */
export interface AppInProject { id: string; slug: string; name: string | null; changes_not_deployed: boolean }

/** Apps that belong together, and the variables that each of them is given. */
export interface AppProject {
  id: string;
  name: string;
  /** Shared by its apps; an app's own value wins. A secret's value never comes back. Absent, as `build_env` is: this API shares none yet. */
  runtime_env?: Record<string, AppEnvView>;
  build_env?: Record<string, AppEnvView>;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  /** Absent: this API cannot put an app in one yet. */
  apps?: AppInProject[];
}

/** One entry of `apps.projects.list()`: it does not say which of the apps wait for an edit. */
export type AppProjectSummary = Omit<AppProject, 'apps'> & { apps?: Array<Omit<AppInProject, 'changes_not_deployed'>> };

export interface AppProjectCreateOptions {
  /** A name no other project of the organization has, in capitals or not. */
  name: string;
  /** Together with `build_env` at most 64 KiB. */
  runtime_env?: Record<string, AppEnvValue>;
  build_env?: Record<string, AppEnvValue>;
}

export interface AppProjectUpdateOptions {
  /** A name no other project of the organization has, in capitals or not. */
  name?: string;
  /** Together with `build_env` at most 64 KiB. */
  runtime_env?: Record<string, AppEnvEdit>;
  build_env?: Record<string, AppEnvEdit>;
  /** As `env_mode` of `apps.update`: `'replace'` is the API's default, `'merge'` changes only the keys named. */
  env_mode?: 'replace' | 'merge';
}

/** What `apps.projects.deploy()` did: a release for each app that an edit waited for, and those refused one, with why. */
export interface AppProjectDeployed {
  deployments: Array<{ app_id: string; slug: string; deployment: AppDeploymentRef }>;
  /** `internal`: it failed on the API's side; try again. */
  refused: Array<{ app_id: string; slug: string; error: string; code: string }>;
  /** So many more were left when the call had done the most it does. Absent: none. */
  not_asked?: number;
  /** Where the next call goes on: its `after`. Absent: nothing is left. */
  next?: string;
}

/** What the API gives a command that names no `timeout_ms`, and the room its answer gets beyond the command's own time. */
const EXEC_DEFAULT_MS = 30_000, EXEC_ANSWER_MS = 30_000;
/** How a waited release is asked for: how long in all when the API does not say, how often (less and less), and for how long it may not be read. */
const WAIT = { usualMs: 20 * 60_000, everyMs: 1_000, atMostMs: 5_000, unreadMs: 2 * 60_000 };
/** What a release is when nothing more will become of it. Any other state, also one not known here, is on its way. */
const ENDED: readonly string[] = ['live', 'superseded', 'failed', 'cancelled'];

/**
 * A waited release (`waitForLive`) that ended without going live: failed,
 * cancelled, superseded, or still under way when the wait ended.
 * `deployment` is the release; `body` the whole answer.
 */
export class AppDeploymentNotLiveError extends PlatinumError {
  /** The release, or null when the answer named none (or named one without an id, number and status). */
  readonly deployment: AppDeploymentRef | null;
  constructor(deployment: Partial<AppDeploymentRef> | null | undefined, body: unknown) {
    const d = completeRef(deployment);
    super(502, body, d
      ? `release ${d.seq} (${d.id}) did not go live: ${d.status}${d.error ? `: ${d.error}` : ''}`
      : 'the release the call queued did not go live: the answer names no live release', 'release_not_live');
    this.deployment = d;
    this.name = 'AppDeploymentNotLiveError';
  }
}

/** A release reference with its id, number and status, or null. */
function completeRef(d: unknown): AppDeploymentRef | null {
  const r = d as Partial<AppDeploymentRef> | null | undefined;
  return r && typeof r === 'object' && typeof r.id === 'string' && r.id && typeof r.seq === 'number'
    && typeof r.status === 'string' && r.status ? r as AppDeploymentRef : null;
}

/** An object literal (or Object.create(null)): never a Map, Date, array or class instance, which JSON would send as `{}` or worse. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const refuse = (field: string, message: string) => new ValidationError(0, { field }, message, 'bad_request');

/** What a read of saved telemetry asks for, as a query. The query drops an empty value, and a filter dropped on the way
 *  finds everything: so one is refused, but for an empty text to look for. */
function asked(opts: object | undefined, what: string): Record<string, string | number | boolean> {
  if (opts !== undefined && !isPlainObject(opts)) throw refuse('options', `${what} needs a plain options object`);
  const query: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(opts ?? {})) {
    if (v === undefined) continue;
    const said = Array.isArray(v) ? v.join(',') : v;
    if (said === null || (said === '' && k !== 'q')) throw refuse(k, `${what}: ${k} is empty; leave it out to ask without it`);
    query[k] = said as string | number | boolean;
  }
  return query;
}

/** An environment map as the API reads it: a bare string becomes `{ value }`. */
export function appEnvBody(env: Record<string, AppEnvEdit>, field: string): Record<string, unknown> {
  // An edit that arrives as {} keeps only secrets: a Map sent as {} would erase every plain value.
  if (!isPlainObject(env)) throw refuse(field, `${field} must be a plain object of KEY: value`);
  return Object.fromEntries(Object.entries(env as Record<string, unknown>).map(([k, v]) => {
    if (typeof v === 'string') return [k, { value: v }];
    if (v === null || (isPlainObject(v) && (typeof v.value === 'string' || v.keep === true))) return [k, v];
    throw refuse(`${field}.${k}`, `${field}.${k} must be a string, { value, secret? }, { keep: true } or null`);
  }));
}

/**
 * The create or edit body: environment maps normalized, `volumes` checked to be
 * a plain object or null (a Map would arrive as {} and remove every mount),
 * everything else as given.
 */
export function appBody(opts: AppCreateOptions | AppUpdateOptions | AppProjectCreateOptions | AppProjectUpdateOptions, what: string): Record<string, unknown> {
  if (!isPlainObject(opts)) throw refuse('options', `${what} needs a plain options object`);
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined) continue;
    if (k === 'volumes' && v !== null && !isPlainObject(v)) throw refuse(k, 'volumes must be a plain object of path: volume, or null');
    body[k] = k === 'runtime_env' || k === 'build_env' ? appEnvBody(v as Record<string, AppEnvEdit>, k) : v;
  }
  return body;
}

/** The create or edit body of a log target. What is refused is not repeated: it can be a token. */
function logTargetBody(opts: AppLogTargetCreateOptions | AppLogTargetUpdateOptions, what: string): Record<string, unknown> {
  if (!isPlainObject(opts)) throw refuse('options', `${what} needs a plain options object`);
  const { headers } = opts;
  // A Map or a Headers would arrive as {}, which removes every header.
  if (headers !== undefined && (!isPlainObject(headers) || Object.values(headers).some((v) => typeof v !== 'string'))) {
    throw refuse('headers', 'headers must be a plain object of name: string');
  }
  return { ...opts };
}

/** What a waited call is about: its app, for one that answers with the release; or, for one that answers with the app, whether an answer without a release says that it queued none. */
type Waited = { app: string } | { none: (answer: Record<string, unknown>) => boolean };
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
const aborted = (d: AppDeploymentRef, cause?: unknown) => new PlatinumConnectionError(undefined, `waiting for release ${d.seq} (${d.id}) aborted by caller: the release goes on`, cause);

/** Whether asking once more may give an answer: not so for an app that is gone or a key that is refused. */
const mayPass = (e: unknown): boolean => e instanceof PlatinumError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500);

/** The fields an edit can change; `env_mode` only says how the env maps apply. */
const UPDATE_FIELDS = new Set([
  'name', 'source', 'port', 'runtime_env', 'build_env', 'health_path', 'health_allow_auth', 'auto_deploy', 'watch_paths',
  'cpu', 'ram_mb', 'disk_gb', 'replicas', 'sleep_after_minutes', 'access_mode', 'access_secret',
  'volumes', 'release_cmd', 'start_cmd', 'ports', 'health_cmd', 'autoscale', 'project_id', 'start_timeout_minutes', 'release_timeout_minutes',
]);

const PROJECT_FIELDS = new Set(['name', 'runtime_env', 'build_env']);

/** The body of an edit that names something to change. */
function editBody(opts: AppUpdateOptions | AppProjectUpdateOptions, what: string, fields: ReadonlySet<string>): Record<string, unknown> {
  const body = appBody(opts, what);
  if (body.env_mode !== undefined && body.env_mode !== 'replace' && body.env_mode !== 'merge') {
    throw refuse('env_mode', "env_mode must be 'replace' or 'merge'");
  }
  // env_mode alone, or only fields this SDK does not know, changes nothing it can name.
  if (!Object.keys(body).some((k) => fields.has(k))) throw refuse('options', `${what} needs at least one field to change`);
  return body;
}

const LOG_TARGETS = '/v1/apps/log-targets';
const logTargetPath = (id: string) => `${LOG_TARGETS}/${resourceIdSegment(id, 'log target id')}`;

export class AppsClient {
  constructor(private readonly client: Platinum) {}

  private base(id: string): string { return `/v1/apps/${resourceIdSegment(id, 'app id')}`; }

  // Every Apps request refuses redirects: one to another origin would carry
  // the body (a git token, secret env values) there.
  private read(path: string, query?: RequestOptions['query']): Promise<any> {
    return this.client.request('GET', path, undefined, { query, redirect: 'error' });
  }

  /** A change is sent once, never again on its own: a 503 or a dropped
   *  connection does not say whether it was applied, and a second deploy,
   *  rollback or create is not the same as one. */
  private async change(method: string, path: string, body?: unknown, wait?: AppWaitOptions, about?: Waited): Promise<any> {
    const r = await this.client.requestOnce<any>(method, path, body, { redirect: 'error', ...(wait?.signal ? { signal: wait.signal } : {}) });
    if (!wait?.waitForLive || !about) return r;
    const answer = isPlainObject(r) ? r : null, ofApp = 'none' in about;
    const app = !ofApp ? about.app : text(answer?.id) && text(answer.slug) ? answer.id : null;
    if (app && ofApp && answer!.deployment == null && about.none(answer!)) return r;
    const d = completeRef(answer?.deployment);
    // The change was accepted, and what it queued cannot be followed.
    if (!answer || !d || !app) throw new AppDeploymentNotLiveError(answer?.deployment as Partial<AppDeploymentRef> | null, r);
    const end = await this.ended(app, d, answer, wait.signal);
    // As the API answers a request that waits itself: an app as it is now, or the release and what the call did.
    let said: Record<string, unknown>;
    if (!ofApp) {
      const { queued: _, deployment: __, rolling_back_to, ...rest } = answer;
      const { error, ...ref } = end;
      said = { ...ref, error, ...rest, ...(rolling_back_to === undefined ? {} : { rolled_back_to: rolling_back_to }), deployment: ref };
    } else {
      // It has ended: that its app cannot be read just now does not change what became of it.
      const now = await this.client.request<any>('GET', this.base(app), undefined, { redirect: 'error', signal: wait.signal }).catch((e) => { if (wait.signal?.aborted) throw aborted(d, e); return null; });
      const kept = Object.entries(answer).map(([k, v]) => [k, isPlainObject(now) && k in now ? now[k] : v]);
      said = { ...Object.fromEntries(kept), ...(answer.redeploy_queued === undefined ? {} : { redeployed: true }), deployment: end };
    }
    if (end.status !== 'live') throw new AppDeploymentNotLiveError(end, said);
    return said;
  }

  /** Release `d` of `app` once it ended. It is only ever read: what queued it is not sent again. */
  private async ended(app: string, d: AppDeploymentRef, answer: unknown, signal?: AbortSignal): Promise<AppDeploymentRef & { error: string | null }> {
    const path = `${this.base(app)}/deployments/${resourceIdSegment(d.id, 'deployment id')}`;
    const from = retryRuntime.now();
    let now = d, limit = WAIT.usualMs, read = from;
    const stop = (why: string) => new AppDeploymentNotLiveError({ ...now, error: why }, answer);
    for (let wait = WAIT.everyMs; ; wait = Math.min(WAIT.atMostMs, wait * 1.5)) {
      if (signal?.aborted) throw aborted(d);
      try {
        const r = await this.client.request<any>('GET', path, undefined, { redirect: 'error', signal });
        const ref = completeRef(r);
        if (!ref || ref.id !== d.id) throw new PlatinumConnectionError(r, 'the answer is not the release that was asked for');
        now = { id: ref.id, seq: ref.seq, status: ref.status, ...(r.release_cmd_may_have_run ? { release_cmd_may_have_run: true as const } : {}) };
        if (ENDED.includes(ref.status)) return { ...now, error: typeof r.errorMessage === 'string' ? r.errorMessage : null };
        if (typeof r.wait_ms === 'number' && r.wait_ms > 0) limit = r.wait_ms;
        read = retryRuntime.now();
      } catch (e) {
        if (signal?.aborted) continue;
        if (!mayPass(e)) throw e;
        if (retryRuntime.now() - read >= WAIT.unreadMs) throw stop(`what became of it could not be read: ${(e as Error).message}`);
      }
      if (retryRuntime.now() - from >= limit) throw stop(`it was still under way after ${Math.round(limit / 60_000)} minutes`);
      await retryRuntime.sleep(wait, signal);
    }
  }

  /** GET /v1/apps — all of the org's apps, newest first: one request for each 200 of them. */
  async list(): Promise<AppInfo[]> {
    const all: AppInfo[] = [];
    for (let cursor: string | undefined; ;) {
      const page = await this.read('/v1/apps', { limit: 200, cursor });
      // An API from before it had pages answers with the newest 200, and does not say whether there are more.
      if (Array.isArray(page)) return page;
      all.push(...page.apps);
      if (!page.next_cursor) return all;
      cursor = page.next_cursor;
    }
  }

  /** GET /v1/apps/:id — the app, its latest releases and a git app's push webhook. */
  async get(id: string): Promise<AppDetail> { return this.read(this.base(id)); }

  /** POST /v1/apps — create an app; with a `source` its first release is queued.
   *  With `waitForLive`, a first release that does not go live throws `AppDeploymentNotLiveError`. */
  async create(opts: AppCreateOptions, reqOpts?: AppWaitOptions): Promise<AppMutation> {
    return this.change('POST', '/v1/apps', appBody(opts, 'apps.create'), reqOpts, { none: () => !opts.source });
  }

  /** PATCH /v1/apps/:id — edit the app. An edit that changes what runs queues a release (the name, project, sleep,
   *  access, deploy-on-push and watch path settings do not); with
   *  `waitForLive`, one that does not go live throws `AppDeploymentNotLiveError`. An edit naming
   *  nothing is refused before any request. */
  async update(id: string, opts: AppUpdateOptions, reqOpts?: AppWaitOptions): Promise<AppMutation> {
    const path = this.base(id);
    return this.change('PATCH', path, editBody(opts, 'apps.update', UPDATE_FIELDS), reqOpts, { none: (a) => a.redeploy_queued === false });
  }

  /** DELETE /v1/apps/:id — the app, its releases and its VM. */
  async delete(id: string): Promise<{ id: string; state: 'deleted'; release_cmd_may_have_run?: true }> { return this.change('DELETE', this.base(id)); }

  /** POST /v1/apps/:id/deploy — queue a release from the app's source, or from `opts.source`. */
  async deploy(id: string, opts?: AppDeployOptions, reqOpts?: AppWaitOptions): Promise<AppQueued> {
    return this.change('POST', `${this.base(id)}/deploy`, opts?.source ? { source: opts.source } : {}, reqOpts, { app: id });
  }

  /** GET /v1/apps/deployments — the organization's latest 100 releases across its apps, newest first. */
  async listDeployments(): Promise<AppDeploymentWithApp[]> { return this.read('/v1/apps/deployments'); }

  /** GET /v1/apps/github/install — the link that installs the GitHub App for this organization
   *  (for a signed-in user; a 400 `github_app_unconfigured` where none is set up). */
  async githubInstall(): Promise<{ url: string }> { return this.read('/v1/apps/github/install'); }

  /** GET /v1/apps/:id/deployments — the app's releases, newest first. */
  async deployments(id: string): Promise<AppDeployment[]> { return this.read(`${this.base(id)}/deployments`); }

  /** GET /v1/apps/:id/deployments/:d — one release with its whole build log. */
  async getDeployment(id: string, deploymentId: string): Promise<AppDeployment & { build_logs: string }> {
    return this.read(`${this.base(id)}/deployments/${resourceIdSegment(deploymentId, 'deployment id')}`);
  }

  /** POST /v1/apps/:id/deployments/:d/cancel — stop a release before it switches the URL (409 once it has). */
  async cancelDeployment(id: string, deploymentId: string): Promise<{ deployment: AppDeploymentRef; release_cmd_may_have_run?: true }> {
    return this.change('POST', `${this.base(id)}/deployments/${resourceIdSegment(deploymentId, 'deployment id')}/cancel`, {});
  }

  /** POST /v1/apps/:id/rollback — restore an earlier release (the one before the live one by default).
   *  Deploy-on-push stays paused until the next manual deploy. */
  async rollback(id: string, opts?: AppRollbackOptions, reqOpts?: AppWaitOptions): Promise<AppQueued> {
    const path = `${this.base(id)}/rollback`;
    const body: Record<string, unknown> = {};
    if (opts?.to_release !== undefined) body.to_release = opts.to_release;
    if (opts?.to_deployment_id !== undefined) body.to_deployment_id = resourceIdSegment(opts.to_deployment_id, 'deployment id');
    return this.change('POST', path, body, reqOpts, { app: id });
  }

  /** POST /v1/apps/:id/stop — stop the app; only a start or a deploy wakes it. */
  async stop(id: string): Promise<AppOpResult> { return this.change('POST', `${this.base(id)}/stop`, {}); }
  /** POST /v1/apps/:id/start */
  async start(id: string): Promise<AppOpResult> { return this.change('POST', `${this.base(id)}/start`, {}); }
  /** POST /v1/apps/:id/restart — a cold restart of the live release. */
  async restart(id: string): Promise<AppOpResult> { return this.change('POST', `${this.base(id)}/restart`, {}); }

  /** The app, or the one of its VMs that is named: an address of its own, so an API that cannot choose one answers 404
   *  and never for another. */
  private at(id: string, vm: string | undefined): string {
    return vm === undefined ? this.base(id) : `${this.base(id)}/vms/${resourceIdSegment(vm, 'VM id')}`;
  }

  /** GET /v1/apps/:id/logs — the last `lines` (1-2000, default 200) of the running app's output: of the VM `vm`, or of
   *  one that is chosen. A `vm` that does not serve the app is a 404 `vm_not_found`, with those that do (`vms`) in the error's body. */
  async logs(id: string, opts?: { lines?: number; vm?: string }): Promise<AppLogs> {
    return this.read(`${this.at(id, opts?.vm)}/logs`, { lines: opts?.lines });
  }

  /**
   * GET /v1/apps/:id/logs/search — the app's saved lines, of every VM, also of those that are gone, the newest first:
   * `older` goes on where a page ended. With `tail`, what came in since the answer it is from: ask every two seconds or
   * so. An installation that saves none answers this, and the five reads below, with a 404 `telemetry_off`.
   */
  async logsSearch(id: string, opts: AppLogsTailOptions): Promise<AppLogsTail>;
  async logsSearch(id: string, opts?: AppLogsSearchOptions): Promise<AppLogsPage>;
  async logsSearch(id: string, opts?: AppLogsSearchOptions | AppLogsTailOptions): Promise<AppLogsPage | AppLogsTail> {
    return this.read(`${this.base(id)}/logs/search`, asked(opts, 'apps.logsSearch'));
  }

  /** GET /v1/apps/:id/logs/summary — how many lines the same filters find, by time and level, and the VMs that printed them. */
  async logsSummary(id: string, opts?: AppLogsSummaryOptions): Promise<AppLogsSummary> {
    return this.read(`${this.base(id)}/logs/summary`, asked(opts, 'apps.logsSummary'));
  }

  /** GET /v1/apps/:id/requests — the visits the app had, by time: how they were answered and how long they waited. */
  async requests(id: string, opts?: AppRequestsOptions): Promise<AppRequests> {
    return this.read(`${this.base(id)}/requests`, asked(opts, 'apps.requests'));
  }

  /** GET /v1/apps/:id/traces — the requests the app sent traces of; `older` goes on where a page ended. */
  async traces(id: string, opts?: AppTracesOptions): Promise<AppTraces> {
    return this.read(`${this.base(id)}/traces`, asked(opts, 'apps.traces'));
  }

  /** GET /v1/apps/:id/traces/:trace — one trace, step by step. Of one with more steps than fit, those from `span` on.
   *  One that is not there is a 404 `trace_not_found`. */
  async trace(id: string, traceId: string, opts?: { span?: string }): Promise<AppTrace> {
    return this.read(`${this.base(id)}/traces/${resourceIdSegment(traceId, 'trace id')}`, asked(opts, 'apps.trace'));
  }

  /** GET /v1/apps/:id/telemetry — how long logs, requests and measurements are kept, and how much of today's room is used. */
  async telemetry(id: string): Promise<AppTelemetry> { return this.read(`${this.base(id)}/telemetry`); }

  /** GET /v1/apps/:id/deployments/:d/logs — a release's build log from `cursor` (0 when omitted). */
  async deploymentLogs(id: string, deploymentId: string, opts?: { cursor?: number }): Promise<AppDeploymentLogPage> {
    return this.read(`${this.base(id)}/deployments/${resourceIdSegment(deploymentId, 'deployment id')}/logs`, { cursor: opts?.cursor });
  }

  /**
   * GET /v1/apps/:id/metrics — CPU, memory and disk over the last hour (default) or longer, of all VMs or of one.
   * An installation that keeps no telemetry has only `1h` and `24h`, and no `vm`.
   */
  async metrics(id: string, opts?: { range?: '1h' | '6h' | '24h' | '7d' | '30d'; vm?: string }): Promise<AppMetrics> {
    return this.read(`${this.base(id)}/metrics`, asked(opts, 'apps.metrics'));
  }

  /**
   * POST /v1/apps/:id/exec — run a command in the app's live VM (one of them, never all) and answer when it ends. Sent once: when the call
   * fails without an answer, or with a 502 or a 413 `output_too_large`, the command may have run. An app that is
   * asleep or stopped is a 409 `not_running` (its `state` in the error's body) and is not woken. A `vm` that does not
   * serve the app is a 404 `vm_not_found`, with those that do (`vms`) in the error's body, and nothing ran.
   */
  async exec(id: string, opts: AppExecOptions): Promise<AppExecResult> {
    if (!isPlainObject(opts)) throw refuse('options', 'apps.exec needs a plain options object');
    const { cmd, cwd, env, timeout_ms, vm } = opts, path = `${this.at(id, vm)}/exec`;
    if (!Array.isArray(cmd) || !cmd.length || cmd.some((w) => typeof w !== 'string')) {
      throw refuse('cmd', "cmd must be the program and its arguments as a list of strings; for a shell line, ['sh', '-c', line]");
    }
    if (env !== undefined && (!isPlainObject(env) || Object.values(env).some((v) => typeof v !== 'string'))) {
      throw refuse('env', 'env must be a plain object of KEY: string');
    }
    const timeoutMs = Math.max((timeout_ms ?? EXEC_DEFAULT_MS) + EXEC_ANSWER_MS, this.client.timeoutMs);
    return this.client.requestOnce('POST', path, { cmd, cwd, env, timeout_ms }, { redirect: 'error', timeoutMs });
  }

  /** Hostnames of the user's own that serve the app. */
  readonly domains = {
    /** GET /v1/apps/:id/domains */
    list: async (id: string): Promise<AppCustomDomain[]> => this.read(`${this.base(id)}/domains`),
    /** POST /v1/apps/:id/domains — add a hostname; add the records in `dns_instructions`, then `verify`. */
    add: async (id: string, hostname: string): Promise<AppCustomDomain> => {
      const path = `${this.base(id)}/domains`;
      if (typeof hostname !== 'string' || !hostname.trim()) throw refuse('hostname', 'domains.add needs a hostname');
      return this.change('POST', path, { hostname: hostname.trim() });
    },
    /** POST /v1/apps/:id/domains/:did/verify — check the hostname's DNS now. Records that are not there yet are a
     *  422 `txt_missing` or `dns_not_pointed`, with what was found in the error's body. */
    verify: async (id: string, domainId: string): Promise<AppCustomDomain> =>
      this.change('POST', `${this.base(id)}/domains/${resourceIdSegment(domainId, 'domain id')}/verify`, {}),
    /** PATCH /v1/apps/:id/domains/:did — send its visitors to another verified hostname of the app (a 308 to the same
     *  path and query), or with `redirect_to: null` serve the app on it again. */
    update: async (id: string, domainId: string, change: { redirect_to: string | null }): Promise<AppCustomDomain> => {
      const path = `${this.base(id)}/domains/${resourceIdSegment(domainId, 'domain id')}`, to = change?.redirect_to;
      if (to !== null && (typeof to !== 'string' || !to.trim())) throw refuse('redirect_to', 'domains.update needs redirect_to: a hostname of the app, or null');
      return this.change('PATCH', path, { redirect_to: to === null ? null : to.trim() });
    },
    /** DELETE /v1/apps/:id/domains/:did */
    remove: async (id: string, domainId: string): Promise<{ id: string; deleted: true }> =>
      this.change('DELETE', `${this.base(id)}/domains/${resourceIdSegment(domainId, 'domain id')}`),
  };

  /** The secret address that deploys the app as it is set up, for a tool that has no API key. It grants that deploy and nothing else. */
  readonly deployHook = {
    /** POST /v1/apps/:id/deploy-hook — make it. An app has one: this ends the one it had. The answer is the only one with its key. */
    create: async (id: string): Promise<AppDeployHook> => {
      const { path, created_at } = await this.change('POST', `${this.base(id)}/deploy-hook`, {});
      const at = new URL(this.client.apiUrl.replace(/\/+$/, '') + path);
      return { url: at.origin + at.pathname, key: at.searchParams.get('key') ?? '', created_at };
    },
    /** DELETE /v1/apps/:id/deploy-hook — its address stops working at once. */
    remove: async (id: string): Promise<{ deploy_hook: null }> => this.change('DELETE', `${this.base(id)}/deploy-hook`),
  };

  /** The previews an app has of its pull requests. */
  readonly previews = {
    /** GET /v1/apps/:id/previews — at most 200 pull requests; `total` counts them all. */
    list: async (id: string): Promise<AppPreviews> => this.read(`${this.base(id)}/previews`),
    /** POST /v1/apps/:id/previews/:number/deploy — deploy the newest commit of an open pull request, also when its preview
     *  was deleted. It gets in line: the answer says what it waits for, and `previews.list` when it is deployed. One that
     *  can have no preview is a 409 `no_preview`, with the `reason` in the error's body. */
    deploy: async (id: string, number: number): Promise<AppPullRequest> => {
      const path = `${this.base(id)}/previews`;
      if (!Number.isSafeInteger(number) || number < 1) throw refuse('number', 'previews.deploy needs the number of a pull request');
      return this.change('POST', `${path}/${number}/deploy`, {});
    },
  };

  private alert(id: string, kind: string): string { return `${this.base(id)}/alerts/${resourceIdSegment(kind, 'alert kind')}`; }

  /** What the app's owner is alerted about, and what set an alert off. */
  readonly alerts = {
    /** GET /v1/apps/:id/alerts — a preview has none, and a static site only `deploy_failed`. */
    list: async (id: string): Promise<AppAlerts> => this.read(`${this.base(id)}/alerts`),
    /** PUT /v1/apps/:id/alerts/:kind — change one alert; answers it as it is now. An edit naming nothing is refused
     *  before any request. */
    set: async (id: string, kind: AppAlertKind, opts: AppAlertOptions): Promise<AppAlert> => {
      const path = this.alert(id, kind);
      if (!isPlainObject(opts) || Object.values(opts).every((v) => v === undefined)) {
        throw refuse('options', 'alerts.set needs at least one of on, threshold, for_minutes, email and webhook');
      }
      return this.change('PUT', path, opts);
    },
    /** DELETE /v1/apps/:id/alerts/:kind — put one alert back to its default; answers it as it is now. */
    reset: async (id: string, kind: AppAlertKind): Promise<AppAlert> => this.change('DELETE', this.alert(id, kind)),
  };

  /** Where the log lines of the organization's apps are sent, outside the platform. Changes are for owners and admins. */
  readonly logTargets = {
    /** GET /v1/apps/log-targets — each with how it does: `ok`, `failing`, `off` or `no_data`. `limit`: how many there can be. */
    list: async (): Promise<{ log_targets: AppLogTarget[]; limit: number }> => this.read(LOG_TARGETS),
    /** POST /v1/apps/log-targets — lines go there from now on. An address that nothing can be sent to is a 400 `bad_url`. */
    create: async (opts: AppLogTargetCreateOptions): Promise<AppLogTarget> => this.change('POST', LOG_TARGETS, logTargetBody(opts, 'logTargets.create')),
    /** PATCH /v1/apps/log-targets/:id — what waits goes to where it is then. */
    update: async (id: string, opts: AppLogTargetUpdateOptions): Promise<AppLogTarget> => {
      const path = logTargetPath(id), body = logTargetBody(opts, 'logTargets.update');
      if (body.url === undefined && body.headers === undefined && !body.resume) throw refuse('options', 'logTargets.update needs url, headers or resume: true');
      return this.change('PATCH', path, body);
    },
    /** DELETE /v1/apps/log-targets/:id — lines that still wait for it are not sent. */
    delete: async (id: string): Promise<{ ok: true }> => this.change('DELETE', logTargetPath(id)),
    /** POST /v1/apps/log-targets/:id/test — send it one line now. A target that does not take it is an answer with `ok: false`, not an error. */
    test: async (id: string): Promise<AppLogTargetTest> => this.change('POST', `${logTargetPath(id)}/test`, {}),
  };

  private project(id: string): string { return `/v1/apps/projects/${resourceIdSegment(id, 'project id')}`; }

  /** Projects: apps that belong together, and the variables each of them is given. An app is put in one by its `project_id`. */
  readonly projects = {
    /** GET /v1/apps/projects */
    list: async (): Promise<AppProjectSummary[]> => this.read('/v1/apps/projects'),
    /** POST /v1/apps/projects — a name in use is a 409 `project_name_taken`. */
    create: async (opts: AppProjectCreateOptions): Promise<AppProject> => {
      if (!isPlainObject(opts) || typeof opts.name !== 'string' || !opts.name.trim()) throw refuse('name', 'projects.create needs { name }');
      return this.change('POST', '/v1/apps/projects', appBody(opts, 'projects.create'));
    },
    /** GET /v1/apps/projects/:id — with which of its apps wait for an edit. */
    get: async (id: string): Promise<AppProject> => this.read(this.project(id)),
    /** PATCH /v1/apps/projects/:id — its name and shared variables. The code of each of its apps can read them, the secret ones too, and whoever can
     *  deploy an app can put one in it. It deploys nothing: a release has what was shared when it
     *  was made, and `deploy` makes one for each app that runs without the edit. */
    update: async (id: string, opts: AppProjectUpdateOptions): Promise<AppProject> => {
      const path = this.project(id);
      return this.change('PATCH', path, editBody(opts, 'projects.update', PROJECT_FIELDS));
    },
    /** DELETE /v1/apps/projects/:id — one that still has apps is a 409 `project_has_apps`, with their slugs in the error's body. */
    delete: async (id: string): Promise<{ id: string; deleted: true }> => this.change('DELETE', this.project(id)),
    /** POST /v1/apps/projects/:id/deploy — deploy the running apps that an edit waits for, each with the code it has. One whose saved
     *  source is not what it runs is refused (`source_not_live`): deploy it by itself. An app that is refused does not keep the others
     *  back, so look at `refused`: this throws only when it did nothing for the project as a whole. One call asks a limited number of
     *  apps: with a `next` in the answer, give it as `after` to go on. */
    deploy: async (id: string, opts: { after?: string } = {}): Promise<AppProjectDeployed> => this.change('POST', `${this.project(id)}/deploy${opts.after ? `?after=${encodeURIComponent(opts.after)}` : ''}`, {}).catch((e) => {
      // Every app refused is a 409 with the same answer.
      if (e instanceof PlatinumError && e.status === 409 && Array.isArray((e.body as Partial<AppProjectDeployed> | null)?.refused)) return e.body as AppProjectDeployed;
      throw e;
    }),
  };

  /** Saved git credentials a git source names by `connection_id`. */
  readonly connections = {
    /** GET /v1/apps/connections — the org's connections, and whether a GitHub App can be installed. */
    list: async (): Promise<GitConnectionList> => this.read('/v1/apps/connections'),
    /** POST /v1/apps/connections — save a personal access token (checked with GitHub first). */
    create: async (opts: { token: string; name?: string }): Promise<GitConnection> => {
      if (!isPlainObject(opts) || typeof opts.token !== 'string' || !opts.token) throw refuse('token', 'connections.create needs { token }');
      return this.change('POST', '/v1/apps/connections', { token: opts.token, ...(opts.name !== undefined ? { name: opts.name } : {}) });
    },
    /** DELETE /v1/apps/connections/:cid */
    delete: async (id: string): Promise<{ id: string; deleted: true }> =>
      this.change('DELETE', `/v1/apps/connections/${resourceIdSegment(id, 'connection id')}`),
    /** GET /v1/apps/connections/:cid/repos — repositories the connection can reach. */
    repos: async (id: string): Promise<{ repos: GitRepository[] }> =>
      this.read(`/v1/apps/connections/${resourceIdSegment(id, 'connection id')}/repos`),
  };
}
