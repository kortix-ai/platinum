// Runners: the runner GitHub App (runners.github_app_*), and the few calls the
// installation flow and repository sync make with it. The HTTP, JWT and OAuth
// plumbing is github/client.ts, shared with the apps feature's own App.

import { cfgString, K } from '../config';
import { GitHubError, appJwt, callGitHub, exchangeOAuthCode, userHasInstallation } from '../github/client';
import type { GhJob } from './jobs';

const UA = 'Platinum-Runners';
const PAGE = 100;
// 50 pages of 100: an installation granting more than 5,000 repositories is cut there.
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

const gh = (path: string, token: string, opts: { method?: string; body?: any } = {}) =>
  callGitHub(path, token, { ...opts, userAgent: UA });

function jwt(): string {
  const iss = cfgString(K.RUNNERS_GITHUB_APP_ID);
  const pem = cfgString(K.RUNNERS_GITHUB_APP_PRIVATE_KEY);
  if (!iss || !pem) throw new Error('runner GitHub App not configured (runners.github_app_id / runners.github_app_private_key)');
  return appJwt(iss, pem);
}

// Installation tokens live an hour; reuse one until a minute before it expires.
const tokenCache = new Map<number, { token: string; exp: number }>();
async function installationToken(installationId: number): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const r = await gh(`/app/installations/${installationId}/access_tokens`, jwt(), { method: 'POST' });
  tokenCache.set(installationId, { token: r.token, exp: new Date(r.expires_at).getTime() });
  return r.token;
}
/** Forget every cached installation token (tests, and a credential rotation). */
export const resetRunnerTokens = () => tokenCache.clear();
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
  gh(`/app/installations/${installationId}`, jwt());

async function paged(path: string, token: string): Promise<GhRepo[]> {
  const out: GhRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`, token);
    const batch: GhRepo[] = Array.isArray(r?.repositories) ? r.repositories : [];
    out.push(...batch);
    if (batch.length < PAGE) break;
  }
  return out;
}

/** Every repository the installation grants, as the installation sees them. */
export async function installationRepos(installationId: number): Promise<GhRepo[]> {
  return paged('/installation/repositories', await installationToken(installationId));
}

/** One workflow job as GitHub reports it now (GET /repos/{repo}/actions/jobs/{id}), read as the installation. Throws GitHubError. */
export async function installationJob(installationId: number, repo: string, jobId: number): Promise<GhJob> {
  return gh(`/repos/${repo}/actions/jobs/${jobId}`, await installationToken(installationId));
}

/** A GitHub REST call made as an installation (method, path, body). Throws GitHubError. */
export type GhFn = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;

/** Calls as one installation: its token is minted (and cached) on the first one. */
export const installationGh = (installationId: number): GhFn =>
  async (method, path, body) => gh(path, await installationToken(installationId), { method, body });

/** The fields of a workflow run the fork check reads. */
export type GhRunOrigin = {
  id: number; event?: string | null;
  repository?: { id?: number | null; full_name?: string | null } | null;
  head_repository?: { id?: number | null; full_name?: string | null; fork?: boolean | null } | null;
};
/** One workflow run as GitHub reports it now (GET /repos/{repo}/actions/runs/{id}), read as the installation. Throws GitHubError. */
export async function installationRun(installationId: number, repo: string, runId: number): Promise<GhRunOrigin> {
  return gh(`/repos/${repo}/actions/runs/${runId}`, await installationToken(installationId));
}

/** The installer's user token for an OAuth code (used once, never stored), or null. */
export async function userTokenForCode(code: string): Promise<string | null> {
  const oauth = runnerAppOAuth();
  return oauth ? exchangeOAuthCode(oauth.clientId, oauth.clientSecret, code, UA) : null;
}

export const userCanAccessInstallation = (userToken: string, installationId: number): Promise<boolean> =>
  userHasInstallation(userToken, installationId, UA);

/** Ids of the installation's repositories the token's user administers. */
export async function administeredRepoIds(userToken: string, installationId: number): Promise<Set<number>> {
  const repos = await paged(`/user/installations/${installationId}/repositories`, userToken);
  return new Set(repos.filter((r) => r.permissions?.admin).map((r) => r.id));
}

/**
 * A completed job's log, as GitHub serves it: GET .../actions/jobs/{id}/logs
 * answers a redirect to a short-lived blob URL, followed here by hand so the
 * installation token never goes to the blob host. The caller reads (or
 * cancels) the body. Throws GitHubError: 404 when GitHub has no log (not
 * assembled yet, or the job never ran), 410 past the repository's retention.
 */
export async function jobLogResponse(installationId: number, repo: string, jobId: number, signal?: AbortSignal): Promise<Response> {
  const token = await installationToken(installationId);
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, {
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
