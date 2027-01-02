// The Apps pages' pure logic: URLs, states, release steps, variables, sources and logs. No React, no fetch, so every
// rule here is tested directly (test/apps.test.ts). The pages are app/dashboard/_apps/*.
//
// The API is /v1/apps (apps/api/src/api/apps.ts). Every reader here accepts an older control plane that does not send
// the newer fields (steps, trigger, commit, error, health, auto_deploy, durations): what is missing is derived from
// the status when that is honest, and left out otherwise.

/* ── types ────────────────────────────────────────────────────────────────── */

export type AppSource =
  | { kind: 'image'; image: string; username?: string; has_token?: boolean }
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; connection_id?: string; has_token?: boolean }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  /** An uploaded folder served as it is, with no VM: there is nowhere to run a release command. */
  | { kind: 'static'; bundle_s3_key: string; spa?: boolean };

export type StepName = 'build' | 'release' | 'boot' | 'health' | 'switch';
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export type Step = { name: StepName; status: StepStatus; started_at?: string | null; finished_at?: string | null };
export type Commit = { sha: string; branch?: string | null; message?: string | null; author?: string | null };
export type SkippedPush = { sha: string; message?: string | null; author?: string | null; files: number; at: string };
export type DeployError = { code?: string | null; step?: string | null; message: string; hint?: string | null;
  /** The port the app listens on in place of its own, when that failed the health check. */
  listens_on?: number };

export type Deployment = {
  id: string; seq: number; status: string; source?: AppSource | null;
  errorMessage?: string | null; createdAt?: string; templateId?: string | null; sandboxId?: string | null;
  trigger?: string | null; commit?: Commit | null; steps?: Step[] | null; error?: DeployError | null;
  started_at?: string | null; finished_at?: string | null; duration_ms?: number | null; build_logs?: string; can_rollback?: boolean;
};

export type EnvMask = Record<string, { secret?: boolean; value?: string }>;
/** A volume in the app's VM, keyed by where it is mounted. */
export type AppVolumeMount = { volume: string; read_only?: boolean; subdir?: string };

export type App = {
  id: string; slug: string; name?: string | null; state: string; source?: AppSource | null; url?: string;
  port: number; healthPath?: string | null; cpu?: number | null; ramMb?: number | null; diskGb?: number | null; region?: string | null;
  /** How many VMs it is to run on, each of that size. */
  replicas?: number;
  /** What each of its VMs gets, also where no size was set. Absent: an API that does not say. */
  size?: { cpu: number; ram_mb: number; disk_gb: number } | null;
  /** The range in which the platform moves that number by itself, to keep the CPU under `cpu` percent. null: it does not. An API that cannot leaves it out. */
  autoscale?: { min: number; max: number; cpu: number } | null;
  /** The last time the platform changed that number, and why it leaves it for now though it would change it. */
  autoscale_last?: { at: string; from: number; to: number; reason: string } | null; autoscale_waits?: string | null;
  buildEnv?: Record<string, string | { value?: string }>; build_env?: EnvMask; runtime_env?: EnvMask;
  currentDeploymentId?: string | null; currentSandboxId?: string | null; createdAt?: string; updatedAt?: string;
  auto_deploy?: boolean; auto_deploy_paused_by?: string | null; health?: string; health_allow_auth?: boolean; deployments?: Deployment[];
  /** The folders and files a push has to touch to be deployed; none: every push is. An older API leaves it out. */
  watch_paths?: string[];
  /** The last push since the newest release that touched none of them. */
  skipped_push?: SkippedPush | null;
  /** via_github_app: the GitHub App is set up to send the pushes; whether they arrive is not known. An older API leaves it out. */
  git_webhook?: { path: string; secret: string | null; via_github_app?: boolean } | null;
  /** Whether it has a secret address that deploys it; the address is only in the answer to making it. An API without them leaves it out. */
  deploy_hook?: { created_at: string } | null;
  /** Minutes with no requests before the app sleeps; null: always on. An older API leaves it out. */
  sleep_after_minutes?: number | null;
  volumes?: Record<string, AppVolumeMount> | null;
  /** Who can open its URL. The secret itself is never sent back, only whether there is one. */
  access_mode?: AccessMode; has_access_secret?: boolean;
  /** Run once per deploy in the new image, before it goes live. The words as they are run: no shell unless they name one. */
  release_cmd?: string[] | null;
  /** What the app starts with in place of its image's command, its words as they are run. null: the image's own. An API that cannot set it leaves it out. */
  start_cmd?: string[] | null;
  /** Run in the app to see whether it is well, in place of `healthPath`. null: none. With neither it is well while its program runs. An API that cannot set it leaves it out. */
  health_cmd?: string[] | null;
  /** Minutes the app may take to start, and its release command to run. null: the usual time. An API that cannot set them leaves them out. */
  start_timeout_minutes?: number | null;
  release_timeout_minutes?: number | null;
  /** Its ports beside `port`, by name, at most one, and the address of each. An API that cannot set one leaves them out. */
  ports?: Record<string, number>; port_urls?: Record<string, string>;
  /** The VMs that serve it now. `detail`: why one is unhealthy, which can be what the app printed. An older API leaves either out. */
  vms?: Array<{ id: string; state: string; health?: string; detail?: string | null }>;
  /** What the GitHub App is set up to do for its repository; absent when that is not on GitHub. `approve_url`: where the owner accepts a permission it lacks. */
  github_access?: { pull_requests: 'yes' | 'no' | 'unknown'; approve_url: string | null };
  /** The app and the pull request that it is a preview of; absent when it is none. It follows both, and takes no change by itself. */
  preview_of?: { app_id: string; app_slug: string | null; pull_request: number };
};

/** A release in the list of every app's: the API says which app it is of. */
export type AppDeployment = Deployment & { app: Pick<App, 'id' | 'slug' | 'name' | 'state'> };

/* ── URLs: #apps, #apps/new, #apps/deployments, #apps/github, #apps/<id>/<tab>, #apps/<id>/previews/setup, #apps/<id>/deployments/<deployment> ───────────────────────────── */

export const APP_TABS = ['overview', 'observability', 'deployments', 'previews', 'logs', 'alerts', 'variables', 'settings'] as const;
export type AppTab = (typeof APP_TABS)[number];
/** The tabs an app has. `telemetry`: its output is saved, and Observability shows it in place of Logs. `previews`: pull
 *  requests can have one here. Files served as they are write no log and read no variables. */
export const appTabs = (a: App, telemetry: boolean, previews = false): AppTab[] => APP_TABS.filter((t) => {
  if (t === 'observability') return telemetry;
  if (t === 'logs') return !telemetry && runsInVm(a);
  if (a.preview_of) return t === 'overview' || t === 'deployments';   // it has no settings of its own
  return t === 'previews' ? previews && !!a.github_access : t !== 'variables' || runsInVm(a);
});
export type AppsRoute =
  | { page: 'list' } | { page: 'new' } | { page: 'deployments' } | { page: 'github' }
  /** `setup`: what previews are given and cost, on the Previews tab. */
  | { page: 'app'; id: string; tab: AppTab; setup?: boolean }
  | { page: 'deployment'; id: string; deployment: string };

