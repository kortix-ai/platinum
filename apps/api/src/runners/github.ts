// Runners: the runner GitHub App (runners.github_app_*), and the few calls the
// installation flow, repository sync and the controller's runner registration
// make with it. The HTTP, JWT and OAuth
// plumbing is github/client.ts, shared with the apps feature's own App.

import { cfgString, K } from '../config';
import { GitHubError, appJwt, callGitHub, findUserInstallation, redeemOAuthCode } from '../github/client';
import type { GhJob } from './jobs';

const UA = 'Platinum-Runners';
export const PAGE = 100;
// 50 pages of 100: a repository list longer than 5,000 is refused, never cut.
const MAX_PAGES = 50;

/** The App can sign as itself: without these every /v1/runners route but the label catalog answers 503. */
export function runnerAppConfigured(): boolean {
  return !!cfgString(K.RUNNERS_GITHUB_APP_ID) && !!cfgString(K.RUNNERS_GITHUB_APP_PRIVATE_KEY);
}
export const runnerAppSlug = (): string => cfgString(K.RUNNERS_GITHUB_APP_SLUG);
/** Keys the HMAC on the App's webhook deliveries; empty: the webhook answers 503. */
export const runnerWebhookSecret = (): string => cfgString(K.RUNNERS_GITHUB_APP_WEBHOOK_SECRET);
/** The OAuth half the install callback verifies the installer with. */
export function runnerAppOAuth(): { clientId: string; clientSecret: string } | null {
  const clientId = cfgString(K.RUNNERS_GITHUB_APP_CLIENT_ID);
  const clientSecret = cfgString(K.RUNNERS_GITHUB_APP_CLIENT_SECRET);
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

const gh = (path: string, token: string, opts: { method?: string; body?: any; signal?: AbortSignal } = {}) =>
  callGitHub(path, token, { ...opts, userAgent: UA });

// ── rate limit ─────────────────────────────────────────────────────────────
// Each installation token has its own hourly budget. Every call made as an
// installation records what GitHub says is left, so work that can wait (the
// controller's safety poll) stops short of the calls a job needs now
// (registering and removing runners).

const rates = new Map<number, { remaining: number; resetAt: number }>();
const noteRate = (installationId: number) => (h: Headers) => {
  const remaining = Number(h.get('x-ratelimit-remaining'));
  const reset = Number(h.get('x-ratelimit-reset'));
  if (h.get('x-ratelimit-remaining') !== null && Number.isFinite(remaining)) {
    rates.set(installationId, { remaining, resetAt: Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 60_000 });
  }
};
/** Whether the installation has fewer than `reserve` calls left this window, as its last answer said. */
export function rateLow(installationId: number, reserve: number, now = Date.now()): boolean {
  const r = rates.get(installationId);
  return !!r && r.resetAt > now && r.remaining < reserve;
}
/** Record a rate-limit refusal (403/429) the headers did not describe: the installation waits a minute. */
export function rateExhausted(installationId: number, now = Date.now()): void {
  const r = rates.get(installationId);
  rates.set(installationId, { remaining: 0, resetAt: Math.max(r?.resetAt ?? 0, now + 60_000) });
}
/** As the installation: its token, and its rate limit noted. */
const asInst = async (installationId: number, path: string, opts: { method?: string; body?: any } = {}) =>
  callGitHub(path, await installationToken(installationId), { ...opts, userAgent: UA, onResponse: noteRate(installationId) });

/** The App's own credentials cannot sign a JWT: a deployment fault, not GitHub's answer. */
export class AppKeyError extends Error {}

function jwt(): string {
  const iss = cfgString(K.RUNNERS_GITHUB_APP_ID);
  const pem = cfgString(K.RUNNERS_GITHUB_APP_PRIVATE_KEY);
  if (!iss || !pem) throw new Error('runner GitHub App not configured (runners.github_app_id / runners.github_app_private_key)');
  try { return appJwt(iss, pem); }
  catch (e) {
    throw new AppKeyError(`the runner GitHub App's private key (runners.github_app_private_key) cannot sign: ${(e as Error).message}`);
  }
}

// Installation tokens live an hour; reuse one until a minute before it expires.
const tokenCache = new Map<number, { token: string; exp: number }>();
async function installationToken(installationId: number, signal?: AbortSignal): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const r = await gh(`/app/installations/${installationId}/access_tokens`, jwt(), { method: 'POST', signal });
  tokenCache.set(installationId, { token: r.token, exp: new Date(r.expires_at).getTime() });
  return r.token;
}
// Read tokens: one repository's contents, read-only, for the host's git warm
// cache (runners/caches.ts gitMirrorSource). Reused until 5 minutes before expiry.
const readTokens = new Map<string, { token: string; exp: number }>();
/** An installation token that can read `repoId`'s contents and nothing else. */
export async function repoReadToken(installationId: number, repoId: number): Promise<string> {
  const k = `${installationId}:${repoId}`;
  const hit = readTokens.get(k);
  if (hit && hit.exp > Date.now() + 5 * 60_000) return hit.token;
  const r = await gh(`/app/installations/${installationId}/access_tokens`, jwt(), {
    method: 'POST', body: { repository_ids: [repoId], permissions: { contents: 'read' } },
  });
  readTokens.set(k, { token: r.token, exp: new Date(r.expires_at).getTime() });
  if (readTokens.size > 10_000) readTokens.delete(readTokens.keys().next().value!);
  return r.token;
}

