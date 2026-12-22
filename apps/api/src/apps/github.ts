// EXPERIMENTAL apps — GitHub integration (ISOLATED). Everything that talks to
// GitHub or mints tokens lives here so the rest of the apps module stays
// provider-agnostic. Supports two connection kinds:
//   'pat'                     — a stored (encrypted) personal access token
//   'github_app_installation' — an installation whose 1-hour tokens are minted
//                               just-in-time from the App private key
// Removable with the apps feature (delete this file + the /connections routes).

import { decryptJson } from '../secrets';
import { cfgString, K } from '../config';
import { appJwt, callGitHub as callGitHubAs, exchangeOAuthCode as exchangeCodeAs, userHasInstallation as userHasInstallationAs } from '../github/client';
import type { gitConnections } from './schema';

type Conn = typeof gitConnections.$inferSelect;
const UA = 'Platinum-Apps';

export function githubAppConfigured(): boolean {
  return !!cfgString(K.GITHUB_APP_ID) && !!cfgString(K.GITHUB_APP_PRIVATE_KEY);
}
export function githubAppSlug(): string { return cfgString(K.GITHUB_APP_SLUG); }

const callGitHub = (path: string, token: string, opts: { method?: string; body?: any } = {}): Promise<any> =>
  callGitHubAs(path, token, { ...opts, userAgent: UA });

function githubAppJwt(): string {
  const iss = cfgString(K.GITHUB_APP_ID);
  const pem = cfgString(K.GITHUB_APP_PRIVATE_KEY);
  if (!iss || !pem) throw new Error('GitHub App not configured (github.app_id / github.app_private_key)');
  return appJwt(iss, pem);
}

// Mint a 1-hour installation token, scoped read-only. Cached in-memory until
// ~1 min before expiry so we don't mint per clone.
const tokenCache = new Map<number, { token: string; exp: number }>();
export async function mintInstallationToken(installationId: number): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const r = await callGitHub(`/app/installations/${installationId}/access_tokens`, githubAppJwt(), {
    method: 'POST', body: { permissions: { contents: 'read', metadata: 'read' } },
  });
  tokenCache.set(installationId, { token: r.token, exp: new Date(r.expires_at).getTime() });
  return r.token;
}

// installation_id → the GitHub account (login) it belongs to.
export async function installationAccount(installationId: number): Promise<{ login: string; type: string } | null> {
  try {
    const r = await callGitHub(`/app/installations/${installationId}`, githubAppJwt());
    return { login: r?.account?.login ?? '', type: r?.account?.type ?? '' };
  } catch { return null; }
}

// OAuth code → user access token (used to VERIFY the installer owns the install;
// GitHub warns the installation_id query param is spoofable).
export async function exchangeOAuthCode(code: string): Promise<string | null> {
  const clientId = cfgString(K.GITHUB_APP_CLIENT_ID) || cfgString(K.GITHUB_APP_ID);
  const clientSecret = cfgString(K.GITHUB_APP_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  return exchangeCodeAs(clientId, clientSecret, code, UA);
}

export const userHasInstallation = (userToken: string, installationId: number): Promise<boolean> =>
  userHasInstallationAs(userToken, installationId, UA);

// Resolve a connection → a usable git clone token. An App's is not stored with the connection; the build it is given to
// carries it in its host command until it ends (worker.ts closeBuild).
export async function connectionToken(conn: Conn): Promise<string> {
  if (conn.kind === 'pat') {
    if (!conn.tokenEnc) throw new Error('PAT connection has no stored token');
    return decryptJson<{ pat: string }>(conn.tokenEnc).pat;
  }
  if (conn.kind === 'github_app_installation') {
    if (!conn.installationId) throw new Error('App connection has no installation id');
    return mintInstallationToken(conn.installationId);
  }
  throw new Error(`unknown connection kind: ${conn.kind}`);
}

export type RepoRef = { full_name: string; private: boolean; default_branch: string; clone_url: string };
function mapRepo(x: any): RepoRef {
  return { full_name: x.full_name, private: !!x.private, default_branch: x.default_branch, clone_url: x.clone_url };
}

const REPOS_PER_PAGE = 100;
/** At most 1000 repositories: each page is a call the picker waits for. */
const MAX_REPO_PAGES = 10;
// List the repositories a connection can reach (for the repo picker).
export async function connectionRepos(conn: Conn): Promise<RepoRef[]> {
  const token = await connectionToken(conn);
  const app = conn.kind === 'github_app_installation';
  const path = app ? '/installation/repositories?' : '/user/repos?sort=updated&visibility=all&';
  const out: RepoRef[] = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const r = await callGitHub(`${path}per_page=${REPOS_PER_PAGE}&page=${page}`, token);
    const some: any[] = (app ? r?.repositories : Array.isArray(r) ? r : null) ?? [];
    out.push(...some.map(mapRepo));
    if (some.length < REPOS_PER_PAGE) break;
  }
  return out;
}

// Verify a PAT works + return the account login (for display + a fast fail on
// a bad token at connect time).
export async function patAccount(pat: string): Promise<{ login: string }> {
  const u = await callGitHub('/user', pat);
  return { login: u?.login ?? '' };
}