/** The dashboard tab a hash belongs to: `#apps/app_1/logs` is the Apps tab. */
export const hashTab = (hash: string): string => hash.replace(/^#/, '').split('/')[0];

export function parseAppsHash(hash: string): AppsRoute {
  const [, id, tab, sub] = hash.replace(/^#/, '').split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if (!id) return { page: 'list' };
  if (id === 'new' || id === 'deployments' || id === 'github') return { page: id };
  if (tab === 'deployments' && sub) return { page: 'deployment', id, deployment: sub };
  return { page: 'app', id, tab: (APP_TABS as readonly string[]).includes(tab) ? (tab as AppTab) : 'overview', ...(tab === 'previews' && sub === 'setup' ? { setup: true } : {}) };
}

export function appsHref(r: AppsRoute): string {
  if (r.page === 'list') return '#apps';
  if (r.page === 'new' || r.page === 'deployments' || r.page === 'github') return `#apps/${r.page}`;
  const base = `#apps/${encodeURIComponent(r.id)}`;
  if (r.page === 'deployment') return `${base}/deployments/${encodeURIComponent(r.deployment)}`;
  return r.tab === 'overview' ? base : `${base}/${r.tab}${r.setup ? '/setup' : ''}`;
}

/** Where a deploy, rollback or save goes: the deployment it answered with. An older API only says "queued", so the
 *  list of deployments is the honest place to land. */
export function afterDeployHref(appId: string, r: any): string {
  const d = r?.deployment;
  return d?.id ? appsHref({ page: 'deployment', id: appId, deployment: d.id }) : appsHref({ page: 'app', id: appId, tab: 'deployments' });
}

/* ── the first app ────────────────────────────────────────────────────────── */

/** From nothing to a deployed folder. `login` is the CLI's sign-in for this organization (lib/agent-guide.ts). */
export const CLI_STEPS = (login: string) => ['npm install -g @platinum-dev/cli', login, 'pt app deploy . --wait'];

export const appsAgentPrompt = (login: string): string => [
  'Deploy the project in this folder to Platinum Apps and give me its URL.',
  '',
  '1. Install the CLI: npm install -g @platinum-dev/cli',
  `2. Sign in: ${login} (it opens my browser; wait for me to approve it). Never ask me to paste a key.`,
  '3. If there is no Dockerfile, write one. The server must listen on 0.0.0.0, and the Dockerfile must EXPOSE its port.',
  '4. Find the variables the project needs (.env.example, the code). Ask me for the secret ones. .env files are never uploaded.',
  '5. Deploy: pt app deploy . --wait --secret "NAME=value,OTHER=value"',
  '   The first deploy creates the app, named after the folder (--app my-name to choose). After that, `pt app deploy .` updates it.',
  '6. If it fails, read the error and the log it printed, fix the project and deploy again.',
  '',
  'GET / must answer 2xx or 3xx. If it does not, pass --health-path with a path that does.',
].join('\n');

/* ── states ───────────────────────────────────────────────────────────────── */

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

export const isActive = (status?: string) => ['queued', 'building', 'booting', 'checking'].includes(status || '');

/** Asleep after its idle time: the next request wakes it. Either field may say so, whatever the other one says. */
export const isAsleep = (a: Pick<App, 'state' | 'health'>) => a.state === 'sleeping' || a.health === 'sleeping';

/** The app with what a change to it answered: the app as it is now, less its deployments, or only its new state. What
 *  the answer says of the request itself is not part of the app. An answer that is not about the app changes nothing. */
export function withAnswer(app: App | undefined, answer: any): App | undefined {
  if (!app || answer?.id !== app.id) return app;
  const { op: _op, sandbox: _sandbox, deployment: _deployment, redeploy_queued: _queued, redeployed: _redeployed, release_cmd_may_have_run: _ran, source_not_live: _kept, hint: _hint, ...now } = answer;
  return { ...app, ...now };
}

/** On how many VMs an app runs, for one that is to run on several, and how many of them are well when not all are. While
 *  nothing is known of any, as when it is asleep, the number alone. */
export function vmsText(a: Pick<App, 'replicas' | 'vms'>): string | null {
  const n = a.replicas ?? 1, vms = a.vms ?? [], well = vms.filter((v) => v.state === 'running' && v.health === 'healthy').length;
  return n < 2 ? null : well < n && vms.some((v) => v.health === 'healthy' || v.health === 'unhealthy') ? `${well} of ${n} healthy` : String(n);
}

/** Its VM is on its way up, and has not been asked for its health yet: just started, woken, or replaced. */
export const isStarting = (a: Pick<App, 'state' | 'health'>) => a.state === 'degraded' && a.health === 'unknown';

/** An app's one state word. Unhealthy wins over running: the API may report either first. */
export function appState(a: Pick<App, 'state' | 'health'>): { label: string; tone: Tone } {
  if (isAsleep(a)) return { label: 'Sleeping', tone: 'neutral' };
  if (isStarting(a)) return { label: 'Starting', tone: 'info' };
  if (a.state === 'degraded' || (a.state === 'running' && a.health === 'unhealthy')) return { label: 'Unhealthy', tone: 'warn' };
  const known: Record<string, { label: string; tone: Tone }> = {
    running: { label: 'Running', tone: 'ok' }, deploying: { label: 'Deploying', tone: 'info' },
    created: { label: 'Not deployed', tone: 'neutral' }, stopped: { label: 'Stopped', tone: 'neutral' }, failed: { label: 'Failed', tone: 'danger' },
  };
  return known[a.state] ?? { label: a.state ? a.state[0].toUpperCase() + a.state.slice(1) : 'Unknown', tone: 'neutral' };
}

/** A release that was live once: its switch ran (or an older API says nothing about steps, and it had a VM). */
export function wasLive(d: Deployment): boolean {
  if (d.status === 'live') return true;
  if (d.status !== 'superseded') return false;
  const sw = d.steps?.find((s) => s.name === 'switch');
  return sw ? sw.status === 'done' : !!d.sandboxId;
}

/** A release's state word. `serving` false: its app is stopped, so the current release is not called live. */
export function deploymentState(d: Deployment, serving = true): { label: string; tone: Tone } {
  switch (d.status) {
    case 'queued': return { label: 'Queued', tone: 'neutral' };
    case 'building': return { label: 'Building', tone: 'info' };
    // The release command runs while a deploy is booting; its step says so.
    case 'booting': return { label: d.steps?.some((s) => s.name === 'release' && s.status === 'running') ? 'Releasing' : 'Starting', tone: 'info' };
    case 'checking': return { label: 'Checking', tone: 'info' };
    case 'live': case 'healthy': return serving ? { label: 'Live', tone: 'ok' } : { label: 'Stopped', tone: 'neutral' };
    // Superseded covers two different stories: it served and was replaced, or a newer deploy overtook it in the queue.
    case 'superseded': return { label: wasLive(d) ? 'Replaced' : 'Skipped', tone: 'neutral' };
    case 'failed': return { label: 'Failed', tone: 'danger' };
    case 'cancelled': return { label: 'Cancelled', tone: 'neutral' };
    default: return { label: d.status || 'Unknown', tone: 'neutral' };
  }
}

/** Rolling back needs a release that was live and whose build is still kept (the API says so when it knows). */
export const canRollBack = (d: Deployment) => d.status === 'superseded' && (d.can_rollback ?? !!d.templateId) && wasLive(d);

/** A deploy can be cancelled until it starts switching traffic. */
export function canCancel(d: Deployment): boolean {
  if (!isActive(d.status) || !d.steps?.length) return false;   // an older API has no cancel route
  const sw = d.steps.find((s) => s.name === 'switch');
  return !sw || sw.status === 'pending';
}

export const TRIGGER_LABEL: Record<string, string> = {
  create: 'First deploy', manual: 'Manual', push: 'Git push', env: 'Settings', rollback: 'Rollback', hook: 'Deploy hook',
};

/* ── steps ────────────────────────────────────────────────────────────────── */

const ORDER: StepName[] = ['build', 'boot', 'health', 'switch'], WITH_RELEASE: StepName[] = ['build', 'release', 'boot', 'health', 'switch'];
export const STEP_LABEL: Record<StepName, string> = { build: 'Build', release: 'Release', boot: 'Start', health: 'Health check', switch: 'Go live' };

/** Which step an older API's failure belongs to, from its message, else from how far the release got. */
function failedStep(d: Deployment): StepName {
  const named = d.error?.step as StepName;
  if (ORDER.includes(named)) return named;
  const m = (d.error?.message || d.errorMessage || '').toLowerCase();
  if (/health/.test(m)) return 'health';
  if (/boot|sandbox/.test(m)) return 'boot';
  if (/build|template/.test(m)) return 'build';
  return !d.templateId ? 'build' : !d.sandboxId ? 'boot' : 'health';
}

/** The steps in order, always all of them. Without `steps` they are read off the status, with no timings. The release
 *  command's is there when it ran, and when the app has one (`releases`). */
export function stepsOf(d: Deployment, releases = false): Step[] {
  const ran = d.steps?.find((s) => s.name === 'release')?.status;
  const order = ran && ((releases && d.source?.kind !== 'static') || (ran !== 'pending' && ran !== 'skipped')) ? WITH_RELEASE : ORDER;
  if (d.steps?.length) return order.map((name) => d.steps!.find((s) => s.name === name) ?? { name, status: 'pending' as const });
  const upTo = (at: number, here: StepStatus, after: StepStatus): Step[] =>
    ORDER.map((name, i) => ({ name, status: i < at ? 'done' : i === at ? here : after }));
  switch (d.status) {
    case 'building': return upTo(0, 'running', 'pending');
    case 'booting': return upTo(1, 'running', 'pending');
    case 'checking': return upTo(2, 'running', 'pending');
    case 'live': case 'healthy': return upTo(4, 'done', 'done');
    case 'superseded': return wasLive(d) ? upTo(4, 'done', 'done') : upTo(0, 'skipped', 'skipped');
    case 'failed': return upTo(ORDER.indexOf(failedStep(d)), 'failed', 'skipped');
    case 'cancelled': return upTo(0, 'skipped', 'skipped');
    default: return upTo(0, 'pending', 'pending');
  }
}

export function errorOf(d: Deployment): DeployError | null {
  if (d.error?.message) return d.error;
  return d.errorMessage ? { message: d.errorMessage } : null;
}
export const ERROR_TITLE: Record<string, string> = {
  build_failed: 'The build failed', boot_failed: 'The app did not start', health_failed: 'The health check failed', release_failed: 'The release command failed',
  quota: 'A limit was reached', cancelled: 'Cancelled', internal: 'Something went wrong on our side',
};

/* ── time ─────────────────────────────────────────────────────────────────── */

const ms = (t?: string | null) => { const v = t ? Date.parse(t) : NaN; return Number.isFinite(v) ? v : null; };

/** Elapsed time between two stamps, or until `now` while it is still going. Never negative (clock skew). */
export function elapsed(from: string | null | undefined, to: string | null | undefined, now: number): number | null {
  const a = ms(from);
  return a == null ? null : Math.max(0, (ms(to) ?? now) - a);
}

export function durationOf(d: Deployment, now: number): number | null {
  if (typeof d.duration_ms === 'number' && !isActive(d.status)) return d.duration_ms;
  if (!d.started_at) return null;
  if (!d.finished_at && !isActive(d.status)) return null;
  return elapsed(d.started_at, d.finished_at, now);
}

export function fmtDuration(v: number | null | undefined): string {
  if (v == null) return '';
  const s = Math.floor(v / 1000);
  if (s < 1) return '<1s';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/* ── sleep when idle ───────────────────────────────────────────────────────── */

/** The minutes the API takes. The form holds them as typed, and null for always on; only decimal digits pass. */
export const SLEEP_MAX = 1440;
export const SLEEP_PRESETS = [5, 15, 60] as const;
export const sleepForm = (min?: number | null): string | null => (min ? String(min) : null);
export function sleepProblem(v: string | null): string | null {
  if (v === null) return null;
  return /^\d+$/.test(v) && +v >= 1 && +v <= SLEEP_MAX ? null : `Enter whole minutes from 1 to ${SLEEP_MAX}.`;
}
/** What the API is sent: null turns sleeping off. */
export const sleepValue = (v: string | null): number | null => (v === null ? null : Number(v));
export const fmtSleep = (min?: number | null): string => (!min ? 'Always on' : min % 60 === 0 ? `After ${min / 60} h idle` : `After ${min} min idle`);

/* ── who can open it ───────────────────────────────────────────────────────── */

/** `none`: the app has no address. */
export type AccessMode = 'public' | 'password' | 'token' | 'none';
export const hasSecret = (mode: AccessMode) => mode === 'password' || mode === 'token';
/** The form. `secret` is the new one as typed, or null while the stored one is kept. */
export type AccessForm = { mode: AccessMode; secret: string | null };
export const accessForm = (a: Pick<App, 'access_mode' | 'has_access_secret'>): AccessForm => ({ mode: a.access_mode ?? 'public', secret: a.has_access_secret ? null : '' });
/** `stored`: the app has a secret, so a blank one keeps it. */
export function accessProblem({ mode, secret }: AccessForm, stored: boolean): string | null {
  if (!hasSecret(mode)) return null;
  if (!secret) return stored ? null : `Enter a ${mode}.`;
  if (secret.length < 8 || secret.length > 512) return `Use 8 to 512 characters for the ${mode}.`;
  return mode === 'token' && !/^[!-~]([ -~]*[!-~])?$/.test(secret) ? 'Use plain letters, digits and symbols for the token, with no space at either end.' : null;
}
/** What the API is sent: the mode when it changed, a secret only when one was typed for it. */
export const accessPatch = (f: AccessForm, was: AccessMode): { access_mode?: AccessMode; access_secret?: string } =>
  ({ ...(f.mode !== was ? { access_mode: f.mode } : {}), ...(hasSecret(f.mode) && f.secret ? { access_secret: f.secret } : {}) });

/* ── custom domains ───────────────────────────────────────────────────────── */

export type DnsInstructions = {
  txt: { type: 'TXT'; host: string; value: string }; cname: { type: 'CNAME'; host: string; target: string };
  is_apex: boolean; apex_note?: string | null;
};
/** pending: waiting for its DNS records; verified and active: proven, and the app answers on it; suspended: it was, and
 *  its DNS stayed wrong for days. `failing_since`: it still answers, but its DNS is wrong; `reason` says how. */
export type AppCustomDomain = {
  id: string; app_id?: string; hostname: string; status: 'pending' | 'verified' | 'active' | 'suspended';
  verified_at: string | null; created_at: string; dns_instructions: DnsInstructions;
  failing_since?: string | null; reason?: { code: string; message: string | null } | null;
};

/** The most one app can have (apps/api/src/apps/domains.ts MAX_CUSTOM_DOMAINS_PER_APP). */
export const DOMAINS_MAX = 10;
/** The app answers on it (the API serves verified and active alike). */
export const domainLive = (d: Pick<AppCustomDomain, 'status'>) => d.status === 'verified' || d.status === 'active';
/** Its DNS has something to put right, and Verify looks at it again. */
export const domainNeedsDns = (d: Pick<AppCustomDomain, 'status' | 'failing_since'>) => !domainLive(d) || !!d.failing_since;
export function domainState(d: Pick<AppCustomDomain, 'status' | 'failing_since'>): { label: string; tone: Tone } {
  if (d.status === 'suspended') return { label: 'Suspended', tone: 'danger' };
  if (!domainLive(d)) return { label: 'Pending', tone: 'neutral' };
  if (d.failing_since) return { label: 'DNS failing', tone: 'warn' };
  return { label: d.status === 'active' ? 'Active' : 'Verified', tone: 'ok' };
}
/** The records to add at the DNS provider, in the order they are usually added. */
export const dnsRecords = (i?: DnsInstructions | null): Array<{ type: string; host: string; value: string }> =>
  i ? [{ type: 'CNAME', host: i.cname.host, value: i.cname.target }, { type: 'TXT', host: i.txt.host, value: i.txt.value }] : [];

/** What people paste for a domain: a URL, capitals, one trailing dot, an international name (sent as punycode, as the
 *  API stores it). */
export function normalizeHostname(v: string): string {
  let h = v.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
  if (h.endsWith('.')) h = h.slice(0, -1);   // the DNS root; a second dot is an empty label, refused below
  // A port or credentials would be dropped by the URL, not refused: those stay as typed.
  if (/[^\x00-\x7f]/.test(h) && !/[\s:@\\]/.test(h)) h = urlHost(h) ?? h;
  return h;
}
/** The host as a browser reads it (`127.0x1` is the address 127.0.0.1), or null when it is none. */
const urlHost = (h: string): string | null => { try { return new URL(`http://${h}`).hostname; } catch { return null; } };
/** The API's rules (apps/api/src/apps/domains.ts normalizeCustomDomain), so a refusal shows before it is sent: names no
 *  one can hold in public DNS, this platform's own, and room for the `_platinum-verify.` record's name in DNS's 253. */
const NOT_PUBLIC = ['localhost', 'local', 'internal', 'invalid', 'test', 'example', 'onion', 'home.arpa'];
const OURS = ['platinum.dev'];
const HOSTNAME_MAX = 253 - '_platinum-verify.'.length;
const atOrUnder = (h: string, d: string) => h === d || h.endsWith(`.${d}`);
export function hostnameProblem(v: string): string | null {
  const h = normalizeHostname(v);
  if (!h) return 'Enter a domain, like www.example.com.';
  const labels = h.split('.');
  if (h.length > HOSTNAME_MAX) return `Use a domain of ${HOSTNAME_MAX} characters or fewer.`;
  if (labels.length < 2 || !labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) || /^\d+$/.test(labels.at(-1)!) || urlHost(h) !== h) return `${h} is not a domain name. Use one like www.example.com.`;
  if (NOT_PUBLIC.some((d) => atOrUnder(h, d))) return `${h} is not a public domain.`;
  const ours = OURS.find((d) => atOrUnder(h, d));
  return ours ? `${h} is under ${ours}, a domain of this platform.` : null;
}
/* ── an app's extra port ───────────────────────────────────────────────────── */

/** A port beside the main one, as it is typed. Both blank: none. */
export type PortForm = { name: string; port: string };
export const portForm = (ports?: Record<string, number>): PortForm => { const [name, port] = Object.entries(ports ?? {})[0] ?? ['', '']; return { name, port: String(port) }; };
export const portsValue = (f: PortForm): Record<string, number> | null => (f.name ? { [f.name]: Number(f.port) } : null);
/** Where the app answers on a port of this name: the API puts the name behind the app's own. */
export const portUrl = (a: Pick<App, 'url'>, name: string): string => (a.url && name ? a.url.replace('.', `--${name}.`) : '');
/** Where the app answers beside its own address, by the name of the port. A static site has one address, whatever port it kept. */
export const extraUrls = (a: Pick<App, 'url' | 'source' | 'port_urls'>): Array<[name: string, url: string]> => (a.url && a.source?.kind !== 'static' ? Object.entries(a.port_urls ?? {}) : []);
/** Why its name cannot be one, by the API's rules (apps/api/src/apps/ports.ts). */
export function portNameProblem(name: string, slug: string): string | null {
  if (name && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return 'Use lowercase letters, digits and single hyphens.';
  const most = 63 - slug.length - 2;
  return name.length > most ? (most > 0 ? `Use at most ${most} characters.` : 'This app’s name leaves no room for one.') : null;
}
export function extraPortProblem(f: PortForm, main: string, slug: string): string | null {
  if (!f.name && !f.port) return null;
  if (!f.name) return 'Name the extra port. The name is part of its address.';
  return portNameProblem(f.name, slug) ?? (!(+f.port >= 1 && +f.port <= 65535) ? 'Enter the extra port, from 1 to 65535.' : +f.port === +main ? `${main} is the main port already.` : null);
}

/* ── an app's commands ─────────────────────────────────────────────────────── */

const PLAIN_WORD = /^[\w@%+=:,./-]+$/;
/** The command as one line. Words a shell would read otherwise are quoted, so the line means the same to one. */
export function cmdLine(cmd?: string[] | null): string {
  if (!cmd?.length) return '';
  if (cmd.length === 3 && cmd[0] === 'sh' && cmd[1] === '-c') return cmd[2];
  return cmd.map((w) => (PLAIN_WORD.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)).join(' ');
}
/** What the API is sent: plain words as they are, which needs no shell in the image; anything more goes through `sh`. */
export function cmdWords(line: string): string[] | null {
  const text = line.trim(), words = text.split(/[ \t]+/);
  if (!text) return null;
  return words.length <= 64 && !words[0].includes('=') && words.every((w) => PLAIN_WORD.test(w)) ? words : ['sh', '-c', text];
}
/** What says that the app is well, in a word or two, and what is wrong when it does not. */
export function healthOf(a: Pick<App, 'port' | 'healthPath' | 'health_cmd'>): { by: 'cmd' | 'program' | 'http'; ask: string; fails: string } {
  if (a.health_cmd?.length) return { by: 'cmd', ask: cmdLine(a.health_cmd), fails: 'does not exit 0.' };
  if (a.healthPath === null) return { by: 'program', ask: 'Its program runs', fails: 'The program ended. It is started again, with longer waits in between.' };
  return { by: 'http', ask: `:${a.port}${a.healthPath || '/'}`, fails: 'does not answer 2xx or 3xx.' };
}
/** What the API refuses in a command that is sent: an argument over 4,096 characters, and over 16 KiB in all. */
export function cmdProblem(what: string, cmd?: string[] | null): string | null {
  if (cmd?.some((w) => w.length > 4096)) return `Keep ${cmd[0] === 'sh' && cmd[1] === '-c' ? '' : 'each word of '}the ${what} command under 4,096 characters.`;
  return new TextEncoder().encode(cmd?.join('')).length > 16 * 1024 ? `Keep the ${what} command under 16 KiB in all.` : null;
}
/** Each time limit in minutes: its field in the API, the usual one and the most there is (LIMITS in the API's apps/limits.ts). */
export const TIME_LIMITS = [
  { field: 'start_timeout_minutes', label: 'Minutes to start', usual: 3, max: 15 },
  { field: 'release_timeout_minutes', label: 'Minutes for the release command', usual: 5, max: 30 },
] as const;
export type TimeLimit = (typeof TIME_LIMITS)[number];
/** Held as typed; empty is the usual one. */
export type LimitForm = Record<TimeLimit['field'], string>;
export const limitForm = (a: Pick<App, TimeLimit['field']> = {}): LimitForm => ({ start_timeout_minutes: String(a.start_timeout_minutes ?? ''), release_timeout_minutes: String(a.release_timeout_minutes ?? '') });
export const limitProblem = (v: string, { usual, max }: TimeLimit): string | null => (v === '' || (/^\d+$/.test(v) && +v >= 1 && +v <= max) ? null : `Enter whole minutes from 1 to ${max}, or nothing for ${usual}.`);
/** Said when a deploy was ended after its release command had been sent (`release_cmd_may_have_run`). */
export const RELEASE_MAY_HAVE_RUN = 'The cancelled deployment’s release command may already have run.';
/** What an edit or a start says of a source whose deploy was cancelled. Redeploy deploys it. */
export const SOURCE_NOT_LIVE = 'The app keeps the code it runs: its saved source is not live. Redeploy to deploy it.';

/* ── volumes ──────────────────────────────────────────────────────────────── */

/** One mount in the editor. `volume` is how the API names the volume: its id as stored (`vol_…`), or a name it is
 *  sent as. The API takes either and stores the id, so a renamed volume stays mounted. */
export type VolumeRow = { path: string; volume: string; subdir: string; readOnly: boolean };
/** A volume of the organization, as GET /v1/volumes lists it. `sharedfs` is a shared volume; `block` is not. */
export type OrgVolume = { id: string; name: string; type?: string };

/** The volume a mount names, by the API's rule (vol/paths.ts namesVolume): an id exactly, a name in any case. Undefined
 *  when it is not in the list (deleted, or not loaded). */
export const volumeOf = (vols: OrgVolume[], ref: string): OrgVolume | undefined =>
  vols.find(/^vol_[0-9A-HJKMNP-TV-Z]{26}$/.test(ref) ? (v) => v.id === ref : (v) => v.name.toLowerCase() === ref.toLowerCase());
export const volumeName = (vols: OrgVolume[], ref: string) => volumeOf(vols, ref)?.name ?? ref;

/** Rows as the API stores them. A folder saved before the API kept it absolute (`public`) reads as `/public`. */
export const volumeRows = (v?: Record<string, AppVolumeMount> | null): VolumeRow[] =>
  Object.entries(v || {}).map(([path, m]) => ({ path, volume: m.volume, subdir: !m.subdir ? '' : m.subdir.startsWith('/') ? m.subdir : `/${m.subdir}`, readOnly: !!m.read_only }));
const blank = (r: VolumeRow) => !r.volume && !r.path.trim() && r.subdir === '';
/** The volumes body: every mount that stays. An empty map removes them all. A folder is sent as typed; '' is none. */
export function volumesValue(rows: VolumeRow[]): Record<string, AppVolumeMount> {
  return Object.fromEntries(rows.filter((r) => !blank(r)).map((r) => [r.path.trim(), {
    volume: r.volume, ...(r.readOnly ? { read_only: true } : {}), ...(r.subdir !== '' ? { subdir: r.subdir } : {}),
  }]));
}
/** Whether the mounts differ. Their order says nothing, so the same ones added again are no change. */
export const volumesChanged = (a: VolumeRow[], b: VolumeRow[]) => {
  const canon = (rows: VolumeRow[]) => JSON.stringify(Object.entries(volumesValue(rows)).sort(([x], [y]) => (x < y ? -1 : 1)));
  return canon(a) !== canon(b);
};

/** A writable mount needs a shared volume: while a deploy switches over, the old and the new release both mount it.
 *  A volume of unknown type (an older API, or one not in the list) is left to the API to judge. */
export const needsReadOnly = (r: VolumeRow, vols: OrgVolume[]) => !r.readOnly && volumeOf(vols, r.volume)?.type === 'block';
const absolute = (p: string) => p.startsWith('/') && !p.split('/').includes('..');
export function volumesProblem(rows: VolumeRow[], vols: OrgVolume[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    if (blank(r)) continue;
    const path = r.path.trim(), name = volumeName(vols, r.volume);
    if (!r.volume) return `Choose a volume for ${path || 'each mount'}.`;
    if (!absolute(path) || path === '/') return `Mount ${name} at a folder like /data.`;
    if (seen.has(path)) return `Two volumes are mounted at ${path}.`;
    seen.add(path);
    if (r.subdir !== '' && !absolute(r.subdir)) return `The folder inside ${name} starts with /, like /uploads.`;
    if (needsReadOnly(r, vols)) return `${name} is a block volume: mount it read-only, or use a shared volume to write to it.`;
  }
  return null;
}

/* ── sources and names ────────────────────────────────────────────────────── */

export const repoName = (repo = '') => repo.trim().replace(/^https?:\/\/(www\.)?(github\.com\/)?/i, '').replace(/\/+$/, '').replace(/\.git$/, '');

/** Sent up from a folder by the CLI, so there is no address here to change. */
export const fromFolder = (s?: AppSource | null): boolean => s?.kind === 'source' || s?.kind === 'static';

/** Whether a VM serves the app, by its live release, else by its source. A static site has none: nothing to restart, measure or read a log from. */
export const runsInVm = (a: App): boolean => (a.deployments?.find((d) => d.id === a.currentDeploymentId)?.source ?? a.source)?.kind !== 'static';

export function sourceLabel(s?: AppSource | null): string {
  if (!s) return '';
  if (s.kind === 'image') return s.image;
  if (s.kind === 'git') return repoName(s.repo);
  return 'Uploaded folder';
}

/** `https://github.com/o/r/commit/<sha>` for a GitHub repo, else null (another host's layout is unknown). */
export function commitUrl(s: AppSource | null | undefined, sha?: string | null): string | null {
  if (s?.kind !== 'git' || !sha || !/^https?:\/\/(www\.)?github\.com\//i.test(s.repo)) return null;
  return `https://github.com/${repoName(s.repo)}/commit/${encodeURIComponent(sha)}`;
}
/** Paths as they are typed, one on a line. */
export const pathLines = (v: string): string[] => v.split('\n').map((l) => l.trim()).filter(Boolean);
export const shortSha = (sha?: string | null) => (sha || '').slice(0, 7);

/** What a release is, in one line: its commit message, else the image it runs, else the repo. */
export function releaseTitle(d: Deployment): string {
  if (d.commit?.message) return d.commit.message.split('\n')[0];
  if (d.source?.kind === 'git') return d.source.ref ? `${repoName(d.source.repo)} at ${d.source.ref}` : repoName(d.source.repo);
  return sourceLabel(d.source) || `Deployment #${d.seq}`;
}

/** Accepts what people paste for a repository: a URL, `github.com/o/r`, `o/r`, or the SSH form. */
export function normalizeRepo(v: string): string {
  const t = v.trim();
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/.exec(t);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[\w-]+(\.[\w-]+)+\/.+/.test(t)) return `https://${t}`;
  return /^[\w.-]+\/[\w.-]+$/.test(t) ? `https://github.com/${t}` : t;
}
export const repoLooksValid = (v: string) => /^https?:\/\/[^/\s]+\/[^/\s]+\/[^\s]+$/i.test(normalizeRepo(v));

/** One DNS label. A name taken from the source is cut shorter, so the address stays readable. */
export const SLUG_MAX = 63;
const SLUG_FROM_SOURCE = 40;
export function slugFrom(source: string): string {
  const last = source.trim().replace(/\/+$/, '').split('/').pop() || '';
  return last.replace(/\.git$/, '').split('@')[0].split(':')[0].toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, SLUG_FROM_SOURCE).replace(/^-+|-+$/g, '');
}
export function slugProblem(slug: string): string | null {
  if (!slug) return 'Enter a name.';
  if (slug.length > SLUG_MAX) return `Use ${SLUG_MAX} characters or fewer.`;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(slug)) return 'Use lowercase letters, numbers and hyphens, starting and ending with a letter or number.';
  return null;
}

/** An image needs a version the next deploy can pull again: the API refuses floating tags. */
export function imageProblem(image: string): string | null {
  const v = image.trim();
  if (!v) return null;
  if (/\s/.test(v)) return 'An image name has no spaces.';
  if (v.includes('@sha256:')) return null;
  const tag = v.split('/').pop()!.split(':')[1];
  if (!tag) return 'Add a version, like :1.2.3.';
  return tag === 'latest' ? 'Use a fixed version instead of :latest, so every deploy runs the same image.' : null;
}

/** The repository an image is in, written the one way all its spellings share, as the API compares them. */
export function imageRepository(image: string): string {
  const name = image.trim().replace(/@.*$/, '').replace(/:[^/:]*$/, ''), slash = name.indexOf('/'), first = name.slice(0, Math.max(slash, 0));
  const own = /[.:]|^localhost$/i.test(first), path = own ? name.slice(slash + 1) : name;
  const registry = own ? first.toLowerCase().replace(/^index\.docker\.io$/, 'docker.io') : 'docker.io';
  return `${registry}/${registry === 'docker.io' && !path.includes('/') ? 'library/' : ''}${path}`;
}

/* ── variables ────────────────────────────────────────────────────────────── */

/** One editor row. `sealed`: a stored secret whose value the API never sends back; it stays as it is until replaced. */
export type EnvRow = { key: string; value: string; secret: boolean; sealed?: boolean };
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|SIGNING_?KEY|DATABASE_URL|_DSN$)/i;
/** Names that almost always hold a credential start as secret. Public build-time prefixes never do. */
export const looksSecret = (key: string) => !/^(NEXT_PUBLIC|VITE|PUBLIC|REACT_APP)_/i.test(key) && SECRET_KEY.test(key);