/**
 * One file of a repository at `ref`, read with a read-only token for that
 * repository alone (repoReadToken): its blob sha and, when asked, its
 * contents (the contents API inlines up to 1 MB; a larger file comes from the
 * blobs API). Null when absent or not a file. For warm templates
 * (runners/images/warm.ts). Throws GitHubError for anything but a 404.
 */
export async function repoFile(installationId: number, repoId: number, path: string, ref: string, withContent: boolean): Promise<{ sha: string; content?: string } | null> {
  const token = await repoReadToken(installationId, repoId);
  let meta: { sha: string; type: string; content?: string; encoding?: string };
  try {
    meta = await gh(`/repositories/${repoId}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`, token);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
  if (!meta || meta.type !== 'file') return null;
  if (!withContent) return { sha: meta.sha };
  if (meta.encoding === 'base64' && meta.content) return { sha: meta.sha, content: Buffer.from(meta.content, 'base64').toString('utf8') };
  const blob = await gh(`/repositories/${repoId}/git/blobs/${meta.sha}`, token) as { content: string; encoding: string };
  return { sha: meta.sha, content: Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') };
}

/** Forget every cached installation token (tests, and a credential rotation). */
export const resetRunnerTokens = () => { tokenCache.clear(); readTokens.clear(); rates.clear(); groupIds.clear(); groupWarned.clear(); };
/** Forget one installation's token (suspended or uninstalled: GitHub has revoked it). */
export const forgetRunnerToken = (installationId: number) => { tokenCache.delete(installationId); };

export type GhInstallation = {
  id: number;
  account: { login: string; id: number; type: string };
  repository_selection?: string;
  suspended_at?: string | null;
};
export type GhRepo = {
  id: number; full_name: string; private: boolean; default_branch?: string;
  owner?: { id: number; type?: string };
  permissions?: { admin?: boolean };
};

/** The installation as the App sees it. Throws GitHubError (404: not an installation of this App). */
export const getInstallation = (installationId: number): Promise<GhInstallation> =>
  inOurWords(async () => {
    const inst = await gh(`/app/installations/${installationId}`, jwt());
    // An answer that was cut off reads as {}.
    if (inst?.id !== installationId || typeof inst.account?.login !== 'string' || !inst.account.login) throw new GitHubError(502, "GitHub's answer does not describe the installation");
    return inst;
  });

/**
 * Every repository of a paged list, or a GitHubError: what is not in this list
 * loses its grant (service.ts applyGrant), so part of one is never returned.
 * Every page must count the same total: a repository added or removed while
 * the pages are read moves others across them, and the list is read once more.
 */
async function paged(path: string, token: string): Promise<GhRepo[]> {
  const incomplete = (why: string) => new GitHubError(502, `GitHub's list of repositories could not be used: ${why}`);
  read: for (let again = false; ; again = true) {
    const out: GhRepo[] = [];
    let total: number | null = null;
    for (let page = 1; ; page++) {
      const r = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`, token);
      const batch: GhRepo[] = r?.repositories;
      if (!Array.isArray(batch) || !batch.every((x) => Number.isSafeInteger(x?.id) && typeof x.full_name === 'string')) throw incomplete(`page ${page} has no valid list`);
      if (!Number.isSafeInteger(r.total_count) || r.total_count < 0) throw incomplete(`page ${page} does not say how many there are`);
      if (total !== null && r.total_count !== total) {
        if (again) throw incomplete('it kept changing while it was read');
        continue read;
      }
      total = r.total_count as number;
      if (total > MAX_PAGES * PAGE) throw incomplete(`it has ${total}, and at most ${MAX_PAGES * PAGE} are read`);
      out.push(...batch);
      if (batch.length === PAGE && out.length < total) continue;
      if (out.length !== total) throw incomplete(`it has ${out.length} of ${total}`);
      if (new Set(out.map((x) => x.id)).size !== total || new Set(out.map((x) => x.full_name.toLowerCase())).size !== total) throw incomplete('it names one twice');
      return out;
    }
  }
}

/**
 * Where a repository's REST endpoints are: by GitHub's repository id when it
 * is known (/repositories/{id}/..., which a rename or transfer never moves),
 * else by name.
 */
export const repoPath = (name: string, id?: number | string | null): string =>
  id != null && id !== '' ? `/repositories/${id}` : `/repos/${name}`;

/**
 * Every repository the installation grants, as the installation sees them. Throws GitHubError when that is not
 * the whole list.
 */
export const installationRepos = (installationId: number): Promise<GhRepo[]> =>
  inOurWords(async () => paged('/installation/repositories', await installationToken(installationId)));

/**
 * A read whose failure is told to people (a link's or a sync's answer, the audit log, the background log): a
 * GitHubError with a message of ours, never what GitHub or the connection wrote. An AppKeyError stays one.
 */
async function inOurWords<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (e) {
    if (e instanceof AppKeyError) throw e;
    if (!(e instanceof GitHubError)) throw new GitHubError(502, `GitHub could not be reached (${(e as Error)?.name ?? 'error'})`);
    // callGitHub's message ends with what GitHub wrote.
    if (e.message.startsWith(`GitHub ${e.status}: `)) throw new GitHubError(e.status, `GitHub ${e.status}: ${whyRefused(e)}`);
    throw e;
  }
}

function whyRefused({ status, message }: GitHubError): string {
  if (status === 429 || (status === 403 && /rate limit/i.test(message))) return 'too many requests for now, try again later';
  if (status === 401) return "the App's credentials were not accepted";
  if (status === 403) return 'the App has no access, it may be suspended';
  if (status === 404) return 'the installation is gone';
  return status >= 500 ? 'GitHub had a problem, try again later' : 'GitHub refused the request';
}

/** One workflow job as GitHub reports it now (GET /repos/{repo}/actions/jobs/{id}), read as the installation. Throws GitHubError. */
export async function installationJob(installationId: number, repo: string, jobId: number, repoId?: number | null): Promise<GhJob> {
  return asInst(installationId, `${repoPath(repo, repoId)}/actions/jobs/${jobId}`);
}

/** Pages of a run's jobs read at most: 5,000 jobs, past GitHub's own 256-job matrix limit. */
const MAX_JOB_PAGES = 50;
/**
 * Every job of a run's latest attempt (GET /repos/{repo}/actions/runs/{id}/jobs,
 * filter=latest), every page: a matrix of more than 100 jobs spans pages. Read
 * as the installation. Throws GitHubError.
 */
export async function runJobs(installationId: number, repo: string, runId: number): Promise<GhJob[]> {
  const out: GhJob[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const r = await asInst(installationId, `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE}&page=${page}`);
    const batch: GhJob[] = Array.isArray(r?.jobs) ? r.jobs : [];
    out.push(...batch);
    if (batch.length < PAGE) break;
  }
  return out;
}

/** A GitHub REST call made as an installation (method, path, body). Throws GitHubError. */
export type GhFn = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;

/** Calls as one installation: its token is minted (and cached) on the first one. */
export const installationGh = (installationId: number): GhFn =>
  async (method, path, body) => gh(path, await installationToken(installationId), { method, body });

/** The fields of a workflow run the fork check reads. */
export type GhRunOrigin = {
  id: number; event?: string | null; status?: string | null;
  repository?: { id?: number | null; full_name?: string | null } | null;
  head_repository?: { id?: number | null; full_name?: string | null; fork?: boolean | null } | null;
};
/** One workflow run as GitHub reports it now (GET /repos/{repo}/actions/runs/{id}), read as the installation. Throws GitHubError. */
export async function installationRun(installationId: number, repo: string, runId: number): Promise<GhRunOrigin> {
  return asInst(installationId, `/repos/${repo}/actions/runs/${runId}`);
}

// ── runners ────────────────────────────────────────────────────────────────
//
// Where a repository's runners register. An organization's repositories
// register at the organization, which needs only the App's narrow
// "Self-hosted runners" organization permission; a personal account's
// register at the repository, which needs Administration: write. An
// organization's runner can take a queued job of ANY of its repositories with
// the same label: the controller counts demand per scope (scopeKey), not per
// repository.
//
// The organization is addressed by its installation's current account login,
// not the owner in a stored repository name: an organization renamed on
// GitHub answers its endpoints only under the new login, and the repository
// rows keep the old owner until they are renamed too.

export type RunnerScope = { kind: 'org'; owner: string } | { kind: 'repo'; repo: string };

/**
 * The scope a repository's runners register in, from its owner's account type
 * ('Organization' | 'User'). `login` is the installation's account login, the
 * organization's current name; without it the stored name's owner is used.
 */
export function runnerScope(repo: string, ownerType: string, login?: string | null): RunnerScope {
  return ownerType === 'Organization' ? { kind: 'org', owner: login || repo.split('/')[0]! } : { kind: 'repo', repo };
}
/** One key per scope: every repository with the same key shares its runners. */
export const scopeKey = (s: RunnerScope): string => (s.kind === 'org' ? `org:${s.owner.toLowerCase()}` : `repo:${s.repo}`);
const runnersPath = (s: RunnerScope) => (s.kind === 'org' ? `/orgs/${s.owner}/actions/runners` : `/repos/${s.repo}/actions/runners`);
/** GitHub's Default runner group. */
export const DEFAULT_GROUP = 1;

// An organization's runners join a runner group: runners.runner_group names
// it, empty is Default (id 1). The name resolves to an id per installation
// (not per login, so an organization renamed on GitHub keeps its group) and
// is cached for GROUP_TTL_MS; a name the organization has no group of falls
// back to Default, with one warning per installation. A list that cannot be
// read registers no runner: the start fails and is tried again. Repository runners take
// Default: GitHub's repository runners have no other group.
const GROUP_TTL_MS = 10 * 60_000;
const groupIds = new Map<string, { id: number; until: number }>();
const groupWarned = new Set<string>();

class UnreadableList extends Error {}
/** The id of the organization's runner group `name`, or null when a whole list has no such group. Throws when the list is not whole. */
async function findGroup(installationId: number, owner: string, name: string): Promise<number | null> {
  let seen = 0, total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await asInst(installationId, `/orgs/${owner}/actions/runner-groups?per_page=${PAGE}&page=${page}`);
    const batch = r?.runner_groups;
    if (!Array.isArray(batch) || !batch.every((g) => typeof g?.id === 'number' && typeof g.name === 'string')) throw new UnreadableList('an answer without a list');
    const hit = batch.find((g) => g.name === name);
    if (hit) return hit.id;
    seen += batch.length;
    total = Math.max(total, Number(r.total_count) || 0);   // a page may leave it out
    if (batch.length < PAGE) break;
  }
  if (seen < total) throw new UnreadableList(`${seen} of ${total} groups`);
  return null;
}

/**
 * The runner group id a runner of this scope registers in (runners.runner_group). Throws GitHubError, and remembers
 * nothing, when the list cannot be read: Default may be open to repositories the named group is closed to.
 */
export async function runnerGroupId(installationId: number, scope: RunnerScope, now = Date.now()): Promise<number> {
  const name = cfgString(K.RUNNERS_RUNNER_GROUP).trim();
  if (!name || scope.kind !== 'org') return DEFAULT_GROUP;
  const key = `${installationId}/${name}`;
  const hit = groupIds.get(key);
  if (hit && hit.until > now) return hit.id;
  let id: number | null;
  try { id = await findGroup(installationId, scope.owner, name); }
  catch (e) {
    // The status stays: it decides whether the start is tried again, and a 404 may be a renamed organization.
    const status = e instanceof GitHubError ? e.status : 502;
    const why = e instanceof UnreadableList ? e.message : e instanceof GitHubError ? `GitHub ${status}` : 'no answer from GitHub';
    throw new GitHubError(status, `the runner groups of ${scope.owner} could not be read (${why}), so no runner was registered: runners.runner_group names a group, and Default is not used in its place`);
  }
  if (id === null) {
    if (!groupWarned.has(key)) {
      groupWarned.add(key);
      console.warn(`[runners] runner group ${JSON.stringify(name)} not found in ${scope.owner} (installation ${installationId}): using the Default group`);
    }
    id = DEFAULT_GROUP;
  }
  groupIds.set(key, { id, until: now + GROUP_TTL_MS });
  return id;
}

export type JitConfig = { encoded_jit_config: string; runner: { id: number } };

/**
 * A just-in-time config for one runner named `name` with the one `label`: it
 * registers a runner that takes exactly one job, offline until the VM starts it.
 */
export async function generateJitConfig(installationId: number, scope: RunnerScope, name: string, label: string, workFolder: string): Promise<JitConfig> {
  const group = await runnerGroupId(installationId, scope);
  const r = await asInst(installationId, `${runnersPath(scope)}/generate-jitconfig`, {
    method: 'POST', body: { name, runner_group_id: group, labels: [label], work_folder: workFolder },
  });
  if (typeof r?.encoded_jit_config !== 'string' || typeof r?.runner?.id !== 'number') {
    throw new Error('GitHub answered generate-jitconfig without a config or runner id');
  }
  return r;
}

export type GhRunner = { id: number; name: string; status?: string; busy?: boolean };

/** The scope's runner named `name`, or null when there is none. */
export async function runnerByName(installationId: number, scope: RunnerScope, name: string): Promise<GhRunner | null> {
  const r = await asInst(installationId, `${runnersPath(scope)}?name=${encodeURIComponent(name)}`);
  const hit = (Array.isArray(r?.runners) ? r.runners : []).find((x: any) => x?.name === name && typeof x.id === 'number');
  return hit ?? null;
}

/** Remove a runner registration. GitHubError 404: already gone; 422: it is running a job. */
export async function deleteRunner(installationId: number, scope: RunnerScope, runnerId: number): Promise<void> {
  await asInst(installationId, `${runnersPath(scope)}/${runnerId}`, { method: 'DELETE' });
}

/** The installer's user token for an OAuth code (used once, never stored), or null when GitHub refuses the code. Throws GitHubError. */
export async function userTokenForCode(code: string): Promise<string | null> {
  const oauth = runnerAppOAuth();
  return oauth ? inOurWords(() => redeemOAuthCode(oauth.clientId, oauth.clientSecret, code, UA)) : null;
}

/** Whether GitHub lists the installation for the token's user. Throws GitHubError. */
export const userCanAccessInstallation = (userToken: string, installationId: number): Promise<boolean> =>
  inOurWords(() => findUserInstallation(userToken, installationId, UA));

/** Ids of the installation's repositories the token's user administers. */
export async function administeredRepoIds(userToken: string, installationId: number): Promise<Set<number>> {
  const repos = await inOurWords(() => paged(`/user/installations/${installationId}/repositories`, userToken));
  return new Set(repos.filter((r) => r.permissions?.admin).map((r) => r.id));
}

/**
 * A completed job's log, as GitHub serves it: GET .../actions/jobs/{id}/logs
 * answers a redirect to a short-lived blob URL, followed here by hand so the
 * installation token never goes to the blob host. The caller reads (or
 * cancels) the body. Throws GitHubError: 404 when GitHub has no log (not
 * assembled yet, or the job never ran), 410 past the repository's retention.
 * `signal` ends all of it, getting the token included.
 */
export async function jobLogResponse(installationId: number, repo: string, jobId: number, signal?: AbortSignal, repoId?: number | null): Promise<Response> {
  const token = await installationToken(installationId, signal);
  const res = await fetch(`https://api.github.com${repoPath(repo, repoId)}/actions/jobs/${jobId}/logs`, {
    redirect: 'manual', signal,
    headers: {
      authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'user-agent': UA,
    },
  });
  const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
  if (to) {
    await res.body?.cancel();
    const blob = await fetch(to, { signal, redirect: 'follow', headers: { 'user-agent': UA } });
    if (!blob.ok) {
      await blob.body?.cancel();
      throw new GitHubError(blob.status, `GitHub ${blob.status}: the log download failed`);
    }
    return blob;
  }
  if (!res.ok) {
    const data: any = await res.json().catch(() => ({}));
    throw new GitHubError(res.status, `GitHub ${res.status}: ${data?.message ?? 'request failed'}`);
  }
  return res;
}