export const runtimeRows = (env?: EnvMask): EnvRow[] =>
  Object.entries(env || {}).map(([key, v]) => v?.secret ? { key, value: '', secret: true, sealed: true } : { key, value: v?.value ?? '', secret: false });
/** Build variables. `build_env` says which are secret; an older API only has the plain `buildEnv` map. */
export const buildRows = (app: Pick<App, 'build_env' | 'buildEnv'>): EnvRow[] => app.build_env ? runtimeRows(app.build_env)
  : Object.entries(app.buildEnv || {}).map(([key, v]) => ({ key, value: typeof v === 'string' ? v : v?.value ?? '', secret: false }));

/** Adds pasted pairs: a name that is already there takes the new value (a stored secret stays a secret). */
export function addPairs(rows: EnvRow[], pairs: Array<{ key: string; value: string }>, runtime: boolean): EnvRow[] {
  const next = rows.filter((r) => r.key.trim() || r.value || r.sealed).map((r) => ({ ...r }));
  for (const p of pairs) {
    const hit = next.find((r) => r.key.trim() === p.key);
    if (hit) { hit.value = p.value; hit.sealed = false; }
    else next.push({ key: p.key, value: p.value, secret: runtime && looksSecret(p.key) });
  }
  return next;
}

export function envProblem(rows: EnvRow[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const key = r.key.trim();
    if (!key) { if (r.value) return 'A value has no name.'; continue; }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `${key} is not a valid name. Use letters, numbers and underscores, and do not start with a number.`;
    if (seen.has(key)) return `${key} is listed twice.`;
    seen.add(key);
  }
  return null;
}

type EnvPatch = Record<string, { value: string; secret?: boolean } | { keep: true } | null>;
/** The runtime_env body (and build_env's, where the API takes edits to it): every variable that stays, `keep` for a secret nobody touched, null for one that was removed.
 *  Nothing is ever left for the API to guess, so a secret can not disappear by being absent. */
export function runtimePatch(before: EnvMask | undefined, rows: EnvRow[]): EnvPatch {
  const out: EnvPatch = {};
  for (const r of rows) {
    const key = r.key.trim();
    if (!key) continue;
    out[key] = r.sealed ? { keep: true } : r.secret ? { value: r.value, secret: true } : { value: r.value };
  }
  for (const key of Object.keys(before || {})) if (!(key in out)) out[key] = null;
  return out;
}
export const envValues = (rows: EnvRow[]): Record<string, { value: string; secret?: boolean }> =>
  Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.secret ? { value: r.value, secret: true } : { value: r.value }]));

const canon = (rows: EnvRow[]) => JSON.stringify(rows.filter((r) => r.key.trim() || r.value).map((r) => [r.key.trim(), r.value, r.secret, !!r.sealed]));
export const envChanged = (a: EnvRow[], b: EnvRow[]) => canon(a) !== canon(b);

/* ── logs ─────────────────────────────────────────────────────────────────── */

// CSI/OSC escape sequences (colours, cursor moves), which a browser would print as noise.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** Log text as lines: no colour codes, and a progress bar redrawn with \r shows only its last frame. */
export function logLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(ANSI, '').replace(/\r\n/g, '\n').split('\n').map((l) => l.includes('\r') ? l.replace(/\r+$/, '').split('\r').pop()! : l);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}
/** Why an app is unhealthy, as lines: what each of its VMs that is says, and the same only once. */
export const whyUnhealthy = (a: Pick<App, 'vms'>): string[] =>
  [...new Set((a.vms ?? []).flatMap((v) => (v.health === 'unhealthy' && v.detail ? [v.detail] : [])))].flatMap(logLines).filter((l) => l.trim());
export type LineTone = 'error' | 'warn' | 'step' | undefined;
export function lineTone(line: string): LineTone {
  if (line.startsWith('[release] ')) return /^\[release\] (\$ |exited 0$)/.test(line) ? 'step' : 'error';
  if (/^\s*(==>|---)/.test(line)) return /fail|error/i.test(line) ? 'error' : 'step';
  if (/\b(error|fatal|panic|exception|traceback|failed)\b/i.test(line) && !/\b(0|no) (errors?|failed)\b/i.test(line)) return 'error';
  return /\b(warn|warning|deprecated)\b/i.test(line) ? 'warn' : undefined;
}

/* ── metrics ──────────────────────────────────────────────────────────────── */

/** `limit` is the memory (MiB) that `vms` VMs had together when the sample was taken; an older API gives neither.
 *  `mem` is what the VMs' hosts see in use, file cache included; `own` of `ownLimit` is what their programs hold, where each VM says so. `disk` (MiB) is of the fullest VM. */
export type Point = { t: number; cpu: number | null; mem: number | null; limit?: number; vms?: number; own?: number; ownLimit?: number; disk?: number; diskLimit?: number };
/** Samples in time order. `t` may be ISO text, seconds or milliseconds. */
export function metricPoints(raw: any): Point[] {
  const at = (t: any) => typeof t === 'string' && !/^\d+$/.test(t) ? Date.parse(t) : Number(t) < 1e11 ? Number(t) * 1000 : Number(t);
  const n = (v: any) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return (Array.isArray(raw?.points) ? raw.points : [])
    .map((p: any) => ({ t: at(p?.t), cpu: n(p?.cpu_pct), mem: n(p?.mem_mb), ...(n(p?.mem_limit_mb) ? { limit: n(p.mem_limit_mb) } : {}), ...(n(p?.vms) ? { vms: n(p.vms) } : {}), ...(n(p?.mem_own_limit_mb) && n(p?.mem_own_mb) != null ? { own: n(p.mem_own_mb), ownLimit: n(p.mem_own_limit_mb) } : {}), ...(n(p?.disk_limit_mb) && n(p?.disk_used_mb) != null ? { disk: n(p.disk_used_mb), diskLimit: n(p.disk_limit_mb) } : {}) }))
    .filter((p: Point) => Number.isFinite(p.t)).sort((a: Point, b: Point) => a.t - b.t);
}
export const fmtMem = (mb?: number | null) => mb == null ? '' : mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GiB` : `${Math.round(mb)} MiB`;

/** What it gets where its owner set no size, in words; nothing for what they did set, or that the API does not say. */
export const usualSize = ({ cpu, ramMb, diskGb, size }: Pick<App, 'cpu' | 'ramMb' | 'diskGb' | 'size'>) => size ? {
  ...(cpu == null ? { cpu: `${size.cpu} vCPU (default)` } : {}), ...(ramMb == null ? { ram: `${fmtMem(size.ram_mb)} (default)` } : {}), ...(diskGb == null ? { disk: `${size.disk_gb} (default)` } : {}),
} : {};
/** The size on one line: "2 vCPU, 2 GiB, 5 GiB disk". */
export function sizeText({ cpu, ramMb, diskGb, size }: Pick<App, 'cpu' | 'ramMb' | 'diskGb' | 'size'>): string {
  const none = cpu == null && ramMb == null && diskGb == null, mark = (set: unknown) => (set == null && !none ? ' (default)' : '');
  const has = { cpu: cpu ?? size?.cpu, ram: ramMb ?? size?.ram_mb, disk: diskGb ?? size?.disk_gb };
  const parts = [has.cpu && `${has.cpu} vCPU${mark(cpu)}`, has.ram && `${fmtMem(has.ram)}${mark(ramMb)}`, has.disk && `${has.disk} GiB disk${mark(diskGb)}`].filter(Boolean).join(', ');
  return parts ? `${parts}${none ? ' (default)' : ''}` : 'Default';
}

/* ── alerts ───────────────────────────────────────────────────────────────── */

/** One of the alerts of an app. `threshold` and `for_minutes` are null for a kind that has none. `no_data`: it is on, and
 *  nothing measured says how it stands. `value` is what was measured when it fired, null while it does not. */
export type AppAlert = {
  kind: string; on: boolean; is_default?: boolean; threshold: number | null; unit?: string | null; for_minutes: number | null;
  email: boolean; webhook: boolean; state: 'ok' | 'firing' | 'off' | 'no_data'; since?: string | null; value?: number | null;
};
/** What became of telling one channel. `sent`: how many have it. `skipped`: why it is not sent. */
export type AppAlertNotice = { channel: string; of: string; to: number; sent: number; skipped?: string | null };
/** One time an alert went off. `ref` is the release of a failed deploy; `limit` is what the threshold was then; `resolution` is why it is over. */
export type AppAlertEvent = {
  id: string; kind: string; ref?: string | null; fired_at: string; resolved_at?: string | null;
  resolution?: string | null; value?: number | null; limit?: number | null; detail?: string | null; notices?: AppAlertNotice[];
};
/** `channels`: what can be told at all. Email needs mail to be set up, a webhook needs one in the organization. */
export type AppAlerts = { alerts: AppAlert[]; events: AppAlertEvent[]; channels?: { email?: boolean; webhook?: boolean } };

type AlertKind = { label: string; note?: string; min?: number; max?: number; step?: number; unit?: string; fmt?: (v: number) => string };
const round = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 1 });
const percent = { min: 1, max: 100, step: 1, unit: '%', fmt: (v: number) => `${round(v)}%` };
/** The kinds this page knows, with the limits the API takes. */
const ALERT_KINDS: Record<string, AlertKind> = {
  app_down: { label: 'App down' },
  deploy_failed: { label: 'Deploy failed' },
  error_rate: { label: 'Error rate', ...percent },
  latency: { label: 'p95 latency', min: 10, max: 120_000, step: 10, unit: 'ms', fmt: (v) => `${round(v)} ms` },
  requests: { label: 'Requests', min: 0.1, max: 100_000, step: 0.1, unit: 'per second', fmt: (v) => `${round(v)}/s` },
  cpu: { label: 'CPU', ...percent }, memory: { label: 'Memory', note: 'Files in /tmp count: they are kept in memory.', ...percent }, disk: { label: 'Disk', ...percent },
};
/** A kind from a newer API still reads as words. */
export const alertKind = (kind: string): AlertKind => ALERT_KINDS[kind] ?? { label: (kind[0] ?? '').toUpperCase() + kind.slice(1).replaceAll('_', ' ') };
export const alertValue = (kind: string, v: number) => (alertKind(kind).fmt ?? round)(v);
/** What sets it off, in one line: "Error rate above 5% for 5 min". */
export const alertRule = (a: Pick<AppAlert, 'kind' | 'threshold' | 'for_minutes'>): string =>
  [alertKind(a.kind).label, a.threshold != null && `above ${alertValue(a.kind, a.threshold)}`, a.for_minutes != null && `for ${a.for_minutes} min`].filter(Boolean).join(' ');
export const ALERT_MINUTES = [1, 2, 5, 10, 15, 30] as const;

/** An alert's settings while they are edited; the threshold as typed. */
export type AlertForm = { threshold: string; for_minutes: number | null; email: boolean; webhook: boolean };
export const alertForm = (a: AppAlert): AlertForm => ({ threshold: a.threshold == null ? '' : String(a.threshold), for_minutes: a.for_minutes, email: a.email, webhook: a.webhook });
export function alertProblem(a: AppAlert, f: AlertForm): string | null {
  if (a.threshold == null) return null;
  const { min = 0, max = Infinity } = alertKind(a.kind), v = Number(f.threshold);
  return f.threshold.trim() && v >= min && v <= max ? null : `Enter a number from ${round(min)} to ${round(max)}.`;
}
/** What the API is sent: only what the alert has, and only what changed. */
export function alertPatch(a: AppAlert, f: AlertForm): Partial<Pick<AppAlert, 'threshold' | 'for_minutes' | 'email' | 'webhook'>> {
  return {
    ...(a.threshold != null && Number(f.threshold) !== a.threshold ? { threshold: Number(f.threshold) } : {}),
    ...(f.for_minutes !== a.for_minutes ? { for_minutes: f.for_minutes } : {}),
    ...(f.email !== a.email ? { email: f.email } : {}), ...(f.webhook !== a.webhook ? { webhook: f.webhook } : {}),
  };
}
/** The alerts with the one a change answered with. */
export const withAlert = (d: AppAlerts | undefined, now: any): AppAlerts | undefined =>
  (d && now?.kind ? { ...d, alerts: d.alerts.map((a) => (a.kind === now.kind ? { ...a, ...now } : a)) } : d);
const ENDED: Record<string, string> = { recovered: 'Recovered', asleep: 'App fell asleep', stopped: 'App stopped', off: 'Alert turned off', deleted: 'App deleted' };
/** Why it is over and when that was: "Recovered after 4 min". */
export const alertEnded = (e: AppAlertEvent): string => (e.resolved_at ? `${ENDED[e.resolution ?? ''] ?? 'Ended'} after ${alertLasted(e.fired_at, e.resolved_at)}` : 'Ongoing');

const UNTOLD: Record<string, string> = {
  no_mail: 'email is not set up', over: 'it was over first', newer: 'a later alert was told', stopped: 'the app was stopped', late: 'sending failed for 24 hours', off: 'turned off',
};
/** Who was told that it fired; or, once every channel is done with, that nobody was and why. Nothing while it may still go out. */
export function alertTold(e: AppAlertEvent): { email?: string; webhook?: string; nobody?: string } {
  const [email, webhook] = ['email', 'webhook'].map((c) => e.notices?.find((n) => n.channel === c && n.of === 'fired'));
  if (email?.sent || webhook?.sent) {
    return {
      ...(email?.sent ? { email: `Emailed ${email.sent} ${email.sent === 1 ? 'person' : 'people'}` } : {}),
      ...(webhook?.sent ? { webhook: `Sent to ${webhook.sent} ${webhook.sent === 1 ? 'webhook' : 'webhooks'}` } : {}),
    };
  }
  if (!email?.skipped || !webhook?.skipped) return {};
  const why = email.skipped !== 'off' ? email : webhook;   // a channel that is off is off on purpose
  const reason = why.skipped === 'nobody' ? (why === email ? 'there is nobody to email' : 'no webhook takes it') : UNTOLD[why.skipped!];
  return { nobody: `Told nobody${reason ? `: ${reason}` : ''}` };
}
/** How long it lasted: "4 min", "2 h 5 min". */
export function alertLasted(from: string, to: string): string {
  const m = Math.max(1, Math.round((elapsed(from, to, 0) ?? 0) / 60_000)), h = Math.floor(m / 60);
  return h < 1 ? `${m} min` : h < 48 ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${Math.floor(h / 24)} days`;
}

/** An API failure in words: the field problems when there are any, else its message. */
/** The app's name is another app's. Not so when it is the address of an extra port: that has a "--", and the API says it in its own words. */
export const nameTaken = (e: any): boolean => e?.body?.code === 'slug_taken' && !String(e.body.error).includes('--');
export function errText(e: any): string {
  const issues = Array.isArray(e?.body?.issues) ? e.body.issues : [];
  if (issues.length) return issues.map((i: any) => [Array.isArray(i?.path) ? i.path.join('.') : i?.path, i?.message].filter(Boolean).join(': ')).join('. ');
  if (nameTaken(e)) return 'That name is taken. Pick another one.';
  if (e?.body?.code === 'volume_not_shared') return 'A writable mount needs a shared volume. Mount the block volume read-only, or choose a shared one.';
  return String(e?.body?.error || e?.message || e || 'Something went wrong.');
}
